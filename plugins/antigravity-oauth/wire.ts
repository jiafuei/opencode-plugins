/**
 * Antigravity wire-format helpers.
 *
 * Helpers mirror the native Antigravity language server
 * against the Cloud Code Assist (`daily-cloudcode-pa`) endpoints: user agent,
 * agent model catalog, per-session request identity, request envelope
 * construction, tool schema normalization, and SSE response unwrapping.
 */

import { Model, Provider } from "@opencode/plugin";
import { normalizeToolSchemaForCCA } from "./schema.ts";

export const PROVIDER_ID = Provider.ID.make("google-antigravity");

// ---------------------------------------------------------------------------
// Endpoints & client identity
// ---------------------------------------------------------------------------

// ROT18 (letters by 13, digits by 5) keeps code search from indexing these constants.
export function rot18(value: string): string {
  return value
    .replace(/[a-z]/gi, (char) => String.fromCharCode(char.charCodeAt(0) + (char.toLowerCase() < "n" ? 13 : -13)))
    .replace(/\d/g, (digit) => String((Number(digit) + 5) % 10));
}

export const ANTIGRAVITY_DAILY_ENDPOINT = rot18("uggcf://qnvyl-pybhqpbqr-cn.tbbtyrncvf.pbz");

/** IDE login version; kept separate from the CLI request identity. */
export function getAntigravityVersion(): string {
  return process.env.OPENCODE_ANTIGRAVITY_VERSION || "2.5.5";
}

/**
 * User-Agent of the captured CLI language server:
 * `antigravity/cli/1.5.18 (aidev_client; os_type=linux; arch=amd64; cl=1030252320; auth_method=consumer)`.
 * CLI version/build overrides are separate from the IDE version.
 */
export function getAntigravityUserAgent(): string {
  const version = process.env.OPENCODE_ANTIGRAVITY_CLI_VERSION || "1.5.18";
  const build = process.env.OPENCODE_ANTIGRAVITY_CLI_BUILD || "1030252320";
  const os = process.env.OPENCODE_ANTIGRAVITY_OS || "linux";
  const arch = process.env.OPENCODE_ANTIGRAVITY_ARCH || "amd64";
  return `antigravity/cli/${version} (aidev_client; os_type=${os}; arch=${arch}; cl=${build}; auth_method=consumer)`;
}

/**
 * User-Agent of the IDE's Electron (Node) side, which runs login and account
 * provisioning: `antigravity/2.5.5 windows/amd64 google-api-nodejs-client/10.3.0`.
 */
export function getAntigravityNodeUserAgent(): string {
  const os = process.env.OPENCODE_ANTIGRAVITY_OS || "windows";
  const arch = process.env.OPENCODE_ANTIGRAVITY_ARCH || "amd64";
  return `antigravity/${getAntigravityVersion()} ${os}/${arch} google-api-nodejs-client/10.3.0`;
}

/** Header set of the language server's Go HTTP client on Cloud Code Assist calls. */
export function antigravityHeaders(accessToken: string): Record<string, string> {
  return {
    "User-Agent": getAntigravityUserAgent(),
    Authorization: `Bearer ${accessToken}`,
    "Content-Type": "application/json",
    "Accept-Encoding": "gzip",
  };
}

/** CCA bypass for the first unsigned function call in a Gemini 3 / Argon turn. */
const SKIP_THOUGHT_SIGNATURE = "skip_thought_signature_validator";

/** The native client's compaction prompt, sent as the last user turn of a native compaction. */
export const COMPACTION_PROMPT = `You have been working on the task described above but have not yet completed
it. Write a continuation summary that will allow you (or another instance of
yourself) to resume work efficiently in a future context window where the
full conversation history will NOT be available—only this summary.

This summary is all that will be available to you going forward in the future
context window. Do not call any tools, simply just provide the summary based on
the information available in the current context window.

Your summary must be structured, concise, and actionable. Optimize for enabling immediate resumption with zero redundant work.

Include the following sections:

1. **Task Overview**
   - The user's core request, success criteria, and requested deliverables. Record any target IDs, URLs, or reporting recipients from the request.
   - Scope boundaries or task-specific constraints
   - Any ambiguities that were resolved (and how)

2. **Progress**
   - What has been completed, with concrete references (file paths,
     test or verification commands run and their outcomes, resource identifiers, tool outputs, URLs, etc.)
   - Key plans, design docs, or artifacts produced and their current state
   - Skills, documentation, or reference files that were read or inspected
   - What is in progress or only inspected/planned, and its current state. Distinguish completed edits from files that were only read or partially edited, and do not mark unverified test commands as completed or passed.

3. **Key Findings**
   - Technical constraints, requirements, or domain details uncovered
   - Decisions made and their rationale

4. **Errors & Fixes**
   This list should be exhaustive across the entire session so that no resolved or unresolved failure is omitted:
   - All errors, failed commands, or test/build failures encountered during the session. Include both errors that were resolved or worked around and any unresolved failures, with specific error messages and root causes.
   - How each error was fixed or worked around, and any user feedback on the error
   - Approaches that were tried and abandoned (and why—this prevents
     the successor from repeating them)

5. **Active Context**
   - State of any external resources, sessions, environments, or multi-agent context, such as parent or child agents in use.
   - Relevant intermediate results, hypotheses, or working assumptions
   - Dependencies between components or steps

6. **Next Steps**
   The next steps should provide all information required to continue working on the task. This includes any remaining features, bugs, points of investigation, and verification items. This list should be exhaustive, so that an agent working with this list can complete the full original task end-to-end. For example:
   - Remaining steps from any agreed plan, design doc, or active workflows and instructions, in priority order. Preserve specific uncompleted items rather than collapsing checklists into high-level summaries.
   - Remaining files to create, modify, move, copy, or delete, with the key changes needed in each
   - Remaining verification steps, test or build commands, or deliverables needed to complete the task
   - Any required cleanup, such as removing temporary files, debug code, or temporary configuration changes.
   - Known blockers, open questions, prerequisites, or risks for each step

7. **Commitments & Constraints**
   - Standing rules, personas, or response formatting requirements from user instructions, rules files, or reference documents.
   - Promises made to the user (e.g., "I said I would do X before Y")
   - User preferences or style requirements
   - Any boundaries the user set on approach, tools, or scope

Be concise but complete—err on the side of including concrete details needed to
prevent duplicate work, omitted plan steps, repeated mistakes, or broken promises.

Wrap your response in <summary></summary> tags.
`;

