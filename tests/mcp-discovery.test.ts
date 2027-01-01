import { randomUUID } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { config } from "dotenv";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { categories, transactions } from "../src/server/db/schema";
import { createDatabase, withUser, type Database } from "../src/server/db/client";
import { registerDiscovery } from "../src/server/mcp/discovery";
import { createInventoryService } from "../src/server/services/inventory";

async function connect(db: Database, userId: string) {
  const server = new McpServer({ name: "inventory", version: "1" });
  registerDiscovery(server, db, userId, async run => ({
    content: [{ type: "text", text: JSON.stringify(await run()) }],
  }));
  const client = new Client({ name: "test", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  await client.connect(b);
  return client;
}

it("advertises five read-only tools and rejects invalid input before querying", async () => {
  const client = await connect({} as Database, randomUUID());
  try {
    const { tools } = await client.listTools();
    expect(tools.map(t => t.name).sort()).toEqual(["get_item", "get_spending_summary", "list_categories", "search_items", "search_spending"]);
    for (const tool of tools) {
      expect(tool.annotations).toMatchObject({ readOnlyHint: true, openWorldHint: false });
      expect(tool.inputSchema.additionalProperties).toBe(false);
    }
    for (const [name, args] of [
      ["search_items", { userId: randomUUID() }], ["get_item", { itemId: "bad" }],
      ["list_categories", { limit: 26 }], ["search_spending", { offset: "1" }],
      ["search_spending", { from: "2026-02-29" }], ["search_items", { minAmountMinor: 10, maxAmountMinor: 9 }],
      ["get_spending_summary", { limit: 1 }], ["get_spending_summary", { from: "2026-02-01", to: "2026-01-01" }],
    ] as const) {
      const result = await client.callTool({ name, arguments: args });
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result.content)).toMatch(/invalid arguments/i);
    }
  } finally { await client.close(); }
});

config({ path: ".env.test.local", override: true, quiet: true });
const enabled = !!process.env.DATABASE_ADMIN_URL;
if (!enabled && process.env.REQUIRE_DATABASE_TESTS === "1") throw new Error("Local database required.");
describe.skipIf(!enabled)("discovery over MCP and local Postgres", () => {
  const owner = randomUUID(), other = randomUUID();
  let admin: ReturnType<typeof postgres>, connection: ReturnType<typeof createDatabase>, client: Client;
  let categoryId: string, otherCategory: string, itemId: string, otherItem: string;
  beforeAll(async () => {
    const urls = [new URL(process.env.DATABASE_ADMIN_URL!), new URL(process.env.DATABASE_URL!)];
    if (!urls.every(url => ["localhost", "127.0.0.1"].includes(url.hostname))) throw new Error("Local databases only.");
    admin = postgres(urls[0].href, { max: 1, onnotice: () => {} });
    connection = createDatabase(urls[1].href);
    const service = createInventoryService(connection.db);
    await admin`insert into auth.users(id) values (${owner}), (${other})`;
    for (const id of [owner, other]) await service.bootstrap(id, { currency: "USD", timezone: "UTC" });
    categoryId = (await service.categories(owner))[0].id;
    otherCategory = (await service.categories(other))[0].id;
    const purchase = { categoryId, name: "Desk lamp", amountMinor: 1234, currency: "USD" as const,
      merchant: "100% Lighting", occurredOn: "2026-10-01", note: null };
    itemId = (await service.purchase(owner, randomUUID(), purchase)).item.id;
    otherItem = (await service.purchase(other, randomUUID(), { ...purchase, categoryId: otherCategory })).item.id;
    await service.expense(owner, randomUUID(), { ...purchase, name: "Delivery", amountMinor: 99 });
    await service.expense(owner, randomUUID(), { ...purchase, name: "Excluded", merchant: "1000 Lighting" });
    client = await connect(connection.db, owner);
  });
  afterAll(async () => {
    await client?.close();
    await connection?.close();
    if (admin) {
      await admin`delete from auth.users where id in (${owner}, ${other})`;
      await admin.end();
    }
  });

  async function read(name: string, args: Record<string, unknown>) {
    const result = await client.callTool({ name, arguments: args });
    expect(result.isError, JSON.stringify(result.content)).not.toBe(true);
    const [block] = result.content as { text: string }[];
    expect(block.text).not.toContain(owner);
    return JSON.parse(block.text);
  }

  it("isolates active categories, search, item details and linked expenses", async () => {
    const page = await read("list_categories", {});
    expect(page.data).toContainEqual({ id: categoryId, name: expect.any(String) });
    expect(JSON.stringify(page)).not.toContain(otherCategory);
    expect(await read("search_items", { q: "LAMP" })).toMatchObject({ total: 1, data: [{ id: itemId }] });
    expect(await read("get_item", { itemId })).toMatchObject({ item: { id: itemId, recordedCostMinor: "1234" } });
    const missing = await client.callTool({ name: "get_item", arguments: { itemId: otherItem } });
    expect(missing.isError).toBe(true);
    expect(JSON.stringify(missing.content)).toContain("could not be found");
    expect(await read("search_spending", { itemId: otherItem })).toMatchObject({ total: 0, data: [] });
    expect(await read("get_spending_summary", { categoryId: otherCategory })).toMatchObject({ total: 0, grossSpendingMinor: "0", breakdown: [] });
  });

  it("uses identical literal and inclusive filters for paged expenses and exact whole-set totals", async () => {
    const filters = { q: "%", merchant: "LIGHT", from: "2026-10-01", to: "2026-10-01", minAmountMinor: 99, maxAmountMinor: 1234 };
    const first = await read("search_spending", { ...filters, limit: 1 });
    const second = await read("search_spending", { ...filters, limit: 1, offset: 1 });
    expect(first.total).toBe(2);
    expect([...first.data, ...second.data]).toEqual(expect.arrayContaining([
      expect.objectContaining({ itemId, itemName: "Desk lamp" }), expect.objectContaining({ itemId: null, name: "Delivery" }),
    ]));
    expect(await read("get_spending_summary", filters)).toMatchObject({ currency: "USD", total: 2,
      grossSpendingMinor: "1333", breakdown: [{ categoryId, amountMinor: "1333" }], breakdownTruncated: false });
  });

  it("bounds category output without dropping spending from the total", async () => {
    await withUser(connection.db, owner, async tx => {
      const created = await tx.insert(categories).values(Array.from({ length: 26 }, (_, i) =>
        ({ userId: owner, name: `Supplies ${i}` }))).returning({ id: categories.id });
      await tx.insert(transactions).values(created.map(({ id }, i) => ({
        userId: owner, categoryId: id, name: "Supplies", amountMinor: i + 1, currency: "USD", occurredOn: "2026-11-01",
      })));
    });
    const summary = await read("get_spending_summary", { from: "2026-11-01" });
    expect(summary).toMatchObject({ total: 26, grossSpendingMinor: "351", breakdownTruncated: true });
    expect(summary.breakdown).toHaveLength(25);
    expect(summary.breakdown[0].amountMinor).toBe("26");
  });
});
