import { Schema } from "effect";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

export const WORKFLOW_MODES = ["swarm", "teamwork"] as const;
export type WorkflowMode = (typeof WORKFLOW_MODES)[number];
export const WorkflowModeSchema = Schema.Literals(WORKFLOW_MODES);

export const RUN_STATUSES = ["running", "paused", "completed", "failed", "stopped"] as const;
export type RunStatus = (typeof RUN_STATUSES)[number];
export const RunStatusSchema = Schema.Literals(RUN_STATUSES);

export const STAGE_KINDS = ["plan", "implement", "verify", "review", "custom"] as const;
export type StageKind = (typeof STAGE_KINDS)[number];
export const StageKindSchema = Schema.Literals(STAGE_KINDS);

export const STAGE_STATUSES = ["pending", "active", "completed"] as const;
export type StageStatus = (typeof STAGE_STATUSES)[number];
export const StageStatusSchema = Schema.Literals(STAGE_STATUSES);

export const WORKER_STATUSES = ["pending", "running", "completed", "failed", "stopped", "skipped"] as const;
export type WorkerStatus = (typeof WORKER_STATUSES)[number];
export const WorkerStatusSchema = Schema.Literals(WORKER_STATUSES);

export const CONTROL_ACTIONS = ["pause", "resume", "stop", "steer", "skip_worker"] as const;
export type ControlAction = (typeof CONTROL_ACTIONS)[number];
export const ControlActionSchema = Schema.Literals(CONTROL_ACTIONS);

export const DEFAULT_MAX_CONCURRENCY = 4;
export const MAX_CONCURRENCY_CAP = 16;
export const DEFAULT_AGENT = "general";
export const RETRY_DELAYS_MS = [5_000, 10_000, 20_000, 30_000, 40_000] as const;

export const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;
export const IDSchema = Schema.String.check(
  Schema.isPattern(ID_PATTERN, { message: "ID must be non-empty alphanumeric/._-" }),
);
export const NonEmptyTextSchema = Schema.String.check(
  Schema.isPattern(/\S/, { message: "must be a non-empty string" }),
);

export const ModelRefSchema = Schema.Struct({
  providerID: NonEmptyTextSchema.annotate({ description: "Provider ID, e.g. 'anthropic' or 'openai'" }),
  modelID: NonEmptyTextSchema.annotate({ description: "Model ID within the provider" }),
  variant: Schema.optional(NonEmptyTextSchema).annotate({ description: "Optional model reasoning or effort variant" }),
});
export type ModelRef = typeof ModelRefSchema.Type;

export const ConcurrencySchema = Schema.optional(
  Schema.Finite.check(Schema.isInt(), Schema.isBetween({ minimum: 1, maximum: MAX_CONCURRENCY_CAP })),
).annotate({
  description: "Maximum concurrent workers (1..16). Defaults to plugin maxConcurrency.",
});

export const StageInputSchema = Schema.Struct({
  id: IDSchema.annotate({ description: "Unique stage ID within the run, e.g. 'plan' or '1-plan'" }),
  title: NonEmptyTextSchema.annotate({ description: "Human-readable stage title" }),
  kind: Schema.optional(StageKindSchema).annotate({
    description: "Stage kind: plan | implement | verify | review | custom (default custom)",
  }),
  requireVerification: Schema.optional(Schema.Boolean).annotate({
    description: "Require a fresh passing workflows.verify record before advancing past this stage",
  }),
  minCompletedWorkers: Schema.optional(
    Schema.Finite.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0)),
  ).annotate({
    description: "Minimum completed workers required in this stage before advancing (default 0)",
  }),
  requireSummary: Schema.optional(Schema.Boolean).annotate({
    description: "Require a non-empty summary when advancing or completing this stage",
  }),
});
export type StageInput = typeof StageInputSchema.Type;

export const DEFAULT_TEAMWORK_STAGES: readonly StageInput[] = [
  { id: "plan", title: "Plan & Scope", kind: "plan", requireSummary: true, minCompletedWorkers: 0, requireVerification: false },
  { id: "implement", title: "Implement", kind: "implement", minCompletedWorkers: 1, requireVerification: false, requireSummary: false },
  { id: "verify", title: "Verify", kind: "verify", requireVerification: true, minCompletedWorkers: 0, requireSummary: false },
  { id: "review", title: "Review & Handoff", kind: "review", minCompletedWorkers: 1, requireSummary: true, requireVerification: false },
];