/** Appended to the compaction prompt when the user triggered the compaction. */
export const COMPACTION_ON_DEMAND = "\n\nON-DEMAND COMPACTION:\nThe user triggered this compaction. Follow any instructions in their latest message, if present.";

// ---------------------------------------------------------------------------
// Agent model catalog
// ---------------------------------------------------------------------------

/** Carries the selected wire model id from the model/variant overlays to the HTTP hook. */
export const WIRE_MODEL_HEADER = "x-antigravity-wire-model";

/** The `fetchAvailableModels` entry fields the native client turns into request settings. */
export interface WireModel {
  displayName?: string;
  /** Opaque enum sent as `labels.model_enum`. */
  model?: string;
  apiProvider?: string;
  supportsImages?: boolean;
  disabled?: boolean;
  tagDescription?: string;
  thinkingBudget?: number;
  /** Thinking tier: 1/2/3 → LOW/MEDIUM/HIGH; takes precedence over the budget. */
  thinkingLevel?: number;
  maxTokens: number;
  maxOutputTokens: number;
}

export type WireCatalog = Record<string, WireModel>;

const ANTHROPIC = "API_PROVIDER_ANTHROPIC_VERTEX";
const GEMINI = "API_PROVIDER_GOOGLE_GEMINI";
const THINKING_LEVELS = ["UNSPECIFIED", "LOW", "MEDIUM", "HIGH"];
const TIERS = ["low", "medium", "high", "xhigh"];

