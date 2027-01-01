import { handle } from "hono/vercel";
import { createApi } from "@/server/api/app";
import { verifyToken } from "@/server/api/auth";
import { getDatabase } from "@/server/db/client";
import { createInventoryService } from "@/server/services/inventory";
import { createDraftService } from "@/server/services/drafts";
import { createResendInbound } from "@/server/services/inbound-email";
import { createOrderEmailService } from "@/server/services/order-emails";
import { createOrderReader } from "@/server/services/order-reader";
import { after } from "next/server";
import { createPhotoService } from "@/server/services/photos";
import { createPhotoStorage } from "@/server/services/photo-storage";
import { createSubscriptionService } from "@/server/services/subscriptions";
import { createReminderEmailService } from "@/server/services/reminder-email";
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
// Reading order emails waits on the email provider and the model.
export const maxDuration = 60;
function orderEmails() {
  const key = process.env.RESEND_API_KEY || process.env.RESEND_API, domain = process.env.INBOUND_EMAIL_DOMAIN;
  return createOrderEmailService(getDatabase(), key && domain && process.env.ANTHROPIC_API_KEY
    ? { domain, provider: createResendInbound(key), reader: createOrderReader() } : null);
}
const app = createApi({ verifyToken, service: () => createInventoryService(getDatabase()), photos: token => createPhotoService(getDatabase(), createPhotoStorage(token)),
  orderEmails, defer: task => after(task), drafts: () => createDraftService(getDatabase()), subscriptions: () => createSubscriptionService(getDatabase()), reminderEmail: () => createReminderEmailService(getDatabase()) });
export const GET = handle(app);
export const POST = handle(app);

export const DELETE = handle(app);
export const PATCH = handle(app);
export const PUT = handle(app);
