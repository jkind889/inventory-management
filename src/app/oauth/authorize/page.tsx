import { connection } from "next/server";
import { getAppUrl } from "@/server/app-url";
import { Consent } from "./consent";

export default async function AuthorizePage() {
  await connection();
  return <Consent appUrl={getAppUrl()} />;
}
