import { text, timestamp, uuid } from "drizzle-orm/pg-core";
import { appSchema } from "../db/schema";

const expiry = (name: string) => timestamp(name, { withTimezone: true, mode: "string" });
const grantFields = () => ({
  userId: uuid("user_id").primaryKey(),
  codeHash: text("code_hash"), challenge: text("challenge"), codeUntil: expiry("code_until"),
  accessHash: text("access_hash"), accessUntil: expiry("access_until"),
  refreshHash: text("refresh_hash"), refreshUntil: expiry("refresh_until"),
});

export const grants = appSchema.table("mcp_grants", grantFields());
export const codexGrants = appSchema.table("codex_grants", grantFields());
