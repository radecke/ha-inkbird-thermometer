// Browser check of the cook card's in-place updates (not run by pytest).
// Run: node tests/browser/card_scroll_check.mjs [path/to/playwright/index.mjs]
//
// Chromium and WebKit: a tall page with the card at the top and filler
// below, scrolled to the middle; 30 value updates of a running cook (mocked
// states, no Home Assistant). Asserts that scrollY never changes, the card
// height stays the same and the updated elements are the same nodes; then
// an input typed into (oven 180 -> 190) follows the entity (190, 200, 210;
// morphPart sets .value, not only the attribute).
import { fileURLToPath } from "node:url";
import path from "node:path";

const here = path.dirname(fileURLToPath(import.meta.url));
const CARD = process.env.CARD_PATH || path.join(here, "../../custom_components/inkbird_thermometer/www/inkbird-cook-card.js");
const PW = process.argv[2] || "playwright"; // path to playwright/index.mjs if not resolvable
const { chromium, webkit } = await import(PW);

const PAGE = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<style>
:root{--primary-color:#03a9f4;--warning-color:#ffa600;--success-color:#43a047;--error-color:#db4437;--secondary-text-color:#727272;--primary-text-color:#212121;--card-background-color:#fff;--divider-color:#e0e0e0;--secondary-background-color:#f5f5f5;--text-primary-color:#fff}
body{margin:0;padding:8px;font-family:Helvetica,sans-serif;background:var(--secondary-background-color)}
ha-card{display:block;background:var(--card-background-color);border-radius:12px}
.filler{height:3000px}
</style></head><body><div id="host"></div><div class="filler"></div></body></html>`;

// Chromium of the local Playwright cache (the package may expect another
// build); CHROMIUM_PATH overrides it.
const CHROMIUM =
  process.env.CHROMIUM_PATH ||
  `${process.env.HOME}/Library/Caches/ms-playwright/chromium-1217/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing`;

// WebKit: the build matching the Playwright package (webkit-2368 for
// 1.64; an older cache build fails with protocol errors); WEBKIT_PATH
// overrides it.
const WEBKIT = process.env.WEBKIT_PATH || undefined;

async function check(type, launcher) {
  const browser = await launcher.launch({ executablePath: type === "chromium" ? CHROMIUM : WEBKIT });
  const page = await browser.newPage({ viewport: { width: 1180, height: 600 } });
  await page.setContent(PAGE);
  await page.addScriptTag({ path: CARD });
  await page.evaluate(() => {
    const now = Date.now();
    const E = {
      "sensor.temperature": "sensor.t", "sensor.cook_progress": "sensor.p", "sensor.cook_finish": "sensor.f",
      "sensor.cook_eta": "sensor.eta", "sensor.cook_start": "sensor.start", "sensor.cook_food": "sensor.food",
      "sensor.cook_doneness": "sensor.done", "number.target_temperature": "number.target",
      "select.alarm_mode": "select.mode", "sensor.probe_battery": "sensor.pb", "sensor.station_battery": "sensor.sb",
      "number.oven_temperature": "number.oven",
    };
    const entities = {};
    for (const [k, id] of Object.entries(E)) entities[id] = { entity_id: id, device_id: "d", platform: "inkbird_thermometer", translation_key: k.split(".")[1] };
    const start = now - 20 * 60000;
    const history = [];
    for (let m = 0; m <= 20; m++) history.push({ s: (20 + m * 1.2).toFixed(1), lu: (start + m * 60000) / 1000 });
    window._states = (i) => {
      const t = now + i * 3000;
      const cur = 44 + i * 0.05;
      const finish = t + (30 - i * 0.02) * 60000;
      const fc = [];
      for (let k = 0; k <= 12; k++) fc.push([t / 1000 - 30 + ((finish - t) / 1000) * (k / 12), cur + (60 - cur) * (k / 12)]);
      const st = {
        "sensor.t": { state: cur.toFixed(2), last_updated: new Date(t).toISOString(), attributes: { unit_of_measurement: "°C" } },
        "sensor.p": { state: String(60 + i * 0.1) },
        "sensor.f": { state: new Date(finish).toISOString() },
        "sensor.eta": { state: "estimate", attributes: { method: i % 2 ? "curve" : "line", forecast: fc, risen: true } },
        "sensor.start": { state: new Date(start).toISOString() },
        "sensor.food": { state: "custom" },
        "sensor.done": { state: "unknown" },
        "number.target": { state: "60", attributes: { unit_of_measurement: "°C" } },
        "select.mode": { state: "target" },
        "sensor.pb": { state: String(80 - (i % 3)) },
        "sensor.sb": { state: "100" },
        "number.oven": { state: window._oven || "0", attributes: { unit_of_measurement: "°C", min: 0 } },
      };
      for (const [id, v] of Object.entries(st)) st[id] = { entity_id: id, last_updated: v.last_updated || new Date(t).toISOString(), last_changed: new Date(t).toISOString(), attributes: {}, ...v };
      return st;
    };
    const card = document.createElement("inkbird-cook-card");
    card.setConfig({ entity: "sensor.t" });
    const hass = {
      connection: {},
      locale: { language: "de", time_format: "24" },
      config: { unit_system: { temperature: "°C" } },
      entities,
      states: window._states(0),
      callWS: async (msg) => {
        if (msg.type === "inkbird_thermometer/presets") return { categories: [{ key: "custom", name: "Eigene Temperatur", name_en: "Custom temperature" }], foods: [{ key: "custom", name: "Eigene", name_en: "Custom", short: "Eigene", short_en: "Custom", category: "custom", levels: [], default_level: null, target: null, target_fahrenheit: null, pre_alarm: 0, carryover: null }], doneness: [], custom: "custom", legacy_foods: [], carryover: {}, pre_alarm: [0, 5, 10, 20, 30], pre_alarm_max: 140 };
        if (msg.type === "inkbird_thermometer/session") return { entry_id: "e", session: { start_temperature: 20 }, custom: null };
        if (msg.type === "history/history_during_period") return { "sensor.t": history };
        return null;
      },
      callService: async () => {},
    };
    window._hass = hass;
    window._card = card;
    document.getElementById("host").appendChild(card);
    card.hass = hass;
  });
  await page.waitForTimeout(500);
  await page.evaluate(() => window.scrollTo(0, 1200));
  await page.waitForTimeout(200);
  const probe = () =>
    page.evaluate(() => {
      const r = window._card.shadowRoot;
      const q = (s) => r.querySelector(s);
      window._nodes = window._nodes || {};
      const nodes = {
        progress: q(".progress"), fill: q(".bar .fill"), eta: q(".eta"), line: q("path.line"),
        forecast: q("path.forecast"), dot: q(".now-dot"), head: q(".head"), svg: q(".chart svg"),
      };
      const same = {};
      for (const [k, el] of Object.entries(nodes)) {
        if (window._nodes[k] !== undefined) same[k] = window._nodes[k] === el;
        window._nodes[k] = el;
      }
      return { y: window.scrollY, h: window._card.getBoundingClientRect().height, same, d: nodes.line && nodes.line.getAttribute("d").slice(-20) };
    });
  const first = await probe();
  const results = [];
  for (let i = 1; i <= 30; i++) {
    await page.evaluate((i) => {
      window._hass = { ...window._hass, states: window._states(i) };
      window._card.hass = window._hass;
    }, i);
    await page.waitForTimeout(120);
    results.push(await probe());
  }
  // The oven stepper: the entity changes to 190, 200 and 210 - the value shows
  // each in place (Oven already set, 180: the block keeps its structure).
  await page.evaluate(() => {
    window._oven = "180";
    window._hass = { ...window._hass, states: window._states(30) };
    window._card.hass = window._hass;
  });
  await page.waitForTimeout(150);
  const field = page.locator("inkbird-cook-card").locator(".ostep .nval");
  const shown = [];
  for (const [i, oven] of [[31, "190"], [32, "200"], [33, "210"]]) {
    await page.evaluate(({ i, oven }) => {
      window._oven = oven;
      window._hass = { ...window._hass, states: window._states(i) };
      window._card.hass = window._hass;
    }, { i, oven });
    await page.waitForTimeout(150);
    shown.push((await field.textContent()).replace(/[^0-9]/g, ""));
  }
  await browser.close();
  const ys = new Set([first.y, ...results.map((r) => r.y)]);
  const hs = new Set([first.h, ...results.map((r) => r.h)]);
  const replaced = results.flatMap((r) => Object.entries(r.same).filter(([, v]) => !v).map(([k]) => k));
  const changed = new Set(results.map((r) => r.d)).size;
  const inputOk = shown.join(",") === "190,200,210";
  const ok = ys.size === 1 && hs.size === 1 && replaced.length === 0 && changed > 1 && inputOk;
  console.log(JSON.stringify({ browser: type, scrollY: [...ys], height: [...hs], replaced: [...new Set(replaced)], lineChanged: changed, oven: shown, ok }));
  return ok;
}

const okC = await check("chromium", chromium);
const okW = await check("webkit", webkit);
if (!okC || !okW) process.exit(1);
