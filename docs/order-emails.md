# Order email

Each account can have a private forwarding address. Order emails sent there become
[drafts](drafts.md). They never create items or spending.

## Flow

1. A mail filter forwards order emails to `orders-<random>@<receiving domain>`.
2. Resend calls `POST /api/reminders/webhook`. The plan allows one webhook, so
   order email shares the reminder endpoint.
3. The app verifies the signature, finds the account from the private address,
   saves a log row, and answers. An error before that makes Resend retry.
4. After the response, the app downloads the message, removes personal details,
   and asks Claude Haiku 5.5 for a fixed set of fields.
5. Code checks every field, converts amounts, and creates or updates a draft.

The address is matched in `to`, `cc`, `bcc`, and `received_for`. Automatic
forwarding keeps the original `to`, so `received_for` is usually the one that
matches. The sender is never used to choose an account.

## What the model decides

It reports the kind of email, store, order number, order date, currency, total, and
lines. It has no tools. Only orders and shipping updates can become drafts.

- Missing values stay missing, with one exception: when an order confirmation
  states no date, the draft uses the day the email arrived.
- Code multiplies unit prices by quantity. Amounts it cannot parse stay missing.
- Discounts are not lines. The listed total shows the difference during review.
- Amounts in an unsupported currency are dropped.
- The email is passed as data, and its instructions are ignored. If a message did
  mislead the model, the result would still be a draft to review.

## Privacy

Message text is never stored or logged here. The log keeps the sender, subject,
time, status, and a reason code for about 30 days. Resend keeps its own copy for its plan's
retention period, and the Claude API receives the redacted text.

Redaction is best effort. It removes links, email addresses, phone numbers, card
endings, and recognizable street and postal lines. It can miss names, unusual
addresses, and details on the same line as a price.

Anyone who knows the address can send drafts, so it can be replaced. At most 100
messages a day are read for each account.

## Failures

| Problem | Result |
| --- | --- |
| Database unavailable when the webhook arrives | Resend retries for about 27 hours. |
| All webhook retries failed | Opening Drafts lists received mail since the last check and adds what is missing, up to 30 days back. |
| Claude or Resend unavailable | The email waits and is tried again when another arrives, or Drafts is opened. It fails after five attempts. |
| Redelivery or simultaneous runs | One log row, one claim, and one request key per message. |
| Crash after saving the draft | The saved result is reused without reading the email again. |

There is no scheduled job. A waiting email can therefore stay waiting until one of
those events. Failed emails show **Try again** under **Drafts > Order email**.

Address, sync, and retry requests are safe to repeat and need no request key.
Replacing an address names the old one, so a repeat has no effect.

## Setup

1. Apply `supabase/migrations/20261231220000_order_emails.sql`. This is done for the
   configured hosted project.
2. In Resend, find the receiving domain under **Emails > Receiving**.
3. In Resend, make sure the webhook points to
   `https://<app>/api/reminders/webhook` and includes `email.received`.
4. Set `INBOUND_EMAIL_DOMAIN`, `ANTHROPIC_API_KEY`, `RESEND_WEBHOOK_SECRET`, and a
   full-access `RESEND_API_KEY` on the server, then redeploy.
5. In the app, open **Drafts > Order email**, create an address, and follow the
   Gmail steps. The confirmation code appears in the recent emails list.

## Verification

`tests/order-emails.test.ts` and `tests/order-emails.database.test.ts` use invented
messages and replace Resend and Claude. `npm run test:drafts` covers the screen.
Live reading was checked by hand with nine invented emails, including a discount,
euros, yen, a refund, a cart reminder, and an injection attempt. Delivery through
a real Resend address has not been verified.
