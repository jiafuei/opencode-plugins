import { describe, expect, mock, test } from "bun:test";
import type { RunDetailView, WorkerView } from "./workflow_shared.ts";
import plugin, { availableControls, promptFooterRun } from "./tui.tsx";

function makeWorker(overrides: Partial<WorkerView> = {}): WorkerView {
  return {
    workerID: "w1",
    runID: "run-1",
    stageID: "implement",
    title: "Worker 1",
    agent: "general",
    prompt: "Do work",
    status: "running",
    sessionID: "ses-worker-1",
    steering: [],
    createdAt: 100,
    updatedAt: 100,
    ...overrides,
  };
}

function makeRun(overrides: Partial<RunDetailView> = {}): RunDetailView {
  return {
    runID: "run-1",
    mode: "teamwork",
    goal: "Ship feature",
    status: "running",
    parentSessionID: "ses-parent",
    currentStageID: "implement",
    currentStageTitle: "Implement",
    stageIndex: 1,
    totalStages: 4,
    workerCounts: { pending: 0, running: 1, completed: 1, failed: 0, skipped: 0, stopped: 0, total: 2 },
    createdAt: 100,
    updatedAt: 100,
    concurrency: 4,
    parentMessageID: "msg-parent",
    stages: [],
    workers: [makeWorker()],
    verifications: [],
    allowedActions: ["status"],
    ...overrides,
  };
}

