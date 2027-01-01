# Purchase drafts

A draft is a purchase waiting for review. It never counts as an item, spending,
or a total until it is approved. The Drafts screen is the only place drafts
become records.

Forwarded order emails create drafts automatically; see
[order-emails.md](order-emails.md). MCP is a later phase and will call the same
service described here.

## Creating a draft

Every source calls `createDraftService(db).create(userId, key, source, input)`.

- `source` is `manual`, `email`, or `mcp`. The server sets it from how the
  request arrived. Requests cannot claim one; `POST /api/drafts` is always `manual`.
- `input` must pass `draftInput` in `src/shared/drafts.ts`. Unknown values are
  null. Callers must not guess a name, price, date, or currency.
- Each line needs a name or an amount. Amounts are the line total in minor units.
- `listedTotalMinor` is the total printed on the order. The review screen compares
  it with the kept lines. It is never recorded as spending.
- A suggested category must be an active category of the same account.
- Only the app's supported currencies are accepted. For any other currency, leave
  the currency and the amounts null.
- `key` is a UUID. Automated callers must derive it from the provider's message
  ID so redelivery replays the first result.

## Several messages about one order

Drafts match on store and order number, ignoring case, spaces, and punctuation.
Both must be present. A unique index enforces one draft per order and account.

| Existing draft | Result |
| --- | --- |
| None | `created` |
| Pending | `merged`, or `unchanged` when there is nothing new |
| Approved or dismissed | `already_reviewed`; nothing changes |

Merging fills missing values and adds lines with new names. It never overwrites a
known value. Amounts in a different currency are left out.

Known limits:

- A store written two ways, such as "Example" and "Example Market", makes two
  drafts. Order email removes endings such as ".com" and "Inc." first.
- An item described differently in two messages appears as two lines. The
  reviewer skips the repeat.
- Items first mentioned after an order was reviewed are ignored.

## Reviewing

Each line becomes an item with its purchase, spending only, or nothing. Approval
covers the whole draft in one transaction through the same code as
`POST /api/purchases` and `POST /api/expenses`. The reviewer can add lines the
source missed. The order number is saved in the purchase note.

Approval needs a date, and a name, category, and price above zero for each kept
line. Prices are in the account currency. For an order in another currency, the
screen shows the listed amount and asks for the amount paid.

Approve and dismiss send the draft's `revision`. If a message changed the draft
after it was opened, they return 409 and the reviewer reloads it. Reviews are
final. Edits live in the open form only; switching drafts or reloading discards
them. The request key is kept while the form stays open.

## Backups and exports

Drafts are excluded from the ZIP backup and the CSV archive. They are not yet
records, and including them would need a new backup version. Approved purchases
are included as usual. After restoring into another account, pending drafts are
gone, and that account no longer remembers which orders were reviewed.

## Rollout

Apply `supabase/migrations/20261231120000_purchase_drafts.sql` before deploying
this code. It adds two tables with RLS and three operation types, and changes no
existing rows. It is applied to the configured hosted project.