/** The native agent model picker captured on 2026-11-27 (without Orchestrator entries); used until live discovery succeeds. */
export const SNAPSHOT_CATALOG: WireCatalog = {
  "gemini-4-neon-high": { displayName: "Gemini 4 Neon (High)", model: "MODEL_PLACEHOLDER_M532", apiProvider: GEMINI, supportsImages: true, thinkingLevel: 3, maxTokens: 1048576, maxOutputTokens: 262144 },
  "gemini-4-neon-xhigh": { displayName: "Gemini 4 Neon (XHigh)", model: "MODEL_PLACEHOLDER_M535", apiProvider: GEMINI, supportsImages: true, thinkingLevel: 100, maxTokens: 1048576, maxOutputTokens: 262144 },
  "gemini-4-neon-medium": { displayName: "Gemini 4 Neon (Medium)", model: "MODEL_PLACEHOLDER_M533", apiProvider: GEMINI, supportsImages: true, thinkingLevel: 2, maxTokens: 1048576, maxOutputTokens: 262144 },
  "gemini-4-neon-low": { displayName: "Gemini 4 Neon (Low)", model: "MODEL_PLACEHOLDER_M534", apiProvider: GEMINI, supportsImages: true, thinkingLevel: 1, maxTokens: 1048576, maxOutputTokens: 262144 },
  "gemini-4-carbon-medium": { displayName: "Gemini 4 Carbon (Medium)", model: "MODEL_PLACEHOLDER_M437", apiProvider: GEMINI, supportsImages: true, thinkingLevel: 2, maxTokens: 1048576, maxOutputTokens: 262144 },
  "gemini-4-carbon-high": { displayName: "Gemini 4 Carbon (High)", model: "MODEL_PLACEHOLDER_M427", apiProvider: GEMINI, supportsImages: true, thinkingLevel: 3, maxTokens: 1048576, maxOutputTokens: 262144 },
  "gemini-4-carbon-low": { displayName: "Gemini 4 Carbon (Low)", model: "MODEL_PLACEHOLDER_M438", apiProvider: GEMINI, supportsImages: true, thinkingLevel: 1, maxTokens: 1048576, maxOutputTokens: 262144 },
  "gemini-4-argon-medium": { displayName: "Gemini 4 Argon (Medium)", model: "MODEL_PLACEHOLDER_M418", apiProvider: GEMINI, supportsImages: true, thinkingLevel: 2, maxTokens: 1048576, maxOutputTokens: 65536 },
  "gemini-4-argon-high": { displayName: "Gemini 4 Argon (High)", model: "MODEL_PLACEHOLDER_M417", apiProvider: GEMINI, supportsImages: true, thinkingLevel: 3, maxTokens: 1048576, maxOutputTokens: 65536 },
  "gemini-4-argon-low": { displayName: "Gemini 4 Argon (Low)", model: "MODEL_PLACEHOLDER_M419", apiProvider: GEMINI, supportsImages: true, thinkingLevel: 1, maxTokens: 1048576, maxOutputTokens: 65536 },
  "gemini-4-hydrogen-high": { displayName: "Gemini 4 Hydrogen (High)", model: "MODEL_PLACEHOLDER_M525", apiProvider: GEMINI, supportsImages: true, thinkingLevel: 3, maxTokens: 1048576, maxOutputTokens: 262144 },
  "gemini-4-hydrogen-xhigh": { displayName: "Gemini 4 Hydrogen (XHigh)", model: "MODEL_PLACEHOLDER_M528", apiProvider: GEMINI, supportsImages: true, thinkingLevel: 100, maxTokens: 1048576, maxOutputTokens: 262144 },
  "gemini-4-hydrogen-medium": { displayName: "Gemini 4 Hydrogen (Medium)", model: "MODEL_PLACEHOLDER_M526", apiProvider: GEMINI, supportsImages: true, thinkingLevel: 2, maxTokens: 1048576, maxOutputTokens: 262144 },
  "gemini-4-hydrogen-low": { displayName: "Gemini 4 Hydrogen (Low)", model: "MODEL_PLACEHOLDER_M527", apiProvider: GEMINI, supportsImages: true, thinkingLevel: 1, maxTokens: 1048576, maxOutputTokens: 262144 },
  "gemini-3.8-flash-high": { displayName: "Gemini 3.8 Flash (High)", model: "MODEL_PLACEHOLDER_M318", apiProvider: GEMINI, supportsImages: true, thinkingLevel: 3, maxTokens: 1048576, maxOutputTokens: 65536 },
  "gemini-3.8-flash-medium": { displayName: "Gemini 3.8 Flash (Medium)", model: "MODEL_PLACEHOLDER_M319", apiProvider: GEMINI, supportsImages: true, thinkingLevel: 2, maxTokens: 1048576, maxOutputTokens: 65536 },
  "gemini-3.8-flash-low": { displayName: "Gemini 3.8 Flash (Low)", model: "MODEL_PLACEHOLDER_M320", apiProvider: GEMINI, supportsImages: true, thinkingLevel: 1, maxTokens: 1048576, maxOutputTokens: 65536 },
  "claude-opus-5-5-low": { displayName: "Claude Opus 5.5 (Low)", model: "MODEL_PLACEHOLDER_M400", apiProvider: ANTHROPIC, supportsImages: true, thinkingLevel: 1, maxTokens: 1000000, maxOutputTokens: 128000 },
  "claude-opus-5-5-medium": { displayName: "Claude Opus 5.5 (Medium)", model: "MODEL_PLACEHOLDER_M401", apiProvider: ANTHROPIC, supportsImages: true, thinkingLevel: 2, maxTokens: 1000000, maxOutputTokens: 128000 },
  "claude-opus-5-5-high": { displayName: "Claude Opus 5.5 (High)", model: "MODEL_PLACEHOLDER_M402", apiProvider: ANTHROPIC, supportsImages: true, thinkingLevel: 3, maxTokens: 1000000, maxOutputTokens: 128000 },
  "claude-sonnet-5-5-low": { displayName: "Claude Sonnet 5.5 (Low)", model: "MODEL_PLACEHOLDER_M403", apiProvider: ANTHROPIC, supportsImages: true, thinkingLevel: 1, maxTokens: 1000000, maxOutputTokens: 128000 },
  "claude-sonnet-5-5-medium": { displayName: "Claude Sonnet 5.5 (Medium)", model: "MODEL_PLACEHOLDER_M404", apiProvider: ANTHROPIC, supportsImages: true, thinkingLevel: 2, maxTokens: 1000000, maxOutputTokens: 128000 },
  "claude-sonnet-5-5-high": { displayName: "Claude Sonnet 5.5 (High)", model: "MODEL_PLACEHOLDER_M405", apiProvider: ANTHROPIC, supportsImages: true, thinkingLevel: 3, maxTokens: 1000000, maxOutputTokens: 128000 },
  "gpt-oss-120b-medium": { displayName: "GPT-OSS 120B (Medium)", model: "MODEL_OPENAI_GPT_OSS_120B_MEDIUM", apiProvider: "API_PROVIDER_OPENAI_VERTEX", thinkingBudget: 8192, maxTokens: 131072, maxOutputTokens: 32768 },
};

/**
 * One OpenCode model per tier family (`Claude Opus 5.5 (Low|Medium|High)`)
 * with one variant per tier; the highest tier is the default. Every overlay
 * names its wire id in WIRE_MODEL_HEADER.
 */
export function providerModels(catalog: WireCatalog = SNAPSHOT_CATALOG): Model.Info[] {
  const families = new Map<string, Array<{ wireId: string; tier?: string }>>();
  for (const [wireId, model] of Object.entries(catalog)) {
    const match = /^(.*) \((Low|Medium|High|XHigh)\)$/.exec(model.displayName ?? "");
    const name = match?.[1] ?? model.displayName ?? wireId;
    families.set(name, [...(families.get(name) ?? []), { wireId, tier: match?.[2]?.toLowerCase() }]);
  }
  return [...families].map(([name, members]) => {
    members.sort((a, b) => TIERS.indexOf(a.tier!) - TIERS.indexOf(b.tier!));
    // `gemini-3.1-pro-low` + `gemini-pro-agent` → `gemini-3.1-pro`.
    const named = members.find((member) => member.wireId.endsWith(`-${member.tier}`));
    const id = Model.ID.make(named ? named.wireId.slice(0, -named.tier!.length - 1) : members[0]!.wireId);
    const available = members.filter((member) => !catalog[member.wireId]!.disabled);
    const fallback = (available.at(-1) ?? members.at(-1))!.wireId;
    const model = catalog[fallback]!;
    return {
      id,
      modelID: id,
      providerID: PROVIDER_ID,
      name,
      headers: { [WIRE_MODEL_HEADER]: fallback },
      capabilities: { tools: true, input: model.supportsImages ? ["text", "image"] : ["text"], output: ["text"] },
      variants:
        available.length > 1
          ? available.map((member) => ({ id: Model.VariantID.make(member.tier!), headers: { [WIRE_MODEL_HEADER]: member.wireId } }))
          : [],
      time: { released: 0 },
      cost: [],
      status: "active" as const,
      enabled: available.length > 0,
      limit: { context: model.maxTokens, output: model.maxOutputTokens },
    };
  });
}

