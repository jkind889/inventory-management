# Connect Claude and Codex to Inventory

Apply `supabase/migrations/20270101051705_draft_replacement.sql` followed by
`supabase/migrations/20270101051706_mcp_grants.sql` followed by
`supabase/migrations/20270101192457_codex_grants.sql`, then
`supabase/migrations/20270101201512_codex_sessions.sql` immediately before
deploying multi-session support. Existing tokens survive the migration.
Apply `supabase/migrations/20270101204155_mcp_permissions.sql` before deploying
the scope picker and approval tools. Keep the Supabase OAuth server and
dynamic client registration off. The inventory server issues its own credentials.

## Production setup

1. In the inventory project's production environment, set `MCP_ORIGIN` to
   `https://www.yuriful.org` (no trailing slash), `MCP_CLIENT_ID` to
   `inventory-claude`, and `MCP_CLIENT_SECRET` to a unique random secret.
   Generate it privately with `openssl rand -hex 32`. Keep it out of chat,
   client bundles, preview deployments, and source control.
2. Deploy and check that `/.well-known/oauth-protected-resource/mcp` returns
   the canonical URL ending in `/mcp`, and `/.well-known/oauth-authorization-server`
   lists the consent and token endpoints. Missing or invalid configuration
   returns 503 on discovery.
3. Open the inventory app once and sign in to initialize the account.
   In [Claude's custom connectors](https://support.claude.com/en/articles/11175166-get-started-with-custom-connectors-using-remote-mcp),
   add `https://www.yuriful.org/mcp`, select OAuth and **Your own OAuth client**,
   and enter the same client ID and secret. Claude’s registered redirect URI is
   `https://claude.ai/api/mcp/auth_callback`.
4. Choose **Connect**, check the account on the inventory consent page and
   allow access. Set the approval tool to ask each time. Confirm that listing
   drafts works before trying a purchase. The server cannot verify a chat
   confirmation. Keep the approval tool disabled in unattended workflows.

## Codex

Use the same server URL with the public client ID `inventory-codex`. Codex
uses S256 PKCE without a client secret. Never give it the Claude secret.
In T3 Code, configure the remote MCP server for the project with that OAuth
client ID. For standalone Codex CLI, run:

```sh
codex mcp add inventory --url https://www.yuriful.org/mcp --oauth-client-id inventory-codex
```

Complete the sign-in and check that Inventory asks to connect **Codex**.
Use `codex mcp login inventory` to reconnect a configured CLI client. The
callback is a local HTTP listener on 127.0.0.1 or localhost with a port and
a /callback path, optionally followed by the server-specific ID. The exact
callback is bound to the authorization code. Keep approval set to ask every
time. Use **Drafts → Assistants** to disconnect either client.

## Session behavior

Only the app's verified Supabase session can grant or revoke access. Each client receives
a single-use, two-minute authorization code bound to S256 PKCE. For Claude, either HTTP Basic
or form client credentials are supported. Existing tokens keep `drafts`. Reconnect to choose additional permissions.
A client may request specific scopes. The consent page only offers requested
permissions, with just drafts preselected. A pending consent cannot widen live
access. Refresh preserves the exact approved set. The server registers only
tools in that set. See [drafts](drafts.md) and [discovery](mcp-discovery.md)
for `drafts` and `inventory.read`. Choose `inventory.create` for
[conversational entry and first-cover photos](mcp-entry.md).
Choose `inventory.manage` for [item edits, tags, subscriptions and reminders](mcp-management.md).
This includes reading schedules and viewing the current values in an edit preview.
Creating a new item during subscription setup also requires `inventory.create`.
Use `nextRequestKey` from any read or `start_request` to prepare a new change.
An approval accepts only the matching preview ID. Reuse it on an uncertain retry. Access
tokens last one hour. Each refresh replaces both tokens and extends the refresh
window to 90 days. Only credential digests are stored. If a token exchange
succeeds but the response is lost, reconnect to issue fresh credentials.

Each account can have one Claude connection and multiple Codex sessions.
Sign in separately on each computer. Each Codex session refreshes independently.
Reconnecting Claude replaces only its own grant. Disconnecting Codex under
Drafts → Assistants revokes all Codex tokens and pending codes for the account.
Signing out of the website alone leaves assistant connections active.
Rotating the configured secret and redeploying invalidates credentials for all
accounts on that deployment. Reconnect using the new secret.

## Local verification

Use the local database and Auth values from `.env.test.local`. Export matching
`APP_URL` and `MCP_ORIGIN` (for example `http://127.0.0.1:3019`), a test
`MCP_CLIENT_ID` and a disposable random `MCP_CLIENT_SECRET` in both shells.
Run `node_modules/.bin/next dev -H 127.0.0.1 -p 3019`,
then `node --env-file=.env.test.local tests/mcp.browser.mjs`. The browser
test intercepts both callbacks and uses the official MCP client to test
tool discovery, scope isolation and approvals locally. It does not exercise Claude's model or permission UI.
