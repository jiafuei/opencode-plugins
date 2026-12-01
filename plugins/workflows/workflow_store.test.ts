import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Schema } from "effect";
import {
  AdvanceInputSchema,
  CompleteInputSchema,
  IDSchema,
  retryClassification,
  retryDecision,
  StartInputSchema,
  StatusInputSchema,
  SwarmInputSchema,
  tokenUsage,
  toToolSchema,
  VerifyInputSchema,
  WaitInputSchema,
  workflowDBPath,
  workflowMessageID,
  workflowProjectDirectory,
  workflowSessionID,
} from "./workflow_shared.ts";
import { WorkflowStore, WorkflowStoreError, type WorkflowErrorCode } from "./workflow_store.ts";

const tempDirs: string[] = [];

function makeTempDBPath(): string {
  const dir = mkdtempSync(join(tmpdir(), "opencode-workflows-test-"));
  tempDirs.push(dir);
  return join(dir, "workflows.sqlite");
}

function expectStoreError(fn: () => unknown, code: WorkflowErrorCode, hintIncludes?: string): WorkflowStoreError {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(WorkflowStoreError);
    const storeErr = err as WorkflowStoreError;
    expect(storeErr.code).toBe(code);
    if (hintIncludes) expect(storeErr.hint).toContain(hintIncludes);
    return storeErr;
  }
  expect.unreachable(`Expected WorkflowStoreError(${code})`);
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("workflow_shared", () => {
  test("emits draft-2020-12 JSON schemas with field descriptions and rejects invalid boundary inputs", () => {
    const swarmJson = toToolSchema(SwarmInputSchema)["~standard"].jsonSchema.input({ target: "draft-2020-12" }) as {
      properties: Record<string, { description?: string }>;
      required: string[];
    };
    expect(swarmJson.required).toContain("tasks");
    expect(swarmJson.properties.concurrency?.description).toContain("Maximum concurrent workers");
    expect(swarmJson.properties.wait?.description).toContain("Wait for all workers");

    const startJson = toToolSchema(StartInputSchema)["~standard"].jsonSchema.input({ target: "draft-2020-12" }) as {
      properties: { stages?: { anyOf?: Array<{ items?: { properties?: Record<string, { description?: string }> } }>; items?: { properties?: Record<string, { description?: string }> } } };
    };
    const stageProps =
      startJson.properties.stages?.items?.properties ??
      startJson.properties.stages?.anyOf?.find((entry) => entry.items)?.items?.properties;
    expect(stageProps?.minCompletedWorkers?.description).toContain("Minimum completed workers");

    const waitJson = toToolSchema(WaitInputSchema)["~standard"].jsonSchema.input({ target: "draft-2020-12" }) as {
      properties: Record<string, { description?: string }>;
    };
    expect(waitJson.properties.timeoutMs?.description).toContain("Maximum wait duration");

    const statusJson = toToolSchema(StatusInputSchema)["~standard"].jsonSchema.input({ target: "draft-2020-12" }) as {
      properties: Record<string, { description?: string }>;
    };
    expect(statusJson.properties.limit?.description).toContain("Maximum number of runs");

    const decode = <S extends Schema.Top & { readonly DecodingServices: never }>(s: S, v: unknown) =>
      Schema.decodeUnknownSync(s)(v);
    expect(decode(IDSchema, "1-plan")).toBe("1-plan");
    expect(() => decode(IDSchema, "-bad")).toThrow();
    expect(() => decode(IDSchema, "has/slash")).toThrow();
    expect(() => decode(SwarmInputSchema, { tasks: [] })).toThrow();
    expect(() => decode(SwarmInputSchema, { tasks: [{ prompt: "   " }] })).toThrow();
    expect(() => decode(SwarmInputSchema, { tasks: [{ prompt: "ok" }], concurrency: 0 })).toThrow();
    expect(() => decode(SwarmInputSchema, { tasks: [{ prompt: "ok" }], concurrency: 17 })).toThrow();
    expect(() => decode(StartInputSchema, { goal: "  " })).toThrow();
    expect(() => decode(StartInputSchema, { goal: "Build", stages: [] })).toThrow();
    expect(() => decode(VerifyInputSchema, { runID: "r1", command: "", passed: true, output: "ok" })).toThrow();
    expect(() => decode(CompleteInputSchema, { runID: "r1", summary: "   " })).toThrow();
    expect(() => decode(AdvanceInputSchema, { runID: "" })).toThrow();
  });

  test("preserves ID sort order, DB paths, tokenUsage normalization, and retry classification", () => {
    expect(workflowProjectDirectory("global", "/tmp/a")).not.toBe(workflowProjectDirectory("global", "/tmp/b"));
    expect(workflowDBPath("my-proj", "/repo")).toEndWith("/my-proj/workflows.sqlite");

    expect(workflowSessionID(1_700_000_000_100) < workflowSessionID(1_700_000_000_000)).toBe(true);
    expect(workflowMessageID(1_700_000_000_100) > workflowMessageID(1_700_000_000_000)).toBe(true);

    expect(tokenUsage({ input: 10, output: 5, reasoning: 2, cache: { read: 3, write: 1 } })).toEqual({
      input: 10,
      output: 5,
      reasoning: 2,
      cacheRead: 3,
      cacheWrite: 1,
      total: 17,
    });
    expect(tokenUsage({ input: "bad", output: 10, reasoning: Number.NaN, cacheRead: Infinity })).toEqual({
      input: 0,
      output: 10,
      reasoning: 0,
      cacheRead: 0,
      cacheWrite: 0,
      total: 10,
    });
    expect(tokenUsage(null)).toBeUndefined();

    expect(retryClassification({ statusCode: 429 })).toBe("transient");
    expect(retryClassification({ statusCode: 401 })).toBe("none");
    expect(retryClassification(new Error("Structured JSON parse failure"))).toBe("structured");

    const cyclicA: Record<string, unknown> = {};
    const cyclicB: Record<string, unknown> = { error: cyclicA };
    cyclicA.error = cyclicB;
    expect(retryClassification(cyclicA)).toBe("none");

    expect(retryDecision(new Error("Request timeout"), 0, false)).toEqual({ kind: "retry", delayMs: 5000 });
    expect(retryDecision(new Error("Request timeout"), 0, true)).toEqual({ kind: "interrupt" });
    expect(retryDecision(new Error("Request timeout"), 99, false)).toEqual({ kind: "fail" });
  });
});

