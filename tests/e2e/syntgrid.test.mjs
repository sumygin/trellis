// Runs the real Python files from api/ against the local stand-in for Supabase.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { startApi } from "./python-api.mjs";
import { startServer, users, BOARD } from "./fake-supabase.mjs";
import { launch } from "./browser.mjs";

let server, api, urls;

before(async () => {
  server = await startServer();
  await server.seed([{ id: "l1", name: "To Do", cards: [
    { id: "c1", title: "Gym", description: "", due: "2026-12-24T19:00", completed: false, links: [], checklist: [{ id: "k", text: "Shoes", done: true }], coverImage: null, _movedForDue: "2026-12-24T19:00", recurrence: { weekday: 4, time: "19:00", seriesId: "s", listId: "l1", spawned: false } },
    { id: "c2", title: "Milk", description: "Oat", due: null, completed: true, links: ["https://example.com"], checklist: [], coverImage: null }
  ] }]);
  api = await startApi(server, ["boards", "board", "session"]);
  urls = api.urls;
});
after(async () => { api?.stop(); await server.close(); });

const call = async (url, { token, ...options } = {}) => {
  const res = await fetch(url, { ...options, headers: { Origin: "https://syntgrid.vercel.app", ...(token ? { Authorization: `Bearer ${token}` } : {}) } });
  assert.equal(res.headers.get("access-control-allow-origin"), "https://syntgrid.vercel.app");
  return [res.status, await res.json()];
};
const refresh = (refreshToken) => call(urls.session, { method: "POST", body: JSON.stringify({ refreshToken }) });
const tokenFor = async (name) => (await refresh(`refresh-${users[name].email}`))[1].accessToken;

test("/api/session renews a session and refuses a bad one", async () => {
  const [status, body] = await refresh(`refresh-${users.owner.email}`);
  assert.equal(status, 200);
  assert.ok(body.accessToken && body.refreshToken);
  assert.equal((await refresh("nonsense"))[0], 401);
  assert.equal((await refresh(""))[0], 400);
});

test("/api/boards lists each person's boards with their role", async () => {
  for (const [name, role] of [["owner", "owner"], ["editor", "editor"], ["viewer", "viewer"]]) {
    const [status, body] = await call(urls.boards, { token: await tokenFor(name) });
    assert.equal(status, 200);
    assert.deepEqual(body.boards.filter((board) => board.id === BOARD), [{ id: BOARD, name: "Shared", role }]);
  }
  const [, outsider] = await call(urls.boards, { token: await tokenFor("outsider") });
  assert.ok(!outsider.boards.some((board) => board.id === BOARD));
  assert.equal((await call(urls.boards))[0], 401);
});

test("/api/board returns the same compact shape, by id and by name", async () => {
  const token = await tokenFor("viewer");
  const expected = { v: 1, b: "Shared", l: [{ n: "To Do", c: [
    { t: "Gym", due: "2026-12-24T19:00", k: [{ t: "Shoes", done: true }] },
    { t: "Milk", d: "Oat", done: true, links: ["https://example.com"] }
  ] }] };
  assert.deepEqual(await call(`${urls.board}?id=${BOARD}`, { token }), [200, expected]);
  assert.deepEqual(await call(`${urls.board}?name=Shared`, { token }), [200, expected]);
  assert.equal((await call(`${urls.board}?id=${BOARD}`, { token: await tokenFor("outsider") }))[0], 404);
  assert.equal((await call(urls.board, { token }))[0], 400);
  assert.equal((await call(`${urls.board}?id=${BOARD}`))[0], 401);
});

test("the sign-in popup still hands syntgrid its session", async () => {
  const browser = await launch();
  try {
    const page = await browser.device(server, { user: users.owner });
    await page.context().route("http://localhost:3000/**", (route) => route.fulfill({ contentType: "text/html", body: "<script>addEventListener('message', (event) => { window.got = { origin: event.origin, data: event.data }; });</script>" }));
    const opener = await page.context().newPage();
    await opener.goto("http://localhost:3000/");
    await opener.evaluate((url) => { window.open(url, "trellis"); }, `${server.url}/?syntgridOrigin=${encodeURIComponent("http://localhost:3000")}`);
    await opener.waitForFunction(() => window.got?.data?.type === "TRELLIS_SUPABASE_SESSION", null, { timeout: 15000 });
    assert.equal(await opener.evaluate(() => window.got.origin), server.url);
  } finally { await browser.close(); }
});