export const SwarmTaskInputSchema = Schema.Struct({
  id: Schema.optional(IDSchema).annotate({ description: "Optional unique worker ID; auto-generated if omitted" }),
  title: Schema.optional(NonEmptyTextSchema).annotate({ description: "Short worker title; defaults to worker ID" }),
  prompt: NonEmptyTextSchema.annotate({ description: "Self-contained task instructions for the worker session" }),
  agent: Schema.optional(IDSchema).annotate({ description: "Agent name to run the worker session (default 'general')" }),
  model: Schema.optional(ModelRefSchema).annotate({ description: "Optional model override for this worker" }),
});
export type SwarmTaskInput = typeof SwarmTaskInputSchema.Type;

export const TeamworkTaskInputSchema = Schema.Struct({
  ...SwarmTaskInputSchema.fields,
  role: Schema.optional(NonEmptyTextSchema).annotate({ description: "Optional worker role label, e.g. 'implementer' or 'reviewer'" }),
});
export type TeamworkTaskInput = typeof TeamworkTaskInputSchema.Type;

export const TokenUsageSchema = Schema.Struct({
  input: Schema.Finite,
  output: Schema.Finite,
  reasoning: Schema.Finite,
  cacheRead: Schema.Finite,
  cacheWrite: Schema.Finite,
  total: Schema.Finite,
});
export type TokenUsage = typeof TokenUsageSchema.Type;

export const WorkerSteeringItemSchema = Schema.Struct({
  id: Schema.String,
  text: Schema.String,
  createdAt: Schema.Finite,
  status: Schema.Literals(["queued", "delivered"]),
});
export type WorkerSteeringItem = typeof WorkerSteeringItemSchema.Type;

export const GateStatusViewSchema = Schema.Struct({
  stageID: Schema.String,
  ready: Schema.Boolean,
  pendingWorkers: Schema.Finite,
  runningWorkers: Schema.Finite,
  completedWorkers: Schema.Finite,
  minCompletedWorkers: Schema.Finite,
  failedWorkers: Schema.Finite,
  requireVerification: Schema.Boolean,
  hasFreshPassingVerification: Schema.Boolean,
  requireSummary: Schema.Boolean,
  blockingReasons: Schema.Array(Schema.String),
});
export type GateStatusView = typeof GateStatusViewSchema.Type;

export const StageViewSchema = Schema.Struct({
  id: Schema.String,
  index: Schema.Finite,
  title: Schema.String,
  kind: StageKindSchema,
  status: StageStatusSchema,
  requireVerification: Schema.Boolean,
  minCompletedWorkers: Schema.Finite,
  requireSummary: Schema.Boolean,
  summary: Schema.optional(Schema.String),
  startedAt: Schema.optional(Schema.Finite),
  completedAt: Schema.optional(Schema.Finite),
});
export type StageView = typeof StageViewSchema.Type;

export const WorkerViewSchema = Schema.Struct({
  workerID: Schema.String,
  runID: Schema.String,
  stageID: Schema.optional(Schema.String),
  title: Schema.String,
  role: Schema.optional(Schema.String),
  agent: Schema.String,
  model: Schema.optional(ModelRefSchema),
  prompt: Schema.String,
  status: WorkerStatusSchema,
  sessionID: Schema.optional(Schema.String),
  output: Schema.optional(Schema.String),
  error: Schema.optional(Schema.String),
  activity: Schema.optional(Schema.String),
  steering: Schema.Array(WorkerSteeringItemSchema),
  tokens: Schema.optional(TokenUsageSchema),
  createdAt: Schema.Finite,
  startedAt: Schema.optional(Schema.Finite),
  endedAt: Schema.optional(Schema.Finite),
  updatedAt: Schema.Finite,
});
export type WorkerView = typeof WorkerViewSchema.Type;

export const VerificationViewSchema = Schema.Struct({
  verificationID: Schema.String,
  runID: Schema.String,
  stageID: Schema.String,
  command: Schema.String,
  passed: Schema.Boolean,
  output: Schema.String,
  stale: Schema.Boolean,
  createdAt: Schema.Finite,
});
export type VerificationView = typeof VerificationViewSchema.Type;

