import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import { draftInput, draftReplacementInput } from "../../shared/drafts";
import { createDraftService, linesOf, matchingOrder, pendingDraft } from "../services/drafts";
import type { Change } from "./changes";

const replacement = z.strictObject({ draftId: z.uuid(), replacement: draftReplacementInput });
export const draftChanges: Change[] = [
  {
    name: "create_draft", schema: draftInput,
    description: "New pending purchase. Leave unknown fields null. If the order exists, review that draft instead.",
    async preview(tx, userId, raw) {
      const input = draftInput.parse(raw);
      if ((await matchingOrder(tx, userId, input)).length) {
        throw new HTTPException(409, { message: "This order exists. Check your pending drafts before correcting it." });
      }
      return { after: input };
    },
    apply(db, userId, key, raw) {
      return createDraftService(db).create(userId, key, "mcp", draftInput.parse(raw));
    },
  },
  {
    name: "replace_draft", schema: replacement,
    description: "Correct a pending draft. Send all lines, including unchanged ones. Omit unchanged headers.",
    async preview(tx, userId, raw) {
      const { draftId, replacement: edit } = replacement.parse(raw);
      const { merchant, orderNumber, occurredOn, currency, listedTotalMinor, revision } = await pendingDraft(tx, userId, draftId, edit.revision);
      const lines = (await linesOf(tx, userId, [draftId])).map(({ name, amountMinor, suggestedCategoryId }) => ({ name, amountMinor, suggestedCategoryId }));
      const before = { merchant, orderNumber, occurredOn, currency, listedTotalMinor, lines, revision };
      const reset = edit.currency !== undefined && edit.currency !== currency;
      return { draftId, before, after: { ...before, ...(reset && { listedTotalMinor: null }), ...edit, revision: revision + 1 } };
    },
    apply(db, userId, key, raw) {
      const edit = replacement.parse(raw);
      return createDraftService(db).replace(userId, edit.draftId, key, edit.replacement);
    },
  },
];
