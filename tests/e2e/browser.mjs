import { chromium } from "playwright-core";

// Realtime needs a websocket server, so the channel is replaced by one the tests control.
const FAKE_REALTIME = `
;(() => {
  const real = window.supabase.createClient;
  window.supabase = { ...window.supabase, createClient: (...args) => {
    const client = real(...args);
    client.channel = () => {
      const channel = { on: (_type, _filter, handler) => { window.__realtime = { ...window.__realtime, change: handler }; return channel; },
        subscribe: (handler) => { window.__realtime = { ...window.__realtime, status: handler }; return channel; } };
      return channel;
    };
    client.removeChannel = () => {};
    return client;
  } };
})();`;

let library;
export async function launch() {
  const browser = await chromium.launch({ channel: "chrome", headless: true });
  // Each device is its own browser profile.
  const device = async (server, { user, viewport = { width: 1280, height: 800 }, time, ...options } = {}) => {
    const context = await browser.newContext({ viewport, reducedMotion: "reduce", ...options });
    await context.route("https://cdn.jsdelivr.net/**", async (route) => {
      library ||= await (await fetch(route.request().url())).text();
      route.fulfill({ contentType: "text/javascript", body: library + FAKE_REALTIME });
    });
    const page = await context.newPage();
    page.errors = [];
    page.on("pageerror", (error) => page.errors.push(error.message));
    if (time) await page.clock.install({ time: new Date(time) });
    await page.goto(server.url);
    if (user) await signIn(page, user);
    return page;
  };
  return { device, close: () => browser.close() };
}

export async function signIn(page, user) {
  await page.evaluate(() => openAuthModal());
  await page.fill("#auth-email", user.email);
  await page.fill("#auth-password", "test-password");
  await page.click("#auth-login-fields button:text-is('Sign in')");
  await page.waitForFunction((id) => ready && accountId === id, user.id);
}

export async function addCard(page, list, title) {
  const column = page.locator(".list", { has: page.locator(`.list-title:text-is("${list}")`) });
  if (await column.locator(".add-card-btn").count()) await column.locator(".add-card-btn").click();
  await column.locator(".add-card-form textarea").fill(title);
  await column.locator(".submit-btn").click();
}

export const saved = (page) => page.waitForFunction(() => document.getElementById("save-status").textContent.startsWith("Saved") && ![...sync.values()].some((entry) => entry.saving));
export const status = (page) => page.textContent("#save-status");
export const titles = (page) => page.evaluate(() => Object.fromEntries(getActiveBoard().lists.map((list) => [list.name, list.cards.map((card) => card.title)])));
export const openCard = (page, title) => page.locator(".card", { hasText: title }).first().click();