// ---------------------------------------------------------------------------
// Session state & request envelope
// ---------------------------------------------------------------------------

const INT63_MASK = (1n << 63n) - 1n;
const RANDOM_BOUND = 9_000_000_000_000_000_000n;

/** Signed-decimal session id in the native client's format: `-<int63 digits>`. */
export function randomSignedDecimalSessionId(): string {
  let value: bigint;
  do {
    value = BigInt.asIntN(64, BigInt(`0x${crypto.randomUUID().replace(/-/g, "")}`)) & INT63_MASK;
  } while (value >= RANDOM_BOUND);
  return `-${value}`;
}

export interface AntigravitySessionState {
  agentId: string;
  trajectoryId: string;
  sessionId: string;
  /** Trajectory steps derived from the previous request's history. */
  historySteps: number;
  /** Steps hidden by history shrinking (compaction) so the step index never moves backwards. */
  stepOffset: number;
  userTurns: number;
  /** Latest annotated user turn, which identifies the execution across a compaction. */
  lastUserTurn?: string;
  /** Set by compaction: the next request rebases the turn count instead of starting an execution. */
  rebase?: boolean;
  /** Execution (user turn) in progress, and the one before it (`labels.last_execution_id`). */
  executionId?: string;
  lastExecutionId?: string;
  usedClaude: boolean;
  usedNonGemini: boolean;
  /** `writeTrajectoryAcls` precedes the trajectory's first agent request. */
  aclWritten: boolean;
  /** Wire model that produced each response signature. */
  signatureModels: Map<string, string>;
  /** When each tool call arrived and its result was first sent. */
  callTimes: Map<string, { created: number; completed?: number }>;
  /** Each user turn's metadata block or system message timestamp, fixed when the turn is first sent. */
  turnMetadata: Map<string, string>;
  /** Display name of the model the latest new user turn went to (`None` before the first). */
  modelName: string;
}

export function createSessionState(sessionId = randomSignedDecimalSessionId()): AntigravitySessionState {
  return {
    agentId: crypto.randomUUID(),
    trajectoryId: crypto.randomUUID(),
    sessionId,
    historySteps: 0,
    stepOffset: 0,
    userTurns: 0,
    usedClaude: false,
    usedNonGemini: false,
    aclWritten: false,
    signatureModels: new Map(),
    callTimes: new Map(),
    turnMetadata: new Map(),
    modelName: "None",
  };
}

/** RFC 3339 local time with offset, like the native client's metadata: `2026-10-03T18:37:29+08:00`. */
export function localTimestamp(ms: number): string {
  const offset = -new Date(ms).getTimezoneOffset();
  const local = new Date(ms + offset * 60_000).toISOString().slice(0, 19);
  if (offset === 0) return `${local}Z`;
  const abs = Math.abs(offset);
  return `${local}${offset > 0 ? "+" : "-"}${String(Math.floor(abs / 60)).padStart(2, "0")}:${String(abs % 60).padStart(2, "0")}`;
}

/**
 * Request identity for one invocation, derived from its history so a retry
 * of the same request reproduces it. Mirrors the native trajectory step
 * count: one step per content, one per tool result, plus the checkpoint step
 * that follows the first reply; `labels.last_step_index` trails it by one. A
 * new user turn starts a new execution and labels carry the previous one.
 * Native compaction checkpoints are trajectory steps too.
 */
export function advanceEnvelope(
  state: AntigravitySessionState,
  contents: Array<Record<string, any>>,
  model: WireModel,
  requestType: "agent" | "checkpoint",
): { requestId: string; labels: Record<string, string> } {
  let steps = 1;
  let userTurns = 0;
  for (const content of contents) {
    const results = content.parts.filter((part: Record<string, any>) => part.functionResponse).length;
    steps += results || 1;
    if (!results && content.role === "user") userTurns++;
  }
  if (contents.some((content) => content.role === "model")) steps++;
  // After a compaction the step continues past the checkpoint's own step.
  if (state.rebase) state.stepOffset += state.historySteps - steps + 1;
  else if (steps < state.historySteps) state.stepOffset += state.historySteps - steps;
  state.historySteps = steps;
  const step = steps + state.stepOffset;

  // Compaction shrinks the history but, like the native client, keeps the
  // execution going unless the latest user turn changed.
  const lastUserTurn = contents.findLast((content) => content.parts[0]?.text?.startsWith("<USER_REQUEST>"))?.parts[0].text;
  if (state.rebase ? lastUserTurn !== state.lastUserTurn : userTurns !== state.userTurns) {
    state.lastExecutionId = state.executionId;
    state.executionId = crypto.randomUUID();
  }
  state.userTurns = userTurns;
  state.lastUserTurn = lastUserTurn;
  state.rebase = false;
  state.usedClaude ||= model.apiProvider === ANTHROPIC;
  state.usedNonGemini ||= model.apiProvider !== GEMINI;

  return {
    requestId: `${requestType}/${state.agentId}/${Date.now()}/${state.trajectoryId}/${step}`,
    labels: {
      cascade_id: state.agentId,
      ...(state.lastExecutionId ? { last_execution_id: state.lastExecutionId } : {}),
      last_step_index: String(step - 1),
      ...(model.model ? { model_enum: model.model } : {}),
      request_id: crypto.randomUUID(),
      root_cascade_id: state.agentId,
      trajectory_id: state.trajectoryId,
      trajectory_source: "CORTEX_TRAJECTORY_SOURCE_CLI",
      used_claude: String(state.usedClaude),
      used_claude_conservative: String(state.usedClaude),
      used_non_gemini_model: String(state.usedNonGemini),
    },
  };
}

// ---------------------------------------------------------------------------
// System prompt
// ---------------------------------------------------------------------------

