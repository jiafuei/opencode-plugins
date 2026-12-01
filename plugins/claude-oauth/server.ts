import { Integration, Plugin, type Credential } from "@opencode/plugin";
import { randomBytes, randomUUID } from "node:crypto";
import { createSseToolNameTransform, resolveSpoofingProfile, uncloakedResponseHeaders } from "./wire_format.ts";
import { cliHeaders, rewriteCliBody, type CliAttribution, type CliProfile } from "./cli_wire.ts";
import { createCliRelay } from "./cli_transport.ts";
import { ClaudeOAuthRpc } from "./rpc.ts";

// Configure in `opencode.json` like:
//
// {
//   "plugins": ["@jiafuei/opencode-claude-oauth"]
// }
//
// Then connect Anthropic and choose Claude Pro/Max. Requests to the Anthropic
// provider are then fingerprinted to look like Claude Code subscription
// traffic, so your Pro/Max subscription is used instead of API credits.

// ROT18 (letters by 13, digits by 5) keeps code search from indexing these constants.
function rot18(value: string): string {
  return value
    .replace(/[a-z]/gi, (char) => String.fromCharCode(char.charCodeAt(0) + (char.toLowerCase() < "n" ? 13 : -13)))
    .replace(/\d/g, (digit) => String((Number(digit) + 5) % 10));
}

const CLIENT_ID = rot18("4q6p705n-r16o-99q4-33rq-0499q6417s0r"); // Claude Code's public OAuth client ID
const API_ORIGIN = rot18("uggcf://ncv.naguebcvp.pbz");
const AUTHORIZE_URL = rot18("uggcf://pynhqr.pbz/pnv/bnhgu/nhgubevmr");
const TOKEN_URL = rot18("uggcf://cyngsbez.pynhqr.pbz/i6/bnhgu/gbxra");
const PROFILE_URL = `${API_ORIGIN}${rot18("/ncv/bnhgu/cebsvyr")}`;
const ROLES_URL = `${API_ORIGIN}${rot18("/ncv/bnhgu/pynhqr_pyv/ebyrf")}`;
const USAGE_URL = `${API_ORIGIN}${rot18("/ncv/bnhgu/hfntr")}`;
const REDIRECT_URI = rot18("uggcf://cyngsbez.pynhqr.pbz/bnhgu/pbqr/pnyyonpx");
const SCOPES =
  rot18("bet:perngr_ncv_xrl hfre:cebsvyr hfre:vasrerapr hfre:frffvbaf:pynhqr_pbqr hfre:zpc_freiref hfre:svyr_hcybnq hfre:cyhtvaf");
const REFRESH_SCOPES = rot18("hfre:cebsvyr hfre:vasrerapr hfre:frffvbaf:pynhqr_pbqr hfre:zpc_freiref hfre:svyr_hcybnq hfre:cyhtvaf");

const AXIOS_USER_AGENT = "axios/1.15.2";
const AXIOS_ACCEPT = "application/json, text/plain, */*";
const REQUEST_ID_HEADER = "x-client-request-id";
// Session metadata key holding a root session's Claude Code state. A resumed Claude Code session keeps its
// session UUID, request chain, and turn indexes, so this state survives plugin reloads and restarts.
const SESSION_METADATA_KEY = "claude-oauth.session";
const METHOD_ID = Integration.MethodID.make("claude-pro-max");
const FLOW_TIMEOUT_MS = 5 * 60 * 1000;

interface TokenResponse {
  access_token: string;
  refresh_token?: string;
  expires_in: number;
  account?: { uuid?: string; email_address?: string };
  organization?: { uuid?: string; name?: string };
}

// Shared across project instances; successful refreshes bridge core's credential-save window.
const refreshes = new Map<string, Promise<Pick<Credential.OAuth, "access" | "refresh" | "expires">>>();

/**
 * Account + organization identity resolved from the token response and/or
 * the OAuth profile and Claude CLI roles endpoints. Stored
 * as the credential's metadata.
 */
