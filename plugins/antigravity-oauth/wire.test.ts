import { describe, expect, setSystemTime, test } from "bun:test";
import {
  SNAPSHOT_CATALOG,
  WIRE_MODEL_HEADER,
  advanceEnvelope,
  createCcaSseUnwrap,
  createSessionState,
  getAntigravityUserAgent,
  providerModels,
  rewriteBodyForAntigravity,
} from "./wire.ts";
import { normalizeSchemaForCCA } from "./schema.ts";

const SKIP = "skip_thought_signature_validator";

// ---------------------------------------------------------------------------
// User agent
// ---------------------------------------------------------------------------

describe("antigravity user agent", () => {
  test("matches the captured CLI language server fingerprint", () => {
    const version = process.env.OPENCODE_ANTIGRAVITY_CLI_VERSION;
    delete process.env.OPENCODE_ANTIGRAVITY_CLI_VERSION;
    expect(getAntigravityUserAgent()).toBe("antigravity/cli/1.5.18 (aidev_client; os_type=linux; arch=amd64; cl=1030252320; auth_method=consumer)");
    process.env.OPENCODE_ANTIGRAVITY_CLI_VERSION = "9.9.9";
    process.env.OPENCODE_ANTIGRAVITY_OS = "darwin";
    process.env.OPENCODE_ANTIGRAVITY_ARCH = "arm64";
    expect(getAntigravityUserAgent()).toBe("antigravity/cli/9.9.9 (aidev_client; os_type=darwin; arch=arm64; cl=1030252320; auth_method=consumer)");
    delete process.env.OPENCODE_ANTIGRAVITY_OS;
    delete process.env.OPENCODE_ANTIGRAVITY_ARCH;
    if (version === undefined) delete process.env.OPENCODE_ANTIGRAVITY_CLI_VERSION;
    else process.env.OPENCODE_ANTIGRAVITY_CLI_VERSION = version;
  });
});

// ---------------------------------------------------------------------------
// Session state & request envelope
// ---------------------------------------------------------------------------

const user = (text: string) => ({ role: "user", parts: [{ text }] });
const reply = (text: string) => ({ role: "model", parts: [{ text }] });
const call = (name: string) => ({ role: "model", parts: [{ functionCall: { id: name, name, args: {} } }] });
const results = (...names: string[]) => ({
  role: "user",
  parts: names.map((name) => ({ functionResponse: { id: name, name, response: { name, content: "ok" } } })),
});

describe("session envelope", () => {
  test("step index and execution ids follow the native trajectory", () => {
    const state = createSessionState();
    const model = SNAPSHOT_CATALOG["gemini-3.8-flash-low"]!;
    const stepOf = (requestId: string) => Number(requestId.split("/").at(-1));

    // Captured sequence: first prompt is step 2, the checkpoint after the
    // first reply adds a step, tool calls and results add one step each.
    const first = advanceEnvelope(state, [user("a")], model, "agent");
    expect(first.requestId).toMatch(new RegExp(`^agent/${state.agentId}/\\d+/${state.trajectoryId}/2$`));
    expect(first.labels).toEqual({
      cascade_id: state.agentId,
      last_step_index: "1",
      model_enum: "MODEL_PLACEHOLDER_M320",
      request_id: expect.stringMatching(/^[0-9a-f-]{36}$/),
      root_cascade_id: state.agentId,
      trajectory_id: state.trajectoryId,
      trajectory_source: "CORTEX_TRAJECTORY_SOURCE_CLI",
      used_claude: "false",
      used_claude_conservative: "false",
      used_non_gemini_model: "false",
    });

    const second = advanceEnvelope(state, [user("a"), reply("b"), user("c")], model, "agent");
    expect(stepOf(second.requestId)).toBe(5);
    const execution = second.labels["last_execution_id"];
    expect(execution).toMatch(/^[0-9a-f-]{36}$/);

    // A tool continuation stays in the same execution.
    const toolTurn = [user("a"), reply("b"), user("c"), call("x"), results("x")];
    const third = advanceEnvelope(state, toolTurn, model, "agent");
    expect(stepOf(third.requestId)).toBe(7);
    expect(third.labels["last_execution_id"]).toBe(execution);

    // Retries of the same history reproduce the step and execution; each request gets its own id.
    const { request_id: _, ...retry } = advanceEnvelope(state, toolTurn, model, "agent").labels;
    const { request_id: __, ...original } = third.labels;
    expect(retry).toEqual(original);

    // Four batched results are four steps; the next user turn moves the execution on.
    const batched = advanceEnvelope(state, [...toolTurn, call("y"), results("y1", "y2", "y3", "y4"), user("d")], model, "agent");
    expect(stepOf(batched.requestId)).toBe(13);
    expect(batched.labels["last_execution_id"]).not.toBe(execution);

    // Compacted history never moves the step backwards.
    const compacted = advanceEnvelope(state, [user("summary"), user("e")], model, "agent");
    expect(stepOf(compacted.requestId)).toBe(13);

    // After a compaction the step moves past the checkpoint.
    state.rebase = true;
    expect(stepOf(advanceEnvelope(state, [user("summary"), user("e")], model, "agent").requestId)).toBe(14);
  });

  test("model family flags stay set once a non-Gemini model is used", () => {
    const state = createSessionState();
    const flags = (wireId: string) => {
      const { labels } = advanceEnvelope(state, [user("a")], SNAPSHOT_CATALOG[wireId]!, "agent");
      return [labels["used_claude"], labels["used_claude_conservative"], labels["used_non_gemini_model"]];
    };
    expect(flags("gpt-oss-120b-medium")).toEqual(["false", "false", "true"]);
    expect(flags("claude-opus-5-5-low")).toEqual(["true", "true", "true"]);
    expect(flags("gemini-3.8-flash-high")).toEqual(["true", "true", "true"]);
  });
});

