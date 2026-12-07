// Browser check of the cook card's picker and custom values (not run by pytest).
// Run: node tests/browser/card_picker_check.mjs [path/to/playwright/index.mjs]
//
// Headless Chromium, a test page with theme variables (light and dark) and a
// mocked hass (no Home Assistant). For each width (1180, 940, 850 and 390 px) and each
// theme it walks through the picker (group, food and doneness, oven, search,
// recent, custom target / range / lower limit with a drag on the temperature
// bar) and the settings of a running custom cook, and checks:
//  - no console error or page error,
//  - nothing sticks out of the card (no element, no page scrolling sideways),
//  - the temperature bar: a tap sets the nearest handle, a drag moves it,
//  - no word of a mode button is broken across lines,
//  - text contrast of the visible text (>= 4.5:1, disabled controls apart).
// Screenshots go to $SHOTS (default: ./card-shots).
import { fileURLToPath } from "node:url";
import { mkdirSync, readFileSync } from "node:fs";
import path from "node:path";

const here = path.dirname(fileURLToPath(import.meta.url));
const CARD = process.env.CARD_PATH || path.join(here, "../../custom_components/inkbird_thermometer/www/inkbird-cook-card.js");
const PW = process.argv[2] || "playwright";
const SHOTS = process.env.SHOTS || path.join(process.cwd(), "card-shots");
const { chromium } = await import(PW);
const CHROMIUM =
  process.env.CHROMIUM_PATH ||
  `${process.env.HOME}/Library/Caches/ms-playwright/chromium-1217/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing`;
mkdirSync(SHOTS, { recursive: true });

const THEMES = {
  light: "--primary-color:#417a4b;--dark-primary-color:#356b43;--primary-background-color:#f8f6f1;--secondary-background-color:#f0ede5;--card-background-color:#ffffff;--primary-text-color:#2a2724;--secondary-text-color:#6b665e;--disabled-text-color:#a49d90;--text-primary-color:#ffffff;--divider-color:rgba(0,0,0,0.12);--warning-color:#ffa600;--error-color:#db4437",
  dark: "--primary-color:#3a7d4a;--dark-primary-color:#2f6b3c;--primary-background-color:#141311;--secondary-background-color:#2a2826;--card-background-color:#1e1d1b;--primary-text-color:#ece8e1;--secondary-text-color:#a8a298;--disabled-text-color:#6f6a62;--text-primary-color:#ffffff;--divider-color:rgba(255,255,255,0.14);--warning-color:#ffa600;--error-color:#ef7b70",
  // The default theme of Home Assistant (light).
  default: "--primary-color:#03a9f4;--dark-primary-color:#0288d1;--primary-background-color:#fafafa;--secondary-background-color:#e5e5e5;--card-background-color:#ffffff;--primary-text-color:#212121;--secondary-text-color:#727272;--disabled-text-color:#bdbdbd;--text-primary-color:#ffffff;--divider-color:rgba(0,0,0,0.12);--warning-color:#ffa600;--error-color:#db4437",
};
const page_html = (theme) => `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<style>:root{${THEMES[theme]}}
body{margin:0;padding:8px;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Helvetica,Arial,sans-serif;background:var(--primary-background-color);color:var(--primary-text-color)}
inkbird-cook-card{display:block;background:var(--card-background-color);border-radius:10px}
</style></head><body><div id="host"></div></body></html>`;

// Preset table exactly as presets.as_dict() sends it (no index 8; tests/test_card.py keeps the file in step).
const PRESETS = JSON.parse(readFileSync(path.join(here, "../fixtures/presets.json"), "utf8"));

const RECENT = [
  { food: "beef_steak", doneness: "medium_rare", custom: null, oven_temperature: null, at: "2026-12-06T10:00:00Z" },
  { food: "chicken_breast", doneness: null, custom: null, oven_temperature: 180, at: "2026-12-05T10:00:00Z" },
  { food: "custom", doneness: null, custom: { mode: "target", target: 74, low: null, pre_alarm: 5 }, oven_temperature: 160, at: "2026-12-04T10:00:00Z" },
  { food: "pulled_pork", doneness: null, custom: null, oven_temperature: 120, at: "2026-12-03T10:00:00Z" },
];

