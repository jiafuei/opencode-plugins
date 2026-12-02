import type { Context } from "@opencode/plugin/promise/plugin";
import type { SessionDomain } from "@opencode/plugin/promise/session";
import {
  abortableSleep,
  DEFAULT_MAX_CONCURRENCY,
  isRunTerminal,
  isWorkerTerminal,
  MAX_CONCURRENCY_CAP,
  retryDecision,
  tokenUsage,
  workflowMessageID,
  workflowSessionID,
  type ModelRef,
  type RunDetailView,
  type WorkerView,
} from "./workflow_shared.ts";
import { WorkflowStoreError, type ControlRunInput, type WorkflowStore } from "./workflow_store.ts";

export interface WorkflowRunnerOptions {
  readonly store: WorkflowStore;
  readonly session: Context["session"];
  readonly maxConcurrency?: number;
  readonly onRunUpdated?: (run: RunDetailView) => void | Promise<void>;
  readonly sleep?: (delayMs: number, signal: AbortSignal) => Promise<void>;
}

export interface WaitForRunOptions {
  readonly workerIDs?: readonly string[];
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}

interface ActiveWorker {
  readonly sessionID: string;
  readonly promise: Promise<void>;
}

interface RunPoolState {
  readonly controller: AbortController;
  concurrency: number;
  readonly activeWorkers: Map<string, ActiveWorker>;
  readonly waiters: Set<() => void>;
}

function clampConcurrency(value: number | undefined, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 1) return fallback;
  return Math.max(1, Math.min(MAX_CONCURRENCY_CAP, Math.floor(value)));
}

function mapModelRef(model: ModelRef | undefined): { providerID: string; id: string; variant?: string } | undefined {
  if (!model) return undefined;
  return {
    providerID: model.providerID,
    id: model.modelID,
    ...(model.variant ? { variant: model.variant } : {}),
  };
}

type SessionContextMessage = Awaited<ReturnType<SessionDomain["context"]>>[number];
type AssistantMessage = Extract<SessionContextMessage, { type: "assistant" }>;

function extractReplyText(messages: ReadonlyArray<SessionContextMessage>): string {
  const assistantMessages = messages.filter((msg): msg is AssistantMessage => msg.type === "assistant");
  const lastAssistant = assistantMessages[assistantMessages.length - 1];
  if (!lastAssistant) return "";
  if (lastAssistant.error) {
    const err = lastAssistant.error as {
      type?: unknown;
      message?: unknown;
      isRetryable?: unknown;
      status?: unknown;
      statusCode?: unknown;
    };
    const isUntypedUnknown =
      err.type === "UnknownError" &&
      err.isRetryable === undefined &&
      err.status === undefined &&
      err.statusCode === undefined;
    throw Object.assign(
      new Error(lastAssistant.error.message || lastAssistant.error.type || "Worker reply failed"),
      { error: lastAssistant.error, ...(isUntypedUnknown ? { nonRetryable: true } : {}) },
    );
  }
  return lastAssistant.content
    .filter((part): part is Extract<typeof part, { type: "text" }> => part.type === "text")
    .map((part) => part.text)
    .join("\n");
}

function formatWorkerError(error: unknown): string {
  if (error instanceof Error && error.message.trim()) return error.message;
  if (error && typeof error === "object" && "message" in error) {
    const message = (error as { message: unknown }).message;
    if (typeof message === "string" && message.trim()) return message;
  }
  const text = String(error);
  return text.trim() || "Worker execution failed";
}

export class WorkflowRunner {
  private readonly store: WorkflowStore;
  private readonly session: Context["session"];
  private readonly maxConcurrency: number;
  private readonly onRunUpdated?: (run: RunDetailView) => void | Promise<void>;
  private readonly sleepFn: (delayMs: number, signal: AbortSignal) => Promise<void>;
  private readonly runs = new Map<string, RunPoolState>();
  private disposed = false;

  constructor(options: WorkflowRunnerOptions) {
    this.store = options.store;
    this.session = options.session;
    this.maxConcurrency = clampConcurrency(options.maxConcurrency, DEFAULT_MAX_CONCURRENCY);
    this.onRunUpdated = options.onRunUpdated;
    this.sleepFn = options.sleep ?? abortableSleep;
  }

