// Node-only test of the cook card with a fake hass (no browser).
// Run: node tests/card_cook_test.mjs   (also run by test_card.py)
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

// ------------------------------------------------------------ minimal DOM
// The shadow root keeps the markup as a string. Parts (<ib-part>) can be
// replaced one by one; counters show what a render touched. activeElement is
// a plain object: { tagName: "INPUT", part: "<part key>", ... }.
// chromium = true mimics Chromium: replacing markup that holds the focused
// button fires focusout synchronously, and markup changed from inside that
// focusout makes the outer replacement throw NotFoundError.
class FakeShadowRoot {
  constructor() {
    this._html = "";
    this.fullSets = 0;
    this.partSets = {};
    this.activeElement = null;
    this.handlers = {};
    this.chromium = false;
    this._mutating = false;
    this.children = [];
  }
  get innerHTML() {
    return this._html;
  }
  set innerHTML(v) {
    this._removing(null);
    this._html = v;
    this.fullSets++;
  }
  // Markup of part `key` (null: everything) is about to be replaced.
  _removing(key) {
    if (!this.chromium) return;
    if (this._mutating) {
      const err = new Error("Failed to set innerHTML: the node to be removed is no longer a child");
      err.name = "NotFoundError";
      throw err;
    }
    const a = this.activeElement;
    if (!a || a.tagName !== "BUTTON" || (key !== null && a.part !== key)) return;
    this._mutating = true;
    try {
      this.activeElement = null;
      this.dispatch("focusout", { target: a, relatedTarget: null });
    } finally {
      this._mutating = false;
    }
  }
  appendChild(node) {
    this.children.push(node);
    return node;
  }
  addEventListener(type, fn) {
    (this.handlers[type] ||= []).push(fn);
  }
  dispatch(type, ev) {
    for (const fn of this.handlers[type] || []) fn(ev);
  }
  contains(node) {
    return !!(node && node.inRoot);
  }
  querySelector(sel) {
    const m = /^ib-part\[data-part="([^"]+)"\]$/.exec(sel);
    if (!m) return null;
    const key = m[1];
    const root = this;
    const re = new RegExp(`(<ib-part data-part="${key}">)([\\s\\S]*?)(</ib-part>)`);
    if (!re.test(root._html)) return null;
    return {
      get innerHTML() {
        return re.exec(root._html)[2];
      },
      set innerHTML(v) {
        root._removing(key);
        root._html = root._html.replace(re, (_m, a, _b, c) => a + v + c);
        root.partSets[key] = (root.partSets[key] || 0) + 1;
      },
      contains: (node) => !!node && node.part === key,
    };
  }
}
class FakeHTMLElement {
  attachShadow() {
    this.shadowRoot = new FakeShadowRoot();
    return this.shadowRoot;
  }
  addEventListener(type, fn) {
    ((this._handlers ||= {})[type] ||= []).push(fn);
  }
  dispatchEvent(ev) {
    for (const fn of (this._handlers || {})[ev.type] || []) fn(ev);
    return true;
  }
}
const registry = new Map();
globalThis.HTMLElement = FakeHTMLElement;
globalThis.document = { createElement: (n) => new (registry.get(n))() };
globalThis.customElements = {
  get: (n) => registry.get(n),
  define: (n, c) => registry.set(n, c),
};
globalThis.window = globalThis;
// window-level listeners (the card registers end-of-gesture listeners there).
const winHandlers = {};
globalThis.addEventListener = (type, fn) => (winHandlers[type] ||= new Set()).add(fn);
globalThis.removeEventListener = (type, fn) => winHandlers[type] && winHandlers[type].delete(fn);
const winDispatch = (type, ev = {}) => {
  for (const fn of [...(winHandlers[type] || [])]) fn(ev);
};
const winCount = (type) => (winHandlers[type] ? winHandlers[type].size : 0);
console.info = () => {};
// localStorage: a plain map; `store.broken` makes every access throw (blocked storage).
const store = { data: new Map(), broken: false };
const fakeStorage = {
  getItem(k) {
    if (store.broken) throw new Error("SecurityError");
    return store.data.has(k) ? store.data.get(k) : null;
  },
  setItem(k, v) {
    if (store.broken) throw new Error("QuotaExceededError");
    store.data.set(k, String(v));
  },
};
Object.defineProperty(globalThis, "localStorage", { configurable: true, get: () => fakeStorage });

const here = path.dirname(fileURLToPath(import.meta.url));
const CARD_FILE = path.join(here, "../custom_components/inkbird_thermometer/www/inkbird-cook-card.js");
await import(CARD_FILE);
const Card = customElements.get("inkbird-cook-card");
const { startPayload, remainingMinutes, historyPoints, curveGeometry, findEntities, ovenInput, etaView, localeOf, DOMAIN } = Card.logic;
const { unitOf, fmt, clock, remainingText } = Card.logic;
assert.equal(DOMAIN, "inkbird_thermometer");

let scenarios = 0;

// Preset table as the integration sends it (subset: indices 0-26 needed).
const SIX = [110, 120, 130, 140, 150, 160];
const fToC = (f) => Math.floor((f - 32) / 1.8 + 0.5);
const NAMES = [
  "Kalbssteak", "Rind", "Hähnchen", "Lamm", "Hamburger", "Schwein", "Fisch", "Truthahn",
  "Rindersteak", "Rinderbrust", "Hackfleisch", "Geflügelfleisch", "Geflügelhackfleisch",
  "Schweineschulter", "Rippen", "Rippchen", "Lachs", "Heilbutt", "Garnele", "Hummer",
  "Schalentiere", "Jakobsmuscheln", "Würstchen", "Frischer Schinken", "Braten", "Wildbret", "Eigene",
];
const NAMES_EN = [
  "Veal steaks", "Beef", "Chicken", "Lamb", "Hamburger", "Pork", "Fish", "Turkey", "Steaks",
  "Beef brisket", "Ground meat", "Poultry meat", "Poultry mince", "Pork shoulder", "Ribs", "BBQ ribs",
  "Salmon", "Halibut", "Shrimp", "Lobster", "Shellfish", "Scallops", "Sausage", "Fresh hams",
  "Roasts", "Venison chops", "Custom",
];
const KEYS = [
  "veal_steak", "beef", "chicken", "lamb", "hamburger", "pork", "fish", "turkey", "steak",
  "beef_brisket", "ground_meat", "poultry", "poultry_mince", "pork_shoulder", "ribs", "bbq_ribs",
  "salmon", "halibut", "shrimp", "lobster", "shellfish", "scallops", "sausage", "fresh_ham",
  "roast", "venison", "custom",
];
const TEMPS = {
  0: SIX, 1: SIX, 2: [, , , , , 165], 3: SIX, 8: SIX, 9: [, , , , , 195], 22: [, , , , , 160], 24: SIX,
};
const PRESETS = {
  foods: NAMES.map((name, index) => {
    const t = index === 26 ? [] : TEMPS[index] || [, , , , , 145];
    const doneness = [];
    t.forEach((f, i) => f && doneness.push({ index: i, fahrenheit: f, celsius: fToC(f) }));
    return { index, key: KEYS[index], name, name_en: NAMES_EN[index], doneness, default_doneness: doneness.length ? 5 : null };
  }),
  doneness: [
    ["blue_rare", "Fast roh", "Blue rare"], ["rare", "Blutig (rare)", "Rare"],
    ["medium_rare", "Rosa (medium rare)", "Medium rare"], ["medium", "Zart rosa (medium)", "Medium"],
    ["medium_well", "Fast durch (medium well)", "Medium well"], ["well_done", "Durch", "Well done"],
  ].map(([key, name, name_en], index) => ({ index, key, name, name_en })),
  custom_index: 26,
  pre_alarm: [0, 5, 10, 20, 30],
};

const DEV = "dev1";
const E = {
  "sensor.temperature": "sensor.grill_temp",
  "sensor.probe_battery": "sensor.grill_probe_bat",
  "sensor.station_battery": "sensor.grill_station_bat",
  "sensor.cook_progress": "sensor.grill_progress",
  "sensor.cook_finish": "sensor.grill_finish",
  "sensor.cook_eta": "sensor.grill_eta",
  "number.oven_temperature": "number.grill_oven",
  "sensor.cook_start": "sensor.grill_start",
  "sensor.cook_food": "sensor.grill_food",
  "sensor.cook_doneness": "sensor.grill_doneness",
  "number.target_temperature": "number.grill_target",
  "number.low_temperature": "number.grill_low",
  "select.alarm_mode": "select.grill_mode",
  "button.mute_alarm": "button.grill_mute",
  "binary_sensor.target_reached": "binary_sensor.grill_target_reached",
  "binary_sensor.connected": "binary_sensor.grill_connected",
  "number.timer_duration": "number.grill_timer_duration",
  "button.start_countdown": "button.grill_countdown",
  "button.start_count_up": "button.grill_count_up",
  "button.reset_timer": "button.grill_reset_timer",
  "sensor.timer_end": "sensor.grill_timer_end",
  "binary_sensor.timer_running": "binary_sensor.grill_timer_running",
  "binary_sensor.timer_alarm": "binary_sensor.grill_timer_alarm",
};

// omit: registry keys of entities an older backend does not have.
// lang / unit: HA language and temperature unit (default German, deg C).
// locale: extra hass.locale fields (time_format, number_format).
function makeHass(states, { history = [], omit = [], lang = "de", unit = "°C", locale = {} } = {}) {
  const entities = {};
  for (const [key, id] of Object.entries(E)) {
    if (omit.includes(key)) continue;
    entities[id] = { entity_id: id, device_id: DEV, platform: "inkbird_thermometer", translation_key: key.split(".")[1] };
  }
  entities["sensor.other"] = { entity_id: "sensor.other", device_id: DEV, platform: "other", translation_key: "temperature" };
  const st = {};
  for (const [key, value] of Object.entries(states)) {
    if (omit.includes(key)) continue;
    const s = typeof value === "object" ? value : { state: String(value) };
    st[E[key]] = { entity_id: E[key], last_updated: "2026-11-22T17:00:00Z", ...s };
  }
  const hass = {
    connection: {},
    locale: { language: lang, time_format: "language", ...locale },
    config: { unit_system: { temperature: unit } },
    entities,
    states: st,
    calls: [],
    ws: [],
    async callService(domain, service, data, target) {
      hass.calls.push({ domain, service, data, target });
    },
    async callWS(msg) {
      hass.ws.push(msg);
      if (msg.type === "inkbird_thermometer/presets") return PRESETS;
      if (msg.type === "inkbird_thermometer/session") return { entry_id: "e", session: { start_temperature: 20.0 } };
      if (msg.type === "history/history_during_period") return { [E["sensor.temperature"]]: history };
      throw new Error(`unexpected ${msg.type}`);
    },
  };
  return hass;
}

const flush = () => new Promise((r) => setTimeout(r, 0));

async function mount(states, opts) {
  const card = new Card();
  card.setConfig({ entity: E["sensor.temperature"] });
  const hass = makeHass(states, opts);
  card.hass = hass;
  await flush();
  await flush();
  return { card, hass, html: () => card.shadowRoot.innerHTML };
}

