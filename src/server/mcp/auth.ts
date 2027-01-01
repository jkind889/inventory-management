import "server-only";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { and, eq, gt, sql } from "drizzle-orm";
import { z } from "zod";
import { mcpScopes, requestedScopes, type McpScope } from "../../shared/mcp-scopes";
import { verifyToken } from "../api/auth";
import { getDatabase, withUser } from "../db/client";
import { grants as claudeGrants, codexGrants } from "./schema";

const codexId = "inventory-codex";
const callback = "https://claude.ai/api/mcp/auth_callback";

const lifetime = 3600;
const digest = (value: string) => createHash("sha256").update(value).digest("base64url");
const credential = (userId: string, codex: boolean) => (codex ? "codex." : "") + userId + "." + randomBytes(32).toString("base64url");
const bearer = (request: Request) => request.headers.get("authorization")?.match(/^Bearer (\S+)$/i)?.[1];
function config() {
  const { MCP_ORIGIN: origin, MCP_CLIENT_ID: id, MCP_CLIENT_SECRET: secret } = process.env;
  if (!origin || !id || id === codexId || !secret || secret.length < 32 || !/^[A-Za-z0-9_-]+$/.test(id)) return null;
  const url = URL.parse(origin);
  if (!url || url.origin !== origin || !(url.protocol === "https:" ||
    (url.protocol === "http:" && ["localhost", "127.0.0.1"].includes(url.hostname)))) return null;
  return { origin, id, secret, resource: origin + "/mcp" };
}
type Config = NonNullable<ReturnType<typeof config>>;
// The prefix only selects the RLS partition. The full credential must match
// an unexpired digest in that account before returning an identity.
function owner(token: string) {
  if (token.startsWith("codex.")) token = token.slice(6);
  const [id, nonce, extra] = token.split(".");
  return extra === undefined && /^[\w-]{43}$/.test(nonce ?? "") && z.uuid().safeParse(id).success ? id : null;
}
function hash(settings: Config, token: string) {
  return digest(JSON.stringify([settings.resource, settings.id, settings.secret, token]));
}

export function mcpChallenge() {
  const settings = config();
  return settings ? `Bearer resource_metadata="${settings.origin}/.well-known/oauth-protected-resource/mcp", scope="${mcpScopes.join(" ")}"` : "Bearer";
}
export async function authenticateMcp(request: Request): Promise<{ userId: string; scopes: McpScope[] } | null> {
  const settings = config(), token = bearer(request);
  if (!settings || !token) return null;
  const userId = owner(token);
  if (!userId) return null;
  const grants = token.startsWith("codex.") ? codexGrants : claudeGrants;
  const [grant] = await withUser(getDatabase(), userId, tx => tx.select({ userId: grants.userId, scopes: grants.scopes }).from(grants)
    .where(and(eq(grants.userId, userId), eq(grants.accessHash, hash(settings, token)), gt(grants.accessUntil, sql`now()`))));
  return grant ?? null;
}

const json = (value: unknown, status = 200) => Response.json(value, { status, headers: { "Cache-Control": "no-store" } });
const error = (name: string, status = 400) => json({ error: name }, status);
export function resourceMetadata() {
  const settings = config();
  return settings ? json({ resource: settings.resource, authorization_servers: [settings.origin],
    scopes_supported: mcpScopes, bearer_methods_supported: ["header"] }) : error("temporarily_unavailable", 503);
}
export function serverMetadata() {
  const settings = config();
  if (!settings) return error("temporarily_unavailable", 503);
  return json({ issuer: settings.origin, authorization_endpoint: settings.origin + "/oauth/authorize",
    token_endpoint: settings.origin + "/oauth/token", response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token"], code_challenge_methods_supported: ["S256"],
    scopes_supported: mcpScopes, token_endpoint_auth_methods_supported: ["client_secret_basic", "client_secret_post", "none"] });
}
function validParams(params: URLSearchParams, settings: Config) {
  return new Set(params.keys()).size === params.size &&
    (!params.has("resource") || params.get("resource") === settings.resource) &&
    requestedScopes(params.get("scope")).length > 0;
}