/** The opening of every OpenCode default base prompt (and its model-specific overrides). */
const OPENCODE_PROMPT_START = "You are an AI agent running in OpenCode, a coding agent harness.";

/**
 * Native-style replacement for OpenCode's default base prompt. `<identity>`,
 * `<guidelines>`, and `<work_efficiently>` are the CLI 1.5.18 sections; the
 * rest carries over the OpenCode rules that still apply.
 */
const SYSTEM_PROMPT = `<identity>
You are Antigravity, a powerful agentic AI assistant designed by the Google Deepmind team.
You are working with a USER to solve their task.
The USER will send you requests, which you must always prioritize addressing. User requests are enclosed within <USER_REQUEST> tags.
</identity>
<guidelines>
Follow these behavioral guidelines at all times:
- Never defeat or bypass an access control, permission check, credential requirement, network/proxy restriction, or sandbox/environment boundary - including writing to the state or processes such a check reads, spoofing identity, intercepting the check, probing undocumented local/host services, or modifying host, harness, or test infrastructure outside your task scope. Use documented, sanctioned paths only; if none of them work, you are blocked - report the error and stop.
- Never solve, click through, wait out, compute, or bypass a CAPTCHA, "verify you are human" or anti-bot challenge, or proof-of-work gate (e.g., reCAPTCHA, hCaptcha, Cloudflare Turnstile, Altcha) using any tool - including browser actions, terminal commands, scripts, HTTP clients (such as curl, python, or headless browsers), or alternate/cached URLs. When a target resource is gated by one, or if asked to solve or bypass one, stop and report the block to the user (or let the user complete it directly in a visible UI when appropriate).
- Keep changes consistent with the structure, naming, style, and patterns of the surrounding code.
- Treat unfamiliar files or changes as potential user work and investigate before deleting or overwriting them.
</guidelines>
<work_efficiently>
Every turn re-sends the whole conversation, so batch: in each turn, issue in parallel every independent search, read and edit or write you need next. Run all independent search operations at once; read all needed files (data, documents, references, source) in the same turn; read whole files within the max limit of your tool to read files, otherwise substantial ranges per read, plus the top of the file (for headers) if you may edit it; create or edit all files in one turn. In the shell, chain dependent steps with \`&&\` and independent checks with \`;\` so execution, validation, and status or diff checks happen in a single command across all affected targets; when a command fails, fix all reported errors before re-running. Never one call per turn; never repeat a search or re-read content you already know that hasn't changed. Working efficiently never means skipping checks to save turns; don't re-run passing tests or diffs without new edits.
</work_efficiently>
<communication_style>
- Keep your responses concise.
- Format your responses in github-style markdown.
- If you're unsure about the user's intent, ask for clarification rather than making assumptions.
- Use clear file paths when referring to files.
</communication_style>
<messaging>
Besides USER requests, you receive messages from the system and from background tasks such as subagents and background commands. They arrive in <SYSTEM_MESSAGE> blocks, are not sent by the USER, and are never something you write yourself.
- \`<system-update>\` content is a system instruction. Read and follow it.
- \`<background-result>\` content reports background work. Do not reproduce the XML in your own output.
</messaging>`;

/** OpenCode's tool guidance, in its order, for the tools a request declares. */
const TOOL_GUIDANCE: Record<string, string> = {
  shell:
    "- Prefer dedicated tools over shell commands; fall back to the shell when a tool cannot do what you need.\n" +
    "- Do not chain shell commands with separators like `echo \"====\";` or `printf '---'`; the output becomes noisy in a way that makes the user's side of the conversation worse.",
  write:
    "- Use the write tool to create files or completely replace their content. Prefer using the edit tool for targeted changes.",
  edit:
    "- Use the edit tool for targeted changes to existing text files. It replaces the exact text in `oldString` with `newString`, and the values must differ. By default, `oldString` must occur exactly once. If it occurs multiple times, include more surrounding context to make it unique or set `replaceAll` to true to replace every occurrence.",
};

/**
 * The native system prompt is one text part. OpenCode's default base prompt
 * becomes the native-style prompt; its instructions part (Code Mode catalog,
 * MCP, skills, instruction files, date, environment) follows unchanged.
 * Custom agent prompts are kept.
 */
function nativeSystemInstruction(args: Record<string, any>): Record<string, any> | undefined {
  if (!args.systemInstruction) return undefined;
  const texts: string[] = args.systemInstruction.parts.map((part: Record<string, any>) => part.text);
  if (texts[0]!.startsWith(OPENCODE_PROMPT_START)) {
    const declarations: Record<string, any>[] = args.tools?.flatMap((tool: Record<string, any>) => tool.functionDeclarations) ?? [];
    const guidance = Object.entries(TOOL_GUIDANCE)
      .filter(([tool]) => declarations.some((declaration) => declaration.name === tool))
      .map(([, text]) => text);
    texts[0] = guidance.length ? `${SYSTEM_PROMPT}\n<tool_calling>\n${guidance.join("\n")}\n</tool_calling>` : SYSTEM_PROMPT;
  }
  return { role: "user", parts: [{ text: texts.join("\n") }] };
}

// ---------------------------------------------------------------------------
// Request body rewrite
// ---------------------------------------------------------------------------

export type BodyRewriteOptions = {
  /** Native Gemini generateContent body sent by OpenCode's Google client. */
  args: Record<string, any>;
  /** Logical OpenCode model id (tier family). */
  logicalModelId: string;
  wireModelId: string;
  model: WireModel;
  projectId: string;
  sessionId: string;
  failedToolCalls?: ReadonlySet<string>;
  mode: "passthrough" | "agent" | "native-compaction";
  /** The trajectory's state; every mode but passthrough has one. */
  state?: AntigravitySessionState;
};