const IDLE = {
  "sensor.temperature": "21.4",
  "sensor.probe_battery": "80",
  "sensor.station_battery": "100",
  "sensor.cook_start": "unknown",
  "sensor.cook_progress": "unknown",
  "sensor.cook_finish": "unknown",
  "sensor.cook_eta": "unknown",
  "number.oven_temperature": "unavailable",
  "sensor.cook_food": "unknown",
  "sensor.cook_doneness": "unknown",
  "select.alarm_mode": "off",
  "binary_sensor.target_reached": "off",
};

// 1. Entities are found by device + translation_key, not by entity ID.
{
  const hass = makeHass(IDLE);
  const { deviceId, ids } = findEntities(hass, { entity: E["sensor.temperature"] });
  assert.equal(deviceId, DEV);
  assert.equal(ids["sensor.cook_progress"], "sensor.grill_progress");
  assert.equal(ids["button.mute_alarm"], "button.grill_mute");
  assert.equal(findEntities(hass, { device_id: DEV }).ids["sensor.temperature"], "sensor.grill_temp");
  // Without config: the only inkbird device.
  assert.equal(findEntities(hass, {}).deviceId, DEV);
  assert.deepEqual(Card.getStubConfig(hass), { entity: "sensor.grill_temp" });
  scenarios++;
}

// 2. Idle -> pick a preset food and doneness -> start (payload with the preset).
{
  const { card, hass, html } = await mount(IDLE);
  assert.ok(html().includes("21,4"), "temperature, German decimal comma");
  assert.ok(html().includes("Verbunden"));
  assert.ok(html().includes("Fühler 80 %") && html().includes("Station 100 %"));
  for (const name of ["Rindersteak", "Würstchen", "Hähnchen", "Frischer Schinken", "Eigene"]) {
    assert.ok(html().includes(`>${name}</button>`), name);
  }
  assert.ok(/data-action="start" disabled/.test(html()), "start disabled without a food");
  card._onAction("food", "8");
  // Default doneness of the app preselected; all six chips with deg C.
  assert.equal(card._sel.doneness, 5);
  for (const [label, c] of [["Fast roh", 43], ["Rosa (medium rare)", 54], ["Durch", 71]]) {
    assert.ok(html().includes(`<span class="c">${c} °C</span><span class="n">${label}</span>`), label);
  }
  card._onAction("doneness", "2");
  assert.ok(html().includes('chip sel" data-action="doneness" data-value="2"'));
  await card._onAction("start");
  assert.deepEqual(hass.calls.at(-1), {
    domain: "inkbird_thermometer",
    service: "start_cook",
    data: { food_index: 8, doneness: 2, target: 54, mode: "target", pre_alarm: "off" },
    target: { device_id: DEV },
  });
  // Brisket: one entry, 195 deg F shown as 91 deg C; the integration sends 195 deg F.
  card._onAction("food", "9");
  assert.ok(html().includes('<span class="c">91 °C</span></button>'), "single chip without a doneness name");
  await card._onAction("start");
  assert.deepEqual(hass.calls.at(-1).data, { food_index: 9, doneness: 5, target: 91, mode: "target", pre_alarm: "off" });
  scenarios++;
}

// 3. Custom mode: stepper, lower limit, pre-alarm -> range payload.
{
  const { card, hass, html } = await mount(IDLE);
  card._onAction("food", "26");
  assert.ok(html().includes("60 °C"));
  card._onAction("target", "1");
  card._onAction("target", "1");
  card._onAction("low-toggle");
  assert.equal(card._sel.low, 52);
  card._onAction("low", "-1");
  card._onAction("pre", "10");
  await card._onAction("start");
  assert.deepEqual(hass.calls.at(-1).data, { food_index: 26, target: 62, mode: "range", pre_alarm: "10", low: 51 });
  // Lower limit stays below the target; the target cannot go under it.
  for (let i = 0; i < 20; i++) card._onAction("low", "1");
  assert.equal(card._sel.low, 61);
  card._onAction("target", "-1");
  assert.equal(card._sel.target, 62);
  // Without the lower limit: target only, pre-alarm off.
  card._onAction("low-toggle");
  card._onAction("pre", "0");
  assert.deepEqual(startPayload(card._sel, PRESETS), { food_index: 26, target: 62, mode: "target", pre_alarm: "off" });
  scenarios++;
}

// 4. Running on an older backend (no cook_eta, no oven number): progress,
//    ETA from cook_finish alone, curve from history + live states, finish.
const OLD = ["sensor.cook_eta", "number.oven_temperature"];
{
  const now = Date.now();
  const startIso = new Date(now - 20 * 60000).toISOString();
  const finishIso = new Date(now + 23 * 60000 - 1000).toISOString();
  const history = [
    { s: "20.0", lu: (now - 20 * 60000) / 1000 },
    { s: "30.5", lu: (now - 10 * 60000) / 1000 },
    { s: "unavailable", lu: (now - 9 * 60000) / 1000 },
    { s: "38.2", lu: (now - 60000) / 1000 },
  ];
  const states = {
    ...IDLE,
    "sensor.temperature": { state: "39.1", last_updated: new Date(now).toISOString() },
    "sensor.cook_start": startIso,
    "sensor.cook_progress": "56.3",
    "sensor.cook_finish": finishIso,
    "sensor.cook_food": "steak",
    "sensor.cook_doneness": "medium_rare",
    "number.target_temperature": "54.4",
    "select.alarm_mode": "target",
  };
  const { card, hass, html } = await mount(states, { history, omit: OLD });
  const hist = hass.ws.find((m) => m.type === "history/history_during_period");
  assert.deepEqual(hist.entity_ids, ["sensor.grill_temp"]);
  assert.equal(hist.start_time, new Date(Date.parse(startIso)).toISOString());
  assert.ok(hass.ws.some((m) => m.type === "inkbird_thermometer/session" && m.device_id === DEV));
  const h = html();
  assert.ok(h.includes(">Rindersteak<"), "food name");
  assert.ok(h.includes("Rosa (medium rare) · Ziel 54 °C"), "doneness and target");
  assert.ok(h.includes("transform:scaleX(0.563)"), "bar scale");
  assert.ok(h.includes('<span class="pct">56 %</span>'), "percent");
  assert.ok(h.includes("<span>20 °C</span>"), "start temperature from the session");
  assert.ok(h.includes(">23\u00a0min<"), `remaining minutes`);
  const hhmm = new Date(Date.parse(finishIso)).toLocaleTimeString("de-DE", { hour: "2-digit", minute: "2-digit" });
  assert.ok(h.includes(`>${hhmm}<`), "finish time");
  assert.ok(h.includes("<svg") && h.includes('stroke="var(--primary-color)"'), "curve drawn");
  // 3 history points + the live state; "unavailable" dropped.
  assert.equal(card._curve.length, 4);
  assert.ok(!h.includes("Alarm stummschalten"), "no alarm, no mute button");
  assert.ok(h.includes(">Garen beenden<"));
  assert.ok(!h.includes("Garraum") && !h.includes("data-field"), "no oven control without the number entity");

  // Live state appended.
  const next = { ...hass, states: { ...hass.states } };
  next.states["sensor.grill_temp"] = { entity_id: "sensor.grill_temp", state: "39.6", last_updated: new Date(now + 5000).toISOString() };
  card.hass = next;
  assert.equal(card._curve.length, 5);
  assert.deepEqual(card._curve.at(-1), [now + 5000, 39.6]);

  // ETA unknown -> dashes.
  const noEta = { ...next, states: { ...next.states, "sensor.grill_finish": { state: "unknown" } } };
  card.hass = noEta;
  assert.ok(/Fertig<\/div><div class="v">—</.test(html()) && /Noch<\/div><div class="v">—</.test(html()));

  // Alarm active -> mute presses the integration's button.
  const alarm = { ...noEta, states: { ...noEta.states, "binary_sensor.grill_target_reached": { state: "on" } } };
  card.hass = alarm;
  assert.ok(html().includes(">Alarm stummschalten<"));
  await card._onAction("mute");
  assert.deepEqual(hass.calls.at(-1), { domain: "button", service: "press", data: { entity_id: "button.grill_mute" }, target: undefined });
  await card._onAction("finish");
  assert.deepEqual(hass.calls.at(-1), { domain: "inkbird_thermometer", service: "finish_cook", data: {}, target: { device_id: DEV } });
  scenarios++;
}

// 4b. Remaining time from cook_eta: each state, newton marker.
{
  const now = Date.now();
  const finishIso = new Date(now + 23 * 60000 - 1000).toISOString();
  const hhmm = new Date(Date.parse(finishIso)).toLocaleTimeString("de-DE", { hour: "2-digit", minute: "2-digit" });
  const base = {
    ...IDLE,
    "sensor.temperature": "39.1",
    "sensor.cook_start": new Date(now - 20 * 60000).toISOString(),
    "sensor.cook_progress": "56.3",
    "sensor.cook_food": "steak",
    "number.target_temperature": "54.4",
    "select.alarm_mode": "target",
    "number.oven_temperature": "unknown",
  };
  const noch = (h) => /Noch<\/div><div class="v">(.*?)<\/div>/.exec(h)[1];
  const fertig = (h) => /Fertig<\/div><div class="v">(.*?)<\/div>/.exec(h)[1];

  // estimating: no time, even if a stale finish were present.
  let r = await mount({ ...base, "sensor.cook_eta": "estimating", "sensor.cook_finish": finishIso });
  assert.equal(noch(r.html()), "Schätzung läuft");
  assert.ok(r.html().includes('Schätzung läuft</div><div class="note">(ab +6\u00a0°C)</div>'), "rise in the small note line");
  assert.equal(fertig(r.html()), "—");
  assert.ok(!r.html().includes('class="hint"'));

  // stall: label plus hint.
  r = await mount({ ...base, "sensor.cook_eta": "stall" });
  assert.equal(noch(r.html()), "Plateau");
  assert.ok(r.html().includes('<div class="hint">Kerntemperatur steht, dauert länger</div>'), "hint without the repeated word");
  r = await mount({ ...base, "sensor.cook_eta": "stall" }, { lang: "en" });
  assert.ok(r.html().includes('Remaining</div><div class="v">Stall</div>'));
  assert.ok(r.html().includes('<div class="hint">Core temperature plateau, takes longer</div>'));
  r = await mount({ ...base, "sensor.cook_eta": "estimating" }, { lang: "en" });
  assert.ok(r.html().includes('Remaining</div><div class="v">Estimating</div><div class="note">(after +6\u00a0°C rise)</div>'));

  // estimate, line: time as before, no marker.
  r = await mount({ ...base, "sensor.cook_eta": { state: "estimate", attributes: { method: "line" } }, "sensor.cook_finish": finishIso });
  assert.equal(noch(r.html()), "23\u00a0min");
  assert.equal(fertig(r.html()), hhmm);
  assert.ok(!r.html().includes("(mit Garraum)"));

  // estimate, newton: small oven marker.
  r = await mount({ ...base, "sensor.cook_eta": { state: "estimate", attributes: { method: "newton" } }, "sensor.cook_finish": finishIso });
  assert.ok(r.html().includes('<div class="v">23\u00a0min</div><div class="note">(mit Garraum)</div>'), "oven note on its own line");
  r = await mount({ ...base, "sensor.cook_eta": { state: "estimate", attributes: { method: "newton" } }, "sensor.cook_finish": finishIso }, { lang: "en" });
  assert.ok(r.html().includes('<div class="v">23\u00a0min</div><div class="note">(oven-based)</div>'));

  // done (sticky): "fertig · HH:MM" from reached_at; without it "fertig".
  const status = (h) => /Status<\/div><div class="v">(.*?)<\/div>/.exec(h)[1];
  const reachedIso = new Date(now - 7 * 60000).toISOString();
  const reachedDe = new Date(Date.parse(reachedIso)).toLocaleTimeString("de", { hour: "2-digit", minute: "2-digit" });
  r = await mount({ ...base, "sensor.cook_eta": { state: "done", attributes: { reached_at: reachedIso } }, "sensor.cook_progress": "100" });
  assert.equal(status(r.html()), `fertig · ${reachedDe}`);
  assert.ok(!r.html().includes("0 min") && !r.html().includes("Noch<"), "no remaining-time cell in done");
  r = await mount({ ...base, "sensor.cook_eta": "done", "sensor.cook_finish": "unknown" });
  assert.equal(status(r.html()), "fertig");
  r = await mount({ ...base, "sensor.cook_eta": { state: "done", attributes: { reached_at: reachedIso } } }, { lang: "en" });
  const reachedEn = new Date(Date.parse(reachedIso)).toLocaleTimeString("en", { hour: "numeric", minute: "2-digit" });
  assert.equal(status(r.html()), `done · ${reachedEn}`);
  assert.ok(/^done · \d{1,2}:\d{2}/.test(status(r.html())), "h:mm");
  r = await mount({ ...base, "sensor.cook_eta": "done" }, { lang: "en" });
  assert.equal(status(r.html()), "done");

  // cook_eta exists but unknown -> dashes, cook_finish ignored.
  r = await mount({ ...base, "sensor.cook_eta": "unknown", "sensor.cook_finish": finishIso });
  assert.equal(noch(r.html()), "—");
  assert.equal(fertig(r.html()), "—");

  // Pure helper: undefined eta = old backend.
  assert.equal(etaView(undefined, { state: finishIso }, now).left, "23\u00a0min");
  assert.equal(etaView(undefined, { state: "unknown" }, now).left, "—");
  scenarios++;
}

