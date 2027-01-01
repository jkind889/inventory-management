import "server-only";
import { createHash, randomBytes } from "node:crypto";
import { and, asc, count, desc, eq, gt, inArray, isNull, lt, or, sql } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import { withUser, type Database } from "../db/client";
import { categories, operations, orderAddresses, orderEmails, profiles, type OperationResults } from "../db/schema";
import { ORDER_EMAILS_SHOWN, type OrderEmailState, type OrderEmailSync } from "../../shared/order-emails";
import { createDraftService } from "./drafts";
import type { InboundProvider, ReceivedSummary } from "./inbound-email";
import { MAX_ORDER_TEXT, orderDraft, OrderEmailError, type OrderReader } from "./order-reader";
import { emailText, redactPersonalDetails } from "./order-text";

const MAX_ATTEMPTS = 5;
const BATCH = 5;
// Limits what a leaked address can cost before it is replaced.
const DAILY_LIMIT = 100;
const DAY = 24 * 60 * 60 * 1000;
const RETENTION = 30 * DAY;
type Options = { domain: string; provider: InboundProvider; reader: OrderReader };
type Recipients = Pick<ReceivedSummary, "to" | "cc" | "bcc" | "received_for">;

// The same message always gets the same request key, so redelivery cannot repeat it.
export function messageKey(providerId: string) {
  const hex = createHash("sha256").update(`order-email:${providerId}`).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}