  scheduleRun(runID: string, concurrencyOverride?: number): void {
    if (this.disposed) return;
    const run = this.store.findRun(runID);
    if (!run) return;

    const state = this.ensurePoolState(runID, concurrencyOverride ?? run.concurrency);
    if (concurrencyOverride !== undefined) {
      state.concurrency = Math.min(clampConcurrency(concurrencyOverride, this.maxConcurrency), this.maxConcurrency);
    }

    if (isRunTerminal(run.status)) {
      this.notifyWaiters(runID);
      this.cleanupPoolIfIdle(runID);
      return;
    }

    if (run.status !== "running") return;

    for (const worker of run.workers) {
      if (state.activeWorkers.size >= state.concurrency) break;
      if (worker.status !== "pending" || state.activeWorkers.has(worker.workerID)) continue;

      const sessionID = workflowSessionID();
      let startedRun: RunDetailView;
      try {
        startedRun = this.store.startWorker(runID, worker.workerID, sessionID);
      } catch (error) {
        if (error instanceof WorkflowStoreError && (error.code === "RUN_TERMINAL" || error.code === "INVALID_STATE")) {
          break;
        }
        if (error instanceof WorkflowStoreError && error.code === "INVALID_TRANSITION") {
          continue;
        }
        throw error;
      }

      void this.emitUpdated(startedRun);

      const promise = this.executeWorker(startedRun, worker, sessionID, state)
        .catch(() => undefined)
        .finally(() => {
          state.activeWorkers.delete(worker.workerID);
          this.notifyWaiters(runID);
          if (!this.disposed) {
            this.scheduleRun(runID);
          }
          this.cleanupPoolIfIdle(runID);
        });

      state.activeWorkers.set(worker.workerID, { sessionID, promise });
    }
  }

  async control(input: ControlRunInput): Promise<{ run: RunDetailView; worker?: WorkerView }> {
    const state = this.runs.get(input.runID);
    const activeSessionIDs = state ? [...state.activeWorkers.values()].map((item) => item.sessionID) : [];
    let result = this.store.control(input);

    if (input.action === "stop") {
      state?.controller.abort(new Error(input.message?.trim() || "Workflow stopped"));
      if (activeSessionIDs.length > 0) {
        await Promise.allSettled(activeSessionIDs.map((sessionID) => this.session.interrupt({ sessionID })));
      }
      this.notifyWaiters(input.runID);
      this.cleanupPoolIfIdle(input.runID);
    } else if (input.action === "resume") {
      this.scheduleRun(input.runID);
    } else if (input.action === "steer" && input.workerID && input.message?.trim()) {
      const activeSessionID = state?.activeWorkers.get(input.workerID)?.sessionID ?? result.worker?.sessionID;
      if (activeSessionID) {
        try {
          await this.session.prompt(
            {
              sessionID: activeSessionID,
              id: workflowMessageID(),
              text: input.message.trim(),
              delivery: "steer",
            },
            ...(state ? [{ signal: state.controller.signal }] : []),
          );
          this.store.consumeWorkerSteering(input.runID, input.workerID);
          const updatedRun = this.store.findRun(input.runID);
          if (updatedRun) {
            result = {
              run: updatedRun,
              worker: updatedRun.workers.find((item) => item.workerID === input.workerID),
            };
          }
        } catch {
          // If the live steer prompt fails concurrently, queued steering stays in the store for the next turn.
        }
      }
      this.notifyWaiters(input.runID);
    } else {
      this.notifyWaiters(input.runID);
    }

    await this.emitUpdated(result.run);
    return result;
  }

  async abortParentSession(parentSessionID: string): Promise<RunDetailView[]> {
    const affectedRuns = this.store.abortRunsForParentSession(parentSessionID);
    if (affectedRuns.length === 0) return [];

    const sessionIDs = new Set<string>();
    for (const run of affectedRuns) {
      const state = this.runs.get(run.runID);
      state?.controller.abort(new Error("Parent session was deleted"));
      if (state) {
        for (const active of state.activeWorkers.values()) {
          sessionIDs.add(active.sessionID);
        }
      }
      for (const worker of run.workers) {
        if (worker.sessionID && worker.status === "stopped") {
          sessionIDs.add(worker.sessionID);
        }
      }
      this.notifyWaiters(run.runID);
      this.cleanupPoolIfIdle(run.runID);
    }

    if (sessionIDs.size > 0) {
      await Promise.allSettled([...sessionIDs].map((sessionID) => this.session.interrupt({ sessionID })));
    }

    for (const run of affectedRuns) {
      await this.emitUpdated(run);
    }

    return affectedRuns;
  }

