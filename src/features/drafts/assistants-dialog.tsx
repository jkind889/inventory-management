"use client";

import { useEffect, useState } from "react";
import { Dialog } from "@/components/dialog";
import { getBrowserClient } from "@/lib/supabase-browser";

const assistants = { claude: "Claude", codex: "Codex" };
type Assistant = keyof typeof assistants;

async function connection(client?: Assistant, signal?: AbortSignal) {
  const { data: { session } } = await getBrowserClient().auth.getSession();
  if (!session) throw new Error();
  const response = await fetch(client ? "/oauth/consent?client=" + client : "/oauth/consent", {
    method: client ? "DELETE" : "GET", signal, headers: { Authorization: "Bearer " + session.access_token },
  });
  if (!response.ok) throw new Error();
  return response;
}

export function AssistantsDialog({ close }: { close: () => void }) {
  const [connected, setConnected] = useState<Record<Assistant, boolean>>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    const controller = new AbortController();
    connection(undefined, controller.signal).then(response => response.json()).then(status => {
      if (!controller.signal.aborted) setConnected({ claude: status.connected, codex: status.codexConnected });
    }).catch(() => {
      if (!controller.signal.aborted) setError("Couldn’t check the connections. Reopen this dialog to retry.");
    });
    return () => controller.abort();
  }, []);
  async function disconnect(client: Assistant) {
    setBusy(true);
    setError("");
    try {
      await connection(client);
      setConnected(previous => previous && { ...previous, [client]: false });
    } catch { setError(`Couldn’t disconnect ${assistants[client]}. Try again.`); }
    finally { setBusy(false); }
  }
  return <Dialog title="Assistants" close={close} busy={busy}>
    <div className="mcp-settings">
      {!connected ? !error && <p>Checking connections…</p> : <>
        <p>Send a receipt or order screenshot in chat to fill in a draft. Keep purchase approval set to ask every time.</p>
        {(["claude", "codex"] as const).map(client => <div key={client} className="mcp-connection">
          <p role="status"><strong>{assistants[client]}</strong> is {connected[client] ? "connected" : "disconnected"}.</p>
          {connected[client] && <button className="button secondary" disabled={busy} onClick={() => disconnect(client)}>{client === "codex" ? "Disconnect all Codex sessions" : "Disconnect Claude"}</button>}
        </div>)}
        {(!connected.claude || !connected.codex) && <>
          <p>Use this MCP server address to connect from your assistant.</p>
          <code>{window.location.origin}/mcp</code>
          {!connected.claude && <p>For Claude, use the client ID and secret from your server settings.</p>}
          {!connected.codex && <p>For Codex, use client ID <code>inventory-codex</code> without a secret.</p>}
        </>}
      </>}
      {error && <p role="alert">{error}</p>}
    </div>
  </Dialog>;
}