describe("workflows TUI plugin", () => {
  test.each([false, true])("waits for workflows server activation (initiallyActive=%s)", async (initiallyActive) => {
    const location = { directory: "/workflow-project" };
    let active = initiallyActive;
    let onPluginUpdated: ((event: { location?: { directory: string } }) => void) | undefined;
    const snapshot = mock(async () => {
      if (!active) throw new Error("RPC is unavailable: workflows");
      return { runs: [] };
    });
    const toast = mock(() => {});
    const unsubscribeData = mock(() => {});

    const cleanup = await plugin.setup({
      location,
      client: {
        rpc: () => ({ snapshot, events: { on: () => () => {} } }),
        plugin: { list: async () => ({ data: active ? [{ id: "workflows", state: { status: "active" } }] : [] }) },
      },
      data: {
        on: (_type: string, callback: typeof onPluginUpdated) => {
          onPluginUpdated = callback;
          return unsubscribeData;
        },
      },
      ui: { toast: { show: toast }, router: { register: () => () => {} }, slot: () => () => {} },
    } as never);

    try {
      await Bun.sleep(0);
      expect(snapshot).toHaveBeenCalledTimes(initiallyActive ? 1 : 0);

      active = true;
      onPluginUpdated?.({ location: { directory: "/other-project" } });
      await Bun.sleep(0);
      expect(snapshot).toHaveBeenCalledTimes(initiallyActive ? 1 : 0);

      onPluginUpdated?.({ location });
      onPluginUpdated?.({ location });
      await Bun.sleep(0);
      expect(snapshot).toHaveBeenCalledTimes(1);
      expect(toast).not.toHaveBeenCalled();
    } finally {
      await cleanup?.();
    }
    expect(unsubscribeData).toHaveBeenCalledTimes(1);
  });

  test("surfaces failed server plugin activation via toast without calling rpc.snapshot", async () => {
    const snapshot = mock(async () => ({ runs: [] }));
    const toast = mock(() => {});

    const cleanup = await plugin.setup({
      location: { directory: "/workflow-project" },
      client: {
        rpc: () => ({ snapshot, events: { on: () => () => {} } }),
        plugin: { list: async () => ({ data: [{ id: "workflows", state: { status: "failed", error: "db error" } }] }) },
      },
      data: { on: () => () => {} },
      ui: { toast: { show: toast }, router: { register: () => () => {} }, slot: () => () => {} },
    } as never);

    try {
      await Bun.sleep(0);
      expect(snapshot).not.toHaveBeenCalled();
      expect(toast).toHaveBeenCalledTimes(1);
    } finally {
      await cleanup?.();
    }
  });

  test("scopes RPC events by directory, deduplicates status toasts, and refreshes on /workflows", async () => {
    const location = { directory: "/workflow-project" };
    const otherLocation = { directory: "/other-project" };
    const handlers: Record<string, ((event: { location?: { directory: string }; data: Record<string, unknown> }) => void) | undefined> = {};
    const snapshot = mock(async () => ({ runs: [] }));
    const toast = mock(() => {});
    const navigate = mock(() => {});
    const keymapCommands: Array<{ slash?: { name: string }; run: () => void }> = [];

    const cleanup = await plugin.setup({
      location,
      client: {
        rpc: () => ({
          snapshot,
          events: {
            on: (name: string, handler: (event: { location?: { directory: string }; data: Record<string, unknown> }) => void) => {
              handlers[name] = handler;
              return () => {};
            },
          },
        }),
        plugin: { list: async () => ({ data: [{ id: "workflows", state: { status: "active" } }] }) },
      },
      data: { on: () => () => {} },
      keymap: { layer: (factory: () => { commands?: typeof keymapCommands }) => keymapCommands.push(...(factory().commands ?? [])) },
      ui: {
        toast: { show: toast },
        dialog: { clear: () => {} },
        router: { register: () => () => {}, navigate, current: () => ({ type: "home" }) },
        slot: (claim: { append?: string; render: (input: unknown) => unknown }) => {
          if (claim.append === "app") claim.render({});
          return () => {};
        },
      },
    } as never);

    try {
      await Bun.sleep(0);

      handlers.updated?.({ location: otherLocation, data: { run: makeRun({ runID: "other", status: "completed" }) } });
      handlers.updated?.({ location, data: { run: makeRun({ runID: "run-1", status: "running" }) } });
      expect(toast).not.toHaveBeenCalled();

      handlers.updated?.({ location, data: { run: makeRun({ runID: "run-1", status: "paused" }) } });
      handlers.updated?.({ location, data: { run: makeRun({ runID: "run-1", status: "completed" }) } });
      handlers.removed?.({ location: otherLocation, data: { runID: "run-1" } });
      handlers.updated?.({ location, data: { run: makeRun({ runID: "run-1", status: "completed" }) } });
      expect(toast).toHaveBeenCalledTimes(2);

      handlers.removed?.({ location, data: { runID: "run-1" } });
      handlers.updated?.({ location, data: { run: makeRun({ runID: "run-1", status: "completed" }) } });
      expect(toast).toHaveBeenCalledTimes(3);

      keymapCommands.find((cmd) => cmd.slash?.name === "workflows")!.run();
      await Bun.sleep(0);
      expect(snapshot).toHaveBeenCalledTimes(2);
      expect(navigate).toHaveBeenCalledWith({ type: "plugin", name: "workflows", data: undefined });
    } finally {
      await cleanup?.();
    }
  });

  test("selects footer run priority and gates available controls by run/worker state", () => {
    const completed = makeRun({ runID: "done", status: "completed" });
    const paused = makeRun({ runID: "paused", status: "paused" });
    const running = makeRun({ runID: "running", status: "running" });
    expect(promptFooterRun([completed])).toBeUndefined();
    expect(promptFooterRun([completed, paused])).toEqual(paused);
    expect(promptFooterRun([paused, running])).toEqual(running);

    const runningWorker = makeWorker({ workerID: "w-run", status: "running" });
    expect(availableControls(makeRun({ status: "running", workers: [runningWorker] }), runningWorker).map((c) => c.action)).toEqual([
      "pause",
      "stop",
      "steer",
    ]);

    const failedActive = makeWorker({ workerID: "w-fail-active", stageID: "implement", status: "failed" });
    const failedOld = makeWorker({ workerID: "w-fail-old", stageID: "plan", status: "failed" });
    const pausedTw = makeRun({ status: "paused", currentStageID: "implement", workers: [failedActive, failedOld] });
    expect(availableControls(pausedTw, failedActive).map((c) => c.action)).toEqual(["resume", "stop", "skip_worker"]);
    expect(availableControls(pausedTw, failedOld).map((c) => c.action)).toEqual(["resume", "stop"]);

    const swarmWorker = makeWorker({ workerID: "w-swarm", stageID: undefined, status: "failed" });
    const swarmRun = makeRun({ mode: "swarm", status: "running", currentStageID: undefined, workers: [swarmWorker] });
    expect(availableControls(swarmRun, swarmWorker).map((c) => c.action)).toEqual(["pause", "stop"]);

    for (const terminal of ["completed", "failed", "stopped"] as const) {
      expect(availableControls(makeRun({ status: terminal }), failedActive).map((c) => c.action)).toEqual(["discard"]);
    }
  });
});
