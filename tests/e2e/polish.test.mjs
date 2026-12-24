import { test, before, after, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { startServer, users } from "./fake-supabase.mjs";
import { launch, addCard, saved, titles, openCard } from "./browser.mjs";

const shots = process.env.SCREENSHOTS; // Set to a folder to keep screenshots
if (shots) mkdirSync(shots, { recursive: true });
const time = "2026-12-24T12:00:00";
const phone = { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2 };
const card = (id, extra = {}) => ({ id, title: id, description: "", due: null, completed: false, checklist: [], links: [], coverImage: null, ...extra });
const demo = () => [
  { id: "d", name: "DUE TODAY", cards: [card("Pay the electricity bill", { due: "2026-12-21T09:00", _movedForDue: "2026-12-21T09:00" }), card("Gym", { due: "2026-12-24T19:00", _movedForDue: "2026-12-24T19:00", recurrence: { weekday: 4, time: "19:00", seriesId: "g", listId: "t", spawned: false } })] },
  { id: "t", name: "To Do", cards: [card("Wrap presents", { due: "2026-12-25T00:00", checklist: [{ id: "1", text: "Paper", done: true }, { id: "2", text: "Tape", done: false }] }), card("Book flights", { due: "2026-12-30T00:00", links: ["https://example.com/flights"] }), card("Plan the January trip with everyone", { description: "Ask about dates", due: "2027-01-20T00:00" }), card("Water plants"), card("Read chapter 4")] },
  { id: "w", name: "Waiting", cards: [card("Reply from the landlord")] },
  { id: "x", name: "Done", cards: [card("Buy milk", { completed: true, due: "2026-12-20T09:00" })] }
];

let browser, server, pages;
const device = async (options) => { const page = await browser.device(server, { user: users.owner, time, ...options }); pages.push(page); await saved(page); return page; };
const shot = (page, name) => shots && page.screenshot({ path: `${shots}/${name}.png` });
before(async () => { browser = await launch(); });
after(() => browser.close());
beforeEach(async () => { server = await startServer(); pages = []; await server.seed(demo()); });
afterEach(async () => {
  for (const page of pages) { assert.deepEqual(page.errors, []); await page.context().close(); }
  await server.close();
});

test("phone: board picker and account stay visible, the rest is in one menu", async () => {
  const page = await device(phone);
  await shot(page, "phone-board");
  for (const selector of ["#board-select", "#auth-button", "#menu-button", "#save-status"]) {
    const box = await page.locator(selector).boundingBox();
    assert.ok(box && box.x >= 0 && box.x + box.width <= 390, `${selector} fits`);
  }
  assert.equal(await page.locator(".wide-only:visible").count(), 0);
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), "page does not scroll sideways");
  await page.click("#menu-button");
  assert.deepEqual(await page.locator("#menu button:visible").allTextContents(), ["New board", "Invite people", "Copy board as text", "Upload background", "Clear background", "Sounds: on", "Delete board"]);
  await shot(page, "phone-menu");
  await page.click("#board-canvas", { position: { x: 5, y: 500 } });
  assert.equal(await page.locator("#menu.open").count(), 0);
});