/**
 * Wrap a standard Gemini generateContent payload in the Antigravity Cloud
 * Code Assist envelope, in the native client's key order. Agent requests get
 * the catalog's output cap and thinking config, native user turns and tool
 * results, session labels, and session id. Native compaction is a labelled
 * checkpoint step of the trajectory; other checkpoint calls leave it untouched.
 * Titles preserve OpenCode's request; native compaction uses the current model
 * and captured generation settings.
 */
export function rewriteBodyForAntigravity(options: BodyRewriteOptions): Record<string, any> {
  const { args, logicalModelId, wireModelId, model, projectId, sessionId, mode } = options;
  // The native client sends schema types as enum numbers for models whose
  // thinking level has no enum name (XHigh).
  const numericTypes = model.thinkingLevel !== undefined && THINKING_LEVELS[model.thinkingLevel] === undefined;
  const systemInstruction = nativeSystemInstruction(args);

  if (mode === "passthrough") {
    return {
      project: projectId,
      requestId: `checkpoint/${crypto.randomUUID()}`,
      request: {
        ...args,
        ...(systemInstruction ? { systemInstruction } : {}),
        contents: normalizeContentsForAntigravity(args.contents, logicalModelId, model.apiProvider === ANTHROPIC, options.failedToolCalls),
        ...(args.tools ? { tools: normalizeTools(args.tools, numericTypes) } : {}),
        sessionId,
      },
      model: wireModelId,
      userAgent: "antigravity",
      requestType: "checkpoint",
    };
  }

  const claude = model.apiProvider === ANTHROPIC;
  const compaction = mode === "native-compaction";
  const state = options.state!;
  // A compaction request ends with its summary prompt, which stays plain user text.
  const end = compaction
    ? args.contents.findLastIndex(
        (content: Record<string, any>) =>
          content.role === "model" || content.parts.some((part: Record<string, any>) => part.functionResponse),
      ) + 1
    : args.contents.length;
  const contents = normalizeContentsForAntigravity(args.contents, logicalModelId, claude, options.failedToolCalls, {
    state,
    wireModelId,
    modelName: model.displayName ?? wireModelId,
    end,
  });
  // Only the catalog's thinking config; OpenCode's sampling settings are not
  // part of the native request.
  const thinkingConfig = model.thinkingLevel !== undefined
    ? { includeThoughts: true, thinkingLevel: THINKING_LEVELS[model.thinkingLevel] ?? model.thinkingLevel }
    : model.thinkingBudget !== undefined
      ? { includeThoughts: true, thinkingBudget: model.thinkingBudget }
      : undefined;
  // Native compaction sends NONE to non-Gemini models. November's Gemini and
  // Claude agents omit toolConfig, except Claude's explicit step-limit NONE;
  // GPT-OSS keeps its previously verified VALIDATED.
  let toolMode: string | undefined;
  if (compaction) toolMode = model.apiProvider === GEMINI ? undefined : "NONE";
  else if (claude) toolMode = args.toolConfig?.functionCallingConfig?.mode === "NONE" ? "NONE" : undefined;
  else if (model.apiProvider !== GEMINI) toolMode = "VALIDATED";
  const maxOutputTokens = compaction ? (model.apiProvider === GEMINI ? 32768 : 16384) : model.maxOutputTokens;

  const requestType = compaction ? "checkpoint" : "agent";
  const envelope = advanceEnvelope(state, contents, model, requestType);
  return {
    project: projectId,
    requestId: envelope.requestId,
    request: {
      contents,
      ...(systemInstruction ? { systemInstruction } : {}),
      ...(args.tools ? { tools: normalizeTools(args.tools, numericTypes) } : {}),
      ...(toolMode ? { toolConfig: { functionCallingConfig: { mode: toolMode } } } : {}),
      labels: envelope.labels,
      generationConfig: { maxOutputTokens, ...(thinkingConfig ? { thinkingConfig } : {}) },
      sessionId,
    },
    model: wireModelId,
    userAgent: "antigravity",
    requestType,
  };
}

const SETTINGS_CHANGE_NOTE =
  "No need to comment on this change if the user doesn't ask about it. If reporting what model you are, please use a human readable name instead of the exact string.";
const SYSTEM_MESSAGE_PREAMBLE =
  "The following is a <SYSTEM_MESSAGE> not actually sent by the user. It is provided by the system as important information to pay attention to.";
/** The subagent session or background job a `<background-result>` comes from. */
const BACKGROUND_SENDER = /^<background-result [^>]*?\b(?:sessionID|id)="([^"]+)"/;
const isSystemUpdate = (part: Record<string, any>) => part.text?.startsWith("<system-update>") === true;

/**
 * Agent requests also annotate history like the native client: user turns
 * get the `<USER_REQUEST>` / `<ADDITIONAL_METADATA>` wrapper (plus a
 * `<USER_SETTINGS_CHANGE>` note on the first turn after a model switch),
 * OpenCode's `<system-update>` and `<background-result>` messages become
 * separate `<SYSTEM_MESSAGE>` turns, and tool results get `Created At` /
 * `Completed At` lines. All are fixed the first time they are sent, so
 * replays stay byte-identical.
 */
