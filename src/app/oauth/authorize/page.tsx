import { getAppUrl } from "@/server/app-url";
import { authorizationClient } from "@/server/mcp/auth";
import { Consent } from "./consent";

export default async function AuthorizePage({ searchParams }: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(await searchParams)) {
    // Preserve repeated fields so the same validator rejects them here and at consent.
    if (Array.isArray(value)) for (const entry of value) params.append(key, entry);
    else if (value !== undefined) params.set(key, value);
  }
  const client = authorizationClient(params);
  if (!client) return <main className="collection-shell mcp-consent">
    <section>
      <h1>Invalid connection request</h1>
      <p>Start a new connection from Claude or Codex.</p>
    </section>
  </main>;
  return <Consent appUrl={getAppUrl()} client={client} query={params.toString()} />;
}