// 4c. Oven temperature: start form field and running view control.
{
  // Start form: field only once a food is picked; empty = omitted.
  const { card, hass, html } = await mount(IDLE);
  assert.ok(!html().includes('data-field="oven-start"'), "no field before a food is picked");
  card._onAction("food", "8");
  card._onAction("doneness", "2");
  assert.ok(html().includes('data-field="oven-start"') && html().includes('min="30" max="300"'));
  await card._onAction("start");
  assert.deepEqual(hass.calls.at(-1).data, { food_index: 8, doneness: 2, target: 54, mode: "target", pre_alarm: "off" });
  card._onAction("oven-input", "180");
  await card._onAction("start");
  assert.deepEqual(hass.calls.at(-1).data, { food_index: 8, doneness: 2, target: 54, mode: "target", pre_alarm: "off", oven_temperature: 180 });
  assert.ok(html().includes('value="180"'), "typed value kept on re-render");
  // Out of range -> no start; cleared again -> start without the field.
  const n = hass.calls.length;
  card._onAction("oven-input", "20");
  await card._onAction("start");
  assert.equal(hass.calls.length, n, "invalid oven blocks the start");
  card._onAction("oven-input", "");
  await card._onAction("start");
  assert.ok(!("oven_temperature" in hass.calls.at(-1).data));
  // Custom food carries it too.
  card._onAction("food", "26");
  card._onAction("oven-input", "120");
  assert.equal(startPayload(card._sel, PRESETS).oven_temperature, 120);
  // Older backend: no field.
  const old = await mount(IDLE, { omit: ["number.oven_temperature"] });
  old.card._onAction("food", "8");
  assert.ok(!old.html().includes("data-field"));

  assert.equal(ovenInput(""), 0);
  assert.equal(ovenInput(" 180,4 "), 180);
  assert.equal(ovenInput("29"), null);
  assert.equal(ovenInput("301"), null);
  assert.equal(ovenInput("abc"), null);

  // Running view.
  const running = {
    ...IDLE,
    "sensor.temperature": "39.1",
    "sensor.cook_start": new Date().toISOString(),
    "sensor.cook_eta": "estimating",
    "select.alarm_mode": "target",
    "number.target_temperature": "54",
  };
  let r = await mount({ ...running, "number.oven_temperature": "unknown" });
  assert.ok(r.html().includes('data-field="oven-run"') && r.html().includes('value=""'), "empty when not set");
  assert.ok(!r.html().includes('data-action="oven-clear"'));
  await r.card._onAction("oven", "160");
  assert.deepEqual(r.hass.calls.at(-1), { domain: "number", service: "set_value", data: { entity_id: "number.grill_oven", value: 160 }, target: undefined });

  r = await mount({ ...running, "number.oven_temperature": "160.0" });
  assert.ok(r.html().includes('value="160"'));
  assert.ok(r.html().includes('data-action="oven-clear"'));
  await r.card._onAction("oven", "");
  assert.deepEqual(r.hass.calls.at(-1).data, { entity_id: "number.grill_oven", value: 0 }, "clearing sends 0");
  await r.card._onAction("oven-clear");
  assert.deepEqual(r.hass.calls.at(-1).data, { entity_id: "number.grill_oven", value: 0 });
  const k = r.hass.calls.length;
  await r.card._onAction("oven", "500");
  assert.equal(r.hass.calls.length, k, "out of range is not sent");
  assert.ok(r.html().includes('value="160"'), "field reset to the entity");

  // 0 counts as not set; unavailable or missing -> no control.
  r = await mount({ ...running, "number.oven_temperature": "0" });
  assert.ok(r.html().includes('value=""') && !r.html().includes("oven-clear"));
  r = await mount({ ...running, "number.oven_temperature": "unavailable" });
  assert.ok(!r.html().includes("data-field"));
  r = await mount(running, { omit: ["number.oven_temperature"] });
  assert.ok(!r.html().includes("data-field"));
  scenarios++;
}

// 5. Range mode: progress towards the lower bound, in-range pill.
{
  const { html } = await mount({
    ...IDLE,
    "sensor.temperature": "55.0",
    "sensor.cook_start": new Date().toISOString(),
    "sensor.cook_progress": "100",
    "sensor.cook_food": "custom",
    "number.target_temperature": "60",
    "number.low_temperature": "50",
    "select.alarm_mode": "range",
  });
  assert.ok(html().includes("Bereich 50–60 °C"));
  assert.ok(html().includes(">Im Bereich<"));
  assert.ok(html().includes("<span>50 °C</span>"), "bar ends at the lower bound");
  scenarios++;
}

// 6. Disconnected: compact, no picker, no buttons; session food still shown.
{
  const { html } = await mount({
    ...IDLE,
    "sensor.temperature": "unavailable",
    "sensor.probe_battery": "unavailable",
    "sensor.cook_start": "2026-11-22T17:00:00+00:00",
    "sensor.cook_food": "beef_brisket",
  });
  const h = html();
  assert.ok(h.includes("Getrennt"));
  assert.ok(h.includes('class="offline-food">Rinderbrust<'));
  assert.ok(!h.includes("<button"), "no buttons while disconnected");
  assert.ok(!h.includes("Fühler"), "no battery values");
  scenarios++;
}

// 7. Pure helpers.
{
  assert.equal(remainingMinutes(60_000 * 10 + 1, 0), 11);
  assert.equal(remainingMinutes(0, 5000), 0);
  assert.deepEqual(historyPoints([{ s: "1.5", lu: 2 }, { s: "x", lu: 3 }, { state: "2", last_updated: "1970-01-01T00:00:01Z" }]), [
    [1000, 2],
    [2000, 1.5],
  ]);
  const g = curveGeometry([[0, 20], [50, 40], [100, 50]], 0, 100, 60);
  assert.ok(g.line.startsWith("M0.0,"));
  assert.ok(g.hi >= 60 && g.lo <= 20);
  assert.ok(g.goalY >= 0 && g.goalY < 200);
  assert.equal(curveGeometry([], 0, 1, 5), null);
  assert.equal(startPayload({ food: 2, doneness: 3 }, PRESETS), null, "chicken has no medium");
  scenarios++;
}

// 9. Focus: live values update while typing; the focused field's part is
//    kept; focusout towards a card control does not render; no lost tap.
{
  const running = {
    ...IDLE,
    "sensor.temperature": "39.1",
    "sensor.cook_start": new Date().toISOString(),
    "sensor.cook_eta": "estimating",
    "select.alarm_mode": "target",
    "number.target_temperature": "54",
    "number.oven_temperature": "unknown",
  };
  const r = await mount(running);
  const root = r.card.shadowRoot;
  const ovenPart = () => /<ib-part data-part="oven">([\s\S]*?)<\/ib-part>/.exec(r.html())[1];
  const input = { tagName: "INPUT", part: "oven", inRoot: true, dataset: { field: "oven-run" }, value: "17", validity: { badInput: false } };
  root.activeElement = input;
  const full = root.fullSets;
  const before = ovenPart();
  // Live temperature while typing: patched in place, no full rebuild.
  const set = (patch) => {
    r.hass.states = { ...r.hass.states, ...patch };
    r.card.hass = { ...r.hass };
  };
  set({ "sensor.grill_temp": { state: "45.3", last_updated: new Date().toISOString() } });
  assert.ok(r.html().includes(">45,3<"), "temperature updates while typing");
  assert.equal(root.fullSets, full, "no full rebuild while a field has focus");
  assert.ok(root.partSets.head >= 1);
  // The oven number changes meanwhile: the focused part stays untouched.
  set({ "number.grill_oven": { state: "160" } });
  assert.equal(ovenPart(), before, "focused part not replaced");
  assert.ok(!root.partSets.oven, "oven part never written while focused");
  // Focus moves to a card button: no render from focusout.
  const actionsSets = root.partSets.actions || 0;
  root.activeElement = null;
  const writes = JSON.stringify(root.partSets);
  root.dispatch("focusout", { relatedTarget: { inRoot: true } });
  assert.equal(JSON.stringify(root.partSets), writes, "focusout to a card control does not render");
  // Focus leaves the card: the stale oven part is updated (deferred, never
  // inside a running render), the buttons are not.
  root.dispatch("focusout", { relatedTarget: null });
  await flush();
  assert.ok(ovenPart().includes('value="160"') && ovenPart().includes("oven-clear"), "oven part caught up");
  assert.equal(root.partSets.actions || 0, actionsSets, "action buttons not replaced (tap not lost)");
  assert.equal(root.fullSets, full);
  scenarios++;
}

