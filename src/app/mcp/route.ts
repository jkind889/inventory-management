import { getDatabase } from "../../server/db/client";
import { authenticateMcp, mcpChallenge } from "../../server/mcp/auth";
import { handleMcp } from "../../server/mcp/server";

export async function POST(request: Request) {
  const origin = request.headers.get("origin");
  if (origin && origin !== process.env.MCP_ORIGIN && origin !== "https://claude.ai") {
    return new Response(null, { status: 403 });
  }
  const grant = await authenticateMcp(request);
  if (!grant) return new Response(null, { status: 401, headers: { "WWW-Authenticate": mcpChallenge() } });
  return handleMcp(request, getDatabase(), grant.userId, grant.scopes);
}

export function GET() {
  return new Response(null, { status: 405, headers: { Allow: "POST" } });
}