describe("WorkflowStore", () => {
  test("isolates concurrent WAL runs, settles swarms on completion/failure, and rejects duplicate IDs", () => {
    const dbPath = makeTempDBPath();
    const storeA = new WorkflowStore({ dbPath });
    const storeB = new WorkflowStore({ dbPath });

    try {
      const swarm1 = storeA.createSwarmRun({
        runID: "explicit-swarm",
        parentSessionID: "ses_1",
        tasks: [
          { id: "1-lint", title: "Lint", prompt: "Run lint" },
          { title: "Types", prompt: "Check types" },
        ],
      });
      const teamwork1 = storeB.startTeamworkRun({
        parentSessionID: "ses_2",
        goal: "Ship feature",
      });

      expect(swarm1.workers.map((w) => w.workerID)).toEqual(["1-lint", "w1"]);
      expect(teamwork1.stages.map((s) => `${s.id}:${s.status}`)).toEqual([
        "plan:active",
        "implement:pending",
        "verify:pending",
        "review:pending",
      ]);
      expect(storeB.listRuns(10)).toHaveLength(2);

      expectStoreError(
        () => storeA.createSwarmRun({ runID: "explicit-swarm", parentSessionID: "ses_1", tasks: [{ prompt: "x" }] }),
        "INVALID_INPUT",
      );
      expectStoreError(
        () => storeA.startTeamworkRun({ runID: "explicit-swarm", parentSessionID: "ses_1", goal: "dup" }),
        "INVALID_INPUT",
      );

      storeA.startWorker(swarm1.runID, "1-lint", "ses_w1");
      storeA.completeWorker(swarm1.runID, "1-lint", { output: "lint clean" });
      storeB.startWorker(swarm1.runID, "w1", "ses_w2");
      const done = storeB.completeWorker(swarm1.runID, "w1", { output: "types clean" });
      expect(done.status).toBe("completed");
      expect(done.terminalAt).toBeDefined();
      expect(storeA.getRun(teamwork1.runID).status).toBe("running");

      const failingSwarm = storeA.createSwarmRun({
        parentSessionID: "ses_1",
        tasks: [{ id: "ok", prompt: "Pass" }, { id: "bad", prompt: "Fail" }],
      });
      storeA.startWorker(failingSwarm.runID, "ok", "ses_ok");
      storeA.completeWorker(failingSwarm.runID, "ok", { output: "done" });
      storeA.startWorker(failingSwarm.runID, "bad", "ses_bad");
      const failed = storeA.failWorker(failingSwarm.runID, "bad", "Boom");
      expect(failed.status).toBe("failed");
      expect(failed.error).toBe("Boom");
    } finally {
      storeA.close();
      storeB.close();
    }
  });

  test("enforces teamwork active-stage gates, stale verification invalidation, and skip_worker", () => {
    const store = new WorkflowStore({ dbPath: ":memory:" });
    try {
      const run = store.startTeamworkRun({
        parentSessionID: "ses_p",
        goal: "Ship feature",
        stages: [
          { id: "1-plan", title: "Plan", kind: "plan", requireSummary: true, minCompletedWorkers: 0, requireVerification: false },
          { id: "2-impl", title: "Implement", kind: "implement", minCompletedWorkers: 1, requireVerification: true, requireSummary: false },
          { id: "3-review", title: "Review", kind: "review", minCompletedWorkers: 1, requireSummary: true, requireVerification: false },
        ],
      });

      expectStoreError(() => store.complete({ runID: run.runID, summary: "Early" }), "PREMATURE_COMPLETE", "advance");
      expectStoreError(() => store.advance({ runID: run.runID }), "GATE_BLOCKED");
      expectStoreError(() => store.dispatch({ runID: run.runID, stageID: "2-impl", tasks: [{ prompt: "Early" }] }), "STAGE_MISMATCH");

      const adv1 = store.advance({ runID: run.runID, summary: "Plan approved" });
      expect(adv1.currentStage.id).toBe("2-impl");
      expectStoreError(() => store.dispatch({ runID: run.runID, stageID: "1-plan", tasks: [{ prompt: "Late" }] }), "STAGE_MISMATCH");

      expectStoreError(() => store.advance({ runID: run.runID }), "GATE_BLOCKED");
      store.dispatch({ runID: run.runID, tasks: [{ id: "impl-1", prompt: "Write code" }] });
      expectStoreError(() => store.advance({ runID: run.runID }), "GATE_BLOCKED");
      store.startWorker(run.runID, "impl-1", "ses_impl_1");
      expectStoreError(() => store.advance({ runID: run.runID }), "GATE_BLOCKED");
      store.completeWorker(run.runID, "impl-1", { output: "Implemented" });

      expectStoreError(() => store.advance({ runID: run.runID }), "GATE_BLOCKED");
      store.verify({ runID: run.runID, command: "bun test", passed: false, output: "1 failed" });
      expectStoreError(() => store.advance({ runID: run.runID }), "GATE_BLOCKED");

      const passed = store.verify({ runID: run.runID, command: "bun test", passed: true, output: "10 passed" });
      expect(passed.gates.ready).toBe(true);

      // Re-dispatch in same millisecond marks prior verification stale
      const afterDispatch = store.dispatch({
        runID: run.runID,
        tasks: [
          { id: "impl-2", prompt: "Follow-up" },
        ],
      });
      expect(afterDispatch.run.verifications.every((v) => v.stale)).toBe(true);
      expectStoreError(() => store.dispatch({ runID: run.runID, tasks: [{ id: "impl-2", prompt: "Dup" }] }), "DUPLICATE_WORKER_ID");
      expectStoreError(
        () => store.dispatch({ runID: run.runID, tasks: [{ id: "a", prompt: "1" }, { id: "a", prompt: "2" }] }),
        "DUPLICATE_WORKER_ID",
      );

      store.startWorker(run.runID, "impl-2", "ses_impl_2");
      store.completeWorker(run.runID, "impl-2", { output: "Edited" });
      expectStoreError(() => store.advance({ runID: run.runID }), "GATE_BLOCKED");

      store.verify({ runID: run.runID, command: "bun test", passed: true, output: "12 passed" });
      expect(store.advance({ runID: run.runID }).currentStage.id).toBe("3-review");

      expectStoreError(() => store.advance({ runID: run.runID, summary: "Tried advance" }), "FINAL_STAGE", "workflows.complete");

      store.dispatch({ runID: run.runID, tasks: [{ id: "rev-fail", prompt: "Review 1" }] });
      store.startWorker(run.runID, "rev-fail", "ses_rf");
      store.failWorker(run.runID, "rev-fail", "Model error");
      expectStoreError(() => store.complete({ runID: run.runID, summary: "Ship" }), "GATE_BLOCKED");

      store.control({ runID: run.runID, action: "skip_worker", workerID: "rev-fail" });
      expectStoreError(() => store.complete({ runID: run.runID, summary: "Ship" }), "GATE_BLOCKED");

      store.dispatch({ runID: run.runID, tasks: [{ id: "rev-ok", prompt: "Review 2" }] });
      store.startWorker(run.runID, "rev-ok", "ses_ro");
      store.completeWorker(run.runID, "rev-ok", { output: "LGTM" });

      const completed = store.complete({ runID: run.runID, summary: "Shipped" });
      expect(completed.status).toBe("completed");
      expect(completed.stages.every((s) => s.status === "completed")).toBe(true);
      expect(completed.allowedActions).toEqual(["status", "discard"]);
    } finally {
      store.close();
    }
  });

  test("enforces mode/state control transitions and cascading discard", () => {
    const store = new WorkflowStore({ dbPath: ":memory:" });
    try {
      const sw = store.createSwarmRun({ parentSessionID: "ses_p", tasks: [{ id: "w1", prompt: "Work" }] });
      expectStoreError(() => store.dispatch({ runID: sw.runID, stageID: "plan", tasks: [{ prompt: "x" }] }), "STAGE_MISMATCH");
      expectStoreError(() => store.verify({ runID: sw.runID, command: "t", passed: true, output: "ok" }), "INVALID_MODE");
      expectStoreError(() => store.control({ runID: sw.runID, action: "skip_worker", workerID: "w1" }), "INVALID_MODE");
      expectStoreError(() => store.control({ runID: sw.runID, action: "resume" }), "INVALID_TRANSITION");
      expectStoreError(() => store.control({ runID: sw.runID, action: "steer", workerID: "w1", message: "Focus" }), "INVALID_TRANSITION");

      store.startWorker(sw.runID, "w1", "ses_w1");
      const steered = store.control({ runID: sw.runID, action: "steer", workerID: "w1", message: "Check edges" });
      expect(steered.worker?.steering[0]?.status).toBe("queued");
      expect(store.consumeWorkerSteering(sw.runID, "w1").map((s) => s.status)).toEqual(["delivered"]);
      expect(store.consumeWorkerSteering(sw.runID, "w1")).toEqual([]);

      store.control({ runID: sw.runID, action: "pause" });
      expectStoreError(() => store.control({ runID: sw.runID, action: "pause" }), "INVALID_TRANSITION");
      expectStoreError(() => store.control({ runID: sw.runID, action: "steer", workerID: "w1", message: "Wait" }), "INVALID_STATE");
      expectStoreError(() => store.discardRun(sw.runID), "INVALID_STATE", "Stop");

      store.control({ runID: sw.runID, action: "resume" });
      const stopped = store.control({ runID: sw.runID, action: "stop", message: "Cancelled" });
      expect(stopped.run.status).toBe("stopped");
      expect(stopped.run.workers[0]?.status).toBe("stopped");
      expectStoreError(() => store.control({ runID: sw.runID, action: "resume" }), "RUN_TERMINAL");

      expect(store.discardRun(sw.runID)).toBe(true);
      expect(store.findRun(sw.runID)).toBeUndefined();
      expect(store.getEvents(sw.runID)).toEqual([]);

      const tw = store.startTeamworkRun({ parentSessionID: "ses_p", goal: "Paused checks" });
      store.control({ runID: tw.runID, action: "pause" });
      expectStoreError(() => store.dispatch({ runID: tw.runID, tasks: [{ prompt: "x" }] }), "INVALID_STATE");
      expectStoreError(() => store.verify({ runID: tw.runID, command: "t", passed: true, output: "ok" }), "INVALID_STATE");
      expectStoreError(() => store.advance({ runID: tw.runID, summary: "s" }), "INVALID_STATE");
      expectStoreError(() => store.complete({ runID: tw.runID, summary: "s" }), "INVALID_STATE");
    } finally {
      store.close();
    }
  });

  test("recovers interrupted runs on restart and scopes parent-session abort", () => {
    const dbPath = makeTempDBPath();
    const store1 = new WorkflowStore({ dbPath });

    const swRunning = store1.createSwarmRun({ parentSessionID: "ses_1", tasks: [{ id: "sw1", prompt: "Active" }] });
    store1.startWorker(swRunning.runID, "sw1", "ses_sw1");

    const swPausedDone = store1.createSwarmRun({ parentSessionID: "ses_1", tasks: [{ id: "sw2", prompt: "Active" }] });
    store1.startWorker(swPausedDone.runID, "sw2", "ses_sw2");
    store1.control({ runID: swPausedDone.runID, action: "pause" });

    const swPausedPending = store1.createSwarmRun({
      parentSessionID: "ses_1",
      tasks: [{ id: "w1", prompt: "Running" }, { id: "w2", prompt: "Pending" }],
    });
    store1.startWorker(swPausedPending.runID, "w1", "ses_w1");
    store1.control({ runID: swPausedPending.runID, action: "pause" });

    const twRunning = store1.startTeamworkRun({ parentSessionID: "ses_1", goal: "Teamwork running" });
    store1.dispatch({ runID: twRunning.runID, tasks: [{ id: "tw1", prompt: "Active" }] });
    store1.startWorker(twRunning.runID, "tw1", "ses_tw1");

    const twOther = store1.startTeamworkRun({ parentSessionID: "ses_2", goal: "Other session" });
    store1.dispatch({ runID: twOther.runID, tasks: [{ id: "tw2", prompt: "Pending" }] });
    store1.control({ runID: twOther.runID, action: "pause" });
    store1.close();

    const store2 = new WorkflowStore({ dbPath });
    try {
      const recovered = store2.recoverInterruptedRuns();
      expect(recovered).toHaveLength(5);

      expect(store2.getRun(swRunning.runID).status).toBe("stopped");
      expect(store2.getRun(swPausedDone.runID).status).toBe("stopped");
      expectStoreError(() => store2.control({ runID: swPausedDone.runID, action: "resume" }), "RUN_TERMINAL");

      const resumableSwarm = store2.getRun(swPausedPending.runID);
      expect(resumableSwarm.status).toBe("paused");
      store2.control({ runID: swPausedPending.runID, action: "resume" });
      store2.startWorker(swPausedPending.runID, "w2", "ses_w2");
      expect(store2.completeWorker(swPausedPending.runID, "w2", { output: "Done" }).status).toBe("stopped");

      const twAfter = store2.getRun(twRunning.runID);
      expect(twAfter.status).toBe("paused");
      expect(twAfter.workers[0]?.status).toBe("failed");

      store2.control({ runID: twRunning.runID, action: "resume" });
      const aborted = store2.abortRunsForParentSession("ses_1");
      expect(aborted.map((r) => r.runID)).toEqual([twRunning.runID]);
      expect(store2.getRun(twRunning.runID).status).toBe("stopped");
      expect(store2.getRun(twOther.runID).status).toBe("paused");
    } finally {
      store2.close();
    }
  });
});