// 10. Oven field: unparsable text (badInput) is not a clear; pending
//     set_value does not drop an immediate "Aus"; backend errors are shown.
{
  const running = {
    ...IDLE,
    "sensor.temperature": "39.1",
    "sensor.cook_start": new Date().toISOString(),
    "sensor.cook_eta": "estimating",
    "select.alarm_mode": "target",
    "number.target_temperature": "54",
    "number.oven_temperature": "160",
  };
  const r = await mount(running);
  const root = r.card.shadowRoot;
  const field = (value, badInput = false) => ({ dataset: { field: "oven-run" }, value, validity: { badInput } });
  // Garbage: value "" with badInput -> no call, field back to the entity.
  let el = field("", true);
  root.dispatch("change", { target: el });
  await flush();
  assert.equal(r.hass.calls.length, 0, "badInput is not sent");
  assert.equal(el.value, "160", "field reset to the entity value");
  // Out of range typed -> reset, not sent.
  el = field("20");
  root.dispatch("change", { target: el });
  await flush();
  assert.equal(r.hass.calls.length, 0);
  assert.equal(el.value, "160");
  // Explicitly emptied -> clear (0).
  root.dispatch("change", { target: field("") });
  await flush();
  assert.deepEqual(r.hass.calls.at(-1).data, { entity_id: "number.grill_oven", value: 0 });
  // Comma passed through by the browser.
  root.dispatch("change", { target: field("120,5") });
  await flush();
  assert.equal(r.hass.calls.at(-1).data.value, 121);

  // Pending set_value + immediate "Aus": both sent, in order.
  r.hass.calls.length = 0;
  const resolvers = [];
  r.hass.callService = (domain, service, data, target) => {
    r.hass.calls.push({ domain, service, data, target });
    return new Promise((res) => resolvers.push(res));
  };
  root.dispatch("change", { target: field("180") });
  const aus = r.card._onAction("oven-clear");
  await flush();
  assert.equal(r.hass.calls.length, 1, "second call waits for the first");
  assert.ok(!/data-action="(finish|oven-clear)"[^>]*disabled/.test(r.html()), "buttons stay tappable while busy");
  resolvers.shift()();
  await flush();
  await flush();
  resolvers.shift()();
  await aus;
  assert.deepEqual(r.hass.calls.map((c) => c.data.value), [180, 0], "Aus not dropped");
  // Identical pending tap is ignored (double tap).
  r.hass.calls.length = 0;
  const f1 = r.card._onAction("finish");
  r.card._onAction("finish");
  await flush();
  resolvers.shift()();
  await f1;
  assert.equal(r.hass.calls.length, 1);

  // Backend error shown in the card, cleared by the next call.
  r.hass.callService = async () => {
    throw { code: "service_validation_error", message: "Oven temperature must be between 30 and 300 °C" };
  };
  await r.card._onAction("finish");
  assert.ok(r.html().includes('<div class="error" role="alert">Oven temperature must be between 30 and 300 °C</div>'));
  r.hass.callService = async () => {};
  await r.card._onAction("finish");
  assert.ok(!r.html().includes('class="error"'));

  // Start form: badInput disables Start; change resets the field.
  const idle = await mount(IDLE);
  idle.card._onAction("food", "8");
  const iroot = idle.card.shadowRoot;
  const sf = { dataset: { field: "oven-start" }, value: "", validity: { badInput: true } };
  iroot.dispatch("input", { target: sf });
  assert.ok(/data-action="start" disabled/.test(idle.html()), "garbage blocks the start");
  iroot.dispatch("change", { target: sf });
  assert.ok(!/data-action="start" disabled/.test(idle.html()), "reset -> start without oven");
  await idle.card._onAction("start");
  assert.ok(!("oven_temperature" in idle.hass.calls.at(-1).data));
  scenarios++;
}

// 11. English and deg F.
{
  assert.equal(localeOf({ locale: { language: "de-AT" } }).lang, "de");
  assert.equal(localeOf({ language: "de" }).lang, "de");
  assert.equal(localeOf({ locale: { language: "fr" } }).lang, "en");
  assert.equal(localeOf({}).unit, "°C");

  // English, deg C.
  let r = await mount(IDLE, { lang: "en" });
  assert.ok(r.html().includes(">21.4<") && r.html().includes("Connected") && r.html().includes("Probe 80 %"));
  assert.ok(r.html().includes('lang="en"'));
  for (const name of ["Steaks", "Sausage", "Chicken", "Fresh hams", "Custom"]) assert.ok(r.html().includes(`>${name}</button>`), name);
  r.card._onAction("food", "8");
  assert.ok(r.html().includes('<span class="c">54 °C</span><span class="n">Medium rare</span>'));

  // English, deg F: live temperature as HA delivers it, presets from deg F.
  r = await mount({ ...IDLE, "sensor.temperature": "70.5" }, { lang: "en", unit: "°F" });
  assert.ok(r.html().includes('<span class="value">70.5</span><span class="unit">°F</span>'));
  r.card._onAction("food", "8");
  for (const [label, f] of [["Blue rare", 110], ["Medium rare", 130], ["Well done", 160]]) {
    assert.ok(r.html().includes(`<span class="c">${f} °F</span><span class="n">${label}</span>`), label);
  }
  r.card._onAction("doneness", "2");
  await r.card._onAction("start");
  assert.deepEqual(r.hass.calls.at(-1).data, { food_index: 8, doneness: 2, target: 54, mode: "target", pre_alarm: "off" }, "preset start unchanged");
  // Oven in deg F: 350 F -> 177 C; 80 F is below 86 F.
  assert.ok(r.html().includes('min="86" max="572"'));
  r.card._onAction("oven-input", "350");
  await r.card._onAction("start");
  assert.equal(r.hass.calls.at(-1).data.oven_temperature, 177);
  r.card._onAction("oven-input", "80");
  assert.equal(startPayload(r.card._sel, PRESETS, "°F"), null);
  // Custom in deg F: 140 F default; 141 F -> 60.6 C; range low 123 F -> 50.6 C.
  r.card._onAction("oven-input", "");
  r.card._onAction("food", "26");
  assert.ok(r.html().includes("140 °F"));
  assert.ok(r.html().includes('<span class="c">18 °F</span>'), "pre-alarm delta in deg F");
  r.card._onAction("target", "1");
  r.card._onAction("low-toggle");
  r.card._onAction("pre", "10");
  await r.card._onAction("start");
  assert.deepEqual(r.hass.calls.at(-1).data, { food_index: 26, target: 60.6, mode: "range", pre_alarm: "10", low: 50.6 });

  // Running, deg F + English: entity values shown as-is, session start
  // (deg C) converted, oven set_value in deg F unchanged.
  const now = Date.now();
  r = await mount(
    {
      ...IDLE,
      "sensor.temperature": { state: "102.4", last_updated: new Date(now).toISOString() },
      "sensor.cook_start": new Date(now - 20 * 60000).toISOString(),
      "sensor.cook_progress": "50",
      "sensor.cook_food": "steak",
      "sensor.cook_doneness": "medium_rare",
      "number.target_temperature": "130",
      "select.alarm_mode": "target",
      "sensor.cook_eta": "estimating",
      "number.oven_temperature": "350",
    },
    { lang: "en", unit: "°F" }
  );
  const h = r.html();
  assert.ok(h.includes(">102.4<") && h.includes(">Steaks<"));
  assert.ok(h.includes("Medium rare · Target 130 °F"));
  assert.ok(h.includes("<span>68 °F</span>"), "start 20 C -> 68 F");
  assert.ok(h.includes('Estimating</div><div class="note">(after +11\u00a0°F rise)</div>') && h.includes(">Finish cook<") && h.includes(">Off<"));
  assert.ok(/<span class="mark[^"]*" style="top:[\d.]+%">Target 130 °F<\/span>/.test(h), "goal line labelled in deg F");
  assert.ok(h.includes('value="350"') && h.includes('min="86" max="572"'));
  await r.card._onAction("oven", "375");
  assert.deepEqual(r.hass.calls.at(-1).data, { entity_id: "number.grill_oven", value: 375 }, "set_value in the HA unit");
  const k = r.hass.calls.length;
  await r.card._onAction("oven", "80");
  assert.equal(r.hass.calls.length, k, "below 86 F not sent");
  scenarios++;
}

// 12. Clearing the oven in deg F sends the entity minimum (32 F), not 0;
//     a value at the minimum counts as not set.
{
  const ovenF = (state) => ({ state, attributes: { min: 32, max: 572, unit_of_measurement: "°F" } });
  const running = {
    ...IDLE,
    "sensor.temperature": "102.4",
    "sensor.cook_start": new Date().toISOString(),
    "sensor.cook_eta": "estimating",
    "select.alarm_mode": "target",
    "number.target_temperature": "130",
  };
  let r = await mount({ ...running, "number.oven_temperature": ovenF("350") }, { lang: "en", unit: "°F" });
  assert.ok(r.html().includes('data-action="oven-clear"'));
  await r.card._onAction("oven-clear");
  assert.deepEqual(r.hass.calls.at(-1).data, { entity_id: "number.grill_oven", value: 32 }, "Off sends min");
  r.card.shadowRoot.dispatch("change", { target: { dataset: { field: "oven-run" }, value: "", validity: { badInput: false } } });
  await flush();
  assert.deepEqual(r.hass.calls.at(-1).data, { entity_id: "number.grill_oven", value: 32 }, "emptied field sends min");
  r = await mount({ ...running, "number.oven_temperature": ovenF("32") }, { lang: "en", unit: "°F" });
  assert.ok(r.html().includes('data-field="oven-run"') && r.html().includes('value=""') && !r.html().includes("oven-clear"), "min = not set");
  scenarios++;
}

// 13. Unit source: each entity's unit_of_measurement wins over the unit system.
{
  assert.equal(unitOf({ attributes: { unit_of_measurement: "°F" } }, "°C"), "°F");
  assert.equal(unitOf({ attributes: {} }, "°F"), "°F");
  assert.equal(unitOf(undefined), "°C");
  const F = (state) => ({ state, attributes: { unit_of_measurement: "°F" } });
  const C = (state) => ({ state, attributes: { unit_of_measurement: "°C" } });
  // Unit system deg C, but the oven number reports deg F; target in deg C.
  let r = await mount(
    { ...IDLE, "sensor.temperature": F("70.5"), "number.oven_temperature": F("unknown"), "number.target_temperature": C("unknown") },
    { lang: "en", unit: "°C" }
  );
  assert.ok(r.html().includes('<span class="value">70.5</span><span class="unit">°F</span>'), "live temp in the sensor unit");
  r.card._onAction("food", "8");
  assert.ok(r.html().includes('<span class="c">54 °C</span>'), "doneness in the target unit");
  assert.ok(r.html().includes('min="86" max="572"') && r.html().includes('<span class="u">°F</span>'), "oven field in the oven unit");
  r.card._onAction("doneness", "2");
  r.card._onAction("oven-input", "350");
  await r.card._onAction("start");
  assert.equal(r.hass.calls.at(-1).data.oven_temperature, 177, "350 F -> 177 C");
  r.card._onAction("oven-input", "");
  r.card._onAction("food", "26");
  assert.ok(r.html().includes("60 °C"));
  r.card._onAction("target", "1");
  await r.card._onAction("start");
  assert.equal(r.hass.calls.at(-1).data.target, 61, "target in deg C stays deg C");
  // Unit system deg F, entities deg C: custom form in deg C.
  r = await mount(
    { ...IDLE, "number.oven_temperature": C("unknown"), "number.target_temperature": C("unknown") },
    { lang: "en", unit: "°F" }
  );
  r.card._onAction("food", "26");
  assert.ok(r.html().includes("60 °C") && r.html().includes('min="30" max="300"'));
  r.card._onAction("oven-input", "180");
  await r.card._onAction("start");
  assert.equal(r.hass.calls.at(-1).data.oven_temperature, 180);
  assert.equal(r.hass.calls.at(-1).data.target, 60);
  // Running: system deg C, all entities deg F.
  r = await mount(
    {
      ...IDLE,
      "sensor.temperature": F("102.4"),
      "sensor.cook_start": new Date(Date.now() - 600000).toISOString(),
      "sensor.cook_eta": "estimating",
      "select.alarm_mode": "target",
      "number.target_temperature": F("130"),
      "number.oven_temperature": F("350"),
    },
    { lang: "en", unit: "°C" }
  );
  const h = r.html();
  assert.ok(h.includes("Target 130 °F") && h.includes("<span>68 °F</span>") && h.includes("<span>130 °F</span>"));
  assert.ok(h.includes('min="86" max="572"') && h.includes('value="350"'));
  await r.card._onAction("oven", "375");
  assert.equal(r.hass.calls.at(-1).data.value, 375);
  scenarios++;
}

