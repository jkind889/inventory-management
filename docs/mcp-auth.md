# Connect Claude to purchase drafts

Apply `supabase/migrations/20270101051705_draft_replacement.sql` followed by
`supabase/migrations/20270101051706_mcp_grants.sql` before deploying the connector. Both are applied to the hosted project. Keep the Supabase OAuth server and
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
   and enter the same client ID and secret. The only registered redirect URI is
   `https://claude.ai/api/mcp/auth_callback`.
4. Choose **Connect**, check the account on the inventory consent page and
   allow access. Set the approval tool to ask each time. Confirm that listing
   drafts works before trying a purchase. The server cannot verify a chat
   confirmation. Keep the approval tool disabled in unattended workflows.

## Session behavior

Only the app's verified Supabase session can grant or revoke access. Claude receives
a single-use, two-minute authorization code bound to S256 PKCE. Either HTTP Basic
or form client credentials are supported. The single scope is `drafts`. Access
tokens last one hour. Each refresh replaces both tokens and extends the refresh
window to 90 days. Only credential digests are stored. If a token exchange
succeeds but the response is lost, reconnect to issue fresh credentials.

Each inventory account has one active connection. Completing another connection
replaces it. Disconnecting in the inventory app invalidates the tokens and any
pending code immediately. Signing out of the website alone leaves Claude connected.
Rotating the configured secret and redeploying invalidates credentials for all
accounts on that deployment. Reconnect using the new secret.

## Local verification

Use the local database and Auth values from `.env.test.local`. Export matching
`APP_URL` and `MCP_ORIGIN` (for example `http://127.0.0.1:3019`), a test
`MCP_CLIENT_ID` and a disposable random `MCP_CLIENT_SECRET` in both shells.
Run `node --env-file=.env.test.local node_modules/next/dist/bin/next dev -H 127.0.0.1 -p 3019`,
then `node --env-file=.env.test.local tests/mcp.browser.mjs`. The browser
test intercepts the Claude callback and uses the official MCP client to test
all five tools locally. It does not exercise Claude's model or permission UI.
