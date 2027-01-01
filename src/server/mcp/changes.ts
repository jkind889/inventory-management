import { and, eq } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { withUser, type Database, type UserTransaction } from "../db/client";
import { operations, type OperationResults } from "../db/schema";
import { withIdempotency } from "../services/idempotency";
import type { PhotoStorage } from "../services/photo-storage";
import { getAppUrl } from "../app-url";

export type Change = {
  name: string;
  description: string;
  schema: z.ZodType;
  preview(tx: UserTransaction, userId: string, input: unknown): Promise<Record<string, unknown>>;
  apply(db: Database, userId: string, key: string, input: unknown, summary: Record<string, unknown>, storage?: PhotoStorage): Promise<unknown>;
};
type Respond = (run: () => Promise<unknown>) => Promise<{ content: { type: "text"; text: string }[]; isError?: boolean }>;

export async function prepareChange(db: Database, userId: string, key: string, change: Change, raw: unknown) {
  const input = change.schema.parse(raw);
  const action = change.name;
  const result = await withIdempotency(db, userId, key, "mcp_preview", { action, input }, async tx => ({
    action, input, summary: await change.preview(tx, userId, input),
  }));
  return { previewId: key, action, summary: result.summary, replayed: result.replayed };
}

async function savedPreview(db: Database, userId: string, previewId: string, change: Change) {
  const [receipt] = await withUser(db, userId, tx => tx.select().from(operations).where(and(
    eq(operations.userId, userId), eq(operations.idempotencyKey, previewId), eq(operations.operationType, "mcp_preview"),
  )));
  const saved = receipt?.result as OperationResults["mcp_preview"] | undefined;
  if (!saved || saved.action !== change.name) throw new HTTPException(404, { message: "Preview this change first." });
  return { ...saved, key: receipt.id };
}

export async function approveChange(db: Database, userId: string, previewId: string, change: Change) {
  const { key, input, summary } = await savedPreview(db, userId, previewId, change);
  if (change.name === "attach_photo") {
    // Storage requires a live website session. Never accept a Supabase JWT from a tool.
    const approval = await withIdempotency(db, userId, key, "mcp_photo_approval", { previewId }, async () => ({ previewId }));
    return { ...approval, status: "requires_website", finishUrl: new URL("/finish-photo/" + previewId, getAppUrl()).href };
  }
  return change.apply(db, userId, key, input, summary);
}

export async function approvedPhoto(db: Database, userId: string, previewId: string, change: Change) {
  const preview = await savedPreview(db, userId, previewId, change);
  const [approval] = await withUser(db, userId, tx => tx.select({ id: operations.id }).from(operations).where(and(
    eq(operations.userId, userId), eq(operations.idempotencyKey, preview.key), eq(operations.operationType, "mcp_photo_approval"),
  )));
  if (!approval || change.name !== "attach_photo") throw new HTTPException(404, { message: "Approve the photo in chat first." });
  return { ...preview, key: approval.id };
}

export function registerChanges(server: McpServer, db: Database, userId: string, respond: Respond, changes: readonly Change[]) {
  for (const change of changes) {
    const approve = "approve_" + change.name;
    const annotations = { readOnlyHint: false, idempotentHint: true, openWorldHint: false };
    server.registerTool(change.name, {
      description: `Preview only. ${change.description} Show the full preview including before and after, then wait for explicit chat confirmation before calling ${approve}.`,
      inputSchema: z.strictObject({ requestKey: z.uuid().describe("Use nextRequestKey from a read or start_request. Reuse only on an identical retry."), input: change.schema }),
      annotations: { ...annotations, destructiveHint: false },
    }, ({ requestKey, input }) => respond(() => prepareChange(db, userId, requestKey, change, input)));
    server.registerTool(approve, {
      description: `Apply one ${change.name} preview only after explicit confirmation in chat. Ask every time. If stale, preview and ask again.` +
        (change.name === "attach_photo" ? " Give the user finishUrl to complete storage. The photo is not uploaded yet." : ""),
      inputSchema: z.strictObject({ previewId: z.uuid() }),
      annotations: { ...annotations, destructiveHint: true },
    }, ({ previewId }) => respond(() => approveChange(db, userId, previewId, change)));
  }
}
