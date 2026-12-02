import { afterEach, describe, expect, test } from "bun:test";
import * as Tool from "@opencode/plugin/promise/tool";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import plugin from "./server.ts";
import { WorkflowRunner } from "./workflow_runner.ts";
import { RETRY_DELAYS_MS, workflowDBPath, type RunDetailView } from "./workflow_shared.ts";
import { WorkflowStore } from "./workflow_store.ts";
import { WorkflowsRpc, type RpcOutcome } from "./workflows_rpc.ts";

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

interface MockSessionRecord {
  id: string;
  title?: string;
  agent?: string;
  model?: { id: string; providerID: string; variant?: string };
  metadata?: Record<string, unknown>;
  archived?: boolean;
  permissions?: Array<{ action: string; resource: string; effect: "allow" | "deny" | "ask" }>;
  tokens?: { input: number; output: number; reasoning: number; cache: { read: number; write: number } };
  prompts: Array<{ id?: string | null; text: string; delivery?: string | null }>;
  interrupted: number;
}

function createHarness(options?: {
  pluginOptions?: Record<string, unknown>;
  useXdgDataHome?: boolean;
  agents?: Array<{ id: string; name: string }>;
  parentPermissions?: Array<{ action: string; resource: string; effect: "allow" | "deny" | "ask" }>;
  parentModel?: { id: string; providerID: string; variant?: string };
  onWait?: (session: MockSessionRecord, waitIndex: number, signal?: AbortSignal) => Promise<void> | void;
  onReply?: (session: MockSessionRecord, contextIndex: number) => Array<{ type: string; content?: unknown; error?: unknown }>;
}) {
  const dir = mkdtempSync(join(tmpdir(), "opencode-workflows-m2-"));
  const prevXdg = process.env.XDG_DATA_HOME;
  if (options?.useXdgDataHome) process.env.XDG_DATA_HOME = join(dir, "xdg-data");

  const sessions = new Map<string, MockSessionRecord>();
  sessions.set("ses-parent", {
    id: "ses-parent",
    title: "Parent Session",
    model: options?.parentModel ?? { providerID: "anthropic", id: "claude-sonnet-4" },
    permissions: options?.parentPermissions ?? [
      { action: "external_directory", resource: "/tmp/shared", effect: "allow" },
      { action: "bash", resource: "rm -rf *", effect: "deny" },
      { action: "read", resource: "*", effect: "allow" },
    ],
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    prompts: [],
    interrupted: 0,
  });

  const namespaces: Array<{ name: string; description: string }> = [];
  const tools = new Map<string, any>();
  const skills = new Map<string, any>();
  const commands = new Map<string, any>();
  const rpcEvents: Array<{ event: string; payload: unknown }> = [];
  let rpcHandlers: Record<string, (input: any, ctx: any) => Promise<any>> | undefined;

  const eventQueue: Array<{ type: string; data: any }> = [];
  let eventWaiter: ((item: { type: string; data: any } | null) => void) | undefined;
  let eventClosed = false;
  const waitCounts = new Map<string, number>();
  const contextCounts = new Map<string, number>();

  const ctx = {
    app: { name: "opencode-test", version: "0.0.0" },
    location: { directory: dir, project: { id: "proj-test" } },
    options: options?.useXdgDataHome ? (options?.pluginOptions ?? {}) : { storageDir: dir, ...(options?.pluginOptions ?? {}) },
    agent: {
      list: async () => ({
        location: { directory: dir },
        data: (options?.agents ?? []).map((a) => ({ id: a.id, name: a.name, mode: "all", hidden: false })),
      }),
    },
    model: { list: async () => ({ location: { directory: dir }, data: [] }) },
    command: {
      transform: async (cb: (editor: any) => void) => {
        cb({ add: (def: any) => commands.set(def.name, def) });
        return { dispose: async () => {} };
      },
    },
    skill: {
      transform: async (cb: (editor: any) => void) => {
        cb({ add: (skill: any) => skills.set(skill.id, skill) });
        return { dispose: async () => {} };
      },
    },
    tool: {
      transform: async (cb: (editor: any) => void) => {
        cb({
          namespace: (ns: { name: string; description: string }) => namespaces.push(ns),
          add: (tool: any) => tools.set(tool.name, tool),
        });
        return { dispose: async () => {} };
      },
    },
    rpc: {
      register: async (_def: typeof WorkflowsRpc, handlers: any) => {
        rpcHandlers = handlers;
        return {
          dispose: async () => {},
          events: { emit: async (event: string, payload: unknown) => { rpcEvents.push({ event, payload }); } },
        };
      },
    },
    event: {
      subscribe: (opts?: { signal?: AbortSignal }) => ({
        async *[Symbol.asyncIterator]() {
          const onAbort = () => {
            eventClosed = true;
            eventWaiter?.(null);
          };
          opts?.signal?.addEventListener("abort", onAbort, { once: true });
          try {
            while (!eventClosed && !opts?.signal?.aborted) {
              if (eventQueue.length > 0) {
                yield eventQueue.shift()!;
                continue;
              }
              const next = await new Promise<{ type: string; data: any } | null>((res) => { eventWaiter = res; });
              eventWaiter = undefined;
              if (!next) break;
              yield next;
            }
          } finally {
            opts?.signal?.removeEventListener("abort", onAbort);
          }
        },
      }),
    },
    session: {
      create: async (input: any) => {
        const rec: MockSessionRecord = {
          id: input.id,
          title: input.title,
          agent: input.agent,
          model: input.model,
          metadata: input.metadata,
          permissions: input.permissions,
          tokens: { input: 100, output: 50, reasoning: 10, cache: { read: 20, write: 5 } },
          prompts: [],
          interrupted: 0,
        };
        sessions.set(rec.id, rec);
        return rec;
      },
      get: async ({ sessionID }: { sessionID: string }) => {
        const rec = sessions.get(sessionID);
        if (!rec) throw new Error(`Session '${sessionID}' not found`);
        return rec;
      },
      update: async ({ sessionID, archived }: { sessionID: string; archived: boolean }) => {
        const rec = sessions.get(sessionID);
        if (!rec) throw new Error(`Session '${sessionID}' not found`);
        rec.archived = archived;
      },
      prompt: async (input: any) => {
        let rec = sessions.get(input.sessionID);
        if (!rec) {
          rec = { id: input.sessionID, prompts: [], interrupted: 0 };
          sessions.set(input.sessionID, rec);
        }
        rec.prompts.push({ id: input.id, text: input.text, delivery: input.delivery });
        return { id: input.id ?? "msg-1", text: input.text };
      },
      wait: async ({ sessionID }: { sessionID: string }, reqOpts?: { signal?: AbortSignal }) => {
        const rec = sessions.get(sessionID);
        if (!rec) throw new Error(`Session '${sessionID}' not found`);
        const idx = waitCounts.get(sessionID) ?? 0;
        waitCounts.set(sessionID, idx + 1);
        await options?.onWait?.(rec, idx, reqOpts?.signal);
      },
      context: async ({ sessionID }: { sessionID: string }) => {
        const rec = sessions.get(sessionID);
        if (!rec) throw new Error(`Session '${sessionID}' not found`);
        const idx = contextCounts.get(sessionID) ?? 0;
        contextCounts.set(sessionID, idx + 1);
        if (options?.onReply) return options.onReply(rec, idx);
        return [
          { type: "user", text: rec.prompts[rec.prompts.length - 1]?.text ?? "" },
          { type: "assistant", content: [{ type: "text", text: `Done: ${rec.title ?? rec.id} (turn ${idx + 1})` }] },
        ];
      },
      interrupt: async ({ sessionID }: { sessionID: string }) => {
        const rec = sessions.get(sessionID);
        if (rec) rec.interrupted++;
        return { interrupted: Boolean(rec) };
      },
    },
  };

  let cleanup: (() => Promise<void> | void) | undefined;

  return {
    dir,
    ctx,
    sessions,
    namespaces,
    tools,
    skills,
    commands,
    rpcEvents,
    async start() {
      cleanup = (await plugin.setup(ctx as any)) ?? undefined;
    },
    async stop() {
      await cleanup?.();
      if (options?.useXdgDataHome) {
        if (prevXdg === undefined) delete process.env.XDG_DATA_HOME;
        else process.env.XDG_DATA_HOME = prevXdg;
      }
      rmSync(dir, { recursive: true, force: true });
    },
    emitEvent(type: string, data: any) {
      const event = { type, data };
      if (eventWaiter) eventWaiter(event);
      else eventQueue.push(event);
    },
    async callTool<T = any>(name: string, input: any, overrides?: { sessionID?: string; signal?: AbortSignal }): Promise<T> {
      const tool = tools.get(name);
      if (!tool) throw new Error(`Tool '${name}' not registered`);
      const result = await tool.execute(input, {
        sessionID: overrides?.sessionID ?? "ses-parent",
        agent: "build",
        messageID: "msg-parent",
        id: "call-1",
        signal: overrides?.signal ?? new AbortController().signal,
        progress: async () => {},
      });
      return result.output as T;
    },
    async callRpc<T = any>(method: string, input: any = {}): Promise<T> {
      if (!rpcHandlers?.[method]) throw new Error(`RPC method '${method}' not registered`);
      return (await rpcHandlers[method](input, { signal: new AbortController().signal, error: (e: unknown) => e })) as T;
    },
  };
}