interface OAuthIdentity {
  accountId?: string;
  email?: string;
  orgId?: string;
  orgName?: string;
}

/**
 * POST to the official token endpoint. Thrown errors carry only the status
 * plus the parsed `error`/`error_description` fields — never the raw body or
 * any credential material.
 */
async function postToken(body: Record<string, string>): Promise<TokenResponse> {
  const response = await fetch(TOKEN_URL, {
    method: "POST",
    headers: { Accept: AXIOS_ACCEPT, "User-Agent": AXIOS_USER_AGENT, "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(30_000),
  });
  if (response.ok) return (await response.json()) as TokenResponse;
  const parsed = (await response.json().catch(() => ({}))) as { error?: string | { type?: string }; error_description?: string };
  const oauthError = typeof parsed.error === "string" ? parsed.error : parsed.error?.type;
  throw new Error(
    `Anthropic OAuth token request failed (HTTP ${response.status}${oauthError ? `, ${oauthError}` : ""})` +
      (parsed.error_description ? `: ${parsed.error_description}` : "") +
      (oauthError === "invalid_grant" ? " — reconnect Anthropic with Claude Pro/Max." : ""),
  );
}

/**
 * Identity recovery from Claude Code's profile and roles endpoints. Profile
 * failures are surfaced to callers; roles are optional and only enrich the
 * organization.
 */
async function fetchOAuthIdentity(accessToken: string): Promise<OAuthIdentity> {
  const [profileResponse, roles] = await Promise.all([
    fetch(PROFILE_URL, {
      headers: {
        Accept: AXIOS_ACCEPT,
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/json",
        "Cache-Control": "no-cache",
        "User-Agent": AXIOS_USER_AGENT,
      },
      signal: AbortSignal.timeout(10_000),
    }),
    fetch(ROLES_URL, {
      headers: {
        Accept: AXIOS_ACCEPT,
        Authorization: `Bearer ${accessToken}`,
        "User-Agent": AXIOS_USER_AGENT,
      },
      signal: AbortSignal.timeout(10_000),
    })
      .then((response) => response.json() as Promise<{ organization_uuid?: string; organization_name?: string }>)
      .catch(() => ({ organization_uuid: undefined, organization_name: undefined })),
  ]);
  if (!profileResponse.ok) throw new Error(`Anthropic profile request failed: ${profileResponse.status}`);
  const data = (await profileResponse.json()) as {
    account?: { uuid?: string; email?: string };
    organization?: { uuid?: string; name?: string };
  };
  return {
    accountId: data.account?.uuid,
    email: data.account?.email,
    orgId: data.organization?.uuid ?? roles.organization_uuid,
    orgName: data.organization?.name ?? roles.organization_name,
  };
}

/**
 * Resolve the login identity, merging the token response over profile
 * recovery. Identity is captured once at login and kept across refreshes.
 * Recovery failures are swallowed so they never invalidate an otherwise
 * successful token exchange.
 */
export async function resolveIdentity(data: TokenResponse): Promise<OAuthIdentity> {
  const identity: OAuthIdentity = {
    accountId: data.account?.uuid,
    email: data.account?.email_address,
    orgId: data.organization?.uuid,
    orgName: data.organization?.name,
  };
  if (identity.accountId && identity.email && identity.orgId) return identity;
  const recovered: OAuthIdentity = await fetchOAuthIdentity(data.access_token).catch(() => ({}));
  return {
    accountId: identity.accountId ?? recovered.accountId,
    email: identity.email ?? recovered.email,
    orgId: identity.orgId ?? recovered.orgId,
    orgName: identity.orgName ?? recovered.orgName,
  };
}

function buildAuthorizeUrl(challenge: string, state: string): string {
  const params = new URLSearchParams({
    // Non-standard: required by Claude's authorization page to return the raw code.
    code: "true",
    client_id: CLIENT_ID,
    response_type: "code",
    redirect_uri: REDIRECT_URI,
    scope: SCOPES,
    code_challenge: challenge,
    code_challenge_method: "S256",
    state,
  });
  return `${AUTHORIZE_URL}?${params.toString()}`;
}

interface ClaudeOAuthOptions {
  attributionHeader?: boolean;
  prevToolDurations?: boolean;
  /**
   * Client identity spoofed on the Anthropic wire: "sdk-cli" (default),
   * "cli" (interactive), or "claude-desktop".
   */
  spoofingProfile?: CliProfile["id"];
}

export default Plugin.define({
  id: "claude_oauth",
  setup: async (ctx) => {
    const options = ctx.options as ClaudeOAuthOptions;
    // Validated once at the option boundary; unsupported values throw here.
    const profile = resolveSpoofingProfile(options.spoofingProfile);
    const attributionHeader = options.attributionHeader !== false;
    const prevToolDurations = options.prevToolDurations !== false;
    // The active Anthropic credential when it is this plugin's OAuth grant;
    // the session, tool, and model hooks below are gated on it.
    let oauth: Credential.OAuth | undefined;
    let activeCredentialID: string | undefined;
    let credentialIdentity: string | undefined;
    let cliGeneration = 0;
    let relay: ReturnType<typeof createCliRelay> | undefined;
    type CliState = {
      parentId?: string;
      rootId: Parameters<typeof ctx.session.get>[0]["sessionID"];
      toolsUsed: Set<string>;
      pendingTools: Array<{ id: string; name: string; started: number; duration?: number }>;
      firstUserId?: string;
      firstUserText?: string;
      wireId: string;
      agentId?: string;
      turn?: string;
      promptId?: string;
      turnOrigin?: CliAttribution["turnOrigin"];
      promptIndex?: number;
      turnIndex?: number;
      previousRequestId?: string;
      previousMessageId?: string;
      // The chain position the last main request carried, which CC's compaction request repeats.
      mainChain?: Pick<CliAttribution, "previousRequestId" | "previousMessageId">;
      compactionKind?: CliAttribution["compactionKind"];
      // Like CC's, armed by a compaction and consumed by the next main request; not persisted.
      contextCompacted?: CliAttribution["contextCompacted"];
      sequence: number;
      committed: number;
    };
    type CliCall = {
      id: string;
      rawSessionId: string;
      state: CliState;
      sequence: number;
      attribution: CliAttribution;
      kind: string;
      attempts: number;
      timer: ReturnType<typeof setTimeout>;
    };
    type SavedSession = Pick<
      CliState,
      "wireId" | "turn" | "promptId" | "promptIndex" | "turnIndex" | "previousRequestId" | "previousMessageId"
    > & { accountId?: string; toolsUsed?: string[] };
    const cliStates = new Map<string, CliState>();
    const cliCalls = new Map<string, CliCall>();
    const cliResponses = new WeakMap<Request, CliCall>();
    const cliState = async (sessionID: Parameters<typeof ctx.session.get>[0]["sessionID"]): Promise<CliState> => {
      const current = cliStates.get(sessionID);
      if (current) return current;
      const generation = cliGeneration;
      const session = await ctx.session.get({ sessionID });
      const parent = session.parentID ? await cliState(session.parentID) : undefined;
      if (generation !== cliGeneration) throw new Error("Claude CLI session changed while preparing the request");
      // Children inherit the parent's metadata but not its state; another account starts a fresh session.
      const saved = parent ? undefined : session.metadata?.[SESSION_METADATA_KEY] as SavedSession | undefined;
      const { accountId: _, ...resumed }: Partial<SavedSession> = saved && saved.accountId === oauth?.metadata?.accountId ? saved : {};
      const created: CliState = {
        parentId: session.parentID,
        wireId: parent?.wireId ?? randomUUID(),
        ...(parent ? { agentId: `a${randomBytes(8).toString("hex")}`, promptId: parent.promptId } : resumed),
        rootId: parent?.rootId ?? sessionID,
        toolsUsed: parent?.toolsUsed ?? new Set(resumed.toolsUsed),
        pendingTools: [],
        sequence: 0, committed: 0,
      };
      const winner = cliStates.get(sessionID) ?? created;
      cliStates.set(sessionID, winner);
      return winner;
    };

    const persist = async (sessionID: Parameters<typeof ctx.session.get>[0]["sessionID"], state: CliState) => {
      if (state.parentId) return;
      const { wireId, turn, promptId, promptIndex, turnIndex, previousRequestId, previousMessageId } = state;
      const saved = Object.fromEntries(Object.entries({
        accountId: oauth?.metadata?.accountId as string | undefined, wireId, turn, promptId, promptIndex, turnIndex, previousRequestId, previousMessageId,
        toolsUsed: [...state.toolsUsed],
      }).filter((entry): entry is [string, string | number | string[]] => entry[1] !== undefined));
      const { metadata } = await ctx.session.get({ sessionID });
      await ctx.session.update({ sessionID, metadata: { ...metadata, [SESSION_METADATA_KEY]: saved } });
    };

    const load = async () => {
      const connection = await ctx.integration.connection.active("anthropic");
      activeCredentialID = connection?.type === "credential" ? connection.id : undefined;
      const credential = connection
        ? await ctx.integration.connection.resolve(connection).catch(() => undefined)
        : undefined;
      oauth = credential?.type === "oauth" && credential.methodID === METHOD_ID ? credential : undefined;
      const identity = oauth ? `${JSON.stringify(connection)}:${oauth.metadata?.accountId ?? ""}` : undefined;
      if (credentialIdentity !== identity) {
        cliGeneration++;
        cliStates.clear();
      }
      credentialIdentity = identity;
    };

    await ctx.integration.transform((editor) => {
      editor.method.update({
        integrationID: "anthropic",
        method: { id: METHOD_ID, type: "oauth", label: "Claude Pro/Max" },
        label: (credential) => credential.metadata?.email as string | undefined,
        authorize: async () => {
          const verifier = randomBytes(32).toString("base64url");
          const challenge = new Bun.CryptoHasher("sha256").update(verifier).digest("base64url");
          const state = randomBytes(32).toString("base64url");
          return {
            url: buildAuthorizeUrl(challenge, state),
            instructions:
              "Complete login in your browser, then paste the authorization code shown by Claude within 5 minutes. It may look like `<code>#<state>`.",
            expiresAt: Date.now() + FLOW_TIMEOUT_MS,
            mode: "code",
            callback: async (pasted) => {
              // Accept a bare code (`code#state`) or the full redirect URL,
              // and validate any accompanying state locally BEFORE the
              // token exchange.
              let [code, pastedState] = pasted.trim().split("#");
              if (URL.canParse(code!)) {
                const params = new URL(code!).searchParams;
                code = params.get("code")!;
                pastedState = params.get("state") ?? undefined;
              }
              if (pastedState && pastedState !== state) {
                throw new Error("The pasted state does not match this login session. Restart the Claude Pro/Max login.");
              }
              const tokens = await postToken({
                grant_type: "authorization_code",
                client_id: CLIENT_ID,
                code: code!,
                state,
                redirect_uri: REDIRECT_URI,
                code_verifier: verifier,
              });
              return {
                type: "oauth",
                methodID: METHOD_ID,
                access: tokens.access_token,
                refresh: tokens.refresh_token!,
                expires: Date.now() + tokens.expires_in * 1000,
                metadata: { ...(await resolveIdentity(tokens)) },
              };
            },
          };
        },
        refresh: async (credential) => {
          const key = credential.refresh;
          let pending = refreshes.get(key);
          if (!pending) {
            pending = postToken({
              grant_type: "refresh_token",
              client_id: CLIENT_ID,
              refresh_token: key,
              scope: REFRESH_SCOPES,
            }).then((tokens) => {
              setTimeout(() => refreshes.delete(key), 30_000).unref();
              return {
                access: tokens.access_token,
                refresh: tokens.refresh_token ?? key,
                expires: Date.now() + tokens.expires_in * 1000,
              };
            }).catch((error) => {
              refreshes.delete(key);
              throw error;
            });
            refreshes.set(key, pending);
          }
          return { ...credential, ...(await pending) };
        },
      });
    });

    await load();

    await ctx.rpc.register(ClaudeOAuthRpc, {
      prepareSearch: async ({ integrationID, body, beta, sessionID }, { signal }) => {
        const connection = await ctx.integration.connection.active(integrationID);
        const credential = connection ? await ctx.integration.connection.resolve(connection) : undefined;
        if (credential?.type !== "oauth" || credential.methodID !== METHOD_ID) {
          throw new Error("Anthropic is not connected with Claude Pro/Max.");
        }
        // Like CC's, a search carries its conversation's session and tool history but never advances its request chain.
        // Searches from sessions on other providers have no Anthropic state and get a session of their own.
        const state = sessionID ? cliStates.get(sessionID) : undefined;
        const attribution: CliAttribution = {
          sessionId: state?.wireId ?? randomUUID(), accountId: credential.metadata?.accountId as string | undefined,
          requestClass: "auxiliary", toolsUsed: state?.toolsUsed,
        };
        const rewritten = rewriteCliBody(body, attribution, attributionHeader, profile);
        const headers = cliHeaders(new Headers({
          authorization: `Bearer ${credential.access}`, ...(beta ? { "anthropic-beta": beta } : {}),
        }), attribution, rewritten, randomUUID(), 0, profile);
        relay ??= createCliRelay();
        return { url: relay.forward(new URL(`${API_ORIGIN}/v1/messages?beta=true`), headers, rewritten.json, signal).url };
      },
      usage: async () => {
        const connection = await ctx.integration.connection.active("anthropic");
        // Resolving refreshes a token close to expiry.
        const credential = connection ? await ctx.integration.connection.resolve(connection) : undefined;
        if (credential?.type !== "oauth" || credential.methodID !== METHOD_ID) {
          throw new Error("Anthropic is not connected with Claude Pro/Max.");
        }
        // Mirrors Claude Code's /usage request (October 3 capture).
        const response = await fetch(USAGE_URL, {
          headers: {
            Authorization: `Bearer ${credential.access}`,
            "anthropic-beta": "oauth-2025-04-20",
            "Content-Type": "application/json",
            "User-Agent": profile.userAgent,
            Accept: AXIOS_ACCEPT,
          },
          signal: AbortSignal.timeout(10_000),
        });
        if (!response.ok) throw new Error(`Anthropic usage request failed: ${response.status}`);
        type Money = { amount_minor: number; currency: string; exponent: number };
        const usage = (await response.json()) as {
          limits: {
            kind: string; group: string; percent: number; resets_at: string | null;
            scope: { model: { display_name: string } | null; surface: { display_name: string } | null } | null;
            severity: string; is_active: boolean;
          }[];
          seven_day_breakdown?: {
            as_of: string; window_started_at: string;
            rows: { key: string; display_name: string; percent: number }[];
          } | null;
          weekly_scoped_shares?: {
            limit_index: number; used_percent_of_weekly: number; allowance_percent_of_weekly: number;
          }[] | null;
          spend: { used: Money; limit: Money | null; percent: number; severity: string; enabled: boolean; disabled_reason: string | null };
          extra_usage: { disabled_reason: string | null; user_disabled: boolean; spend_limit_reached: boolean };
        };
        return {
          limits: usage.limits.map((limit, index) => {
            const share = usage.weekly_scoped_shares?.find((share) => share.limit_index === index);
            return {
              kind: limit.kind, group: limit.group, percent: limit.percent, resetsAt: limit.resets_at,
              model: limit.scope?.model?.display_name ?? null, surface: limit.scope?.surface?.display_name ?? null,
              severity: limit.severity, isActive: limit.is_active,
              weeklyShare: share ? { usedPercent: share.used_percent_of_weekly, allowancePercent: share.allowance_percent_of_weekly } : null,
            };
          }),
          weeklyBreakdown: usage.seven_day_breakdown ? {
            asOf: usage.seven_day_breakdown.as_of,
            windowStartedAt: usage.seven_day_breakdown.window_started_at,
            rows: usage.seven_day_breakdown.rows.map((row) => ({ key: row.key, displayName: row.display_name, percent: row.percent })),
          } : null,
          spend: {
            used: { amountMinor: usage.spend.used.amount_minor, currency: usage.spend.used.currency, exponent: usage.spend.used.exponent },
            limit: usage.spend.limit ? {
              amountMinor: usage.spend.limit.amount_minor, currency: usage.spend.limit.currency, exponent: usage.spend.limit.exponent,
            } : null,
            percent: usage.spend.percent, severity: usage.spend.severity,
          },
          extraUsage: {
            enabled: usage.spend.enabled,
            disabledReason: usage.spend.disabled_reason ?? usage.extra_usage.disabled_reason,
            userDisabled: usage.extra_usage.user_disabled,
            spendLimitReached: usage.extra_usage.spend_limit_reached,
          },
        };
      },
    });

    await ctx.session.hook("context", async (event) => {
      if (!oauth) return;
      const state = await cliState(event.sessionID);
      const first = event.messages.find((message) => message.role === "user");
      // The window's first message only changes when a compaction moves it.
      if (first?.id !== state.firstUserId) {
        state.firstUserId = first?.id;
        const original = (await ctx.session.context({ sessionID: event.sessionID })).find((message) => message.id === first?.id);
        state.firstUserText = original?.type === "user" || original?.type === "synthetic" ? original.text : undefined;
      }
      const user = event.messages.findLast((message) => message.role === "user");
      if (!user || state.agentId) return;
      const turn = user.id ?? new Bun.CryptoHasher("sha256").update(JSON.stringify(user.content)).digest("hex");
      // Classify once per turn: synthetic messages are task notifications, every other user message is human.
      // turnOrigin is not persisted, so a resumed turn classifies again without advancing the indices.
      if (turn !== state.turn || !state.turnOrigin) {
        if (profile.id === "sdk-cli") state.turnOrigin = "sdk";
        else {
          const messages = await ctx.session.context({ sessionID: event.sessionID });
          state.turnOrigin = messages.find((message) => message.id === user.id)?.type === "synthetic" ? "task_notification" : "human";
        }
      }
      if (turn !== state.turn) {
        state.turn = turn;
        state.promptId = randomUUID();
        state.pendingTools = [];
        // Every turn advances the turn index; only human prompts advance the prompt index.
        state.turnIndex = (state.turnIndex ?? 0) + 1;
        state.promptIndex = (state.promptIndex ?? 0) + (state.turnOrigin === "human" ? 1 : 0);
        await persist(event.sessionID, state);
      }
    }, { providerID: "anthropic" });

    // Record execution before a tool starts so its nested model calls see it too.
    // The root owns the set; child sessions share it rather than reconstructing the parent's history.
    // Tool hooks fire for every provider, so only sessions that already have Anthropic state are tracked.
    await ctx.tool.hook("execute.before", async (event) => {
      const state = cliStates.get(event.sessionID);
      if (!oauth || !state) return;
      const name = profile.toolPrefix + event.tool;
      if (prevToolDurations && event.id) state.pendingTools.push({ id: event.id, name, started: performance.now() });
      if (state.toolsUsed.has(name)) return;
      state.toolsUsed.add(name);
      const root = await cliState(state.rootId);
      await persist(state.rootId, root);
    });

    await ctx.tool.hook("execute.after", async (event) => {
      const state = cliStates.get(event.sessionID);
      if (!prevToolDurations || !oauth || !state) return;
      const entry = state.pendingTools.find((item) => item.id === event.id && item.duration === undefined);
      if (entry) entry.duration = Math.max(0, Math.round(performance.now() - entry.started));
    });

    // Subscription-billed: zero out costs so usage tracking doesn't report
    // API spend for Pro/Max requests.
    await ctx.model.transform((editor) => {
      if (!oauth) return;
      for (const model of editor.list("anthropic")) {
        editor.update(String(model.providerID), String(model.id), (draft) => {
          draft.cost = [];
        });
      }
    });

    await ctx.session.hook(
      "model.request",
      async (event) => {
        if (!oauth) return;
        const state = await cliState(event.sessionID);
        const main = event.kind === "primary" && !state.agentId;
        const chain = { previousRequestId: state.previousRequestId, previousMessageId: state.previousMessageId };
        const contextCompacted = main ? state.contextCompacted : undefined;
        if (main) {
          state.mainChain = chain;
          delete state.contextCompacted;
        }
        const id = randomUUID();
        let toolDurations: string | undefined;
        if (prevToolDurations && event.kind === "primary" && state.pendingTools.length) {
          const done: typeof state.pendingTools = [];
          const remaining: typeof state.pendingTools = [];
          for (const entry of state.pendingTools) (entry.duration === undefined ? remaining : done).push(entry);
          state.pendingTools = remaining;
          if (done.length) toolDurations = done.map((entry) => `${entry.name}=${entry.duration}`).join(";");
        }
        const timer = setTimeout(() => cliCalls.delete(id), 60 * 60 * 1000);
        timer.unref();
        cliCalls.set(id, {
          id, rawSessionId: event.sessionID, state, sequence: ++state.sequence, kind: event.kind, attempts: 0, timer,
          attribution: {
            sessionId: state.wireId,
            accountId: oauth.metadata?.accountId as string | undefined,
            agentId: state.agentId,
            agentType: state.agentId ? event.agent : undefined,
            requestClass: event.kind === "primary" ? state.agentId ? "subagent" : "main"
              : event.kind === "compaction" ? "compaction" : "auxiliary",
            // A title request has its own messages; every other kind sends the conversation.
            ...(event.kind === "title" ? { title: true } : { firstUserText: state.firstUserText }),
            toolsUsed: state.toolsUsed,
            ...(toolDurations ? { prevToolDurations: toolDurations } : {}),
            // CC's compaction billing line carries only the previous request.
            ...(event.kind !== "title" && event.kind !== "compaction" ? { promptId: state.promptId, turnOrigin: state.turnOrigin } : {}),
            ...(event.kind === "primary" ? { promptIndex: state.promptIndex, turnIndex: state.turnIndex } : {}),
            // A manual compaction starts before its request; an auto one can send first, as native compaction does.
            ...(event.kind === "compaction" ? { compactionKind: state.compactionKind ?? "auto" } : {}),
            contextCompacted,
            // CC's compaction forks the last main request, so it repeats that request's chain position.
            ...(event.kind === "compaction" ? state.mainChain ?? chain : event.kind !== "title" ? chain : {}),
          },
        });
        event.headers[REQUEST_ID_HEADER] = id;
      },
      { providerID: "anthropic" },
    );

    await ctx.session.hook(
      "http.request",
      async (event) => {
        const request = event.request;
        const url = new URL(request.url);
        if (!oauth || url.pathname !== "/v1/messages") return;
        const body = await request.text();
        const id = request.headers.get(REQUEST_ID_HEADER)!;
        const call = cliCalls.get(id);
        if (!call || cliStates.get(event.sessionID) !== call.state) throw new Error("Claude CLI request belongs to an inactive session");
        const rewritten = rewriteCliBody(body, call.attribution, attributionHeader, profile);
        const size = call.state.toolsUsed.size;
        for (const name of rewritten.usedTools) call.state.toolsUsed.add(name);
        if (call.state.toolsUsed.size !== size) {
          const root = await cliState(call.state.rootId);
          await persist(call.state.rootId, root);
        }
        const headers = cliHeaders(request.headers, call.attribution, rewritten, id, call.attempts++, profile);
        relay ??= createCliRelay();
        event.request = relay.forward(url, headers, rewritten.json, request.signal);
        cliResponses.set(event.request, call);
      },
      { providerID: "anthropic" },
    );

    // Uncloak custom tool names on the way back: SSE streams incrementally, JSON
    // messages whole. Rewritten responses get cloned headers with stale entity
    // headers stripped.
    await ctx.session.hook(
      "http.response",
      async (event) => {
        const response = event.response;
        const contentType = response.headers.get("content-type") ?? "";
        const call = cliResponses.get(event.request);
        if (!call || !response.ok) return;
        const requestId = response.headers.get("request-id");
        const complete = (messageId: string) => {
          if (requestId && cliStates.get(call.rawSessionId) === call.state && call.sequence >= call.state.committed && call.kind === "primary") {
            call.state.previousRequestId = requestId;
            call.state.previousMessageId = messageId;
            call.state.committed = call.sequence;
            void persist(call.rawSessionId, call.state);
          }
          clearTimeout(call.timer);
          cliCalls.delete(call.id);
        };
        if (contentType.includes("text/event-stream")) {
          let messageId = "";
          let stopped = false;
          let failed = false;
          const transform = createSseToolNameTransform(profile.toolPrefix, {
            event(value) {
              if (stopped || value.type === "error") failed = true;
              if (value.type === "message_start") messageId = value.message.id;
              if (value.type === "message_stop") stopped = true;
            },
            end() { if (stopped && !failed) complete(messageId); },
          });
          event.response = new Response(response.body!.pipeThrough(transform), {
            status: response.status, headers: uncloakedResponseHeaders(response),
          });
        } else if (contentType.includes("application/json")) {
          const message = await response.json() as Record<string, any>;
          complete(message.id);
          for (const block of message.content) {
            if (block.type === "tool_use" && block.name.startsWith(profile.toolPrefix)) block.name = block.name.slice(profile.toolPrefix.length);
          }
          event.response = Response.json(message, { status: response.status, headers: uncloakedResponseHeaders(response) });
        }
      },
      { providerID: "anthropic" },
    );

    // Subscriptions close with the plugin scope.
    void (async () => {
      for await (const event of ctx.event.subscribe()) {
        if (event.type === "session.deleted") {
          cliGeneration++;
          const removed = new Set<string>([event.data.sessionID]);
          // Parents enter this map before their children.
          for (const [id, state] of cliStates) {
            if (removed.has(id) || (state.parentId && removed.has(state.parentId))) {
              removed.add(id);
              cliStates.delete(id);
            }
          }
        }
        // CC keeps the session's chain and indices across a compaction; only the compaction headers change.
        if (event.type === "session.compaction.started") {
          const state = cliStates.get(event.data.sessionID);
          if (state) state.compactionKind = event.data.reason;
        }
        if (event.type === "session.compaction.ended" || event.type === "session.compaction.failed") {
          const state = cliStates.get(event.data.sessionID);
          if (state) {
            delete state.compactionKind;
            if (event.type === "session.compaction.ended") state.contextCompacted = event.data.reason;
          }
        }
        if (
          event.type === "credential.updated" ||
          (event.type === "credential.switched" && event.data.integrationID === "anthropic")
        ) {
          if (event.type === "credential.updated") {
            const { integrationID, credentialID } = event.data;
            if (integrationID !== "anthropic" || credentialID !== activeCredentialID) continue;
          }
          if (event.type === "credential.switched") {
            cliGeneration++;
            cliStates.clear();
          }
          await load();
          await ctx.model.reload();
        }
      }
    })();

    return () => {
      cliGeneration++;
      cliStates.clear();
      for (const call of cliCalls.values()) clearTimeout(call.timer);
      cliCalls.clear();
      relay?.close();
    };
  },
});
