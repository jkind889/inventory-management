import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { and, count, desc, eq, gte, isNull, lte, or, sql, type Column } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import { validFilterRange } from "../../shared/collection-tools";
import { calendarDate, collectionInput } from "../../shared/contracts";
import { MAX_ITEM_TAGS } from "../../shared/tags";
import { withUser, type Database, type UserTransaction } from "../db/client";
import { categories, items, profiles, transactions } from "../db/schema";
import { createInventoryService } from "../services/inventory";
import { selectedTags } from "../services/tags";

const annotations = { readOnlyHint: true, openWorldHint: false };
const page = {
  limit: z.number().int().min(1).max(25).default(10),
  offset: z.number().int().min(0).max(2147483647).default(0),
};
const amount = z.number().int().min(0).max(999999999999).optional();
const text = z.string().trim().min(1).max(200).regex(/^[^\0]+$/);
const filters = {
  q: text.optional(), categoryId: z.uuid().optional(),
  from: calendarDate.optional(), to: calendarDate.optional(),
  minAmountMinor: amount, maxAmountMinor: amount,
};
const spending = { ...filters, itemId: z.uuid().optional(), merchant: text.optional() };
const spendingInput = z.strictObject(spending).refine(validFilterRange, "Check date and amount ranges.");
const itemInput = z.strictObject({
  ...filters, ...page, q: collectionInput.shape.q.refine(value => !value.includes("\0")),
  state: collectionInput.shape.state, sort: collectionInput.shape.sort,
  tagId: z.array(z.uuid()).max(MAX_ITEM_TAGS).optional(),
}).refine(validFilterRange, "Check date and amount ranges.");

async function currency(tx: UserTransaction, userId: string) {
  const [profile] = await tx.select({ currency: profiles.currency }).from(profiles).where(eq(profiles.userId, userId));
  if (!profile) throw new HTTPException(409, { message: "Set up your profile first." });
  return profile.currency;
}

function contains(column: Column, value: string) {
  return sql`strpos(lower(${column}), lower(${value})) > 0`;
}

// Both reads use the same filtered rows. Keep standalone expenses and historical item links.
function expenses(tx: UserTransaction, userId: string, input: z.infer<typeof spendingInput>) {
  const { q, categoryId, itemId, merchant, from, to, minAmountMinor, maxAmountMinor } = input;
  return tx.select({
    id: transactions.id, name: transactions.name, itemId: transactions.itemId, itemName: sql<string | null>`${items.name}`.as("item_name"),
    categoryId: transactions.categoryId, categoryName: sql<string>`${categories.name}`.as("category_name"), occurredOn: transactions.occurredOn,
    merchant: transactions.merchant, note: transactions.note, amountMinor: transactions.amountMinor,
    currency: transactions.currency,
  }).from(transactions)
    .leftJoin(items, and(eq(items.userId, userId), eq(items.id, transactions.itemId)))
    .innerJoin(categories, and(eq(categories.userId, userId), eq(categories.id, transactions.categoryId)))
    .where(and(eq(transactions.userId, userId),
      categoryId ? eq(transactions.categoryId, categoryId) : undefined, itemId ? eq(transactions.itemId, itemId) : undefined,
      merchant ? contains(transactions.merchant, merchant) : undefined,
      q ? or(contains(transactions.name, q), contains(items.name, q), contains(transactions.merchant, q),
        contains(transactions.note, q), contains(categories.name, q)) : undefined,
      from ? gte(transactions.occurredOn, from) : undefined, to ? lte(transactions.occurredOn, to) : undefined,
      minAmountMinor !== undefined ? gte(transactions.amountMinor, minAmountMinor) : undefined,
      maxAmountMinor !== undefined ? lte(transactions.amountMinor, maxAmountMinor) : undefined,
    )).as("expenses");
}

