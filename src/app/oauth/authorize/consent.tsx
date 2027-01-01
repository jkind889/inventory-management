"use client";

import { useEffect, useState } from "react";
import type { Session } from "@supabase/supabase-js";
import { requestedScopes, scopeLabels, type McpScope } from "@/shared/mcp-scopes";
import { AuthDialog } from "@/features/auth/auth-dialog";
import { getBrowserClient } from "@/lib/supabase-browser";

export function Consent({ appUrl, client, query }: { appUrl: string; client: "Claude" | "Codex"; query: string }) {
  const requested = requestedScopes(new URLSearchParams(query).get("scope"));
  const [scopes, setScopes] = useState<McpScope[]>(() => requested.filter(scope => scope === "drafts"));
  const [session, setSession] = useState<Session | null>();
  const [signIn, setSignIn] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    const { data } = getBrowserClient().auth.onAuthStateChange((event, current) => {
      setSession(event === "PASSWORD_RECOVERY" ? null : current);
      if (current) setSignIn(false);
    });
    return () => data.subscription.unsubscribe();
  }, []);

  async function decide(allow: boolean) {
    if (busy || !session) return;
    setBusy(true);
    setError("");
    try {
      const response = await fetch("/oauth/consent", {
        method: "POST",
        headers: { Authorization: "Bearer " + session.access_token, "Content-Type": "application/json" },
        body: JSON.stringify({ query, allow, scopes: allow ? scopes : undefined }),
      });
      if (!response.ok) {
        setError(response.status === 400 ? `This request is invalid. Start the connection again in ${client}.`
          : "Couldn’t connect. Check that you’ve opened your inventory and try again.");
        setBusy(false);
        return;
      }
      const { redirect } = await response.json();
      window.location.replace(redirect);
    } catch {
      setError("Couldn’t reach Inventory. Try again.");
      setBusy(false);
    }
  }

  return <main className="collection-shell mcp-consent">
    <section>
      <p className="eyebrow">Inventory / Connected apps</p>
      <h1>Connect {client}?</h1>
      {session && <p>Signed in as <strong>{session.user.email}</strong></p>}
      <fieldset>
        <legend>Choose what {client} can do</legend>
        {requested.map(scope => <label key={scope}>
          <input type="checkbox" checked={scopes.includes(scope)} disabled={busy}
            onChange={() => setScopes(previous => previous.includes(scope)
              ? previous.filter(value => value !== scope) : [...previous, scope])} />
          {scopeLabels[scope]}
        </label>)}
      </fieldset>
      <p>Reads are automatic. Review each creation or edit in chat. Edits must show the old and new values. Keep approval tools set to ask every time. Inventory can’t verify what you said in chat.</p>
      <p className="muted">You can disconnect anytime under Drafts → Assistants.</p>
      {error && <p role="alert">{error}</p>}
      {session === undefined ? <p role="status">Checking sign-in…</p> : session ?
        <div><button className="button secondary" disabled={busy} onClick={() => decide(false)}>Cancel</button>
          <button className="button primary" disabled={busy || !scopes.length} onClick={() => decide(true)}>Allow access</button></div>
        : <button className="button primary" onClick={() => setSignIn(true)}>Sign in to Inventory</button>}
    </section>
    {signIn && <AuthDialog appUrl={appUrl} close={() => setSignIn(false)} onRecovered={() => setSignIn(false)} />}
  </main>;
}
