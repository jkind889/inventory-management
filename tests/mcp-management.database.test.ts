import { randomUUID } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { config } from "dotenv";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { createDatabase, withUser } from "../src/server/db/client";
import { managementChanges, managementForSession, registerManagementReads } from "../src/server/mcp/management";
import { createInventoryService } from "../src/server/services/inventory";
import { createSubscriptionService } from "../src/server/services/subscriptions";

config({ path: ".env.test.local", override: true, quiet: true });
const enabled = !!process.env.DATABASE_ADMIN_URL;
if (!enabled && process.env.REQUIRE_DATABASE_TESTS === "1") throw new Error("Local database tests are required.");
const tool = (name: string) => managementChanges.find(entry => entry.name === name)!;
const schedule = { amountMinor: 800, intervalUnit: "month", billingAnchorOn: "2027-01-31",
  nextPeriod: 0, reminderDays: 3, emailEnabled: false, serviceUrl: null };

it("publishes strict JSON schemas without delete, archive or email consent controls", () => {
  for (const entry of managementChanges) expect(z.toJSONSchema(entry.schema)).toMatchObject({ type: "object", additionalProperties: false });
  const itemId = randomUUID();
  for (const changes of [{}, { archived: true }, { archivedAt: null }, { name: "A", categoryId: randomUUID() }]) {
    expect(tool("update_item").schema.safeParse({ itemId, changes }).success).toBe(false);
  }
  expect(tool("manage_tags").schema.safeParse({ itemId, tags: ["one", " ONE "] }).success).toBe(false);
  expect(tool("manage_subscriptions").schema.safeParse({ change: { action: "delete", subscriptionId: randomUUID() } }).success).toBe(false);
  expect(tool("create_reminder").schema.safeParse({ subscription: { itemId, schedule: { ...schedule, reminderDays: null } } }).success).toBe(false);
  expect(tool("create_reminder").schema.safeParse({ subscription: { itemId, schedule, preferences: { enabled: true } } }).success).toBe(false);
});

