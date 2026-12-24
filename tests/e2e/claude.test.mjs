import { test, before, after, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { startServer, users, BOARD } from "./fake-supabase.mjs";
import { startApi } from "./python-api.mjs";
import { launch, signIn, addCard, saved, titles } from "./browser.mjs";

let browser, server, api, url;
const card = (id, extra = {}) => ({ id, title: id, description: "", due: null, completed: false, checklist: [], links: [], coverImage: null, ...extra });
const seed = (...cards) => server.seed([{ id: "d", name: "DUE TODAY", cards: [] }, { id: "t", name: "To Do", cards }, { id: "w", name: "Waiting", cards: [] }, { id: "x", name: "Done", cards: [] }]);
const connect = async (options) => { server = await startServer(options); api = await startApi(server, ["mcp"]); url = api.urls.mcp; };

before(async () => { browser = await launch(); });
after(() => browser.close());
beforeEach(() => connect());
afterEach(async () => { assert.equal(api.errors(), ""); api.stop(); await server.close(); });

const post = (body, headers = {}) => fetch(url, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: typeof body === "string" ? body : JSON.stringify(body) });
const request = (method, params, user = "owner") => post({ jsonrpc: "2.0", id: 7, method, params }, { Authorization: `Bearer ${server.appToken(users[user])}` });
// Returns the tool's data, or its error text.
const use = async (name, args = {}, user) => {
  const { result } = await (await request("tools/call", { name, arguments: args }, user)).json();
  return result.isError ? result.content[0].text : JSON.parse(result.content[0].text);
};
const stored = async (title) => (await server.board()).data.lists.flatMap((list) => list.cards).find((item) => item.title === title);

test("without a token Claude is told where to sign in", async () => {
  const res = await post({ jsonrpc: "2.0", id: 1, method: "initialize" });
  assert.equal(res.status, 401);
  const location = res.headers.get("www-authenticate").match(/resource_metadata="([^"]+)"/)[1];
  const metadata = await (await fetch(location)).json();
  assert.equal(metadata.resource, url);
  assert.deepEqual(metadata.authorization_servers, [`${server.url}/auth/v1`]);
  assert.equal((await post({ jsonrpc: "2.0", id: 1, method: "ping" }, { Authorization: "Bearer nonsense" })).status, 401);
  server.expireTokens = true;
  assert.equal((await request("tools/call", { name: "list_boards" })).status, 401);
});

test("handshake, notifications and refused requests", async () => {
  const start = await (await request("initialize", { protocolVersion: "2025-06-18" })).json();
  assert.equal(start.result.protocolVersion, "2025-06-18");
  assert.equal((await (await request("initialize", { protocolVersion: "1999-01-01" })).json()).result.protocolVersion, "2025-11-25");
  const auth = { Authorization: `Bearer ${server.appToken(users.owner)}` };
  assert.equal((await post({ jsonrpc: "2.0", method: "notifications/initialized" }, auth)).status, 202);
  assert.equal((await fetch(url)).status, 405);
  assert.equal((await post("{", auth)).status, 400);
  assert.equal((await post([], auth)).status, 400);
  assert.equal((await post({ jsonrpc: "2.0", id: 1, method: "ping" }, { ...auth, Origin: "https://evil.example" })).status, 403);
  assert.equal((await post({ jsonrpc: "2.0", id: 1, method: "ping" }, { ...auth, "MCP-Protocol-Version": "1999-01-01" })).status, 400);
  assert.equal((await (await request("tools/call", { name: "delete_board" })).json()).error.code, -32601);
});

