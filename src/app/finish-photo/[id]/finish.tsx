"use client";

import { useEffect, useState } from "react";
import type { Session } from "@supabase/supabase-js";
import Link from "next/link";
import { AuthDialog } from "@/features/auth/auth-dialog";
import { getBrowserClient } from "@/lib/supabase-browser";

export function FinishPhoto({ id, appUrl }: { id: string; appUrl: string }) {
  const [session, setSession] = useState<Session | null>();
  const [signIn, setSignIn] = useState(false);
  useEffect(() => {
    const { data } = getBrowserClient().auth.onAuthStateChange((event, current) => {
      setSession(event === "PASSWORD_RECOVERY" ? null : current);
      if (current) setSignIn(false);
    });
    return () => data.subscription.unsubscribe();
  }, []);
  return <main className="collection-shell mcp-consent">
    <section>
      <p className="eyebrow">Inventory / Photos</p>
      <h1>Attach cover photo</h1>
      {session === undefined ? <p role="status">Checking sign-in…</p> : session
        ? <Upload key={session.user.id + id} id={id} token={session.access_token} />
        : <button className="button primary" onClick={() => setSignIn(true)}>Sign in to Inventory</button>}
      <Link href="/">Back to inventory</Link>
    </section>
    {signIn && <AuthDialog appUrl={appUrl} close={() => setSignIn(false)} onRecovered={() => setSignIn(false)} />}
  </main>;
}

function Upload({ id, token }: { id: string; token: string }) {
  const [details, setDetails] = useState<{ name: string; url: string }>();
  const [error, setError] = useState("");
  const [state, setState] = useState<"ready" | "saving" | "done">("ready");
  const endpoint = "/finish-photo/" + encodeURIComponent(id) + "/upload";
  useEffect(() => {
    const controller = new AbortController();
    fetch(endpoint, { signal: controller.signal, headers: { Authorization: "Bearer " + token } })
      .then(response => response.json()).then(data => {
        if (controller.signal.aborted) return;
        if (data.error) setError(data.error);
        else { setDetails(data); setError(""); }
      }).catch(() => { if (!controller.signal.aborted) setError("Couldn’t load this approval. Reload to retry."); });
    return () => controller.abort();
  }, [endpoint, token]);
  async function attach() {
    setState("saving");
    setError("");
    try {
      const response = await fetch(endpoint, { method: "POST", headers: { Authorization: "Bearer " + token } });
      const data = await response.json();
      if (!response.ok) { setError(data.error); setState("ready"); return; }
      setState("done");
    } catch { setError("Couldn’t confirm the upload. Try again."); setState("ready"); }
  }
  if (state === "done") return <p role="status">Photo saved for {details?.name}.</p>;
  return <>
    {details ? <>
      <p>Add the first cover for <strong>{details.name}</strong> from this link?</p>
      <code>{details.url}</code>
      <button className="button primary" disabled={state === "saving"} onClick={attach}>
        {state === "saving" ? "Attaching…" : "Attach photo"}
      </button>
    </> : !error && <p role="status">Loading approved photo…</p>}
    {error && <p role="alert">{error}</p>}
  </>;
}
