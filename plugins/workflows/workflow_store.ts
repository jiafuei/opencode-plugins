import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  allowedActionsForRun,
  canDiscardRun,
  DEFAULT_AGENT,
  DEFAULT_MAX_CONCURRENCY,
  DEFAULT_TEAMWORK_STAGES,
  ID_PATTERN,
  isRunTerminal,
  MAX_CONCURRENCY_CAP,
  workflowDBPath,
  type ControlAction,
  type GateStatusView,
  type ModelRef,
  type RunDetailView,
  type RunStatus,
  type RunSummaryView,
  type StageInput,
  type StageKind,
  type StageStatus,
  type StageView,
  type SwarmTaskInput,
  type TeamworkTaskInput,
  type TokenUsage,
  type VerificationView,
  type WorkerCounts,
  type WorkerStatus,
  type WorkerSteeringItem,
  type WorkerView,
  type WorkflowMode,
} from "./workflow_shared.ts";

export interface WorkflowStoreOptions {
  readonly dbPath?: string;
  readonly storageDir?: string;
  readonly projectID?: string;
  readonly directory?: string;
}

export type WorkflowErrorCode =
  | "RUN_NOT_FOUND"
  | "WORKER_NOT_FOUND"
  | "STAGE_MISMATCH"
  | "INVALID_MODE"
  | "INVALID_STATE"
  | "INVALID_TRANSITION"
  | "RUN_TERMINAL"
  | "FINAL_STAGE"
  | "PREMATURE_COMPLETE"
  | "GATE_BLOCKED"
  | "DUPLICATE_WORKER_ID"
  | "INVALID_INPUT";

export class WorkflowStoreError extends Error {
  readonly code: WorkflowErrorCode;
  readonly allowedActions: readonly string[];
  readonly hint?: string;

  constructor(
    code: WorkflowErrorCode,
    message: string,
    allowedActions: readonly string[] = [],
    hint?: string,
  ) {
    super(hint ? `${message} Hint: ${hint}` : message);
    this.name = "WorkflowStoreError";
    this.code = code;
    this.allowedActions = allowedActions;
    if (hint !== undefined) this.hint = hint;
  }
}

export interface WorkflowEventView {
  readonly seq: number;
  readonly runID: string;
  readonly type: string;
  readonly stageID?: string;
  readonly workerID?: string;
  readonly payload: Record<string, unknown>;
  readonly createdAt: number;
}

export interface CreateSwarmRunInput {
  readonly runID?: string;
  readonly goal?: string;
  readonly parentSessionID: string;
  readonly parentMessageID?: string;
  readonly parentModel?: ModelRef;
  readonly concurrency?: number;
  readonly tasks: readonly SwarmTaskInput[];
}

export interface StartTeamworkRunInput {
  readonly runID?: string;
  readonly goal: string;
  readonly parentSessionID: string;
  readonly parentMessageID?: string;
  readonly parentModel?: ModelRef;
  readonly concurrency?: number;
  readonly stages?: readonly StageInput[];
}

export interface DispatchWorkersInput {
  readonly runID: string;
  readonly stageID?: string;
  readonly tasks: readonly TeamworkTaskInput[];
  readonly concurrency?: number;
}

export interface VerifyStageInput {
  readonly runID: string;
  readonly stageID?: string;
  readonly command: string;
  readonly passed: boolean;
  readonly output: string;
}

export interface AdvanceStageInput {
  readonly runID: string;
  readonly stageID?: string;
  readonly summary?: string;
}

export interface CompleteRunInput {
  readonly runID: string;
  readonly summary: string;
}

export interface ControlRunInput {
  readonly runID: string;
  readonly action: ControlAction;
  readonly workerID?: string;
  readonly message?: string;
}

type RunRow = {
  id: string;
  mode: WorkflowMode;
  status: RunStatus;
  goal: string;
  parent_session_id: string;
  parent_message_id: string;
  parent_model_json: string | null;
  current_stage_id: string | null;
  concurrency: number;
  summary: string | null;
  error: string | null;
  created_at: number;
  updated_at: number;
  terminal_at: number | null;
};

type StageRow = {
  id: string;
  run_id: string;
  stage_order: number;
  title: string;
  kind: StageKind;
  status: StageStatus;
  require_verification: number;
  min_completed_workers: number;
  require_summary: number;
  summary: string | null;
  started_at: number | null;
  completed_at: number | null;
};

type WorkerRow = {
  id: string;
  run_id: string;
  stage_id: string | null;
  worker_order: number;
  title: string;
  role: string | null;
  prompt: string;
  agent: string;
  model_json: string | null;
  status: WorkerStatus;
  session_id: string | null;
  output: string | null;
  error: string | null;
  activity: string | null;
  steering_json: string;
  tokens_json: string | null;
  created_at: number;
  started_at: number | null;
  ended_at: number | null;
  updated_at: number;
};

type VerificationRow = {
  seq: number;
  id: string;
  run_id: string;
  stage_id: string;
  command: string;
  passed: number;
  output: string;
  stale: number;
  created_at: number;
};

type EventRow = {
  seq: number;
  run_id: string;
  type: string;
  stage_id: string | null;
  worker_id: string | null;
  payload_json: string;
  created_at: number;
};

const VALID_STAGE_KINDS = new Set<string>(["plan", "implement", "verify", "review", "custom"]);

function assertNonEmpty(value: string | undefined, field: string): string {
  if (!value || !/\S/.test(value)) {
    throw new WorkflowStoreError("INVALID_INPUT", `${field} must be a non-empty string`);
  }
  return value;
}

function assertValidID(value: string, field: string): string {
  if (!ID_PATTERN.test(value)) {
    throw new WorkflowStoreError(
      "INVALID_INPUT",
      `${field} '${value}' must be non-empty and match ${ID_PATTERN.source}`,
    );
  }
  return value;
}

function validateConcurrency(value: number | undefined): number {
  if (value === undefined) return DEFAULT_MAX_CONCURRENCY;
  if (!Number.isInteger(value) || value < 1 || value > MAX_CONCURRENCY_CAP) {
    throw new WorkflowStoreError(
      "INVALID_INPUT",
      `concurrency must be an integer between 1 and ${MAX_CONCURRENCY_CAP}`,
    );
  }
  return value;
}

function parseJson<T>(raw: string | null): T | undefined {
  if (!raw) return undefined;
  return JSON.parse(raw) as T;
}

function resolveStorePath(options?: WorkflowStoreOptions): string {
  if (options?.dbPath !== undefined) return options.dbPath;
  if (options?.storageDir !== undefined) return join(options.storageDir, "workflows.sqlite");
  return workflowDBPath(options?.projectID ?? "global", options?.directory ?? process.cwd());
}

export class WorkflowStore {
  readonly dbPath: string;
  readonly db: Database;

  constructor(options?: WorkflowStoreOptions) {
    this.dbPath = resolveStorePath(options);
    if (this.dbPath !== ":memory:" && this.dbPath !== "") {
      mkdirSync(dirname(this.dbPath), { recursive: true });
    }
    this.db = new Database(this.dbPath, { create: true, strict: true });
    this.db.run("PRAGMA journal_mode = WAL;");
    this.db.run("PRAGMA synchronous = NORMAL;");
    this.db.run("PRAGMA foreign_keys = ON;");
    this.db.run("PRAGMA busy_timeout = 5000;");
    this.migrate();
  }

