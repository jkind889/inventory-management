import { z } from "zod";
import { calendarDate, currencies } from "./contracts";

export const draftSources = ["manual", "email", "mcp"] as const;
export type DraftSource = (typeof draftSources)[number];
export const MAX_DRAFT_LINES = 100;
const maxAmount = 999999999999;
const name = z.string().trim().min(1).max(200);
const merchant = z.string().trim().min(1).max(200).nullable();

// Null means "the source did not say". Callers must not fill gaps with guesses.
export const draftLineInput = z.object({
  name: name.nullable().default(null),
  amountMinor: z.number().int().min(0).max(maxAmount).nullable().default(null),
  suggestedCategoryId: z.uuid().nullable().default(null),
}).strict().refine(line => line.name !== null || line.amountMinor !== null, "A line needs a name or an amount.");
export const draftInput = z.object({
  merchant: merchant.default(null),
  orderNumber: z.string().trim().min(1).max(100).nullable().default(null),
  occurredOn: calendarDate.nullable().default(null),
  currency: z.enum(currencies).nullable().default(null),
  // The total printed on the order. It is shown for comparison and never recorded.
  listedTotalMinor: z.number().int().min(0).max(maxAmount).nullable().default(null),
  lines: z.array(draftLineInput).max(MAX_DRAFT_LINES).default([]),
}).strict().refine(draft => draft.merchant !== null || draft.orderNumber !== null || draft.lines.length > 0, "A draft needs a store, order number, or line.");
export type DraftInput = z.infer<typeof draftInput>;

// Corrections keep the original merchant and order number for email matching.
// Omitted headers stay unchanged. A supplied null clears the field.
export const draftReplacementInput = z.object({
  revision: z.number().int().min(1),
  occurredOn: draftInput.shape.occurredOn.unwrap().optional(),
  currency: draftInput.shape.currency.unwrap().optional(),
  listedTotalMinor: draftInput.shape.listedTotalMinor.unwrap().optional(),
  lines: z.array(draftLineInput).min(1).max(MAX_DRAFT_LINES),
}).strict();
export type DraftReplacement = z.infer<typeof draftReplacementInput>;

const savedLine = {
  // Null marks a line the reviewer added because the source missed it.
  lineId: z.uuid().nullable(),
  name, categoryId: z.uuid(), amountMinor: z.number().int().min(1).max(maxAmount),
};
export const draftApprovalInput = z.object({
  revision: z.number().int().min(1),
  merchant,
  occurredOn: calendarDate,
  currency: z.enum(currencies),
  lines: z.array(z.discriminatedUnion("action", [
    z.object({ action: z.literal("item"), ...savedLine }).strict(),
    z.object({ action: z.literal("expense"), ...savedLine }).strict(),
    z.object({ action: z.literal("skip"), lineId: z.uuid() }).strict(),
  ])).min(1).max(MAX_DRAFT_LINES * 2),
}).strict().refine(input => {
  const ids = input.lines.flatMap(line => line.lineId ?? []);
  return new Set(ids).size === ids.length;
}, "Each draft line can only be reviewed once.")
  .refine(input => input.lines.some(line => line.action !== "skip"), "Keep at least one line, or dismiss the draft.");
export type DraftApproval = z.infer<typeof draftApprovalInput>;
export const draftDismissalInput = z.object({ revision: z.number().int().min(1) }).strict();

export type DraftLine = { id: string; name: string | null; amountMinor: number | null; suggestedCategoryId: string | null };
export type PurchaseDraft = {
  id: string; source: DraftSource; merchant: string | null; orderNumber: string | null;
  occurredOn: string | null; currency: (typeof currencies)[number] | null;
  listedTotalMinor: number | null;
  status: "pending" | "approved" | "dismissed"; revision: number; createdAt: string; lines: DraftLine[];
};
export type DraftOutcome = "created" | "merged" | "unchanged" | "already_reviewed";
export type DraftsResponse = { data: PurchaseDraft[]; total: number; limit: number; offset: number };
export type DraftApprovalResult = { draftId: string; itemIds: string[]; transactionIds: string[]; skipped: number };
