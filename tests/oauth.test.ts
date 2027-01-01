import { createHash, randomUUID } from "node:crypto";
import { config } from "dotenv";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { getDatabase, withUser } from "../src/server/db/client";
import { grants, codexGrants } from "../src/server/mcp/schema";
import { authenticateMcp, consent, exchange, mcpChallenge, resourceMetadata, serverMetadata } from "../src/server/mcp/auth";

vi.mock("../src/server/api/auth", () => ({
  verifyToken: async (token: string) => token === "login" ? account : token === "other-login" ? other : null,
}));
config({ path: ".env.test.local", override: true, quiet: true });
const account = randomUUID(), other = randomUUID(), origin = "https://inventory.example";
const secret = randomUUID(), client = "test-claude", verifier = "x".repeat(64);
const callback = "https://claude.ai/api/mcp/auth_callback";
const query = {
  response_type: "code", client_id: client, redirect_uri: callback, state: "opaque value", scope: "drafts",
  code_challenge_method: "S256", code_challenge: createHash("sha256").update(verifier).digest("base64url"), resource: origin + "/mcp",
};
const authorize = (changes = {}, allow = true, token = "login", scopes?: string[]) => consent(new Request(origin + "/oauth/consent", {
  method: "POST", headers: { Authorization: "Bearer " + token },
  body: JSON.stringify({ query: "?" + new URLSearchParams({ ...query, ...changes }), allow, scopes }),
}));
const issue = (params: Record<string, string>, basic = false) => exchange(new Request(origin + "/oauth/token", {
  method: "POST", body: new URLSearchParams({ ...(!basic && { client_id: client, client_secret: secret }), ...params }),
  headers: basic ? { Authorization: "Basic " + Buffer.from(client + ":" + secret).toString("base64") } : {},
}));
const identity = (token: string) => authenticateMcp(new Request(origin + "/mcp", { headers: { Authorization: "Bearer " + token } }));
const identify = async (token: string) => (await identity(token))?.userId ?? null;
const codexId = "inventory-codex";
const exchangeCodex = (params: Record<string, string>) => exchange(new Request(origin + "/oauth/token", {
  method: "POST", body: new URLSearchParams({ client_id: codexId, ...params }),
}));
const disconnect = (client: string, login = "login") => consent(new Request(origin + "/oauth/consent?client=" + client, {
  method: "DELETE", headers: { Authorization: "Bearer " + login },
}));
const enabled = !!process.env.DATABASE_ADMIN_URL;
if (!enabled && process.env.REQUIRE_DATABASE_TESTS === "1") throw new Error("Missing local database settings.");
describe.skipIf(!enabled)("Assistant OAuth with local Postgres", () => {
  let admin: ReturnType<typeof postgres>;
  beforeAll(async () => {
    for (const url of [process.env.DATABASE_ADMIN_URL!, process.env.DATABASE_URL!])
      if (!["localhost", "127.0.0.1"].includes(new URL(url).hostname)) throw new Error("Local tests only.");
    vi.stubEnv("MCP_ORIGIN", origin);
    vi.stubEnv("MCP_CLIENT_ID", client);
    vi.stubEnv("MCP_CLIENT_SECRET", secret);
    admin = postgres(process.env.DATABASE_ADMIN_URL!, { max: 1 });
    await admin`insert into auth.users(id) values (${account}), (${other})`;
    await admin`insert into app.profiles(user_id) values (${account}), (${other})`;
  });
  afterAll(async () => {
    vi.unstubAllEnvs();
    if (admin) {
      await admin`delete from auth.users where id in (${account}, ${other})`;
      await admin.end();
    }
  });
  it("advertises the exact protected resource and requires a registered client", async () => {
    expect(mcpChallenge()).toContain(origin + "/.well-known/oauth-protected-resource/mcp");
    expect(await resourceMetadata().json()).toMatchObject({ resource: origin + "/mcp", authorization_servers: [origin] });
    expect(await serverMetadata().json()).toMatchObject({ issuer: origin, code_challenge_methods_supported: ["S256"] });
    expect((await authorize({}, true, "wrong")).status).toBe(401);
    for (const values of [{ client_id: "another" }, { redirect_uri: callback + "/extra" },
      { code_challenge_method: "plain" }, { resource: "https://elsewhere.example" }, { scope: "account" }])
      expect((await authorize(values)).status).toBe(400);
    const denied = new URL((await (await authorize({}, false)).json()).redirect);
    expect(denied.searchParams.get("error")).toBe("access_denied");
    expect(denied.searchParams.get("state")).toBe(query.state);
    expect(denied.searchParams.has("code")).toBe(false);
  });
  it("binds code to PKCE, exchanges once, rotates credentials and disconnects", async () => {
    const status = async () => (await consent(new Request(origin + "/oauth/consent", {
      headers: { Authorization: "Bearer login" },
    }))).json();
    const redirect = new URL((await (await authorize()).json()).redirect);
    expect(await status()).toEqual({ connected: false, codexConnected: false });
    const code = redirect.searchParams.get("code")!;
    expect(redirect.origin + redirect.pathname).toBe(callback);
    expect(await identify(code)).toBeNull();
    expect(await withUser(getDatabase(), other, tx => tx.select().from(grants))).toEqual([]);
    const request = { grant_type: "authorization_code", code, code_verifier: verifier, redirect_uri: callback };
    expect((await issue({ ...request, client_secret: "wrong" })).status).toBe(401);
    expect((await issue({ ...request, code_verifier: "z".repeat(64) })).status).toBe(400);
    expect((await issue({ ...request, redirect_uri: callback + "/" })).status).toBe(400);
    const responses = await Promise.all([issue(request, true), issue(request, true)]);
    expect(responses.map(r => r.status).sort()).toEqual([200, 400]);
    const tokens = await responses.find(r => r.ok)!.json();
    expect(await identify(tokens.access_token)).toBe(account);
    expect(await status()).toEqual({ connected: true, codexConnected: false });
    expect(await identify(tokens.access_token.replace(account, other))).toBeNull();
    expect(await identify(tokens.refresh_token)).toBeNull();
    expect(await identify("login")).toBeNull();
    await admin`update app.mcp_grants set access_until = now() where user_id = ${account}`;
    expect(await identify(tokens.access_token)).toBeNull();
    const refresh = { grant_type: "refresh_token", refresh_token: tokens.refresh_token };
    const next = await (await issue(refresh)).json();
    expect((await issue(refresh)).status).toBe(400);
    expect(await identify(next.access_token)).toBe(account);
    const disconnected = await consent(new Request(origin + "/oauth/consent", {
      method: "DELETE", headers: { Authorization: "Bearer login" },
    }));
    expect(disconnected.status).toBe(204);
    expect(await status()).toEqual({ connected: false, codexConnected: false });
    expect(await identify(next.access_token)).toBeNull();
    expect((await issue({ ...refresh, refresh_token: next.refresh_token })).status).toBe(400);
  });
  it("binds approved scopes to the exchanged code, never to the pending reconnect or a refresh request", async () => {
    const both = { scope: "drafts inventory.read" };
    expect((await authorize({}, true, "login", ["inventory.read"])).status).toBe(400);
    expect((await authorize(both, true, "login", ["drafts", "drafts"])).status).toBe(400);
    const codeFor = async (scopes: string[]) => new URL((await (await authorize(both, true, "login", scopes)).json()).redirect).searchParams.get("code")!;
    const redeem = async (code: string) => (await issue({ grant_type: "authorization_code", code, code_verifier: verifier, redirect_uri: callback })).json();
    const original = await redeem(await codeFor(["drafts"]));
    const pending = await codeFor(["inventory.read"]);
    expect(await identity(original.access_token)).toEqual({ userId: account, scopes: ["drafts"] });
    const refresh = { grant_type: "refresh_token", refresh_token: original.refresh_token };
    expect((await issue({ ...refresh, ...both })).status).toBe(400);
    expect((await (await issue({ ...refresh, scope: "drafts" })).json()).scope).toBe("drafts");
    const next = await redeem(pending);
    expect(next.scope).toBe("inventory.read");
    expect(await identity(next.access_token)).toEqual({ userId: account, scopes: ["inventory.read"] });
    await disconnect("claude");
  });
  it("binds Codex to the original loopback callback and isolates its grant from Claude", async () => {
    const client_id = codexId, redirect_uri = "http://127.0.0.1:47123/callback/abc-123";
    for (const uri of [callback, "http://localhost.example:123/callback", "http://127.0.0.1:123/callback?next=x",
      "http://127.0.0.1:123/other", "http://127.0.0.1:99999/callback", "http://localhost:123@elsewhere.example/callback"]) {
      expect((await authorize({ client_id, redirect_uri: uri })).status).toBe(400);
    }
    const getCode = async (fields = {}) => new URL((await (await authorize(fields)).json()).redirect).searchParams.get("code")!;
    const claudeCode = await getCode();
    const code = await getCode({ client_id, redirect_uri });
    const request = { grant_type: "authorization_code", code, code_verifier: verifier, redirect_uri };
    expect((await exchangeCodex({ ...request, redirect_uri: redirect_uri.replace("47123", "47124") })).status).toBe(400);
    expect((await exchangeCodex({ ...request, code: claudeCode })).status).toBe(400);
    expect((await issue({ ...request, redirect_uri: callback })).status).toBe(400);
    const claude = await (await issue({ ...request, code: claudeCode, redirect_uri: callback })).json();
    const codex = await (await exchangeCodex(request)).json();
    expect(await identify(claude.access_token)).toBe(account);
    expect(await identify(codex.access_token)).toBe(account);
    expect((await exchangeCodex(request)).status).toBe(400);
    expect(await withUser(getDatabase(), other, tx => tx.select().from(codexGrants))).toEqual([]);
    const refresh = { grant_type: "refresh_token", refresh_token: codex.refresh_token };
    expect((await issue(refresh)).status).toBe(400);
    const rotated = await (await exchangeCodex(refresh)).json();
    expect(await identify(rotated.access_token)).toBe(account);
    expect(await identify(codex.access_token)).toBeNull();
    expect((await exchangeCodex(refresh)).status).toBe(400);
    expect((await disconnect("unknown")).status).toBe(400);
    expect((await disconnect("codex")).status).toBe(204);
    expect(await identify(rotated.access_token)).toBeNull();
    expect(await identify(claude.access_token)).toBe(account);
    await disconnect("claude");
  });
  it("keeps overlapping Codex sign-ins independent and disconnects all sessions for only the signed-in account", async () => {
    const pending = async (port: number, login = "login") => {
      const redirect_uri = `http://127.0.0.1:${port}/callback`;
      const response = await authorize({ client_id: codexId, redirect_uri }, true, login);
      expect(response.status).toBe(200);
      const code = new URL((await response.json()).redirect).searchParams.get("code")!;
      return { grant_type: "authorization_code", code, code_verifier: verifier, redirect_uri };
    };
    const refresh = (refresh_token: string) => exchangeCodex({ grant_type: "refresh_token", refresh_token });
    const [first, second, foreign] = await Promise.all([pending(47123), pending(47124), pending(47123, "other-login")]);
    const exchanges = await Promise.all([first, second, foreign].map(exchangeCodex));
    expect(exchanges.map(r => r.status)).toEqual([200, 200, 200]);
    const [desktop, terminal, otherSession] = await Promise.all(exchanges.map(r => r.json()));
    expect((await exchangeCodex(first)).status).toBe(400);
    expect(await identify(desktop.access_token)).toBe(account);
    expect(await identify(terminal.access_token)).toBe(account);

    const racing = await Promise.all([refresh(desktop.refresh_token), refresh(desktop.refresh_token)]);
    expect(racing.map(r => r.status).sort()).toEqual([200, 400]);
    const next = await racing.find(r => r.ok)!.json();
    expect(await identify(desktop.access_token)).toBeNull();
    expect(await identify(terminal.access_token)).toBe(account);
    const renewed = await (await refresh(terminal.refresh_token)).json();
    const unfinished = await pending(47125);
    expect(await identify(next.access_token)).toBe(account);
    expect(await identify(renewed.access_token)).toBe(account);

    expect((await disconnect("codex")).status).toBe(204);
    expect((await exchangeCodex(unfinished)).status).toBe(400);
    for (const session of [next, renewed]) {
      expect(await identify(session.access_token)).toBeNull();
      expect((await refresh(session.refresh_token)).status).toBe(400);
    }
    expect(await identify(otherSession.access_token)).toBe(other);
    expect((await refresh(otherSession.refresh_token)).status).toBe(200);
    expect((await disconnect("codex", "other-login")).status).toBe(204);
  });
});
