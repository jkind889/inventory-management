import { primaryKey, text, timestamp, uuid } from "drizzle-orm/pg-core";
import type { McpScope } from "../../shared/mcp-scopes";
import { appSchema } from "../db/schema";

const expiry = (name: string) => timestamp(name, { withTimezone: true, mode: "string" });
const grantFields = () => ({
  pendingScopes: text("pending_scopes").array().$type<McpScope[]>().notNull().default(["drafts"]),
  scopes: text("scopes").array().$type<McpScope[]>().notNull().default(["drafts"]),
  codeHash: text("code_hash"), challenge: text("challenge"), codeUntil: expiry("code_until"),
  accessHash: text("access_hash"), accessUntil: expiry("access_until"),
  refreshHash: text("refresh_hash"), refreshUntil: expiry("refresh_until"),
});

export const grants = appSchema.table("mcp_grants", { userId: uuid("user_id").primaryKey(), ...grantFields() });
export const codexGrants = appSchema.table("codex_grants", {
  userId: uuid("user_id").notNull(),
  id: uuid("id").defaultRandom().notNull(),
  ...grantFields(),
}, table => [primaryKey({ columns: [table.userId, table.id] })]);