// ---------------------------------------------------------------------------
// Body rewrite
// ---------------------------------------------------------------------------

function baseArgs(): Record<string, any> {
  return {
    contents: [{ role: "user", parts: [{ text: "hi" }] }],
    systemInstruction: { parts: [{ text: "system prompt" }] },
    generationConfig: {},
  };
}

const ARGON_MODEL = {
  displayName: "Gemini 4 Argon (Low)",
  model: "MODEL_PLACEHOLDER_M419",
  apiProvider: "API_PROVIDER_GOOGLE_GEMINI",
  thinkingBudget: -1,
  thinkingLevel: 1,
  maxTokens: 1048576,
  maxOutputTokens: 65536,
};

function rewrite(
  args: Record<string, any>,
  wireModelId: string,
  state = createSessionState(),
  mode: "agent" | "passthrough" | "native-compaction" = "agent",
  model = SNAPSHOT_CATALOG[wireModelId]!,
): Record<string, any> {
  return rewriteBodyForAntigravity({
    args,
    logicalModelId: wireModelId.replace(/-(low|medium|high)$/, ""),
    wireModelId,
    model,
    projectId: "proj-1",
    sessionId: state.sessionId,
    mode,
    state,
  });
}

describe("body rewrite", () => {
  test("preserves Hydrogen XHigh and future numeric thinking levels on the wire", () => {
    for (const thinkingLevel of [100, 101]) {
      const body = rewrite(baseArgs(), "gemini-4-hydrogen-xhigh", createSessionState(), "agent", {
        ...SNAPSHOT_CATALOG["gemini-4-hydrogen-xhigh"]!,
        thinkingLevel,
      });
      expect(JSON.parse(JSON.stringify(body)).request.generationConfig).toEqual({
        maxOutputTokens: 262144,
        thinkingConfig: { includeThoughts: true, thinkingLevel },
      });
    }
  });

  test("prefers Argon's catalog thinking level over its budget for agent and compaction requests", () => {
    for (const kind of ["agent", "native-compaction"] as const) {
      const body = rewrite(baseArgs(), "gemini-4-argon-low", createSessionState(), kind, ARGON_MODEL);
      expect(body.request.generationConfig.thinkingConfig).toEqual({ includeThoughts: true, thinkingLevel: "LOW" });
    }
  });

  test("replaces OpenCode's default base prompt for every model and mode, keeping custom prompts", () => {
    const args = baseArgs();
    args.systemInstruction = {
      parts: [
        { text: "You are an AI agent running in OpenCode, a coding agent harness. Help the user.\n\n# Code comments\nSparingly." },
        { text: "# Code Mode\n\nUse `execute`.\n\nToday's date: Sat Nov 28 2026" },
      ],
    };
    args.tools = [{ functionDeclarations: [{ name: "shell", parameters: { type: "object", properties: {} } }] }];
    for (const [model, mode] of [["claude-opus-5-5-high", "agent"], ["gemini-4-neon-high", "passthrough"]] as const) {
      const text: string = rewrite(structuredClone(args), model, createSessionState(), mode).request.systemInstruction.parts[0].text;
      expect(text).toStartWith("<identity>\nYou are Antigravity");
      expect(text).not.toContain("OpenCode");
      expect(text).not.toContain("# Code comments");
      expect(text).toContain("<tool_calling>\n- Prefer dedicated tools over shell commands");
      expect(text).not.toContain("edit tool");
      expect(text).toEndWith("</tool_calling>\n# Code Mode\n\nUse `execute`.\n\nToday's date: Sat Nov 28 2026");
    }
  });

  test("produces the Cloud Code Assist envelope", () => {
    const args = baseArgs();
    args.systemInstruction = { parts: [{ text: "system" }, { text: "prompt" }] };
    args.generationConfig = { temperature: 0.5, topK: 3, maxOutputTokens: 100, thinkingConfig: { includeThoughts: true, thinkingLevel: "high" } };
    args.tools = [{ functionDeclarations: [{ name: "t", parameters: { type: "object", properties: {} } }] }];
    const body = rewrite(args, "gemini-3.8-flash-low");
    expect(body.project).toBe("proj-1");
    expect(body.model).toBe("gemini-3.8-flash-low");
    expect(body.userAgent).toBe("antigravity");
    expect(body.requestType).toBe("agent");
    expect(body.requestId).toMatch(/^agent\//);
    expect(Object.keys(body)).toEqual(["project", "requestId", "request", "model", "userAgent", "requestType"]);
    expect(Object.keys(body.request)).toEqual([
      "contents",
      "systemInstruction",
      "tools",
      "labels",
      "generationConfig",
      "sessionId",
    ]);
    // The native system prompt is a single part.
    expect(body.request.systemInstruction).toEqual({ role: "user", parts: [{ text: "system\nprompt" }] });
    expect(body.request.sessionId).toMatch(/^-\d+$/);
    // Only the catalog's output cap and thinking level; OpenCode's sampling settings are dropped.
    expect(body.request.generationConfig).toEqual({
      maxOutputTokens: 65536,
      thinkingConfig: { includeThoughts: true, thinkingLevel: "LOW" },
    });
    expect(body.request.toolConfig).toBeUndefined();
    expect(body.request.labels.model_enum).toBe("MODEL_PLACEHOLDER_M320");
  });

  test("title requests preserve OpenCode's model and payload without advancing the trajectory", () => {
    const state = createSessionState();
    const args = { ...baseArgs(), generationConfig: { temperature: 0.5, maxOutputTokens: 100 } };
    const body = rewrite(args, "claude-opus-5-5-high", state, "passthrough");
    expect(body).toEqual({
      project: "proj-1",
      requestId: expect.stringMatching(/^checkpoint\/[0-9a-f-]{36}$/),
      request: { ...args, systemInstruction: { role: "user", parts: [{ text: "system prompt" }] }, sessionId: state.sessionId },
      model: "claude-opus-5-5-high",
      userAgent: "antigravity",
      requestType: "checkpoint",
    });
    expect(state.historySteps).toBe(0);
    expect(state.usedClaude).toBe(false);
  });

  test("Gemini compaction is a labelled checkpoint step on the current model without a toolConfig override", () => {
    const state = createSessionState();
    const args = {
      ...baseArgs(),
      contents: [user("a"), call("x"), results("x")],
      tools: [{ functionDeclarations: [{ name: "t", parameters: { type: "object", properties: {} } }] }],
    };
    const agent = rewrite(args, "gemini-3.8-flash-medium", state);
    const steps = state.historySteps;

    const body = rewrite({ ...args, contents: [...args.contents, user("Summarize")] }, "gemini-3.8-flash-medium", state, "native-compaction");
    expect(body).toMatchObject({ model: "gemini-3.8-flash-medium", requestType: "checkpoint" });
    expect(body.requestId).toMatch(new RegExp(`^checkpoint/${state.agentId}/\\d+/${state.trajectoryId}/${steps + 1}$`));
    expect(body.request.labels).toMatchObject({ trajectory_id: state.trajectoryId, last_step_index: String(steps) });
    expect(Object.keys(body.request)).toEqual(["contents", "systemInstruction", "tools", "labels", "generationConfig", "sessionId"]);
    expect(body.request.toolConfig).toBeUndefined();
    expect(body.request.generationConfig).toEqual({
      maxOutputTokens: 32768,
      thinkingConfig: { includeThoughts: true, thinkingLevel: "MEDIUM" },
    });
    // The history replays as is, but the summary prompt (plain user text) ends
    // the turn, so the unsigned call drops the bypass it carried mid-turn.
    const [first, unsigned, result] = agent.request.contents;
    expect(unsigned.parts[0].thoughtSignature).toBe(SKIP);
    expect(body.request.contents).toEqual([
      first,
      { ...unsigned, parts: [{ ...unsigned.parts[0], thoughtSignature: undefined }] },
      result,
      user("Summarize"),
    ]);
  });

  test("omits Gemini toolConfig and retains non-Gemini tool modes", () => {
    const mode = (sdkMode: string, wireModelId: string) =>
      rewrite({ ...baseArgs(), toolConfig: { functionCallingConfig: { mode: sdkMode } } }, wireModelId).request.toolConfig
        ?.functionCallingConfig;
    expect(mode("NONE", "claude-opus-5-5-high")).toEqual({ mode: "NONE" });
    expect(mode("NONE", "gpt-oss-120b-medium")).toEqual({ mode: "VALIDATED" });
    for (const sdkMode of ["AUTO", "ANY"]) expect(mode(sdkMode, "claude-opus-5-5-high")).toBeUndefined();
    for (const sdkMode of ["AUTO", "NONE", "ANY"]) expect(mode(sdkMode, "gemini-4-hydrogen-high")).toBeUndefined();
  });

  test("tool results carry timestamped output text in the provider's native role", () => {
    const args = { contents: [user("a"), call("x"), results("x")] };
    for (const [wireModelId, role] of [["gemini-3.8-flash-low", "model"], ["claude-opus-5-5-low", "user"]]) {
      const content = rewrite(args, wireModelId!).request.contents[2];
      expect(content.role).toBe(role);
      expect(content.parts[0].functionResponse).toMatchObject({ id: "x", name: "x" });
      expect(content.parts[0].functionResponse.response.output).toMatch(/^Created At: \S+\nCompleted At: \S+\nok$/);
    }
  });

  test("annotates user turns once, with a settings note after model switches", () => {
    const state = createSessionState();
    const first = rewrite({ contents: [user("a")] }, "claude-opus-5-5-low", state).request.contents;
    expect(first[0].parts[0].text).toMatch(
      /^<USER_REQUEST>\na\n<\/USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe current local time is: \S+\.\n<\/ADDITIONAL_METADATA>\n<USER_SETTINGS_CHANGE>\nThe user changed setting `Model Selection` from None to Claude Opus 5\.5 \(Low\)\. /,
    );

    // Earlier turns and tool results replay byte-identically; only the next new turn notes the switch.
    const history = { contents: [user("a"), call("x"), results("x"), user("b")] };
    const second = rewrite(history, "claude-opus-5-5-high", state).request.contents;
    expect(second[0]).toEqual(first[0]);
    expect(second[3].parts[0].text).toContain("from Claude Opus 5.5 (Low) to Claude Opus 5.5 (High).");
    expect(rewrite(history, "claude-opus-5-5-high", state).request.contents).toEqual(second);
  });

  test("sends system updates and background results as separate, stable system message turns", () => {
    const state = createSessionState();
    const update = "<system-update>\nToday's date is now: Sun Nov 29 2026\n</system-update>";
    const background = '<background-result kind="subagent" sessionID="ses_1" state="idle" description="d">\ndone\n</background-result>';
    const reply = { role: "model", parts: [{ text: "ok" }] };
    setSystemTime(new Date("2026-11-29T01:02:03Z"));
    const first = rewrite({ contents: [{ role: "user", parts: [{ text: "a" }, { text: update }] }] }, "gemini-4-neon-high", state)
      .request.contents;
    expect(first).toHaveLength(2);
    expect(first[0].parts[0].text).toStartWith("<USER_REQUEST>\na\n</USER_REQUEST>\n<ADDITIONAL_METADATA>");
    expect(first[1]).toEqual({
      role: "user",
      parts: [{ text: expect.stringMatching(
        /^The following is a <SYSTEM_MESSAGE> not actually sent by the user\. It is provided by the system as important information to pay attention to\.\n\n<SYSTEM_MESSAGE>\n\[Message\] timestamp=2026-11-29T01:02:03Z sender=system priority=MESSAGE_PRIORITY_HIGH content=<system-update>\n[^]*\n<\/system-update>\n<\/SYSTEM_MESSAGE>$/,
      ) }],
    });

    // Earlier turns replay byte-identically as the history grows.
    setSystemTime(new Date("2026-11-29T05:00:00Z"));
    const history = [{ role: "user", parts: [{ text: "a" }, { text: update }] }, reply, user(background)];
    const second = rewrite({ contents: history }, "gemini-4-neon-high", state).request.contents;
    expect(second.slice(0, 2)).toEqual(first);
    expect(second[3].parts[0].text).toContain(`sender=ses_1 priority=MESSAGE_PRIORITY_HIGH content=${background}\n</SYSTEM_MESSAGE>`);
    expect(rewrite({ contents: [...history, reply] }, "gemini-4-neon-high", state).request.contents.slice(0, 4)).toEqual(second);
    setSystemTime();
  });

  test("drops thinking signed by another Claude tier", () => {
    const state = createSessionState();
    state.signatureModels.set("sig-low", "claude-opus-5-5-low");
    const turn = { role: "model", parts: [{ text: "thinking", thought: true, thoughtSignature: "sig-low" }, { text: "answer" }] };
    const args = { contents: [user("a"), turn, user("b")] };
    expect(rewrite(args, "claude-opus-5-5-low", state).request.contents[1].parts).toEqual([
      { text: "thinking", thought: true },
      { text: "answer", thoughtSignature: "sig-low" },
    ]);
    expect(rewrite(args, "claude-opus-5-5-medium", state).request.contents[1].parts).toEqual([{ text: "answer" }]);
  });

  test("normalizes Gemini 3 and Argon function-call signatures per model turn", () => {
    const contents = [
      user("a"),
      { role: "model", parts: [{ functionCall: { name: "older", args: {} }, thoughtSignature: SKIP }] },
      results("older"),
      user("b"),
      {
        role: "model",
        parts: [
          { functionCall: { name: "first", args: {} }, thoughtSignature: "signed" },
          { functionCall: { name: "second", args: {} }, thoughtSignature: SKIP },
        ],
      },
      { role: "user", parts: [{ functionResponse: { name: "first", response: { content: "" } } }] },
      { role: "model", parts: [{ functionCall: { name: "unsigned", args: {} } }] },
    ];
    for (const [wireModelId, model] of [
      ["gemini-3.8-flash-low", SNAPSHOT_CATALOG["gemini-3.8-flash-low"]!],
      ["gemini-4-argon-low", ARGON_MODEL],
    ] as const) {
      const signatures = rewrite({ contents }, wireModelId, createSessionState(), "agent", model)
        .request.contents.flatMap((content: Record<string, any>) => content.parts)
        .filter((part: Record<string, any>) => part.functionCall)
        .map((part: Record<string, any>) => part.thoughtSignature);

      // Calls before the latest user turn replay bare, like the native client;
      // only a current-turn message's first unsigned call gets the bypass.
      expect(signatures).toEqual([undefined, "signed", undefined, SKIP]);
    }
  });

  test("keeps thinking only for messages that carry a signature", () => {
    // Unsigned thinking comes from another model; native drops it for every family.
    const unsigned = { role: "model", parts: [{ text: "unsigned", thought: true }, { text: "answer" }] };
    expect(rewrite({ contents: [unsigned] }, "gemini-3.8-flash-low").request.contents).toEqual([
      { role: "model", parts: [{ text: "answer" }] },
    ]);

    const body = rewrite(
      {
        contents: [
          {
            role: "model",
            parts: [
              { text: "first ", thought: true },
              { text: "second", thought: true, thoughtSignature: "opaque" },
              { functionCall: { name: "tool", args: {} } },
            ],
          },
          unsigned,
        ],
      },
      "claude-opus-5-5-high",
    );

    // The signature moves to the first non-thought part, as the native client replays it.
    expect(body.request.contents).toEqual([
      {
        role: "model",
        parts: [
          { text: "first second", thought: true },
          { functionCall: { name: "tool", args: {} }, thoughtSignature: "opaque" },
        ],
      },
      { role: "model", parts: [{ text: "answer" }] },
    ]);
  });

  test("replays assistant parts in native order: joined thoughts, joined text, then calls", () => {
    const body = rewrite(
      {
        contents: [
          {
            role: "model",
            parts: [
              { text: "a", thought: true },
              { text: "b", thought: true },
              { functionCall: { name: "first", args: {} }, thoughtSignature: "call-sig" },
              { text: "x<tool_code> </tool_code>", thoughtSignature: "text-sig" },
              { text: "y<tool_code>\n" },
              { functionCall: { name: "second", args: {} } },
            ],
          },
          { role: "model", parts: [{ text: " \n" }, { functionCall: { name: "third", args: {} }, thoughtSignature: "s3" }] },
        ],
      },
      "gemini-3.8-flash-low",
    );
    expect(body.request.contents).toEqual([
      {
        role: "model",
        parts: [
          { text: "ab", thought: true },
          { text: "xy", thoughtSignature: "text-sig" },
          { functionCall: { name: "first", args: {} }, thoughtSignature: "call-sig" },
          { functionCall: { name: "second", args: {} } },
        ],
      },
      // Whitespace-only text is omitted.
      { role: "model", parts: [{ functionCall: { name: "third", args: {} }, thoughtSignature: "s3" }] },
    ]);
  });

  test("converts @ai-sdk/google parametersJsonSchema declarations like OMP", () => {
    const args = baseArgs();
    args.tools = [
      {
        functionDeclarations: [
          {
            name: "read_file",
            description: "Read a file",
            // Actual @ai-sdk/google 3.x shape (OpenAPI-style schema).
            parametersJsonSchema: {
              type: "object",
              properties: {
                path: { type: "string", title: "Path", pattern: "^/", format: "uri", "x-mcp-header": "X-Trace" },
                limit: { type: "integer", minimum: 1, maximum: 100, exclusiveMaximum: 101 },
                tags: { type: "array", items: { type: "string", maxLength: 20 }, minItems: 1 },
                extra: true,
                depth: { type: "integer", enum: [1, 2] },
                enabled: { type: "boolean", enum: [true, false] },
              },
              required: ["path"],
              additionalProperties: false,
            },
          },
          // Legacy `parameters` declarations pass through untouched.
          { name: "legacy", description: "", parameters: { type: "object", properties: {} } },
        ],
      },
    ];
    const body = rewrite(args, "claude-opus-5-5-high");
    // Like the native client, all declarations share one Tool in their given order.
    expect(body.request.tools).toHaveLength(1);
    const [declaration, legacy] = body.request.tools[0].functionDeclarations;
    expect(declaration.parametersJsonSchema).toBeUndefined();
    // Native protojson shape: enum-name types, sorted property maps, and int64 bounds as strings.
    expect(declaration.parameters).toEqual({
      type: "OBJECT",
      properties: {
        depth: { type: "INTEGER", enum: ["1", "2"] },
        enabled: { type: "BOOLEAN", enum: ["true", "false"] },
        extra: {},
        limit: { type: "INTEGER", minimum: 1, maximum: 100 },
        path: { type: "STRING", format: "uri", pattern: "^/" },
        tags: { type: "ARRAY", items: { type: "STRING", maxLength: "20" }, minItems: "1" },
      },
      required: ["path"],
    });
    expect(Object.keys(declaration.parameters.properties)).toEqual(["depth", "enabled", "extra", "limit", "path", "tags"]);
    // Fields follow Schema proto declaration order.
    expect(Object.keys(declaration.parameters.properties.path)).toEqual(["type", "format", "pattern"]);
    expect(legacy).toEqual({ name: "legacy", description: "", parameters: { type: "OBJECT", properties: {} } });

    // XHigh models (no thinking-level enum name) get enum-number types.
    const xhigh = rewrite(args, "gemini-4-neon-xhigh").request.tools[0].functionDeclarations[0].parameters;
    expect(xhigh.type).toBe(6);
    expect(xhigh.properties.tags).toEqual({ type: 5, items: { type: 1, maxLength: "20" }, minItems: "1" });
  });

  test("repairs incompatible subschemas without erasing the tool parameters", () => {
    const args = baseArgs();
    args.tools = [{ functionDeclarations: [{ name: "read_file", parametersJsonSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "File to read" },
        limit: { allOf: [{ type: "integer" }, { type: "string" }] },
        entries: { type: "array", items: { type: "string", enum: ["a"], const: "b" } },
        options: { type: "object", properties: {
          malformed: "broken",
          union: { anyOf: [{ type: "string", enum: ["a"], title: "First" }, { type: "string", enum: ["b"] }] },
          disabled: false,
          valid: { type: "boolean" },
        }, required: ["valid"] },
      },
      required: ["path", "limit"],
    } }] }];
    const declaration = rewrite(args, "claude-opus-5-5-high").request.tools[0].functionDeclarations[0];
    expect(declaration.parameters).toEqual({
      type: "OBJECT",
      properties: {
        path: { type: "STRING", description: "File to read" },
        limit: {},
        entries: { type: "ARRAY", items: {} },
        options: { type: "OBJECT", properties: {
          malformed: {}, union: { type: "STRING", enum: ["a", "b"] }, disabled: {}, valid: { type: "BOOLEAN" },
        }, required: ["valid"] },
      },
      required: ["path", "limit"],
    });
  });

  test("preserves representable references, unions, and intersections on the CCA wire", () => {
    const args = baseArgs();
    args.tools = [{ functionDeclarations: [{ name: "configure", parametersJsonSchema: {
      type: "Object",
      $defs: { path: { type: "STRING", description: "File path", minLength: 1, maxLength: 100 } },
      properties: {
        path: { $ref: "#/$defs/path", minLength: 3, maxLength: 200 },
        count: { allOf: [{ type: "NUMBER", minimum: 0, maximum: 100 }, { type: "Integer", minimum: 2, maximum: 20 }] },
        name: { allOf: [{ type: "String", minLength: 1, maxLength: 20 }, { type: "string", minLength: 3, maxLength: 8 }] },
        choice: { description: "Mode", oneOf: [{ const: "a", title: "First" }, { const: "b", description: "Second" }] },
        numeric: { type: ["INTEGER", "number"], minimum: 0 },
        nil: { type: "NuLl", default: null },
        impossible: { allOf: [{ type: "number", minimum: 10 }, { type: "number", maximum: 3 }] },
      },
      required: ["path", "nil"],
    } }] }];
    expect(rewrite(args, "gemini-3.8-flash-low").request.tools[0].functionDeclarations[0].parameters).toEqual({
      type: "OBJECT",
      properties: {
        path: { type: "STRING", description: "File path", minLength: "3", maxLength: "100" },
        count: { type: "INTEGER", minimum: 2, maximum: 20 },
        name: { type: "STRING", minLength: "3", maxLength: "8" },
        choice: { type: "STRING", description: "Mode", enum: ["a", "b"] },
        numeric: { type: "NUMBER", minimum: 0 },
        nil: { type: "NULL", default: null },
        impossible: {},
      },
      required: ["path", "nil"],
    });
  });
});