describe.skipIf(!enabled)("MCP management approvals", () => {
  let admin: ReturnType<typeof postgres>, connection: ReturnType<typeof createDatabase>;
  let inventory: ReturnType<typeof createInventoryService>, subscriptions: ReturnType<typeof createSubscriptionService>;
  const user = randomUUID(), other = randomUUID();
  let categoryId: string, destination: string, foreign: string;
  beforeAll(async () => {
    for (const url of [process.env.DATABASE_ADMIN_URL!, process.env.DATABASE_URL!]) {
      if (!["127.0.0.1", "localhost"].includes(new URL(url).hostname)) throw new Error("Local database only.");
    }
    admin = postgres(process.env.DATABASE_ADMIN_URL!, { max: 1, onnotice: () => {} });
    connection = createDatabase(process.env.DATABASE_URL!);
    inventory = createInventoryService(connection.db);
    subscriptions = createSubscriptionService(connection.db);
    await admin`insert into auth.users(id,is_anonymous) values (${user},false),(${other},false)`;
    for (const id of [user, other]) await inventory.bootstrap(id, { currency: "USD", timezone: "UTC" });
    [categoryId, destination] = (await inventory.categories(user)).map(row => row.id);
    foreign = (await inventory.categories(other))[0].id;
  });
  afterAll(async () => {
    if (admin) { await admin`delete from auth.users where id in (${user},${other})`; await admin.end(); }
    if (connection) await connection.close();
  });
  async function preview(name: string, input: unknown, account: string = user) {
    const entry = tool(name);
    const summary = await withUser(connection.db, account, tx => entry.preview(tx, account, input));
    const key = randomUUID();
    return { summary, key, apply: (requestKey: string = key) =>
      entry.apply(connection.db, account, requestKey, input, JSON.parse(JSON.stringify(summary))) };
  }
  const createItem = async () => (await inventory.existingItem(user, randomUUID(), {
    name: "Example", categoryId, description: null, acquiredOn: null,
  })).item.id;

  it("requires entry permission even when approving another session's new subscription item", async () => {
    const limited = managementForSession(false).find(change => change.name === "create_reminder")!;
    const input = { subscription: { name: "New membership", categoryId, schedule } };
    const summary = await withUser(connection.db, user, tx => tool("create_reminder").preview(tx, user, input));
    await expect(withUser(connection.db, user, tx => limited.preview(tx, user, input))).rejects.toMatchObject({ status: 403 });
    await expect(limited.apply(connection.db, user, randomUUID(), input, summary)).rejects.toMatchObject({ status: 403 });
  });

  it("isolates accounts and preserves original spending when moving an item", async () => {
    const { item } = await inventory.purchase(user, randomUUID(), { name: "Camera", categoryId, amountMinor: 300,
      currency: "USD", occurredOn: "2026-11-10", note: null, merchant: null });
    const input = { itemId: item.id, categoryId: destination };
    await expect(preview("move_item", input, other)).rejects.toMatchObject({ status: 404 });
    await expect(preview("move_item", { ...input, categoryId: foreign })).rejects.toMatchObject({ status: 422 });
    const move = await preview("move_item", input);
    expect(move.summary).toMatchObject({ before: { categoryId }, after: { categoryId: destination } });
    expect((await inventory.itemDetail(user, item.id)).item.categoryId).toBe(categoryId);
    await move.apply();
    const detail = await inventory.itemDetail(user, item.id);
    expect(detail.item.categoryId).toBe(destination);
    expect(detail.transactions).toMatchObject([{ categoryId, amountMinor: 300 }]);
  });

  it("serializes competing edits, rejects stale tags and leaves failed keys reusable", async () => {
    const itemId = await createItem();
    const tagInput = { itemId, tags: ["  Film ", "blue"] };
    const tags = await preview("manage_tags", tagInput);
    expect(tags.summary).toMatchObject({ before: { tags: [] }, after: { tags: ["blue", "film"] } });
    const edits = await Promise.all(["One", "Two"].map(name => preview("update_item", { itemId, changes: { name } })));
    const results = await Promise.allSettled(edits.map(edit => edit.apply()));
    expect(results.filter(result => result.status === "fulfilled")).toHaveLength(1);
    expect(results.find(result => result.status === "rejected")).toMatchObject({ reason: { status: 409 } });
    await expect(tags.apply()).rejects.toMatchObject({ status: 409 });
    expect((await inventory.itemDetail(user, itemId)).item.tags).toEqual([]);
    const refreshed = await preview("manage_tags", tagInput);
    expect(await refreshed.apply(tags.key)).toMatchObject({ replayed: false, tags: [{ name: "blue" }, { name: "film" }] });
    expect(await refreshed.apply(tags.key)).toMatchObject({ replayed: true });
    await expect(edits[0].apply(tags.key)).rejects.toMatchObject({ status: 409 });
  });

  it("checks the linked item at approval and replays concurrent creation without duplicating tracking", async () => {
    const itemId = await createItem();
    const input = { subscription: { itemId, schedule } };
    const stale = await preview("create_reminder", input);
    await inventory.editItem(user, itemId, randomUUID(), { name: "Renamed" });
    await expect(stale.apply()).rejects.toMatchObject({ status: 409 });
    expect(await subscriptions.forItem(user, itemId)).toBeNull();
    const reminder = await preview("create_reminder", input);
    const results = await Promise.all([reminder.apply(), reminder.apply()]);
    expect(results).toContainEqual(expect.objectContaining({ replayed: true }));
    expect(results).toContainEqual(expect.objectContaining({ replayed: false }));
    expect(await reminder.apply()).toMatchObject({ replayed: true });
    const subscriptionId = (await subscriptions.forItem(user, itemId))!.id;
    const advance = { action: "advance", subscriptionId, revision: 1, dueOn: "2027-01-31" };
    await expect(preview("manage_subscriptions", { change: advance }, other)).rejects.toMatchObject({ status: 404 });
    const next = await preview("manage_subscriptions", { change: advance });
    expect(next.summary).toMatchObject({ before: { nextDueOn: advance.dueOn }, after: { nextDueOn: "2027-02-28" } });
    const staleStop = await preview("manage_subscriptions", { change: { action: "stop", subscriptionId, revision: 1, endsOn: null } });
    await next.apply();
    await expect(staleStop.apply()).rejects.toMatchObject({ status: 409 });
    const edit = { action: "edit", subscriptionId, revision: 2, schedule };
    await expect(preview("manage_subscriptions", { change: edit })).rejects.toMatchObject({ status: 422 });
    const edited = await preview("manage_subscriptions", { change: { ...edit, schedule: { ...schedule, nextPeriod: 1, amountMinor: 900 } } });
    expect(await edited.apply()).toMatchObject({ subscription: { amountMinor: 900, revision: 3 } });
    const stop = await preview("manage_subscriptions", { change: { action: "stop", subscriptionId, revision: 3, endsOn: null } });
    expect(await stop.apply()).toMatchObject({ subscription: { status: "stopped" } });
    expect((await inventory.itemDetail(user, itemId)).transactions).toEqual([]);
  });

  it("scopes creation receipts by account and rejects changed content", async () => {
    const create = (name: string, categoryId: string, account: string) => preview("manage_subscriptions",
      { change: { action: "create", subscription: { name, categoryId, schedule } } }, account);
    const first = await create("Studio", categoryId, user);
    expect(first.summary).toMatchObject({ createsItem: true, before: null, after: { currency: "USD" } });
    await first.apply();
    await expect((await create("Changed", categoryId, user)).apply(first.key)).rejects.toMatchObject({ status: 409 });
    expect(await (await create("Studio", foreign, other)).apply(first.key)).toMatchObject({ replayed: false });
  });

  it("registers an automatic account-scoped read without exposing account settings", async () => {
    const server = new McpServer({ name: "inventory", version: "1" });
    const client = new Client({ name: "test", version: "1" });
    registerManagementReads(server, connection.db, user, async run => ({
      content: [{ type: "text", text: JSON.stringify(await run()) }],
    }));
    const [left, right] = InMemoryTransport.createLinkedPair();
    try {
      await server.connect(left);
      await client.connect(right);
      expect((await client.listTools()).tools).toMatchObject([{ name: "list_subscriptions", annotations: { readOnlyHint: true } }]);
      const result = await client.callTool({ name: "list_subscriptions", arguments: {} });
      const [{ text }] = z.array(z.object({ text: z.string() })).parse(result.content);
      const listed = JSON.parse(text);
      expect(listed.total).toBe((await subscriptions.list(user)).data.length);
      expect(listed).not.toHaveProperty("preferences");
      expect(text).not.toContain(other);
      expect(text).not.toContain(user);
      expect(text).not.toContain(foreign);
    } finally {
      await client.close();
      await server.close();
    }
  });
});
