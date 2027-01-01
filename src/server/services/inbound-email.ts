import "server-only";
import { z } from "zod";
import { OrderEmailError } from "./order-reader";

const recipients = z.array(z.string()).nullish().transform(value => value ?? []);
// Forwarded mail keeps its original "to"; received_for holds the address it reached.
const summary = z.object({ from: z.string(), subject: z.string().nullish().transform(value => value ?? ""), created_at: z.string(), to: recipients, cc: recipients, bcc: recipients, received_for: recipients });
export const receivedEvent = summary.extend({ email_id: z.string().min(1).max(200) });
const listed = summary.extend({ id: z.string().min(1).max(200) });
const received = listed.extend({ html: z.string().nullish().transform(value => value ?? null), text: z.string().nullish().transform(value => value ?? null) });
const page = z.object({ has_more: z.boolean(), data: z.array(listed) });
export type ReceivedSummary = z.infer<typeof listed>;
export type ReceivedEmail = z.infer<typeof received>;
export type InboundProvider = {
  get: (id: string) => Promise<ReceivedEmail>;
  list: (since: Date, after?: string) => Promise<z.infer<typeof page>>;
};

export function createResendInbound(key: string, request: typeof fetch = fetch): InboundProvider {
  async function read<T>(path: string, schema: z.ZodType<T>): Promise<T> {
    let response: Response;
    try {
      response = await request(`https://api.resend.com/emails/receiving${path}`, { headers: { Authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(15_000), cache: "no-store" });
    } catch { throw new OrderEmailError("provider_unavailable", false); }
    // A missing message has passed the provider's retention period.
    if (!response.ok) throw new OrderEmailError("provider_unavailable", response.status === 404);
    const body = schema.safeParse(await response.json().catch(() => null));
    if (!body.success) throw new OrderEmailError("provider_unavailable", false);
    return body.data;
  }
  return {
    get: id => read(`/${encodeURIComponent(id)}?html_format=cid`, received),
    list: (since, after) => read(`?${new URLSearchParams({ limit: "100", start_date: since.toISOString(), ...(after ? { after } : {}) })}`, page),
  };
}