// ---------------------------------------------------------------------------
// CCA tool schema normalization regressions (ported from OMP)
// ---------------------------------------------------------------------------

describe("CCA tool schema normalization", () => {
  test("widens nullable parameters without making required fields optional", () => {
    expect(normalizeSchemaForCCA({ type: "string", nullable: true })).toEqual({});
    expect(normalizeSchemaForCCA({ anyOf: [{ type: "string" }, { type: "null" }] })).toEqual({});
    expect(
      normalizeSchemaForCCA({
        type: "object",
        properties: { value: { anyOf: [{ enum: ["A", "B"] }, { type: "null" }] }, other: { type: "number" } },
        required: ["value", "other"],
      }),
    ).toEqual({
      type: "object",
      properties: { value: {}, other: { type: "number" } },
      required: ["value", "other"],
    });
  });

  test("mixed unions widen independently of branch order and retain parent constraints", () => {
    const branches = [{ type: "array", items: { type: "string" } }, { type: "string" }, { type: "null" }];
    for (const variants of [branches, branches.toReversed()]) {
      expect(normalizeSchemaForCCA({ description: "One or many", anyOf: variants })).toEqual({ description: "One or many" });
      expect(normalizeSchemaForCCA({ type: "string", pattern: "^x", oneOf: variants })).toEqual({ type: "string", pattern: "^x" });
    }
    expect(normalizeSchemaForCCA({ type: ["ARRAY", "String"], items: { type: "string" }, description: "One or many" }))
      .toEqual({ description: "One or many" });
    expect(normalizeSchemaForCCA({ description: "Parent", anyOf: [{ description: "First" }, { description: "Second" }] }))
      .toEqual({ description: "Parent" });
    // A malformed branch widens the union without erasing the parent.
    expect(normalizeSchemaForCCA({ description: "Parent", anyOf: [{ type: "string" }, 42] }))
      .toEqual({ description: "Parent" });
  });

  test("broadens a mixed enum/unconstrained same-type union without narrowing", () => {
    // The unconstrained string branch is broader than the enum branch; the
    // collapse must keep it and never narrow to the enum members.
    const normalized = normalizeSchemaForCCA({ anyOf: [{ enum: ["A"] }, { type: "string" }] }) as Record<
      string,
      unknown
    >;
    expect(normalized).toEqual({ type: "string" });
  });

  test("merges object unions with required intersection", () => {
    const normalized = normalizeSchemaForCCA({
      type: "object",
      properties: {
        profile: {
          anyOf: [
            { type: "object", properties: { id: { type: "string" }, name: { type: "string" } }, required: ["id", "name"] },
            { type: "object", properties: { id: { type: "string" }, age: { type: "number" } }, required: ["id", "age"] },
          ],
        },
      },
      required: ["profile"],
    }) as Record<string, any>;
    expect(normalized.properties.profile).toEqual({
      type: "object",
      properties: { id: { type: "string" }, name: { type: "string" }, age: { type: "number" } },
      required: ["id"],
    });
    // Shared properties union their schemas instead of widening to {}.
    expect(
      normalizeSchemaForCCA({
        anyOf: [
          { type: "object", properties: {
            n: { type: "integer" }, mode: { type: "string", title: "A", description: "Mode", enum: ["a"] }, note: { description: "Note" },
          } },
          { type: "object", properties: {
            n: { type: "number" }, mode: { type: "string", title: "B", description: "Mode", enum: ["b"] }, note: { description: "Note" },
          } },
        ],
      }),
    ).toEqual({
      type: "object",
      properties: { n: { type: "number" }, mode: { type: "string", description: "Mode", enum: ["a", "b"] }, note: { description: "Note" } },
    });
  });

  test("intersects object unions with parent properties and required keys", () => {
    expect(
      normalizeSchemaForCCA({
        required: ["a"],
        anyOf: [
          { type: "object", properties: { a: { type: "string" } }, required: ["a"] },
          { type: "object", properties: { b: { type: "number" } }, required: ["b"] },
        ],
      }),
    ).toEqual({ type: "object", properties: { a: { type: "string" }, b: { type: "number" } }, required: ["a"] });
    expect(
      normalizeSchemaForCCA({
        type: "object",
        properties: { mode: { type: "string", enum: ["a", "b", "c"] } },
        anyOf: [
          { type: "object", properties: { mode: { type: "string", enum: ["a"] } } },
          { type: "object", properties: { mode: { type: "string", enum: ["b"] } } },
        ],
      }),
    ).toEqual({ type: "object", properties: { mode: { type: "string", enum: ["a", "b"] } } });
  });

  test("merges object allOf by unioning required keys, never emitting a combiner", () => {
    const normalized = normalizeSchemaForCCA({
      allOf: [
        { type: "object", properties: { a: { type: "string" }, shared: { type: "string" } }, required: ["a"] },
        { type: "object", properties: { b: { type: "number" }, shared: { type: "string" } }, required: ["b"] },
      ],
    }) as Record<string, any>;
    expect(normalized.type).toBe("object");
    expect(Object.keys(normalized.properties).sort()).toEqual(["a", "b", "shared"]);
    expect(normalized.required).toEqual(["a", "b"]);

    expect(
      normalizeSchemaForCCA({
        allOf: [
          { required: ["a"] },
          { type: "object", properties: { a: { type: "string" } } },
        ],
      }),
    ).toEqual({ type: "object", properties: { a: { type: "string" } }, required: ["a"] });
  });

  test("widens conflicting allOf properties while retaining compatible intersections", () => {
    const fallback = { type: "object", properties: {} };
    expect(normalizeSchemaForCCA({ allOf: [{ type: "string" }, { type: "number" }] })).toEqual(fallback);
    expect(
      normalizeSchemaForCCA({
        allOf: [
          { type: "object", properties: { value: { type: "string" } } },
          { type: "object", properties: { value: { type: "number" } } },
        ],
      }),
    ).toEqual({ type: "object", properties: { value: {} } });
    expect(
      normalizeSchemaForCCA({
        allOf: [
          { type: "object", properties: { mode: { type: "string", enum: ["a", "b"] } } },
          { type: "object", properties: { mode: { type: "string", enum: ["b", "c"] } } },
        ],
      }),
    ).toEqual({ type: "object", properties: { mode: { type: "string", enum: ["b"] } } });
  });

  test("lets an unconstrained object branch absorb narrower object-union branches", () => {
    expect(
      normalizeSchemaForCCA({
        anyOf: [
          { type: "object", properties: {} },
          { type: "object", properties: { value: { type: "string" } }, required: ["value"] },
        ],
      }),
    ).toEqual({ type: "object", properties: {} });
  });

  test("inlines local $ref definitions including escaped pointer segments", () => {
    expect(
      normalizeSchemaForCCA({
        $ref: "#/$defs/Foo",
        $defs: { Foo: { type: "object", properties: { foo: { type: "string" } } } },
      }),
    ).toEqual({ type: "object", properties: { foo: { type: "string" } } });
    // RFC 6901 escapes: ~1 is "/", ~0 is "~".
    expect(
      normalizeSchemaForCCA({
        $ref: "#/$defs/a~1b",
        $defs: { "a/b": { type: "string", description: "slashed def" } },
      }),
    ).toEqual({ type: "string", description: "slashed def" });
  });

  test("breaks recursive $ref cycles by widening the recursion point", () => {
    expect(
      normalizeSchemaForCCA({
        type: "object",
        properties: { recursive: { $ref: "#/$defs/RecursiveObject" } },
        $defs: {
          RecursiveObject: {
            type: "object",
            properties: { self: { $ref: "#/$defs/RecursiveObject", description: "kept sibling" } },
          },
        },
      }),
    ).toEqual({
      type: "object",
      properties: { recursive: { type: "object", properties: { self: { description: "kept sibling" } } } },
    });
  });

  test("widens external and unresolvable refs instead of failing", () => {
    expect(normalizeSchemaForCCA({ $ref: "https://example.com/schema.json" })).toEqual({});
    expect(
      normalizeSchemaForCCA({
        $ref: "#/$defs/Missing",
        description: "kept sibling",
        properties: { nested: { $ref: "#/$defs/Leaf" } },
        $defs: { Leaf: { type: "string" } },
      }),
    ).toEqual({ type: "object", description: "kept sibling", properties: { nested: { type: "string" } } });
  });

  test("inlines a repeated $ref at every occurrence", () => {
    expect(
      normalizeSchemaForCCA({
        type: "object",
        properties: { a: { $ref: "#/$defs/Leaf" }, b: { $ref: "#/$defs/Leaf" } },
        $defs: { Leaf: { type: "string", description: "shared leaf" } },
      }),
    ).toEqual({
      type: "object",
      properties: {
        a: { type: "string", description: "shared leaf" },
        b: { type: "string", description: "shared leaf" },
      },
    });
  });

  test("renames snake_case any_of and lets snake win collisions", () => {
    const normalized = normalizeSchemaForCCA({
      properties: { mode: { any_of: [{ type: "integer" }, { type: "number" }] } },
    }) as Record<string, any>;
    expect(normalized.properties.mode).toEqual({ type: "number" });

    // python-genai collision rule: snake_case overwrites an existing camelCase key.
    expect(normalizeSchemaForCCA({ anyOf: [{ type: "string" }], any_of: [{ type: "integer" }] })).toEqual({
      type: "integer",
    });
  });

  test("preserves default and enum entries as literal payloads, not schemas", () => {
    const literalDefault = { enum: ["not-a-schema"], properties: { type: "string" }, anyOf: [{ type: "null" }] };
    const normalized = normalizeSchemaForCCA({
      type: "object",
      properties: { config: { type: "object", properties: {}, default: literalDefault } },
    }) as Record<string, any>;
    expect(normalized.properties.config.default).toEqual(literalDefault);

    const withDefinitions = normalizeSchemaForCCA({
      type: "object",
      properties: {
        config: {
          type: "object",
          properties: {},
          default: { $defs: { literal: true }, nested: { $ref: "literal" } },
        },
      },
      $defs: { Unused: { type: "string" } },
    }) as Record<string, any>;
    expect(withDefinitions.properties.config.default).toEqual({
      $defs: { literal: true },
      nested: { $ref: "literal" },
    });
  });

  test("falls back to an empty object schema for malformed or unrepresentable tools", () => {
    const fallback = { type: "object", properties: {} };
    // Non-object roots.
    expect(normalizeSchemaForCCA("nope")).toEqual(fallback);
    expect(normalizeSchemaForCCA(42)).toEqual(fallback);
    expect(normalizeSchemaForCCA(null)).toEqual(fallback);
    expect(normalizeSchemaForCCA(false)).toEqual(fallback);
  });

  test("deduplicates required arrays and enum values, dropping stale names", () => {
    expect(
      normalizeSchemaForCCA({
        type: "object",
        properties: { mode: { type: "string", enum: ["read", "read", "write"] }, size: { type: "integer" } },
        required: ["mode", "mode", "size", "size", "ghost"],
      }),
    ).toEqual({
      type: "object",
      properties: { mode: { type: "string", enum: ["read", "write"] }, size: { type: "integer" } },
      required: ["mode", "size"],
    });
  });

  test("drops enums containing null or non-scalar values instead of narrowing them", () => {
    expect(normalizeSchemaForCCA({ enum: ["a", null] })).toEqual({});
    expect(normalizeSchemaForCCA({ enum: [{ nested: true }] })).toEqual({});
    // Mixed scalar kinds cannot pick one type: the enum is dropped entirely.
    expect(normalizeSchemaForCCA({ enum: [1, "a"] })).toEqual({});
    expect(normalizeSchemaForCCA({ type: "integer", enum: [1, Number.NaN] })).toEqual({ type: "integer" });
  });

  test("infers types for bare scalar enums and consts", () => {
    expect(normalizeSchemaForCCA({ enum: ["definition", "references"] })).toEqual({
      type: "string",
      enum: ["definition", "references"],
    });
    expect(normalizeSchemaForCCA({ const: "FOO" })).toEqual({ type: "string", enum: ["FOO"] });
    expect(normalizeSchemaForCCA({ const: null })).toEqual({ type: "null" });
    expect(normalizeSchemaForCCA({ type: "string", const: "FOO" })).toEqual({ type: "string", enum: ["FOO"] });
    expect(normalizeSchemaForCCA({ type: "string", enum: ["A"], const: "B" })).toEqual({
      type: "object",
      properties: {},
    });
    expect(normalizeSchemaForCCA({ type: "integer", enum: [1, "1", 2] })).toEqual({
      type: "integer",
      enum: ["1", "2"],
    });
  });

  test("omits tuple-form items safely and keeps valid single item schemas", () => {
    expect(normalizeSchemaForCCA({ type: "array", items: [{ type: "string" }, { type: "number" }] })).toEqual({
      type: "array",
    });
    expect(normalizeSchemaForCCA({ type: "array", items: { type: "string", pattern: "^x" } })).toEqual({
      type: "array",
      items: { type: "string", pattern: "^x" },
    });
    // Objects always carry properties on the wire.
    expect(normalizeSchemaForCCA({ type: "object" })).toEqual({ type: "object", properties: {} });
  });

  test("preserves property names that overlap object prototype keys", () => {
    const schema = JSON.parse(
      '{"type":"object","properties":{"__proto__":{"type":"string"},"constructor":{"type":"integer"}},"required":["__proto__","constructor"]}',
    );
    const normalized = normalizeSchemaForCCA(schema) as Record<string, any>;
    expect(Object.hasOwn(normalized.properties, "__proto__")).toBe(true);
    expect(normalized.properties.__proto__).toEqual({ type: "string" });
    expect(normalized.properties.constructor).toEqual({ type: "integer" });
    expect(normalized.required).toEqual(["__proto__", "constructor"]);
  });
});