test("Claude adds, edits, moves and completes cards, and the open page shows them", async () => {
  await seed(card("late", { due: "2027-03-01T00:00" }), card("undated"));
  const page = await browser.device(server, { user: users.owner, time: "2026-12-24T12:00:00" });
  assert.deepEqual((await use("list_boards")).boards, [{ id: BOARD, name: "Shared", role: "owner" }]);

  const { added } = await use("add_cards", { board: "shared", cards: [
    { title: "Book dentist", due: "2027-01-05T09:30", description: "Ask about Friday", checklist: ["Call", "Confirm"] },
    { title: "Yoga", due: "2027-01-03T18:00", repeat: "weekly" },
    { title: "Chase landlord", list: "waiting" },
    { title: "Rent", list: "waiting", due: "2027-01-31T09:00", repeat: "monthly" }
  ] });
  assert.deepEqual(added.map((item) => item.list), ["To Do", "To Do", "Waiting", "Waiting"]);
  const rent = (await stored("Rent")).recurrence;
  assert.deepEqual([rent.every, rent.day, rent.time, rent.listId], ["month", 31, "09:00", "w"]);
  assert.deepEqual((await server.titles())["To Do"], ["Yoga", "Book dentist", "late", "undated"]);
  const { recurrence } = await stored("Yoga");
  assert.deepEqual([recurrence.weekday, recurrence.time, recurrence.listId, recurrence.spawned], [0, "18:00", "t", false]);

  const board = await use("get_board", { board: BOARD });
  const dentist = board.lists[1].cards.find((item) => item.title === "Book dentist");
  await use("update_card", { board: BOARD, card_id: dentist.id, title: "Book the dentist", due: "", check_items: [dentist.checklist[0].id], add_checklist_items: ["Pay"] });
  const changed = await stored("Book the dentist");
  assert.equal(changed.due, null);
  assert.equal(changed.description, "Ask about Friday");
  assert.deepEqual(changed.checklist.map((item) => [item.text, item.done]), [["Call", true], ["Confirm", false], ["Pay", false]]);

  await use("move_card", { board: BOARD, card_id: "undated", list: "Waiting" });
  await use("complete_card", { board: BOARD, card_id: "late" });
  await use("complete_card", { board: BOARD, card_id: "late" });
  await page.evaluate(() => refreshBoards());
  assert.deepEqual(await titles(page), { "DUE TODAY": [], "To Do": ["Yoga", "Book the dentist"], Waiting: ["Rent", "Chase landlord", "undated"], Done: ["late"] });
  assert.deepEqual(page.errors, []);

  const again = await use("get_board", { board: BOARD });
  assert.equal(again.lists[3].completed_cards_hidden, 1);
  assert.equal((await use("get_board", { board: BOARD, include_completed: true })).lists[3].cards[0].title, "late");
  await use("complete_card", { board: BOARD, card_id: "late", completed: false });
  assert.equal((await stored("late")).completed, false);
});

test("a card due today goes to DUE TODAY and returns when Claude postpones it", async () => {
  await seed();
  const page = await browser.device(server, { user: users.owner, time: "2026-12-24T12:00:00" });
  const { added } = await use("add_cards", { board: BOARD, cards: [{ title: "Gym", due: "2026-12-24T19:00" }] });
  await page.evaluate(async () => { await refreshBoards(); await runDueMomentAutomations(); });
  await saved(page);
  assert.deepEqual((await server.titles())["DUE TODAY"], ["Gym"]);
  await use("update_card", { board: BOARD, card_id: added[0].id, due: "2026-12-28T19:00" });
  assert.deepEqual((await server.titles())["To Do"], ["Gym"]);
});

test("Claude and people editing at the same time lose nothing", async () => {
  await seed(card("a"));
  const page = await browser.device(server, { user: users.editor });
  const names = ["c1", "c2", "c3", "c4"];
  await Promise.all([
    ...names.map((title) => use("add_cards", { board: BOARD, cards: [{ title }] })),
    addCard(page, "To Do", "from the page"),
    use("complete_card", { board: BOARD, card_id: "a" })
  ]);
  await saved(page);
  const now = await server.titles();
  assert.deepEqual([...now["To Do"]].sort(), [...names, "from the page"]);
  assert.deepEqual(now.Done, ["a"]);
});

test("roles apply: viewers read, outsiders see nothing", async () => {
  await seed(card("a"));
  assert.equal((await use("get_board", { board: BOARD }, "viewer")).lists[1].cards.length, 1);
  assert.match(await use("complete_card", { board: BOARD, card_id: "a" }, "viewer"), /can only view/);
  assert.deepEqual((await use("list_boards", {}, "outsider")).boards, []);
  assert.match(await use("get_board", { board: BOARD }, "outsider"), /No such board/);
  assert.equal((await stored("a")).completed, false);
});

test("mistakes are explained and change nothing", async () => {
  await seed(card("a"));
  const before = JSON.stringify((await server.board()).data);
  const add = (item) => use("add_cards", { board: BOARD, cards: [{ title: "ok" }, item] });
  assert.match(await add({ title: "x", due: "2026-02-31T10:00" }), /not a valid due date/);
  assert.match(await add({ title: "x", due: "2026-12-24T10:00Z" }), /not a valid due date/);
  assert.match(await add({ title: "x", list: "Nope" }), /Lists on this board: DUE TODAY, To Do/);
  assert.match(await add({ title: "x", repeat: "weekly" }), /needs a due date/);
  assert.match(await add({ title: "x", due: "2027-01-01", repeat: "daily" }), /one of: weekly, monthly/);
  assert.match(await add({ title: "  " }), /needs a title/);
  assert.match(await add({ title: "x".repeat(501) }), /longer than 500/);
  assert.match(await add({ title: 5 }), /must be of type string/);
  assert.match(await use("add_cards", { board: BOARD, cards: [] }), /1 to 50/);
  assert.match(await use("update_card", { board: BOARD, card_id: "a", owner_id: "x" }), /unknown field/);
  assert.match(await use("complete_card", { board: BOARD, card_id: "gone" }), /No such card/);
  assert.equal(JSON.stringify((await server.board()).data), before);
});

