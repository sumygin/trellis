import { test, before, after, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startServer, users } from "./fake-supabase.mjs";
import { launch, signIn, addCard, saved, status, titles } from "./browser.mjs";

let browser, server;
before(async () => { browser = await launch(); });
after(() => browser.close());
beforeEach(async () => { server = await startServer(); });
afterEach(() => server.close());
const reload = async (page) => { await page.reload(); await page.waitForFunction(() => ready); };

test("signed-out work survives a refresh and is labelled", async () => {
  const page = await browser.device(server);
  await page.waitForFunction(() => ready);
  assert.deepEqual(await titles(page), { "DUE TODAY": [], "To Do": [], Done: [] });
  assert.equal(await status(page), "Saved on this device");
  await addCard(page, "To Do", "buy milk");
  await saved(page);
  await reload(page);
  assert.deepEqual((await titles(page))["To Do"], ["buy milk"]);
  assert.deepEqual(page.errors, []);
  assert.equal(server.requests.length, 0);
});

test("two signed-out tabs do not overwrite each other", async () => {
  const one = await browser.device(server);
  await one.waitForFunction(() => ready);
  const two = await one.context().newPage();
  await two.goto(server.url);
  await two.waitForFunction(() => ready);
  await addCard(one, "To Do", "one");
  await addCard(two, "To Do", "two");
  await saved(two);
  await reload(one);
  assert.deepEqual((await titles(one))["To Do"].sort(), ["one", "two"]);
});

test("signing in offers a copy, keeps the original and does not offer twice", async () => {
  const page = await browser.device(server);
  await page.waitForFunction(() => ready);
  await addCard(page, "To Do", "from device");
  await saved(page);
  await signIn(page, users.fresh);
  await page.waitForSelector("#copy-modal.open");
  const count = async () => (await server.db.query("select name from public.boards order by name")).rows.map((row) => row.name);
  assert.deepEqual(await count(), ["Personal Board"], "nothing is copied before the answer");
  await page.click("#copy-confirm");
  await page.waitForSelector("#copy-modal:not(.open)", { state: "attached" });
  assert.deepEqual(await count(), ["Personal Board", "Personal Board (from this device)"]);
  assert.deepEqual((await titles(page))["To Do"], ["from device"]);
  assert.match(await page.evaluate(() => localStorage.getItem("trellis-device-boards")), /from device/);
  await reload(page);
  assert.equal(await page.locator("#copy-modal.open").count(), 0);
  assert.equal((await count()).length, 2);
});

test("declining copies nothing and can be changed later", async () => {
  const page = await browser.device(server);
  await page.waitForFunction(() => ready);
  await addCard(page, "To Do", "keep local");
  await saved(page);
  await signIn(page, users.fresh);
  await page.click("#copy-decline");
  await reload(page);
  assert.equal(await page.locator("#copy-modal.open").count(), 0);
  await page.evaluate(() => openAuthModal());
  await page.click("#copy-device-button");
  await page.waitForSelector("#copy-modal.open");
});

test("signing out returns to the boards on this device", async () => {
  const page = await browser.device(server);
  await page.waitForFunction(() => ready);
  await addCard(page, "To Do", "device card");
  await saved(page);
  await signIn(page, users.fresh);
  await page.click("#copy-decline");
  await page.evaluate(() => { signOut(); });
  await page.waitForFunction(() => window.store !== null && typeof store !== "undefined" && store?.kind === "device" && ready);
  assert.deepEqual((await titles(page))["To Do"], ["device card"]);
});

test("python3 app.py still saves to data.json, and two tabs merge", async () => {
  const dir = mkdtempSync(join(tmpdir(), "trellis-"));
  const root = new URL("../../", import.meta.url).pathname;
  for (const file of ["index.html", "favicon.png"]) cpSync(join(root, file), join(dir, file));
  writeFileSync(join(dir, "app.py"), readFileSync(join(root, "app.py"), "utf8").replace("PORT = 8000", "PORT = 8131"));
  cpSync(join(root, "data.sample.json"), join(dir, "data.json"));
  const python = spawn("python3", ["app.py"], { cwd: dir, env: { ...process.env, SUPABASE_URL: "", SUPABASE_ANON_KEY: "" } });
  try {
    const url = "http://localhost:8131";
    for (let i = 0; i < 50; i++) { try { await fetch(url); break; } catch { await new Promise((r) => setTimeout(r, 100)); } }
    const one = await browser.device({ url });
    const two = await browser.device({ url });
    await Promise.all([one, two].map((page) => page.waitForFunction(() => ready)));
    assert.equal(await one.textContent("#user-chip"), "Local mode");
    await addCard(one, "To Do", "one");
    await saved(one);
    await addCard(two, "To Do", "two");
    await saved(two);
    const data = JSON.parse(readFileSync(join(dir, "data.json"), "utf8"));
    assert.deepEqual(data.boards[0].lists[1].cards.map((card) => card.title).sort(), ["Try adding a card", "one", "two"]);
    assert.deepEqual([...one.errors, ...two.errors], []);
  } finally {
    python.kill();
    rmSync(dir, { recursive: true, force: true });
  }
});
