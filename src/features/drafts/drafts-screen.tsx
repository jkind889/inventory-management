"use client";

import { useEffect, useRef, useState } from "react";
import { Icon } from "@/components/icon";
import { WorkbenchPagination } from "@/features/collection/workbench-panels";
import { AssistantsDialog } from "./assistants-dialog";
import { OrderEmailDialog } from "./order-email-dialog";
import { api, errorMessage } from "@/lib/api";
import type { OrderEmailState, OrderEmailSync } from "@/shared/order-emails";
import { formatDate, formatMoney, ITEMS_CHANGED, parsePrice, type Category, type Profile } from "@/shared/collection";
import { MAX_DRAFT_LINES, type DraftApproval, type DraftApprovalResult, type DraftLine, type DraftSource, type DraftsResponse, type PurchaseDraft } from "@/shared/drafts";
import { getSubmissionAttempt, type SubmissionAttempt } from "@/shared/submission";

const PAGE_SIZE = 12;
const sourceLabels: Record<DraftSource, string> = { manual: "Added manually", email: "Order email", mcp: "Added via MCP" };
const actions = [["item", "Keep as item"], ["expense", "Spending only"], ["skip", "Skip"]] as const;
type Action = (typeof actions)[number][0];
type LineEdit = { key: string; source: DraftLine | null; name: string; price: string; categoryId: string; action: Action | null };

