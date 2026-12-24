import { test, before, after, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { startServer, users, BOARD } from "./fake-supabase.mjs";
import { launch, addCard, saved, titles, openCard } from "./browser.mjs";

let browser, server, pages;
const time = "2026-12-24T12:00:00";
const card = (id, extra = {}) => ({ id, title: id, description: "", due: null, completed: false, checklist: [], links: [], coverImage: null, ...extra });
const lists = (...cards) => [{ id: "d", name: "DUE TODAY", cards: [] }, { id: "l1", name: "To Do", cards }, { id: "l3", name: "Done", cards: [] }];
const device = async (user, options) => { const page = await browser.device(server, { user: users[user], time, ...options }); page.on("dialog", (dialog) => dialog.accept()); pages.push(page); return page; };
const stored = async (id) => (await server.board()).data.lists.flatMap((list) => list.cards).find((item) => item.title === id);

before(async () => { browser = await launch(); });
after(() => browser.close());
beforeEach(async () => { server = await startServer(); pages = []; });
afterEach(async () => {
  for (const page of pages) { assert.deepEqual(page.errors, []); await page.context().close(); }
  await server.close();
});

test("the detected date is shown before saving and can be removed", async () => {
  await server.seed(lists());
  const page = await device("owner");
  const form = page.locator(".add-card-form");
  await page.locator(".add-card-btn").nth(1).click();
  await form.locator("textarea").fill("standup fri 9:00");
  assert.match(await form.locator(".date-chip").textContent(), /Fri 25 Dec 2026, 09:00/);
  await form.locator(".submit-btn").click();
  await form.locator("textarea").fill("fri 9:00 is a song");
  await form.locator(".date-chip").click();
  assert.ok(await form.locator(".date-chip").isHidden());
  await form.locator(".submit-btn").click();
  await saved(page);
  assert.equal((await stored("standup")).due, "2026-12-25T09:00");
  assert.equal((await stored("fri 9:00 is a song")).due, null);
});

test("the repeat button goes from weekly to monthly to off", async () => {
  await server.seed(lists());
  const page = await device("owner");
  const form = page.locator(".add-card-form");
  await page.locator(".add-card-btn").nth(1).click();
  await form.locator("textarea").fill("water plants");
  await form.locator(".recur-toggle").click();
  assert.match(await form.locator(".date-chip").textContent(), /Weekly from Thu 24 Dec 2026, 13:00/);
  await form.locator(".recur-toggle").click();
  assert.match(await form.locator(".date-chip").textContent(), /Monthly from Thu 24 Dec 2026, 13:00/);
  await form.locator(".recur-toggle").click();
  assert.ok(await form.locator(".date-chip").isHidden());
  await form.locator(".recur-toggle").click();
  await form.locator(".date-chip").click();
  assert.equal(await form.locator(".recur-toggle").getAttribute("aria-label"), "Repeat: off");

  await form.locator("textarea").fill("rent 31/12 9:00");
  await form.locator(".recur-toggle").click();
  await form.locator(".recur-toggle").click();
  await form.locator(".submit-btn").click();
  await saved(page);
  assert.deepEqual([(await stored("rent")).recurrence.every, (await stored("rent")).recurrence.day], ["month", 31]);
  await openCard(page, "rent");
  assert.match(await page.textContent("#modal-recurrence"), /Every month on the 31st at 09:00/);
  await page.click("#modal-recurrence button:text-is('Stop repeating')");
  await page.click("#modal-recurrence button:text-is('Repeat monthly')");
  await saved(page);
  assert.equal((await stored("rent")).recurrence.every, "month");
});

test("renaming a card never changes its date unseen", async () => {
  await server.seed(lists(card("call")));
  const page = await device("owner");
  await openCard(page, "call");
  await page.fill("#modal-title", "call mum tomorrow");
  assert.equal(await page.textContent("#modal-title-date"), "Set due date: Fri 25 Dec 2026");
  await page.locator("#modal-title").blur();
  await saved(page);
  assert.equal((await stored("call mum tomorrow")).due, null);
  await page.click("#modal-title-date");
  await saved(page);
  assert.equal((await stored("call mum")).due, "2026-12-25T00:00");
});

test("undo for completing, deleting a card and deleting a list", async () => {
  await server.seed(lists(card("a"), card("b"), card("c")));
  const page = await device("owner");
  const start = await titles(page);
  const undo = () => page.locator(".toast:last-child button:text-is('Undo')").click();
  await page.locator(".card:has-text('b') .complete-toggle").click();
  await saved(page);
  assert.deepEqual((await server.titles()).Done, ["b"]);
  await undo();
  assert.deepEqual(await titles(page), start);
  await openCard(page, "b");
  await page.click(".danger-btn:text-is('Delete Card')");
  await saved(page);
  assert.equal(await stored("b"), undefined);
  await undo();
  assert.deepEqual(await titles(page), start);
  await page.locator(".list:has(.list-title:text-is('To Do')) .list-meta button").click();
  await saved(page);
  assert.equal((await server.board()).data.lists.length, 2);
  await undo();
  await saved(page);
  assert.deepEqual(await server.titles(), start);
  assert.equal((await stored("b")).completed, false);
});

test("cards due later today are in DUE TODAY, and midnight brings the next day's", async () => {
  await server.seed(lists(card("tonight", { due: "2026-12-24T21:00" }), card("xmas", { due: "2026-12-25T18:00" })));
  const page = await device("owner");
  await saved(page);
  await page.waitForSelector(".list:has(.list-title:text-is('DUE TODAY')) .card:has-text('tonight')");
  await page.clock.runFor(12 * 3600 * 1000 + 60000);
  await page.waitForSelector(".list:has(.list-title:text-is('DUE TODAY')) .card:has-text('xmas')");
  assert.match(await page.textContent(".card:has-text('tonight')"), /Yesterday/);
});

test("owners manage members and invitations", async () => {
  await server.seed(lists());
  const page = await device("owner");
  await page.evaluate(() => openInviteModal());
  await page.waitForSelector("#board-members .invite-row:has-text('editor@example.test')");
  assert.deepEqual(await page.locator("#invite-role option").evaluateAll((options) => options.map((option) => option.value)), ["editor", "viewer"]);
  await page.fill("#invite-email", users.invited.email);
  await page.click("button:text-is('Send invitation')");
  await page.waitForSelector("#pending-invites .invite-row:has-text('invited@example.test')");

  const guest = await device("invited");
  await guest.evaluate(() => { document.getElementById("copy-modal").classList.remove("open"); openAuthModal(); });
  await guest.click(".accept-invite-btn");
  await guest.waitForFunction((id) => state.boards.some((board) => board.id === id), BOARD);

  await page.evaluate(() => openInviteModal());
  await page.locator("#board-members .invite-row:has-text('invited@') button").click();
  await page.waitForSelector("#invite-status:has-text('Removed invited@example.test')");
  await guest.evaluate(() => refreshBoards());
  assert.ok(await guest.evaluate((id) => !state.boards.some((board) => board.id === id), BOARD));

  await page.fill("#invite-email", users.outsider.email);
  await page.click("button:text-is('Send invitation')");
  await page.locator("#pending-invites .invite-row:has-text('outsider@') button").click();
  await page.waitForSelector("#pending-invites:has-text('No pending invitations')");
  assert.equal((await server.db.query("select count(*)::int as n from public.board_invitations where accepted_at is null")).rows[0].n, 0);
});

test("member management explains itself before its migration has been run", async () => {
  await server.close();
  server = await startServer({ migrationsUpTo: 3 });
  await server.seed(lists());
  const page = await device("owner");
  await page.evaluate(() => openInviteModal());
  await page.waitForSelector("#board-members:has-text('newest database update')");
});

test("pasted images upload privately and show through signed links", async () => {
  await server.seed(lists());
  const page = await device("editor");
  await page.locator(".add-card-btn").nth(1).click();
  await page.evaluate(async () => {
    const canvas = document.createElement("canvas");
    const blob = await new Promise((resolve) => canvas.toBlob(resolve));
    const data = new DataTransfer();
    data.items.add(new File([blob], "image.png", { type: "image/png" }));
    document.querySelector(".add-card-form textarea").dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
  });
  await page.click(".submit-btn");
  await page.waitForFunction(() => document.querySelector(".card-cover")?.naturalWidth > 0);
  await saved(page);
  assert.ok((await server.board()).data.lists[1].cards[0].imagePath.startsWith(`${BOARD}/`));
});