const errors = [];
let failed = 0;
const check = (ok, what) => {
  if (!ok) {
    failed++;
    console.log(`FAIL: ${what}`);
  }
};

// run: the running cook's own values: food / doneness keys, mode, target and
// lower limit (deg C), eta state, minutes since the start.
async function mount(page, { running = false, lang = "de", run = {} }) {
  await page.evaluate(({ presets, recent, running, lang, run }) => {
    const { food = "custom", doneness = "unknown", mode = "target", target = "60", low = "50", eta = "estimating", minutes = 20, pre = "5", etaAttrs = {}, tf = "24", finishClock = null, finishMin = 30 } = run;
    let fin = new Date(Date.now() + finishMin * 60000);
    if (finishClock) { const [fh, fm] = finishClock.split(":").map(Number); fin = new Date(); fin.setHours(fh, fm, 0, 0); if (fin < Date.now()) fin = new Date(fin.getTime() + 86400000); }
    const now = Date.now();
    const E = {
      "sensor.temperature": "sensor.t", "sensor.cook_progress": "sensor.p", "sensor.cook_finish": "sensor.f", "sensor.cook_eta": "sensor.eta",
      "sensor.cook_start": "sensor.start", "sensor.cook_food": "sensor.food", "sensor.cook_doneness": "sensor.done",
      "number.target_temperature": "number.target", "number.low_temperature": "number.low", "select.alarm_mode": "select.mode",
      "sensor.probe_battery": "sensor.pb", "sensor.station_battery": "sensor.sb", "number.oven_temperature": "number.oven",
      "number.pre_alarm": "number.pre",
    };
    const entities = {};
    for (const [k, id] of Object.entries(E)) entities[id] = { entity_id: id, device_id: "d", platform: "inkbird_thermometer", translation_key: k.split(".")[1] };
    const base = { "unit_of_measurement": "°C" };
    const st = {
      "sensor.t": { state: running ? "44.2" : "21.8", attributes: base },
      "sensor.pb": { state: "82" }, "sensor.sb": { state: "64" },
      "sensor.p": { state: running ? "42" : "unknown" }, "sensor.f": { state: running ? fin.toISOString() : "unknown" },
      "sensor.eta": { state: running ? eta : "unknown", attributes: eta === "done" ? { reached_at: new Date(now - 60000).toISOString() } : eta === "unreachable" ? { reason: "late" } : etaAttrs },
      "sensor.start": { state: running ? new Date(now - minutes * 60000).toISOString() : "unknown" },
      "sensor.food": { state: running ? food : "unknown" }, "sensor.done": { state: running ? doneness : "unknown" },
      "number.target": { state: target, attributes: base }, "number.low": { state: low, attributes: base },
      "select.mode": { state: running ? mode : "off" },
      "number.oven": { state: "0", attributes: { ...base, min: 0 } },
      "number.pre": { state: pre, attributes: { unit_of_measurement: "°C", min: 0, max: 140 } },
    };
    for (const [id, v] of Object.entries(st)) st[id] = { entity_id: id, last_updated: new Date(now).toISOString(), last_changed: new Date(now).toISOString(), attributes: {}, ...v };
    const calls = [];
    window._calls = calls;
    const history = [];
    const span = Math.min(minutes, 120);
    for (let m = 0; m <= span; m++) history.push({ s: (20 + (m * 24) / span).toFixed(1), lu: (now - span * 60000 + m * 60000) / 1000 });
    const hass = {
      connection: {
        subscribeMessage: async (cb) => {
          window._pushRecent = (list) => cb({ entry_id: "e", recent: list });
          cb({ entry_id: "e", recent });
          return () => {};
        },
      },
      locale: { language: lang, time_format: tf },
      config: { unit_system: { temperature: "°C" } },
      entities,
      states: st,
      callWS: async (msg) => {
        if (msg.type === "inkbird_thermometer/presets") return presets;
        if (msg.type === "inkbird_thermometer/session") return { entry_id: "e", session: running ? { start_temperature: 20, pre_alarm: Number(pre) } : null, custom: null };
        if (msg.type === "history/history_during_period") return { "sensor.t": history };
        return null;
      },
      callService: async (domain, service, data) => calls.push({ domain, service, data }),
    };
    const card = document.createElement("inkbird-cook-card");
    card.setConfig({ entity: "sensor.t" });
    document.getElementById("host").innerHTML = "";
    document.getElementById("host").appendChild(card);
    card.hass = hass;
    window._card = card;
    window._hass = hass;
  }, { presets: PRESETS, recent: RECENT, running, lang, run });
  await page.waitForTimeout(400);
}