function draftTitle(draft: PurchaseDraft) {
  return draft.merchant ?? "Unknown store";
}
function lineCount(draft: PurchaseDraft) {
  return `${draft.lines.length} ${draft.lines.length === 1 ? "line" : "lines"}`;
}
function DraftReview({ draft, categories, profile, reviewed }: {
  draft: PurchaseDraft; categories: Category[]; profile: Profile; reviewed: (message: string) => void;
}) {
  // Amounts in another currency are shown for reference but never relabeled.
  const foreign = draft.currency !== null && draft.currency !== profile.currency;
  const [merchant, setMerchant] = useState(draft.merchant ?? "");
  const [occurredOn, setOccurredOn] = useState(draft.occurredOn ?? "");
  const [lines, setLines] = useState<LineEdit[]>(() => draft.lines.map(line => ({
    key: line.id, source: line, name: line.name ?? "", action: null,
    price: foreign || line.amountMinor === null ? "" : `${Math.floor(line.amountMinor / 100)}.${String(line.amountMinor % 100).padStart(2, "0")}`,
    categoryId: categories.some(category => category.id === line.suggestedCategoryId) ? line.suggestedCategoryId! : "",
  })));
  const [busy, setBusy] = useState(false);
  const [dismissing, setDismissing] = useState(false);
  const [error, setError] = useState("");
  const attempt = useRef<SubmissionAttempt | null>(null);
  const kept = lines.filter(line => line.action === "item" || line.action === "expense");
  const undecided = lines.filter(line => line.action === null).length;
  const prices = kept.map(line => parsePrice(line.price));
  const total = prices.reduce<number>((sum, price) => sum + (price ?? 0), 0);
  const unpriced = prices.filter(price => price === null).length;
  function change(key: string, values: Partial<LineEdit>) {
    setLines(current => current.map(line => line.key === key ? { ...line, ...values } : line));
  }
  async function send<T>(path: string, body: string) {
    attempt.current = getSubmissionAttempt(attempt.current, path, body);
    setBusy(true);
    setError("");
    try {
      const result = await api<T>(path, { method: "POST", body, headers: { "Idempotency-Key": attempt.current.key } });
      attempt.current = null;
      return result;
    } catch (err) {
      setError(errorMessage(err));
      setBusy(false);
      return null;
    }
  }
  async function approve(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    if (undecided) { setError(`Choose what to do with ${undecided === 1 ? "the remaining line" : `the ${undecided} remaining lines`}.`); return; }
    if (!kept.length) { setError("Every line is skipped. Dismiss the draft instead."); return; }
    const payload: DraftApproval["lines"] = [];
    for (const [index, line] of lines.entries()) {
      const lineId = line.source?.id ?? null;
      if (line.action === "skip") {
        if (lineId) payload.push({ action: "skip", lineId });
        continue;
      }
      const amountMinor = parsePrice(line.price);
      if (amountMinor === null) { setError(`Line ${index + 1} needs a price greater than zero, with up to two decimal places. Skip it if it was free.`); return; }
      payload.push({ action: line.action!, lineId, name: line.name.trim(), categoryId: line.categoryId, amountMinor });
    }
    const body: DraftApproval = { revision: draft.revision, merchant: merchant.trim() || null, occurredOn, currency: profile.currency as DraftApproval["currency"], lines: payload };
    const result = await send<DraftApprovalResult>(`/drafts/${draft.id}/approve`, JSON.stringify(body));
    if (!result) return;
    const items = result.itemIds.length, expenses = result.transactionIds.length - items;
    reviewed([items && `${items} ${items === 1 ? "item" : "items"} added`, expenses && `${expenses} recorded as spending only`].filter(Boolean).join(", ") + ".");
  }
  async function dismiss() {
    if (await send(`/drafts/${draft.id}/dismiss`, JSON.stringify({ revision: draft.revision }))) reviewed(`${draftTitle(draft)} draft dismissed.`);
  }
  return (
    <form className="draft-review" onSubmit={approve} aria-label={`Review ${draftTitle(draft)}`}>
      <h1>{draftTitle(draft)}</h1>
      <p className="inspector-meta">{draft.orderNumber ? `Order ${draft.orderNumber}` : "No order number"}<span>/</span>{sourceLabels[draft.source]}</p>
      <fieldset disabled={busy}>
        <div className="draft-header-fields">
          <label className="field"><FieldLabel text="Store" missing={draft.merchant === null} />
            <input value={merchant} maxLength={200} placeholder="Optional" onChange={e => setMerchant(e.target.value)} />
          </label>
          <label className="field"><FieldLabel text="Purchase date" missing={draft.occurredOn === null} />
            <input type="date" required min="1900-01-01" value={occurredOn} onChange={e => setOccurredOn(e.target.value)} />
          </label>
        </div>
        {foreign && <p className="draft-warning" role="note">This order is in {draft.currency}. Enter what you paid in {profile.currency}.</p>}
        {!draft.currency && draft.lines.some(line => line.amountMinor !== null) && <p className="draft-warning" role="note">The currency wasn’t found. Check that these prices are in {profile.currency}.</p>}
        <div className="draft-lines-heading">
          <h2>Lines</h2>
          {lines.length > 1 && <div className="draft-set-all" role="group" aria-label="Set every line">
            <span>Set all:</span>
            {actions.map(([value, label]) => <button key={value} type="button" className="text-button" onClick={() => setLines(current => current.map(line => ({ ...line, action: value })))}>{label}</button>)}
          </div>}
        </div>
        {!lines.length && <p className="muted">No lines were found in this order. Add what you bought, or dismiss the draft.</p>}
        <ol className="draft-lines">
          {lines.map((line, index) => {
            const skipped = line.action === "skip";
            return <li key={line.key} aria-label={`Line ${index + 1}`} data-skipped={skipped || undefined}>
              <div className="draft-line-fields">
                <label className="field"><FieldLabel text="Name" missing={line.source?.name === null} />
                  <input value={line.name} required={!skipped} disabled={skipped} maxLength={200} pattern=".*\S.*" title="Enter a name" onChange={e => change(line.key, { name: e.target.value })} />
                </label>
                <label className="field"><FieldLabel text={`Price (${profile.currency})`} missing={line.source?.amountMinor === null} />
                  <input value={line.price} required={!skipped} disabled={skipped} inputMode="decimal" maxLength={13} placeholder="0.00" onChange={e => change(line.key, { price: e.target.value })} />
                  {foreign && line.source?.amountMinor != null && <span className="field-help">Listed as {formatMoney(line.source.amountMinor, draft.currency!)}</span>}
                </label>
                <label className="field"><FieldLabel text="Category" />
                  <select value={line.categoryId} required={!skipped} disabled={skipped} onChange={e => change(line.key, { categoryId: e.target.value })}>
                    <option value="">Choose…</option>
                    {categories.map(category => <option key={category.id} value={category.id}>{category.name}</option>)}
                  </select>
                </label>
              </div>
              <div className="segmented" role="group" aria-label={`What to do with line ${index + 1}`}>
                {actions.map(([value, label]) => <button key={value} type="button" aria-pressed={line.action === value} onClick={() => change(line.key, { action: value })}>{label}</button>)}
                {!line.source && <button type="button" aria-label={`Remove line ${index + 1}`} className="draft-remove-line" onClick={() => setLines(current => current.filter(row => row.key !== line.key))}><Icon name="close" size={14} /></button>}
              </div>
            </li>;
          })}
        </ol>
        {lines.length < MAX_DRAFT_LINES && <button type="button" className="button secondary" onClick={() => setLines(current => [...current, { key: crypto.randomUUID(), source: null, name: "", price: "", categoryId: "", action: null }])}><Icon name="plus" size={14} /> Add a missing line</button>}
      </fieldset>
      <p className="draft-total" role="status">
        {kept.length} of {lines.length} kept · {formatMoney(total, profile.currency)}{unpriced ? ` · ${unpriced} without a price` : ""}{undecided ? ` · ${undecided} to decide` : ""}
      </p>
      {draft.listedTotalMinor !== null && <p className="draft-listed-total">
        The order total is {formatMoney(draft.listedTotalMinor, draft.currency ?? profile.currency)}.
        {!foreign && !undecided && !unpriced && total !== draft.listedTotalMinor && ` You’re recording ${formatMoney(Math.abs(draft.listedTotalMinor - total), profile.currency)} ${total > draft.listedTotalMinor ? "more" : "less"}.`}
      </p>}
      {error && <p className="form-message error" role="alert">{error}</p>}
      {dismissing ? (
        <div className="draft-actions" role="group" aria-label="Confirm dismissal">
          <p>Dismiss this draft? Nothing will be recorded, and later messages about this order will be ignored.</p>
          <button type="button" className="button secondary" disabled={busy} onClick={() => setDismissing(false)}>Keep draft</button>
          <button type="button" className="button primary" disabled={busy} onClick={() => void dismiss()}>{busy ? "Dismissing…" : "Dismiss draft"}</button>
        </div>
      ) : (
        <div className="draft-actions">
          <button type="button" className="button secondary" disabled={busy} onClick={() => setDismissing(true)}>Dismiss</button>
          <button className="button primary" disabled={busy}>{busy ? "Saving…" : "Approve"}</button>
        </div>
      )}
    </form>
  );
}
function FieldLabel({ text, missing = false }: { text: string; missing?: boolean }) {
  return <span>{text}{missing && <em className="draft-missing"> Not found</em>}</span>;
}