  async waitForRun(runID: string, opts?: WaitForRunOptions): Promise<RunDetailView> {
    const initial = this.store.getRun(runID);
    const targetSet = opts?.workerIDs
      ? new Set(opts.workerIDs)
      : new Set(initial.workers.map((worker) => worker.workerID));

    if (opts?.workerIDs) {
      const existingIDs = new Set(initial.workers.map((worker) => worker.workerID));
      for (const workerID of opts.workerIDs) {
        if (!existingIDs.has(workerID)) {
          throw new WorkflowStoreError("WORKER_NOT_FOUND", `Worker '${workerID}' was not found in run '${runID}'`);
        }
      }
    }

    const isSatisfied = (run: RunDetailView): boolean => {
      if (isRunTerminal(run.status)) return true;
      for (const worker of run.workers) {
        if (targetSet.has(worker.workerID) && !isWorkerTerminal(worker.status)) {
          return false;
        }
      }
      return true;
    };

    if (isSatisfied(initial) || opts?.signal?.aborted) {
      return initial;
    }

    const state = this.ensurePoolState(runID, initial.concurrency);
    return await new Promise<RunDetailView>((resolveWait) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;

      const finish = () => {
        if (settled) return;
        settled = true;
        if (timer !== undefined) clearTimeout(timer);
        state.waiters.delete(onUpdate);
        opts?.signal?.removeEventListener("abort", finish);
        this.cleanupPoolIfIdle(runID);
        resolveWait(this.store.findRun(runID) ?? initial);
      };

      const onUpdate = () => {
        const latest = this.store.findRun(runID);
        if (!latest || isSatisfied(latest)) {
          finish();
        }
      };

      state.waiters.add(onUpdate);
      opts?.signal?.addEventListener("abort", finish, { once: true });

      if (opts?.timeoutMs !== undefined && Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0) {
        timer = setTimeout(finish, opts.timeoutMs);
      }

      // Re-check after registering to avoid missing a synchronous completion race.
      onUpdate();
    });
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;

    const sessionIDs: string[] = [];
    const promises: Promise<void>[] = [];

    for (const [runID, state] of this.runs) {
      state.controller.abort(new Error("Workflow runner disposed"));
      for (const active of state.activeWorkers.values()) {
        sessionIDs.push(active.sessionID);
        promises.push(active.promise);
      }
      this.notifyWaiters(runID);
    }