// Contrast of the visible text (WCAG ratio) against the colour behind it.
async function contrast(page) {
  return page.evaluate(() => {
    const root = window._card.shadowRoot;
    const canvas = document.createElement("canvas").getContext("2d");
    // Any CSS colour -> [r, g, b, a] (0-255) through a canvas pixel.
    const rgba = (css) => {
      canvas.clearRect(0, 0, 1, 1);
      canvas.fillStyle = "#000";
      canvas.fillStyle = css;
      canvas.fillRect(0, 0, 1, 1);
      const [r, g, b, a] = canvas.getImageData(0, 0, 1, 1).data;
      return [r, g, b, a / 255];
    };
    const over = (top, bottom) => {
      const a = top[3] + bottom[3] * (1 - top[3]);
      return [0, 1, 2].map((i) => (top[i] * top[3] + bottom[i] * bottom[3] * (1 - top[3])) / (a || 1)).concat(a);
    };
    const lum = ([r, g, b]) => {
      const f = (c) => ((c /= 255) <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
      return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
    };
    const bgOf = (el) => {
      let color = [0, 0, 0, 0];
      for (let n = el; n; n = n.parentElement || (n.getRootNode() && n.getRootNode().host)) {
        if (n.nodeType !== 1) break;
        const bg = rgba(getComputedStyle(n).backgroundColor);
        color = over(color, bg);
        if (color[3] >= 0.999) break;
      }
      return over(color, rgba(getComputedStyle(document.body).backgroundColor || "#fff"));
    };
    const bad = [];
    let count = 0;
    const walk = (node) => {
      for (const el of node.querySelectorAll("*")) {
        const own = [...el.childNodes].filter((c) => c.nodeType === 3 && c.textContent.trim()).map((c) => c.textContent.trim()).join(" ");
        if (!own) continue;
        const cs = getComputedStyle(el);
        if (cs.visibility === "hidden" || cs.display === "none") continue;
        const r = el.getBoundingClientRect();
        if (r.width === 0 || r.height === 0) continue;
        if (el.closest("[disabled]") || el.closest(".off")) continue; // disabled controls are exempt
        const fg = over(rgba(cs.color), bgOf(el));
        const l1 = lum(fg);
        const l2 = lum(bgOf(el));
        const ratio = (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
        count++;
        if (ratio < 4.5) bad.push(`${own.slice(0, 40)} = ${ratio.toFixed(2)}`);
      }
    };
    walk(root);
    return { count, bad };
  });
}

// Everything inside the card's box; the page does not scroll sideways.
async function overflow(page) {
  return page.evaluate(() => {
    const card = window._card;
    const cr = card.getBoundingClientRect();
    const out = [];
    for (const el of card.shadowRoot.querySelectorAll("*")) {
      if (el.closest(".rail") && window.innerWidth < 1048 && el !== el.closest(".rail")) continue; // a scroller
      const r = el.getBoundingClientRect();
      if (r.width === 0 && r.height === 0) continue;
      if (getComputedStyle(el).position === "sticky") continue;
      if (r.right > cr.right + 0.6 || r.left < cr.left - 0.6) out.push(`${el.tagName}.${el.className && el.className.baseVal === undefined ? el.className : ""} ${r.left.toFixed(0)}..${r.right.toFixed(0)} (card ${cr.left.toFixed(0)}..${cr.right.toFixed(0)})`);
    }
    return { out: out.slice(0, 6), pageScroll: document.documentElement.scrollWidth - document.documentElement.clientWidth };
  });
}

// Inside the columns: no child sticks out of its parent, no text is wider
// than its box, and the controls of a stepper row do not overlap.
async function inside(page) {
  return page.evaluate(() => {
    const root = window._card.shadowRoot;
    const out = [];
    const name = (el) => `${el.tagName}.${typeof el.className === "string" ? el.className : ""}`;
    const scroller = (el) => ["auto", "scroll", "hidden"].includes(getComputedStyle(el).overflowX);
    for (const el of root.querySelectorAll("*")) {
      if (el.closest(".rail") || el.closest("svg") || getComputedStyle(el).display === "none") continue;
      const r = el.getBoundingClientRect();
      if (r.width === 0 && r.height === 0) continue;
      if (!scroller(el) && el.children.length === 0 && el.scrollWidth > el.clientWidth + 1 && el.clientWidth > 0) out.push(`text wider than box: ${name(el)} "${el.textContent.trim().slice(0, 30)}" ${el.scrollWidth}>${el.clientWidth}`);
      if (scroller(el) || el.matches("ha-card")) continue;
      for (const c of el.children) {
        if (c.matches(".backbtn, .chev, .rail")) continue; // optical alignment of a glyph, not a box
        const cs = getComputedStyle(c);
        if (cs.position === "absolute" || cs.position === "fixed" || cs.display === "none") continue;
        const cr = c.getBoundingClientRect();
        if (cr.width === 0 && cr.height === 0) continue;
        if (cr.right > r.right + 1 || cr.left < r.left - 1) out.push(`${name(c)} out of ${name(el)} ${cr.left.toFixed(0)}..${cr.right.toFixed(0)} vs ${r.left.toFixed(0)}..${r.right.toFixed(0)}`);
      }
    }
    for (const row of root.querySelectorAll(".ostep, .nspc")) {
      const kids = [...row.children].map((c) => c.getBoundingClientRect()).filter((b) => b.width > 0);
      for (let i = 1; i < kids.length; i++) if (kids[i].left < kids[i - 1].right - 0.5) out.push(`overlap in ${name(row)} at child ${i}`);
    }
    return out.slice(0, 6);
  });
}

// No word of a mode button is broken across lines (a word that does not fit
// must make the layout give the button more room, not split the word).
async function wordBreaks(page) {
  return page.evaluate(() => {
    const out = [];
    for (const el of window._card.shadowRoot.querySelectorAll(".mbtn span")) {
      if (getComputedStyle(el).display === "none" || el.getBoundingClientRect().width === 0) continue;
      const node = el.firstChild;
      if (!node || node.nodeType !== 3) continue;
      const text = node.textContent;
      for (const m of text.matchAll(/\S+/g)) {
        const range = document.createRange();
        range.setStart(node, m.index);
        range.setEnd(node, m.index + m[0].length);
        const lines = new Set([...range.getClientRects()].map((r) => Math.round(r.top)));
        if (lines.size > 1) out.push(`"${m[0]}" in "${text}" is broken over ${lines.size} lines`);
      }
    }
    return out;
  });
}

const q = (page, sel) => page.locator("inkbird-cook-card").locator(sel);

async function main() {
  const browser = await chromium.launch({ executablePath: CHROMIUM, headless: true });
  for (const theme of ["light", "dark", "default"]) {
    for (const width of (process.env.WIDTHS ? process.env.WIDTHS.split(",").map(Number) : [1180, 940, 850, 390])) {
      if (theme === "default" && width === 390) continue;
      const tag = `${theme}-${width}`;
      const wide = width >= 1048; // card (viewport - 48) >= 1000 px: three columns
      const page = await browser.newPage({ viewport: { width, height: width > 600 ? 900 : 844 }, deviceScaleFactor: 2 });
      page.setDefaultTimeout(5000);
      page.on("console", (m) => m.type() === "error" && errors.push(`${tag}: ${m.text()}`));
      page.on("pageerror", (e) => errors.push(`${tag}: ${e.message}`));
      await page.setContent(page_html(theme));
      await page.addScriptTag({ path: CARD });
      const shot = async (name) => {
        // A tall card in a short window: the sticky Start bar would cover it.
        const h = await page.evaluate(() => Math.ceil(window._card.getBoundingClientRect().height) + 40);
        await page.setViewportSize({ width, height: Math.max(width > 600 ? 900 : 844, h) });
        await page.waitForTimeout(150);
        await page.locator("inkbird-cook-card").screenshot({ path: path.join(SHOTS, `${tag}-${name}.png`) });
        const o = await overflow(page);
        check(o.out.length === 0 && o.pageScroll <= 0, `${tag} ${name}: overflow ${JSON.stringify(o)}`);
        const ins = await inside(page);
        check(ins.length === 0, `${tag} ${name}: layout ${JSON.stringify(ins)}`);
        const wb = await wordBreaks(page);
        check(wb.length === 0, `${tag} ${name}: word break ${JSON.stringify(wb)}`);
        const c = await contrast(page);
        // The default theme of Home Assistant pairs white text with a light blue: not ours to judge.
        check(theme === "default" || c.bad.length === 0, `${tag} ${name}: contrast ${JSON.stringify(c.bad)}`);
      };
      await mount(page, {});
      // 1. First view: group list, nothing chosen.
      await shot("1-start");
      // 1b. A remembered doneness adds nothing to the tile: same height, no hint element.
      {
        const tileH = () => page.evaluate(() => { const b = window._card.shadowRoot.querySelector(".ftile[data-value=\"beef_steak\"]"); return b ? { h: b.getBoundingClientRect().height, tm: b.querySelectorAll(".tm").length } : null; });
        const plain = await tileH();
        // about:blank has no storage: give the page a map-backed one.
        await page.evaluate(() => {
          const m = new Map([["inkbird-cook-card.doneness", JSON.stringify({ beef_steak: "medium_rare" })]]);
          Object.defineProperty(window, "localStorage", { configurable: true, value: { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)) } });
        });
        await mount(page, {});
        const memo = await tileH();
        check(plain && memo && memo.tm === 0 && Math.abs(plain.h - memo.h) < 0.01, `${tag}: tile height with remembered level ${JSON.stringify(memo)} equals without ${JSON.stringify(plain)}`);
        console.log(`tile height ${tag}: without ${plain && plain.h}, with remembered level ${memo && memo.h}`);
        await page.evaluate(() => Object.defineProperty(window, "localStorage", { configurable: true, value: { getItem: () => null, setItem: () => {} } }));
        await mount(page, {});
      }
      // 2. A food and a doneness, oven on.
      await q(page, '[data-action="food"][data-value="beef_steak"]').click();
      await shot("2-food");
      await q(page, '[data-action="doneness"][data-value="medium_rare"]').click();
      await q(page, '[data-action="oven-toggle"]').click();
      await shot("3-doneness-oven");
      const s1 = await q(page, ".startbtn .s1").textContent();
      check(/Rindersteak · medium rare · 48/.test(s1), `${tag}: start summary ${s1}`);
      // 3. Search (the lupe on a wide card, the field on a narrow one).
      if (wide) await q(page, '[data-action="search-open"]').click();
      else await q(page, '[data-action="back"]').click(); // narrow: from the detail to the list
      await q(page, wide ? '[data-field="search-head"]' : '[data-field="search-row"]').fill("rumpsteak");
      await page.waitForTimeout(100);
      await shot("4-search");
      check((await q(page, ".ftile .tn").allTextContents()).join() === "Rindersteak (Rumpsteak, Entrecôte, Filet)", `${tag}: search hits the full name`);
      await q(page, wide ? '[data-field="search-head"]' : '[data-field="search-row"]').fill("haehnchen");
      check((await q(page, ".ftile .tn").allTextContents()).length === 3, `${tag}: search umlaut (three chicken cuts)`);
      await q(page, wide ? '[data-field="search-head"]' : '[data-field="search-row"]').fill("zzz");
      await shot("5-nohits");
      if (wide) await q(page, '[data-action="search-close"]').click();
      else await q(page, '[data-action="search-clear"]').click();
      // 4. Recent.
      await q(page, '[data-action="cat"][data-value="recent"]').click();
      await shot("6-recent");
      await q(page, '[data-action="recent"][data-value="2"]').click(); // the custom one
      await shot("7-recent-taken");
      const calls0 = await page.evaluate(() => window._calls.length);
      check(calls0 === 0, `${tag}: taking over a recent start sends nothing`);
      // 5. Custom: the bar.
      await q(page, wide ? '[data-action="cat"][data-value="custom"]' : '[data-action="back"]').click();
      if (!wide) await q(page, '[data-action="cat"][data-value="custom"]').click();
      await shot("8-custom-target");
      const track = q(page, '[data-track=""]');
      const box = await track.boundingBox();
      const at = (v) => box.x + 16 + ((box.width - 32) * v) / 150;
      const sel = () => page.evaluate(() => ({ ...window._card._sel }));
      // The recent custom start: target 74, pre-alarm 5 (point 69).
      await page.mouse.click(at(100), box.y + 46);
      let s = await sel();
      check(s.target === 100 && s.pre === 5, `${tag}: tap sets the nearest handle (target ${s.target}, pre ${s.pre})`);
      await page.mouse.move(at(100), box.y + 46);
      await page.mouse.down();
      await page.mouse.move(at(110), box.y + 40, { steps: 6 });
      await page.mouse.move(at(120), box.y + 130, { steps: 6 }); // leaves the bar, still drags
      await page.mouse.up();
      s = await sel();
      check(s.target === 120 && s.pre === 5, `${tag}: drag moves the target (${s.target})`);
      await page.mouse.click(at(30), box.y + 46); // nearer to the pre-alarm point (115)
      s = await sel();
      check(s.pre === 90 && s.target === 120, `${tag}: tap picks the pre-alarm handle (target ${s.target}, pre ${s.pre})`);
      await page.mouse.click(Math.min(at(155), box.x + box.width - 2), box.y + 46); // beyond the end: the limit
      s = await sel();
      check(s.target === 150, `${tag}: limit 150 (${s.target})`);
      await shot("9-custom-bar");
      await q(page, '[data-action="mode"][data-value="range"]').click();
      await shot("10-custom-range");
      await q(page, '[data-action="mode"][data-value="low"]').click();
      await shot("11-custom-low");
      // 6. Start sends numbers.
      await q(page, '[data-action="mode"][data-value="target"]').click();
      await q(page, '[data-action="start"]').click();
      await page.waitForTimeout(100);
      const call = await page.evaluate(() => window._calls.at(-1));
      check(call && call.service === "start_cook" && typeof call.data.pre_alarm === "number", `${tag}: start_cook with a numeric pre-alarm ${JSON.stringify(call)}`);
      // 7. Running custom cook: the settings.
      await mount(page, { running: true });
      await q(page, '[data-action="settings-toggle"]').click();
      await q(page, '[data-action="edit-pre"][data-value="1"]').first().click();
      await shot("12-settings");
      const apply = q(page, '[data-action="edit-apply"]');
      check(!(await apply.isDisabled()), `${tag}: Apply enabled after an edit`);
      await apply.click();
      await page.waitForTimeout(100);
      const upd = await page.evaluate(() => window._calls.at(-1));
      check(upd && upd.service === "update_cook" && upd.data.pre_alarm === 6, `${tag}: update_cook ${JSON.stringify(upd)}`);
      // 7b. Running cook of a preset food (0.6.0b2): settings, doneness name,
      // running time in every state.
      const rowCheck = async (name, labels) => {
        const info = await page.evaluate(() => {
          const root = window._card.shadowRoot;
          const eta = root.querySelector(".eta");
          const cells = eta ? [...eta.children].filter((c) => c.querySelector(".dl")) : [];
          const text = (v) => { const r = v.querySelector("[data-roll]"); return r ? r.getAttribute("data-roll") : v.textContent; };
          const cell = (c) => ({ label: c.querySelector(".dl").textContent, size: getComputedStyle(c.querySelector(".v")).fontSize, weight: getComputedStyle(c.querySelector(".v")).fontWeight, h: c.getBoundingClientRect().height, vh: c.querySelector(".v").getBoundingClientRect().height, lh: parseFloat(getComputedStyle(c.querySelector(".v")).fontSize) * 1.5, sentence: !!c.querySelector(".v.unreachable"), v: text(c.querySelector(".v")), note: (c.querySelector(".note") || {}).textContent });
          const sub = root.querySelector(".what .sub > span:last-child");
          return { cells: cells.map(cell), sub: sub ? sub.textContent : "", food: (root.querySelector(".what .food") || {}).textContent };
        });
        const got = info.cells.map((c) => c.label);
        check(JSON.stringify(got.slice(-1)) === JSON.stringify([labels.at(-1)]), `${tag} ${name}: running time cell ${JSON.stringify(got)}`);
        const sizes = new Set(info.cells.filter((c) => c.label !== "Status").map((c) => `${c.size}/${c.weight}`));
        check(sizes.size <= 1, `${tag} ${name}: same size for all values ${JSON.stringify([...sizes])}`);
        // No value breaks across lines (its height is one line), and the row is as high as ever.
        // (The unreachable status is a sentence of its own and may wrap between words.)
        for (const c of info.cells.filter((x) => !x.sentence)) check(c.vh <= c.lh, `${tag} ${name}: value ${JSON.stringify(c.v)} breaks across lines (${c.vh}px)`);
        rows[name] = info.cells.map((c) => c.h);
        return info;
      };
      const rows = {};
      const preset = { food: "beef_steak", doneness: "medium", target: "55", low: "40", eta: "estimate", minutes: 312, pre: "10" };
      await mount(page, { running: true, run: preset });
      let info = await rowCheck("preset", ["Fertig", "Noch", "Läuft seit"]);
      check(info.cells.length === 3 && /^5:12/.test(info.cells[2].v) && /^ab \d\d:\d\d$/.test(info.cells[2].note), `${tag}: running time value ${JSON.stringify(info.cells[2])}`);
      check(/^medium · Ziel 55/.test(info.sub), `${tag}: doneness name while the target is the preset's (${info.sub})`);
      await shot("14-preset-running");
      await q(page, '[data-action="settings-toggle"]').click();
      check(await q(page, '[data-action="edit-target"]').first().isVisible(), `${tag}: settings of a preset cook open`);
      await shot("15-preset-settings");
      await q(page, '[data-action="edit-mode"][data-value="low"]').click();
      await shot("16-preset-settings-low");
      await q(page, '[data-action="edit-low"][data-value="5"]').click();
      await q(page, '[data-action="edit-apply"]').click();
      await page.waitForTimeout(100);
      const upd2 = await page.evaluate(() => window._calls.at(-1));
      check(upd2 && upd2.service === "update_cook" && upd2.data.mode === "low" && upd2.data.pre_alarm === 0 && typeof upd2.data.low === "number", `${tag}: preset: update_cook ${JSON.stringify(upd2)}`);
      // Lower limit only: no name, running time alone.
      await mount(page, { running: true, run: { ...preset, mode: "low", low: "75", eta: "unknown" } });
      info = await rowCheck("low", ["Läuft seit"]);
      check(info.cells.length === 1 && !/medium/.test(info.sub), `${tag}: lower limit only: one value, no doneness name (${info.sub})`);
      await shot("17-preset-low");
      await q(page, '[data-action="settings-toggle"]').click();
      await shot("18-preset-low-settings");
      // A target other than the doneness': the name goes, the food stays.
      await mount(page, { running: true, run: { ...preset, target: "58" } });
      info = await rowCheck("changed", ["Fertig", "Noch", "Läuft seit"]);
      check(!/medium/.test(info.sub) && info.food === "Rindersteak", `${tag}: other target: no name, food stays (${info.sub} / ${info.food})`);
      // Done, unreachable, estimating: the running time next to the status.
      for (const eta of ["done", "unreachable", "estimating"]) {
        await mount(page, { running: true, run: { ...preset, eta, minutes: 612 } });
        info = await rowCheck(eta, eta === "estimating" ? ["Fertig", "Noch", "Läuft seit"] : ["Status", "Läuft seit"]);
        check(/^10:12/.test(info.cells.at(-1).v), `${tag}: ${eta}: running time ${info.cells.at(-1).v}`);
        await shot(`19-${eta}`);
      }
      check(JSON.stringify(rows.estimating) === JSON.stringify(rows.preset), `${tag}: row height jumps estimating -> estimate ${JSON.stringify(rows.estimating)} vs ${JSON.stringify(rows.preset)}`);
      // 7c. The values row keeps its height and its lines through the states of a
      // cook (estimating before / after the rise, estimate, plateau, done) at this
      // width, and the lines depend on the width alone, not on the value shown
      // (10 h 9 min / 10 h 10 min / 11:59 PM): the cells may not push each other.
      const shape = () =>
        page.evaluate(() => {
          const eta = window._card.shadowRoot.querySelector(".eta");
          const cells = [...eta.children];
          const top = eta.getBoundingClientRect().top;
          const tile = (c) => Math.round(c.getBoundingClientRect().top - top);
          const overflow = cells.filter((c) => { const v = c.querySelector(".v"); if (!v) return false; const r = document.createRange(); r.selectNodeContents(v); return r.getBoundingClientRect().right > c.getBoundingClientRect().right + 0.5; }).length;
          return { h: Math.round(eta.getBoundingClientRect().height), rows: new Set(cells.map(tile)).size, tops: cells.map(tile).join(","), overflow, hint: (eta.querySelector(".note.hint") || { closest: () => null }).closest(".c-left") !== null };
        });
      const seq = [
        ["before the rise", { eta: "estimating" }],
        ["after the rise", { eta: "estimating", etaAttrs: { risen: true } }],
        ["estimate", { eta: "estimate" }],
        ["plateau", { eta: "stall" }],
        // 0.6.0b3: the bound of the plateau ("not before" / "at least"), short and long.
        ["plateau, bound", { eta: "stall", etaAttrs: { finish_at_least: new Date(Date.now() + 150 * 60000).toISOString() } }],
        ["plateau, long bound", { eta: "stall", etaAttrs: { finish_at_least: new Date(Date.now() + 2039 * 60000).toISOString() } }],
      ];
      for (const [pn, prof] of [["de 24 h", { lang: "de" }], ["en 12 h", { lang: "en", tf: "12" }]]) {
        const got = [];
        for (const [sn, st] of seq) {
          await mount(page, { running: true, lang: prof.lang, run: { ...preset, tf: prof.tf || "24", ...st } });
          const sh = await shape();
          got.push([sn, sh]);
          check(sh.overflow === 0, `${tag} ${pn} ${sn}: a value sticks out of its cell`);
        }
        check(new Set(got.map(([, x]) => x.h)).size === 1 && new Set(got.map(([, x]) => x.tops)).size === 1, `${tag} ${pn}: height/lines differ between states ${JSON.stringify(got.map(([n, x]) => [n, x.h, x.tops]))}`);
        check(got.every(([n, x]) => !/plateau/.test(n) || x.hint), `${tag} ${pn}: the plateau hint sits in the cell of the plateau`);
        await mount(page, { running: true, lang: prof.lang, run: { ...preset, tf: prof.tf || "24", eta: "done" } });
        const dn = await shape();
        check(dn.rows === got[0][1].rows && dn.h === got[0][1].h, `${tag} ${pn}: done row ${JSON.stringify(dn)} vs ${JSON.stringify(got[0][1])}`);
      }
      // Lines by width alone: values of every length (9 / 10 / 11 h, 11:59 PM as the finish) give one shape.
      for (const [pn, lang, tf] of [["de 24 h", "de", "24"], ["en 12 h", "en", "12"], ["en 24 h", "en", "24"]]) {
        const shapes = new Set();
        for (const [minutes, finishMin, finishClock] of [[549, 30, null], [609, 30, null], [610, 30, "23:59"], [660, 1500, "23:59"], [2039, 1319, "23:59"], [25, 5, null]]) {
          await mount(page, { running: true, lang, run: { ...preset, tf, minutes, finishMin, finishClock } });
          const sh = await shape();
          shapes.add(`${sh.h}/${sh.tops}`);
          check(sh.overflow === 0, `${tag} ${pn} ${minutes} min: a value sticks out of its cell`);
        }
        check(shapes.size === 1, `${tag} ${pn}: the lines change with the value: ${JSON.stringify([...shapes])}`);
      }
      // English, long time.
      await mount(page, { running: true, lang: "en", run: { ...preset, minutes: 1500 } });
      info = await page.evaluate(() => [...window._card.shadowRoot.querySelectorAll(".eta .dl")].map((e) => e.textContent));
      check(JSON.stringify(info) === JSON.stringify(["Done at", "Remaining", "Running for"]), `${tag}: English labels ${JSON.stringify(info)}`);
      await shot("20-english-preset");
      // 8. English: the custom view and the settings of a running custom cook.
      await mount(page, { lang: "en" });
      await q(page, '[data-action="cat"][data-value="custom"]').click();
      await shot("13-english-custom");
      await mount(page, { running: true, lang: "en" });
      await q(page, '[data-action="settings-toggle"]').click();
      await shot("13-english-settings");
      await mount(page, { lang: "en" });
      await q(page, '[data-action="food"][data-value="beef_steak"]').click();
      await shot("13-english");
      await page.close();
    }
  }
  await browser.close();
  check(errors.length === 0, `console/page errors: ${JSON.stringify(errors.slice(0, 5))}`);
  console.log(failed ? `${failed} FAILED` : `picker check OK (${SHOTS})`);
  process.exit(failed ? 1 : 0);
}
await main();