export function DraftsScreen({ profile, categories, countChanged }: {
  profile: Profile; categories: Category[]; countChanged: (count: number) => void;
}) {
  const [offset, setOffset] = useState(0);
  const [refresh, setRefresh] = useState(0);
  const [selected, setSelected] = useState<string | null>(null);
  const [notice, setNotice] = useState("");
  const [assistantsOpen, setAssistantsOpen] = useState(false);
  const [emailOpen, setEmailOpen] = useState(false);
  const reviewing = useRef(false);
  const key = `${offset}:${refresh}`;
  const [completed, setCompleted] = useState<{ key: string; result?: DraftsResponse; error?: string } | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    api<DraftsResponse>(`/drafts?limit=${PAGE_SIZE}&offset=${offset}`, { signal: controller.signal })
      .then(result => {
        if (controller.signal.aborted) return;
        setCompleted({ key, result });
        countChanged(result.total);
      })
      .catch(err => { if (!controller.signal.aborted) setCompleted({ key, error: errorMessage(err) }); });
    return () => controller.abort();
  }, [key, offset, countChanged]);
  useEffect(() => { reviewing.current = selected !== null; }, [selected]);
  function newDrafts() {
    // Reloading would discard edits in an open review.
    if (reviewing.current) setNotice("New drafts arrived. Refresh the list when you finish this one.");
    else setRefresh(value => value + 1);
  }
  useEffect(() => {
    let active = true;
    // Catch up quietly. Order email settings show any problem with this.
    api<OrderEmailState>("/drafts/email")
      .then(state => state.address ? api<OrderEmailSync>("/drafts/email/sync", { method: "POST" }) : null)
      .then(result => { if (active && result?.drafted) newDrafts(); })
      .catch(() => {});
    return () => { active = false; };
  }, []);
  const ready = completed?.key === key;
  const result = ready ? completed.result : undefined;
  const draft = result?.data.find(row => row.id === selected);
  function reload() {
    setRefresh(value => value + 1);
  }
  return (
    <div className="wants-workbench">
      {notice && <div className="notice" role="status">{notice}<button className="icon-button" aria-label="Dismiss message" onClick={() => setNotice("")}><Icon name="close" size={16} /></button></div>}
      <div className="drafts-workbench">
        <section className="drafts-list" aria-label="Drafts">
          <header><h2>Drafts</h2><div><button className="text-button" onClick={() => setAssistantsOpen(true)}>Assistants</button><button className="text-button" onClick={() => setEmailOpen(true)}>Order email</button><button className="text-button" disabled={!ready} onClick={reload}>Refresh</button></div></header>
          <div className="drafts-scroll" aria-busy={!ready}>
            {!ready ? <p className="results-message" role="status">Loading drafts…</p> : completed.error ? (
              <div className="empty-state" role="alert"><h2>Drafts couldn’t load.</h2><p>{completed.error}</p><button className="button secondary" onClick={reload}>Try again</button></div>
            ) : !result?.data.length ? (
              <div className="empty-state"><h2>Nothing to review.</h2><p>Forward your order emails and they’ll wait here until you approve them.</p></div>
            ) : (
              <ul aria-label="Drafts to review">
                {result.data.map(row => <li key={row.id}>
                  <button className="draft-row" aria-pressed={row.id === selected} onClick={() => setSelected(row.id)}>
                    <strong>{draftTitle(row)}</strong>
                    <span>{row.occurredOn ? formatDate(row.occurredOn) : "Date not found"} · {lineCount(row)}</span>
                    {row.orderNumber && <span>Order {row.orderNumber}</span>}
                  </button>
                </li>)}
              </ul>
            )}
          </div>
          <footer className="workbench-status">
            <span className="collection-count" role="status">{result ? `${result.total} to review` : ""}</span>
            {result && <WorkbenchPagination offset={offset} total={result.total} changePage={value => { setOffset(value); setSelected(null); }} />}
          </footer>
        </section>
        <section className="workbench-detail" aria-label="Draft review">
          <header className="inspector-tab"><span><Icon name="receipt" size={16} /> Draft review</span>
            {draft && <button className="icon-button" aria-label="Close draft" onClick={() => setSelected(null)}><Icon name="close" size={16} /></button>}
          </header>
          <div className="inspector-scroll">
            {draft ? <DraftReview key={`${draft.id}:${draft.revision}`} draft={draft} categories={categories} profile={profile} reviewed={message => {
              setSelected(null);
              setOffset(0);
              setNotice(message);
              reload();
              window.dispatchEvent(new CustomEvent(ITEMS_CHANGED));
            }} /> : (
              <div className="inspector-empty"><Icon name="receipt" size={32} /><h1>Select a draft</h1><p>Nothing here counts as an item or spending until you approve it.</p></div>
            )}
          </div>
        </section>
      </div>
      {assistantsOpen && <AssistantsDialog close={() => setAssistantsOpen(false)} />}
      {emailOpen && <OrderEmailDialog timezone={profile.timezone} close={() => setEmailOpen(false)} drafted={newDrafts} />}
    </div>
  );
}
