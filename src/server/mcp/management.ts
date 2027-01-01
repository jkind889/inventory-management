import "server-only";
import { isDeepStrictEqual } from "node:util";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { and, eq, isNull } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import { itemChanges } from "../../shared/collection-tools";
import { renewalOn, subscriptionCreateInput, subscriptionEditInput, subscriptionAdvanceInput, subscriptionStopInput } from "../../shared/subscriptions";
import { MAX_ITEM_TAGS, tagNamesInput } from "../../shared/tags";
import type { Database, UserTransaction } from "../db/client";
import { categories, items, profiles, subscriptions } from "../db/schema";
import type { Change } from "./changes";
import type { CheckPreview } from "../services/collection-tools";
import { createInventoryService } from "../services/inventory";
import { checkRenewalDate, createSubscriptionService, scheduleValues } from "../services/subscriptions";
import { selectedTags } from "../services/tags";

type Summary = Record<string, unknown>;
function change<S extends z.ZodObject>(
  name: string, description: string, schema: S,
  describe: (tx: UserTransaction, userId: string, input: z.output<S>) => Promise<Summary>,
  write: (db: Database, userId: string, key: string, input: z.output<S>, check: CheckPreview) => Promise<unknown>,
) {
  return {
    name, description, schema,
    async preview(tx: UserTransaction, userId: string, input: unknown) {
      return describe(tx, userId, schema.parse(input));
    },
    async apply(db: Database, userId: string, key: string, input: unknown, summary: Summary) {
      const parsed = schema.parse(input);
      return write(db, userId, key, parsed, async tx => {
        // The service holds its writer locks here. JSONB can reorder object keys.
        if (!isDeepStrictEqual(await describe(tx, userId, parsed), summary)) {
          throw new HTTPException(409, { message: "The preview is stale. Preview again and ask for confirmation." });
        }
      });
    },
  };
}

async function category(tx: UserTransaction, userId: string, id: string) {
  const [row] = await tx.select({ categoryId: categories.id, categoryName: categories.name }).from(categories)
    .where(and(eq(categories.userId, userId), eq(categories.id, id), isNull(categories.archivedAt)));
  if (!row) throw new HTTPException(422, { message: "Choose an active category from your collection." });
  return row;
}

async function itemSnapshot(tx: UserTransaction, userId: string, itemId: string) {
  const [item] = await tx.select({
    itemId: items.id, name: items.name, state: items.state, acquiredOn: items.acquiredOn,
    description: items.description, categoryId: items.categoryId, updatedAt: items.updatedAt, tags: selectedTags,
  }).from(items).where(and(eq(items.id, itemId), eq(items.userId, userId), isNull(items.archivedAt)));
  if (!item) throw new HTTPException(404, { message: "Item not found." });
  return { ...item, ...await category(tx, userId, item.categoryId), tags: item.tags.map(tag => tag.name) };
}

function itemDiff({ updatedAt, ...before }: Awaited<ReturnType<typeof itemSnapshot>>, changes: Summary) {
  return { updatedAt, before, after: { ...before, ...changes } };
}

const { name, acquiredOn, description, state } = itemChanges.shape;
const update = change("update_item", "Preview changes to one item's details or ownership. Spending stays unchanged.",
  z.strictObject({ itemId: z.uuid(), changes: z.strictObject({ name, acquiredOn, description, state })
    .refine(fields => Object.values(fields).some(value => value !== undefined), "Choose a change.") }),
  async (tx, userId, { itemId, changes }) => {
    const before = await itemSnapshot(tx, userId, itemId);
    if (before.state === "wishlist" && changes.state) throw new HTTPException(422, { message: "Wishlist conversion is a separate action." });
    return itemDiff(before, changes);
  },
  (db, userId, key, { itemId, changes }, check) => createInventoryService(db).editItem(userId, itemId, key, changes, check));

const move = change("move_item", "Preview moving one item to an active category. Past spending categories stay unchanged.",
  z.strictObject({ itemId: z.uuid(), categoryId: z.uuid() }),
  async (tx, userId, { itemId, categoryId }) => {
    const before = await itemSnapshot(tx, userId, itemId);
    return itemDiff(before, await category(tx, userId, categoryId));
  },
  (db, userId, key, { itemId, categoryId }, check) => createInventoryService(db).editItem(userId, itemId, key, { categoryId }, check));

const tags = change("manage_tags", "Preview the complete replacement tag set for one item. Include tags to keep. Vocabulary entries remain available.",
  z.strictObject({ itemId: z.uuid(), tags: z.array(z.string()).max(MAX_ITEM_TAGS).refine(values => tagNamesInput.safeParse(values).success) }),
  async (tx, userId, { itemId, tags }) => {
    const before = await itemSnapshot(tx, userId, itemId);
    return itemDiff(before, { tags: tagNamesInput.parse(tags).sort() });
  },
  (db, userId, key, { itemId, tags }, check) => createInventoryService(db).setItemTags(userId, itemId, key, tags, check));

async function previewCreate(tx: UserTransaction, userId: string, input: z.infer<typeof subscriptionCreateInput>) {
  const [profile] = await tx.select({ currency: profiles.currency }).from(profiles).where(eq(profiles.userId, userId));
  if (!profile) throw new HTTPException(409, { message: "Set up your profile first." });
  const item = input.itemId ? await itemSnapshot(tx, userId, input.itemId)
    : { name: input.name!, state: "owned", ...await category(tx, userId, input.categoryId!) };
  if (item.state !== "owned") throw new HTTPException(422, { message: "Choose an owned item." });
  if (input.itemId) {
    const [existing] = await tx.select({ id: subscriptions.id }).from(subscriptions)
      .where(and(eq(subscriptions.userId, userId), eq(subscriptions.itemId, input.itemId)));
    if (existing) throw new HTTPException(409, { message: "This item already has tracking. Edit its schedule instead." });
  }
  return { createsItem: !input.itemId, item, before: null,
    after: { ...scheduleValues(input.schedule), currency: profile.currency, status: "active", endsOn: null } };
}