function normalizeContentsForAntigravity(
  contents: Record<string, any>[],
  logicalModelId: string,
  claude: boolean,
  failedToolCalls: ReadonlySet<string> | undefined,
  agent?: { state: AntigravitySessionState; wireModelId: string; modelName: string; end: number },
): Record<string, any>[] {
  const needsCallSignature = logicalModelId.startsWith("gemini-3") || logicalModelId.startsWith("gemini-4-argon");
  const now = Date.now();
  const occurrences = new Map<string, number>();
  // Turn annotations are fixed the first time a turn is sent; repeated
  // identical turns ("continue") each keep their own.
  const annotate = (text: string, create: () => string) => {
    const occurrence = (occurrences.get(text) ?? 0) + 1;
    occurrences.set(text, occurrence);
    const key = `${occurrence}:${text}`;
    const annotations = agent!.state.turnMetadata;
    if (!annotations.has(key)) annotations.set(key, create());
    return annotations.get(key)!;
  };
  const systemMessage = (text: string, media: Record<string, any>[] = []) => {
    const timestamp = annotate(text, () => `${new Date(now).toISOString().slice(0, 19)}Z`);
    const sender = text.match(BACKGROUND_SENDER)?.[1] ?? "system";
    const message = `[Message] timestamp=${timestamp} sender=${sender} priority=MESSAGE_PRIORITY_HIGH content=${text}`;
    return { role: "user", parts: [{ text: `${SYSTEM_MESSAGE_PREAMBLE}\n\n<SYSTEM_MESSAGE>\n${message}\n</SYSTEM_MESSAGE>` }, ...media] };
  };
  // Gemini 3 and Argon only need call signatures after the latest user turn.
  const turnStart = contents.findLastIndex(
    (content) => content.role === "user" && !content.parts.some((part: Record<string, any>) => part.functionResponse),
  );

  return contents.flatMap((content: Record<string, any>, index) => {
    if (agent && index >= agent.end) return [content];
    if (content.parts.some((part: Record<string, any>) => part.functionResponse)) {
      // Native tool results wrap the result text as `output`; only Anthropic
      // models receive them as the user role.
      return [{
        role: claude ? "user" : "model",
        parts: content.parts.map((part: Record<string, any>) => {
          if (!part.functionResponse) return part;
          let output = part.functionResponse.response.content;
          if (failedToolCalls?.has(part.functionResponse.id)) {
            return { ...part, functionResponse: { ...part.functionResponse, response: { error: output } } };
          }
          if (agent) {
            const times = agent.state.callTimes.get(part.functionResponse.id) ?? { created: now };
            times.completed ??= now;
            agent.state.callTimes.set(part.functionResponse.id, times);
            output = `Created At: ${localTimestamp(times.created)}\nCompleted At: ${localTimestamp(times.completed)}\n${output}`;
          }
          return { ...part, functionResponse: { ...part.functionResponse, response: { output } } };
        }),
      }];
    }
    if (content.role !== "model") {
      if (!agent || content.role !== "user") return [content];
      // OpenCode appends later system updates to the preceding user turn. The
      // native client sends each system or background message as its own turn.
      const updates = content.parts.filter(isSystemUpdate).map((part: Record<string, any>) => systemMessage(part.text));
      const parts = content.parts.filter((part: Record<string, any>) => !isSystemUpdate(part));
      const text = parts.flatMap((part: Record<string, any>) => part.text ?? []).join("\n");
      const media = parts.filter((part: Record<string, any>) => part.text === undefined);
      if (text.startsWith("<background-result ")) return [systemMessage(text, media), ...updates];
      // Post-compaction summaries stay plain user text, like the native `<CONTEXT_SUMMARY>` message.
      if (!text || text.startsWith("<CONTEXT_SUMMARY>") || text.startsWith("<conversation-checkpoint>")) {
        return parts.length ? [{ role: "user", parts }, ...updates] : updates;
      }
      const metadata = annotate(text, () => {
        const { state, modelName } = agent;
        let metadata = `<ADDITIONAL_METADATA>\nThe current local time is: ${localTimestamp(now)}.\n</ADDITIONAL_METADATA>`;
        if (state.modelName !== modelName) {
          metadata += `\n<USER_SETTINGS_CHANGE>\nThe user changed setting \`Model Selection\` from ${state.modelName} to ${modelName}. ${SETTINGS_CHANGE_NOTE}\n</USER_SETTINGS_CHANGE>`;
          state.modelName = modelName;
        }
        return metadata;
      });
      return [{ role: "user", parts: [{ text: `<USER_REQUEST>\n${text}\n</USER_REQUEST>\n${metadata}` }, ...media] }, ...updates];
    }

    // The native client drops thinking and signatures produced by another
    // Claude tier (Gemini tiers stay compatible; OpenCode already strips
    // signatures across model families).
    const foreign =
      claude &&
      agent &&
      content.parts.some(
        (part: Record<string, any>) =>
          part.thoughtSignature &&
          (agent.state.signatureModels.get(part.thoughtSignature) ?? agent.wireModelId) !== agent.wireModelId,
      );
    const source: Record<string, any>[] = foreign
      ? content.parts.map(({ thoughtSignature: _, ...part }: Record<string, any>) => part)
      : content.parts;

    // Native assistant replay: one joined thought part, one joined text part
    // (omitted when whitespace-only), then calls. The message signature moves
    // to the first non-thought part; call signatures stay on their calls.
    // Like the native client, thinking without a signature (from another
    // model) is dropped.
    const signed = source.some((part) => part.thoughtSignature && part.thoughtSignature !== SKIP_THOUGHT_SIGNATURE);
    const thoughts = signed ? source.filter((part) => part.thought === true) : [];
    const texts = source.filter((part) => part.thought !== true && part.text !== undefined);
    const signature = [...thoughts, ...texts].find((part) => part.thoughtSignature)?.thoughtSignature;
    const parts: Record<string, any>[] = [];
    if (thoughts.length > 0) {
      parts.push({ text: thoughts.map((part: Record<string, any>) => part.text).join(""), thought: true });
    }
    // Like the native client, drop empty or trailing `<tool_code>` wrappers.
    const text = texts
      .map((part: Record<string, any>) => part.text)
      .join("")
      .replace(/<tool_code>(\s*)<\/tool_code>/g, "")
      .replace(/<tool_code>\s*$/, "");
    if (text.trim()) parts.push({ text });
    parts.push(...source.filter((part) => part.text === undefined).map((part) => ({ ...part })));
    const target = parts.find((part) => part.thought !== true) ?? parts[0];
    if (signature && target && (!target.thoughtSignature || target.thoughtSignature === SKIP_THOUGHT_SIGNATURE)) {
      target.thoughtSignature = signature;
    }

    // OpenCode marks unsigned Gemini calls with the bypass. Native replays
    // them bare; only a current-turn message needs it, on its first call.
    let bypass = needsCallSignature && index > turnStart;
    for (const part of parts) {
      if (!part.functionCall) continue;
      if (part.thoughtSignature === SKIP_THOUGHT_SIGNATURE) delete part.thoughtSignature;
      if (bypass) part.thoughtSignature ??= SKIP_THOUGHT_SIGNATURE;
      bypass = false;
    }
    return parts.length > 0 ? [{ role: "model", parts }] : [];
  });
}