// 14. Locale: clock default is not German; time_format and number_format.
{
  const d = new Date(2026, 10, 22, 17, 5);
  assert.equal(clock(d), d.toLocaleTimeString("en", { hour: "numeric", minute: "2-digit" }), "default en, not de");
  const loc = (language, locale) => localeOf({ locale: { language, ...locale } });
  assert.ok(!/PM|AM/i.test(clock(d, loc("en", { time_format: "24" }))), "24 h");
  assert.equal(clock(d, loc("de", { time_format: "12" })), d.toLocaleTimeString("de", { hour: "2-digit", minute: "2-digit", hour12: true }));
  const o = new Intl.DateTimeFormat(undefined, { hour: "numeric" }).resolvedOptions();
  const sys12 = o.hourCycle ? o.hourCycle === "h11" || o.hourCycle === "h12" : !!o.hour12;
  assert.equal(clock(d, loc("de", { time_format: "system" })), d.toLocaleTimeString("de", { hour: "2-digit", minute: "2-digit", hour12: sys12 }));
  assert.equal(clock(d, loc("de", { time_format: "language" })), "17:05");

  assert.equal(fmt(1234.5, 1, loc("en", { number_format: "decimal_comma" })), "1.234,5");
  assert.equal(fmt(1234.5, 1, loc("de", { number_format: "comma_decimal" })), "1,234.5");
  assert.ok(/^1\s?\S?234,5$/u.test(fmt(1234.5, 1, loc("en", { number_format: "space_comma" }))), "space_comma");
  assert.equal(fmt(1234.5, 1, loc("en", { number_format: "none" })), "1234.5");
  assert.equal(fmt(1234.5, 1, loc("de", { number_format: "language" })), "1.234,5");
  assert.equal(fmt(1234.5, 1, loc("de", { number_format: "system" })), (1234.5).toLocaleString(undefined, { minimumFractionDigits: 1, maximumFractionDigits: 1 }));
  // In the card: German UI with comma_decimal numbers.
  const r = await mount(IDLE, { locale: { number_format: "comma_decimal" } });
  assert.ok(r.html().includes(">21.4<") && r.html().includes("Fühler"));
  scenarios++;
}

// 15. Long remaining times as hours and minutes.
{
  const de = localeOf({ locale: { language: "de" } });
  const en = localeOf({ locale: { language: "en" } });
  assert.equal(remainingText(59, de), "59\u00a0min");
  assert.equal(remainingText(60, de), "1:00\u00a0h");
  assert.equal(remainingText(540, de), "9:00\u00a0h");
  assert.equal(remainingText(125, de), "2:05\u00a0h");
  assert.equal(remainingText(59, en), "59\u00a0min");
  assert.equal(remainingText(540, en), "9\u00a0h 0\u00a0min");
  assert.equal(remainingText(125, en), "2\u00a0h 5\u00a0min");
  const now = Date.parse("2026-11-22T17:00:00Z");
  const fin = new Date(now + 9 * 3600000).toISOString();
  assert.equal(etaView({ state: "estimate", attributes: {} }, { state: fin }, now, de).left, "9:00\u00a0h");
  assert.equal(etaView(undefined, { state: fin }, now, en).left, "9\u00a0h 0\u00a0min");
  scenarios++;
}

// 16. Invalid running-oven input: field reset in place, no re-render during
//     the gesture, so the "Aus" chip that is tapped next is still in the DOM.
{
  const r = await mount({
    ...IDLE,
    "sensor.temperature": "39.1",
    "sensor.cook_start": new Date().toISOString(),
    "sensor.cook_eta": "estimating",
    "select.alarm_mode": "target",
    "number.target_temperature": "54",
    "number.oven_temperature": "160",
  });
  const root = r.card.shadowRoot;
  const full = root.fullSets;
  const ovenSets = root.partSets.oven || 0;
  const before = r.html();
  for (const [value, badInput] of [["500", false], ["", true]]) {
    const el = { dataset: { field: "oven-run" }, value, validity: { badInput } };
    root.dispatch("change", { target: el });
    await flush();
    assert.equal(el.value, "160", "input reset in place");
  }
  assert.equal(root.fullSets, full, "no full render");
  assert.equal(root.partSets.oven || 0, ovenSets, "oven part not replaced");
  assert.equal(r.html(), before);
  assert.equal(r.hass.calls.length, 0);
  await r.card._onAction("oven-clear");
  assert.deepEqual(r.hass.calls.at(-1).data, { entity_id: "number.grill_oven", value: 0 }, "Aus still works (fallback 0 without min)");
  scenarios++;
}

// 17. Running-oven input after set_value (K): the entity's value goes back
//     into the input in place - after an error, after success, and when the
//     typed value rounds to the current one (nothing sent); no part rebuild.
{
  const r = await mount({
    ...IDLE,
    "sensor.temperature": "39.1",
    "sensor.cook_start": new Date().toISOString(),
    "sensor.cook_eta": "estimating",
    "select.alarm_mode": "target",
    "number.target_temperature": "54",
    "number.oven_temperature": "160",
  });
  const root = r.card.shadowRoot;
  const full = root.fullSets;
  const ovenSets = root.partSets.oven || 0;
  const field = (value) => ({ dataset: { field: "oven-run" }, value, validity: { badInput: false } });
  root.activeElement = null;
  // Rounds to the current value: reset in place, no call.
  let el = field("160.3");
  root.dispatch("change", { target: el });
  await flush();
  assert.equal(r.hass.calls.length, 0, "same value not sent");
  assert.equal(el.value, "160", "rounded value back in place");
  // Rejected by the backend: the entity's value comes back.
  r.hass.callService = async (domain, service, data, target) => {
    r.hass.calls.push({ domain, service, data, target });
    throw { code: "service_validation_error", message: "nope" };
  };
  el = field("200");
  root.dispatch("change", { target: el });
  await flush();
  await flush();
  assert.equal(r.hass.calls.at(-1).data.value, 200);
  assert.equal(el.value, "160", "failure: entity value back");
  // Success, state update not there yet: the sent value stays (normalised).
  r.hass.callService = async (domain, service, data, target) => {
    r.hass.calls.push({ domain, service, data, target });
  };
  el = field("180.4");
  root.dispatch("change", { target: el });
  await flush();
  await flush();
  assert.equal(el.value, "180", "success: the new value");
  // Success with the state already updated: the entity's value.
  r.hass.callService = async (domain, service, data, target) => {
    r.hass.calls.push({ domain, service, data, target });
    r.hass.states = { ...r.hass.states, "number.grill_oven": { entity_id: "number.grill_oven", state: "175" } };
    r.card.hass = { ...r.hass };
    r.hass = r.card._hass; // later stubs go to the object the card uses
  };
  root.activeElement = { tagName: "INPUT", part: "oven", inRoot: true, dataset: { field: "oven-run" } };
  el = field("174.6");
  root.dispatch("change", { target: el });
  await flush();
  await flush();
  assert.equal(el.value, "175", "success: entity value in place");
  // Typed again while the call ran: left alone.
  let release;
  r.hass.callService = async (domain, service, data, target) => {
    r.hass.calls.push({ domain, service, data, target });
    await new Promise((res) => (release = res));
  };
  el = field("190");
  root.dispatch("change", { target: el });
  await flush();
  el.value = "19";
  release();
  await flush();
  await flush();
  assert.equal(el.value, "19", "newer typing kept");
  assert.equal(root.fullSets, full, "no full render");
  assert.equal(root.partSets.oven || 0, ovenSets, "oven part not rebuilt under the finger");
  scenarios++;
}

// Fake pointer/click events on a button object { dataset, part, ... }.
const evOn = (el, extra = {}) => ({ composedPath: () => [el], target: el, button: 0, preventDefault() {}, ...extra });
const button = (part, action, value, extra = {}) => ({
  tagName: "BUTTON",
  part,
  inRoot: true,
  disabled: false,
  dataset: { action, ...(value === undefined ? {} : { value: String(value) }) },
  ...extra,
});
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// A tap as Chromium does it: pointerdown, the button gets focus, pointerup, click.
function tap(root, el) {
  root.dispatch("pointerdown", evOn(el));
  root.activeElement = el;
  root.dispatch("pointerup", evOn(el));
  root.dispatch("click", evOn(el));
}

// 18. Item 0 regression: Start must not hang when the browser focuses the
//     tapped button (Chromium). A render replacing the focused button fires
//     focusout inside that render; it must not re-enter, and _call must queue
//     start_cook and release _busy/_pending whatever a render does.
{
  const { card, hass, html } = await mount(IDLE);
  const root = card.shadowRoot;
  root.chromium = true;
  tap(root, button("foods", "food", 8));
  await flush();
  tap(root, button("pick", "doneness", 2));
  await flush();
  assert.ok(!/data-action="start" disabled/.test(html()), "start enabled after food + doneness");
  tap(root, button("start", "start"));
  await flush();
  await flush();
  assert.deepEqual(hass.calls.at(-1), {
    domain: "inkbird_thermometer",
    service: "start_cook",
    data: { food_index: 8, doneness: 2, target: 54, mode: "target", pre_alarm: "off" },
    target: { device_id: DEV },
  });
  assert.equal(card._busy, 0, "busy released");
  assert.equal(card._pending.size, 0, "pending released");
  assert.ok(!/data-action="start" disabled/.test(html()), "start enabled again");

  // While a pointer is down on Start, an update does not replace its part;
  // it catches up with the click.
  const startSets = root.partSets.start || 0;
  root.dispatch("pointerdown", evOn(button("start", "start")));
  card._busy++; // as if another call were running: the start part would change
  card._render();
  assert.equal(root.partSets.start || 0, startSets, "pressed button's part kept");
  card._busy--;
  root.dispatch("pointerup", evOn(button("start", "start")));
  root.dispatch("click", evOn(button("pick", "noop")));
  assert.ok(!/data-action="start" disabled/.test(html()));

  // A render that throws inside _call: the call is still queued and the
  // counters come back (no stuck Start).
  const build = card._build;
  let throws = 1;
  card._build = function () {
    if (throws-- > 0) throw new Error("boom");
    return build.call(this);
  };
  const warn = console.warn;
  console.warn = () => {};
  await card._call("button", "press", { entity_id: "button.grill_mute" });
  console.warn = warn;
  card._build = build;
  assert.deepEqual(hass.calls.at(-1).data, { entity_id: "button.grill_mute" });
  assert.equal(card._busy, 0);
  assert.equal(card._pending.size, 0);
  card._render();
  assert.ok(html().includes('data-action="start"'), "renders again after a failed render");
  scenarios++;
}