export function localParts(email: Recipients, domain: string) {
  const suffix = `@${domain.toLowerCase()}`;
  return [...new Set([...email.to, ...email.cc, ...email.bcc, ...email.received_for].flatMap(value => {
    const address = (value.match(/<([^<>]+)>\s*$/)?.[1] ?? value).trim().toLowerCase();
    return address.endsWith(suffix) ? [address.slice(0, -suffix.length)] : [];
  }))].filter(part => /^orders-[a-f0-9]{32}$/.test(part));
}
function localDate(value: string, timezone: string) {
  return new Intl.DateTimeFormat("en-CA", { timeZone: timezone, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(value));
}

export function createOrderEmailService(db: Database, options: Options | null) {
  const drafts = createDraftService(db);
  function configured() {
    if (!options) throw new HTTPException(503, { message: "Order email is not set up on this server." });
    return options;
  }
  function enqueue(userId: string, email: ReceivedSummary) {
    const received = new Date(email.created_at);
    return withUser(db, userId, tx => tx.insert(orderEmails).values({
      userId, providerId: email.id, sender: email.from.slice(0, 320), subject: email.subject.slice(0, 300),
      receivedAt: (Number.isNaN(received.valueOf()) ? new Date() : received).toISOString(),
    }).onConflictDoNothing());
  }
  function claim(userId: string) {
    return withUser(db, userId, async tx => {
      const [{ used }] = await tx.select({ used: count() }).from(orderEmails)
        .where(and(eq(orderEmails.userId, userId), gt(orderEmails.attempts, 0), gt(orderEmails.createdAt, sql`now() - interval '1 day'`)));
      if (used >= DAILY_LIMIT) return null;
      const [next] = await tx.select({ id: orderEmails.id }).from(orderEmails).where(and(eq(orderEmails.userId, userId),
        or(and(eq(orderEmails.status, "pending"), or(isNull(orderEmails.leaseUntil), lt(orderEmails.leaseUntil, sql`now()`))),
          and(eq(orderEmails.status, "processing"), lt(orderEmails.leaseUntil, sql`now()`)))))
        .orderBy(asc(orderEmails.receivedAt), orderEmails.id).limit(1).for("update", { skipLocked: true });
      if (!next) return null;
      const [row] = await tx.update(orderEmails).set({ status: "processing", attempts: sql`${orderEmails.attempts} + 1`, leaseUntil: sql`now() + interval '3 minutes'` })
        .where(and(eq(orderEmails.userId, userId), eq(orderEmails.id, next.id))).returning();
      return row;
    });
  }
  async function read(userId: string, row: typeof orderEmails.$inferSelect, { provider, reader }: Options) {
    const key = messageKey(row.providerId);
    // A crash after saving the draft must not read the message a second time:
    // different wording from the model would conflict with the saved request.
    const saved = await withUser(db, userId, tx => tx.select({ result: operations.result }).from(operations)
      .where(and(eq(operations.userId, userId), eq(operations.idempotencyKey, key), eq(operations.operationType, "draft_create"))));
    if (saved.length) return { status: "drafted" as const, draftId: (saved[0].result as OperationResults["draft_create"]).draft.id, note: null };
    const email = await provider.get(row.providerId);
    const text = emailText(email);
    if (/^forwarding-noreply@google\.com$/i.test(email.from.match(/<([^<>]+)>\s*$/)?.[1] ?? email.from.trim())) {
      const code = `${email.subject}\n${text}`.match(/(?:\(#|confirmation code:?\s*)(\d{6,12})\b/i)?.[1];
      return { status: "not_order" as const, draftId: null, note: code ? `gmail_code:${code}` : "gmail_confirmation" };
    }
    if (text.length > MAX_ORDER_TEXT) throw new OrderEmailError("too_long", true);
    const { profile, active } = await withUser(db, userId, async tx => ({
      profile: (await tx.select().from(profiles).where(eq(profiles.userId, userId)))[0],
      active: await tx.select({ id: categories.id, name: categories.name }).from(categories).where(and(eq(categories.userId, userId), isNull(categories.archivedAt))),
    }));
    const order = await reader({ subject: redactPersonalDetails(email.subject), sender: email.from, text: redactPersonalDetails(text), categories: active.map(category => category.name) });
    const input = orderDraft(order, { emailDate: localDate(row.receivedAt, profile.timezone), categories: active });
    if (!input) return { status: "not_order" as const, draftId: null, note: order.kind === "refund_or_cancellation" ? "refund" : null };
    const { draft, outcome } = await drafts.create(userId, key, "email", input);
    return { status: "drafted" as const, draftId: draft.id, note: outcome === "created" ? null : outcome };
  }
  // Handle waiting messages one at a time. Failures stay queued for a later run.
  async function process(userId: string) {
    const settings = configured();
    const started = Date.now();
    let drafted = 0;
    // Stop early enough for the last message to finish within the route's time limit.
    for (let index = 0; index < BATCH && Date.now() - started < 15_000; index++) {
      const row = await claim(userId);
      if (!row) break;
      let result: Pick<typeof orderEmails.$inferInsert, "status" | "draftId" | "note" | "leaseUntil">;
      try {
        result = { ...await read(userId, row, settings), leaseUntil: null };
        if (result.status === "drafted") drafted++;
      } catch (error) {
        const known = error instanceof OrderEmailError ? error : null;
        // Log the code only: messages and driver errors can contain private details.
        console.error("Order email failed", { reason: known?.reason ?? "unexpected", attempt: row.attempts });
        const final = known?.permanent || row.attempts >= MAX_ATTEMPTS;
        // The short wait also stops this run from picking the same message again.
        result = { status: final ? "failed" : "pending", note: known?.reason ?? "unexpected", leaseUntil: final ? null : new Date(Date.now() + 60_000).toISOString() };
      }
      // Only the current claim may finish the message.
      await withUser(db, userId, tx => tx.update(orderEmails).set(result)
        .where(and(eq(orderEmails.userId, userId), eq(orderEmails.id, row.id), eq(orderEmails.status, "processing"), eq(orderEmails.attempts, row.attempts))));
    }
    return drafted;
  }
  // Recover messages whose webhook never got through, such as while the database slept.
  async function catchUp(userId: string) {
    const { provider, domain } = configured();
    const [address] = await withUser(db, userId, tx => tx.select().from(orderAddresses).where(eq(orderAddresses.userId, userId)));
    if (!address) return;
    const started = new Date();
    const since = new Date(Math.max(Date.parse(address.syncedAt) - DAY, started.valueOf() - RETENTION));
    let after: string | undefined;
    for (let index = 0; index < 5; index++) {
      const page = await provider.list(since, after);
      if (page.data.length) {
        const known = new Set((await withUser(db, userId, tx => tx.select({ id: orderEmails.providerId }).from(orderEmails)
          .where(and(eq(orderEmails.userId, userId), inArray(orderEmails.providerId, page.data.map(email => email.id)))))).map(row => row.id));
        for (const email of page.data) {
          if (known.has(email.id)) continue;
          // The list omits received_for, which forwarded messages need.
          const full = localParts(email, domain).length ? email : await provider.get(email.id).catch(error => {
            if (error instanceof OrderEmailError && error.permanent) return null;
            throw error;
          });
          if (full && localParts(full, domain).includes(address.localPart)) await enqueue(userId, full);
        }
      }
      after = page.data.at(-1)?.id;
      if (!page.has_more || !after) {
        await withUser(db, userId, async tx => {
          await tx.update(orderAddresses).set({ syncedAt: started.toISOString() }).where(and(eq(orderAddresses.userId, userId), eq(orderAddresses.localPart, address.localPart)));
          await tx.delete(orderEmails).where(and(eq(orderEmails.userId, userId), inArray(orderEmails.status, ["drafted", "not_order", "failed"]), lt(orderEmails.receivedAt, new Date(started.valueOf() - RETENTION - DAY).toISOString())));
        });
        return;
      }
    }
  }
  return {
    state(userId: string): Promise<OrderEmailState> {
      return withUser(db, userId, async tx => {
        const [address] = await tx.select().from(orderAddresses).where(eq(orderAddresses.userId, userId));
        const messages = await tx.select({ id: orderEmails.id, sender: orderEmails.sender, subject: orderEmails.subject, receivedAt: orderEmails.receivedAt, status: orderEmails.status, note: orderEmails.note })
          .from(orderEmails).where(eq(orderEmails.userId, userId)).orderBy(desc(orderEmails.receivedAt), orderEmails.id).limit(ORDER_EMAILS_SHOWN);
        return { available: !!options, address: address && options ? `${address.localPart}@${options.domain}` : null, messages };
      });
    },
    // Repeating this request is safe: it replaces only the address it names.
    async setAddress(userId: string, replacing: string | null) {
      const { domain } = configured();
      await withUser(db, userId, async tx => {
        const localPart = `orders-${randomBytes(16).toString("hex")}`;
        if (replacing === null) await tx.insert(orderAddresses).values({ userId, localPart }).onConflictDoNothing({ target: orderAddresses.userId });
        else await tx.update(orderAddresses).set({ localPart, syncedAt: sql`now()` })
          .where(and(eq(orderAddresses.userId, userId), eq(orderAddresses.localPart, replacing.toLowerCase().replace(`@${domain.toLowerCase()}`, ""))));
      });
      return this.state(userId);
    },
    // Call only after verifying the webhook signature. Returns the accounts to process.
    async receive(email: ReceivedSummary): Promise<string[]> {
      if (!options) return [];
      const parts = localParts(email, options.domain);
      if (!parts.length) return [];
      const owners = await db.execute<{ user_id: string }>(sql`select user_id from app.order_address_owners(${sql.param(`{${parts.join(",")}}`)}::text[])`);
      for (const owner of owners) await enqueue(owner.user_id, email);
      return owners.map(owner => owner.user_id);
    },
    process,
    async sync(userId: string): Promise<OrderEmailSync> {
      configured();
      let unavailable = false;
      try { await catchUp(userId); } catch (error) {
        if (!(error instanceof OrderEmailError)) throw error;
        unavailable = true;
      }
      const drafted = await process(userId);
      if (unavailable) throw new HTTPException(503, { message: "Couldn’t check for missed order emails. Try again shortly." });
      const [{ waiting }] = await withUser(db, userId, tx => tx.select({ waiting: count() }).from(orderEmails).where(and(eq(orderEmails.userId, userId), inArray(orderEmails.status, ["pending", "processing"]))));
      return { drafted, waiting };
    },
    async retry(userId: string, id: string): Promise<OrderEmailSync> {
      configured();
      const [row] = await withUser(db, userId, tx => tx.update(orderEmails).set({ status: "pending", attempts: 0, note: null, leaseUntil: null })
        .where(and(eq(orderEmails.userId, userId), eq(orderEmails.id, id), eq(orderEmails.status, "failed"))).returning({ id: orderEmails.id }));
      if (!row) throw new HTTPException(409, { message: "Only a failed email can be tried again." });
      return { drafted: await process(userId), waiting: 0 };
    },
  };
}
export type OrderEmailService = ReturnType<typeof createOrderEmailService>;