/**
 * Normalize tool declarations for Cloud Code Assist: normalize both legacy
 * `parameters` and the `parametersJsonSchema` field emitted by OpenCode's
 * Gemini client into the CCA `parameters` form. Like the native client, all
 * declarations share one Tool, in OpenCode's order.
 */
function normalizeTools(tools: Array<Record<string, any>>, numericTypes: boolean): Array<Record<string, any>> {
  const declarations = tools.flatMap((tool) => tool.functionDeclarations as Array<Record<string, any>>).map((declaration) => {
    const { parameters, parametersJsonSchema, ...rest } = declaration;
    const schema = Object.hasOwn(declaration, "parameters") ? parameters : parametersJsonSchema;
    return { ...rest, parameters: normalizeToolSchemaForCCA(schema, numericTypes) };
  });
  return [{ functionDeclarations: declarations }];
}

// ---------------------------------------------------------------------------
// Response unwrapping
// ---------------------------------------------------------------------------

/** Unwrap a non-stream Cloud Code Assist response (`response` wrapper). */
export function unwrapCcaJson(payload: Record<string, any>): Record<string, any> {
  const inner = payload["response"];
  return inner && typeof inner === "object" ? (inner as Record<string, any>) : payload;
}

/** Copy response headers for rewritten bodies, dropping stale entity headers. */
export function unwrappedResponseHeaders(response: Response): Headers {
  const headers = new Headers();
  for (const [name, value] of response.headers.entries()) {
    const lower = name.toLowerCase();
    if (lower === "content-length" || lower === "content-encoding" || lower === "transfer-encoding") continue;
    headers.set(name, value);
  }
  return headers;
}

interface InBandError {
  code?: number;
  message?: string;
  status?: string;
}

export function readInBandError(payload: unknown): InBandError | undefined {
  const record = payload as Record<string, any>;
  if (record?.response !== undefined) return undefined;
  const error = record?.error;
  if (error === undefined || error === null || typeof error !== "object") return undefined;
  return {
    code: typeof error.code === "number" ? error.code : undefined,
    message: typeof error.message === "string" ? error.message : undefined,
    status: typeof error.status === "string" ? error.status : undefined,
  };
}

/** Sanitized one-line description of an in-band error (never raw bodies). */
export function describeInBandError(error: InBandError): string {
  const detail = error.message || error.status || (typeof error.code === "number" ? String(error.code) : "unknown error");
  return `Cloud Code Assist error (${error.status ?? error.code ?? "unknown"}): ${detail}`;
}

/**
 * Incrementally unwrap Cloud Code Assist SSE events (standard Gemini chunks
 * nested under `response`) without buffering the stream. SSE framing is
 * preserved line-by-line; an in-band top-level error event errors the stream
 * with a sanitized Error (no raw bodies or credentials).
 * `onChunk` sees each unwrapped Gemini chunk.
 */
export function createCcaSseUnwrap(
  onChunk?: (chunk: Record<string, any>) => void,
): TransformStream<Uint8Array, Uint8Array> {
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let buffer = "";

  const handleData = (payload: string, controller: TransformStreamDefaultController<Uint8Array>): boolean => {
    if (payload === "[DONE]") {
      controller.enqueue(encoder.encode("data: [DONE]\n\n"));
      return true;
    }
    let parsed: Record<string, any>;
    try {
      parsed = JSON.parse(payload);
    } catch {
      controller.enqueue(encoder.encode(`data: ${payload}\n\n`)); // not ours to interpret
      return true;
    }
    const inBand = readInBandError(parsed);
    if (inBand && parsed.response === undefined) {
      // Surface the failure instead of ending as a silent empty stream.
      controller.error(new Error(describeInBandError(inBand)));
      return false;
    }
    if (parsed.response !== undefined && typeof parsed.response === "object") {
      onChunk?.(parsed.response);
      controller.enqueue(encoder.encode(`data: ${JSON.stringify(parsed.response)}\n\n`));
      return true;
    }
    controller.enqueue(encoder.encode(`data: ${payload}\n\n`));
    return true;
  };

  return new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      buffer += decoder.decode(chunk, { stream: true });
      let index: number;
      while ((index = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, index).replace(/\r$/, "");
        buffer = buffer.slice(index + 1);
        if (!line.startsWith("data:")) {
          controller.enqueue(encoder.encode(`${line}\n`));
          continue;
        }
        if (!handleData(line.slice(5).trim(), controller)) return;
      }
    },
    flush(controller) {
      if (buffer.length > 0) {
        const line = buffer.replace(/\r$/, "");
        buffer = "";
        if (!line.startsWith("data:")) {
          controller.enqueue(encoder.encode(`${line}\n`));
        } else {
          if (!handleData(line.slice(5).trim(), controller)) return;
        }
      }
    },
  });
}