// 19. Item 2: "Finish cook" is a low-emphasis text button at the very end,
//     apart from the controls; Mute stays a prominent button during an alarm.
{
  const running = {
    ...IDLE,
    "sensor.temperature": "39.1",
    "sensor.cook_start": new Date(Date.now() - 600000).toISOString(),
    "sensor.cook_eta": "estimating",
    "select.alarm_mode": "target",
    "number.target_temperature": "54",
  };
  let r = await mount(running);
  let h = r.html();
  assert.ok(h.includes('<div class="end"><button class="finish" data-action="finish">Garen beenden</button></div>'));
  assert.ok(h.indexOf('data-action="finish"') > h.indexOf('data-part="chart"'), "after the chart, last");
  assert.ok(/<ib-part data-part="actions"><div class="actions"><\/div><\/ib-part>/.test(h), "no finish among the controls");
  r = await mount({ ...running, "binary_sensor.target_reached": "on" });
  h = r.html();
  assert.ok(h.includes('<div class="actions"><button class="alarm" data-action="mute">Alarm stummschalten</button></div>'));
  const css = Card.logic.STYLE;
  const rule = (sel) => css.slice(css.indexOf(`\n  ${sel} {`)).split("}")[0];
  assert.ok(rule(".finish").includes("background: none") && rule(".finish").includes("var(--secondary-text-color)"));
  assert.ok(rule(".end").includes("border-top: 1px solid var(--divider-color)"), "visually separated");
  assert.ok(rule("button.alarm").includes("background: var(--error-color)"), "mute prominent");
  // Item 1 (fix round): the red background is scoped to the mute button, so
  // the expired timer value (red text) is never red on red.
  assert.ok(!/\n  \.alarm \{/.test(css) && !css.includes(".tv.alarm"), "no global .alarm rule");
  assert.ok(rule(".timer .tv.due").includes("color: var(--error-color)") && !rule(".timer .tv.due").includes("background"));
  scenarios++;
}

// 20. Item 3: last doneness per food in localStorage; app default otherwise;
//     works without storage.
{
  store.data.clear();
  store.broken = false;
  const { card, hass } = await mount(IDLE);
  card._onAction("food", "8");
  assert.equal(card._sel.doneness, 5, "app default first");
  // Picking alone stores nothing (fix round item 12: only on Start).
  card._onAction("doneness", "2");
  assert.equal(store.data.has("inkbird-cook-card.doneness"), false, "not stored on pick");
  card._onAction("food", "0");
  assert.equal(card._sel.doneness, 5, "other food: its own default");
  card._onAction("food", "8");
  assert.equal(card._sel.doneness, 5, "a pick without start is not remembered");
  card._onAction("doneness", "2");
  await card._onAction("start");
  assert.deepEqual(JSON.parse(store.data.get("inkbird-cook-card.doneness")), { steak: 2 });
  card._onAction("food", "0");
  card._onAction("food", "8");
  assert.equal(card._sel.doneness, 2, "remembered after start");
  // Start remembers (veal: 3); a new card instance reads it back.
  card._onAction("food", "0");
  card._onAction("doneness", "3");
  await card._onAction("start");
  assert.equal(hass.calls.at(-1).data.doneness, 3);
  const r2 = await mount(IDLE);
  r2.card._onAction("food", "0");
  assert.equal(r2.card._sel.doneness, 3);
  r2.card._onAction("food", "8");
  assert.equal(r2.card._sel.doneness, 2);
  // Remembered index the food does not have (brisket: only 5) -> default.
  store.data.set("inkbird-cook-card.doneness", JSON.stringify({ beef_brisket: 1 }));
  r2.card._onAction("food", "9");
  assert.equal(r2.card._sel.doneness, 5);
  // Garbage and blocked storage: default, no exception.
  store.data.set("inkbird-cook-card.doneness", "{not json");
  r2.card._onAction("food", "8");
  assert.equal(r2.card._sel.doneness, 5);
  store.broken = true;
  r2.card._onAction("food", "8");
  r2.card._onAction("doneness", "1");
  assert.equal(r2.card._sel.doneness, 1);
  r2.card._onAction("food", "8");
  assert.equal(r2.card._sel.doneness, 5, "without storage: app default");
  store.broken = false;
  store.data.clear();
  scenarios++;
}

// 21. Item 4: chart marks. Target: labelled dashed goal line; range: shaded
//     band low..high; low only: labelled dashed line; no value axis labels.
{
  const now = Date.now();
  const base = {
    ...IDLE,
    "sensor.temperature": { state: "45.0", last_updated: new Date(now).toISOString() },
    "sensor.cook_start": new Date(now - 20 * 60000).toISOString(),
    "sensor.cook_food": "custom",
    "number.target_temperature": "60",
    "number.low_temperature": "50",
  };
  const history = [
    { s: "20.0", lu: (now - 19 * 60000) / 1000 },
    { s: "35.0", lu: (now - 9 * 60000) / 1000 },
  ];
  const chart = (h) => /<ib-part data-part="chart">([\s\S]*?)<\/ib-part>/.exec(h)[1];
  let c = chart((await mount({ ...base, "select.alarm_mode": "target" }, { history })).html());
  assert.ok(/<span class="mark[^"]*" style="top:[\d.]+%">Ziel 60 °C<\/span>/.test(c), "goal labelled");
  assert.ok(c.includes('stroke-dasharray="6 5"') && !c.includes("<rect"));
  assert.ok(!c.includes('class="axis'), "no value axis");
  c = chart((await mount({ ...base, "select.alarm_mode": "range" }, { history })).html());
  // Fix round item 4: success-coloured band with thin dashed edges, curve
  // without fill in range mode (band and fill never merge).
  assert.ok(/<rect class="band" x="0" y="[\d.]+" width="600" height="[\d.]+" fill="color-mix\(in srgb, var\(--success-color\) 22%, transparent\)"/.test(c), "band");
  assert.equal((c.match(/<line class="band-edge"[^>]*stroke="var\(--success-color\)" stroke-width="1" stroke-dasharray="3 4"/g) || []).length, 2, "dashed top and bottom edge");
  assert.ok(!c.includes("var(--primary-color) 14%"), "no curve fill in range mode");
  assert.ok(c.includes(">Bereich 50–60 °C</span>") && !c.includes('stroke-dasharray="6 5"'), "band instead of the low line");
  const [, y, hgt] = /<rect class="band" x="0" y="([\d.]+)" width="600" height="([\d.]+)"/.exec(c).map(Number);
  const g = curveGeometry([[now - 19 * 60000, 20], [now - 9 * 60000, 35], [now, 45]], now - 20 * 60000, now, null, [60, 50]);
  assert.ok(Math.abs(y - g.extraY[0]) < 0.2 && Math.abs(y + hgt - g.extraY[1]) < 0.2, "band from 60 down to 50");
  c = chart((await mount({ ...base, "select.alarm_mode": "low" }, { history })).html());
  assert.ok(c.includes('stroke-dasharray="6 5"') && /">Untergrenze 50 °C<\/span>/.test(c), "low line labelled");
  // A mark at the very top is labelled below its line.
  c = chart((await mount({ ...base, "select.alarm_mode": "target", "number.target_temperature": "90" }, { history })).html());
  assert.ok(c.includes('class="mark below"'));
  // Fix round item 5: labels at the left edge, away from the live end.
  const css = Card.logic.STYLE;
  const markRule = css.slice(css.indexOf("\n  .chart .mark {")).split("}")[0];
  assert.ok(markRule.includes("left: 4px") && !markRule.includes("right:"), "label at the left edge");
  // Fix round item 15: range with unknown upper value -> lower-limit line.
  c = chart((await mount({ ...base, "select.alarm_mode": "range", "number.target_temperature": "unknown" }, { history })).html());
  assert.ok(/">Untergrenze 50 °C<\/span>/.test(c) && !c.includes(">Ziel "), "low line, not 'Ziel'");
  let rr = await mount({ ...base, "select.alarm_mode": "range", "number.target_temperature": "unknown" }, { history, lang: "en" });
  assert.ok(/">Lower limit 50 °C<\/span>/.test(chart(rr.html())) && !rr.html().includes("Target"));
  // Fix round item 18: text alternative of the chart.
  rr = await mount({ ...base, "select.alarm_mode": "target", "sensor.cook_eta": "estimating" }, { history });
  assert.ok(chart(rr.html()).includes('<div class="chart" role="img" aria-label="Temperaturverlauf: 45,0\u00a0°C, Ziel 60 °C, Schätzung läuft">'), "chart aria-label");
  // Fix round item 13: the chart's right end is rounded to the minute, so a
  // render a few seconds later (timer tick) gives the same chart markup.
  const before = chart(rr.html());
  const realNow = Date.now;
  try {
    Date.now = () => Math.floor(realNow() / 60000) * 60000 + 5000;
    rr.card._render();
    const a1 = chart(rr.html());
    Date.now = () => Math.floor(realNow() / 60000) * 60000 + 55000;
    rr.card._html = null;
    rr.card._render();
    assert.equal(chart(rr.html()), a1, "no chart change within the minute");
  } finally {
    Date.now = realNow;
  }
  assert.ok(before.includes("Temperaturverlauf"));
  scenarios++;
}

// 22. Item 5: stepper -5/-1/+1/+5 with descriptive aria-labels; press-and-hold
//     repeats until pointerup / cancel / leave; the click after a press does
//     not step again; keyboard click steps once; the buttons are not rebuilt.
{
  const { card, html } = await mount(IDLE);
  const root = card.shadowRoot;
  card._onAction("food", "26");
  for (const l of ["Ziel −5 °C", "Ziel −1 °C", "Ziel +1 °C", "Ziel +5 °C"]) assert.ok(html().includes(`aria-label="${l}"`), l);
  card._onAction("mode", "range");
  assert.ok(html().includes('aria-label="Untergrenze −1 °C"') && html().includes('aria-label="Untergrenze +5 °C"'));
  assert.ok(/<button class="step[^"]*" data-action="target" data-value="5" data-repeat="1"/.test(html()));
  card._onAction("mode", "target");
  const plus = button(null, "target", 1, { repeat: true });
  plus.dataset.repeat = "1";
  const full = root.fullSets;
  // Fix round item 2: pointerdown only arms the hold; a tap steps on click.
  root.dispatch("pointerdown", evOn(plus));
  assert.equal(card._sel.target, 60, "no step on pointerdown");
  root.dispatch("pointerup", evOn(plus));
  root.dispatch("click", evOn(plus));
  assert.equal(card._sel.target, 61, "tap = one step, on click");
  assert.equal(card._say, "Ziel 61\u00a0°C", "live region text");
  // A pan starting on the button: pointercancel before REPEAT_DELAY, no
  // click -> nothing changes, also not later.
  root.dispatch("pointerdown", evOn(plus));
  root.dispatch("pointercancel", evOn(plus));
  await sleep(600);
  assert.equal(card._sel.target, 61, "pan changes nothing");
  // Same with the cancel arriving at the window (outside the card).
  root.dispatch("pointerdown", evOn(plus));
  winDispatch("pointercancel");
  await sleep(600);
  assert.equal(card._sel.target, 61, "pan (window cancel) changes nothing");
  // Hold: steps after the delay, then repeats; the trailing click is dropped.
  root.dispatch("pointerdown", evOn(plus));
  await sleep(400 + 110 * 3 + 60);
  const held = card._sel.target;
  assert.ok(held >= 64, `repeated while held (${held})`);
  root.dispatch("pointerup", evOn(plus));
  await sleep(250);
  assert.equal(card._sel.target, held, "stops on pointerup");
  root.dispatch("click", evOn(plus));
  assert.equal(card._sel.target, held, "click after a repeating hold does not step again");
  assert.equal(root.fullSets, full, "no full rebuild while stepping");
  assert.ok(html().includes(`<span class="val">${held} °C</span>`));
  // A hold released outside the card stops through the window listener.
  root.dispatch("pointerdown", evOn(plus));
  await sleep(450);
  const outside = card._sel.target;
  winDispatch("pointerup");
  await sleep(300);
  assert.equal(card._sel.target, outside, "window pointerup stops the repeat");
  await sleep(200);
  assert.equal(winCount("pointerup") + winCount("pointercancel") + winCount("blur"), 0, "window listeners removed");
  // Leaving the button before the delay: nothing.
  root.dispatch("pointerdown", evOn(plus));
  root.dispatch("pointerout", evOn(plus, { relatedTarget: { inRoot: true } }));
  await sleep(600);
  assert.equal(card._sel.target, outside);
  root.dispatch("pointerup", evOn(plus));
  await sleep(450);
  const base2 = card._sel.target;
  // Keyboard (click without pointerdown, detail 0) and +-5.
  root.dispatch("click", evOn(plus, { detail: 0 }));
  assert.equal(card._sel.target, base2 + 1);
  const minus5 = button(null, "target", -5);
  minus5.dataset.repeat = "1";
  root.dispatch("click", evOn(minus5));
  assert.equal(card._sel.target, base2 - 4);
  // English, deg F labels.
  const r = await mount(IDLE, { lang: "en", unit: "°F" });
  r.card._onAction("food", "26");
  assert.ok(r.html().includes('aria-label="Target −1 °F"') && r.html().includes('aria-label="Target +5 °F"'));
  r.card._onAction("mode", "low");
  assert.ok(r.html().includes('aria-label="Lower limit −1 °F"'));
  scenarios++;
}

// 23. Item 10a: visual editor (ha-form device selector, text fallback),
//     device_id config.
{
  assert.equal(typeof Card.getConfigElement, "function");
  const hass = makeHass(IDLE);
  const events = [];
  // Fallback without ha-form: a text field with the device of `entity`.
  let ed = Card.getConfigElement();
  ed.addEventListener("config-changed", (ev) => events.push(ev.detail.config));
  ed.setConfig({ type: "custom:inkbird-cook-card", entity: "sensor.grill_temp" });
  ed.hass = hass;
  assert.ok(ed.shadowRoot.innerHTML.includes('data-field="device_id" value="dev1"'));
  assert.ok(ed.shadowRoot.innerHTML.includes("Geräte-ID"));
  ed.shadowRoot.dispatch("change", { target: { dataset: { field: "device_id" }, value: " dev2 " } });
  assert.deepEqual(events.at(-1), { type: "custom:inkbird-cook-card", device_id: "dev2" }, "entity dropped");
  ed.shadowRoot.dispatch("change", { target: { dataset: { field: "device_id" }, value: "" } });
  assert.deepEqual(events.at(-1), { type: "custom:inkbird-cook-card" }, "empty = auto-detect");
  // With ha-form: device selector filtered to the integration.
  class FakeForm extends FakeHTMLElement {}
  registry.set("ha-form", FakeForm);
  ed = Card.getConfigElement();
  ed.addEventListener("config-changed", (ev) => events.push(ev.detail.config));
  ed.setConfig({ type: "custom:inkbird-cook-card", device_id: DEV });
  ed.hass = hass;
  const form = ed.shadowRoot.children[0];
  assert.ok(form instanceof FakeForm);
  assert.deepEqual(form.schema, [{ name: "device_id", selector: { device: { filter: { integration: "inkbird_thermometer" } } } }]);
  assert.deepEqual(form.data, { device_id: DEV });
  assert.equal(form.computeLabel(), "Thermometer");
  assert.ok(form.computeHelper().startsWith("Leer"));
  form.dispatchEvent({ type: "value-changed", detail: { value: { device_id: "dev9" } } });
  assert.deepEqual(events.at(-1), { type: "custom:inkbird-cook-card", device_id: "dev9" });
  registry.delete("ha-form");
  // The card with device_id: that device's entities and service target.
  const card = new Card();
  card.setConfig({ device_id: DEV });
  card.hass = makeHass(IDLE);
  await flush();
  assert.ok(card.shadowRoot.innerHTML.includes("21,4"));
  card._onAction("food", "8");
  await card._onAction("start");
  assert.deepEqual(card.hass.calls.at(-1).target, { device_id: DEV });
  scenarios++;
}

// 24. Item 10b: device timer, collapsed by default; duration stepper,
//     count down / count up / reset; live remaining / elapsed time.
{
  const timerIdle = {
    ...IDLE,
    "number.timer_duration": { state: "10", attributes: { min: 1, max: 1439, unit_of_measurement: "min" } },
    "button.start_countdown": "unknown",
    "button.start_count_up": "unknown",
    "button.reset_timer": "unknown",
    "sensor.timer_end": "unknown",
    "binary_sensor.timer_running": "off",
    "binary_sensor.timer_alarm": "off",
  };
  let r = await mount(timerIdle);
  assert.ok(r.html().includes('data-action="timer-toggle" aria-expanded="false"'));
  assert.ok(!r.html().includes("timer-countdown"), "collapsed: no controls");
  r.card._onAction("timer-toggle");
  let h = r.html();
  assert.ok(h.includes('aria-expanded="true"') && h.includes(">10\u00a0min<"));
  assert.ok(h.includes('<div class="label">Dauer</div>'), "duration stepper labelled");
  assert.ok(h.includes('aria-label="Dauer −1 min"') && h.includes('aria-label="Dauer +5 min"'));
  assert.ok(/data-action="timer-reset" disabled/.test(h), "reset disabled when idle");
  // Unchanged duration: press only.
  await r.card._onAction("timer-countdown");
  assert.deepEqual(r.hass.calls.at(-1), { domain: "button", service: "press", data: { entity_id: "button.grill_countdown" }, target: undefined });
  // Changed: set_value first, then the button.
  r.card._onAction("timer-dur", "5");
  r.card._onAction("timer-dur", "1");
  assert.ok(r.html().includes(">16\u00a0min<"));
  const n = r.hass.calls.length;
  await r.card._onAction("timer-count-up");
  assert.deepEqual(r.hass.calls.slice(n), [
    { domain: "number", service: "set_value", data: { entity_id: "number.grill_timer_duration", value: 16 }, target: undefined },
    { domain: "button", service: "press", data: { entity_id: "button.grill_count_up" }, target: undefined },
  ]);
  // Limits.
  for (let i = 0; i < 5; i++) r.card._onAction("timer-dur", "-5");
  assert.equal(r.card._timerMinutes(), 1);
  // set_value fails -> no press.
  r.hass.callService = async (d, s) => {
    if (d === "number") throw new Error("nope");
  };
  const m = r.hass.calls.length;
  await r.card._onAction("timer-countdown");
  assert.equal(r.hass.calls.length, m);
  assert.ok(r.html().includes('role="alert">nope<'));

  // Countdown running: remaining time from timer_end; ticks each second
  // only while connected.
  const now = Date.now();
  r = await mount({
    ...timerIdle,
    "binary_sensor.timer_running": "on",
    "sensor.timer_end": new Date(now + 90500).toISOString(),
  });
  assert.ok(/<span class="tv" role="timer">1:(30|29)<\/span>/.test(r.html()), "remaining shown while collapsed");
  r.card._onAction("timer-toggle");
  assert.ok(!/data-action="timer-reset" disabled/.test(r.html()));
  // Fix round item 7: running -> Reset only.
  assert.ok(!r.html().includes('data-action="timer-countdown"') && !r.html().includes('data-action="timer-count-up"'), "no start while running");
  assert.ok(!r.html().includes('data-action="timer-dur"') && !r.html().includes(">Dauer<"), "no duration stepper while running");
  await r.card._onAction("timer-reset");
  assert.deepEqual(r.hass.calls.at(-1).data, { entity_id: "button.grill_reset_timer" });
  assert.equal(r.card._tick, null, "no tick before connected");
  r.card.connectedCallback();
  assert.ok(r.card._tick, "ticks while running");
  r.card.disconnectedCallback();
  assert.equal(r.card._tick, null);
  // Count up: elapsed since timer_running turned on.
  r = await mount({
    ...timerIdle,
    "binary_sensor.timer_running": { state: "on", last_changed: new Date(now - 3725000).toISOString() },
  });
  assert.ok(/<span class="tv" role="timer">1:02:0[56]<\/span>/.test(r.html()), "elapsed h:mm:ss");
  // Alarm: "Abgelaufen" plus mute in the idle view.
  r = await mount({ ...timerIdle, "binary_sensor.timer_alarm": "on" });
  r.card._onAction("timer-toggle");
  assert.ok(r.html().includes('<span class="tv due" role="timer">Abgelaufen</span>'));
  assert.ok(r.html().includes('data-action="mute"'));
  // Fix round item 7: ringing -> only Reset and Mute, no start buttons, no stepper.
  h = r.html();
  assert.ok(!h.includes('data-action="timer-countdown"') && !h.includes('data-action="timer-count-up"'), "no start while ringing");
  assert.ok(!h.includes('data-action="timer-dur"'), "no duration stepper while ringing");
  assert.ok(/data-action="timer-reset">Zurücksetzen</.test(h), "reset enabled");
  // Running cook: timer in the left column, mute only once (actions).
  r = await mount({
    ...timerIdle,
    "binary_sensor.timer_alarm": "on",
    "sensor.cook_start": new Date(now - 600000).toISOString(),
    "sensor.cook_eta": "estimating",
    "select.alarm_mode": "target",
    "number.target_temperature": "54",
  });
  r.card._onAction("timer-toggle");
  h = r.html();
  assert.equal(h.split('data-action="mute"').length - 1, 1);
  assert.ok(h.indexOf('class="timer"') < h.indexOf('data-part="chart"'));
  // English; without the timer entities no timer section.
  r = await mount({ ...timerIdle, "binary_sensor.timer_alarm": "on" }, { lang: "en" });
  r.card._onAction("timer-toggle");
  assert.ok(r.html().includes(">Time&#39;s up<") && r.html().includes(">Reset<") && !r.html().includes(">Count down<"));
  r = await mount(timerIdle, { lang: "en" });
  r.card._onAction("timer-toggle");
  assert.ok(r.html().includes(">Count down<") && r.html().includes(">Count up<") && r.html().includes('<div class="label">Duration</div>'));
  r = await mount(IDLE, { omit: Object.keys(E).filter((k) => k.includes("timer") || k.includes("count")) });
  assert.ok(!r.html().includes('data-action="timer-toggle"'), "no timer without its entities");
  // Fix round item 7: without number.timer_duration no duration stepper.
  r = await mount(timerIdle, { omit: ["number.timer_duration"] });
  r.card._onAction("timer-toggle");
  assert.ok(r.html().includes('data-action="timer-countdown"') && !r.html().includes('data-action="timer-dur"'));
  // Fix round item 8: running value findable from a distance.
  const tvRule = Card.logic.STYLE.slice(Card.logic.STYLE.indexOf("\n  .timer .tv {")).split("}")[0];
  assert.ok(/font-size: 1\.8rem/.test(tvRule), "timer value 1.8rem");
  // Pure helper.
  assert.equal(Card.logic.durationText(59000), "0:59");
  assert.equal(Card.logic.durationText(3600000), "1:00:00");
  scenarios++;
}

// 25. Item 10c: custom food, lower limit only -> mode "low", no target, no
//     pre-alarm; the lower limit may go above the old target.
{
  const { card, hass, html } = await mount(IDLE);
  card._onAction("food", "26");
  assert.ok(html().includes('data-action="mode" data-value="low" aria-pressed="false"'));
  card._onAction("mode", "low");
  assert.ok(html().includes('data-value="low" aria-pressed="true"'));
  assert.ok(!html().includes('data-action="target"'), "no target stepper");
  assert.ok(!html().includes('data-action="pre"'), "no pre-alarm");
  assert.equal(card._sel.low, 50);
  for (let i = 0; i < 4; i++) card._onAction("low", "5");
  assert.equal(card._sel.low, 70, "above the target is fine in low-only mode");
  await card._onAction("start");
  assert.deepEqual(hass.calls.at(-1).data, { food_index: 26, low: 70, mode: "low", pre_alarm: "off" });
  // Back to range: the low limit is kept below the target.
  card._onAction("mode", "range");
  assert.ok(card._sel.low < card._sel.target);
  assert.equal(startPayload(card._sel, PRESETS).mode, "range");
  // deg F conversion.
  assert.deepEqual(startPayload({ food: 26, mode: "low", low: 122, target: 140, pre: 10, oven: "" }, PRESETS, "°F"), {
    food_index: 26,
    low: 50,
    mode: "low",
    pre_alarm: "off",
  });
  const r = await mount(IDLE, { lang: "en" });
  r.card._onAction("food", "26");
  assert.ok(r.html().includes(">Lower limit only<"));
  scenarios++;
}

// 26. Review fix round 1 (0.4.1): remaining items.
{
  const css = Card.logic.STYLE;
  const rule = (sel) => css.slice(css.indexOf(`\n  ${sel} {`)).split("}")[0];
  // Item 6: notes never break mid-phrase.
  assert.ok(rule(".eta .note").includes("white-space: nowrap"));
  // Item 11: the header meta wraps / truncates instead of running past the edge.
  assert.ok(!rule(".meta").includes("white-space: nowrap") && rule(".meta").includes("min-width: 0"));
  assert.ok(rule(".bats").includes("flex-wrap: wrap"));
  assert.ok(rule(".conn .txt").includes("text-overflow: ellipsis"));

  // Item 10: range -> upper value "Obergrenze" / "Upper limit" in the form.
  let r = await mount(IDLE);
  r.card._onAction("food", "26");
  r.card._onAction("mode", "range");
  let h = r.html();
  assert.ok(h.includes('<div class="label">Obergrenze</div>') && h.includes('aria-label="Obergrenze +1 °C"'));
  assert.ok(!h.includes('<div class="label">Ziel</div>'));
  r.card._onAction("target", "1");
  assert.ok(r.card._say.startsWith("Obergrenze "), "live region names the upper limit");
  r.card._onAction("mode", "target");
  assert.ok(r.html().includes('<div class="label">Ziel</div>'));
  r = await mount(IDLE, { lang: "en" });
  r.card._onAction("food", "26");
  r.card._onAction("mode", "range");
  assert.ok(r.html().includes('<div class="label">Upper limit</div>'));
  // ... and in the running view (no "Ziel" in range mode, also not with an
  // unknown upper value: item 15).
  const now = Date.now();
  const run = {
    ...IDLE,
    "sensor.temperature": { state: "45.0", last_updated: new Date(now).toISOString() },
    "sensor.cook_start": new Date(now - 20 * 60000).toISOString(),
    "sensor.cook_food": "custom",
    "sensor.cook_eta": "estimating",
    "select.alarm_mode": "range",
    "number.target_temperature": "60",
    "number.low_temperature": "50",
  };
  const history = [{ s: "20.0", lu: (now - 19 * 60000) / 1000 }];
  r = await mount(run, { history });
  assert.ok(r.html().includes("Bereich 50–60 °C") && !/>Ziel|Ziel /.test(r.html()));
  r = await mount({ ...run, "number.target_temperature": "unknown" }, { history });
  assert.ok(r.html().includes('<div class="sub">Untergrenze 50 °C</div>') && !/Ziel /.test(r.html()));

  // Item 18: aria-pressed on food tiles, doneness and pre-alarm chips.
  r = await mount(IDLE);
  r.card._onAction("food", "8");
  h = r.html();
  assert.ok(h.includes('data-action="food" data-value="8" aria-pressed="true"') && h.includes('data-action="food" data-value="0" aria-pressed="false"'));
  assert.ok(h.includes('data-action="doneness" data-value="5" aria-pressed="true"') && h.includes('data-action="doneness" data-value="2" aria-pressed="false"'));
  r.card._onAction("food", "26");
  assert.ok(r.html().includes('data-action="pre" data-value="0" aria-pressed="true"') && r.html().includes('data-action="pre" data-value="10" aria-pressed="false"'));
  // Live region: one frame-level node outside every part, text set by DOM.
  h = r.html();
  assert.equal(h.split('aria-live="polite"').length - 1, 1, "one live region");
  assert.ok(/<div class="sr" aria-live="polite" data-live><\/div><\/ha-card>/.test(h), "outside the parts, empty in the markup");
  assert.ok(Object.values(r.card._parts).every((m) => !m.includes("data-live")), "not inside a part");
  // ETA state changes are announced, the first state is not.
  r = await mount(run, { history });
  assert.equal(r.card._say, "", "first ETA state not announced");
  r.hass.states[E["sensor.cook_eta"]] = { entity_id: E["sensor.cook_eta"], state: "stall" };
  r.card.hass = { ...r.hass };
  assert.equal(r.card._say, "Plateau");

  // Item 14: a duplicate tap returns that call's own pending promise.
  r = await mount(IDLE);
  let release;
  r.hass.callService = (d, s, data) => {
    r.hass.calls.push({ d, s, data });
    return d === "number" ? new Promise((res) => (release = res)) : Promise.resolve();
  };
  const p1 = r.card._call("number", "set_value", { entity_id: "number.x", value: 1 });
  const p2 = r.card._call("button", "press", { entity_id: "button.y" });
  const p1b = r.card._call("number", "set_value", { entity_id: "number.x", value: 1 });
  assert.equal(p1b, p1, "own promise, not the queue tail");
  assert.notEqual(p1b, p2);
  await flush();
  release();
  assert.equal(await p1b, true);
  await p2;

  // Item 16: device_id wins over an `entity` of another device.
  const hass = makeHass(IDLE);
  hass.entities["sensor.foreign"] = { entity_id: "sensor.foreign", device_id: "dev2", platform: "inkbird_thermometer", translation_key: "temperature" };
  let found = findEntities(hass, { device_id: DEV, entity: "sensor.foreign" });
  assert.equal(found.deviceId, DEV);
  assert.equal(found.ids["sensor.temperature"], "sensor.grill_temp", "entity of another device ignored");
  found = findEntities(hass, { device_id: DEV, entity: "sensor.grill_temp" });
  assert.equal(found.ids["sensor.temperature"], "sensor.grill_temp");
  assert.equal(findEntities(hass, { entity: "sensor.foreign" }).ids["sensor.temperature"], "sensor.foreign", "entity alone still works");

  // Item 17: editor schema and label functions are created once.
  class FakeForm2 extends FakeHTMLElement {}
  registry.set("ha-form", FakeForm2);
  const ed = Card.getConfigElement();
  ed.setConfig({ type: "custom:inkbird-cook-card", device_id: DEV });
  ed.hass = makeHass(IDLE);
  const form = ed.shadowRoot.children[0];
  const [schema, label, helper, data] = [form.schema, form.computeLabel, form.computeHelper, form.data];
  ed.hass = makeHass(IDLE, { lang: "en" });
  assert.ok(form.schema === schema && form.computeLabel === label && form.computeHelper === helper && form.data === data, "same objects after a hass update");
  assert.ok(form.computeHelper().startsWith("Empty"), "texts follow the current language");
  registry.delete("ha-form");

  // Item 3: mouse down on Start, released outside the card (no click, no
  // pointerup in the card): the window listener ends the gesture, the next
  // hass update re-renders the Start part.
  r = await mount(IDLE);
  const root = r.card.shadowRoot;
  r.card._onAction("food", "8");
  const startBtn = button("start", "start");
  root.dispatch("pointerdown", evOn(startBtn));
  root.activeElement = startBtn;
  assert.ok(winCount("pointerup") === 1 && winCount("pointercancel") === 1, "window listeners for any pressed button");
  r.card._busy++;
  r.card._render();
  assert.ok(!/data-action="start" disabled/.test(r.html()), "kept while pressed");
  winDispatch("pointerup");
  await sleep(450);
  assert.equal(r.card._gestureEl, null, "gesture cleared");
  assert.equal(winCount("pointerup"), 0);
  r.card.hass = { ...r.hass };
  assert.ok(/data-action="start" disabled/.test(r.html()), "start part re-rendered after the release outside");
  r.card._busy--;
  r.card.hass = { ...r.hass };
  assert.ok(!/data-action="start" disabled/.test(r.html()));
  // pointercancel at the window clears it at once.
  root.dispatch("pointerdown", evOn(startBtn));
  winDispatch("pointercancel");
  assert.equal(r.card._gestureEl, null);
  assert.equal(winCount("pointercancel"), 0);
  scenarios++;
}

// 8. Design rules: theme colours only, no confirmation dialogs, 44 px targets.
{
  const src = readFileSync(CARD_FILE, "utf8");
  assert.ok(!/#[0-9a-fA-F]{3,8}\b/.test(src.replace(/&#39;/g, "")), "no hex colours");
  assert.ok(!/\brgba?\(|\bhsla?\(/.test(src), "no rgb()/hsl() colours");
  assert.ok(!/\bconfirm\(|confirmation/.test(src.replace(/^ \*.*$/gm, "")), "no confirmation");
  const css = Card.logic.STYLE;
  for (const sel of [".tile, .chip, .step, .toggle", ".primary", ".secondary", ".alarm", ".finish", ".timer-toggle"]) {
    const rule = css.slice(css.indexOf(`${sel} {`));
    const h = Number(/min-height: (\d+)px/.exec(rule.slice(0, rule.indexOf("}")))[1]);
    assert.ok(h >= 44, `${sel} min-height ${h}`);
  }
  scenarios++;
}

console.log(`${scenarios} scenarios OK`);