export const WorkerCountsSchema = Schema.Struct({
  pending: Schema.Finite,
  running: Schema.Finite,
  completed: Schema.Finite,
  failed: Schema.Finite,
  skipped: Schema.Finite,
  stopped: Schema.Finite,
  total: Schema.Finite,
});
export type WorkerCounts = typeof WorkerCountsSchema.Type;

export const RunSummaryViewSchema = Schema.Struct({
  runID: Schema.String,
  mode: WorkflowModeSchema,
  goal: Schema.String,
  status: RunStatusSchema,
  parentSessionID: Schema.String,
  currentStageID: Schema.optional(Schema.String),
  currentStageTitle: Schema.optional(Schema.String),
  stageIndex: Schema.optional(Schema.Finite),
  totalStages: Schema.Finite,
  workerCounts: WorkerCountsSchema,
  createdAt: Schema.Finite,
  updatedAt: Schema.Finite,
  terminalAt: Schema.optional(Schema.Finite),
  error: Schema.optional(Schema.String),
  summary: Schema.optional(Schema.String),
});
export type RunSummaryView = typeof RunSummaryViewSchema.Type;

export const RunDetailViewSchema = Schema.Struct({
  ...RunSummaryViewSchema.fields,
  concurrency: Schema.Finite,
  parentMessageID: Schema.String,
  parentModel: Schema.optional(ModelRefSchema),
  currentStage: Schema.optional(StageViewSchema),
  stages: Schema.Array(StageViewSchema),
  workers: Schema.Array(WorkerViewSchema),
  verifications: Schema.Array(VerificationViewSchema),
  gates: Schema.optional(GateStatusViewSchema),
  allowedActions: Schema.Array(Schema.String),
});
export type RunDetailView = typeof RunDetailViewSchema.Type;

// Code Mode Tool I/O Schemas
export const SwarmInputSchema = Schema.Struct({
  goal: Schema.optional(Schema.String).annotate({ description: "Optional overall goal for the swarm run" }),
  tasks: Schema.Array(SwarmTaskInputSchema)
    .check(Schema.isNonEmpty({ message: "tasks must not be empty" }))
    .annotate({ description: "Parallel tasks to run in worker sessions" }),
  concurrency: ConcurrencySchema,
  wait: Schema.optional(Schema.Boolean).annotate({
    description: "Wait for all workers to finish before returning (default true)",
  }),
});
export type SwarmInput = typeof SwarmInputSchema.Type;

export const SwarmWorkerSummarySchema = Schema.Struct({
  workerID: Schema.String,
  title: Schema.String,
  status: WorkerStatusSchema,
  sessionID: Schema.optional(Schema.String),
  output: Schema.optional(Schema.String),
  error: Schema.optional(Schema.String),
});
export type SwarmWorkerSummary = typeof SwarmWorkerSummarySchema.Type;

export const SwarmOutputSchema = Schema.Struct({
  runID: Schema.String,
  mode: Schema.Literal("swarm"),
  status: Schema.Literals(["running", "completed", "failed", "stopped"]),
  workers: Schema.Array(SwarmWorkerSummarySchema),
});
export type SwarmOutput = typeof SwarmOutputSchema.Type;

export const StartInputSchema = Schema.Struct({
  goal: NonEmptyTextSchema.annotate({ description: "Overall objective for the staged teamwork workflow" }),
  stages: Schema.optional(
    Schema.Array(StageInputSchema).check(Schema.isNonEmpty({ message: "stages must not be empty when provided" })),
  ).annotate({
    description: "Ordered stages. Omit to use default [plan, implement, verify, review].",
  }),
});
export type StartInput = typeof StartInputSchema.Type;

export const StartOutputSchema = Schema.Struct({
  runID: Schema.String,
  mode: Schema.Literal("teamwork"),
  status: Schema.Literal("running"),
  currentStage: StageViewSchema,
  stages: Schema.Array(StageViewSchema),
  allowedActions: Schema.Array(Schema.String),
});
export type StartOutput = typeof StartOutputSchema.Type;

export const DispatchInputSchema = Schema.Struct({
  runID: IDSchema.annotate({ description: "Target workflow run ID" }),
  stageID: Schema.optional(IDSchema).annotate({
    description: "Optional stage ID; in teamwork mode must match currentStage.id",
  }),
  tasks: Schema.Array(TeamworkTaskInputSchema)
    .check(Schema.isNonEmpty({ message: "tasks must not be empty" }))
    .annotate({ description: "Tasks to dispatch into the active stage (teamwork) or run (swarm)" }),
  concurrency: ConcurrencySchema,
  wait: Schema.optional(Schema.Boolean).annotate({
    description: "Wait for dispatched workers to finish before returning (default true)",
  }),
});
export type DispatchInput = typeof DispatchInputSchema.Type;

