// Draft review through real local Auth/API persistence, on desktop and phone.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { config } from "dotenv";
import postgres from "postgres";
import { createClient } from "@supabase/supabase-js";
import { chromium, expect } from "@playwright/test";

config({ path: ".env.local", quiet: true });
const base = process.env.UI_TEST_BASE_URL || "http://127.0.0.1:3004";
for (const url of [base, process.env.NEXT_PUBLIC_SUPABASE_URL, process.env.DATABASE_ADMIN_URL]) {
  assert.ok(["localhost", "127.0.0.1"].includes(new URL(url).hostname), "These tests must stay local.");
}
const evidence = process.env.UI_TEST_EVIDENCE_DIR || "/tmp/inventory-drafts";
await mkdir(evidence, { recursive: true });
const admin = postgres(process.env.DATABASE_ADMIN_URL, { max: 1, onnotice: () => {} });
const auth = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL, process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY, { auth: { persistSession: false, autoRefreshToken: false } });
let browser, userId, loseApproval = true;
const errors = [], approvals = [];
async function request(session, path, method = "GET", body) {
  const response = await fetch(`${base}/api${path}`, {
    method, headers: { Authorization: `Bearer ${session.access_token}`, "Content-Type": "application/json", "Idempotency-Key": randomUUID() },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const result = await response.json();
  assert.ok(response.ok, `${method} ${path}: ${response.status} ${JSON.stringify(result)}`);
  return result;
}
try {
  const { data, error } = await auth.auth.signUp({ email: `drafts-${randomUUID()}@example.com`, password: `aA1!${randomUUID()}` });
  assert.equal(error, null); assert.ok(data.session); userId = data.user.id;
  const session = data.session;
  await request(session, "/profile/bootstrap", "POST", {});
  const categories = (await request(session, "/categories")).data;
  const furniture = categories.find(category => category.name === "Furniture"), other = categories.find(category => category.name === "Other");
  const seed = body => request(session, "/drafts", "POST", body);
  await seed({ merchant: "Old shop", orderNumber: "DISMISS-1", lines: [{ name: "Unwanted thing", amountMinor: 100 }] });
  await seed({ merchant: "Euro Books", orderNumber: "EU-7", occurredOn: "2026-10-05", currency: "EUR", lines: [{ name: "Atlas", amountMinor: 2500 }] });
  await seed({ merchant: "Example Shop", orderNumber: "AB-1234", listedTotalMinor: 5200, lines: [
    { name: "Desk lamp", amountMinor: 4500, suggestedCategoryId: furniture.id }, { name: "Light bulbs" }, { amountMinor: 300 }] });

  browser = await chromium.launch({ headless: true, channel: process.env.UI_TEST_BROWSER_CHANNEL || "chrome" });
  const context = await browser.newContext({ viewport: { width: 1536, height: 1024 } });
  const project = new URL(process.env.NEXT_PUBLIC_SUPABASE_URL).hostname.split(".")[0];
  await context.addInitScript(({ project, session }) => localStorage.setItem(`sb-${project}-auth-token`, JSON.stringify(session)), { project, session });
  const page = await context.newPage();
  page.on("pageerror", e => errors.push(e.message));
  page.on("console", message => {
    if (["error", "warning"].includes(message.type()) && !/Failed to load resource:.*(?:409|ERR_FAILED)/.test(message.text())) errors.push(message.text());
  });
  await context.route("**/api/drafts/*/approve", async route => {
    approvals.push({ key: route.request().headers()["idempotency-key"], body: route.request().postData() });
    if (!loseApproval) return route.continue();
    // Commit on the server, then lose the response.
    loseApproval = false;
    assert.equal((await route.fetch()).status(), 201);
    return route.abort("failed");
  });
  // The provider and model are never contacted here; only their API shape is used.
  let emailState = { available: true, address: null, messages: [] };
  const message = (id, subject, status, note = null) => ({ id, sender: "orders@example.example", subject, receivedAt: "2026-12-30T17:00:00Z", status, note });
  await context.route("**/api/drafts/email**", async route => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith("/address")) emailState = { ...emailState, address: `orders-${(route.request().postDataJSON().replacing ? "cd" : "ab").repeat(16)}@in.example` };
    if (path.endsWith("/sync")) {
      emailState.messages = [message("1", "Gmail Forwarding Confirmation", "not_order", "gmail_code:123456789"), message("2", "Your order has shipped", "drafted", "merged"), message("3", "Order confirmation", "failed", "reader_unavailable")];
      return route.fulfill({ json: { drafted: 0, waiting: 0 } });
    }
    if (path.endsWith("/retry")) { emailState.messages[2] = message("3", "Order confirmation", "drafted"); return route.fulfill({ json: { drafted: 1, waiting: 0 } }); }
    return route.fulfill({ json: emailState });
  });
  const noOverflow = async () => assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false, "Horizontal page overflow");
  const tab = page.getByRole("navigation", { name: "Main navigation" }).getByRole("button", { name: /^Drafts/ });
  const list = page.getByRole("list", { name: "Drafts to review" });
  const line = number => page.getByRole("listitem", { name: `Line ${number}`, exact: true });

  await page.goto(base);
  await expect(tab).toHaveText(/3/);
  await tab.click();
  await expect(list.getByRole("button")).toHaveCount(3);
  await list.getByRole("button", { name: /Example Shop/ }).click();
  const review = page.getByRole("form", { name: "Review Example Shop" });
  // The unknown date, price, and name are all marked and left empty.
  await expect(review.getByText("Not found")).toHaveCount(3);
  await expect(review.getByLabel("Purchase date")).toHaveValue("");
  await expect(line(2).getByLabel(/^Price/)).toHaveValue("");
  await expect(line(3).getByLabel(/^Name/)).toHaveValue("");
  await expect(line(1).getByLabel("Category")).toHaveValue(furniture.id);
  await expect(review.getByText("The currency wasn’t found.")).toBeVisible();
  await noOverflow();
  await page.screenshot({ path: `${evidence}/drafts-desktop.png` });

  await review.getByLabel("Purchase date").fill("2026-10-18");
  await line(1).getByRole("button", { name: "Keep as item" }).click();
  await line(3).getByRole("button", { name: "Skip", exact: true }).click();
  await line(2).getByLabel(/^Price/).fill("9.00");
  await line(2).getByLabel("Category").selectOption(other.id);
  await review.getByRole("button", { name: "Approve" }).click();
  await expect(review.getByRole("alert")).toHaveText("Choose what to do with the remaining line.");
  assert.equal(approvals.length, 0);
  await line(2).getByRole("button", { name: "Spending only" }).click();
  await expect(review.locator(".draft-total")).toHaveText("2 of 3 kept · $54.00");
  await expect(review.locator(".draft-listed-total")).toHaveText("The order total is $52.00. You’re recording $2.00 more.");
  await review.getByRole("button", { name: "Approve" }).click();
  await expect(review.getByRole("alert")).toBeVisible();
  await expect(line(2).getByLabel(/^Price/)).toHaveValue("9.00");
  await review.getByRole("button", { name: "Approve" }).click();
  await expect(page.locator(".notice")).toContainText("1 item added, 1 recorded as spending only.");
  assert.equal(approvals.length, 2);
  assert.deepEqual(approvals[0], approvals[1], "A lost response must retry the same submission");
  await expect(tab).toHaveText(/2/);
  const history = await request(session, "/transactions");
  assert.equal(history.total, 2, "The retry must not record spending twice");
  assert.equal((await request(session, "/items")).data.length, 1);

  // A euro order is never relabeled as dollars.
  await list.getByRole("button", { name: /Euro Books/ }).click();
  await expect(line(1).getByLabel(/^Price/)).toHaveValue("");
  await expect(line(1).getByText("Listed as €25.00")).toBeVisible();

  await page.setViewportSize({ width: 390, height: 844 });
  await noOverflow();
  await page.screenshot({ path: `${evidence}/drafts-mobile.png`, fullPage: true });
  await list.getByRole("button", { name: /Old shop/ }).click();
  await page.getByRole("button", { name: "Dismiss", exact: true }).click();
  await page.getByRole("button", { name: "Keep draft" }).click();
  await page.getByRole("button", { name: "Dismiss", exact: true }).click();
  await page.getByRole("button", { name: "Dismiss draft" }).click();
  await expect(page.locator(".notice")).toContainText("Old shop draft dismissed.");
  await expect(list.getByRole("button")).toHaveCount(1);

  // A change elsewhere blocks approval until the draft is reloaded.
  await list.getByRole("button", { name: /Euro Books/ }).click();
  await seed({ merchant: "Euro Books", orderNumber: "EU-7", lines: [{ name: "Bookmark", amountMinor: 200 }] });
  await line(1).getByLabel(/^Price/).fill("27.10");
  await line(1).getByLabel("Category").selectOption(other.id);
  await line(1).getByRole("button", { name: "Spending only" }).click();
  await page.getByRole("button", { name: "Approve" }).click();
  await expect(page.getByRole("form").getByRole("alert")).toContainText("This draft changed");
  await page.getByRole("button", { name: "Refresh" }).click();
  await expect(line(2).getByLabel(/^Name/)).toHaveValue("Bookmark");
  await page.getByRole("button", { name: "Add a missing line" }).click();
  await expect(line(3)).toBeVisible();
  await line(3).getByRole("button", { name: "Remove line 3" }).click();
  await expect(line(3)).toHaveCount(0);
  await noOverflow();

  await page.getByRole("button", { name: "Order email" }).click();
  const dialog = page.getByRole("dialog", { name: "Order email" });
  await dialog.getByRole("button", { name: "Create address" }).click();
  await expect(dialog.getByLabel("Your forwarding address")).toHaveValue(`orders-${"ab".repeat(16)}@in.example`);
  await dialog.getByRole("button", { name: "Check now" }).click();
  await expect(dialog.getByText("Gmail confirmation code: 123456789")).toBeVisible();
  await noOverflow();
  await page.screenshot({ path: `${evidence}/order-email-mobile.png` });
  await dialog.getByRole("button", { name: "Try again" }).click();
  await expect(dialog.getByText("Draft ready")).toBeVisible();
  await dialog.getByRole("button", { name: "Replace address" }).click();
  await dialog.getByRole("button", { name: "Replace it" }).click();
  await expect(dialog.getByLabel("Your forwarding address")).toHaveValue(/^orders-cdcd/);
  await page.setViewportSize({ width: 1280, height: 1000 });
  await page.screenshot({ path: `${evidence}/order-email-desktop.png` });
  await dialog.getByRole("button", { name: "Close dialog" }).click();
  // New drafts must not discard an open review.
  await expect(page.locator(".notice")).toContainText("New drafts arrived.");
  await expect(line(2).getByLabel(/^Name/)).toHaveValue("Bookmark");

  await page.setViewportSize({ width: 800, height: 1000 });
  await noOverflow();
  await page.screenshot({ path: `${evidence}/drafts-tablet.png` });
  await page.getByRole("button", { name: "Collections" }).click();
  await expect(page.locator(".collection-count")).toHaveText("1 item");
  assert.deepEqual(errors, [], "Unexpected browser errors or warnings");
  console.log(`Draft review checks passed. Screenshots: ${evidence}`);
} finally {
  await browser?.close();
  if (userId) await admin`delete from auth.users where id = ${userId}`;
  await admin.end();
}