export function registerDiscovery(server: McpServer, db: Database, userId: string,
  respond: (run: () => Promise<unknown>) => Promise<{ content: { type: "text"; text: string }[]; isError?: boolean }>) {
  const inventory = createInventoryService(db);
  server.registerTool("search_items", {
    description: "Search unarchived items by text (including tags, notes and merchants), acquisition date and recorded cost. Defaults to owned. Use state all to include wishlist and former possessions. Page with offset.",
    inputSchema: itemInput, annotations,
  }, input => respond(async () => {
    const result = await inventory.collection(userId, input);
    return { ...result, currency: await withUser(db, userId, tx => currency(tx, userId)),
      data: result.data.map(({ id, name, categoryId, state, acquiredOn, tags, recordedCostMinor, targetAmountMinor }) =>
        ({ id, name, categoryId, state, acquiredOn, tags, recordedCostMinor, targetAmountMinor })) };
  }));

  server.registerTool("get_item", {
    description: "Look up one unarchived item and its total recorded cost. Use search_spending with itemId for individual purchases.",
    inputSchema: z.strictObject({ itemId: z.uuid() }), annotations,
  }, ({ itemId }) => respond(() => withUser(db, userId, async tx => {
    const [item] = await tx.select({
      id: items.id, name: items.name, description: items.description, state: items.state, tags: selectedTags,
      categoryId: items.categoryId, categoryName: categories.name, acquiredOn: items.acquiredOn,
      condition: items.condition, productUrl: items.productUrl, targetAmountMinor: items.targetAmountMinor,
      priority: items.priority, recordedCostMinor: sql<string | null>`sum(${transactions.amountMinor})::text`,
    }).from(items).innerJoin(categories, and(eq(categories.id, items.categoryId), eq(categories.userId, userId)))
      .leftJoin(transactions, and(eq(transactions.userId, userId), eq(transactions.itemId, items.id)))
      .where(and(eq(items.userId, userId), eq(items.id, itemId), isNull(items.archivedAt)))
      .groupBy(items.id, categories.name);
    if (!item) throw new HTTPException(404, { message: "This item could not be found." });
    return { item, currency: await currency(tx, userId) };
  })));

  server.registerTool("list_categories", {
    description: "List active category IDs and names with account currency. Page with offset.",
    inputSchema: z.strictObject(page), annotations,
  }, ({ limit, offset }) => respond(() => withUser(db, userId, async tx => {
    const where = and(eq(categories.userId, userId), isNull(categories.archivedAt));
    const data = await tx.select({ id: categories.id, name: categories.name }).from(categories)
      .where(where).orderBy(categories.name, categories.id).limit(limit).offset(offset);
    const [row] = await tx.select({ total: count() }).from(categories).where(where);
    return { data, ...row, limit, offset, currency: await currency(tx, userId) };
  })));

  server.registerTool("search_spending", {
    description: "Search recorded expenses including standalone purchases. Match text in names, categories, merchants and notes. Inclusive transaction dates and minor unit amounts. Newest first, page with offset.",
    inputSchema: z.strictObject({ ...spending, ...page }).refine(validFilterRange, "Check date and amount ranges."), annotations,
  }, input => respond(() => withUser(db, userId, async tx => {
    const { limit, offset } = input;
    const rows = expenses(tx, userId, input);
    const data = await tx.select().from(rows).orderBy(desc(rows.occurredOn), rows.id).limit(limit).offset(offset);
    const [row] = await tx.select({ total: count() }).from(rows);
    return { data, ...row, limit, offset };
  })));

  server.registerTool("get_spending_summary", {
    description: "Count and sum all matching expenses using search_spending filters, across all pages. Integer minor unit strings. Includes the top 25 categories by spend.",
    inputSchema: spendingInput, annotations,
  }, input => respond(() => withUser(db, userId, async tx => {
    const rows = expenses(tx, userId, input);
    const sum = sql`sum(${rows.amountMinor})`;
    const [totals] = await tx.select({ total: count(), grossSpendingMinor: sql<string>`coalesce(${sum}, 0)::text` }).from(rows);
    const breakdown = await tx.select({ categoryId: rows.categoryId, categoryName: rows.categoryName,
      amountMinor: sql<string>`${sum}::text` }).from(rows).groupBy(rows.categoryId, rows.categoryName)
      .orderBy(desc(sum), rows.categoryId).limit(26);
    return { ...totals, currency: await currency(tx, userId), from: input.from ?? null, to: input.to ?? null,
      breakdown: breakdown.slice(0, 25), breakdownTruncated: breakdown.length > 25 };
  })));
}