const reminder = change("create_reminder", "Preview a recurring subscription reminder for an owned item or a new item. Supply a non-null lead time. No charge or account email settings change.",
  z.strictObject({ subscription: subscriptionCreateInput.refine(value => value.schedule.reminderDays !== null) }),
  (tx, userId, { subscription }) => previewCreate(tx, userId, subscription),
  (db, userId, key, { subscription }, check) => createSubscriptionService(db).create(userId, key, subscription, check));

const subscriptionAction = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("create"), subscription: subscriptionCreateInput }),
  z.strictObject({ action: z.literal("edit"), subscriptionId: z.uuid(), ...subscriptionEditInput.shape }),
  z.strictObject({ action: z.literal("advance"), subscriptionId: z.uuid(), ...subscriptionAdvanceInput.shape }),
  z.strictObject({ action: z.literal("stop"), subscriptionId: z.uuid(), ...subscriptionStopInput.shape }),
]);

function subscriptionSnapshot(record: typeof subscriptions.$inferSelect) {
  const { id, amountMinor, currency, intervalUnit, billingAnchorOn, nextPeriod, nextDueOn, reminderDays,
    serviceUrl, emailEnabled, status, endsOn, revision } = record;
  return { id, amountMinor, currency, intervalUnit, billingAnchorOn, nextPeriod, nextDueOn,
    reminderDays, serviceUrl, emailEnabled, status, endsOn, revision };
}

const manage = change("manage_subscriptions", "Preview creating tracking, editing a full schedule, resolving one due date, or stopping local tracking. No provider cancellation or spending.",
  z.strictObject({ change: subscriptionAction }),
  async (tx, userId, { change }) => {
    if (change.action === "create") return previewCreate(tx, userId, change.subscription);
    const [record] = await tx.select().from(subscriptions)
      .where(and(eq(subscriptions.userId, userId), eq(subscriptions.id, change.subscriptionId)));
    if (!record) throw new HTTPException(404, { message: "Subscription not found." });
    if (record.revision !== change.revision || record.status === "stopped") {
      throw new HTTPException(409, { message: "Tracking changed or stopped. Refresh subscriptions." });
    }
    const item = await itemSnapshot(tx, userId, record.itemId);
    if (item.state !== "owned") throw new HTTPException(422, { message: "Choose an owned item." });
    const before = subscriptionSnapshot(record);
    const { id, billingAnchorOn, intervalUnit, nextDueOn, endsOn, revision } = before;
    const after = { ...before, revision: revision + 1 };
    switch (change.action) {
      case "edit":
        Object.assign(after, scheduleValues(change.schedule));
        await checkRenewalDate(tx, userId, id, after.nextDueOn);
        break;
      case "advance":
        if (change.dueOn !== nextDueOn || (endsOn && nextDueOn > endsOn)) {
          throw new HTTPException(409, { message: "Choose the current unresolved renewal." });
        }
        after.nextPeriod++;
        after.nextDueOn = renewalOn(billingAnchorOn, intervalUnit, after.nextPeriod);
        break;
      case "stop":
        after.status = change.endsOn ? "ending" : "stopped";
        after.endsOn = change.endsOn;
        break;
    }
    return { action: change.action, item, before, after };
  },
  (db, userId, key, { change }, check) => {
    const service = createSubscriptionService(db);
    switch (change.action) {
      case "create": return service.create(userId, key, change.subscription, check);
      case "edit": return service.edit(userId, key, change.subscriptionId, { revision: change.revision, schedule: change.schedule }, check);
      case "advance": return service.advance(userId, key, change.subscriptionId, { revision: change.revision, dueOn: change.dueOn }, check);
      case "stop": return service.stop(userId, key, change.subscriptionId, { revision: change.revision, endsOn: change.endsOn }, check);
    }
  });

export const managementChanges = [update, move, tags, reminder, manage];

export function registerManagementReads(server: McpServer, db: Database, userId: string,
  respond: (run: () => Promise<unknown>) => Promise<{ content: { type: "text"; text: string }[]; isError?: boolean }>) {
  server.registerTool("list_subscriptions", {
    description: "List renewal schedules, current revisions and due dates for owned items, ordered by renewal date.",
    inputSchema: z.strictObject({ offset: z.number().int().min(0).max(2147483647).default(0) }),
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, ({ offset }) => respond(async () => {
    const { data, today, attentionCount } = await createSubscriptionService(db).list(userId);
    const page = data.slice(offset, offset + 20).map(row => ({
      ...subscriptionSnapshot(row), itemId: row.itemId, name: row.name, categoryId: row.categoryId, state: row.state,
    }));
    return { today, attentionCount, total: data.length, offset, limit: 20, data: page };
  }));
}

// Subscription setup can also create an owned item. Check both when proposing
// and applying, since another session can finish a review for the same owner.
export function managementForSession(canCreateItems: boolean): Change[] {
  if (canCreateItems) return managementChanges;
  const check = (summary: Summary) => {
    if (summary.createsItem === true) throw new HTTPException(403, {
      message: "Choose an existing item or reconnect with permission to add items.",
    });
  };
  return managementChanges.map(change => ({
    ...change,
    async preview(tx, userId, input) {
      const summary = await change.preview(tx, userId, input);
      check(summary);
      return summary;
    },
    async apply(db, userId, key, input, summary) {
      check(summary);
      return change.apply(db, userId, key, input, summary);
    },
  }));
}
