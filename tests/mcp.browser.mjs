// Real local Auth, browser consent, OAuth exchange and stateless MCP client.
// Intercept the callback so test credentials never leave this machine.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { chromium, expect } from "@playwright/test";
import { createClient } from "@supabase/supabase-js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import postgres from "postgres";

const { MCP_ORIGIN: base, MCP_CLIENT_ID: client_id, MCP_CLIENT_SECRET: client_secret,
  NEXT_PUBLIC_SUPABASE_URL: url, NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: key, DATABASE_ADMIN_URL: adminUrl } = process.env;
for (const value of [base, url, adminUrl]) assert.ok(["localhost", "127.0.0.1"].includes(new URL(value).hostname));
assert.ok(client_id && client_secret);
const admin = postgres(adminUrl, { max: 1, onnotice: () => {} });
const auth = createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } });
const email = `mcp-${randomUUID()}@example.com`, password = "Aa1!" + randomUUID();
const callback = "https://claude.ai/api/mcp/auth_callback";
const verifier = randomUUID() + randomUUID();
const params = new URLSearchParams({ client_id, redirect_uri: callback, response_type: "code", state: randomUUID(),
  resource: base + "/mcp", scope: "drafts", code_challenge_method: "S256",
  code_challenge: createHash("sha256").update(verifier).digest("base64url") });
