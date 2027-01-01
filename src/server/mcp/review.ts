import { and, eq, isNull } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import { draftApprovalInput, MAX_DRAFT_LINES } from "../../shared/drafts";
import { type Database, withUser } from "../db/client";
import { categories, operations, profiles, type OperationResults } from "../db/schema";
import { createDraftService, linesOf, pendingDraft } from "../services/drafts";
import { withIdempotency } from "../services/idempotency";

export const previewInput = z.strictObject({
  draftId: z.uuid(), revision: z.number().int().positive(),
  actions: z.array(z.enum(["item", "expense", "skip"])).min(1).max(MAX_DRAFT_LINES),
});

export function reviewContext(db: Database, userId: string) {
  return withUser(db, userId, async tx => {
    const [profile] = await tx.select({ currency: profiles.currency }).from(profiles).where(eq(profiles.userId, userId));
    if (!profile) throw new HTTPException(409, { message: "Open Inventory to set up your profile first." });
    const active = await tx.select({ id: categories.id, name: categories.name }).from(categories)
      .where(and(eq(categories.userId, userId), isNull(categories.archivedAt))).orderBy(categories.name);
    return { currency: profile.currency, categories: active };
  });
}

export async function preview(db: Database, userId: string, key: string, input: z.infer<typeof previewInput>) {
  const { draftId, revision, actions } = input;
  const result = await withIdempotency(db, userId, key, "draft_preview", input, async tx => {
    const draft = await pendingDraft(tx, userId, draftId, revision);
    const lines = await linesOf(tx, userId, [draftId]);
    if (actions.length !== lines.length) throw new HTTPException(422, { message: "Choose one action per line in draft order." });
    const [profile] = await tx.select({ currency: profiles.currency }).from(profiles).where(eq(profiles.userId, userId));
    if (!draft.currency || draft.currency !== profile.currency) {
      throw new HTTPException(422, { message: "Confirm amounts in your account currency first. Use the app for foreign purchases." });
    }
    const parsed = draftApprovalInput.safeParse({
      revision, merchant: draft.merchant, occurredOn: draft.occurredOn, currency: draft.currency,
      lines: lines.map(({ id: lineId, name, amountMinor, suggestedCategoryId: categoryId }, i) =>
        actions[i] === "skip" ? { action: "skip", lineId } : { action: actions[i], lineId, name, amountMinor, categoryId }),
    });
    if (!parsed.success) throw new HTTPException(422, { message: "Supply a date and keep at least one line. Each kept line needs a name, positive amount and active category. Correct the draft first." });
    const active = await tx.select({ id: categories.id, name: categories.name }).from(categories)
      .where(and(eq(categories.userId, userId), isNull(categories.archivedAt)));
    const names: Record<string, string> = {};
    let totalMinor = 0;
    for (const line of parsed.data.lines) {
      if (line.action === "skip") continue;
      const category = active.find(row => row.id === line.categoryId);
      if (!category) throw new HTTPException(422, { message: "Choose an active category for each kept line." });
      names[category.id] = category.name;
      totalMinor += line.amountMinor;
    }
    return { draftId, approval: parsed.data, summary: {
      orderNumber: draft.orderNumber, listedTotalMinor: draft.listedTotalMinor, totalMinor, categories: names,
      skippedNames: lines.filter((_, i) => actions[i] === "skip").map(line => line.name),
    } };
  });
  return { previewId: key, ...result };
}

export async function approvePreview(db: Database, userId: string, previewId: string) {
  const [receipt] = await withUser(db, userId, tx => tx.select().from(operations).where(and(
    eq(operations.userId, userId), eq(operations.idempotencyKey, previewId), eq(operations.operationType, "draft_preview"),
  )));
  if (!receipt) throw new HTTPException(404, { message: "Preview not found. Preview this draft first." });
  const { draftId, approval } = receipt.result as OperationResults["draft_preview"];
  // The immutable receipt's own UUID gives every retry the same approval key.
  return createDraftService(db).approve(userId, draftId, receipt.id, draftApprovalInput.parse(approval));
}
