// Browser check of the cook card's motion rules (Chromium; not run by pytest).
// Run: node tests/browser/card_motion_check.mjs [path/to/playwright/index.mjs]
//
// 1. A rolling value cut short by the next value ends on the newest text.
// 2. A blend over another shape drifts the right way (numeric compare).
// 3. Data that arrives after the mount (presets, session) never blends in,
//    and a cook that is already done opens without drawing the check mark.
// 4. The loading state of a running cook shows the line under the name and
//    keeps the height of the other states.
import { fileURLToPath } from "node:url";
import path from "node:path";

const here = path.dirname(fileURLToPath(import.meta.url));
const CARD = process.env.CARD_PATH || path.join(here, "../../custom_components/inkbird_thermometer/www/inkbird-cook-card.js");
const PW = process.argv[2] || "playwright";
const { chromium } = await import(PW);
const CHROMIUM =
  process.env.CHROMIUM_PATH ||
  `${process.env.HOME}/Library/Caches/ms-playwright/chromium-1217/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing`;

const PAGE = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<style>
:root{--primary-color:#03a9f4;--warning-color:#ffa600;--success-color:#43a047;--error-color:#db4437;--secondary-text-color:#727272;--primary-text-color:#212121;--card-background-color:#fff;--divider-color:#e0e0e0;--secondary-background-color:#f5f5f5;--text-primary-color:#fff}
body{margin:0;padding:8px;font-family:Helvetica,sans-serif}
ha-card{display:block;background:var(--card-background-color);border-radius:12px}
</style></head><body><div id="host"></div></body></html>`;

let failed = 0;
const ok = (cond, msg, extra = "") => {
  if (!cond) failed++;
  console.log(`${cond ? "ok  " : "FAIL"} ${msg}${cond ? "" : ` ${extra}`}`);
};

const browser = await chromium.launch({ executablePath: CHROMIUM });
const page = await browser.newPage({ viewport: { width: 1180, height: 700 } });
await page.setContent(PAGE);
await page.addScriptTag({ path: CARD });

// ---- 1 and 2: a bare rolling value
await page.evaluate(() => {
  const L = customElements.get("inkbird-cook-card").logic;
  const host = document.getElementById("host");
  host.innerHTML = L.rollHtml("9,9");
  window._roll = host.firstElementChild;
  window._L = L;
  window._visible = () => [...window._roll.querySelector(".rc").querySelectorAll(".g, .s")].map((n) => n.textContent).join("");
});
const sleep = (ms) => page.waitForTimeout(ms);
const probe = () => page.evaluate(() => ({ attr: window._roll.getAttribute("data-roll"), visible: window._visible() }));
await page.evaluate(() => window._L.rollTo(window._roll, "10,0"));
await sleep(40);
await page.evaluate(() => window._L.rollTo(window._roll, "10,1"));
await sleep(40);
await page.evaluate(() => window._L.rollTo(window._roll, "10,2"));
await sleep(700);
let r = await probe();
ok(r.attr === "10,2" && r.visible === "10,2", "rolling value cut short ends on the newest text", JSON.stringify(r));
// Cut again while the digits roll (same shape), then settle.
await page.evaluate(() => window._L.rollTo(window._roll, "10,3"));
await sleep(30);
await page.evaluate(() => window._L.rollTo(window._roll, "10,4"));
await sleep(700);
r = await probe();
ok(r.visible === "10,4", "rolling digits cut short end on the newest text", JSON.stringify(r));

// Direction of a blend over another shape: a larger value drifts up (-3px)
const drift = (from, to) =>
  page.evaluate(
    ({ from, to }) => {
      const host = document.getElementById("host");
      host.innerHTML = window._L.rollHtml(from);
      const el = host.firstElementChild;
      window._L.rollTo(el, to);
      const a = el.querySelector(".rc").getAnimations()[0];
      return a ? a.effect.getKeyframes().at(-1).transform : null;
    },
    { from, to }
  );
ok((await drift("9,9", "10,0")) === "translateY(-3px)", "9,9 -> 10,0 drifts up");
await sleep(400);
ok((await drift("10,0", "9,9")) === "translateY(3px)", "10,0 -> 9,9 drifts down");
await sleep(400);

// ---- 3 and 4: the card with late data
const SETUP = () => {
  const E = {
    "sensor.temperature": "sensor.t", "sensor.cook_progress": "sensor.p", "sensor.cook_finish": "sensor.f",
    "sensor.cook_eta": "sensor.eta", "sensor.cook_start": "sensor.start", "sensor.cook_food": "sensor.food",
    "sensor.cook_doneness": "sensor.done", "number.target_temperature": "number.target",
    "select.alarm_mode": "select.mode", "sensor.probe_battery": "sensor.pb", "sensor.station_battery": "sensor.sb",
    "number.oven_temperature": "number.oven",
  };
  const entities = {};
  for (const [k, id] of Object.entries(E)) entities[id] = { entity_id: id, device_id: "d", platform: "inkbird_thermometer", translation_key: k.split(".")[1] };
  const now = Date.now();
  const start = now - 20 * 60000;
  window._states = (kind) => {
    const gone = kind === "load";
    const eta = kind === "done" ? { state: "done", attributes: { reached_at: new Date(now).toISOString() } } : { state: "estimate", attributes: { method: "curve" } };
    const st = {
      "sensor.t": { state: gone ? "unavailable" : "44.0", attributes: { unit_of_measurement: "°C" } },
      "sensor.p": { state: gone ? "unavailable" : "60" },
      "sensor.f": { state: gone ? "unavailable" : new Date(now + 600000).toISOString() },
      "sensor.eta": gone ? { state: "unavailable", attributes: {} } : eta,
      "sensor.start": { state: new Date(start).toISOString() },
      "sensor.food": { state: "pulled_pork" },
      "sensor.done": { state: "unknown" },
      "number.target": { state: "93", attributes: { unit_of_measurement: "°C" } },
      "select.mode": { state: "target" },
      "sensor.pb": { state: "80" },
      "sensor.sb": { state: "100" },
      "number.oven": { state: "0", attributes: { unit_of_measurement: "°C", min: 0 } },
    };
    for (const [id, v] of Object.entries(st)) st[id] = { entity_id: id, last_updated: new Date(now).toISOString(), last_changed: new Date(now).toISOString(), attributes: {}, ...v };
    return st;
  };
  const presets = { categories: [{ key: "pork", name: "Schwein", name_en: "Pork", icon: "pig" }], foods: [{ key: "pulled_pork", name: "Pulled Pork", name_en: "Pulled pork", short: "Pulled Pork", short_en: "Pulled pork", category: "pork", levels: [], default_level: null, target: 93, target_fahrenheit: 199, pre_alarm: 0, carryover: null }, { key: "custom", name: "Eigene", name_en: "Custom", short: "Eigene", short_en: "Custom", category: "custom", levels: [], default_level: null, target: null, target_fahrenheit: null, pre_alarm: 0, carryover: null }], doneness: [], custom: "custom", legacy_foods: [], carryover: {}, pre_alarm: [0, 5, 10, 20, 30], pre_alarm_max: 140 };
  window._mount = (kind, delay) => {
    document.getElementById("host").innerHTML = "";
    window._log = [];
    const proto = Element.prototype;
    if (!proto._animate) {
      proto._animate = proto.animate;
      proto.animate = function (...a) {
        const host = this.parentElement;
        window._log.push({ d: a[1] && a[1].duration, part: host && host.localName === "ib-part" ? host.getAttribute("data-part") : null });
        return proto._animate.apply(this, a);
      };
    }
    const wait = (v) => new Promise((res) => setTimeout(() => res(v), delay));
    const hass = {
      connection: {},
      locale: { language: "de", time_format: "24" },
      config: { unit_system: { temperature: "°C" } },
      entities,
      states: window._states(kind),
      callWS: async (msg) => {
        if (msg.type === "inkbird_thermometer/presets") return wait(presets);
        if (msg.type === "inkbird_thermometer/session") return wait({ entry_id: "e", session: { start_temperature: 20 }, custom: null });
        if (msg.type === "history/history_during_period") return wait({});
        return null;
      },
      callService: async () => {},
    };
    const card = document.createElement("inkbird-cook-card");
    card.setConfig({ entity: "sensor.t" });
    document.getElementById("host").appendChild(card);
    card.hass = hass;
    window._card = card;
  };
};
await page.evaluate(SETUP);

for (const kind of ["run", "done"]) {
  await page.evaluate(({ kind }) => window._mount(kind, 120), { kind });
  await sleep(900);
  const log = await page.evaluate(() => window._log.filter((l) => l.part));
  const draw = await page.evaluate(() => !!window._card.shadowRoot.querySelector(".chk.draw"));
  ok(log.length === 0, `${kind}: late presets and session blend nothing in`, JSON.stringify(log));
  ok(!draw, `${kind}: the check mark is not drawn on open`);
  const has = await page.evaluate(() => !!window._card.shadowRoot.querySelector(".chk") || !!window._card.shadowRoot.querySelector(".progress"));
  ok(has, `${kind}: the running view is shown`);
}

// Control: once the data is in, a state change does blend in.
await page.evaluate(() => window._mount("run", 20));
await sleep(500);
await page.evaluate(() => {
  window._log = [];
  window._card.hass = { ...window._card._hass, states: window._states("done") };
});
await sleep(300);
const after = await page.evaluate(() => ({ log: window._log.filter((l) => l.part), draw: !!window._card.shadowRoot.querySelector(".chk.draw") }));
ok(after.log.length > 0 && after.draw, "control: a state change after the load still blends and draws", JSON.stringify(after));

// ---- 4: height of the loading state equals the others; the line stays
const heights = {};
for (const w of [1180, 390]) {
  await page.setViewportSize({ width: w, height: 900 });
  for (const kind of ["run", "done", "load"]) {
    await page.evaluate(({ kind }) => window._mount(kind, 0), { kind });
    await sleep(700);
    heights[`${w}-${kind}`] = await page.evaluate(() => {
      const r = window._card.shadowRoot;
      const sub = r.querySelector(".sub");
      return { h: window._card.getBoundingClientRect().height, sub: sub ? sub.textContent.trim().length : 0 };
    });
  }
  const h = ["run", "done", "load"].map((k) => heights[`${w}-${k}`].h);
  ok(h.every((v) => v === h[0]), `${w}: card height equal in run, done, load`, JSON.stringify(h));
  ok(heights[`${w}-load`].sub > 0, `${w}: loading state shows the line under the name`, JSON.stringify(heights[`${w}-load`]));
}
await browser.close();
if (failed) {
  console.log(`${failed} check(s) failed`);
  process.exit(1);
}
console.log("card_motion_check OK");
