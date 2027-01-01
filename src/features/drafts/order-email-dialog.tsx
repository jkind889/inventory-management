"use client";

import { useEffect, useState } from "react";
import { Dialog } from "@/components/dialog";
import { api, errorMessage } from "@/lib/api";
import type { OrderEmail, OrderEmailState, OrderEmailSync } from "@/shared/order-emails";

const notes: Record<string, string> = {
  merged: "Added to an existing draft",
  unchanged: "Nothing new for its draft",
  already_reviewed: "You already reviewed this order",
  refund: "Refund or cancellation",
  gmail_confirmation: "Gmail confirmation",
  too_long: "Too long to read",
  unreadable: "Couldn’t be read",
  reader_unavailable: "Claude couldn’t be reached",
  provider_unavailable: "The email couldn’t be downloaded",
};
const statuses: Record<OrderEmail["status"], string> = { pending: "Waiting", processing: "Reading…", drafted: "Draft ready", not_order: "Not an order", failed: "Couldn’t be read" };
function describe(message: OrderEmail) {
  if (message.note?.startsWith("gmail_code:")) return `Gmail confirmation code: ${message.note.slice(11)}`;
  return (message.note && notes[message.note]) || statuses[message.status];
}
export function OrderEmailDialog({ timezone, close, drafted }: { timezone: string; close: () => void; drafted: () => void }) {
  const [state, setState] = useState<OrderEmailState | null>(null);
  const [busy, setBusy] = useState(false);
  const [replacing, setReplacing] = useState(false);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    api<OrderEmailState>("/drafts/email", { signal: controller.signal })
      .then(result => { if (!controller.signal.aborted) setState(result); })
      .catch(err => { if (!controller.signal.aborted) setError(errorMessage(err)); });
    return () => controller.abort();
  }, [attempt]);
  async function run(task: () => Promise<void>) {
    setBusy(true);
    setError("");
    try { await task(); } catch (err) { setError(errorMessage(err)); } finally { setBusy(false); }
  }
  const setAddress = (current: string | null) => run(async () => {
    setState(await api<OrderEmailState>("/drafts/email/address", { method: "POST", body: JSON.stringify({ replacing: current }) }));
    setReplacing(false);
    setCopied(false);
  });
  const check = (path: string) => run(async () => {
    try {
      const result = await api<OrderEmailSync>(path, { method: "POST" });
      if (result.drafted) drafted();
    } finally { setAttempt(value => value + 1); }
  });
  const received = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit", timeZone: timezone });
  return (
    <Dialog title="Order email" close={close} busy={busy}>
      {!state ? !error && <p role="status">Loading…</p> : !state.available ? (
        <p>Order email isn’t set up on this server yet. It needs a receiving domain and a Claude API key.</p>
      ) : !state.address ? <>
        <p>Get a private address and forward order confirmations to it. Each one becomes a draft for you to review.</p>
        <p className="field-help">Forwarded emails pass through Resend and the Claude API. Links, phone numbers, email addresses, and recognizable street addresses are removed before Claude reads them. This app doesn’t keep the email text.</p>
        <div className="dialog-actions"><button className="button primary" disabled={busy} onClick={() => void setAddress(null)}>{busy ? "Creating…" : "Create address"}</button></div>
      </> : <>
        <label className="field">Your forwarding address<input readOnly value={state.address} onFocus={e => e.target.select()} /></label>
        <div className="order-email-actions">
          <button className="button secondary" disabled={busy} onClick={() => void run(async () => { await navigator.clipboard.writeText(state.address!); setCopied(true); })}>{copied ? "Copied" : "Copy address"}</button>
          {replacing ? <>
            <button className="button primary" disabled={busy} onClick={() => void setAddress(state.address)}>Replace it</button>
            <button className="button secondary" disabled={busy} onClick={() => setReplacing(false)}>Keep it</button>
          </> : <button className="button secondary" disabled={busy} onClick={() => setReplacing(true)}>Replace address</button>}
        </div>
        <p className="field-help">{replacing ? "The current address will stop working, and you’ll need to update your forwarding." : "Keep this private. Anyone who has it can send drafts here, but can’t see or record anything."}</p>
        <h3>Gmail setup</h3>
        <ol className="order-email-steps">
          <li>In Gmail settings, open Forwarding and add this address.</li>
          <li>Gmail sends a confirmation code. Select Check now, then copy the code from the list below.</li>
          <li>Create a filter for your stores’ order emails and choose to forward them here. Leave “forward a copy of all mail” off.</li>
        </ol>
        <div className="order-email-heading"><h3>Recent emails</h3><button className="button secondary" disabled={busy} onClick={() => void check("/drafts/email/sync")}>{busy ? "Checking…" : "Check now"}</button></div>
        {!state.messages.length ? <p className="muted">Nothing received yet.</p> : <ul className="order-email-list" aria-label="Recent emails">
          {state.messages.map(message => <li key={message.id}>
            <div><strong>{message.subject || "No subject"}</strong><span>{message.sender} · {received.format(new Date(message.receivedAt))}</span><span data-failed={message.status === "failed" || undefined}>{describe(message)}</span></div>
            {message.status === "failed" && <button className="text-button" disabled={busy} onClick={() => void check(`/drafts/email/messages/${message.id}/retry`)}>Try again</button>}
          </li>)}
        </ul>}
      </>}
      {error && <p className="form-message error" role="alert">{error}</p>}
    </Dialog>
  );
}
