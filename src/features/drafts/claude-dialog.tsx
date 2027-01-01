"use client";

import { useEffect, useState } from "react";
import { Dialog } from "@/components/dialog";
import { getBrowserClient } from "@/lib/supabase-browser";

async function connection(method: "GET" | "DELETE", signal?: AbortSignal) {
  const { data: { session } } = await getBrowserClient().auth.getSession();
  if (!session) throw new Error();
  const response = await fetch("/oauth/consent", {
    method, signal, headers: { Authorization: "Bearer " + session.access_token },
  });
  if (!response.ok) throw new Error();
  return method === "GET" && (await response.json()).connected;
}

export function ClaudeDialog({ close }: { close: () => void }) {
  const [connected, setConnected] = useState<boolean>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    const controller = new AbortController();
    connection("GET", controller.signal).then(setConnected).catch(() => {
      if (!controller.signal.aborted) setError("Couldn’t check the connection. Reopen this dialog to retry.");
    });
    return () => controller.abort();
  }, []);
  async function disconnect() {
    setBusy(true);
    setError("");
    try { await connection("DELETE"); setConnected(false); }
    catch { setError("Couldn’t disconnect Claude. Try again."); }
    finally { setBusy(false); }
  }
  return <Dialog title="Claude" close={close} busy={busy}>
    <div className="mcp-settings">
      {connected === undefined ? !error && <p>Checking connection…</p> : connected ? <>
        <p>Claude is connected. Send a receipt or order screenshot in chat to fill in a draft.</p>
        <p>Keep the approval tool set to ask every time. Approvals record spending and any items you choose.</p>
        <button className="button secondary" disabled={busy} onClick={disconnect}>Disconnect Claude</button>
      </> : <>
        <p role="status">Claude is disconnected.</p>
        <p>To connect, add this custom connector in Claude with the client ID and secret from your server settings.</p>
        <code>{window.location.origin}/mcp</code>
      </>}
      {error && <p role="alert">{error}</p>}
    </div>
  </Dialog>;
}