  private migrate(): void {
    this.db.run(`
      CREATE TABLE IF NOT EXISTS runs (
        id TEXT PRIMARY KEY,
        mode TEXT NOT NULL CHECK (mode IN ('swarm', 'teamwork')),
        status TEXT NOT NULL CHECK (status IN ('running', 'paused', 'completed', 'failed', 'stopped')),
        goal TEXT NOT NULL DEFAULT '',
        parent_session_id TEXT NOT NULL,
        parent_message_id TEXT NOT NULL DEFAULT '',
        parent_model_json TEXT,
        current_stage_id TEXT,
        concurrency INTEGER NOT NULL DEFAULT 4 CHECK (concurrency BETWEEN 1 AND 16),
        summary TEXT,
        error TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        terminal_at INTEGER
      );

      CREATE TABLE IF NOT EXISTS stages (
        id TEXT NOT NULL,
        run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
        stage_order INTEGER NOT NULL CHECK (stage_order >= 0),
        title TEXT NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('plan', 'implement', 'verify', 'review', 'custom')),
        status TEXT NOT NULL CHECK (status IN ('pending', 'active', 'completed')),
        require_verification INTEGER NOT NULL DEFAULT 0 CHECK (require_verification IN (0, 1)),
        min_completed_workers INTEGER NOT NULL DEFAULT 0 CHECK (min_completed_workers >= 0),
        require_summary INTEGER NOT NULL DEFAULT 0 CHECK (require_summary IN (0, 1)),
        summary TEXT,
        started_at INTEGER,
        completed_at INTEGER,
        PRIMARY KEY (run_id, id),
        UNIQUE (run_id, stage_order)
      );

      CREATE TABLE IF NOT EXISTS workers (
        id TEXT NOT NULL,
        run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
        stage_id TEXT,
        worker_order INTEGER NOT NULL CHECK (worker_order >= 0),
        title TEXT NOT NULL,
        role TEXT,
        prompt TEXT NOT NULL,
        agent TEXT NOT NULL DEFAULT 'general',
        model_json TEXT,
        status TEXT NOT NULL CHECK (status IN ('pending', 'running', 'completed', 'failed', 'stopped', 'skipped')),
        session_id TEXT,
        output TEXT,
        error TEXT,
        activity TEXT,
        steering_json TEXT NOT NULL DEFAULT '[]',
        tokens_json TEXT,
        created_at INTEGER NOT NULL,
        started_at INTEGER,
        ended_at INTEGER,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (run_id, id),
        UNIQUE (run_id, worker_order),
        FOREIGN KEY (run_id, stage_id) REFERENCES stages(run_id, id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS verifications (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        id TEXT NOT NULL UNIQUE,
        run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
        stage_id TEXT NOT NULL,
        command TEXT NOT NULL,
        passed INTEGER NOT NULL CHECK (passed IN (0, 1)),
        output TEXT NOT NULL,
        stale INTEGER NOT NULL DEFAULT 0 CHECK (stale IN (0, 1)),
        created_at INTEGER NOT NULL,
        FOREIGN KEY (run_id, stage_id) REFERENCES stages(run_id, id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS events (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
        type TEXT NOT NULL,
        stage_id TEXT,
        worker_id TEXT,
        payload_json TEXT NOT NULL DEFAULT '{}',
        created_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_runs_status_created ON runs(status, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_runs_parent_session ON runs(parent_session_id, status);
      CREATE INDEX IF NOT EXISTS idx_stages_run_order ON stages(run_id, stage_order);
      CREATE INDEX IF NOT EXISTS idx_workers_run_stage ON workers(run_id, stage_id, worker_order);
      CREATE INDEX IF NOT EXISTS idx_workers_run_status ON workers(run_id, status);
      CREATE INDEX IF NOT EXISTS idx_verifications_stage_fresh ON verifications(run_id, stage_id, stale, seq DESC);
      CREATE INDEX IF NOT EXISTS idx_events_run_seq ON events(run_id, seq);
    `);
  }

  close(): void {
    this.db.close();
  }

  createSwarmRun(input: CreateSwarmRunInput): RunDetailView {
    const parentSessionID = assertNonEmpty(input.parentSessionID, "parentSessionID");
    const runID = input.runID !== undefined ? assertValidID(input.runID, "runID") : crypto.randomUUID();
    const concurrency = validateConcurrency(input.concurrency);
    if (!Array.isArray(input.tasks) || input.tasks.length === 0) {
      throw new WorkflowStoreError("INVALID_INPUT", "tasks must contain at least one task");
    }
    const preparedTasks = this.prepareTaskBatch(input.tasks, new Set());
    const goal = input.goal?.trim() || preparedTasks.map((task) => task.title).join("; ");

    return this.db.transaction(() => {
      const existing = this.db.query<{ id: string }, [string]>("SELECT id FROM runs WHERE id = ?").get(runID);
      if (existing) {
        throw new WorkflowStoreError("INVALID_INPUT", `Run id '${runID}' already exists`);
      }
      const now = Date.now();
      this.db
        .query<unknown, [string, string, string, string, string, string, string | null, number, number, number]>(
          `INSERT INTO runs (
            id, mode, status, goal, parent_session_id, parent_message_id, parent_model_json,
            current_stage_id, concurrency, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?)`,
        )
        .run(
          runID,
          "swarm",
          "running",
          goal,
          parentSessionID,
          input.parentMessageID ?? "",
          input.parentModel ? JSON.stringify(input.parentModel) : null,
          concurrency,
          now,
          now,
        );

      this.appendEvent(runID, "run.created", null, null, { mode: "swarm", taskCount: preparedTasks.length }, now);
      this.insertWorkers(runID, null, preparedTasks, 0, now);
      return this.readRunDetailOrThrow(runID);
    }).immediate();
  }

