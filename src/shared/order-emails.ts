import { z } from "zod";

export const ORDER_EMAILS_SHOWN = 20;
export const orderAddressInput = z.object({
  // The address being replaced, so repeating a request cannot replace it twice.
  replacing: z.string().max(320).nullable(),
}).strict();
export type OrderEmailStatus = "pending" | "processing" | "drafted" | "not_order" | "failed";
export type OrderEmail = { id: string; sender: string; subject: string; receivedAt: string; status: OrderEmailStatus; note: string | null };
export type OrderEmailState = { available: boolean; address: string | null; messages: OrderEmail[] };
export type OrderEmailSync = { drafted: number; waiting: number };