const client = new Client({ name: "inventory-local-test", version: "1" });
const codex = new Client({ name: "inventory-codex-test", version: "1" });
let userId, browser;
try {
  const { data, error } = await auth.auth.signUp({ email, password });
  assert.equal(error, null);
  userId = data.user.id;
  const bearer = { Authorization: "Bearer " + data.session.access_token };
  const setup = await fetch(base + "/api/profile/bootstrap", { method: "POST", headers: { ...bearer, "Content-Type": "application/json" }, body: "{}" });
  assert.ok(setup.ok);
  const denied = await fetch(base + "/mcp", { method: "POST", headers: bearer });
  assert.equal(denied.status, 401);
  assert.ok(denied.headers.get("www-authenticate").includes(base + "/.well-known/oauth-protected-resource/mcp"));
  browser = await chromium.launch({ channel: process.env.UI_TEST_BROWSER_CHANNEL || "chrome" });
  const page = await browser.newPage();
  await page.route("https://claude.ai/**", route => route.fulfill({ body: "Intercepted" }));
  await page.goto(base + "/oauth/authorize?" + params + "&client_id=inventory-codex");
  await expect(page.getByRole("heading", { name: "Invalid connection request" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Allow access" })).toHaveCount(0);
  await page.goto(base + "/oauth/authorize?" + params);
  await expect(page.getByRole("heading", { name: "Connect Claude?" })).toBeVisible();
  await page.getByRole("button", { name: "Sign in to Inventory" }).click();
  await page.locator('input[name="email"]').fill(email);
  await page.locator('input[name="password"]').fill(password);
  await page.getByRole("dialog").getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page.getByText(email)).toBeVisible();
  const fits = async () => assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await fits();
  await page.setViewportSize({ width: 375, height: 812 });
  await fits();
  await page.getByRole("button", { name: "Allow access" }).click();
  await page.waitForURL(callback + "**", { timeout: 5000 });
  const returned = new URL(page.url()).searchParams;
  assert.equal(returned.get("state"), params.get("state"));
  const exchange = await fetch(base + "/oauth/token", { method: "POST", body: new URLSearchParams({
    client_id, client_secret, grant_type: "authorization_code", code: returned.get("code"), code_verifier: verifier, redirect_uri: callback,
  }) });
  assert.equal(exchange.status, 200);
  const headers = { Authorization: "Bearer " + (await exchange.json()).access_token };
  assert.equal((await fetch(base + "/api/categories", { headers })).status, 401);
  await client.connect(new StreamableHTTPClientTransport(new URL(base + "/mcp"), { requestInit: { headers } }));
  const codexCallback = "http://127.0.0.1:47831/callback/test";
  const codexParams = new URLSearchParams(params);
  codexParams.set("scope", "drafts inventory.read inventory.create inventory.manage");
  codexParams.set("client_id", "inventory-codex");
  codexParams.set("redirect_uri", codexCallback);
  codexParams.set("state", randomUUID());
  const codexVerifier = randomUUID() + randomUUID();
  codexParams.set("code_challenge", createHash("sha256").update(codexVerifier).digest("base64url"));
  await page.route(codexCallback + "**", route => route.fulfill({ body: "Intercepted" }));
  await page.goto(base + "/oauth/authorize?" + codexParams);
  await expect(page.getByRole("heading", { name: "Connect Codex?" })).toBeVisible();
  const read = page.getByRole("checkbox", { name: /Search items/ });
  await expect(read).not.toBeChecked();
  await read.check();
  await page.getByRole("checkbox", { name: /Add items/ }).check();
  await page.getByRole("checkbox", { name: /Edit items/ }).check();
  await fits();
  await fits();
  await page.getByRole("button", { name: "Allow access" }).click();
  await page.waitForURL(codexCallback + "**", { timeout: 5000 });
  const codexReturn = new URL(page.url()).searchParams;
  assert.equal(codexReturn.get("state"), codexParams.get("state"));
  const codexExchange = await fetch(base + "/oauth/token", { method: "POST", body: new URLSearchParams({
    client_id: "inventory-codex", grant_type: "authorization_code", code: codexReturn.get("code"),
    code_verifier: codexVerifier, redirect_uri: codexCallback,
  }) });
  assert.equal(codexExchange.status, 200);
  const codexHeaders = { Authorization: "Bearer " + (await codexExchange.json()).access_token };
  await codex.connect(new StreamableHTTPClientTransport(new URL(base + "/mcp"), { requestInit: { headers: codexHeaders } }));
  assert.ok((await codex.listTools()).tools.some(tool => tool.name === "search_items"));
  const tools = (await client.listTools()).tools;
  assert.equal(tools.length, 7);
  assert.ok((await client.callTool({ name: "search_items", arguments: {} })).isError);
  assert.ok(tools.filter(t => t.name.startsWith("approve_")).every(t => t.annotations.destructiveHint));
  assert.equal(tools.find(t => t.name === "approve_draft").annotations.destructiveHint, true);
  const call = async (name, args = {}) => {
    const response = await client.callTool({ name, arguments: args });
    assert.ok(!response.isError, response.content[0].text);
    return JSON.parse(response.content[0].text);
  };
  const first = await call("list_drafts");
  const suggestedCategoryId = first.result.categories[0].id;
  const proposed = await call("create_draft", { requestKey: first.nextRequestKey, input: {
    merchant: "Example Shop", orderNumber: "EX-15", occurredOn: "2026-12-30", currency: "USD",
    listedTotalMinor: 4500, lines: [{ name: "Outdoor goods" }],
  } });
  assert.equal((await call("list_drafts")).result.total, 0);
  const created = await call("approve_create_draft", { previewId: proposed.result.previewId });
  const draftId = created.result.draft.id;
  const shared = await codex.callTool({ name: "list_drafts", arguments: {} });
  assert.equal(JSON.parse(shared.content[0].text).result.data[0].id, draftId);
  const correction = await call("replace_draft", { requestKey: created.nextRequestKey, input: { draftId, replacement: {
    revision: 1, lines: [{ name: "Lantern", amountMinor: 4000, suggestedCategoryId }, { name: "Shipping", amountMinor: 500, suggestedCategoryId }],
  } } });
  assert.equal(correction.result.summary.before.revision, 1);
  assert.equal(correction.result.summary.after.revision, 2);
  const updated = await call("approve_replace_draft", { previewId: correction.result.previewId });
  const preview = await call("preview_approval", { requestKey: updated.nextRequestKey, review: { draftId, revision: 2, actions: ["item", "expense"] } });
  assert.equal(preview.result.summary.totalMinor, 4500);
  const args = { previewId: preview.result.previewId };
  assert.ok((await client.callTool({ name: "approve_draft", arguments: { ...args, amountMinor: 1 } })).isError);
  const approved = await Promise.all([call("approve_draft", args), call("approve_draft", args)]);
  assert.deepEqual(approved.map(a => a.result.replayed).sort(), [false, true]);
  assert.equal(approved[0].result.itemIds.length, 1);
  assert.equal(approved[0].result.transactionIds.length, 2);
  assert.equal((await call("approve_draft", args)).result.replayed, true);
  const invoke = async (name, args = {}) => {
    const response = await codex.callTool({ name, arguments: args });
    assert.ok(!response.isError, response.content[0].text);
    return JSON.parse(response.content[0].text).result;
  };
  const item = { name: "Canvas bag", categoryId: suggestedCategoryId, tags: ["gear"] };
  const proposedItem = await invoke("create_item", { requestKey: randomUUID(), input: item });
  assert.equal((await invoke("search_items", { q: item.name })).total, 0);
  const confirm = { previewId: proposedItem.previewId };
  assert.ok((await codex.callTool({ name: "approve_record_purchase", arguments: confirm })).isError);
  assert.ok((await codex.callTool({ name: "approve_create_item", arguments: { ...confirm, input: item } })).isError);
  const saved = await invoke("approve_create_item", confirm);
  assert.equal((await invoke("approve_create_item", confirm)).replayed, true);
  assert.equal((await invoke("search_items", { q: item.name })).total, 1);
  assert.equal((await invoke("get_spending_summary")).grossSpendingMinor, "4500");
  const photo = await invoke("attach_photo", { requestKey: randomUUID(), input: {
    itemId: saved.item.id, url: "https://example.com/cover.png",
  } });
  const path = base + "/finish-photo/" + photo.previewId;
  assert.equal((await fetch(path + "/upload", { headers: bearer })).status, 404);
  const link = await invoke("approve_attach_photo", { previewId: photo.previewId });
  assert.equal(link.finishUrl, path);
  assert.equal((await fetch(path + "/upload", { headers: codexHeaders })).status, 401);
  await page.goto(link.finishUrl);
  await expect(page.getByRole("button", { name: "Attach photo" })).toBeVisible();
  await expect(page.getByText(item.name)).toBeVisible();
  await fits();
  await page.setViewportSize({ width: 1440, height: 900 });
  await fits();
  await page.setViewportSize({ width: 375, height: 812 });
  const changes = async (name, input) => invoke(name, { requestKey: randomUUID(), input });
  const itemId = saved.item.id;
  const rename = await changes("update_item", { itemId, changes: { name: "Travel bag" } });
  assert.equal(rename.summary.before.name, item.name);
  assert.equal(rename.summary.after.name, "Travel bag");
  const obsolete = await changes("manage_tags", { itemId, tags: ["old"] });
  assert.equal((await invoke("get_item", { itemId })).item.name, item.name);
  await invoke("approve_update_item", { previewId: rename.previewId });
  assert.equal((await invoke("get_item", { itemId })).item.name, "Travel bag");
  assert.ok((await codex.callTool({ name: "approve_manage_tags", arguments: { previewId: obsolete.previewId } })).isError);
  const tags = await changes("manage_tags", { itemId, tags: ["travel"] });
  await invoke("approve_manage_tags", { previewId: tags.previewId });
  const reminder = await changes("create_reminder", { subscription: { itemId, schedule: {
    amountMinor: 700, intervalUnit: "year", billingAnchorOn: "2028-01-15", nextPeriod: 0,
    reminderDays: 7, emailEnabled: false, serviceUrl: null,
  } } });
  assert.equal((await invoke("list_subscriptions")).total, 0);
  await invoke("approve_create_reminder", { previewId: reminder.previewId });
  assert.equal((await invoke("list_subscriptions")).total, 1);
  assert.equal((await invoke("get_spending_summary")).grossSpendingMinor, "4500");
  await page.goto(base);
  await page.getByRole("navigation", { name: "Main navigation" }).getByRole("button", { name: /^Drafts/ }).click();
  await page.getByRole("button", { name: "Assistants", exact: true }).click();
  await expect(page.getByText("Claude is connected.")).toBeVisible();
  await expect(page.getByText("Codex is connected.")).toBeVisible();
  await fits();
  await page.setViewportSize({ width: 1440, height: 900 });
  await fits();
  await page.getByRole("button", { name: "Disconnect Claude" }).click();
  await expect(page.getByText("Claude is disconnected.")).toBeVisible();
  assert.equal((await fetch(base + "/mcp", { method: "POST", headers })).status, 401);
  await expect(page.getByText("Codex is connected.")).toBeVisible();
  assert.ok((await codex.listTools()).tools.some(tool => tool.name === "search_items"));
  await page.getByRole("button", { name: "Disconnect all Codex sessions" }).click();
  await expect(page.getByText("Codex is disconnected.")).toBeVisible();
  assert.equal((await fetch(base + "/mcp", { method: "POST", headers: codexHeaders })).status, 401);
  console.log("Claude and Codex consent, shared draft review, retry and independent disconnect passed.");
} finally {
  await codex.close();
  await client.close();
  await browser?.close();
  if (userId) await admin`delete from auth.users where id = ${userId}`;
  await admin.end();
}