export const DispatchOutputSchema = Schema.Struct({
  runID: Schema.String,
  stageID: Schema.optional(Schema.String),
  status: RunStatusSchema,
  workers: Schema.Array(WorkerViewSchema),
});
export type DispatchOutput = typeof DispatchOutputSchema.Type;

export const WaitInputSchema = Schema.Struct({
  runID: IDSchema.annotate({ description: "Workflow run ID to wait on" }),
  workerIDs: Schema.optional(
    Schema.Array(IDSchema).check(Schema.isNonEmpty({ message: "workerIDs must not be empty when provided" })),
  ).annotate({ description: "Optional subset of worker IDs to wait for" }),
  timeoutMs: Schema.optional(Schema.Finite.check(Schema.isInt(), Schema.isGreaterThan(0))).annotate({
    description: "Maximum wait duration in milliseconds",
  }),
});
export type WaitInput = typeof WaitInputSchema.Type;

export const WaitOutputSchema = Schema.Struct({
  runID: Schema.String,
  status: RunStatusSchema,
  workers: Schema.Array(WorkerViewSchema),
});
export type WaitOutput = typeof WaitOutputSchema.Type;

export const VerifyInputSchema = Schema.Struct({
  runID: IDSchema.annotate({ description: "Teamwork workflow run ID" }),
  stageID: Schema.optional(IDSchema).annotate({ description: "Optional stage ID; must match currentStage.id" }),
  command: NonEmptyTextSchema.annotate({ description: "Verification command or check executed" }),
  passed: Schema.Boolean.annotate({ description: "Whether the verification check passed" }),
  output: NonEmptyTextSchema.annotate({ description: "Verification command output or evidence" }),
});
export type VerifyInput = typeof VerifyInputSchema.Type;

export const VerifyOutputSchema = Schema.Struct({
  runID: Schema.String,
  stageID: Schema.String,
  verification: VerificationViewSchema,
  gates: GateStatusViewSchema,
});
export type VerifyOutput = typeof VerifyOutputSchema.Type;

export const AdvanceInputSchema = Schema.Struct({
  runID: IDSchema.annotate({ description: "Teamwork workflow run ID" }),
  stageID: Schema.optional(IDSchema).annotate({ description: "Optional stage ID; must match currentStage.id" }),
  summary: Schema.optional(Schema.String).annotate({
    description: "Stage summary; required if current stage has requireSummary=true",
  }),
});
export type AdvanceInput = typeof AdvanceInputSchema.Type;

export const AdvanceOutputSchema = Schema.Struct({
  runID: Schema.String,
  previousStageID: Schema.String,
  currentStage: StageViewSchema,
  status: RunStatusSchema,
  allowedActions: Schema.Array(Schema.String),
});
export type AdvanceOutput = typeof AdvanceOutputSchema.Type;

export const CompleteInputSchema = Schema.Struct({
  runID: IDSchema.annotate({ description: "Teamwork workflow run ID" }),
  summary: NonEmptyTextSchema.annotate({ description: "Final summary of the completed workflow" }),
});
export type CompleteInput = typeof CompleteInputSchema.Type;

export const CompleteOutputSchema = Schema.Struct({
  runID: Schema.String,
  status: Schema.Literal("completed"),
  summary: Schema.String,
  stages: Schema.Array(StageViewSchema),
});
export type CompleteOutput = typeof CompleteOutputSchema.Type;

export const ControlInputSchema = Schema.Struct({
  runID: IDSchema.annotate({ description: "Workflow run ID" }),
  action: ControlActionSchema.annotate({ description: "Control action: pause | resume | stop | steer | skip_worker" }),
  workerID: Schema.optional(IDSchema).annotate({ description: "Target worker ID (required for steer and skip_worker)" }),
  message: Schema.optional(Schema.String).annotate({
    description: "Steering instruction (required for steer) or optional stop reason",
  }),
});
export type ControlInput = typeof ControlInputSchema.Type;

