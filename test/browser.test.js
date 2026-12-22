// Plays the solo game in a real browser, at phone and desktop size.
//
//   npm test                  everything
//   npm test -- search        only the tests whose name contains "search"
//
// The page is served from public/ without a Worker, with a small made-up roster and a
// fixed mystery player, so results do not change with the daily data. Versus is not covered.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { chromium } from "playwright-core";

const PUBLIC = path.resolve(import.meta.dirname, "../public");
const SITE = "http://nbadle.test";
const TYPES = { ".html": "text/html", ".css": "text/css", ".js": "text/javascript", ".json": "application/json", ".svg": "image/svg+xml", ".png": "image/png" };
const SIZES = {
  phone: { viewport: { width: 375, height: 760 }, hasTouch: true, isMobile: true },
  desktop: { viewport: { width: 1280, height: 800 } },
};

const base = { team: "BOS", conf: "East", div: "Atlantic", pos: "G", height: "6'4\"", age: 25, number: 7, pts: 20, reb: 5, ast: 5, stl: 1, blk: 0.5, fg3m: 2, is_starter: true };
const NAMES = ["Mystery Target", "Alan Wrong", "Bobby Wrong", "Carl Wrong", "Dario Šarić", "Evan Wrong", "Frank Wrong", "Gus Wrong", "Hal Wrong"];
const ROSTER = NAMES.map((name, i) => ({ ...base, id: i + 1, name, number: i + 1 }));

let browser;
before(async () => {
  // Uses the Chrome that is already installed. CHROME_PATH points at another one.
  const executablePath = process.env.CHROME_PATH;
  browser = await chromium.launch(executablePath ? { executablePath } : { channel: "chrome" });
});
after(() => browser?.close());

/** Open the site and play: `run` gets the page, and any script error fails the test. */
async function play(size, run, { mode = "classic" } = {}) {
  const context = await browser.newContext({ ...SIZES[size], reducedMotion: "reduce" });
  const errors = [];
  try {
    const page = await context.newPage();
    page.setDefaultTimeout(5000);
    page.on("pageerror", (e) => errors.push(e.message));
    await page.addInitScript(() => { Math.random = () => 0; }); // the first player is the mystery player
    await page.route("**/*", async (route) => {
      const url = new URL(route.request().url());
      if (url.origin !== SITE || url.pathname.startsWith("/api/")) return route.abort();
      if (url.pathname === "/players.json") return route.fulfill({ json: ROSTER });
      const file = path.join(PUBLIC, url.pathname === "/" ? "index.html" : url.pathname);
      try {
        await route.fulfill({ body: await readFile(file), contentType: TYPES[path.extname(file)] ?? "application/octet-stream" });
      } catch {
        await route.fulfill({ status: 404, body: "" });
      }
    });
    await page.goto(SITE);
    await page.click("#solo-btn");
    await page.click(`#start-screen .mode-card[data-mode="${mode}"]`);
    await page.locator("#loading-indicator").waitFor({ state: "hidden" });
    await run(page);
  } finally {
    await context.close();
  }
  assert.deepEqual(errors, [], "script errors on the page");
}

const box = (page) => page.locator("#player-input");
const options = (page) => page.locator("#autocomplete-list [role=option]");
const noMatch = (page) => page.locator("#no-match").getByText("No players match");
const gone = (locator) => locator.waitFor({ state: "hidden" });
const type = (page, text) => box(page).fill(text);
async function guess(page, name) {
  await type(page, name);
  await options(page).first().click();
}

for (const size of Object.keys(SIZES)) {
  test(`search: suggestions, arrow keys and accents (${size})`, () => play(size, async (page) => {
    await type(page, "wrong");
    assert.equal(await options(page).count(), 7);
    await box(page).press("ArrowDown");
    assert.match(await page.locator(".ac-item.is-active").innerText(), /Bobby/);
    await type(page, "saric");
    assert.match(await options(page).first().innerText(), /Dario Šarić/);
    await box(page).press("Enter");
    await page.getByText("Dario Šarić").waitFor();
    assert.equal(await box(page).inputValue(), "");
  }));

  test(`search: says when no player matches (${size})`, () => play(size, async (page) => {
    await type(page, "zzzz");
    await noMatch(page).waitFor();
    assert.equal(await options(page).count(), 0);
    assert.equal(await box(page).getAttribute("aria-expanded"), "false");
    await noMatch(page).click();
    await page.keyboard.press("Escape"); // goes to the box only if the click left the focus there
    await gone(noMatch(page));
    await type(page, "zzzz");
    await noMatch(page).waitFor();
    await box(page).press("Enter");
    await page.getByText("No player matches that name").waitFor();
    await type(page, "alan");
    await gone(noMatch(page));
    assert.equal(await options(page).count(), 1);
  }));

  for (const mode of ["classic", "stats"]) {
    test(`solo: winning in ${mode} mode (${size})`, () => play(size, async (page) => {
      await guess(page, "Alan Wrong");
      await guess(page, "Mystery Target");
      await page.locator("#win-modal").waitFor();
      assert.equal(await page.locator("#win-name").innerText().then((t) => t.toLowerCase()), "mystery target");
      assert.ok(await box(page).isDisabled());
    }, { mode }));
  }

  test(`solo: losing after 8 wrong guesses (${size})`, () => play(size, async (page) => {
    for (const name of NAMES.slice(1)) await guess(page, name);
    await page.locator("#win-modal").waitFor();
    assert.equal(await page.locator("#win-name").innerText().then((t) => t.toLowerCase()), "mystery target");
  }));

  test(`layout: nothing is wider than the screen (${size})`, () => play(size, async (page) => {
    await guess(page, "Alan Wrong");
    const { content, screen } = await page.evaluate(() => ({ content: document.documentElement.scrollWidth, screen: innerWidth }));
    assert.ok(content <= screen, `${content}px of content on a ${screen}px screen`);
  }));
}

test("data: the real roster has what the game needs", async () => {
  const players = JSON.parse(await readFile(path.join(PUBLIC, "players.json"), "utf8"));
  assert.ok(players.length > 400, `only ${players.length} players`);
  assert.equal(new Set(players.map((p) => p.id)).size, players.length, "ids are unique");
  for (const p of players) for (const k of ["name", "team", "conf", "div", "pos", "height"]) assert.ok(p[k], `${p.name ?? p.id} has no ${k}`);
});