// ---------------------------------------------------------------------------
// Provider model registration
// ---------------------------------------------------------------------------

describe("provider model registration", () => {
  test("groups the agent catalog into tier families defaulting to the highest tier", () => {
    const models = Object.fromEntries(providerModels().map((model) => [model.id, model]));
    const opus = models["claude-opus-5-5"]!;
    expect(opus).toMatchObject({
      providerID: "google-antigravity",
      name: "Claude Opus 5.5",
      headers: { [WIRE_MODEL_HEADER]: "claude-opus-5-5-high" },
      cost: [],
      limit: { context: 1_000_000, output: 128_000 },
    });
    expect(opus.variants).toEqual([
      { id: "low", headers: { [WIRE_MODEL_HEADER]: "claude-opus-5-5-low" } },
      { id: "medium", headers: { [WIRE_MODEL_HEADER]: "claude-opus-5-5-medium" } },
      { id: "high", headers: { [WIRE_MODEL_HEADER]: "claude-opus-5-5-high" } },
    ] as any);
    const hydrogen = models["gemini-4-hydrogen"]!;
    expect(hydrogen.headers).toEqual({ [WIRE_MODEL_HEADER]: "gemini-4-hydrogen-xhigh" });
    expect(hydrogen.variants.map((variant) => String(variant.id))).toEqual(["low", "medium", "high", "xhigh"]);
    expect(hydrogen.limit.output).toBe(262144);
    const disabled = providerModels({ carbon: { ...SNAPSHOT_CATALOG["gemini-4-carbon-high"]!, displayName: "Gemini 4 Carbon", disabled: true } });
    expect(disabled[0]!.enabled).toBe(false);
    // A single tier needs no variants.
    expect(models["gpt-oss-120b"]!.variants).toEqual([]);
    expect(models["gpt-oss-120b"]!.capabilities.input).toEqual(["text"]);
  });
});

