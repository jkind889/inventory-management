import { and, asc, count, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import { withUser, type Database, type UserTransaction } from "../db/client";
import { categories, purchaseDraftLines, purchaseDrafts } from "../db/schema";
import { MAX_DRAFT_LINES, type DraftApproval, type DraftInput, type DraftOutcome, type DraftReplacement, type DraftSource, type PurchaseDraft } from "../../shared/drafts";
import { lockCollection } from "./collection-tools";
import { withIdempotency } from "./idempotency";
import { recordExpense, recordPurchase } from "./inventory";

type DraftRow = typeof purchaseDrafts.$inferSelect;
type LineRow = typeof purchaseDraftLines.$inferSelect;
function present(draft: DraftRow, lines: LineRow[]): PurchaseDraft {
  const { id, source, merchant, orderNumber, occurredOn, currency, listedTotalMinor, status, revision, createdAt } = draft;
  return { id, source, merchant, orderNumber, occurredOn, currency, listedTotalMinor, status, revision, createdAt,
    lines: lines.filter(line => line.draftId === id).map(({ id, name, amountMinor, suggestedCategoryId }) => ({ id, name, amountMinor, suggestedCategoryId })) };
}
export function linesOf(tx: UserTransaction, userId: string, draftIds: string[]) {
  return tx.select().from(purchaseDraftLines)
    .where(and(eq(purchaseDraftLines.userId, userId), inArray(purchaseDraftLines.draftId, draftIds)))
    .orderBy(asc(purchaseDraftLines.position));
}
async function checkSuggestions(tx: UserTransaction, userId: string, input: Pick<DraftInput, "lines">) {
  const ids = [...new Set(input.lines.flatMap(line => line.suggestedCategoryId ?? []))];
  if (!ids.length) return;
  const active = await tx.select({ id: categories.id }).from(categories)
    .where(and(eq(categories.userId, userId), inArray(categories.id, ids), isNull(categories.archivedAt)));
  if (active.length !== ids.length) throw new HTTPException(422, { message: "Suggest only active categories from this collection." });
}
// Use the same normalization as the table's generated keys.
export function matchingOrder(tx: UserTransaction, userId: string, input: DraftInput) {
  const key = (value: string | null) => sql`regexp_replace(lower(${value}::text), '[^[:alnum:]]', '', 'g')`;
  return tx.select().from(purchaseDrafts).where(and(eq(purchaseDrafts.userId, userId),
    sql`${purchaseDrafts.merchantKey} = ${key(input.merchant)}`, sql`${purchaseDrafts.orderKey} = ${key(input.orderNumber)}`));
}
export async function pendingDraft(tx: UserTransaction, userId: string, id: string, revision: number) {
  // The account lock serializes this with creations that could add lines.
  await lockCollection(tx, userId);
  const [draft] = await tx.select().from(purchaseDrafts).where(and(eq(purchaseDrafts.userId, userId), eq(purchaseDrafts.id, id)));
  if (!draft) throw new HTTPException(404, { message: "Draft not found." });
  if (draft.status !== "pending") throw new HTTPException(409, { message: "This draft was already reviewed." });
  if (draft.revision !== revision) throw new HTTPException(409, { message: "This draft changed since you opened it. Reload it and review the changes." });
  return draft;
}
// Fill gaps and add unseen lines. A later message never overwrites a known value.
async function merge(tx: UserTransaction, userId: string, draft: DraftRow, input: DraftInput) {
  const existing = await linesOf(tx, userId, [draft.id]);
  const unclaimed = [...existing];
  // Amounts in another currency are not comparable, so leave them missing.
  const comparable = !draft.currency || !input.currency || draft.currency === input.currency;
  const added: (typeof purchaseDraftLines.$inferInsert)[] = [];
  let changed = false;
  for (const line of input.lines) {
    const amountMinor = comparable ? line.amountMinor : null;
    const index = unclaimed.findIndex(row => line.name === null
      ? row.name === null && row.amountMinor === amountMinor
      : row.name?.toLowerCase() === line.name.toLowerCase());
    if (index < 0) {
      if (line.name === null && amountMinor === null) continue;
      added.push({ userId, draftId: draft.id, position: existing.length + added.length + 1, name: line.name, amountMinor, suggestedCategoryId: line.suggestedCategoryId });
      continue;
    }
    const [row] = unclaimed.splice(index, 1);
    const fill = {
      ...(row.amountMinor === null && amountMinor !== null ? { amountMinor } : {}),
      ...(row.suggestedCategoryId === null && line.suggestedCategoryId !== null ? { suggestedCategoryId: line.suggestedCategoryId } : {}),
    };
    if (!Object.keys(fill).length) continue;
    await tx.update(purchaseDraftLines).set(fill).where(and(eq(purchaseDraftLines.userId, userId), eq(purchaseDraftLines.id, row.id)));
    changed = true;
  }
  if (existing.length + added.length > MAX_DRAFT_LINES) throw new HTTPException(422, { message: `A draft can have up to ${MAX_DRAFT_LINES} lines.` });
  if (added.length) await tx.insert(purchaseDraftLines).values(added);
  const header = {
    ...(draft.occurredOn === null && input.occurredOn !== null ? { occurredOn: input.occurredOn } : {}),
    ...(draft.currency === null && input.currency !== null ? { currency: input.currency } : {}),
    ...(draft.listedTotalMinor === null && input.listedTotalMinor !== null && comparable ? { listedTotalMinor: input.listedTotalMinor } : {}),
  };
  if (!changed && !added.length && !Object.keys(header).length) return { draft, outcome: "unchanged" as const };
  const [updated] = await tx.update(purchaseDrafts).set({ ...header, revision: draft.revision + 1 })
    .where(and(eq(purchaseDrafts.userId, userId), eq(purchaseDrafts.id, draft.id))).returning();
  return { draft: updated, outcome: "merged" as const };
}

export function createDraftService(db: Database) {
  return {
    list(userId: string, limit: number, offset: number) {
      return withUser(db, userId, async tx => {
        const pending = and(eq(purchaseDrafts.userId, userId), eq(purchaseDrafts.status, "pending"));
        const rows = await tx.select().from(purchaseDrafts).where(pending)
          .orderBy(desc(purchaseDrafts.createdAt), purchaseDrafts.id).limit(limit).offset(offset);
        const [{ total }] = await tx.select({ total: count() }).from(purchaseDrafts).where(pending);
        const lines = rows.length ? await linesOf(tx, userId, rows.map(row => row.id)) : [];
        return { data: rows.map(row => present(row, lines)), total, limit, offset };
      });
    },
    // The single entry point for every source. The caller sets the source from how
    // the request arrived, never from message or request contents.
    create(userId: string, key: string, source: DraftSource, input: DraftInput) {
      return withIdempotency(db, userId, key, "draft_create", { source, ...input }, async (tx): Promise<{ draft: PurchaseDraft; outcome: DraftOutcome }> => {
        await lockCollection(tx, userId);
        await checkSuggestions(tx, userId, input);
        const [match] = await matchingOrder(tx, userId, input);
        if (match) {
          // A chat approval for a new draft never authorizes editing another one.
          if (source === "mcp") throw new HTTPException(409, { message: "This order exists. Review the existing draft first." });
          const { draft, outcome } = match.status === "pending"
            ? await merge(tx, userId, match, input)
            : { draft: match, outcome: "already_reviewed" as const };
          return { draft: present(draft, await linesOf(tx, userId, [draft.id])), outcome };
        }
        const { lines, ...header } = input;
        const [draft] = await tx.insert(purchaseDrafts).values({ userId, source, ...header }).returning();
        if (lines.length) await tx.insert(purchaseDraftLines).values(lines.map((line, index) => ({ userId, draftId: draft.id, position: index + 1, ...line })));
        return { draft: present(draft, await linesOf(tx, userId, [draft.id])), outcome: "created" };
      });
    },
    replace(userId: string, id: string, key: string, input: DraftReplacement) {
      return withIdempotency(db, userId, key, "draft_replace", { id, ...input }, async tx => {
        const draft = await pendingDraft(tx, userId, id, input.revision);
        await checkSuggestions(tx, userId, input);
        // Never relabel an old total when the currency changes.
        const currencyChanged = input.currency !== undefined && input.currency !== draft.currency;
        const [updated] = await tx.update(purchaseDrafts).set({
          revision: draft.revision + 1, occurredOn: input.occurredOn, currency: input.currency,
          listedTotalMinor: input.listedTotalMinor === undefined && currencyChanged ? null : input.listedTotalMinor,
        }).where(and(eq(purchaseDrafts.userId, userId), eq(purchaseDrafts.id, id))).returning();
        await tx.delete(purchaseDraftLines).where(and(eq(purchaseDraftLines.userId, userId), eq(purchaseDraftLines.draftId, id)));
        await tx.insert(purchaseDraftLines).values(input.lines.map((line, index) => ({ userId, draftId: id, position: index + 1, ...line })));
        return { draft: present(updated, await linesOf(tx, userId, [id])) };
      });
    },
    approve(userId: string, id: string, key: string, input: DraftApproval) {
      return withIdempotency(db, userId, key, "draft_approve", { id, ...input }, async tx => {
        const draft = await pendingDraft(tx, userId, id, input.revision);
        const lines = await linesOf(tx, userId, [id]);
        const reviewed = new Set(input.lines.flatMap(line => line.lineId ?? []));
        if (reviewed.size !== lines.length || lines.some(line => !reviewed.has(line.id))) throw new HTTPException(422, { message: "Choose what to do with every line in this draft." });
        const itemIds: string[] = [], transactionIds: string[] = [];
        for (const line of input.lines) {
          if (line.action === "skip") continue;
          const record = {
            name: line.name, categoryId: line.categoryId, amountMinor: line.amountMinor, currency: input.currency,
            occurredOn: input.occurredOn, merchant: input.merchant, note: draft.orderNumber ? `Order ${draft.orderNumber}` : null,
          };
          if (line.action === "item") {
            const { item, transaction } = await recordPurchase(tx, userId, record, []);
            itemIds.push(item.id); transactionIds.push(transaction.id);
          } else transactionIds.push((await recordExpense(tx, userId, record)).id);
        }
        await tx.update(purchaseDrafts).set({ status: "approved", reviewedAt: sql`now()`, revision: draft.revision + 1 })
          .where(and(eq(purchaseDrafts.userId, userId), eq(purchaseDrafts.id, id)));
        return { draftId: id, itemIds, transactionIds, skipped: input.lines.filter(line => line.action === "skip").length };
      });
    },
    dismiss(userId: string, id: string, key: string, revision: number) {
      return withIdempotency(db, userId, key, "draft_dismiss", { id, revision }, async tx => {
        const draft = await pendingDraft(tx, userId, id, revision);
        await tx.update(purchaseDrafts).set({ status: "dismissed", reviewedAt: sql`now()`, revision: draft.revision + 1 })
          .where(and(eq(purchaseDrafts.userId, userId), eq(purchaseDrafts.id, id)));
        return { draftId: id };
      });
    },
  };
}
export type DraftService = ReturnType<typeof createDraftService>;
