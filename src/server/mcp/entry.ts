import { and, eq, isNull, or, sql } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import { existingItemInput, expenseInput, purchaseInput } from "../../shared/contracts";
import { photoImportInput } from "../../shared/photos";
import type { Database, UserTransaction } from "../db/client";
import { categories, itemPhotos, items, profiles } from "../db/schema";
import { createInventoryService } from "../services/inventory";
import type { PhotoStorage } from "../services/photo-storage";
import { createPhotoService } from "../services/photos";

async function context(tx: UserTransaction, userId: string, categoryId: string) {
  const [row] = await tx.select({ categoryName: categories.name, currency: profiles.currency })
    .from(categories).innerJoin(profiles, eq(profiles.userId, categories.userId))
    .where(and(eq(categories.userId, userId), eq(categories.id, categoryId), isNull(categories.archivedAt)));
  if (!row) throw new HTTPException(422, { message: "Choose an active category from your collection." });
  return row;
}

function spendingChange(name: "record_expense" | "record_purchase") {
  const purchase = name === "record_purchase";
  const schema = purchase ? purchaseInput : expenseInput;
  const effect = purchase ? "Create an owned item and record linked spending" : "Record spending without creating an item";
  return {
    name, schema,
    description: `${effect}. Use integer minor units in the account currency and YYYY-MM-DD dates.`,
    async preview(tx: UserTransaction, userId: string, input: unknown) {
      const fields = schema.parse(input);
      const account = await context(tx, userId, fields.categoryId);
      if (fields.currency !== account.currency) throw new HTTPException(422, { message: "Use your profile's reporting currency." });
      return { effect, ...fields, ...account, amount: `${fields.currency} ${(fields.amountMinor / 100).toFixed(2)}` };
    },
    async apply(db: Database, userId: string, key: string, input: unknown) {
      const inventory = createInventoryService(db);
      return purchase ? inventory.purchase(userId, key, purchaseInput.parse(input))
        : inventory.expense(userId, key, expenseInput.parse(input));
    },
  };
}

// MCP receipts retain the source link. Keep query-string credentials out of them.
const photoInput = z.strictObject({
  itemId: z.uuid(),
  url: photoImportInput.shape.url.refine(value => !value.includes("?"), "Use a public image link without a query string."),
});
export const entryChanges = [
  {
    name: "create_item",
    description: "Add an already-owned item. Creates no spending. Leave unknown acquisition dates null.",
    schema: existingItemInput,
    async preview(tx: UserTransaction, userId: string, input: unknown) {
      const fields = existingItemInput.parse(input);
      return { effect: "Create an owned item without recording spending", ...fields, ...await context(tx, userId, fields.categoryId) };
    },
    async apply(db: Database, userId: string, key: string, input: unknown) {
      return createInventoryService(db).existingItem(userId, key, existingItemInput.parse(input));
    },
  },
  spendingChange("record_expense"),
  spendingChange("record_purchase"),
  {
    name: "attach_photo",
    description: "Attach a first cover from a public direct HTTPS image URL. Use no query string or secrets because previews retain the URL. Show the item and URL. Approval requires a signed-in Inventory session.",
    schema: photoInput,
    async preview(tx: UserTransaction, userId: string, input: unknown) {
      const { itemId, url } = photoInput.parse(input);
      const [item] = await tx.select({ name: items.name, categoryId: items.categoryId, updatedAt: items.updatedAt })
        .from(items).where(and(eq(items.userId, userId), eq(items.id, itemId), isNull(items.archivedAt)));
      if (!item) throw new HTTPException(404, { message: "This item could not be found." });
      const [photo] = await tx.select({ id: itemPhotos.id }).from(itemPhotos).where(and(
        eq(itemPhotos.userId, userId), eq(itemPhotos.itemId, itemId), or(
          eq(itemPhotos.status, "active"), and(eq(itemPhotos.status, "pending"), sql`${itemPhotos.expiresAt} > now()`),
        ),
      ));
      if (photo) throw new HTTPException(409, { message: "This item already has a cover or pending upload. Check it in Inventory." });
      return { itemId, ...item, ...await context(tx, userId, item.categoryId), before: { cover: null }, after: { cover: url } };
    },
    async apply(db: Database, userId: string, key: string, input: unknown, summary: Record<string, unknown>, storage?: PhotoStorage) {
      const { itemId, url } = photoInput.parse(input);
      if (!storage) throw new HTTPException(503, { message: "Sign in to Inventory to finish attaching the photo." });
      const updatedAt = z.string().min(1).parse(summary.updatedAt);
      const photos = createPhotoService(db, storage);
      const { upload } = await photos.importFromUrl(userId, itemId, key, { url, expectedCoverId: null }, updatedAt);
      // The server-generated reservation UUID is stable across all retries of this import.
      return photos.complete(userId, itemId, upload.id, upload.id, updatedAt);
    },
  },
];