// Codex listens on an ephemeral loopback port. Bind the full redirect to the
// single-use code so a second listener cannot substitute its own callback.
function codexCallback(uri: string) {
  const match = /^http:\/\/(?:127\.0\.0\.1|localhost):([1-9]\d{0,4})\/callback(?:\/[A-Za-z0-9_-]{1,128})?$/.exec(uri);
  return !!match && Number(match[1]) <= 65535;
}

export function authorizationClient(params: URLSearchParams) {
  const settings = config();
  if (!settings || !validParams(params, settings) || params.get("response_type") !== "code" ||
    params.get("code_challenge_method") !== "S256" || !/^[\w-]{43}$/.test(params.get("code_challenge") ?? "") ||
    !params.get("state")) return null;
  const id = params.get("client_id"), uri = params.get("redirect_uri");
  if (id === settings.id && uri === callback) return "Claude";
  return id === codexId && uri && codexCallback(uri) ? "Codex" : null;
}

function boundChallenge(challenge: string, redirectUri: string) {
  return redirectUri === callback ? challenge : digest(JSON.stringify([challenge, redirectUri]));
}

const consentBody = z.object({ query: z.string().max(8192), allow: z.boolean(), scopes: z.array(z.enum(mcpScopes)).min(1).max(mcpScopes.length).optional() }).strict();
export async function consent(request: Request) {
  try {
    const token = bearer(request);
    const userId = token && await verifyToken(token);
    if (!userId) return error("unauthorized", 401);
    if (request.method === "GET") {
      const active = await withUser(getDatabase(), userId, async tx => {
        const connected = async (table: typeof claudeGrants | typeof codexGrants) =>
          (await tx.select({ userId: table.userId }).from(table)
            .where(and(eq(table.userId, userId), gt(table.refreshUntil, sql`now()`))).limit(1)).length > 0;
        return { connected: await connected(claudeGrants), codexConnected: await connected(codexGrants) };
      });
      return json(active);
    }
    if (request.method === "DELETE") {
      const clients = new URL(request.url).searchParams.getAll("client");
      const client = clients[0] ?? "claude";
      if (clients.length > 1 || !["claude", "codex"].includes(client)) return error("invalid_request");
      const grants = client === "codex" ? codexGrants : claudeGrants;
      await withUser(getDatabase(), userId, tx => tx.delete(grants).where(eq(grants.userId, userId)));
      return new Response(null, { status: 204 });
    }
    const settings = config();
    if (!settings) return error("temporarily_unavailable", 503);
    const body = consentBody.safeParse(await request.json().catch(() => null));
    if (!body.success) return error("invalid_request");
    const params = new URLSearchParams(body.data.query);
    const client = authorizationClient(params);
    if (!client) return error("invalid_request");
    const codex = client === "Codex";
    const uri = params.get("redirect_uri")!;
    const challenge = boundChallenge(params.get("code_challenge")!, uri);
    const redirect = new URL(uri);
    redirect.searchParams.set("state", params.get("state")!);
    if (body.data.allow) {
      const requested = requestedScopes(params.get("scope"));
      // Older consent pages only disclosed draft access.
      const selection = body.data.scopes ?? ["drafts"];
      const pendingScopes = requested.filter(scope => selection.includes(scope));
      if (pendingScopes.length !== selection.length) return error("invalid_scope");
      const code = credential(userId, codex);
      const pending = { pendingScopes, codeHash: hash(settings, code), challenge, codeUntil: sql`now() + interval '2 minutes'` };
      await withUser(getDatabase(), userId, async tx => {
        if (codex) {
          // Each sign-in owns its code and subsequent token rotations.
          await tx.delete(codexGrants).where(and(eq(codexGrants.userId, userId),
            sql`greatest(${codexGrants.codeUntil}, ${codexGrants.refreshUntil}) <= now()`));
          await tx.insert(codexGrants).values({ userId, ...pending });
        } else {
          await tx.insert(claudeGrants).values({ userId, ...pending })
            .onConflictDoUpdate({ target: claudeGrants.userId, set: pending });
        }
      });
      redirect.searchParams.set("code", code);
    } else redirect.searchParams.set("error", "access_denied");
    return json({ redirect: redirect.href });
  } catch {
    return error("server_error", 500);
  }
}