export const ControlOutputSchema = Schema.Struct({
  runID: Schema.String,
  status: RunStatusSchema,
  action: ControlActionSchema,
  worker: Schema.optional(WorkerViewSchema),
});
export type ControlOutput = typeof ControlOutputSchema.Type;

export const StatusInputSchema = Schema.Struct({
  runID: Schema.optional(IDSchema).annotate({ description: "Run ID to inspect; omit to list recent runs" }),
  limit: Schema.optional(
    Schema.Finite.check(Schema.isInt(), Schema.isBetween({ minimum: 1, maximum: 100 })),
  ).annotate({ description: "Maximum number of runs to return when listing (default 20)" }),
});
export type StatusInput = typeof StatusInputSchema.Type;

export const StatusOutputSchema = Schema.Struct({
  run: Schema.optional(RunDetailViewSchema),
  runs: Schema.optional(Schema.Array(RunSummaryViewSchema)),
});
export type StatusOutput = typeof StatusOutputSchema.Type;

export function toToolSchema<S extends Schema.Top & { readonly DecodingServices: never; readonly EncodingServices: never }>(
  schema: S,
) {
  return Schema.toStandardJSONSchemaV1(Schema.toStandardSchemaV1(schema));
}

export function isRunTerminal(status: RunStatus): boolean {
  return status === "completed" || status === "failed" || status === "stopped";
}

export function isWorkerTerminal(status: WorkerStatus): boolean {
  return status === "completed" || status === "failed" || status === "stopped" || status === "skipped";
}

export function canDiscardRun(status: RunStatus): boolean {
  return isRunTerminal(status);
}

export function allowedActionsForRun(params: {
  mode: WorkflowMode;
  status: RunStatus;
  hasRunningWorkers: boolean;
  hasFailedWorkerInStage?: boolean;
  gatesReady?: boolean;
  isFinalStage?: boolean;
}): string[] {
  const { mode, status, hasRunningWorkers, hasFailedWorkerInStage = false, gatesReady = false, isFinalStage = false } = params;
  if (isRunTerminal(status)) return ["status", "discard"];
  if (mode === "swarm") {
    if (status === "paused") return ["wait", "status", "control:resume", "control:stop"];
    return [
      "dispatch",
      "wait",
      "status",
      "control:pause",
      "control:stop",
      ...(hasRunningWorkers ? ["control:steer"] : []),
    ];
  }
  if (status === "paused") {
    return [
      "status",
      "control:resume",
      "control:stop",
      ...(hasFailedWorkerInStage ? ["control:skip_worker"] : []),
    ];
  }
  return [
    "dispatch",
    "wait",
    "verify",
    "status",
    "control:pause",
    "control:stop",
    ...(hasRunningWorkers ? ["control:steer"] : []),
    ...(hasFailedWorkerInStage ? ["control:skip_worker"] : []),
    ...(gatesReady ? [isFinalStage ? "complete" : "advance"] : []),
  ];
}

export function workflowProjectDirectory(projectID: string, directory: string): string {
  const projectKey =
    projectID === "global"
      ? `global-${Bun.hash.wyhash(resolve(directory)).toString(16)}`
      : projectID.replace(/[^a-zA-Z0-9._-]/g, "-");
  const dataHome = process.env.XDG_DATA_HOME ?? join(homedir(), ".local", "share");
  return join(dataHome, "opencode", "workflows", projectKey);
}

export function workflowDBPath(projectID: string, directory: string): string {
  return join(workflowProjectDirectory(projectID, directory), "workflows.sqlite");
}

// OpenCode encodes IDs as 6 bytes of (milliseconds << 12 | counter) as hex — inverted for descending session IDs —
// then 14 random base62 characters. Message IDs keep the ascending encoding so turns order correctly.
const BASE62 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
let idTimestamp = 0;
let idCounter = 0;

function workflowIdentifier(prefix: string, descending: boolean, now: number): string {
  if (now !== idTimestamp) {
    idTimestamp = now;
    idCounter = 0;
  }
  idCounter++;
  const current = BigInt(now) * 0x1000n + BigInt(idCounter);
  const value = descending ? ~current : current;
  const time = Array.from({ length: 6 }, (_, index) =>
    Number((value >> BigInt(40 - 8 * index)) & 0xffn)
      .toString(16)
      .padStart(2, "0"),
  ).join("");
  const random = Array.from(crypto.getRandomValues(new Uint8Array(14)), (byte) => BASE62[byte % 62]).join("");
  return `${prefix}_${time}${random}`;
}

