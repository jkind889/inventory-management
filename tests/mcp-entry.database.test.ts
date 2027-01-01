import { randomUUID } from "node:crypto";
import { config } from "dotenv";
import { HTTPException } from "hono/http-exception";
import postgres from "postgres";
import sharp from "sharp";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createDatabase, withUser } from "../src/server/db/client";
import { entryChanges } from "../src/server/mcp/entry";
import { createInventoryService } from "../src/server/services/inventory";
import { downloadPhoto } from "../src/server/services/photo-download";
import type { PhotoStorage } from "../src/server/services/photo-storage";

vi.mock("../src/server/services/photo-download", () => ({ downloadPhoto: vi.fn() }));
config({ path: ".env.test.local", override: true, quiet: true });
const enabled = !!process.env.DATABASE_ADMIN_URL;
if (!enabled && process.env.REQUIRE_DATABASE_TESTS === "1") throw new Error("Local database tests are required.");

describe.skipIf(!enabled)("MCP entry approvals", () => {
  let admin: ReturnType<typeof postgres>, connection: ReturnType<typeof createDatabase>;
  const a = randomUUID(), b = randomUUID();
  let categoryId: string, otherId: string;
  const tool = (name: string) => entryChanges.find(change => change.name === name)!;
  const preview = (name: string, input: unknown, user = a) =>
    withUser<Record<string, unknown>>(connection.db, user, tx => tool(name).preview(tx, user, input));
  const entry = (name: string) => ({ name, categoryId });
  const purchase = () => ({ ...entry("Desk"), amountMinor: 2300, currency: "USD", occurredOn: "2026-10-01" });
  beforeAll(async () => {
    const urls = [process.env.DATABASE_ADMIN_URL!, process.env.DATABASE_URL!];
    if (!urls.every(url => ["localhost", "127.0.0.1"].includes(new URL(url).hostname))) throw new Error("Local databases only.");
    admin = postgres(urls[0], { max: 1, onnotice: () => {} });
    connection = createDatabase(urls[1]);
    const service = createInventoryService(connection.db);
    await admin`insert into auth.users(id) values (${a}), (${b})`;
    for (const id of [a, b]) await service.bootstrap(id, { currency: "USD", timezone: "UTC" });
    categoryId = (await service.categories(a))[0].id;
    otherId = (await service.categories(b))[0].id;
    const bytes = await sharp({ create: { width: 8, height: 8, channels: 3, background: "#ffaabb" } }).png().toBuffer();
    vi.mocked(downloadPhoto).mockResolvedValue({ bytes, mimeType: "image/png" });
  });
  afterAll(async () => {
    if (admin) {
      await admin`delete from auth.users where id in (${a}, ${b})`;
      await admin.end();
    }
    await connection?.close();
  });
  it("previews only, validates categories and currency, and separates all three effects", async () => {
    const { db } = connection;
    const item = { ...entry("Lamp"), tags: [" Reading "] };
    const summary = await preview("create_item", item);
    expect(summary).toMatchObject({ tags: ["reading"], currency: "USD", categoryName: expect.any(String) });
    await expect(preview("create_item", item, b)).rejects.toMatchObject({ status: 422 });
    await expect(preview("record_purchase", { ...purchase(), currency: "EUR" })).rejects.toMatchObject({ status: 422 });
    expect(await admin`select id from app.items where user_id = ${a}`).toHaveLength(0);
    const key = randomUUID();
    const apply = () => tool("create_item").apply(db, a, key, item, summary);
    const results = await Promise.all([apply(), apply()]);
    expect(results).toEqual(expect.arrayContaining([expect.objectContaining({ replayed: false }), expect.objectContaining({ replayed: true })]));
    expect(await apply()).toMatchObject({ replayed: true });
    expect(await admin`select id from app.transactions where user_id = ${a}`).toHaveLength(0);
    await expect(tool("record_expense").apply(db, a, key, purchase(), {})).rejects.toMatchObject({ status: 409 });
    await expect(tool("create_item").apply(db, a, key, entry("Changed"), {})).rejects.toMatchObject({ status: 409 });
    const other = { ...item, categoryId: otherId };
    expect(await tool("create_item").apply(db, b, key, other, await preview("create_item", other, b))).toMatchObject({ replayed: false });
    for (const name of ["record_expense", "record_purchase"]) {
      const review = await preview(name, purchase());
      expect(review).toMatchObject({ amount: "USD 23.00", categoryName: summary.categoryName });
      const request = randomUUID();
      await expect(tool(name).apply(db, a, request, { ...purchase(), categoryId: otherId }, review)).rejects.toMatchObject({ status: 422 });
      expect(await tool(name).apply(db, a, request, purchase(), review)).toMatchObject({ replayed: false });
      expect(await tool(name).apply(db, a, request, purchase(), review)).toMatchObject({ replayed: true });
    }
    expect(await admin`select id from app.items where user_id = ${a}`).toHaveLength(2);
    const rows = await admin`select item_id from app.transactions where user_id = ${a}`;
    expect(rows).toHaveLength(2);
    expect(rows.filter(row => row.item_id === null)).toHaveLength(1);
  });

  async function photoTarget() {
    const { item } = await createInventoryService(connection.db).existingItem(a, randomUUID(), {
      ...entry("Book"), acquiredOn: null, description: null,
    });
    return { itemId: item.id, url: "https://images.example.org/book.png" };
  }
  function memoryStorage(): PhotoStorage {
    const objects = new Map<string, Buffer>();
    return {
      async upload(path, bytes) {
        if (objects.has(path)) throw new Error("Duplicate");
        objects.set(path, bytes);
      },
      async download(path) {
        const bytes = objects.get(path);
        if (!bytes) throw new HTTPException(422);
        return bytes;
      },
      sign: vi.fn(), remove: vi.fn(),
    };
  }
  it("checks ownership, session and revision before network access", async () => {
    vi.mocked(downloadPhoto).mockClear();
    const input = await photoTarget();
    const summary = await preview("attach_photo", input);
    expect(summary).toMatchObject({ before: { cover: null }, after: { cover: input.url }, name: "Book" });
    await expect(preview("attach_photo", input, b)).rejects.toMatchObject({ status: 404 });
    const apply = (storage?: PhotoStorage) => tool("attach_photo").apply(connection.db, a, randomUUID(), input, summary, storage);
    await expect(apply()).rejects.toMatchObject({ status: 503 });
    await admin`update app.items set name = 'Changed' where id = ${input.itemId}`;
    await expect(apply(memoryStorage())).rejects.toMatchObject({ status: 409 });
    expect(downloadPhoto).not.toHaveBeenCalled();
  });
  it("protects the first cover across concurrent approval, lost responses and competing previews", async () => {
    const input = await photoTarget(), key = randomUUID(), storage = memoryStorage();
    const summary = await preview("attach_photo", input);
    const apply = (request = key) => tool("attach_photo").apply(connection.db, a, request, input, summary, storage);
    const results = await Promise.all([apply(), apply()]);
    expect(results).toEqual(expect.arrayContaining([expect.objectContaining({ replayed: true }), expect.objectContaining({ replayed: false })]));
    await expect(preview("attach_photo", input)).rejects.toMatchObject({ status: 409 });
    await expect(apply(randomUUID())).rejects.toMatchObject({ status: 409 });
    await admin`update app.items set name = 'Later' where id = ${input.itemId}`;
    expect(await apply()).toMatchObject({ replayed: true });
    expect(await admin`select id from app.item_photos where item_id = ${input.itemId} and status = 'active'`).toHaveLength(1);
    expect(storage.remove).not.toHaveBeenCalled();
  });
  it("preserves pending uploads and checks again if the item changes during storage", async () => {
    const input = await photoTarget(), storage = memoryStorage();
    const summary = await preview("attach_photo", input);
    const save = storage.upload;
    storage.upload = async (...args) => {
      await save(...args);
      await admin`update app.items set name = 'Edited' where id = ${input.itemId}`;
    };
    await expect(tool("attach_photo").apply(connection.db, a, randomUUID(), input, summary, storage)).rejects.toMatchObject({ status: 409 });
    await expect(preview("attach_photo", input)).rejects.toMatchObject({ status: 409 });
    expect(await admin`select status from app.item_photos where item_id = ${input.itemId}`).toMatchObject([{ status: "pending" }]);
  });
});
