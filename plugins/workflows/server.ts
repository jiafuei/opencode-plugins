import { Plugin } from "@opencode/plugin";
import * as Tool from "@opencode/plugin/promise/tool";
import { join } from "node:path";
import { WorkflowRunner } from "./workflow_runner.ts";
import {
  AdvanceInputSchema,
  AdvanceOutputSchema,
  CompleteInputSchema,
  CompleteOutputSchema,
  ControlInputSchema,
  ControlOutputSchema,
  DEFAULT_MAX_CONCURRENCY,
  DispatchInputSchema,
  DispatchOutputSchema,
  MAX_CONCURRENCY_CAP,
  StartInputSchema,
  StartOutputSchema,
  StatusInputSchema,
  StatusOutputSchema,
  SwarmInputSchema,
  SwarmOutputSchema,
  toToolSchema,
  VerifyInputSchema,
  VerifyOutputSchema,
  WaitInputSchema,
  WaitOutputSchema,
  workflowDBPath,
  type ModelRef,
  type RunDetailView,
  type SwarmWorkerSummary,
  type TeamworkTaskInput,
  type WorkerView,
} from "./workflow_shared.ts";
import { WorkflowStore, WorkflowStoreError } from "./workflow_store.ts";
import { WorkflowsRpc, type RpcOutcome } from "./workflows_rpc.ts";

const WORKFLOWS_NAMESPACE_DESCRIPTION =
  "Coordinate parallel /swarm workers and staged /teamwork workflows with plugin-enforced verification and completion gates. Inspect available models with opencode.models before assigning custom worker models.";

const WORKFLOWS_SKILL = `# Workflows Guide

Use the \`workflows\` namespace to orchestrate child OpenCode sessions in two modes:

1. **\`/swarm\` (parallel independent tasks)**: Run independent tasks concurrently without stage gates.
2. **\`/teamwork\` (staged gated workflow)**: Execute ordered stages (\`plan -> implement -> verify -> review\` by default) with plugin-enforced worker, verification, and summary gates.

Inspect available models with \`opencode.models()\` before overriding \`model\` on any task.

## Swarm Flow

\`\`\`js
const result = await workflows.swarm({
  goal: "Audit auth and API modules in parallel",
  tasks: [
    { id: "auth", title: "Audit auth", prompt: "Inspect src/auth and report security issues." },
    { id: "api", title: "Audit API", prompt: "Inspect src/api and report validation gaps." },
  ],
  concurrency: 4,
  wait: true,
});
\`\`\`

Pass \`wait: false\` to return immediately with \`runID\` and await later with \`workflows.wait({ runID })\`.

## Teamwork Flow

\`\`\`js
const started = await workflows.start({ goal: "Add rate limiting middleware" });

await workflows.dispatch({
  runID: started.runID,
  stageID: "plan",
  tasks: [{ id: "planner", title: "Scope plan", prompt: "Inspect middleware and propose the implementation plan." }],
  wait: true,
});
await workflows.advance({ runID: started.runID, stageID: "plan", summary: "Plan scoped: token bucket in src/rateLimit.ts" });

await workflows.dispatch({
  runID: started.runID,
  stageID: "implement",
  tasks: [{ id: "impl", title: "Implement rate limiter", prompt: "Implement src/rateLimit.ts and unit tests." }],
  wait: true,
});
await workflows.advance({ runID: started.runID, stageID: "implement" });

await workflows.verify({
  runID: started.runID,
  stageID: "verify",
  command: "bun test",
  passed: true,
  output: "12 pass, 0 fail",
});
await workflows.advance({ runID: started.runID, stageID: "verify" });

await workflows.dispatch({
  runID: started.runID,
  stageID: "review",
  tasks: [{ id: "reviewer", title: "Review diff", prompt: "Review changes for regressions and edge cases." }],
  wait: true,
});
const completed = await workflows.complete({
  runID: started.runID,
  summary: "Implemented and verified rate limiting middleware.",
});
\`\`\`

## Gate & Transition Rules

- **Active stage only**: \`dispatch\`, \`verify\`, and \`advance\` require targeting the active stage (\`STAGE_MISMATCH\` otherwise).
- **Completion gates**: \`advance\` checks that no workers in the active stage are \`pending\`, \`running\`, or \`failed\`, that \`completedWorkers >= minCompletedWorkers\`, that \`requireVerification\` has a fresh passing \`workflows.verify\`, and that \`requireSummary\` has a non-empty \`summary\`.
- **Fresh verification**: Dispatching additional workers in a stage marks earlier verifications in that stage \`stale\`; re-run \`workflows.verify\` before advancing.
- **Final stage**: \`workflows.advance\` fails with \`FINAL_STAGE\` on the last stage; use \`workflows.complete({ runID, summary })\`. Calling \`complete\` before the final stage fails with \`PREMATURE_COMPLETE\`.

## Control & Recovery

- **Pause / Resume / Stop**: \`workflows.control({ runID, action: "pause" | "resume" | "stop" })\`.
- **Steer a running worker**: \`workflows.control({ runID, action: "steer", workerID, message })\` queues follow-up instructions for the worker's next turn.
- **Skip a failed worker**: \`workflows.control({ runID, action: "skip_worker", workerID, message? })\` unblocks a teamwork stage gate when a failed worker is non-essential.
- **Inspect runs**: \`workflows.status({ runID? })\` returns full run details (including \`gates\` and \`allowedActions\`) or lists recent runs.
`;

