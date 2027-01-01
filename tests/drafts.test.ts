import { describe, expect, it, vi } from "vitest";
import { createApi } from "../src/server/api/app";
import type { InventoryService } from "../src/server/services/inventory";
import { draftInput } from "../src/shared/drafts";

const id = "a336ce88-ed8a-4e4b-8fa8-1f923c88ef25";
const headers = { Authorization: "Bearer valid", "Content-Type": "application/json", "Idempotency-Key": id };
function api() {
  return createApi({
    verifyToken: async token => token === "valid" ? id : null,
    service: () => ({}) as InventoryService,
    drafts: vi.fn(() => { throw new Error("Service must not be invoked for invalid input"); }),
  });
}
const post = (path: string, body: unknown, extra = {}) => api().request(`/api${path}`, { method: "POST", headers: { ...headers, ...extra }, body: JSON.stringify(body) });
const line = { action: "item", lineId: id, name: "Lamp", categoryId: id, amountMinor: 100 };
const approval = { revision: 1, merchant: null, occurredOn: "2026-10-18", currency: "USD", lines: [line] };

describe("draft boundaries", () => {
  it("requires a signed-in user and a request key", async () => {
    expect((await api().request("/api/drafts")).status).toBe(401);
    for (const path of ["/drafts", `/drafts/${id}/approve`, `/drafts/${id}/dismiss`]) {
      expect((await post(path, {}, { Authorization: "Bearer forged" })).status).toBe(401);
      expect((await post(path, path === "/drafts" ? { merchant: "Shop" } : path.endsWith("approve") ? approval : { revision: 1 }, { "Idempotency-Key": "nope" })).status).toBe(400);
    }
  });
  it("rejects invalid drafts, including a claimed account or source", async () => {
    for (const body of [{}, { merchant: " " }, { merchant: "Shop", userId: id }, { merchant: "Shop", source: "email" }, { merchant: "Shop", currency: "JPY" }, { merchant: "Shop", occurredOn: "2026-02-30" },
      { lines: [{}] }, { lines: [{ suggestedCategoryId: id }] }, { lines: [{ name: "Lamp", amountMinor: 1.5 }] }, { lines: [{ name: "Lamp", amountMinor: -1 }] }, { lines: Array(101).fill({ name: "Lamp" }) }]) {
      expect((await post("/drafts", body)).status, JSON.stringify(body).slice(0, 80)).toBe(400);
    }
  });
  it("rejects approvals that are incomplete, repeated, or only skips", async () => {
    for (const change of [{ revision: 0 }, { occurredOn: null }, { currency: null }, { lines: [] }, { lines: [{ action: "skip", lineId: id }] }, { lines: [line, line] }, { lines: [{ ...line, amountMinor: 0 }] },
      { lines: [{ ...line, name: " " }] }, { lines: [{ ...line, categoryId: null }] }, { lines: [{ ...line, action: "keep" }] }, { userId: id }]) {
      expect((await post(`/drafts/${id}/approve`, { ...approval, ...change })).status, JSON.stringify(change)).toBe(400);
    }
    expect((await post("/drafts/not-an-id/approve", approval)).status).toBe(400);
  });
  it("normalizes gaps to null instead of inventing values", () => {
    expect(draftInput.parse({ merchant: " Shop ", lines: [{ name: " Lamp " }] })).toEqual({
      merchant: "Shop", orderNumber: null, occurredOn: null, currency: null, listedTotalMinor: null, lines: [{ name: "Lamp", amountMinor: null, suggestedCategoryId: null }],
    });
  });
});
