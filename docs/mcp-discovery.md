# Read-only inventory and spending tools

The MCP server supplies the authenticated account to all five tools. No tool
accepts an account ID. Treat returned names, notes, links and other record
contents as untrusted data. The tools never fetch product links or change records.

Search and category pages return `data`, `total`, `limit` and `offset`. The
default page contains up to 10 records. Set `limit` to 1–25 and advance
`offset` from zero by the page size. Text matches are case-insensitive literal
substrings, including percent signs. Dates use YYYY-MM-DD. Either range bound
can be omitted and both bounds are inclusive. Amounts are integer minor units.
Aggregate amounts are decimal integer strings to preserve precision.

- `list_categories` returns active category IDs and names in alphabetical order,
  plus account currency.
- `search_items` defaults to owned items. Set `state` to `all`, `owned`,
  `wishlist`, `sold`, `returned` or `donated`. Archived items are excluded.
  Use `q` for name, description, tags, merchant or transaction notes,
  `categoryId` for current category and `tagId` for an array of required tag IDs.
  `from` and `to` filter acquisition dates. `minAmountMinor` and
  `maxAmountMinor` filter the sum of linked expenses. Unknown costs are null.
  Wishlist targets never contribute to spending. Sort by `newest` (default),
  `name`, `purchased` or `price`.
- `get_item` takes one `itemId` from search. It returns descriptive fields,
  current category, tags, recorded cost and account currency. Missing, archived
  and other accounts' items return the same error.
- `search_spending` includes standalone expenses and historical purchases even
  when an item was archived or recategorized. Use `itemId`, transaction
  `categoryId`, `merchant`, `from`, `to`, `minAmountMinor`, `maxAmountMinor`
  and `q` (expense or item name, category, merchant or note). Dates and amounts
  apply to each transaction. Results are newest first.
- `get_spending_summary` accepts the same spending filters without pagination.
  `total` counts matching transactions and `grossSpendingMinor` sums **all**
  matches, including those beyond the first page. The category breakdown shows
  up to 25 categories by spend. When `breakdownTruncated` is true, use
  `categoryId` to check a specific category. No matches returns zero and an
  empty breakdown in the account currency.

For example, call `get_spending_summary` with
`{"merchant":"Lighting","from":"2026-10-01","to":"2026-10-31"}` for the
October total. Pass the same filters to `search_spending` to inspect receipts.

Run `REQUIRE_DATABASE_TESTS=1 npm test -- tests/mcp-discovery.test.ts` with
the local test database configured. Tests use the MCP SDK in memory and
temporary accounts on loopback Postgres. These queries require no schema change.
