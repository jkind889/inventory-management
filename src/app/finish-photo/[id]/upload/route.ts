import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import { verifyToken } from "@/server/api/auth";
import { getDatabase } from "@/server/db/client";
import { approvedPhoto, type Change } from "@/server/mcp/changes";
import { entryChanges } from "@/server/mcp/entry";
import { createPhotoStorage } from "@/server/services/photo-storage";

export const maxDuration = 60;
const photo: Change = entryChanges.find(change => change.name === "attach_photo")!;
async function upload(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const reply = (body: unknown, status = 200) => Response.json(body, { status, headers: { "Cache-Control": "no-store" } });
  try {
    const token = request.headers.get("authorization")?.match(/^Bearer (\S+)$/i)?.[1];
    const userId = token && await verifyToken(token);
    if (!userId) return reply({ error: "Sign in to Inventory again." }, 401);
    const { id } = await params;
    if (!z.uuid().safeParse(id).success) return reply({ error: "Invalid approval link." }, 400);
    const db = getDatabase();
    const { input, summary, key } = await approvedPhoto(db, userId, id, photo);
    if (request.method === "GET") return reply({ name: summary.name, url: (summary.after as { cover: string }).cover });
    return reply(await photo.apply(db, userId, key, input, summary, createPhotoStorage(token)));
  } catch (error) {
    if (error instanceof HTTPException && error.status < 500) return reply({ error: error.message }, error.status);
    return reply({ error: "Couldn’t finish the upload. Retry this link." }, 503);
  }
}
export { upload as GET, upload as POST };
