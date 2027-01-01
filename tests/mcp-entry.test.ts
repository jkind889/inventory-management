import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { entryChanges } from "../src/server/mcp/entry";

describe("MCP entry tool contracts", () => {
  const schema = (name: string) => entryChanges.find(change => change.name === name)!.schema;
  const item = { name: "Lamp", categoryId: randomUUID() };
  const purchase = { ...item, amountMinor: 1299, occurredOn: "2026-02-28", currency: "USD" };
  it("publishes strict input schemas and rejects caller identity and incompatible fields", () => {
    expect(entryChanges.map(tool => tool.name)).toEqual(["create_item", "record_expense", "record_purchase", "attach_photo"]);
    for (const tool of entryChanges) {
      expect(z.toJSONSchema(tool.schema, { io: "input" }).additionalProperties).toBe(false);
    }
    expect(schema("create_item").safeParse(purchase).success).toBe(false);
    expect(schema("create_item").safeParse({ ...item, userId: randomUUID() }).success).toBe(false);
    expect(schema("record_expense").safeParse({ ...purchase, tags: ["reading"] }).success).toBe(false);
    expect(schema("record_purchase").safeParse({ ...purchase, occurredOn: "2026-02-29" }).success).toBe(false);
    expect(schema("record_expense").safeParse({ ...purchase, amountMinor: 0.1 }).success).toBe(false);
  });
  it("only accepts a target and direct HTTPS URL for a first cover", () => {
    const photo = { itemId: randomUUID(), url: "https://images.example.org/lamp.png" };
    expect(schema("attach_photo").parse(photo)).toEqual(photo);
    expect(schema("attach_photo").safeParse({ ...photo, expectedCoverId: randomUUID() }).success).toBe(false);
    for (const url of ["http://example.org/p", "https://a:b@example.org/p", "https://example.org:123/p", "https://example.org/p?token=secret"]) {
      expect(schema("attach_photo").safeParse({ ...photo, url }).success).toBe(false);
    }
  });
});