const harnesses: Array<ReturnType<typeof createHarness>> = [];
const tempDirs: string[] = [];

afterEach(async () => {
  while (harnesses.length > 0) await harnesses.pop()!.stop();
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function track<T extends ReturnType<typeof createHarness>>(h: T): T {
  harnesses.push(h);
  return h;
}

describe("workflows server plugin", () => {
  test("registers Code Mode tools, embedded skill, and slash commands without querying catalogs at setup", async () => {
    let agentListCalled = false;
    let modelListCalled = false;
    const h = track(createHarness());
    h.ctx.agent.list = async () => {
      agentListCalled = true;
      return { location: { directory: h.dir }, data: [] };
    };
    h.ctx.model.list = async () => {
      modelListCalled = true;
      return { location: { directory: h.dir }, data: [] };
    };
    await h.start();

    expect(agentListCalled).toBe(false);
    expect(modelListCalled).toBe(false);
    expect(h.namespaces.map((n) => n.name)).toEqual(["workflows"]);

    const expectedTools = ["swarm", "start", "dispatch", "wait", "verify", "advance", "complete", "control", "status"];
    expect([...h.tools.keys()].sort()).toEqual([...expectedTools].sort());
    for (const name of expectedTools) {
      const t = h.tools.get(name);
      expect(t.options).toEqual({
        namespace: "workflows",
        codemode: true,
        permission: "workflows",
        ...(name === "swarm" || name === "start" ? { pinned: true } : {}),
      });
      expect(t.input).toBeDefined();
      expect(t.output).toBeDefined();
    }

    const skill = h.skills.get("workflows");
    expect(skill?.autoinvoke).toBe(false);
    expect(skill?.content).toContain("workflows.swarm");
    expect(skill?.content).toContain("workflows.start");

    await h.commands.get("swarm").execute({ sessionID: "ses-parent", prompt: { text: "inspect auth" }, delivery: "queue" });
    await h.commands.get("teamwork").execute({ sessionID: "ses-parent", prompt: { text: "add oauth" }, delivery: "steer" });
    const prompts = h.sessions.get("ses-parent")!.prompts;
    expect(prompts[0]!.text).toContain("inspect auth");
    expect(prompts[1]!.text).toContain("add oauth");
    expect(prompts[1]!.delivery).toBe("steer");
  });

  test("executes /swarm clamping concurrency ceiling, inheriting permissions/model, and supporting wait filters", async () => {
    let active = 0;
    let peak = 0;
    const gate = deferred<void>();
    const h = track(
      createHarness({
        pluginOptions: { max_concurrency: 2 },
        parentModel: { providerID: "anthropic", id: "claude-sonnet-4", variant: "high" },
        agents: [{ id: "general", name: "general" }, { id: "reviewer", name: "reviewer" }],
        onWait: async (session) => {
          active++;
          peak = Math.max(peak, active);
          if (session.title?.includes("Slow")) await gate.promise;
          else await Bun.sleep(15);
          active--;
        },
      }),
    );
    await h.start();

    // Explicit concurrency: 16 is clamped to plugin max_concurrency: 2
    const done = await h.callTool("swarm", {
      goal: "Parallel audit",
      concurrency: 16,
      tasks: [
        { id: "t1", title: "Task 1", prompt: "Do 1" },
        { id: "t2", title: "Task 2", prompt: "Do 2", agent: "reviewer", model: { providerID: "openai", modelID: "gpt-5", variant: "high" } },
        { id: "t3", title: "Task 3", prompt: "Do 3" },
        { id: "t4", title: "Task 4", prompt: "Do 4" },
      ],
    });
    expect(done.status).toBe("completed");
    expect(peak).toBe(2);

    const status = await h.callTool("status", { runID: done.runID });
    expect(status.run.workers[0].tokens.total).toBe(160);
    expect(h.sessions.get(done.workers[0].sessionID)!.model).toEqual({
      providerID: "anthropic",
      id: "claude-sonnet-4",
      variant: "high",
    });
    expect(h.sessions.get(done.workers[0].sessionID)!.permissions).toEqual([
      { action: "external_directory", resource: "/tmp/shared", effect: "allow" },
      { action: "bash", resource: "rm -rf *", effect: "deny" },
      { action: "workflows", resource: "*", effect: "deny" },
    ]);
    expect(h.sessions.get(done.workers[1].sessionID)!.model).toEqual({
      providerID: "openai",
      id: "gpt-5",
      variant: "high",
    });

    // wait: false + selective workerIDs + timeoutMs
    const asyncSwarm = await h.callTool("swarm", {
      wait: false,
      tasks: [
        { id: "fast", title: "Fast", prompt: "Quick" },
        { id: "slow", title: "Slow", prompt: "Slow" },
      ],
    });
    expect(asyncSwarm.status).toBe("running");
    expect((await h.callTool("wait", { runID: asyncSwarm.runID, workerIDs: ["fast"] })).workers[0].status).toBe("completed");
    const slowWorker = (await h.callTool("wait", { runID: asyncSwarm.runID, workerIDs: ["slow"], timeoutMs: 20 })).workers[0];
    expect(slowWorker.status).toBe("running");
    expect(h.sessions.get(slowWorker.sessionID)!.archived).toBe(true);
    expect(h.sessions.get("ses-parent")!.archived).toBeUndefined();

    gate.resolve();
    expect((await h.callTool("wait", { runID: asyncSwarm.runID })).status).toBe("completed");
  });

  test("runs /teamwork gated lifecycle, custom 1-stage completion, and Tool.Error boundaries", async () => {
    const h = track(createHarness({ agents: [{ id: "general", name: "general" }] }));
    await h.start();

    const started = await h.callTool("start", { goal: "Ship feature X" });
    expect(started.currentStage.id).toBe("plan");

    const badAgentErr = await h
      .callTool("dispatch", { runID: started.runID, tasks: [{ prompt: "Plan", agent: "nonexistent" }] })
      .catch((e) => e);
    expect(badAgentErr).toBeInstanceOf(Tool.Error);
    expect(badAgentErr.metadata).toMatchObject({ code: "INVALID_INPUT" });

    await expect(h.callTool("complete", { runID: started.runID, summary: "Early" })).rejects.toMatchObject({
      metadata: { code: "PREMATURE_COMPLETE" },
    });
    await expect(h.callTool("advance", { runID: started.runID })).rejects.toMatchObject({
      metadata: { code: "GATE_BLOCKED" },
    });
    await expect(
      h.callTool("dispatch", { runID: started.runID, stageID: "implement", tasks: [{ prompt: "Early" }] }),
    ).rejects.toMatchObject({ metadata: { code: "STAGE_MISMATCH" } });

    await h.callTool("advance", { runID: started.runID, summary: "Scoped plan" });
    const impl = await h.callTool("dispatch", {
      runID: started.runID,
      tasks: [{ id: "impl-1", prompt: "Write code", role: "implementer" }],
    });
    expect(h.sessions.get(impl.workers[0].sessionID)!.prompts[0]!.text).toContain("[Role: implementer]");

    await h.callTool("advance", { runID: started.runID });
    await h.callTool("verify", { runID: started.runID, command: "bun test", passed: false, output: "1 fail" });
    await expect(h.callTool("advance", { runID: started.runID })).rejects.toMatchObject({
      metadata: { code: "GATE_BLOCKED" },
    });

    await h.callTool("verify", { runID: started.runID, command: "bun test", passed: true, output: "pass" });
    await h.callTool("dispatch", { runID: started.runID, tasks: [{ id: "fix-1", prompt: "Tweak" }] });
    await expect(h.callTool("advance", { runID: started.runID })).rejects.toMatchObject({
      metadata: { code: "GATE_BLOCKED" },
    });

    await h.callTool("verify", { runID: started.runID, command: "bun test", passed: true, output: "all pass" });
    await h.callTool("advance", { runID: started.runID });
    await h.callTool("dispatch", { runID: started.runID, tasks: [{ id: "rev-1", prompt: "Review" }] });
    await expect(h.callTool("advance", { runID: started.runID, summary: "Reviewed" })).rejects.toMatchObject({
      metadata: { code: "FINAL_STAGE" },
    });

    const completed = await h.callTool("complete", { runID: started.runID, summary: "Shipped" });
    expect(completed.status).toBe("completed");

    // Custom 1-stage pipeline completes directly without advance
    const oneStage = await h.callTool("start", {
      goal: "Single stage",
      stages: [{ id: "only", title: "Only", minCompletedWorkers: 0, requireSummary: true }],
    });
    expect((await h.callTool("complete", { runID: oneStage.runID, summary: "Done" })).status).toBe("completed");
  });

  test("handles live steering, pause/resume, stop interruption, and skip_worker", async () => {
    const w1Started = deferred<void>();
    const w1Release = deferred<void>();
    const h = track(
      createHarness({
        pluginOptions: { maxConcurrency: 1 },
        onWait: async (session) => {
          if (session.title?.includes("Worker1")) {
            w1Started.resolve();
            await w1Release.promise;
          }
        },
      }),
    );
    await h.start();

    const swarm = await h.callTool("swarm", {
      wait: false,
      tasks: [{ id: "w1", title: "Worker1", prompt: "First" }, { id: "w2", title: "Worker2", prompt: "Second" }],
    });
    await w1Started.promise;

    const steered = await h.callTool("control", {
      runID: swarm.runID,
      action: "steer",
      workerID: "w1",
      message: "Check edges",
    });
    expect(steered.worker.steering[0].status).toBe("delivered");
    expect(h.sessions.get(steered.worker.sessionID)!.prompts[1]).toMatchObject({
      text: "Check edges",
      delivery: "steer",
    });

    expect((await h.callTool("control", { runID: swarm.runID, action: "pause" })).status).toBe("paused");
    w1Release.resolve();
    await Bun.sleep(25);
    const mid = await h.callTool("status", { runID: swarm.runID });
    expect(mid.run.workers.find((w: any) => w.workerID === "w1").status).toBe("completed");
    expect(mid.run.workers.find((w: any) => w.workerID === "w2").status).toBe("pending");

    await h.callTool("control", { runID: swarm.runID, action: "resume" });
    expect((await h.callTool("wait", { runID: swarm.runID })).status).toBe("completed");

    // Stop interrupts active worker session
    const stopStarted = deferred<void>();
    const stopGate = deferred<void>();
    const h2 = track(
      createHarness({
        onWait: async (_session, _idx, signal) => {
          stopStarted.resolve();
          await new Promise<void>((res) => {
            signal?.addEventListener("abort", () => res(), { once: true });
            void stopGate.promise.then(res);
          });
        },
      }),
    );
    await h2.start();
    const run2 = await h2.callTool("swarm", { wait: false, tasks: [{ id: "s1", prompt: "Long" }] });
    await stopStarted.promise;
    expect((await h2.callTool("control", { runID: run2.runID, action: "stop" })).status).toBe("stopped");
    expect(h2.sessions.get(run2.workers[0].sessionID)!.interrupted).toBe(1);
    stopGate.resolve();

    // skip_worker unblocks failed teamwork worker
    const h3 = track(
      createHarness({ onReply: () => [{ type: "assistant", content: [], error: { type: "FatalError", message: "Bad input" } }] }),
    );
    await h3.start();
    const tw = await h3.callTool("start", {
      goal: "Skip test",
      stages: [{ id: "impl", title: "Impl", minCompletedWorkers: 0 }, { id: "done", title: "Done", minCompletedWorkers: 0 }],
    });
    expect((await h3.callTool("dispatch", { runID: tw.runID, tasks: [{ id: "bad", prompt: "Fail" }] })).workers[0].status).toBe("failed");
    expect((await h3.callTool("control", { runID: tw.runID, action: "skip_worker", workerID: "bad" })).worker.status).toBe("skipped");
    expect((await h3.callTool("advance", { runID: tw.runID })).currentStage.id).toBe("done");
  });

  test("WorkflowRunner retries transient errors, fails untyped UnknownError immediately, and ignores external transition races", async () => {
    const dir = mkdtempSync(join(tmpdir(), "opencode-workflows-runner-"));
    tempDirs.push(dir);
    const store = new WorkflowStore({ dbPath: join(dir, "workflows.sqlite") });

    let attempts = 0;
    const sleeps: number[] = [];
    const runner = new WorkflowRunner({
      store,
      sleep: async (ms) => { sleeps.push(ms); },
      session: {
        get: async () => ({ tokens: { input: 10, output: 5, reasoning: 0, cache: { read: 0, write: 0 } } }),
        create: async () => ({}),
        update: async () => {},
        prompt: async () => ({}),
        wait: async () => {
          attempts++;
          if (attempts <= 2) throw Object.assign(new Error("Service Unavailable"), { status: 503 });
        },
        context: async () => [{ type: "assistant", content: [{ type: "text", text: "Recovered" }] }],
        interrupt: async () => ({ interrupted: true }),
      } as any,
    });

    const run1 = store.createSwarmRun({ parentSessionID: "ses-p", tasks: [{ id: "r1", prompt: "Flaky" }] });
    runner.scheduleRun(run1.runID);
    const done1 = await runner.waitForRun(run1.runID);
    expect(done1.status).toBe("completed");
    expect(sleeps).toEqual([RETRY_DELAYS_MS[0], RETRY_DELAYS_MS[1]]);

    // Untyped UnknownError with "timeout" message fails without retry backoff
    const sleeps2: number[] = [];
    const crashGate = deferred<void>();
    const runner2 = new WorkflowRunner({
      store,
      sleep: async (ms) => { sleeps2.push(ms); },
      session: {
        get: async () => ({}),
        create: async () => ({}),
        update: async () => {},
        prompt: async () => ({}),
        wait: async ({ sessionID }: { sessionID: string }) => {
          if (sessionID) await crashGate.promise;
        },
        context: async () => [
          { type: "assistant", content: [], error: { type: "UnknownError", message: "timeout" } },
        ],
        interrupt: async () => ({ interrupted: true }),
      } as any,
    });

    crashGate.resolve();
    const run2 = store.createSwarmRun({ parentSessionID: "ses-p", tasks: [{ id: "r2", prompt: "Fail fast" }] });
    runner2.scheduleRun(run2.runID);
    const done2 = await runner2.waitForRun(run2.runID);
    expect(done2.status).toBe("failed");
    expect(sleeps2).toEqual([]);

    // External crash recovery while worker is mid-turn does not throw unhandled INVALID_TRANSITION
    const raceStarted = deferred<void>();
    const raceRelease = deferred<void>();
    const runner3 = new WorkflowRunner({
      store,
      session: {
        get: async () => ({}),
        create: async () => ({}),
        update: async () => {},
        prompt: async () => ({}),
        wait: async () => {
          raceStarted.resolve();
          await raceRelease.promise;
        },
        context: async () => [{ type: "assistant", content: [{ type: "text", text: "Late finish" }] }],
        interrupt: async () => ({ interrupted: true }),
      } as any,
    });

    const run3 = store.createSwarmRun({ parentSessionID: "ses-p", tasks: [{ id: "r3", prompt: "Crash race" }] });
    runner3.scheduleRun(run3.runID);
    await raceStarted.promise;
    store.recoverInterruptedRuns();
    raceRelease.resolve();
    await Bun.sleep(20);
    expect(store.getRun(run3.runID).status).toBe("stopped");

    await runner.dispose();
    await runner2.dispose();
    await runner3.dispose();
    store.close();
  });

  test("handles RPC snapshot/control/discard, startup recovery, and parent session deletion", async () => {
    const h = track(createHarness({ useXdgDataHome: true }));
    const seedStore = new WorkflowStore({ dbPath: workflowDBPath("proj-test", h.dir) });
    const seededSwarm = seedStore.createSwarmRun({ runID: "seeded-swarm", parentSessionID: "ses-other", tasks: [{ id: "w1", prompt: "Interrupted" }] });
    seedStore.startWorker(seededSwarm.runID, "w1", "ses-old-1");
    const seededTw = seedStore.startTeamworkRun({ runID: "seeded-tw", goal: "Recoverable", parentSessionID: "ses-other" });
    seedStore.dispatch({ runID: seededTw.runID, tasks: [{ id: "w1", prompt: "Active" }] });
    seedStore.startWorker(seededTw.runID, "w1", "ses-old-2");
    seedStore.close();

    await h.start();

    expect((await h.callRpc<{ runs: RunDetailView[] }>("snapshot")).runs).toHaveLength(2);
    expect((await h.callRpc<{ run: RunDetailView | null }>("getRun", { runID: "seeded-swarm" })).run!.status).toBe("stopped");
    expect((await h.callRpc<{ run: RunDetailView | null }>("getRun", { runID: "seeded-tw" })).run!.status).toBe("paused");
    expect((await h.callRpc<{ run: RunDetailView | null }>("getRun", { runID: "missing" })).run).toBeNull();

    expect(await h.callRpc<RpcOutcome>("control", { runID: "seeded-tw", action: "pause" })).toMatchObject({ status: "ignored" });
    expect(await h.callRpc<RpcOutcome>("control", { runID: "missing", action: "stop" })).toMatchObject({ status: "rejected" });
    expect(await h.callRpc<RpcOutcome>("control", { runID: "seeded-tw", action: "resume" })).toEqual({ status: "accepted" });

    expect(await h.callRpc<RpcOutcome>("discard", { runID: "seeded-tw" })).toMatchObject({ status: "rejected" });
    expect(await h.callRpc<RpcOutcome>("discard", { runID: "missing" })).toMatchObject({ status: "ignored" });
    expect(await h.callRpc<RpcOutcome>("discard", { runID: "seeded-swarm" })).toEqual({ status: "accepted" });
    expect(h.rpcEvents.some((e) => e.event === "removed" && (e.payload as any).runID === "seeded-swarm")).toBe(true);

    // Parent session.deleted stops only that parent's runs and interrupts active workers
    const workerStarted = deferred<void>();
    const h2 = track(
      createHarness({
        onWait: async (_session, _idx, signal) => {
          workerStarted.resolve();
          await new Promise<void>((res) => signal?.addEventListener("abort", () => res(), { once: true }));
        },
      }),
    );
    await h2.start();
    const parentRun = await h2.callTool("swarm", { wait: false, tasks: [{ id: "p1", prompt: "Wait" }] }, { sessionID: "ses-parent" });
    const otherRun = await h2.callTool("start", { goal: "Other" }, { sessionID: "ses-other" });

    await workerStarted.promise;
    h2.emitEvent("session.deleted", { sessionID: "ses-parent" });
    await Bun.sleep(30);

    expect((await h2.callTool("status", { runID: parentRun.runID })).run.status).toBe("stopped");
    expect(h2.sessions.get(parentRun.workers[0].sessionID)!.interrupted).toBe(1);
    expect((await h2.callTool("status", { runID: otherRun.runID })).run.status).toBe("running");

    // dbPath option + maxConcurrency > 16 clamps to 16
    const customDir = mkdtempSync(join(tmpdir(), "opencode-workflows-db-"));
    tempDirs.push(customDir);
    const h3 = track(createHarness({ pluginOptions: { dbPath: join(customDir, "custom.sqlite"), maxConcurrency: 99 } }));
    await h3.start();
    const res3 = await h3.callTool("start", { goal: "Custom DB" });
    expect((await h3.callTool("status", { runID: res3.runID })).run.concurrency).toBe(16);
  });
});