test("before the revision migration Claude can read but refuses to write", async () => {
  api.stop(); await server.close();
  await connect({ migrationsUpTo: 2 });
  await seed(card("a"));
  assert.equal((await use("get_board", { board: BOARD })).lists[1].cards[0].title, "a");
  assert.match(await use("complete_card", { board: BOARD, card_id: "a" }), /newest database update/);
  assert.equal((await stored("a")).completed, false);
});

test("approval page: connect, cancel, sign in first, and refuse unknown sites", async () => {
  const claude = "https://claude.ai/api/mcp/auth_callback";
  server.authorizations.set("yes", { name: "Claude", redirect_uri: claude });
  server.authorizations.set("no", { name: "Claude", redirect_uri: claude });
  server.authorizations.set("local", { name: "Claude Code", redirect_uri: "http://localhost:3118/callback" });
  server.authorizations.set("evil", { name: "Claude", redirect_uri: "https://claude.ai.evil.example/callback" });
  const page = await browser.device(server);
  await page.context().route("https://claude.ai/**", (route) => route.fulfill({ contentType: "text/html", body: "back in Claude" }));

  await page.goto(`${server.url}/connect?authorization_id=yes`);
  await page.click("button:text-is('Sign in')");
  await page.waitForSelector("#auth-modal.open");
  await page.fill("#auth-email", users.owner.email);
  await page.fill("#auth-password", "test-password");
  await page.click("#auth-login-fields button:text-is('Sign in')");
  await page.waitForURL("**/connect?authorization_id=yes");
  await page.waitForSelector("h1:text-is('Connect Claude to Trellis?')");
  assert.equal(await page.textContent("#host"), "claude.ai");
  assert.equal(await page.textContent("#account"), users.owner.email);
  if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/connect.png` });
  await page.click("button:text-is('Connect')");
  await page.waitForURL(`${claude}?code=abc`);
  assert.equal(server.authorizations.get("yes").decision, "approve");

  await page.goto(`${server.url}/connect?authorization_id=no`);
  await page.click("button:text-is('Cancel')");
  await page.waitForURL(`${claude}?error=access_denied`);

  await page.goto(`${server.url}/connect?authorization_id=local`);
  await page.waitForSelector("#local-warning:visible");

  await page.goto(`${server.url}/connect?authorization_id=evil`);
  await page.waitForSelector("#message:has-text('unknown site')");
  assert.equal(await page.locator("button:visible").count(), 0);
  assert.equal(server.authorizations.get("evil").decision, undefined);

  await page.goto(`${server.url}/connect?authorization_id=expired`);
  await page.waitForSelector("#message:has-text('Start again from Claude')");
  assert.deepEqual(page.errors, []);
});

test("Account lists connected apps and disconnects them", async () => {
  server.grants = [{ client: { id: "claude-client", name: "Claude" }, scopes: ["email"], granted_at: "2026-12-24T12:00:00Z" }];
  const page = await browser.device(server, { user: users.owner });
  page.on("dialog", (dialog) => dialog.accept());
  await page.evaluate(() => { document.getElementById("copy-modal").classList.remove("open"); openAuthModal(); });
  await page.click("#connected-apps button:text-is('Disconnect')");
  await page.waitForSelector("#auth-status:has-text('Disconnected')");
  await page.waitForFunction(() => !document.getElementById("connected-apps").textContent);
  assert.deepEqual(server.grants, []);
});

test("vercel.json serves every endpoint and the sign-in address", () => {
  const root = new URL("../../", import.meta.url);
  const { builds, routes } = JSON.parse(readFileSync(new URL("vercel.json", root)));
  for (const file of readdirSync(new URL("api/", root)).filter((name) => name.endsWith(".py"))) assert.ok(builds.some((build) => build.src === `api/${file}`), file);
  const target = (path) => routes.find((route) => !route.continue && new RegExp(`^${route.src}$`).test(path)).dest;
  assert.equal(target("/api/mcp"), "/api/mcp.py");
  assert.equal(target("/connect"), "/connect.html");
  for (const path of ["/.well-known/oauth-protected-resource", "/.well-known/oauth-protected-resource/api/mcp"]) assert.equal(target(path), "/api/mcp.py?resource_metadata=1");
  assert.equal(target("/"), "/index.html");
});