test("desktop: Export and Invite stay in the top bar", async () => {
  const page = await device();
  await shot(page, "desktop-board");
  assert.ok(await page.locator("#export-board-btn").isVisible());
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.click("#export-board-btn");
  await page.waitForSelector("#export-board-btn:text-is('Copied!')");
  assert.match(await page.evaluate(() => navigator.clipboard.readText()), /## To Do \(5\)/);
});

test("phone: cards move between and within lists without dragging", async () => {
  const page = await device(phone);
  await page.evaluate(() => openCardModal("t", "Water plants"));
  await page.waitForTimeout(50);
  await shot(page, "phone-card");
  assert.ok(await page.locator("#modal-up").isDisabled(), "cards with dates stay on top");
  await page.click("#modal-down");
  assert.deepEqual((await titles(page))["To Do"].slice(-2), ["Read chapter 4", "Water plants"]);
  await page.selectOption("#modal-list", "w");
  await saved(page);
  assert.deepEqual((await server.titles()).Waiting, ["Reply from the landlord", "Water plants"]);
});

test("the open card and a pasted-date chip look right on desktop", async () => {
  const page = await device();
  await openCard(page, "Wrap presents");
  await shot(page, "desktop-card");
  await page.keyboard.press("Escape");
  assert.equal(await page.locator("#card-modal.open").count(), 0);
  await page.locator(".add-card-btn").nth(2).click();
  await page.fill(".add-card-form textarea", "call the bank next friday 10am");
  await page.locator(".card:has-text('Buy milk') .complete-toggle").hover();
  await shot(page, "desktop-add");
  assert.match(await page.textContent(".date-chip:visible"), /Fri 1 Jan 2027, 10:00/);
});

test("animations finish cleanly and leave nothing behind", async () => {
  const page = await browser.device(server, { user: users.owner, reducedMotion: "no-preference" });
  pages.push(page);
  await saved(page);
  await page.waitForTimeout(500);
  await page.locator(".card:has-text('Read chapter 4') .complete-toggle").click();
  assert.ok(await page.locator(".spark").count() > 10, "sparks fly at once");
  await page.waitForTimeout(120);
  await shot(page, "desktop-celebrate");
  await page.waitForSelector(".card-ghost"); // The card travels to Done
  await page.waitForTimeout(150);
  await shot(page, "desktop-complete-midway");
  await addCard(page, "Waiting", "while moving");
  await openCard(page, "Reply from the landlord");
  await page.click(".danger-btn:text-is('Delete Card')");
  await page.waitForTimeout(900);
  await page.waitForTimeout(700);
  assert.equal(await page.locator(".card-ghost, .spark, .celebrating").count(), 0);
  assert.equal(await page.evaluate(() => flights.size + completing.size), 0);
  assert.equal(await page.locator(".card").evaluateAll((cards) => cards.filter((element) => getComputedStyle(element).opacity !== "1").length), 0);
  await saved(page);
  const now = await server.titles();
  assert.deepEqual(now.Waiting, ["while moving"]);
  assert.equal(now.Done[0], "Read chapter 4");
});

test("a redraw in mid-air never duplicates or loses a card", async () => {
  const page = await browser.device(server, { user: users.owner, reducedMotion: "no-preference" });
  pages.push(page);
  await saved(page);
  await addCard(page, "To Do", "fresh");
  await shot(page, "desktop-add-midway");
  await page.locator(".card:has-text('Water plants') .complete-toggle").click();
  await page.locator(".card:has-text('Read chapter 4') .complete-toggle").click();
  for (let i = 0; i < 12; i++) {
    await page.evaluate(() => renderBoard());
    const ids = await page.locator(".card-ghost").evaluateAll((ghosts) => ghosts.map((ghost) => ghost.dataset.cardId));
    assert.equal(new Set(ids).size, ids.length);
    await page.waitForTimeout(40);
  }
  await page.waitForTimeout(1800);
  assert.equal(await page.locator(".card-ghost, .spark").count(), 0);
  assert.deepEqual((await titles(page)).Done, ["Read chapter 4", "Water plants", "Buy milk"]);
  assert.equal(await page.locator(".card").evaluateAll((cards) => cards.filter((element) => getComputedStyle(element).opacity !== "1").length), 0);
});

test("sounds: rising when completing in a row, a finale for a clear day, and an off switch", async () => {
  const page = await device();
  await page.evaluate(() => { window.played = []; const real = playSound; window.playSound = (name, step) => { if (soundOn) window.played.push(step ? `${name}${step}` : name); real(name, step); }; });
  const played = () => page.evaluate(() => window.played.splice(0));
  for (const title of ["Pay the electricity bill", "Water plants", "Gym"]) await page.locator(`.card:has-text('${title}') .complete-toggle`).click();
  assert.deepEqual(await played(), ["complete", "complete1", "clear2"]);
  assert.ok(await page.locator(".toast:has-text('Today is clear!')").isVisible());
  await addCard(page, "Waiting", "new");
  assert.deepEqual(await played(), ["add"]);
  // Changes from other people or Claude are silent.
  await page.evaluate(() => refreshBoards());
  assert.deepEqual(await played(), []);
  await page.click("#menu-button");
  await page.click("#sound-toggle");
  assert.equal(await page.textContent("#sound-toggle"), "Sounds: off");
  await page.locator(".card:has-text('Read chapter 4') .complete-toggle").click();
  assert.deepEqual(await played(), []);
  await page.reload();
  await page.waitForFunction(() => ready);
  assert.equal(await page.textContent("#sound-toggle"), "Sounds: off");
});

test("every sound is audible, short and never distorts", async () => {
  const page = await device();
  const levels = await page.evaluate(async () => {
    const result = {};
    for (const [name, step] of [["add", 0], ["land", 0], ["complete", 0], ["complete", 7], ["clear", 0], ["check", 0], ["undo", 0], ["remove", 0]]) {
      const context = new OfflineAudioContext(1, 44100 * 3, 44100);
      renderSound(context, context.destination, name, step);
      const samples = (await context.startRendering()).getChannelData(0);
      const loud = samples.findLastIndex((value) => Math.abs(value) > 0.002);
      result[name + step] = { peak: samples.reduce((max, value) => Math.max(max, Math.abs(value)), 0), seconds: loud / 44100 };
    }
    return result;
  });
  for (const [name, { peak, seconds }] of Object.entries(levels)) {
    assert.ok(peak > 0.05 && peak < 0.95, `${name} peak ${peak}`);
    assert.ok(seconds < 2.2, `${name} lasts ${seconds}`);
  }
});

test("reduced motion switches animations off", async () => {
  const page = await device();
  await page.locator(".card:has-text('Read chapter 4') .complete-toggle").click();
  assert.equal(await page.locator(".card-ghost, .spark").count(), 0);
});

test("dragging: an update from another device waits until the card is dropped", async () => {
  const page = await device();
  const from = page.locator(".card:has-text('Water plants')");
  const to = page.locator(".list:has(.list-title:text-is('Waiting')) .cards-container");
  await from.hover();
  await page.mouse.down();
  const box = await to.boundingBox();
  await page.mouse.move(box.x + 50, box.y + 30, { steps: 5 });
  await page.evaluate(() => renderBoard());
  await page.mouse.up();
  await saved(page);
  assert.ok((await server.titles()).Waiting.includes("Water plants"));
  assert.equal(await page.evaluate(() => draggedCardRef), null);
});

test("Vercel never asks for link previews, and the manifest is valid", async () => {
  const page = await device();
  const asked = [];
  page.on("request", (request) => { if (request.url().includes("/api/preview")) asked.push(request.url()); });
  await addCard(page, "To Do", "see https://example.com/page");
  await saved(page);
  assert.deepEqual(asked, []);
  const manifest = await (await fetch(`${server.url}/manifest.json`)).json();
  assert.equal(manifest.name, "Trellis");
  assert.equal(manifest.icons.length, 1);
});
