"use client";

import { useEffect, useState } from "react";
import type { Session } from "@supabase/supabase-js";
import { AuthDialog } from "@/features/auth/auth-dialog";
import { getBrowserClient } from "@/lib/supabase-browser";

export function Consent({ appUrl, client, query }: { appUrl: string; client: "Claude" | "Codex"; query: string }) {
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
        body: JSON.stringify({ query, allow }),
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
      <p>{client} can read your categories and pending drafts, create drafts and correct their details.</p>
      <p>Approving a draft in chat adds spending and any items you choose. Keep <strong>Approve one purchase</strong> set to ask every time in {client}. Inventory can’t verify what you said in chat.</p>
      <p className="muted">You can disconnect anytime under Drafts → Assistants.</p>
      {error && <p role="alert">{error}</p>}
      {session === undefined ? <p role="status">Checking sign-in…</p> : session ?
        <div><button className="button secondary" disabled={busy} onClick={() => decide(false)}>Cancel</button>
          <button className="button primary" disabled={busy} onClick={() => decide(true)}>Allow access</button></div>
        : <button className="button primary" onClick={() => setSignIn(true)}>Sign in to Inventory</button>}
    </section>
    {signIn && <AuthDialog appUrl={appUrl} close={() => setSignIn(false)} onRecovered={() => setSignIn(false)} />}
  </main>;
}