function normalizeMaxConcurrency(options: Record<string, unknown> | undefined): number {
  const raw = options?.maxConcurrency ?? options?.max_concurrency;
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 1) {
    return DEFAULT_MAX_CONCURRENCY;
  }
  return Math.min(MAX_CONCURRENCY_CAP, Math.floor(raw));
}

function normalizeOptionalPath(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

function toToolError(error: unknown): never {
  if (error instanceof Tool.Error) throw error;
  if (error instanceof WorkflowStoreError) {
    throw new Tool.Error({
      message: error.message,
      error,
      metadata: {
        code: error.code,
        allowedActions: [...error.allowedActions],
        ...(error.hint ? { hint: error.hint } : {}),
      },
    });
  }
  throw error;
}

function toSwarmWorkerSummary(worker: WorkerView): SwarmWorkerSummary {
  return {
    workerID: worker.workerID,
    title: worker.title,
    status: worker.status,
    ...(worker.sessionID !== undefined ? { sessionID: worker.sessionID } : {}),
    ...(worker.output !== undefined ? { output: worker.output } : {}),
    ...(worker.error !== undefined ? { error: worker.error } : {}),
  };
}

function mapSessionModel(model: { providerID: string; id: string; variant?: string } | undefined): ModelRef | undefined {
  if (!model) return undefined;
  return {
    providerID: model.providerID,
    modelID: model.id,
    ...(model.variant ? { variant: model.variant } : {}),
  };
}

export default Plugin.define({
  id: "workflows",
  async setup(ctx) {
    const options: Record<string, unknown> = ctx.options ?? {};
    const maxConcurrency = normalizeMaxConcurrency(options);
    const dbPath = normalizeOptionalPath(options.dbPath ?? options.db_path);
    const storageDir = normalizeOptionalPath(options.storageDir ?? options.storage_dir);

    const store = new WorkflowStore(
      dbPath !== undefined || storageDir !== undefined
        ? {
            ...(dbPath !== undefined ? { dbPath } : {}),
            ...(storageDir !== undefined ? { storageDir } : {}),
          }
        : { dbPath: workflowDBPath(ctx.location.project.id, ctx.location.directory) },
    );

    store.recoverInterruptedRuns();

    let rpc: Awaited<ReturnType<typeof ctx.rpc.register<typeof WorkflowsRpc>>> | undefined;
    const emitUpdated = async (run: RunDetailView): Promise<void> => {
      if (!rpc) return;
      try {
        await rpc.events.emit("updated", { run });
      } catch {
        // Ignore disconnected RPC clients.
      }
    };

    const runner = new WorkflowRunner({
      store,
      session: ctx.session,
      maxConcurrency,
      onRunUpdated: emitUpdated,
    });

    rpc = await ctx.rpc.register(WorkflowsRpc, {
      snapshot: async () => ({
        runs: store.listRunDetails(),
      }),
      getRun: async ({ runID }) => ({
        run: store.findRun(runID) ?? null,
      }),
      control: async (input): Promise<RpcOutcome> => {
        try {
          await runner.control(input);
          return { status: "accepted" };
        } catch (error) {
          if (error instanceof WorkflowStoreError) {
            if (error.code === "INVALID_TRANSITION" || error.code === "RUN_TERMINAL") {
              return { status: "ignored", error: error.message };
            }
            return { status: "rejected", error: error.message };
          }
          return { status: "rejected", error: error instanceof Error ? error.message : String(error) };
        }
      },
      discard: async ({ runID }): Promise<RpcOutcome> => {
        try {
          const deleted = store.discardRun(runID);
          if (!deleted) {
            return { status: "ignored", error: `Workflow run '${runID}' was not found` };
          }
          await rpc?.events.emit("removed", { runID }).catch(() => undefined);
          return { status: "accepted" };
        } catch (error) {
          if (error instanceof WorkflowStoreError) {
            if (error.code === "RUN_NOT_FOUND") {
              return { status: "ignored", error: error.message };
            }
            return { status: "rejected", error: error.message };
          }
          return { status: "rejected", error: error instanceof Error ? error.message : String(error) };
        }
      },
    });

    async function validateTaskCatalog(tasks: readonly TeamworkTaskInput[]): Promise<void> {
      const requestedAgents = [...new Set(tasks.map((task) => task.agent).filter((a): a is string => a !== undefined))];
      if (requestedAgents.length > 0) {
        const agentCatalog = await ctx.agent.list().catch(() => undefined);
        const agents = agentCatalog?.data;
        if (agents && agents.length > 0) {
          for (const agent of requestedAgents) {
            const found = agents.some((item) => item.id === agent || item.name === agent);
            if (!found) {
              throw new Tool.Error({
                message: `Unknown agent '${agent}'. Available agents: ${agents.map((item) => item.id).join(", ")}`,
                metadata: {
                  code: "INVALID_INPUT",
                  allowedActions: [],
                },
              });
            }
          }
        }
      }
    }

    async function loadParentModel(sessionID: string): Promise<ModelRef | undefined> {
      const parentSession = await ctx.session.get({ sessionID }).catch(() => undefined);
      return mapSessionModel(parentSession?.model);
    }

    const toolReg = await ctx.tool.transform((tools) => {
      tools.namespace({
        name: "workflows",
        description: WORKFLOWS_NAMESPACE_DESCRIPTION,
      });

      tools.add({
        name: "swarm",
        description: "Run independent tasks concurrently in child worker sessions.",
        input: toToolSchema(SwarmInputSchema),
        output: toToolSchema(SwarmOutputSchema),
        options: { namespace: "workflows", codemode: true, pinned: true, permission: "workflows" },
        execute: async (input, context) => {
          try {
            await validateTaskCatalog(input.tasks);
            const parentModel = await loadParentModel(context.sessionID);
            const concurrency =
              input.concurrency !== undefined ? Math.min(input.concurrency, maxConcurrency) : maxConcurrency;
            let run = store.createSwarmRun({
              goal: input.goal,
              parentSessionID: context.sessionID,
              parentMessageID: context.messageID,
              ...(parentModel ? { parentModel } : {}),
              concurrency,
              tasks: input.tasks,
            });
            await emitUpdated(run);
            runner.scheduleRun(run.runID, concurrency);
            if (input.wait !== false) {
              run = await runner.waitForRun(run.runID, { signal: context.signal });
            } else {
              run = store.getRun(run.runID);
            }
            return {
              output: {
                runID: run.runID,
                mode: "swarm" as const,
                status: run.status === "paused" ? "running" : run.status,
                workers: run.workers.map(toSwarmWorkerSummary),
              },
            };
          } catch (error) {
            toToolError(error);
          }
        },
      });

      tools.add({
        name: "start",
        description: "Start a staged teamwork workflow run with plugin-enforced stage gates.",
        input: toToolSchema(StartInputSchema),
        output: toToolSchema(StartOutputSchema),
        options: { namespace: "workflows", codemode: true, pinned: true, permission: "workflows" },
        execute: async (input, context) => {
          try {
            const parentModel = await loadParentModel(context.sessionID);
            const run = store.startTeamworkRun({
              goal: input.goal,
              parentSessionID: context.sessionID,
              parentMessageID: context.messageID,
              ...(parentModel ? { parentModel } : {}),
              concurrency: maxConcurrency,
              ...(input.stages ? { stages: input.stages } : {}),
            });
            await emitUpdated(run);
            return {
              output: {
                runID: run.runID,
                mode: "teamwork" as const,
                status: "running" as const,
                currentStage: run.currentStage!,
                stages: run.stages,
                allowedActions: run.allowedActions,
              },
            };
          } catch (error) {
            toToolError(error);
          }
        },
      });

      tools.add({
        name: "dispatch",
        description: "Dispatch worker tasks into an active teamwork stage or running swarm.",
        input: toToolSchema(DispatchInputSchema),
        output: toToolSchema(DispatchOutputSchema),
        options: { namespace: "workflows", codemode: true, permission: "workflows" },
        execute: async (input, context) => {
          try {
            await validateTaskCatalog(input.tasks);
            const concurrency =
              input.concurrency !== undefined ? Math.min(input.concurrency, maxConcurrency) : undefined;
            const dispatched = store.dispatch({
              runID: input.runID,
              ...(input.stageID !== undefined ? { stageID: input.stageID } : {}),
              tasks: input.tasks,
              ...(concurrency !== undefined ? { concurrency } : {}),
            });
            await emitUpdated(dispatched.run);
            runner.scheduleRun(input.runID, concurrency);
            const workerIDs = dispatched.workers.map((worker) => worker.workerID);
            const workerSet = new Set(workerIDs);
            const run =
              input.wait !== false
                ? await runner.waitForRun(input.runID, { workerIDs, signal: context.signal })
                : store.getRun(input.runID);
            const workers = run.workers.filter((worker) => workerSet.has(worker.workerID));
            const stageID = dispatched.workers[0]?.stageID ?? run.currentStageID;
            return {
              output: {
                runID: run.runID,
                ...(stageID !== undefined ? { stageID } : {}),
                status: run.status,
                workers,
              },
            };
          } catch (error) {
            toToolError(error);
          }
        },
      });

      tools.add({
        name: "wait",
        description: "Wait for all or targeted workers in a workflow run to reach terminal states.",
        input: toToolSchema(WaitInputSchema),
        output: toToolSchema(WaitOutputSchema),
        options: { namespace: "workflows", codemode: true, permission: "workflows" },
        execute: async (input, context) => {
          try {
            const run = await runner.waitForRun(input.runID, {
              ...(input.workerIDs ? { workerIDs: input.workerIDs } : {}),
              ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
              signal: context.signal,
            });
            const workerSet = input.workerIDs ? new Set(input.workerIDs) : undefined;
            const workers = workerSet
              ? run.workers.filter((worker) => workerSet.has(worker.workerID))
              : run.workers;
            return {
              output: {
                runID: run.runID,
                status: run.status,
                workers,
              },
            };
          } catch (error) {
            toToolError(error);
          }
        },
      });

      tools.add({
        name: "verify",
        description: "Record a verification check against the active teamwork stage.",
        input: toToolSchema(VerifyInputSchema),
        output: toToolSchema(VerifyOutputSchema),
        options: { namespace: "workflows", codemode: true, permission: "workflows" },
        execute: async (input) => {
          try {
            const res = store.verify(input);
            await emitUpdated(res.run);
            return {
              output: {
                runID: res.run.runID,
                stageID: res.verification.stageID,
                verification: res.verification,
                gates: res.gates,
              },
            };
          } catch (error) {
            toToolError(error);
          }
        },
      });

      tools.add({
        name: "advance",
        description: "Validate stage gates and advance a teamwork run to the next stage.",
        input: toToolSchema(AdvanceInputSchema),
        output: toToolSchema(AdvanceOutputSchema),
        options: { namespace: "workflows", codemode: true, permission: "workflows" },
        execute: async (input) => {
          try {
            const res = store.advance(input);
            await emitUpdated(res.run);
            return {
              output: {
                runID: res.run.runID,
                previousStageID: res.previousStageID,
                currentStage: res.currentStage,
                status: res.run.status,
                allowedActions: res.run.allowedActions,
              },
            };
          } catch (error) {
            toToolError(error);
          }
        },
      });

      tools.add({
        name: "complete",
        description: "Validate final-stage gates and mark a teamwork run completed.",
        input: toToolSchema(CompleteInputSchema),
        output: toToolSchema(CompleteOutputSchema),
        options: { namespace: "workflows", codemode: true, permission: "workflows" },
        execute: async (input) => {
          try {
            const run = store.complete(input);
            await emitUpdated(run);
            return {
              output: {
                runID: run.runID,
                status: "completed" as const,
                summary: run.summary!,
                stages: run.stages,
              },
            };
          } catch (error) {
            toToolError(error);
          }
        },
      });

      tools.add({
        name: "control",
        description: "Control a workflow run or worker (pause, resume, stop, steer, skip_worker).",
        input: toToolSchema(ControlInputSchema),
        output: toToolSchema(ControlOutputSchema),
        options: { namespace: "workflows", codemode: true, permission: "workflows" },
        execute: async (input) => {
          try {
            const res = await runner.control(input);
            return {
              output: {
                runID: res.run.runID,
                status: res.run.status,
                action: input.action,
                ...(res.worker ? { worker: res.worker } : {}),
              },
            };
          } catch (error) {
            toToolError(error);
          }
        },
      });

      tools.add({
        name: "status",
        description: "Inspect a specific workflow run or list recent workflow runs.",
        input: toToolSchema(StatusInputSchema),
        output: toToolSchema(StatusOutputSchema),
        options: { namespace: "workflows", codemode: true, permission: "workflows" },
        execute: async (input) => {
          try {
            if (input.runID !== undefined) {
              return { output: { run: store.getRun(input.runID) } };
            }
            return { output: { runs: store.listRuns(input.limit) } };
          } catch (error) {
            toToolError(error);
          }
        },
      });
    });

    const skillReg = await ctx.skill.transform((skills) => {
      skills.add({
        id: "workflows" as any,
        name: "workflows" as any,
        description: "Orchestrate /swarm parallel tasks and /teamwork gated workflows across child sessions.",
        autoinvoke: false,
        path: join(import.meta.dir, "SKILL.md") as any,
        content: WORKFLOWS_SKILL,
      });
    });

    const commandReg = await ctx.command.transform((commands) => {
      commands.add({
        name: "swarm",
        description: "Run independent tasks in parallel worker sessions via workflows.swarm",
        execute: async (input) => {
          const args = input.prompt.text.trim();
          const text = args
            ? `Load the \`workflows\` skill and use \`workflows.swarm\` to execute these independent tasks in parallel worker sessions:\n\n${args}`
            : "Load the `workflows` skill and use `workflows.swarm` to run independent tasks in parallel worker sessions. Ask what tasks to parallelize if no goal was provided.";
          await ctx.session.prompt({
            ...input.prompt,
            sessionID: input.sessionID,
            text,
            delivery: input.delivery,
          });
        },
      });

      commands.add({
        name: "teamwork",
        description: "Run a staged teamwork workflow (plan -> implement -> verify -> review) with enforced gates",
        execute: async (input) => {
          const args = input.prompt.text.trim();
          const text = args
            ? `Load the \`workflows\` skill and use \`workflows.start\` (teamwork mode) to drive this goal through gated stages (\`plan -> implement -> verify -> review\`) using \`dispatch\`, \`verify\`, \`advance\`, and \`complete\`:\n\n${args}`
            : "Load the `workflows` skill and use `workflows.start` (teamwork mode) to drive a staged workflow (`plan -> implement -> verify -> review`) through `dispatch`, `verify`, `advance`, and `complete`. Ask for the goal if none was provided.";
          await ctx.session.prompt({
            ...input.prompt,
            sessionID: input.sessionID,
            text,
            delivery: input.delivery,
          });
        },
      });
    });

    const subscription = new AbortController();
    void (async () => {
      for await (const event of ctx.event.subscribe({ signal: subscription.signal })) {
        if (event.type !== "session.deleted") continue;
        await runner.abortParentSession(event.data.sessionID);
      }
    })().catch((error) => {
      if (!subscription.signal.aborted) {
        console.error("workflows: event subscription failed", error);
      }
    });

    return async () => {
      subscription.abort();
      await runner.dispose();
      await Promise.allSettled([
        rpc?.dispose(),
        toolReg.dispose(),
        skillReg.dispose(),
        commandReg.dispose(),
      ]);
      store.close();
    };
  },
});
