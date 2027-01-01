import { randomUUID } from "node:crypto";
import { config } from "dotenv";
import { eq } from "drizzle-orm";
import postgres from "postgres";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApi } from "../src/server/api/app";
import { createDatabase, withUser } from "../src/server/db/client";
import { categories, operations, purchaseDraftLines, purchaseDrafts } from "../src/server/db/schema";
import { approveChange, prepareChange } from "../src/server/mcp/changes";
import { draftChanges } from "../src/server/mcp/draft-changes";
import { approvePreview, preview, previewInput } from "../src/server/mcp/review";
import { createDraftService } from "../src/server/services/drafts";
import { createInventoryService } from "../src/server/services/inventory";
import { draftApprovalInput, draftInput, draftReplacementInput, type PurchaseDraft } from "../src/shared/drafts";

config({ path: ".env.test.local", override: true, quiet: true });
const enabled = !!process.env.DATABASE_ADMIN_URL;
if (!enabled && process.env.REQUIRE_DATABASE_TESTS === "1") throw new Error("Run npm run db:setup:local before database tests.");

describe.skipIf(!enabled)("purchase drafts in local Postgres", () => {
  let admin: ReturnType<typeof postgres>, connection: ReturnType<typeof createDatabase>;
  let inventory: ReturnType<typeof createInventoryService>, drafts: ReturnType<typeof createDraftService>;
  let a: string, b: string, categoryA: string, categoryB: string;
  const order = (change: object = {}) => draftInput.parse({
    merchant: "Example Shop", orderNumber: "#AB-1234", occurredOn: "2026-10-18", currency: "USD",
    lines: [{ name: "Desk lamp", amountMinor: 4500, suggestedCategoryId: categoryA }, { name: "Light bulbs", amountMinor: 900 }, { name: "Gift wrap", amountMinor: 300 }], ...change,
  });
  const approval = (draft: PurchaseDraft, change: object = {}) => draftApprovalInput.parse({
    revision: draft.revision, merchant: draft.merchant, occurredOn: "2026-10-18", currency: "USD",
    lines: [
      { action: "item", lineId: draft.lines[0].id, name: "Desk lamp", categoryId: categoryA, amountMinor: 4500 },
      { action: "expense", lineId: draft.lines[1].id, name: "Light bulbs", categoryId: categoryA, amountMinor: 900 },
      { action: "skip", lineId: draft.lines[2].id },
    ], ...change,
  });
  const create = async (input = order(), user = a) => (await drafts.create(user, randomUUID(), "email", input)).draft;
  async function recorded(user = a) {
    return { items: (await inventory.items(user, 100, 0)).length, transactions: (await inventory.transactions(user, 100, 0)).length };
  }
  beforeEach(async () => {
    for (const variable of ["DATABASE_ADMIN_URL", "DATABASE_URL"]) {
      if (!["localhost", "127.0.0.1"].includes(new URL(process.env[variable]!).hostname)) throw new Error("Local tests only.");
    }
    admin = postgres(process.env.DATABASE_ADMIN_URL!, { max: 1, onnotice: () => {} });
    connection = createDatabase(process.env.DATABASE_URL!);
    inventory = createInventoryService(connection.db); drafts = createDraftService(connection.db);
    a = randomUUID(); b = randomUUID();
    await admin`insert into auth.users(id) values (${a}), (${b})`;
    for (const user of [a, b]) await inventory.bootstrap(user, { currency: "USD", timezone: "America/New_York" });
    categoryA = (await inventory.categories(a))[0].id; categoryB = (await inventory.categories(b))[0].id;
  });
  afterEach(async () => {
    // Also proves account deletion cascades through drafts and their category links.
    if (admin) { await admin`delete from auth.users where id in (${a}, ${b})`; await admin.end(); }
    if (connection) await connection.close();
  });

  it("binds MCP previews to one account, action and payload and rolls back failed proposals", async () => {
    const [createChange, editChange] = draftChanges;
    const key = randomUUID();
    const propose = (input = order()) => prepareChange(connection.db, a, key, createChange, input);
    const proposals = await Promise.all([propose(), propose()]);
    expect(proposals.map(row => row.replayed).sort()).toEqual([false, true]);
    expect((await propose()).replayed).toBe(true);
    expect((await drafts.list(a, 10, 0)).total).toBe(0);
    await expect(propose(order({ merchant: "Changed" }))).rejects.toMatchObject({ status: 409 });
    await expect(approveChange(connection.db, b, key, createChange)).rejects.toMatchObject({ status: 404 });
    await expect(approveChange(connection.db, a, key, editChange)).rejects.toMatchObject({ status: 404 });
    const apply = () => approveChange(connection.db, a, key, createChange);
    const results = await Promise.all([apply(), apply()]);
    expect(results).toEqual(expect.arrayContaining([expect.objectContaining({ replayed: true }), expect.objectContaining({ replayed: false })]));
    expect(await apply()).toMatchObject({ replayed: true });
    const retryKey = randomUUID();
    await expect(prepareChange(connection.db, a, retryKey, createChange, order())).rejects.toMatchObject({ status: 409 });
    expect(await prepareChange(connection.db, a, retryKey, createChange, order({ orderNumber: "new" }))).toMatchObject({ replayed: false });
    await create(order({ orderNumber: "new" }));
    await expect(approveChange(connection.db, a, retryKey, createChange)).rejects.toMatchObject({ status: 409 });
    expect((await drafts.list(a, 10, 0)).total).toBe(2);
  });
  it("keeps a draft out of items, spending, and backups, with missing values still missing", async () => {
    const draft = await create(order({ occurredOn: null, currency: null, lines: [{ name: "Unpriced thing" }, { amountMinor: 1200 }] }));
    expect(draft).toMatchObject({ source: "email", occurredOn: null, currency: null, status: "pending", lines: [
      { name: "Unpriced thing", amountMinor: null, suggestedCategoryId: null }, { name: null, amountMinor: 1200 }] });
    expect(await drafts.list(a, 12, 0)).toMatchObject({ total: 1, data: [draft] });
    expect(await recorded()).toEqual({ items: 0, transactions: 0 });
    expect((await inventory.spending(a, "2026-10-01", "2026-10-31")).grossSpendingMinor).toBe("0");
    const { backup } = await inventory.backup(a);
    expect(backup).toMatchObject({ items: [], transactions: [] });
    expect(JSON.stringify(backup)).not.toContain("Unpriced thing");
  });
  it("replays creation sequentially and concurrently, and rejects changed content", async () => {
    const key = randomUUID();
    const results = await Promise.all([1, 2, 3].map(() => drafts.create(a, key, "email", order())));
    expect(results.map(result => result.replayed).sort()).toEqual([false, true, true]);
    expect(new Set(results.map(result => result.draft.id)).size).toBe(1);
    expect(await drafts.create(a, key, "email", order())).toMatchObject({ replayed: true, outcome: "created" });
    await expect(drafts.create(a, key, "email", order({ occurredOn: "2026-10-19" }))).rejects.toMatchObject({ status: 409 });
    await expect(drafts.create(a, key, "mcp", order())).rejects.toMatchObject({ status: 409 });
    await expect(inventory.expense(a, key, { name: "x", categoryId: categoryA, amountMinor: 1, currency: "USD", occurredOn: "2026-10-18", merchant: null, note: null })).rejects.toMatchObject({ status: 409 });
    expect((await drafts.list(a, 12, 0)).total).toBe(1);
  });
  it("matches messages about one order, even at once, without overwriting known values", async () => {
    const messages = await Promise.all([
      drafts.create(a, randomUUID(), "email", order({ occurredOn: null, lines: [{ name: "Desk lamp" }] })),
      drafts.create(a, randomUUID(), "email", order({ merchant: "EXAMPLE SHOP", orderNumber: "ab 1234", occurredOn: null, lines: [{ name: "desk lamp" }] })),
    ]);
    expect(messages.map(message => message.outcome).sort()).toEqual(["created", "unchanged"]);
    const filled = await drafts.create(a, randomUUID(), "email", order());
    expect(filled).toMatchObject({ outcome: "merged", draft: { id: messages[0].draft.id, revision: 2, occurredOn: "2026-10-18" } });
    expect(filled.draft.lines).toMatchObject([{ name: expect.stringMatching(/desk lamp/i), amountMinor: 4500, suggestedCategoryId: categoryA }, { name: "Light bulbs" }, { name: "Gift wrap" }]);
    const later = await drafts.create(a, randomUUID(), "email", order({ occurredOn: "2026-10-25", lines: [{ name: "Desk lamp", amountMinor: 1 }] }));
    expect(later).toMatchObject({ outcome: "unchanged", draft: { revision: 2, occurredOn: "2026-10-18", lines: [{ amountMinor: 4500 }, {}, {}] } });
    // Repeated names are separate purchases, not repeats of one line.
    const twins = await create(order({ orderNumber: "TWINS", lines: [{ name: "Mug", amountMinor: 800 }, { name: "Mug" }] }));
    expect(await create(order({ orderNumber: "TWINS", lines: [{ name: "Mug", amountMinor: 800 }, { name: "Mug", amountMinor: 900 }] }))).toMatchObject({ id: twins.id, lines: [{ amountMinor: 800 }, { amountMinor: 900 }] });
    // Amounts in a different currency stay missing instead of being relabeled.
    const mixed = await create(order({ orderNumber: "FX", lines: [{ name: "Book" }] }));
    expect(await create(order({ orderNumber: "FX", currency: "EUR", lines: [{ name: "Book", amountMinor: 1000 }] }))).toMatchObject({ id: mixed.id, currency: "USD", lines: [{ amountMinor: null }] });
  });
  it("does not match orders without both a store and an order number", async () => {
    for (const change of [{ orderNumber: null }, { orderNumber: null }, { merchant: null }, { merchant: null }, { orderNumber: "###" }, { orderNumber: "###" }]) await create(order(change));
    await create(order({ merchant: "Another shop" })); await create(order());
    expect((await drafts.list(a, 12, 0)).total).toBe(8);
  });
  it("replaces pending lines once, preserves order identity, and invalidates the old review", async () => {
    const original = await create(order({ listedTotalMinor: 5700 })), key = randomUUID();
    const input = draftReplacementInput.parse({ revision: 1, lines: [
      { name: "Lamp and bulbs", amountMinor: 5400, suggestedCategoryId: categoryA }, { name: "Gift wrap", amountMinor: 300 },
    ] });
    const results = await Promise.all([1, 2].map(() => drafts.replace(a, original.id, key, input)));
    expect(results.map(result => result.replayed).sort()).toEqual([false, true]);
    const corrected = results[0].draft;
    expect(results[1].draft).toEqual(corrected);
    expect(corrected).toEqual({ ...original, revision: 2, lines: input.lines.map(line => ({ id: expect.any(String), ...line })) });
    expect(await drafts.replace(a, original.id, key, input)).toEqual({ replayed: true, draft: corrected });
    await expect(drafts.replace(a, original.id, key, { ...input, occurredOn: null })).rejects.toMatchObject({ status: 409 });
    await expect(drafts.create(a, key, "mcp", order())).rejects.toMatchObject({ status: 409 });
    await expect(drafts.replace(a, original.id, randomUUID(), input)).rejects.toMatchObject({ status: 409 });
    await expect(drafts.approve(a, original.id, randomUUID(), approval(original))).rejects.toMatchObject({ status: 409 });
    expect((await drafts.list(a, 12, 0)).data).toEqual([corrected]);
    expect(await recorded()).toEqual({ items: 0, transactions: 0 });
    const changed = await drafts.replace(a, original.id, randomUUID(), { ...input, revision: 2, currency: "EUR", occurredOn: null });
    expect(changed.draft).toMatchObject({ revision: 3, currency: "EUR", listedTotalMinor: null, occurredOn: null });
    await drafts.dismiss(a, original.id, randomUUID(), 3);
    await expect(drafts.replace(a, original.id, randomUUID(), { ...input, revision: 4 })).rejects.toMatchObject({ status: 409 });
    expect(await withUser(connection.db, a, tx => tx.delete(purchaseDraftLines).returning())).toEqual([]);
  });
  it("rolls back failed line replacements and scopes edits and retries by account", async () => {
    const original = await create(), other = await create(order({ lines: [{ name: "Other" }] }), b), key = randomUUID();
    const input = draftReplacementInput.parse({ revision: 1, lines: [{ name: "New line" }] });
    await expect(drafts.replace(b, original.id, key, input)).rejects.toMatchObject({ status: 404 });
    await expect(drafts.replace(a, original.id, key, { ...input, lines: [{ ...input.lines[0], suggestedCategoryId: categoryB }] })).rejects.toMatchObject({ status: 422 });
    // Force a database constraint failure after the old lines have been removed.
    await expect(drafts.replace(a, original.id, key, { ...input, lines: [{ ...input.lines[0], amountMinor: -1 }] })).rejects.toBeDefined();
    expect((await drafts.list(a, 12, 0)).data).toEqual([original]);
    expect(await withUser(connection.db, b, tx => tx.delete(purchaseDraftLines).where(eq(purchaseDraftLines.draftId, original.id)).returning())).toEqual([]);
    expect(await drafts.replace(a, original.id, key, input)).toMatchObject({ replayed: false, draft: { id: original.id } });
    expect(await drafts.replace(b, other.id, key, input)).toMatchObject({ replayed: false, draft: { id: other.id } });
  });
  it("approves each line once through the purchase and expense models", async () => {
    const draft = await create();
    const key = randomUUID(), input = approval(draft);
    const results = await Promise.all([drafts.approve(a, draft.id, key, input), drafts.approve(a, draft.id, key, input)]);
    expect(results.map(result => result.replayed).sort()).toEqual([false, true]);
    expect(results[0]).toMatchObject({ draftId: draft.id, itemIds: [expect.any(String)], transactionIds: [expect.any(String), expect.any(String)], skipped: 1 });
    expect(results[1].transactionIds).toEqual(results[0].transactionIds);
    const history = await inventory.transactionHistory(a, { from: "2026-10-01", to: "2026-10-31", limit: 10, offset: 0 });
    expect(history.total).toBe(2);
    expect(history.data).toEqual(expect.arrayContaining([
      expect.objectContaining({ itemName: "Desk lamp", amountMinor: 4500, merchant: "Example Shop", note: "Order #AB-1234" }),
      expect.objectContaining({ itemId: null, name: "Light bulbs", amountMinor: 900 }),
    ]));
    expect(await recorded()).toEqual({ items: 1, transactions: 2 });
    expect((await drafts.list(a, 12, 0)).total).toBe(0);
    await expect(drafts.approve(a, draft.id, randomUUID(), input)).rejects.toMatchObject({ status: 409 });
    await expect(drafts.approve(a, draft.id, key, approval(draft, { merchant: "Changed" }))).rejects.toMatchObject({ status: 409 });
    await expect(drafts.dismiss(a, draft.id, key, draft.revision)).rejects.toMatchObject({ status: 409 });
    // A delivery email arriving afterwards must not bring the order back.
    expect(await drafts.create(a, randomUUID(), "email", order())).toMatchObject({ outcome: "already_reviewed", draft: { id: draft.id, status: "approved" } });
    expect((await drafts.list(a, 12, 0)).total).toBe(0);
  });
  it("records one result when two separate approvals race", async () => {
    const draft = await create();
    const results = await Promise.allSettled([drafts.approve(a, draft.id, randomUUID(), approval(draft)), drafts.approve(a, draft.id, randomUUID(), approval(draft)), drafts.dismiss(a, draft.id, randomUUID(), draft.revision)]);
    expect(results.filter(result => result.status === "fulfilled")).toHaveLength(1);
    expect([0, 2]).toContain((await recorded()).transactions);
  });
  it("rolls the whole approval back and lets the same key retry", async () => {
    const draft = await create(), key = randomUUID();
    const archived = (await inventory.categories(a))[1].id;
    await withUser(connection.db, a, tx => tx.update(categories).set({ archivedAt: new Date().toISOString() }).where(eq(categories.id, archived)));
    const good = approval(draft);
    const expense = good.lines[1];
    if (expense.action === "skip") throw new Error("Unexpected fixture.");
    for (const change of [
      { lines: [good.lines[0], { ...expense, categoryId: archived }, good.lines[2]] },
      { lines: [good.lines[0], { ...expense, categoryId: categoryB }, good.lines[2]] },
      { lines: good.lines.slice(0, 2) },
      { lines: [...good.lines.slice(0, 2), { action: "skip", lineId: randomUUID() }] },
      { currency: "EUR" },
    ]) await expect(drafts.approve(a, draft.id, key, approval(draft, change))).rejects.toMatchObject({ status: 422 });
    expect(await recorded()).toEqual({ items: 0, transactions: 0 });
    expect(await withUser(connection.db, a, tx => tx.select().from(operations).where(eq(operations.idempotencyKey, key)))).toEqual([]);
    expect(await drafts.approve(a, draft.id, key, good)).toMatchObject({ replayed: false });
    expect(await recorded()).toEqual({ items: 1, transactions: 2 });
  });
  it("rejects an approval when another message changed the draft", async () => {
    const draft = await create(order({ lines: [{ name: "Desk lamp", amountMinor: 4500 }] }));
    await create();
    const line = { action: "item", lineId: draft.lines[0].id, name: "Desk lamp", categoryId: categoryA, amountMinor: 4500 };
    await expect(drafts.approve(a, draft.id, randomUUID(), approval({ ...draft, lines: [draft.lines[0], draft.lines[0], draft.lines[0]] }, { lines: [line] }))).rejects.toMatchObject({ status: 409 });
    await expect(drafts.dismiss(a, draft.id, randomUUID(), draft.revision)).rejects.toMatchObject({ status: 409 });
    expect(await recorded()).toEqual({ items: 0, transactions: 0 });
  });
  it("binds chat approval to an account and refuses a stale preview after an email merge", async () => {
    const draft = await create(), key = randomUUID();
    const review = previewInput.parse({ draftId: draft.id, revision: draft.revision, actions: ["item", "skip", "skip"] });
    const prepare = () => preview(connection.db, a, key, review);
    await expect(preview(connection.db, a, key, { ...review, actions: ["item"] })).rejects.toMatchObject({ status: 422 });
    const results = await Promise.all([prepare(), prepare()]);
    expect(results.map(result => result.replayed).sort()).toEqual([false, true]);
    expect(await prepare()).toMatchObject({ replayed: true, previewId: key, summary: { totalMinor: 4500, skippedNames: ["Light bulbs", "Gift wrap"] } });
    await expect(preview(connection.db, a, key, { ...review, actions: ["expense", "skip", "skip"] })).rejects.toMatchObject({ status: 409 });
    await expect(drafts.create(a, key, "mcp", order())).rejects.toMatchObject({ status: 409 });
    await expect(approvePreview(connection.db, b, key)).rejects.toMatchObject({ status: 404 });
    await create(order({ lines: [{ name: "Shipping", amountMinor: 500 }] }));
    await expect(approvePreview(connection.db, a, key)).rejects.toMatchObject({ status: 409 });
    expect(await recorded()).toEqual({ items: 0, transactions: 0 });
  });
  it("does not turn incomplete or foreign draft amounts into account spending", async () => {
    const draft = await create(order({ currency: "EUR" }));
    await expect(preview(connection.db, a, randomUUID(), { draftId: draft.id, revision: 1, actions: ["item", "skip", "skip"] }))
      .rejects.toMatchObject({ status: 422 });
    const missing = await create(order({ orderNumber: "missing", occurredOn: null }));
    await expect(preview(connection.db, a, randomUUID(), { draftId: missing.id, revision: 1, actions: ["item", "skip", "skip"] }))
      .rejects.toMatchObject({ status: 422 });
    expect(await recorded()).toEqual({ items: 0, transactions: 0 });
  });
  it("accepts lines the source missed", async () => {
    const draft = await create(order({ lines: [] }));
    await drafts.approve(a, draft.id, randomUUID(), approval({ ...draft, lines: [{ id: randomUUID() }, { id: randomUUID() }, { id: randomUUID() }] as PurchaseDraft["lines"] }, {
      lines: [{ action: "expense", lineId: null, name: "Typed in", categoryId: categoryA, amountMinor: 250 }],
    }));
    expect(await recorded()).toEqual({ items: 0, transactions: 1 });
  });
  it("dismisses without recording anything and ignores later messages", async () => {
    const draft = await create(), key = randomUUID();
    expect(await drafts.dismiss(a, draft.id, key, draft.revision)).toEqual({ draftId: draft.id, replayed: false });
    expect(await drafts.dismiss(a, draft.id, key, draft.revision)).toEqual({ draftId: draft.id, replayed: true });
    await expect(drafts.dismiss(a, draft.id, key, draft.revision + 1)).rejects.toMatchObject({ status: 409 });
    expect(await drafts.create(a, randomUUID(), "email", order())).toMatchObject({ outcome: "already_reviewed" });
    expect(await recorded()).toEqual({ items: 0, transactions: 0 });
  });
  it("isolates drafts, keys, and order matching by account", async () => {
    const key = randomUUID();
    const mine = await drafts.create(a, key, "email", order());
    const theirs = await drafts.create(b, key, "email", order({ lines: [{ name: "Other", amountMinor: 100, suggestedCategoryId: categoryB }] }));
    expect(theirs).toMatchObject({ replayed: false, outcome: "created" });
    expect(theirs.draft.id).not.toBe(mine.draft.id);
    expect((await drafts.list(b, 12, 0)).data.map(draft => draft.id)).toEqual([theirs.draft.id]);
    await expect(drafts.approve(b, mine.draft.id, randomUUID(), approval(mine.draft))).rejects.toMatchObject({ status: 404 });
    await expect(drafts.dismiss(b, mine.draft.id, randomUUID(), 1)).rejects.toMatchObject({ status: 404 });
    await expect(drafts.create(b, randomUUID(), "email", order({ orderNumber: "Z9" }))).rejects.toMatchObject({ status: 422 });
    // RLS and composite keys hold even without the service's owner filters.
    expect(await connection.db.select().from(purchaseDrafts)).toEqual([]);
    expect(await withUser(connection.db, b, tx => tx.select().from(purchaseDraftLines))).toHaveLength(1);
    await expect(withUser(connection.db, b, tx => tx.insert(purchaseDraftLines).values({ userId: b, draftId: mine.draft.id, position: 50, name: "Intruder" }))).rejects.toBeDefined();
    await expect(withUser(connection.db, b, tx => tx.insert(purchaseDrafts).values({ userId: a, source: "email", merchant: "Intruder" }))).rejects.toBeDefined();
    await expect(withUser(connection.db, a, tx => tx.delete(purchaseDrafts))).rejects.toBeDefined();
  });
  it("serves the review flow over HTTP and labels browser entries as manual", async () => {
    const api = createApi({ verifyToken: async () => a, service: () => inventory, drafts: () => drafts });
    const post = (path: string, body: unknown, key = randomUUID()) => api.request(`/api${path}`, { method: "POST", headers: { Authorization: "Bearer test", "Content-Type": "application/json", "Idempotency-Key": key }, body: JSON.stringify(body) });
    const key = randomUUID(), created = await post("/drafts", order(), key);
    expect(created.status).toBe(201);
    const { draft } = await created.json();
    expect(draft.source).toBe("manual");
    expect((await post("/drafts", order(), key)).status).toBe(200);
    expect((await post("/drafts", order())).status).toBe(200);
    expect(await (await api.request("/api/drafts", { headers: { Authorization: "Bearer test" } })).json()).toMatchObject({ total: 1 });
    const approveKey = randomUUID();
    expect((await post(`/drafts/${draft.id}/approve`, approval(draft), approveKey)).status).toBe(201);
    expect((await post(`/drafts/${draft.id}/approve`, approval(draft), approveKey)).status).toBe(200);
    expect((await post(`/drafts/${draft.id}/dismiss`, { revision: 1 })).status).toBe(409);
  });
});