    if (sessionIDs.length > 0) {
      await Promise.allSettled(sessionIDs.map((sessionID) => this.session.interrupt({ sessionID })));
    }
    if (promises.length > 0) {
      await Promise.allSettled(promises);
    }
    this.runs.clear();
  }

  private ensurePoolState(runID: string, concurrency?: number): RunPoolState {
    let state = this.runs.get(runID);
    if (!state) {
      state = {
        controller: new AbortController(),
        concurrency: Math.min(clampConcurrency(concurrency, this.maxConcurrency), this.maxConcurrency),
        activeWorkers: new Map(),
        waiters: new Set(),
      };
      this.runs.set(runID, state);
    }
    return state;
  }

  private notifyWaiters(runID: string): void {
    const state = this.runs.get(runID);
    if (!state) return;
    for (const waiter of [...state.waiters]) {
      waiter();
    }
  }

  private cleanupPoolIfIdle(runID: string): void {
    const state = this.runs.get(runID);
    if (!state) return;
    if (state.activeWorkers.size === 0 && state.waiters.size === 0) {
      this.runs.delete(runID);
    }
  }

  private async emitUpdated(run: RunDetailView): Promise<void> {
    if (!this.onRunUpdated) return;
    try {
      await this.onRunUpdated(run);
    } catch {
      // RPC listeners may disconnect before cleanup completes.
    }
  }

  private async executeWorker(
    run: RunDetailView,
    worker: WorkerView,
    sessionID: string,
    state: RunPoolState,
  ): Promise<void> {
    const parentSession = await this.session
      .get({ sessionID: run.parentSessionID }, { signal: state.controller.signal })
      .catch(() => undefined);

    const inheritedPermissions = (parentSession?.permissions ?? [])
      .filter((rule) => rule.action === "external_directory" || rule.effect === "deny")
      .map((rule) => ({
        action: rule.action,
        resource: rule.resource,
        effect: rule.effect,
      }));

    const permissions = [
      ...inheritedPermissions,
      { action: "workflows", resource: "*", effect: "deny" as const },
    ];

    const model = mapModelRef(worker.model ?? run.parentModel);
    let sessionCreated = false;
    let retriesSoFar = 0;
    let promptText = worker.role ? `[Role: ${worker.role}]\n\n${worker.prompt}` : worker.prompt;
    let output = "";

    while (true) {
      if (state.controller.signal.aborted) return;

      try {
        if (!sessionCreated) {
          await this.session.create(
            {
              id: sessionID,
              title: `Workflow: ${worker.title}`,
              agent: worker.agent,
              ...(model ? { model } : {}),
              metadata: {
                workflowRunID: run.runID,
                workflowWorkerID: worker.workerID,
                ...(worker.stageID ? { workflowStageID: worker.stageID } : {}),
              },
              permissions,
            },
            { signal: state.controller.signal },
          );
          await this.session.update({ sessionID, archived: true });
          sessionCreated = true;
        }

        while (true) {
          if (state.controller.signal.aborted) return;

          await this.session.prompt(
            {
              sessionID,
              id: workflowMessageID(),
              text: promptText,
            },
            { signal: state.controller.signal },
          );

          await this.session.wait({ sessionID }, { signal: state.controller.signal });
          if (state.controller.signal.aborted) return;

          const messages = await this.session.context({ sessionID }, { signal: state.controller.signal });
          output = extractReplyText(messages);

          const steering = this.store.consumeWorkerSteering(run.runID, worker.workerID);
          if (steering.length === 0) break;

          const latestWithSteering = this.store.findRun(run.runID);
          if (latestWithSteering) {
            await this.emitUpdated(latestWithSteering);
          }
          promptText = `Follow-up steering instructions:\n${steering.map((item) => `- ${item.text}`).join("\n")}`;
        }

        const childSession = await this.session
          .get({ sessionID }, { signal: state.controller.signal })
          .catch(() => undefined);
        const tokens = tokenUsage(childSession?.tokens);

        const latestRun = this.store.findRun(run.runID);
        if (!latestRun || isRunTerminal(latestRun.status)) return;

        try {
          const completedRun = this.store.completeWorker(run.runID, worker.workerID, {
            output,
            ...(tokens ? { tokens } : {}),
          });
          await this.emitUpdated(completedRun);
        } catch (storeError) {
          if (
            !(storeError instanceof WorkflowStoreError) ||
            (storeError.code !== "INVALID_TRANSITION" && storeError.code !== "RUN_TERMINAL")
          ) {
            throw storeError;
          }
        }
        return;
      } catch (error) {
        const nonRetryable = Boolean(
          error && typeof error === "object" && (error as { nonRetryable?: unknown }).nonRetryable,
        );
        const decision = nonRetryable
          ? state.controller.signal.aborted
            ? { kind: "interrupt" as const }
            : { kind: "fail" as const }
          : retryDecision(error, retriesSoFar, state.controller.signal.aborted);
        if (decision.kind === "interrupt") return;

        if (decision.kind === "retry") {
          retriesSoFar++;
          this.store.setWorkerActivity(
            run.runID,
            worker.workerID,
            `Retrying in ${Math.round(decision.delayMs / 1000)}s (attempt ${retriesSoFar + 1})`,
          );
          const retryingRun = this.store.findRun(run.runID);
          if (retryingRun) {
            await this.emitUpdated(retryingRun);
          }
          await this.sleepFn(decision.delayMs, state.controller.signal);
          if (state.controller.signal.aborted) return;
          continue;
        }

        const latestRun = this.store.findRun(run.runID);
        if (!latestRun || isRunTerminal(latestRun.status)) return;

        try {
          const failedRun = this.store.failWorker(run.runID, worker.workerID, formatWorkerError(error));
          await this.emitUpdated(failedRun);
        } catch (storeError) {
          if (
            !(storeError instanceof WorkflowStoreError) ||
            (storeError.code !== "INVALID_TRANSITION" && storeError.code !== "RUN_TERMINAL")
          ) {
            throw storeError;
          }
        }
        return;
      }
    }
  }
}
