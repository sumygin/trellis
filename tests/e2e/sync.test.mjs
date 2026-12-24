import { test, before, after, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { startServer, users, BOARD } from "./fake-supabase.mjs";
import { launch, signIn, addCard, saved, titles, openCard } from "./browser.mjs";

let browser, server, pages;
const card = (id, extra = {}) => ({ id, title: id, description: "", due: null, completed: false, checklist: [], links: [], coverImage: null, ...extra });
const lists = (...cards) => [{ id: "l1", name: "To Do", cards }, { id: "l2", name: "Doing", cards: [] }, { id: "l3", name: "Done", cards: [] }];
const device = async (user, options) => { const page = await browser.device(server, { user: users[user], ...options }); pages.push(page); return page; };
const refresh = (page) => page.evaluate(() => refreshBoards());

before(async () => { browser = await launch(); });
after(() => browser.close());
beforeEach(async () => { server = await startServer(); pages = []; });
afterEach(async () => {
  for (const page of pages) { assert.deepEqual(page.errors, []); await page.context().close(); }
  await server.close();
});

test("two devices edit at once and both keep everything", async () => {
  await server.seed(lists(card("a"), card("b")));
  const [one, two] = [await device("owner"), await device("editor")];
  await Promise.all([addCard(one, "To Do", "from one"), addCard(two, "To Do", "from two")]);
  await Promise.all([saved(one), saved(two)]);
  const all = (await server.titles())["To Do"];
  assert.deepEqual([...all].sort(), ["a", "b", "from one", "from two"]);
  await refresh(one); await refresh(two);
  assert.deepEqual((await titles(one))["To Do"], all);
  assert.deepEqual((await titles(two))["To Do"], all);
});

test("a stale tab cannot erase newer cards", async () => {
  await server.seed(lists(card("a")));
  const [stale, active] = [await device("owner"), await device("editor")];
  for (const title of ["n1", "n2", "n3"]) await addCard(active, "To Do", title);
  await saved(active);
  await stale.locator(".complete-toggle").first().click();
  await saved(stale);
  assert.deepEqual(await server.titles(), { "To Do": ["n1", "n2", "n3"], Doing: [], Done: ["a"] });
});

test("offline for hours: changes survive a reload and merge on return", async () => {
  await server.seed(lists(card("a"), card("b")));
  const [away, other] = [await device("owner"), await device("editor")];
  server.down = true;
  await addCard(away, "To Do", "written offline");
  await away.waitForFunction(() => document.getElementById("save-status").textContent === "Not saved, retry");
  server.down = false;
  // Freeze the first device so that it cannot retry while the other one works.
  await away.context().setOffline(true);
  await openCard(other, "b");
  await other.click(".danger-btn:text-is('Delete Card')");
  await addCard(other, "To Do", "added meanwhile");
  await saved(other);
  await away.context().setOffline(false);
  await away.reload();
  await away.waitForFunction(() => ready);
  await saved(away);
  assert.deepEqual([...(await server.titles())["To Do"]].sort(), ["a", "added meanwhile", "written offline"]);
  assert.equal(await away.evaluate(() => Object.keys(localStorage).filter((key) => key.startsWith("trellis-unsaved")).length), 0);
});

test("reconnecting saves without a reload", async () => {
  await server.seed(lists(card("a")));
  const page = await device("owner");
  await page.context().setOffline(true);
  await addCard(page, "To Do", "offline");
  await page.waitForFunction(() => document.getElementById("save-status").textContent === "Not saved, retry");
  await page.context().setOffline(false);
  await saved(page);
  assert.deepEqual((await server.titles())["To Do"], ["a", "offline"]);
});

test("Not saved, retry can be clicked", async () => {
  await server.seed(lists(card("a")));
  const page = await device("owner");
  server.down = true;
  await addCard(page, "To Do", "x");
  await page.waitForFunction(() => document.getElementById("save-status").textContent === "Not saved, retry");
  await page.evaluate(() => sync.forEach((entry) => clearTimeout(entry.timer)));
  server.down = false;
  await page.click("#save-status");
  await saved(page);
  assert.deepEqual((await server.titles())["To Do"], ["a", "x"]);
});

test("editing a card deleted elsewhere keeps the edit", async () => {
  await server.seed(lists(card("a"), card("b")));
  const [one, two] = [await device("owner"), await device("editor")];
  await openCard(two, "a");
  await two.click(".danger-btn:text-is('Delete Card')");
  await saved(two);
  await openCard(one, "a");
  await one.fill("#modal-desc", "important notes");
  await one.locator("#modal-desc").blur();
  await saved(one);
  const kept = (await server.board()).data.lists[0].cards.find((c) => c.id === "a");
  assert.equal(kept.description, "important notes");
});

test("realtime change and reconnect both fetch the latest board, without eating typing", async () => {
  await server.seed(lists(card("a")));
  const [one, two] = [await device("owner"), await device("editor")];
  await one.locator(".add-card-btn").first().click();
  await one.fill(".add-card-form textarea", "half typed");
  await addCard(two, "To Do", "live");
  await saved(two);
  await one.evaluate((id) => window.__realtime.change({ new: { id, revision: 1 } }), BOARD);
  await one.waitForSelector(".card:has-text('live')");
  assert.equal(await one.inputValue(".add-card-form textarea"), "half typed");
  assert.ok(await one.evaluate(() => document.activeElement.tagName === "TEXTAREA"));
  await addCard(two, "To Do", "missed while away");
  await saved(two);
  await one.evaluate(() => { loadedAt = 0; window.__realtime.status("SUBSCRIBED"); });
  await one.waitForSelector(".card:has-text('missed while away')");
});

test("returning to the tab fetches the latest board", async () => {
  await server.seed(lists(card("a")));
  const [one, two] = [await device("owner"), await device("editor")];
  await addCard(two, "Doing", "new there");
  await saved(two);
  await one.evaluate(() => { loadedAt = 0; window.dispatchEvent(new Event("focus")); });
  await one.waitForSelector(".card:has-text('new there')");
});

test("an open card closes when it is deleted elsewhere", async () => {
  await server.seed(lists(card("a"), card("b")));
  const [one, two] = [await device("owner"), await device("editor")];
  await openCard(one, "a");
  await openCard(two, "a");
  await two.click(".danger-btn:text-is('Delete Card')");
  await saved(two);
  await refresh(one);
  assert.equal(await one.locator("#card-modal.open").count(), 0);
  await one.waitForSelector(".toast:has-text('deleted on another device')");
});

test("automations on two devices run once", async () => {
  const time = "2026-12-21T09:30:00";
  await server.seed(lists(card("weekly", { due: "2026-12-21T09:00", recurrence: { weekday: 1, time: "09:00", seriesId: "s1", listId: "l1", spawned: false } })));
  const [one, two] = await Promise.all([device("owner", { time }), device("editor", { time })]);
  await one.evaluate(() => runDueMomentAutomations());
  await two.evaluate(() => runDueMomentAutomations());
  await saved(one); await saved(two);
  assert.deepEqual(await server.titles(), { "DUE TODAY": ["weekly"], "To Do": ["weekly"], Doing: [], Done: [] });
});

for (const role of ["viewer", "commenter"]) {
  test(`${role} never saves, not even through automations`, async () => {
    await server.seed(lists(card("late", { due: "2020-01-01T09:00" })));
    const page = await device(role);
    await page.evaluate(() => runDueMomentAutomations());
    await page.locator(".complete-toggle").first().click();
    await page.waitForSelector(".toast:has-text('only view')");
    assert.deepEqual((await titles(page))["To Do"], ["late"]);
    assert.equal(server.requests.filter((r) => r.startsWith("PATCH")).length, 0);
    assert.equal(await page.locator(".add-card-btn:visible").count(), 0);
  });
}

test("losing editor rights reverts, explains and keeps the change on this device", async () => {
  await server.seed(lists(card("a")));
  const page = await device("editor");
  await server.db.query("update public.board_members set role = 'viewer' where user_id = $1", [users.editor.id]);
  await addCard(page, "To Do", "too late");
  await page.waitForFunction(() => document.getElementById("save-status").textContent.includes("no longer edit"));
  assert.deepEqual((await server.titles())["To Do"], ["a"]);
  await refresh(page);
  assert.deepEqual((await titles(page))["To Do"], ["a"]);
  assert.ok(await page.evaluate(() => Object.keys(localStorage).some((key) => key.startsWith("trellis-unsaved"))));
});

test("expired session: edits wait on this device and save after signing in again", async () => {
  await server.seed(lists(card("a")));
  const page = await device("owner");
  server.expireTokens = true;
  await page.evaluate(() => {
    const key = Object.keys(localStorage).find((name) => name.endsWith("-auth-token"));
    localStorage.setItem(key, JSON.stringify({ ...JSON.parse(localStorage.getItem(key)), expires_at: 1 }));
  });
  await addCard(page, "To Do", "while signed out");
  await page.waitForFunction(() => sessionLost && document.getElementById("save-status").textContent.startsWith("Signed out"));
  await page.evaluate(() => refreshBoards());
  assert.deepEqual((await titles(page))["To Do"], ["a", "while signed out"]);
  assert.deepEqual((await server.titles())["To Do"], ["a"]);
  await signIn(page, users.owner);
  await saved(page);
  assert.deepEqual((await server.titles())["To Do"], ["a", "while signed out"]);
});

test("works before the revision migration has been run", async () => {
  await server.close();
  server = await startServer({ migrationsUpTo: 2 });
  await server.seed(lists(card("a")));
  const [one, two] = [await device("owner"), await device("editor")];
  await addCard(two, "To Do", "from two");
  await saved(two);
  await addCard(one, "To Do", "from one");
  await saved(one);
  assert.deepEqual([...(await server.titles())["To Do"]].sort(), ["a", "from one", "from two"]);
});