export function workflowMessageID(now = Date.now()): string {
  return workflowIdentifier("msg", false, now);
}

export function workflowSessionID(now = Date.now()): string {
  return workflowIdentifier("ses", true, now);
}

export async function abortableSleep(delayMs: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return;
  await Promise.race([
    Bun.sleep(delayMs),
    new Promise<void>((resolveSleep) => signal.addEventListener("abort", () => resolveSleep(), { once: true })),
  ]);
}

export function tokenUsage(value: unknown): TokenUsage | undefined {
  if (!value || typeof value !== "object") return undefined;
  const input = value as Record<string, unknown>;
  const cache = input.cache && typeof input.cache === "object" ? (input.cache as Record<string, unknown>) : {};
  const finite = (v: unknown): number => {
    if (typeof v !== "number" && typeof v !== "string" && typeof v !== "bigint") return 0;
    const n = Number(v);
    return Number.isFinite(n) ? n : 0;
  };
  const inputTokens = finite(input.input);
  const outputTokens = finite(input.output);
  const reasoningTokens = finite(input.reasoning);
  return {
    input: inputTokens,
    output: outputTokens,
    reasoning: reasoningTokens,
    cacheRead: finite(input.cacheRead ?? cache.read),
    cacheWrite: finite(input.cacheWrite ?? cache.write),
    total: inputTokens + outputTokens + reasoningTokens,
  };
}

export function retryClassification(error: unknown): "transient" | "structured" | "none" {
  const seen = new Set<unknown>();
  let current: unknown = error;
  while (true) {
    let text: string;
    if (current && typeof current === "object") {
      if (seen.has(current)) return "none";
      seen.add(current);
      const input = current as {
        name?: unknown;
        type?: unknown;
        message?: unknown;
        isRetryable?: unknown;
        status?: unknown;
        statusCode?: unknown;
        data?: unknown;
        error?: unknown;
      };
      const name = input.name ?? input.type;
      const data = (input.data && typeof input.data === "object" ? input.data : {}) as {
        message?: unknown;
        isRetryable?: unknown;
        status?: unknown;
        statusCode?: unknown;
      };
      if (input.isRetryable === true || data.isRetryable === true) return "transient";
      const statusRaw = input.status ?? input.statusCode ?? data.status ?? data.statusCode;
      const status =
        typeof statusRaw === "number" || typeof statusRaw === "string" || typeof statusRaw === "bigint"
          ? Number(statusRaw)
          : Number.NaN;
      if (status === 408 || status === 429 || (status >= 500 && status <= 599)) return "transient";
      if (status === 401 || status === 403) return "none";
      if (typeof name === "string") {
        if (/abort|cancel|permission|reject|denied|auth/i.test(name)) return "none";
        if (/structured|schema|json|malformed/i.test(name)) return "structured";
        if (/timeout|network|provider|runtime/i.test(name)) return "transient";
      }
      if (input.error && !seen.has(input.error)) {
        current = input.error;
        continue;
      }
      const described = data.message ?? input.message;
      if (current instanceof Error) {
        text = current.message;
      } else if (typeof described === "string") {
        text = described;
      } else {
        try {
          text = JSON.stringify(current) ?? String(current);
        } catch {
          try {
            text = String(current);
          } catch {
            text = "";
          }
        }
      }
    } else {
      try {
        text = String(current);
      } catch {
        text = "";
      }
    }
    const message = text.toLowerCase();
    if (/\babort|\bcancel|permission|denied|reject|workflow (?:stop|pause)/.test(message)) return "none";
    if (/structured|schema|json|malformed/.test(message)) return "structured";
    return /provider|runtime|timeout|timed out|network|fetch failed|econnreset|econnrefused|temporar|overload|rate limit|\b5\d\d\b/.test(
      message,
    )
      ? "transient"
      : "none";
  }
}

export type RetryDecision = { kind: "interrupt" | "fail" } | { kind: "retry"; delayMs: number };

export function retryDecision(error: unknown, retriesSoFar: number, interrupted: boolean): RetryDecision {
  if (interrupted) return { kind: "interrupt" };
  const delayMs = retryClassification(error) === "none" ? undefined : RETRY_DELAYS_MS[retriesSoFar];
  return delayMs === undefined ? { kind: "fail" } : { kind: "retry", delayMs };
}
