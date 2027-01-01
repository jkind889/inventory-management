import { text, timestamp, uuid } from "drizzle-orm/pg-core";
import { appSchema } from "../db/schema";

const expiry = (name: string) => timestamp(name, { withTimezone: true, mode: "string" });
export const grants = appSchema.table("mcp_grants", {
  userId: uuid("user_id").primaryKey(),
  codeHash: text("code_hash"), challenge: text("challenge"), codeUntil: expiry("code_until"),
  accessHash: text("access_hash"), accessUntil: expiry("access_until"),
  refreshHash: text("refresh_hash"), refreshUntil: expiry("refresh_until"),
});
