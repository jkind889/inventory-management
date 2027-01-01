import { randomUUID } from "node:crypto";
import { config } from "dotenv";
import { eq } from "drizzle-orm";
import postgres from "postgres";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDatabase, withUser } from "../src/server/db/client";
import { orderAddresses, orderEmails } from "../src/server/db/schema";
import { createDraftService } from "../src/server/services/drafts";
import type { ReceivedEmail } from "../src/server/services/inbound-email";
import { createInventoryService } from "../src/server/services/inventory";
import { createOrderEmailService } from "../src/server/services/order-emails";
import { OrderEmailError, type OrderExtraction, type OrderMessage } from "../src/server/services/order-reader";

config({ path: ".env.test.local", override: true, quiet: true });
const enabled = !!process.env.DATABASE_ADMIN_URL;
if (!enabled && process.env.REQUIRE_DATABASE_TESTS === "1") throw new Error("Run npm run db:setup:local before database tests.");

describe.skipIf(!enabled)("order emails in local Postgres", () => {
  let admin: ReturnType<typeof postgres>, connection: ReturnType<typeof createDatabase>;
  let inventory: ReturnType<typeof createInventoryService>, drafts: ReturnType<typeof createDraftService>, emails: ReturnType<typeof createOrderEmailService>;
  let a: string, b: string, address: string, mailbox: Map<string, ReceivedEmail>;
  const extraction: OrderExtraction = { kind: "order", merchant: "Example.com", orderNumber: "AB-1", orderDate: null, currency: "USD", orderTotal: "45.00", lines: [{ name: "Desk lamp", quantity: 1, amount: "45.00", amountIs: "line_total", category: "Furniture" }] };
  const reader = vi.fn<(message: OrderMessage) => Promise<OrderExtraction>>(async () => extraction);
  const list = vi.fn(async () => ({ has_more: false, data: [...mailbox.values()].map(email => ({ ...email, received_for: [] })) }));
  const get = vi.fn(async (id: string) => {
    const email = mailbox.get(id);
    if (!email) throw new OrderEmailError("provider_unavailable", true);
    return email;
  });
  function mail(change: Partial<ReceivedEmail> = {}) {
    const email: ReceivedEmail = { id: randomUUID(), from: "orders@example.example", subject: "Your order", created_at: new Date().toISOString(), to: [address], cc: [], bcc: [], received_for: [], html: "<p>Desk lamp $45.00</p>", text: null, ...change };
    mailbox.set(email.id, email);
    return email;
  }
  const messages = async (user = a) => (await emails.state(user)).messages;
  const expire = () => admin`update app.order_emails set lease_until = now() - interval '1 second' where user_id = ${a}`;
  beforeEach(async () => {
    for (const variable of ["DATABASE_ADMIN_URL", "DATABASE_URL"]) if (!["localhost", "127.0.0.1"].includes(new URL(process.env[variable]!).hostname)) throw new Error("Local tests only.");
    vi.clearAllMocks(); reader.mockImplementation(async () => extraction);
    vi.spyOn(console, "error").mockImplementation(() => {});
    admin = postgres(process.env.DATABASE_ADMIN_URL!, { max: 1, onnotice: () => {} });
    connection = createDatabase(process.env.DATABASE_URL!);
    inventory = createInventoryService(connection.db); drafts = createDraftService(connection.db);
    emails = createOrderEmailService(connection.db, { domain: "in.example", provider: { get, list }, reader });
    a = randomUUID(); b = randomUUID(); mailbox = new Map();
    await admin`insert into auth.users(id) values (${a}), (${b})`;
    for (const user of [a, b]) await inventory.bootstrap(user, { currency: "USD", timezone: "America/New_York" });
    address = (await emails.setAddress(a, null)).address!;
  });
  afterEach(async () => {
    if (admin) { await admin`delete from auth.users where id in (${a}, ${b})`; await admin.end(); }
    if (connection) await connection.close();
  });

  it("creates one stable private address and replaces it once per request", async () => {
    expect(address).toMatch(/^orders-[0-9a-f]{32}@in\.example$/);
    expect((await Promise.all([emails.setAddress(a, null), emails.setAddress(a, null)])).map(state => state.address)).toEqual([address, address]);
    const [first, second] = await Promise.all([emails.setAddress(a, address), emails.setAddress(a, address)]);
    expect(first.address).toBe(second.address);
    expect(first.address).not.toBe(address);
    expect(await emails.receive(mail())).toEqual([]);
    expect(await emails.receive(mail({ to: [first.address!] }))).toEqual([a]);
  });
  it("turns a forwarded message into one draft despite redelivery and simultaneous runs", async () => {
    const email = mail({ to: ["me@mail.example"], received_for: [address] });
    expect(await Promise.all([emails.receive(email), emails.receive(email)])).toEqual([[a], [a]]);
    await Promise.all([emails.process(a), emails.process(a), emails.process(a)]);
    await emails.receive(email); await emails.process(a);
    expect(reader).toHaveBeenCalledTimes(1);
    const result = await drafts.list(a, 12, 0);
    expect(result).toMatchObject({ total: 1, data: [{ source: "email", merchant: "Example", orderNumber: "AB-1", listedTotalMinor: 4500, occurredOn: expect.any(String), lines: [{ name: "Desk lamp", amountMinor: 4500, suggestedCategoryId: expect.any(String) }] }] });
    expect(await messages()).toMatchObject([{ status: "drafted", note: null }]);
    expect(await inventory.items(a, 100, 0)).toEqual([]);
    expect(await inventory.transactions(a, 100, 0)).toEqual([]);
  });
  it("adds later messages about the order to its draft", async () => {
    await emails.receive(mail()); await emails.process(a);
    reader.mockResolvedValueOnce({ ...extraction, kind: "shipping_update", merchant: "EXAMPLE", currency: null, orderTotal: null, lines: [{ ...extraction.lines[0], amount: null }] });
    await emails.receive(mail()); await emails.process(a);
    expect((await drafts.list(a, 12, 0)).total).toBe(1);
    expect((await messages()).map(message => message.note).sort()).toEqual(["unchanged", null].sort());
  });
  it("keeps a failed message for later and stops after five attempts", async () => {
    await emails.receive(mail());
    reader.mockRejectedValue(new OrderEmailError("reader_unavailable", false));
    for (let attempt = 1; attempt <= 5; attempt++) {
      await emails.process(a);
      expect(reader).toHaveBeenCalledTimes(attempt);
      expect(await messages()).toMatchObject([{ status: attempt < 5 ? "pending" : "failed", note: "reader_unavailable" }]);
      await expire();
    }
    await emails.process(a);
    expect(reader).toHaveBeenCalledTimes(5);
    const [failed] = await messages();
    await expect(emails.retry(b, failed.id)).rejects.toMatchObject({ status: 409 });
    reader.mockResolvedValue(extraction);
    expect(await emails.retry(a, failed.id)).toMatchObject({ drafted: 1 });
    await expect(emails.retry(a, failed.id)).rejects.toMatchObject({ status: 409 });
  });
  it("recovers a crash after the draft was saved without reading again", async () => {
    await emails.receive(mail()); await emails.process(a);
    await admin`update app.order_emails set status = 'processing', draft_id = null, lease_until = now() - interval '1 second' where user_id = ${a}`;
    reader.mockResolvedValue({ ...extraction, orderNumber: "DIFFERENT" });
    await emails.process(a);
    expect(reader).toHaveBeenCalledTimes(1);
    expect(await messages()).toMatchObject([{ status: "drafted" }]);
    expect((await drafts.list(a, 12, 0)).total).toBe(1);
  });
  it("catches up on messages whose webhook was lost", async () => {
    mail(); const forwarded = mail({ to: ["me@mail.example"], received_for: [address] }); mail({ to: ["someone@else.example"] });
    reader.mockResolvedValueOnce(extraction).mockResolvedValueOnce({ ...extraction, orderNumber: "CD-2" });
    expect(await emails.sync(a)).toEqual({ drafted: 2, waiting: 0 });
    expect(get).toHaveBeenCalledWith(forwarded.id);
    expect(await emails.sync(a)).toEqual({ drafted: 0, waiting: 0 });
    expect(await messages()).toHaveLength(2);
    list.mockRejectedValueOnce(new OrderEmailError("provider_unavailable", false));
    await expect(emails.sync(a)).rejects.toMatchObject({ status: 503 });
  });
  it("shows the Gmail code without asking the model and skips messages that are not orders", async () => {
    await emails.receive(mail({ from: "Gmail Team <forwarding-noreply@google.com>", subject: "Gmail Forwarding Confirmation", html: "<p>Confirmation code: 123456789</p>" }));
    await emails.process(a);
    expect(reader).not.toHaveBeenCalled();
    expect(await messages()).toMatchObject([{ status: "not_order", note: "gmail_code:123456789" }]);
    reader.mockResolvedValueOnce({ ...extraction, kind: "refund_or_cancellation" });
    await emails.receive(mail()); await emails.process(a);
    expect((await messages()).some(message => message.note === "refund")).toBe(true);
    expect((await drafts.list(a, 12, 0)).total).toBe(0);
  });
  it("sends redacted text and stores no message contents", async () => {
    await emails.receive(mail({ html: "<p>Desk lamp $45.00</p><p>48 Willow Creek Road<br>Portland, OR 97205</p><p>me@mail.example</p>" })); await emails.process(a);
    expect(reader.mock.calls[0][0].text).toBe("Desk lamp $45.00\n\n[address]\n[address]\n\n[email]");
    expect(JSON.stringify(await admin`select * from app.order_emails where user_id = ${a}`)).not.toContain("Willow");
  });
  it("limits how many messages are read in a day", async () => {
    await admin`insert into app.order_emails(user_id, provider_id, sender, subject, received_at, status, attempts) select ${a}, 'old-' || n, 's', 's', now(), 'not_order', 1 from generate_series(1, 100) n`;
    await emails.receive(mail()); await emails.process(a);
    expect(reader).not.toHaveBeenCalled();
  });
  it("isolates accounts and does nothing when unconfigured", async () => {
    const other = (await emails.setAddress(b, null)).address!;
    await emails.receive(mail({ to: [other] })); await emails.process(a);
    expect(await messages(a)).toEqual([]);
    expect(await messages(b)).toMatchObject([{ status: "pending" }]);
    expect(await connection.db.select().from(orderEmails)).toEqual([]);
    expect(await withUser(connection.db, b, tx => tx.select().from(orderAddresses).where(eq(orderAddresses.userId, a)))).toEqual([]);
    const off = createOrderEmailService(connection.db, null);
    expect(await off.state(a)).toMatchObject({ available: false, address: null });
    expect(await off.receive(mail())).toEqual([]);
    await expect(off.sync(a)).rejects.toMatchObject({ status: 503 });
  });
});