// ---------------------------------------------------------------------------
// Response unwrapping
// ---------------------------------------------------------------------------

describe("response unwrapping", () => {
  async function collect(transformer: TransformStream<Uint8Array, Uint8Array>, chunks: string[]): Promise<string> {
    const writer = transformer.writable.getWriter();
    const read = (async () => {
      let out = "";
      const reader = transformer.readable.getReader();
      const decoder = new TextDecoder();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        out += decoder.decode(value);
      }
      return out;
    })();
    for (const chunk of chunks) await writer.write(new TextEncoder().encode(chunk));
    await writer.close();
    return read;
  }

  test("unwraps response-wrapped SSE chunks incrementally, preserving framing", async () => {
    const chunkA = JSON.stringify({ response: { candidates: [], usageMetadata: {}, responseId: "r-1" }, traceId: "t-1" });
    const chunkB = JSON.stringify({ response: { candidates: [{ finishReason: "STOP" }], responseId: "r-1" } });
    // Split mid-line across writes to prove incremental processing.
    const output = await collect(createCcaSseUnwrap(), [
      `data: ${chunkA.slice(0, 20)}`,
      chunkA.slice(20),
      "\n\n",
      `data: ${chunkB}\n\n`,
    ]);
    const dataLines = output.split("\n").filter((line) => line.startsWith("data:"));
    expect(dataLines).toHaveLength(2);
    expect(JSON.parse(dataLines[0]!.slice(6))).toEqual(JSON.parse(chunkA).response);
    expect(JSON.parse(dataLines[1]!.slice(6))).toEqual(JSON.parse(chunkB).response);
  });

  test("[DONE] and non-data lines pass through", async () => {
    const output = await collect(createCcaSseUnwrap(), ["event: x\ndata: [DONE]\n\n"]);
    expect(output).toContain("event: x\n");
    expect(output).toContain("data: [DONE]\n\n");
  });
});