  startTeamworkRun(input: StartTeamworkRunInput): RunDetailView {
    const goal = assertNonEmpty(input.goal, "goal").trim();
    const parentSessionID = assertNonEmpty(input.parentSessionID, "parentSessionID");
    const runID = input.runID !== undefined ? assertValidID(input.runID, "runID") : crypto.randomUUID();
    const concurrency = validateConcurrency(input.concurrency);
    const stageInputs = input.stages ?? DEFAULT_TEAMWORK_STAGES;
    if (!Array.isArray(stageInputs) || stageInputs.length === 0) {
      throw new WorkflowStoreError("INVALID_INPUT", "stages must contain at least one stage");
    }

    const seenStages = new Set<string>();
    const normalizedStages = stageInputs.map((stage) => {
      const id = assertValidID(stage.id, "stage.id");
      if (seenStages.has(id)) {
        throw new WorkflowStoreError("INVALID_INPUT", `Duplicate stage id '${id}'`);
      }
      seenStages.add(id);
      const title = assertNonEmpty(stage.title, `stage '${id}' title`).trim();
      const kind = stage.kind ?? "custom";
      if (!VALID_STAGE_KINDS.has(kind)) {
        throw new WorkflowStoreError("INVALID_INPUT", `Invalid stage kind '${kind}'`);
      }
      const minCompletedWorkers = stage.minCompletedWorkers ?? 0;
      if (!Number.isInteger(minCompletedWorkers) || minCompletedWorkers < 0) {
        throw new WorkflowStoreError(
          "INVALID_INPUT",
          `stage '${id}' minCompletedWorkers must be a non-negative integer`,
        );
      }
      return {
        id,
        title,
        kind,
        requireVerification: Boolean(stage.requireVerification),
        minCompletedWorkers,
        requireSummary: Boolean(stage.requireSummary),
      };
    });

    const firstStage = normalizedStages[0]!;

    return this.db.transaction(() => {
      const existing = this.db.query<{ id: string }, [string]>("SELECT id FROM runs WHERE id = ?").get(runID);
      if (existing) {
        throw new WorkflowStoreError("INVALID_INPUT", `Run id '${runID}' already exists`);
      }
      const now = Date.now();
      this.db
        .query<unknown, [string, string, string, string, string, string, string | null, string, number, number, number]>(
          `INSERT INTO runs (
            id, mode, status, goal, parent_session_id, parent_message_id, parent_model_json,
            current_stage_id, concurrency, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          runID,
          "teamwork",
          "running",
          goal,
          parentSessionID,
          input.parentMessageID ?? "",
          input.parentModel ? JSON.stringify(input.parentModel) : null,
          firstStage.id,
          concurrency,
          now,
          now,
        );

      const insertStage = this.db.query<
        unknown,
        [string, string, number, string, StageKind, StageStatus, number, number, number, number | null]
      >(
        `INSERT INTO stages (
          id, run_id, stage_order, title, kind, status,
          require_verification, min_completed_workers, require_summary, started_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );

      for (let i = 0; i < normalizedStages.length; i++) {
        const stage = normalizedStages[i]!;
        const isFirst = i === 0;
        insertStage.run(
          stage.id,
          runID,
          i,
          stage.title,
          stage.kind,
          isFirst ? "active" : "pending",
          stage.requireVerification ? 1 : 0,
          stage.minCompletedWorkers,
          stage.requireSummary ? 1 : 0,
          isFirst ? now : null,
        );
      }

      this.appendEvent(
        runID,
        "run.created",
        firstStage.id,
        null,
        { mode: "teamwork", stageCount: normalizedStages.length },
        now,
      );
      return this.readRunDetailOrThrow(runID);
    }).immediate();
  }

  dispatch(input: DispatchWorkersInput): { run: RunDetailView; workers: WorkerView[] } {
    assertValidID(input.runID, "runID");
    if (input.stageID !== undefined) assertValidID(input.stageID, "stageID");
    if (input.concurrency !== undefined) validateConcurrency(input.concurrency);
    if (!Array.isArray(input.tasks) || input.tasks.length === 0) {
      throw new WorkflowStoreError("INVALID_INPUT", "tasks must contain at least one task");
    }

    return this.db.transaction(() => {
      const runRow = this.requireRunRow(input.runID);
      this.assertRunRunning(runRow);

      let stageID: string | null = null;
      if (runRow.mode === "swarm") {
        if (input.stageID !== undefined) {
          throw new WorkflowStoreError(
            "STAGE_MISMATCH",
            "Swarm runs do not have stages; omit stageID",
            this.computeAllowedActionsForRow(runRow),
          );
        }
      } else {
        const activeStage = this.requireActiveStageRow(runRow);
        if (input.stageID !== undefined && input.stageID !== activeStage.id) {
          this.throwStageMismatch(runRow, activeStage, input.stageID, "dispatch");
        }
        stageID = activeStage.id;
      }

      const existingRows = this.db
        .query<{ id: string; worker_order: number }, [string]>(
          "SELECT id, worker_order FROM workers WHERE run_id = ?",
        )
        .all(input.runID);
      const existingIDs = new Set(existingRows.map((row) => row.id));
      const nextOrder = existingRows.reduce((max, row) => Math.max(max, row.worker_order), -1) + 1;

      const preparedTasks = this.prepareTaskBatch(input.tasks, existingIDs, runRow);
      const now = Date.now();

      if (stageID !== null) {
        const staleResult = this.db
          .query<unknown, [string, string]>(
            "UPDATE verifications SET stale = 1 WHERE run_id = ? AND stage_id = ? AND stale = 0",
          )
          .run(input.runID, stageID);
        if (staleResult.changes > 0) {
          this.appendEvent(
            input.runID,
            "stage.verifications_invalidated",
            stageID,
            null,
            { invalidated: staleResult.changes },
            now,
          );
        }
      }

      this.insertWorkers(input.runID, stageID, preparedTasks, nextOrder, now);
      this.db
        .query<unknown, [number, string]>("UPDATE runs SET updated_at = ? WHERE id = ?")
        .run(now, input.runID);

      const run = this.readRunDetailOrThrow(input.runID);
      const dispatchedSet = new Set(preparedTasks.map((task) => task.id));
      const workers = run.workers.filter((worker) => dispatchedSet.has(worker.workerID));
      return { run, workers };
    }).immediate();
  }

  verify(input: VerifyStageInput): {
    run: RunDetailView;
    verification: VerificationView;
    gates: GateStatusView;
  } {
    assertValidID(input.runID, "runID");
    if (input.stageID !== undefined) assertValidID(input.stageID, "stageID");
    const command = assertNonEmpty(input.command, "command").trim();
    const output = assertNonEmpty(input.output, "output").trim();

    return this.db.transaction(() => {
      const runRow = this.requireRunRow(input.runID);
      if (runRow.mode !== "teamwork") {
        throw new WorkflowStoreError(
          "INVALID_MODE",
          "workflows.verify is only valid for teamwork runs",
          this.computeAllowedActionsForRow(runRow),
        );
      }
      this.assertRunRunning(runRow);
      const activeStage = this.requireActiveStageRow(runRow);
      if (input.stageID !== undefined && input.stageID !== activeStage.id) {
        this.throwStageMismatch(runRow, activeStage, input.stageID, "verify");
      }

      const now = Date.now();
      const verificationID = crypto.randomUUID();
      this.db
        .query<unknown, [string, string, string, string, number, string, number]>(
          `INSERT INTO verifications (id, run_id, stage_id, command, passed, output, stale, created_at)
           VALUES (?, ?, ?, ?, ?, ?, 0, ?)`,
        )
        .run(verificationID, input.runID, activeStage.id, command, input.passed ? 1 : 0, output, now);

      this.db
        .query<unknown, [number, string]>("UPDATE runs SET updated_at = ? WHERE id = ?")
        .run(now, input.runID);

      this.appendEvent(
        input.runID,
        "stage.verified",
        activeStage.id,
        null,
        { verificationID, command, passed: input.passed },
        now,
      );

      const run = this.readRunDetailOrThrow(input.runID);
      const verification = run.verifications.find((item) => item.verificationID === verificationID)!;
      return {
        run,
        verification,
        gates: run.gates!,
      };
    }).immediate();
  }

  advance(input: AdvanceStageInput): {
    run: RunDetailView;
    previousStageID: string;
    currentStage: StageView;
  } {
    assertValidID(input.runID, "runID");
    if (input.stageID !== undefined) assertValidID(input.stageID, "stageID");

    return this.db.transaction(() => {
      const runRow = this.requireRunRow(input.runID);
      if (runRow.mode !== "teamwork") {
        throw new WorkflowStoreError(
          "INVALID_MODE",
          "workflows.advance is only valid for teamwork runs",
          this.computeAllowedActionsForRow(runRow),
        );
      }
      this.assertRunRunning(runRow);

      const stages = this.readStageRows(input.runID);
      const activeStage = this.requireActiveStageRow(runRow, stages);
      if (input.stageID !== undefined && input.stageID !== activeStage.id) {
        this.throwStageMismatch(runRow, activeStage, input.stageID, "advance", stages);
      }

      const currentIndex = stages.findIndex((stage) => stage.id === activeStage.id);
      const nextStage = stages[currentIndex + 1];
      if (!nextStage) {
        throw new WorkflowStoreError(
          "FINAL_STAGE",
          `Stage '${activeStage.id}' is the final stage and cannot be advanced further`,
          this.computeAllowedActionsForRow(runRow, stages),
          `Call workflows.complete({ runID: '${input.runID}', summary }) instead.`,
        );
      }

      const gates = this.computeGateStatusForStage(input.runID, activeStage);
      const blockers = [...gates.blockingReasons];
      const summary = input.summary?.trim();
      if (gates.requireSummary && !summary) {
        blockers.push(`Stage '${activeStage.id}' requires a non-empty summary.`);
      }
      if (blockers.length > 0) {
        throw new WorkflowStoreError(
          "GATE_BLOCKED",
          `Cannot advance past stage '${activeStage.id}': ${blockers.join(" ")}`,
          this.computeAllowedActionsForRow(runRow, stages),
          blockers[0],
        );
      }

      const now = Date.now();
      this.db
        .query<unknown, [number, string | null, string, string]>(
          "UPDATE stages SET status = 'completed', completed_at = ?, summary = ? WHERE run_id = ? AND id = ?",
        )
        .run(now, summary || null, input.runID, activeStage.id);

      this.db
        .query<unknown, [number, string, string]>(
          "UPDATE stages SET status = 'active', started_at = ? WHERE run_id = ? AND id = ?",
        )
        .run(now, input.runID, nextStage.id);

      this.db
        .query<unknown, [string, number, string]>(
          "UPDATE runs SET current_stage_id = ?, updated_at = ? WHERE id = ?",
        )
        .run(nextStage.id, now, input.runID);

      this.appendEvent(
        input.runID,
        "stage.advanced",
        nextStage.id,
        null,
        { fromStageID: activeStage.id, toStageID: nextStage.id },
        now,
      );

      const run = this.readRunDetailOrThrow(input.runID);
      return {
        run,
        previousStageID: activeStage.id,
        currentStage: run.currentStage!,
      };
    }).immediate();
  }

  complete(input: CompleteRunInput): RunDetailView {
    assertValidID(input.runID, "runID");
    const summary = assertNonEmpty(input.summary, "summary").trim();

    return this.db.transaction(() => {
      const runRow = this.requireRunRow(input.runID);
      if (runRow.mode !== "teamwork") {
        throw new WorkflowStoreError(
          "INVALID_MODE",
          "workflows.complete is only valid for teamwork runs",
          this.computeAllowedActionsForRow(runRow),
        );
      }
      this.assertRunRunning(runRow);

      const stages = this.readStageRows(input.runID);
      const activeStage = this.requireActiveStageRow(runRow, stages);
      const currentIndex = stages.findIndex((stage) => stage.id === activeStage.id);
      if (currentIndex < stages.length - 1) {
        const remaining = stages.slice(currentIndex + 1).map((stage) => stage.id).join(", ");
        throw new WorkflowStoreError(
          "PREMATURE_COMPLETE",
          `Cannot complete run while on stage '${activeStage.id}'; remaining stages: ${remaining}`,
          this.computeAllowedActionsForRow(runRow, stages),
          "Advance through remaining stages with workflows.advance first.",
        );
      }

      const gates = this.computeGateStatusForStage(input.runID, activeStage);
      if (gates.blockingReasons.length > 0) {
        throw new WorkflowStoreError(
          "GATE_BLOCKED",
          `Cannot complete run on final stage '${activeStage.id}': ${gates.blockingReasons.join(" ")}`,
          this.computeAllowedActionsForRow(runRow, stages),
          gates.blockingReasons[0],
        );
      }

      const now = Date.now();
      this.db
        .query<unknown, [number, string, string, string]>(
          "UPDATE stages SET status = 'completed', completed_at = ?, summary = ? WHERE run_id = ? AND id = ?",
        )
        .run(now, summary, input.runID, activeStage.id);

      this.db
        .query<unknown, [string, number, number, string]>(
          "UPDATE runs SET status = 'completed', summary = ?, updated_at = ?, terminal_at = ? WHERE id = ?",
        )
        .run(summary, now, now, input.runID);

      this.appendEvent(input.runID, "run.completed", activeStage.id, null, { summary }, now);
      return this.readRunDetailOrThrow(input.runID);
    }).immediate();
  }

  control(input: ControlRunInput): { run: RunDetailView; worker?: WorkerView } {
    assertValidID(input.runID, "runID");
    if (input.workerID !== undefined) assertValidID(input.workerID, "workerID");

    return this.db.transaction(() => {
      const runRow = this.requireRunRow(input.runID);
      if (isRunTerminal(runRow.status)) {
        throw new WorkflowStoreError(
          "RUN_TERMINAL",
          `Run '${input.runID}' is already terminal (${runRow.status})`,
          this.computeAllowedActionsForRow(runRow),
        );
      }

      const now = Date.now();
      let affectedWorkerID: string | undefined;

      switch (input.action) {
        case "pause": {
          if (runRow.status !== "running") {
            throw new WorkflowStoreError(
              "INVALID_TRANSITION",
              `Cannot pause run in status '${runRow.status}'`,
              this.computeAllowedActionsForRow(runRow),
              "Run is already paused; call resume or stop.",
            );
          }
          this.db
            .query<unknown, [number, string]>("UPDATE runs SET status = 'paused', updated_at = ? WHERE id = ?")
            .run(now, input.runID);
          this.appendEvent(input.runID, "run.paused", runRow.current_stage_id, null, {}, now);
          break;
        }
        case "resume": {
          if (runRow.status !== "paused") {
            throw new WorkflowStoreError(
              "INVALID_TRANSITION",
              `Cannot resume run in status '${runRow.status}'`,
              this.computeAllowedActionsForRow(runRow),
              "Run is already running.",
            );
          }
          if (runRow.mode === "swarm") {
            const active = this.db
              .query<{ count: number }, [string]>(
                "SELECT COUNT(*) AS count FROM workers WHERE run_id = ? AND status IN ('pending', 'running')",
              )
              .get(input.runID);
            if ((active?.count ?? 0) === 0) {
              this.finalizeSwarmIfSettled(input.runID, now);
              break;
            }
          }
          this.db
            .query<unknown, [number, string]>(
              "UPDATE runs SET status = 'running', error = NULL, updated_at = ? WHERE id = ?",
            )
            .run(now, input.runID);
          this.appendEvent(input.runID, "run.resumed", runRow.current_stage_id, null, {}, now);
          break;
        }
        case "stop": {
          const reason = input.message?.trim() || "Stopped";
          this.db
            .query<unknown, [string, number, number, string]>(
              "UPDATE runs SET status = 'stopped', error = ?, updated_at = ?, terminal_at = ? WHERE id = ?",
            )
            .run(reason, now, now, input.runID);
          this.db
            .query<unknown, [number, number, string]>(
              `UPDATE workers SET status = 'stopped', activity = NULL, ended_at = ?, updated_at = ?
               WHERE run_id = ? AND status IN ('pending', 'running')`,
            )
            .run(now, now, input.runID);
          this.appendEvent(input.runID, "run.stopped", runRow.current_stage_id, null, { reason }, now);
          break;
        }
        case "steer": {
          if (runRow.status !== "running") {
            throw new WorkflowStoreError(
              "INVALID_STATE",
              `Cannot steer workers while run is '${runRow.status}'`,
              this.computeAllowedActionsForRow(runRow),
              "Resume the run before steering a worker.",
            );
          }
          const workerID = assertNonEmpty(input.workerID, "workerID");
          const message = assertNonEmpty(input.message, "message").trim();
          const worker = this.requireWorkerRow(input.runID, workerID, runRow);
          if (worker.status !== "running") {
            throw new WorkflowStoreError(
              "INVALID_TRANSITION",
              `Cannot steer worker '${workerID}' in status '${worker.status}'`,
              this.computeAllowedActionsForRow(runRow),
              "Only running workers can be steered.",
            );
          }
          const steering = parseJson<WorkerSteeringItem[]>(worker.steering_json) ?? [];
          const item: WorkerSteeringItem = {
            id: crypto.randomUUID(),
            text: message,
            createdAt: now,
            status: "queued",
          };
          steering.push(item);
          this.db
            .query<unknown, [string, number, string, string]>(
              "UPDATE workers SET steering_json = ?, updated_at = ? WHERE run_id = ? AND id = ?",
            )
            .run(JSON.stringify(steering), now, input.runID, workerID);
          this.db
            .query<unknown, [number, string]>("UPDATE runs SET updated_at = ? WHERE id = ?")
            .run(now, input.runID);
          this.appendEvent(
            input.runID,
            "worker.steered",
            worker.stage_id,
            workerID,
            { steeringID: item.id, message },
            now,
          );
          affectedWorkerID = workerID;
          break;
        }
        case "skip_worker": {
          if (runRow.mode !== "teamwork") {
            throw new WorkflowStoreError(
              "INVALID_MODE",
              "skip_worker is only valid for teamwork runs",
              this.computeAllowedActionsForRow(runRow),
            );
          }
          const workerID = assertNonEmpty(input.workerID, "workerID");
          const worker = this.requireWorkerRow(input.runID, workerID, runRow);
          if (worker.stage_id !== runRow.current_stage_id) {
            throw new WorkflowStoreError(
              "STAGE_MISMATCH",
              `Worker '${workerID}' belongs to stage '${worker.stage_id ?? ""}', not active stage '${runRow.current_stage_id ?? ""}'`,
              this.computeAllowedActionsForRow(runRow),
            );
          }
          if (worker.status !== "failed") {
            throw new WorkflowStoreError(
              "INVALID_TRANSITION",
              `Cannot skip worker '${workerID}' in status '${worker.status}'`,
              this.computeAllowedActionsForRow(runRow),
              "Only failed workers in the active stage can be skipped.",
            );
          }
          this.db
            .query<unknown, [number, string, string]>(
              "UPDATE workers SET status = 'skipped', updated_at = ? WHERE run_id = ? AND id = ?",
            )
            .run(now, input.runID, workerID);
          this.db
            .query<unknown, [number, string]>("UPDATE runs SET updated_at = ? WHERE id = ?")
            .run(now, input.runID);
          this.appendEvent(
            input.runID,
            "worker.skipped",
            worker.stage_id,
            workerID,
            { reason: input.message?.trim() ?? null },
            now,
          );
          affectedWorkerID = workerID;
          break;
        }
        default: {
          throw new WorkflowStoreError(
            "INVALID_INPUT",
            `Unknown control action '${String(input.action)}'`,
            this.computeAllowedActionsForRow(runRow),
          );
        }
      }

      const run = this.readRunDetailOrThrow(input.runID);
      const worker = affectedWorkerID
        ? run.workers.find((item) => item.workerID === affectedWorkerID)
        : undefined;
      return worker ? { run, worker } : { run };
    }).immediate();
  }

  discardRun(runID: string): boolean {
    assertValidID(runID, "runID");
    return this.db.transaction(() => {
      const runRow = this.requireRunRow(runID);
      if (!canDiscardRun(runRow.status)) {
        throw new WorkflowStoreError(
          "INVALID_STATE",
          `Cannot discard run '${runID}' in non-terminal status '${runRow.status}'`,
          this.computeAllowedActionsForRow(runRow),
          "Stop the run before discarding it.",
        );
      }
      const res = this.db.query<unknown, [string]>("DELETE FROM runs WHERE id = ?").run(runID);
      return res.changes > 0;
    }).immediate();
  }

  startWorker(runID: string, workerID: string, sessionID: string): RunDetailView {
    assertValidID(runID, "runID");
    assertValidID(workerID, "workerID");
    assertNonEmpty(sessionID, "sessionID");

    return this.db.transaction(() => {
      const runRow = this.requireRunRow(runID);
      this.assertRunRunning(runRow);
      const worker = this.requireWorkerRow(runID, workerID, runRow);
      if (worker.status !== "pending") {
        throw new WorkflowStoreError(
          "INVALID_TRANSITION",
          `Cannot start worker '${workerID}' in status '${worker.status}'`,
          this.computeAllowedActionsForRow(runRow),
        );
      }

      const now = Date.now();
      this.db
        .query<unknown, [string, number, number, string, string]>(
          `UPDATE workers SET status = 'running', session_id = ?, started_at = ?, updated_at = ?
           WHERE run_id = ? AND id = ?`,
        )
        .run(sessionID, now, now, runID, workerID);
      this.db.query<unknown, [number, string]>("UPDATE runs SET updated_at = ? WHERE id = ?").run(now, runID);
      this.appendEvent(runID, "worker.started", worker.stage_id, workerID, { sessionID }, now);
      return this.readRunDetailOrThrow(runID);
    }).immediate();
  }

  setWorkerActivity(runID: string, workerID: string, activity: string | undefined): void {
    const now = Date.now();
    const res = this.db
      .query<unknown, [string | null, number, string, string]>(
        "UPDATE workers SET activity = ?, updated_at = ? WHERE run_id = ? AND id = ? AND status = 'running'",
      )
      .run(activity ?? null, now, runID, workerID);
    if (res.changes > 0) {
      this.db.query<unknown, [number, string]>("UPDATE runs SET updated_at = ? WHERE id = ?").run(now, runID);
    }
  }

  completeWorker(
    runID: string,
    workerID: string,
    result: { readonly output: string; readonly tokens?: TokenUsage },
  ): RunDetailView {
    assertValidID(runID, "runID");
    assertValidID(workerID, "workerID");

    return this.db.transaction(() => {
      const runRow = this.requireRunRow(runID);
      if (isRunTerminal(runRow.status)) {
        throw new WorkflowStoreError(
          "RUN_TERMINAL",
          `Run '${runID}' is already terminal (${runRow.status})`,
          this.computeAllowedActionsForRow(runRow),
        );
      }
      const worker = this.requireWorkerRow(runID, workerID, runRow);
      if (worker.status !== "running") {
        throw new WorkflowStoreError(
          "INVALID_TRANSITION",
          `Cannot complete worker '${workerID}' in status '${worker.status}'`,
          this.computeAllowedActionsForRow(runRow),
        );
      }

      const now = Date.now();
      this.db
        .query<unknown, [string, string | null, number, number, string, string]>(
          `UPDATE workers
           SET status = 'completed', output = ?, tokens_json = ?, activity = NULL, ended_at = ?, updated_at = ?
           WHERE run_id = ? AND id = ?`,
        )
        .run(
          result.output,
          result.tokens ? JSON.stringify(result.tokens) : null,
          now,
          now,
          runID,
          workerID,
        );
      this.appendEvent(runID, "worker.completed", worker.stage_id, workerID, {}, now);

      if (runRow.mode === "swarm") {
        this.finalizeSwarmIfSettled(runID, now);
      } else {
        this.db.query<unknown, [number, string]>("UPDATE runs SET updated_at = ? WHERE id = ?").run(now, runID);
      }

      return this.readRunDetailOrThrow(runID);
    }).immediate();
  }

  failWorker(runID: string, workerID: string, error: string): RunDetailView {
    assertValidID(runID, "runID");
    assertValidID(workerID, "workerID");
    const errorMessage = assertNonEmpty(error, "error");

    return this.db.transaction(() => {
      const runRow = this.requireRunRow(runID);
      if (isRunTerminal(runRow.status)) {
        throw new WorkflowStoreError(
          "RUN_TERMINAL",
          `Run '${runID}' is already terminal (${runRow.status})`,
          this.computeAllowedActionsForRow(runRow),
        );
      }
      const worker = this.requireWorkerRow(runID, workerID, runRow);
      if (worker.status !== "pending" && worker.status !== "running") {
        throw new WorkflowStoreError(
          "INVALID_TRANSITION",
          `Cannot fail worker '${workerID}' in status '${worker.status}'`,
          this.computeAllowedActionsForRow(runRow),
        );
      }

      const now = Date.now();
      this.db
        .query<unknown, [string, number, number, string, string]>(
          `UPDATE workers
           SET status = 'failed', error = ?, activity = NULL, ended_at = ?, updated_at = ?
           WHERE run_id = ? AND id = ?`,
        )
        .run(errorMessage, now, now, runID, workerID);
      this.appendEvent(runID, "worker.failed", worker.stage_id, workerID, { error: errorMessage }, now);

      if (runRow.mode === "swarm") {
        this.finalizeSwarmIfSettled(runID, now);
      } else {
        this.db.query<unknown, [number, string]>("UPDATE runs SET updated_at = ? WHERE id = ?").run(now, runID);
      }

      return this.readRunDetailOrThrow(runID);
    }).immediate();
  }

  consumeWorkerSteering(runID: string, workerID: string): WorkerSteeringItem[] {
    return this.db.transaction(() => {
      const row = this.db
        .query<{ steering_json: string }, [string, string]>(
          "SELECT steering_json FROM workers WHERE run_id = ? AND id = ?",
        )
        .get(runID, workerID);
      if (!row) return [];
      const items = parseJson<WorkerSteeringItem[]>(row.steering_json) ?? [];
      const delivered: WorkerSteeringItem[] = [];
      let changed = false;
      const updated = items.map((item) => {
        if (item.status === "queued") {
          changed = true;
          const next: WorkerSteeringItem = { ...item, status: "delivered" };
          delivered.push(next);
          return next;
        }
        return item;
      });
      if (changed) {
        const now = Date.now();
        this.db
          .query<unknown, [string, number, string, string]>(
            "UPDATE workers SET steering_json = ?, updated_at = ? WHERE run_id = ? AND id = ?",
          )
          .run(JSON.stringify(updated), now, runID, workerID);
      }
      return delivered;
    }).immediate();
  }

  abortRunsForParentSession(parentSessionID: string): RunDetailView[] {
    if (!parentSessionID) return [];
    return this.db.transaction(() => {
      const rows = this.db
        .query<RunRow, [string]>(
          "SELECT * FROM runs WHERE parent_session_id = ? AND status IN ('running', 'paused') ORDER BY created_at DESC",
        )
        .all(parentSessionID);
      if (rows.length === 0) return [];
      const now = Date.now();
      const reason = "Parent session was deleted";
      const stopRun = this.db.query<unknown, [string, number, number, string]>(
        "UPDATE runs SET status = 'stopped', error = ?, updated_at = ?, terminal_at = ? WHERE id = ?",
      );
      const stopWorkers = this.db.query<unknown, [string, number, number, string]>(
        `UPDATE workers SET status = 'stopped', error = COALESCE(error, ?), activity = NULL, ended_at = ?, updated_at = ?
         WHERE run_id = ? AND status IN ('pending', 'running')`,
      );
      const updated: RunDetailView[] = [];
      for (const row of rows) {
        stopRun.run(reason, now, now, row.id);
        stopWorkers.run(reason, now, now, row.id);
        this.appendEvent(row.id, "run.stopped", row.current_stage_id, null, { reason }, now);
        updated.push(this.readRunDetailOrThrow(row.id));
      }
      return updated;
    }).immediate();
  }

  recoverInterruptedRuns(): RunDetailView[] {
    return this.db.transaction(() => {
      const rows = this.db
        .query<RunRow, []>("SELECT * FROM runs WHERE status IN ('running', 'paused') ORDER BY created_at DESC")
        .all();
      if (rows.length === 0) return [];

      const now = Date.now();
      const workerError = "Interrupted by server restart";
      const recovered: RunDetailView[] = [];

      for (const row of rows) {
        if (row.mode === "swarm") {
          if (row.status === "running") {
            this.db
              .query<unknown, [string, number, number, string]>(
                `UPDATE workers
                 SET status = 'stopped', error = COALESCE(error, ?), activity = NULL, ended_at = ?, updated_at = ?
                 WHERE run_id = ? AND status IN ('pending', 'running')`,
              )
              .run(workerError, now, now, row.id);
            this.db
              .query<unknown, [string, number, number, string]>(
                "UPDATE runs SET status = 'stopped', error = ?, updated_at = ?, terminal_at = ? WHERE id = ?",
              )
              .run(workerError, now, now, row.id);
            this.appendEvent(row.id, "run.recovered", null, null, { action: "stopped" }, now);
            recovered.push(this.readRunDetailOrThrow(row.id));
          } else {
            const stoppedRunning = this.db
              .query<unknown, [string, number, number, string]>(
                `UPDATE workers
                 SET status = 'stopped', error = COALESCE(error, ?), activity = NULL, ended_at = ?, updated_at = ?
                 WHERE run_id = ? AND status = 'running'`,
              )
              .run(workerError, now, now, row.id);
            const active = this.db
              .query<{ count: number }, [string]>(
                "SELECT COUNT(*) AS count FROM workers WHERE run_id = ? AND status IN ('pending', 'running')",
              )
              .get(row.id);
            if ((active?.count ?? 0) === 0) {
              this.finalizeSwarmIfSettled(row.id, now);
              this.appendEvent(
                row.id,
                "run.recovered",
                null,
                null,
                { action: "finalized", stoppedRunningWorkers: stoppedRunning.changes },
                now,
              );
              recovered.push(this.readRunDetailOrThrow(row.id));
            } else if (stoppedRunning.changes > 0) {
              this.db.query<unknown, [number, string]>("UPDATE runs SET updated_at = ? WHERE id = ?").run(now, row.id);
              this.appendEvent(
                row.id,
                "run.recovered",
                null,
                null,
                { stoppedRunningWorkers: stoppedRunning.changes },
                now,
              );
              recovered.push(this.readRunDetailOrThrow(row.id));
            }
          }
          continue;
        }

        const failedWorkers = this.db
          .query<unknown, [string, number, number, string]>(
            `UPDATE workers
             SET status = 'failed', error = COALESCE(error, ?), activity = NULL, ended_at = ?, updated_at = ?
             WHERE run_id = ? AND status IN ('pending', 'running')`,
          )
          .run(workerError, now, now, row.id);

        if (row.status === "running") {
          this.db
            .query<unknown, [string, number, string]>(
              "UPDATE runs SET status = 'paused', error = ?, updated_at = ? WHERE id = ?",
            )
            .run("Run paused after server restart", now, row.id);
        } else if (failedWorkers.changes > 0) {
          this.db.query<unknown, [number, string]>("UPDATE runs SET updated_at = ? WHERE id = ?").run(now, row.id);
        }

        if (row.status === "running" || failedWorkers.changes > 0) {
          this.appendEvent(
            row.id,
            "run.recovered",
            row.current_stage_id,
            null,
            { action: "paused", failedWorkers: failedWorkers.changes },
            now,
          );
          recovered.push(this.readRunDetailOrThrow(row.id));
        }
      }

      return recovered;
    }).immediate();
  }

  getRun(runID: string): RunDetailView {
    assertValidID(runID, "runID");
    const run = this.findRun(runID);
    if (!run) {
      throw new WorkflowStoreError("RUN_NOT_FOUND", `Workflow run '${runID}' was not found`);
    }
    return run;
  }

  findRun(runID: string): RunDetailView | undefined {
    const row = this.db.query<RunRow, [string]>("SELECT * FROM runs WHERE id = ?").get(runID);
    return row ? this.buildRunDetail(row) : undefined;
  }

  listRuns(limit = 20): RunSummaryView[] {
    const safeLimit = Number.isFinite(limit) ? Math.max(1, Math.min(100, Math.floor(limit))) : 20;
    const rows = this.db
      .query<RunRow, [number]>("SELECT * FROM runs ORDER BY created_at DESC, id DESC LIMIT ?")
      .all(safeLimit);
    return rows.map((row) => this.buildRunSummary(row));
  }

  listRunDetails(limit = 100): RunDetailView[] {
    const safeLimit = Number.isFinite(limit) ? Math.max(1, Math.min(500, Math.floor(limit))) : 100;
    const rows = this.db
      .query<RunRow, [number]>("SELECT * FROM runs ORDER BY created_at DESC, id DESC LIMIT ?")
      .all(safeLimit);
    return rows.map((row) => this.buildRunDetail(row));
  }

  getGateStatus(runID: string): GateStatusView {
    assertValidID(runID, "runID");
    const runRow = this.requireRunRow(runID);
    if (runRow.mode !== "teamwork") {
      throw new WorkflowStoreError(
        "INVALID_MODE",
        "Gate status is only defined for teamwork runs",
        this.computeAllowedActionsForRow(runRow),
      );
    }
    const activeStage = this.requireActiveStageRow(runRow);
    return this.computeGateStatusForStage(runID, activeStage);
  }

  getEvents(runID: string, limit = 200): WorkflowEventView[] {
    assertValidID(runID, "runID");
    const safeLimit = Number.isFinite(limit) ? Math.max(1, Math.min(1000, Math.floor(limit))) : 200;
    const rows = this.db
      .query<EventRow, [string, number]>("SELECT * FROM events WHERE run_id = ? ORDER BY seq ASC LIMIT ?")
      .all(runID, safeLimit);
    return rows.map((row) => ({
      seq: row.seq,
      runID: row.run_id,
      type: row.type,
      ...(row.stage_id !== null ? { stageID: row.stage_id } : {}),
      ...(row.worker_id !== null ? { workerID: row.worker_id } : {}),
      payload: JSON.parse(row.payload_json) as Record<string, unknown>,
      createdAt: row.created_at,
    }));
  }

  private prepareTaskBatch(
    tasks: readonly TeamworkTaskInput[],
    existingIDs: Set<string>,
    runRow?: RunRow,
  ): Array<{
    id: string;
    title: string;
    role?: string;
    prompt: string;
    agent: string;
    model?: ModelRef;
  }> {
    const batchIDs = new Set<string>();
    let autoCounter = 1;
    const nextAutoID = () => {
      while (existingIDs.has(`w${autoCounter}`) || batchIDs.has(`w${autoCounter}`)) {
        autoCounter++;
      }
      return `w${autoCounter++}`;
    };

    return tasks.map((task, index) => {
      const prompt = assertNonEmpty(task.prompt, `tasks[${index}].prompt`).trim();
      const id = task.id !== undefined ? assertValidID(task.id, `tasks[${index}].id`) : nextAutoID();
      if (existingIDs.has(id) || batchIDs.has(id)) {
        throw new WorkflowStoreError(
          "DUPLICATE_WORKER_ID",
          `Worker id '${id}' already exists in run${runRow ? ` '${runRow.id}'` : ""}`,
          runRow ? this.computeAllowedActionsForRow(runRow) : [],
        );
      }
      batchIDs.add(id);

      const title =
        task.title !== undefined ? assertNonEmpty(task.title, `tasks[${index}].title`).trim() : id;
      const agent =
        task.agent !== undefined ? assertValidID(task.agent, `tasks[${index}].agent`) : DEFAULT_AGENT;
      const role = task.role !== undefined ? assertNonEmpty(task.role, `tasks[${index}].role`).trim() : undefined;

      if (task.model) {
        assertNonEmpty(task.model.providerID, `tasks[${index}].model.providerID`);
        assertNonEmpty(task.model.modelID, `tasks[${index}].model.modelID`);
      }

      return {
        id,
        title,
        ...(role !== undefined ? { role } : {}),
        prompt,
        agent,
        ...(task.model ? { model: task.model } : {}),
      };
    });
  }

  private insertWorkers(
    runID: string,
    stageID: string | null,
    tasks: ReadonlyArray<{
      id: string;
      title: string;
      role?: string;
      prompt: string;
      agent: string;
      model?: ModelRef;
    }>,
    startOrder: number,
    now: number,
  ): void {
    const insert = this.db.query<
      unknown,
      [string, string, string | null, number, string, string | null, string, string, string | null, number, number]
    >(
      `INSERT INTO workers (
        id, run_id, stage_id, worker_order, title, role, prompt, agent, model_json, status, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`,
    );
    for (let i = 0; i < tasks.length; i++) {
      const task = tasks[i]!;
      insert.run(
        task.id,
        runID,
        stageID,
        startOrder + i,
        task.title,
        task.role ?? null,
        task.prompt,
        task.agent,
        task.model ? JSON.stringify(task.model) : null,
        now,
        now,
      );
      this.appendEvent(runID, "worker.dispatched", stageID, task.id, { title: task.title, agent: task.agent }, now);
    }
  }

  private finalizeSwarmIfSettled(runID: string, now: number): void {
    const active = this.db
      .query<{ count: number }, [string]>(
        "SELECT COUNT(*) AS count FROM workers WHERE run_id = ? AND status IN ('pending', 'running')",
      )
      .get(runID);
    if ((active?.count ?? 0) > 0) {
      this.db.query<unknown, [number, string]>("UPDATE runs SET updated_at = ? WHERE id = ?").run(now, runID);
      return;
    }

    const failed = this.db
      .query<{ id: string; error: string | null }, [string]>(
        "SELECT id, error FROM workers WHERE run_id = ? AND status = 'failed' ORDER BY worker_order ASC LIMIT 1",
      )
      .get(runID);

    if (failed) {
      const err = failed.error ?? `Worker '${failed.id}' failed`;
      this.db
        .query<unknown, [string, number, number, string]>(
          "UPDATE runs SET status = 'failed', error = ?, updated_at = ?, terminal_at = ? WHERE id = ?",
        )
        .run(err, now, now, runID);
      this.appendEvent(runID, "run.failed", null, failed.id, { error: err }, now);
      return;
    }

    const stopped = this.db
      .query<{ id: string; error: string | null }, [string]>(
        "SELECT id, error FROM workers WHERE run_id = ? AND status = 'stopped' ORDER BY worker_order ASC LIMIT 1",
      )
      .get(runID);

    if (stopped) {
      const reason = stopped.error ?? "Stopped";
      this.db
        .query<unknown, [string, number, number, string]>(
          "UPDATE runs SET status = 'stopped', error = ?, updated_at = ?, terminal_at = ? WHERE id = ?",
        )
        .run(reason, now, now, runID);
      this.appendEvent(runID, "run.stopped", null, stopped.id, { reason }, now);
      return;
    }

    this.db
      .query<unknown, [number, number, string]>(
        "UPDATE runs SET status = 'completed', error = NULL, updated_at = ?, terminal_at = ? WHERE id = ?",
      )
      .run(now, now, runID);
    this.appendEvent(runID, "run.completed", null, null, {}, now);
  }

  private requireRunRow(runID: string): RunRow {
    const row = this.db.query<RunRow, [string]>("SELECT * FROM runs WHERE id = ?").get(runID);
    if (!row) {
      throw new WorkflowStoreError("RUN_NOT_FOUND", `Workflow run '${runID}' was not found`);
    }
    return row;
  }

  private assertRunRunning(runRow: RunRow): void {
    if (isRunTerminal(runRow.status)) {
      throw new WorkflowStoreError(
        "RUN_TERMINAL",
        `Run '${runRow.id}' is already terminal (${runRow.status})`,
        this.computeAllowedActionsForRow(runRow),
      );
    }
    if (runRow.status !== "running") {
      throw new WorkflowStoreError(
        "INVALID_STATE",
        `Run '${runRow.id}' is '${runRow.status}', expected 'running'`,
        this.computeAllowedActionsForRow(runRow),
        `Resume the run with workflows.control({ runID: '${runRow.id}', action: 'resume' }) first.`,
      );
    }
  }

  private readStageRows(runID: string): StageRow[] {
    return this.db
      .query<StageRow, [string]>("SELECT * FROM stages WHERE run_id = ? ORDER BY stage_order ASC")
      .all(runID);
  }

  private requireActiveStageRow(runRow: RunRow, preloadedStages?: StageRow[]): StageRow {
    const stages = preloadedStages ?? this.readStageRows(runRow.id);
    const active = stages.find((stage) => stage.id === runRow.current_stage_id);
    if (!active) {
      throw new WorkflowStoreError(
        "INVALID_STATE",
        `Run '${runRow.id}' has no active stage`,
        this.computeAllowedActionsForRow(runRow, stages),
      );
    }
    return active;
  }

  private requireWorkerRow(runID: string, workerID: string, runRow?: RunRow): WorkerRow {
    const row = this.db
      .query<WorkerRow, [string, string]>("SELECT * FROM workers WHERE run_id = ? AND id = ?")
      .get(runID, workerID);
    if (!row) {
      throw new WorkflowStoreError(
        "WORKER_NOT_FOUND",
        `Worker '${workerID}' was not found in run '${runID}'`,
        runRow ? this.computeAllowedActionsForRow(runRow) : [],
      );
    }
    return row;
  }

  private throwStageMismatch(
    runRow: RunRow,
    activeStage: StageRow,
    requestedStageID: string,
    operation: string,
    preloadedStages?: StageRow[],
  ): never {
    const stages = preloadedStages ?? this.readStageRows(runRow.id);
    const target = stages.find((stage) => stage.id === requestedStageID);
    const allowed = this.computeAllowedActionsForRow(runRow, stages);
    if (!target) {
      throw new WorkflowStoreError(
        "STAGE_MISMATCH",
        `Unknown stage '${requestedStageID}' for run '${runRow.id}'; active stage is '${activeStage.id}'`,
        allowed,
        `Omit stageID or pass '${activeStage.id}'.`,
      );
    }
    if (target.status === "completed") {
      throw new WorkflowStoreError(
        "STAGE_MISMATCH",
        `Cannot ${operation} on completed stage '${requestedStageID}'; active stage is '${activeStage.id}'`,
        allowed,
        `Target active stage '${activeStage.id}' instead.`,
      );
    }
    throw new WorkflowStoreError(
      "STAGE_MISMATCH",
      `Cannot ${operation} on future stage '${requestedStageID}' while active stage is '${activeStage.id}'`,
      allowed,
      `Complete and advance stage '${activeStage.id}' first.`,
    );
  }

  private computeGateStatusForStage(runID: string, stage: StageRow): GateStatusView {
    const counts = this.db
      .query<{ status: WorkerStatus; count: number }, [string, string]>(
        "SELECT status, COUNT(*) AS count FROM workers WHERE run_id = ? AND stage_id = ? GROUP BY status",
      )
      .all(runID, stage.id);

    let pendingWorkers = 0;
    let runningWorkers = 0;
    let completedWorkers = 0;
    let failedWorkers = 0;
    for (const row of counts) {
      if (row.status === "pending") pendingWorkers = row.count;
      else if (row.status === "running") runningWorkers = row.count;
      else if (row.status === "completed") completedWorkers = row.count;
      else if (row.status === "failed") failedWorkers = row.count;
    }

    const latestVerification = this.db
      .query<{ passed: number }, [string, string]>(
        "SELECT passed FROM verifications WHERE run_id = ? AND stage_id = ? AND stale = 0 ORDER BY seq DESC LIMIT 1",
      )
      .get(runID, stage.id);
    const hasFreshPassingVerification = latestVerification?.passed === 1;
    const requireVerification = Boolean(stage.require_verification);
    const requireSummary = Boolean(stage.require_summary);

    const blockingReasons: string[] = [];
    if (runningWorkers > 0) {
      blockingReasons.push(`${runningWorkers} worker(s) still running in stage '${stage.id}'; wait for completion.`);
    }
    if (pendingWorkers > 0) {
      blockingReasons.push(`${pendingWorkers} worker(s) still pending in stage '${stage.id}'; wait for completion.`);
    }
    if (failedWorkers > 0) {
      blockingReasons.push(
        `${failedWorkers} failed worker(s) in stage '${stage.id}'; skip with workflows.control({ runID, action: 'skip_worker', workerID }) before advancing.`,
      );
    }
    if (completedWorkers < stage.min_completed_workers) {
      blockingReasons.push(
        `Stage '${stage.id}' requires at least ${stage.min_completed_workers} completed worker(s) (currently ${completedWorkers}); call workflows.dispatch.`,
      );
    }
    if (requireVerification && !hasFreshPassingVerification) {
      blockingReasons.push(
        `Stage '${stage.id}' requires a fresh passing verification; call workflows.verify({ runID, stageID: '${stage.id}', command, passed: true, output }).`,
      );
    }

    return {
      stageID: stage.id,
      ready: blockingReasons.length === 0,
      pendingWorkers,
      runningWorkers,
      completedWorkers,
      minCompletedWorkers: stage.min_completed_workers,
      failedWorkers,
      requireVerification,
      hasFreshPassingVerification,
      requireSummary,
      blockingReasons,
    };
  }

  private computeAllowedActionsForRow(runRow: RunRow, preloadedStages?: StageRow[]): string[] {
    const runningRow = this.db
      .query<{ count: number }, [string]>(
        "SELECT COUNT(*) AS count FROM workers WHERE run_id = ? AND status = 'running'",
      )
      .get(runRow.id);
    const hasRunningWorkers = (runningRow?.count ?? 0) > 0;

    if (runRow.mode === "swarm") {
      return allowedActionsForRun({ mode: "swarm", status: runRow.status, hasRunningWorkers });
    }

    const stages = preloadedStages ?? this.readStageRows(runRow.id);
    const activeStage = stages.find((stage) => stage.id === runRow.current_stage_id);
    if (!activeStage) {
      return allowedActionsForRun({ mode: "teamwork", status: runRow.status, hasRunningWorkers });
    }
    const gates = this.computeGateStatusForStage(runRow.id, activeStage);
    const isFinalStage = activeStage.stage_order === stages.length - 1;
    return allowedActionsForRun({
      mode: "teamwork",
      status: runRow.status,
      hasRunningWorkers,
      hasFailedWorkerInStage: gates.failedWorkers > 0,
      gatesReady: gates.ready,
      isFinalStage,
    });
  }

  private readWorkerCounts(runID: string): WorkerCounts {
    const rows = this.db
      .query<{ status: WorkerStatus; count: number }, [string]>(
        "SELECT status, COUNT(*) AS count FROM workers WHERE run_id = ? GROUP BY status",
      )
      .all(runID);
    const counts: WorkerCounts = {
      pending: 0,
      running: 0,
      completed: 0,
      failed: 0,
      skipped: 0,
      stopped: 0,
      total: 0,
    };
    let pending = 0;
    let running = 0;
    let completed = 0;
    let failed = 0;
    let skipped = 0;
    let stopped = 0;
    for (const row of rows) {
      if (row.status === "pending") pending = row.count;
      else if (row.status === "running") running = row.count;
      else if (row.status === "completed") completed = row.count;
      else if (row.status === "failed") failed = row.count;
      else if (row.status === "skipped") skipped = row.count;
      else if (row.status === "stopped") stopped = row.count;
    }
    return {
      ...counts,
      pending,
      running,
      completed,
      failed,
      skipped,
      stopped,
      total: pending + running + completed + failed + skipped + stopped,
    };
  }

  private buildRunSummary(row: RunRow, preloadedStages?: StageRow[]): RunSummaryView {
    const stages = row.mode === "teamwork" ? (preloadedStages ?? this.readStageRows(row.id)) : [];
    const currentStage = stages.find((stage) => stage.id === row.current_stage_id);
    const workerCounts = this.readWorkerCounts(row.id);
    return {
      runID: row.id,
      mode: row.mode,
      goal: row.goal,
      status: row.status,
      parentSessionID: row.parent_session_id,
      ...(currentStage
        ? {
            currentStageID: currentStage.id,
            currentStageTitle: currentStage.title,
            stageIndex: currentStage.stage_order,
          }
        : {}),
      totalStages: stages.length,
      workerCounts,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      ...(row.terminal_at !== null ? { terminalAt: row.terminal_at } : {}),
      ...(row.error !== null ? { error: row.error } : {}),
      ...(row.summary !== null ? { summary: row.summary } : {}),
    };
  }

  private readRunDetailOrThrow(runID: string): RunDetailView {
    const row = this.requireRunRow(runID);
    return this.buildRunDetail(row);
  }

  private buildRunDetail(row: RunRow): RunDetailView {
    const stageRows = row.mode === "teamwork" ? this.readStageRows(row.id) : [];
    const summary = this.buildRunSummary(row, stageRows);
    const stages: StageView[] = stageRows.map((stage) => ({
      id: stage.id,
      index: stage.stage_order,
      title: stage.title,
      kind: stage.kind,
      status: stage.status,
      requireVerification: Boolean(stage.require_verification),
      minCompletedWorkers: stage.min_completed_workers,
      requireSummary: Boolean(stage.require_summary),
      ...(stage.summary !== null ? { summary: stage.summary } : {}),
      ...(stage.started_at !== null ? { startedAt: stage.started_at } : {}),
      ...(stage.completed_at !== null ? { completedAt: stage.completed_at } : {}),
    }));

    const workerRows = this.db
      .query<WorkerRow, [string]>("SELECT * FROM workers WHERE run_id = ? ORDER BY worker_order ASC")
      .all(row.id);
    const workers: WorkerView[] = workerRows.map((worker) => {
      const model = parseJson<ModelRef>(worker.model_json);
      const tokens = parseJson<TokenUsage>(worker.tokens_json);
      const steering = parseJson<WorkerSteeringItem[]>(worker.steering_json) ?? [];
      return {
        workerID: worker.id,
        runID: worker.run_id,
        ...(worker.stage_id !== null ? { stageID: worker.stage_id } : {}),
        title: worker.title,
        ...(worker.role !== null ? { role: worker.role } : {}),
        agent: worker.agent,
        ...(model ? { model } : {}),
        prompt: worker.prompt,
        status: worker.status,
        ...(worker.session_id !== null ? { sessionID: worker.session_id } : {}),
        ...(worker.output !== null ? { output: worker.output } : {}),
        ...(worker.error !== null ? { error: worker.error } : {}),
        ...(worker.activity !== null ? { activity: worker.activity } : {}),
        steering,
        ...(tokens ? { tokens } : {}),
        createdAt: worker.created_at,
        ...(worker.started_at !== null ? { startedAt: worker.started_at } : {}),
        ...(worker.ended_at !== null ? { endedAt: worker.ended_at } : {}),
        updatedAt: worker.updated_at,
      };
    });

    const verificationRows = this.db
      .query<VerificationRow, [string]>("SELECT * FROM verifications WHERE run_id = ? ORDER BY seq ASC")
      .all(row.id);
    const verifications: VerificationView[] = verificationRows.map((ver) => ({
      verificationID: ver.id,
      runID: ver.run_id,
      stageID: ver.stage_id,
      command: ver.command,
      passed: Boolean(ver.passed),
      output: ver.output,
      stale: Boolean(ver.stale),
      createdAt: ver.created_at,
    }));

    const activeStageRow = stageRows.find((stage) => stage.id === row.current_stage_id);
    const currentStage = activeStageRow ? stages.find((stage) => stage.id === activeStageRow.id) : undefined;
    const gates = activeStageRow ? this.computeGateStatusForStage(row.id, activeStageRow) : undefined;
    const parentModel = parseJson<ModelRef>(row.parent_model_json);
    const hasRunningWorkers = workers.some((worker) => worker.status === "running");
    const isFinalStage = activeStageRow ? activeStageRow.stage_order === stageRows.length - 1 : false;

    const allowedActions = allowedActionsForRun({
      mode: row.mode,
      status: row.status,
      hasRunningWorkers,
      hasFailedWorkerInStage: (gates?.failedWorkers ?? 0) > 0,
      gatesReady: gates?.ready ?? false,
      isFinalStage,
    });

    return {
      ...summary,
      concurrency: row.concurrency,
      parentMessageID: row.parent_message_id,
      ...(parentModel ? { parentModel } : {}),
      ...(currentStage ? { currentStage } : {}),
      stages,
      workers,
      verifications,
      ...(gates ? { gates } : {}),
      allowedActions,
    };
  }

  private appendEvent(
    runID: string,
    type: string,
    stageID: string | null,
    workerID: string | null,
    payload: Record<string, unknown>,
    createdAt: number,
  ): void {
    this.db
      .query<unknown, [string, string, string | null, string | null, string, number]>(
        "INSERT INTO events (run_id, type, stage_id, worker_id, payload_json, created_at) VALUES (?, ?, ?, ?, ?, ?)",
      )
      .run(runID, type, stageID, workerID, JSON.stringify(payload), createdAt);
  }
}