function clientMatches(header: string | null, params: URLSearchParams, settings: Config) {
  let id = params.get("client_id"), secret = params.get("client_secret");
  if (header) {
    if (!/^Basic /i.test(header) || secret !== null || (id !== null && id !== settings.id)) return false;
    const pair = Buffer.from(header.slice(6), "base64").toString();
    const split = pair.indexOf(":");
    if (split < 0) return false;
    id = pair.slice(0, split);
    secret = pair.slice(split + 1);
  }
  return id === settings.id && !!secret && timingSafeEqual(Buffer.from(digest(secret)), Buffer.from(digest(settings.secret)));
}

export async function exchange(request: Request) {
  try {
    const settings = config();
    if (!settings) return error("temporarily_unavailable", 503);
    if (request.headers.get("content-type")?.split(";")[0].trim() !== "application/x-www-form-urlencoded")
      return error("invalid_request");
    const params = new URLSearchParams(await request.text());
    if (!validParams(params, settings)) return error("invalid_request");
    const codex = params.get("client_id") === codexId;
    const grants = codex ? codexGrants : claudeGrants;
    const header = request.headers.get("authorization");
    if (codex ? header !== null || params.has("client_secret") : !clientMatches(header, params, settings))
      return error("invalid_client", 401);
    const grant = params.get("grant_type");
    if (grant !== "authorization_code" && grant !== "refresh_token") return error("unsupported_grant_type");
    const initial = grant === "authorization_code";
    const token = params.get(initial ? "code" : "refresh_token");
    const userId = token && owner(token);
    if (!userId || token.startsWith("codex.") !== codex) return error("invalid_grant");
    const verifier = params.get("code_verifier") ?? "";
    const uri = params.get("redirect_uri") ?? "";
    if (initial && ((codex ? !codexCallback(uri) : uri !== callback) || !/^[\w.~-]{43,128}$/.test(verifier)))
      return error("invalid_grant");
    const expected = hash(settings, token);
    const match = initial
      ? and(eq(grants.codeHash, expected), eq(grants.challenge, boundChallenge(digest(verifier), uri)), gt(grants.codeUntil, sql`now()`))
      : and(eq(grants.refreshHash, expected), gt(grants.refreshUntil, sql`now()`));
    const access = credential(userId, codex), refresh = credential(userId, codex);
    // Consume the code or refresh token and replace credentials atomically.
    const [issued] = await withUser(getDatabase(), userId, tx => tx.update(grants).set({
      ...(initial ? { scopes: sql`${grants.pendingScopes}`, codeHash: null, challenge: null, codeUntil: null } : {}),
      accessHash: hash(settings, access), accessUntil: sql`now() + ${lifetime} * interval '1 second'`,
      refreshHash: hash(settings, refresh), refreshUntil: sql`now() + interval '90 days'`,
    }).where(and(eq(grants.userId, userId), match,
      !initial && params.get("scope") ? eq(grants.scopes, requestedScopes(params.get("scope"))) : undefined,
    )).returning({ scopes: grants.scopes }));
    if (!issued) return error("invalid_grant");
    return json({ access_token: access, token_type: "Bearer", expires_in: lifetime, refresh_token: refresh, scope: issued.scopes.join(" ") });
  } catch {
    return error("server_error", 500);
  }
}
