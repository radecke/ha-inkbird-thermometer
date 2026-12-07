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
  // Parts may hold parts (the stepper value inside the block that folds): the
  // part's content ends at its own closing tag.
  querySelector(sel) {
    const m = /^ib-part\[data-part="([^"]+)"\]$/.exec(sel);
    if (!m) return null;
    const key = m[1];
    const root = this;
    const span = () => {
      const open = `<ib-part data-part="${key}">`;
      const from = root._html.indexOf(open);
      if (from < 0) return null;
      const start = from + open.length;
      let depth = 1;
      let i = start;
      for (;;) {
        const nextOpen = root._html.indexOf("<ib-part ", i);
        const nextClose = root._html.indexOf("</ib-part>", i);
        if (nextClose < 0) return null;
        if (nextOpen >= 0 && nextOpen < nextClose) {
          depth++;
          i = nextOpen + 9;
        } else if (--depth === 0) return [start, nextClose];
        else i = nextClose + 10;
      }
    };
    if (!span()) return null;
    return {
      get innerHTML() {
        const [a, b] = span();
        return root._html.slice(a, b);
      },
      set innerHTML(v) {
        root._removing(key);
        const [a, b] = span();
        root._html = root._html.slice(0, a) + v + root._html.slice(b);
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
// CARD_PATH: run the scenarios against another card file (e.g. an older version).
const CARD_FILE = process.env.CARD_PATH || path.join(here, "../custom_components/inkbird_thermometer/www/inkbird-cook-card.js");
await import(CARD_FILE);
const Card = customElements.get("inkbird-cook-card");
const { preAlarmKey } = Card.logic;
const { startPayload, remainingMinutes, historyPoints, curveGeometry, findEntities, ovenInput, etaView, localeOf, DOMAIN } = Card.logic;
const { unitOf, fmt, clock, remainingText } = Card.logic;
assert.equal(DOMAIN, "inkbird_thermometer");

let scenarios = 0;

// Preset table exactly as presets.as_dict() sends it (generated from the Python
// code; tests/test_card.py keeps the file in step). Foods are found by their
// `index` field: the list has no entry 8 (retired steak), so position != index from 9 on.
const PRESETS = JSON.parse(readFileSync(path.join(here, "fixtures/presets.json"), "utf8"));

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
  "number.pre_alarm": "number.grill_pre_alarm",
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
function makeHass(states, { history = [], etaHistory = [], omit = [], lang = "de", unit = "°C", locale = {} } = {}) {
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
    connection: {
      // The integration's recent starts: the list at once, then pushes.
      subscribeMessage: async (cb, msg) => {
        hass.ws.push(msg);
        hass.pushRecent = (list) => cb({ entry_id: "e", recent: list });
        cb({ entry_id: "e", recent: hass.recent || [] });
        return () => hass.ws.push({ unsubscribed: true });
      },
    },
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
      if (msg.type === "inkbird_thermometer/session") return { entry_id: "e", session: { start_temperature: 20.0 }, ...(hass.custom === undefined ? {} : { custom: hass.custom }) };
      if (msg.type === "history/history_during_period") return { [E["sensor.temperature"]]: history, [E["sensor.cook_eta"]]: etaHistory };
      throw new Error(`unexpected ${msg.type}`);
    },
  };
  return hass;
}

const flush = () => new Promise((r) => setTimeout(r, 0));

// Text of markup: rolling values as their text, other tags dropped.
const plain = (h) =>
  h
    .replace(/<span class="roll" data-roll="([^"]*)"[^>]*><span class="sr">[^<]*<\/span><span class="rc" aria-hidden="true">(?:<span class="d"><span class="g">\d<\/span><\/span>|<span class="s">[^<]*<\/span>)*<\/span><\/span>/g, "$1")
    .replace(/<[^>]*>/g, "");

// Rolling value (data-roll) of the tile named `label`, and its small lead word
// and note line (crossfading texts, data-fade).
const rolled = (h, label) => {
  const m = new RegExp(`class="dl">${label}</div>[\\s\\S]*?data-roll="([^"]*)"`).exec(h);
  return m ? m[1] : null;
};
const leadOf = (h, label) => {
  const m = new RegExp(`class="dl">${label}</div><div class="lead"><span data-fade="([^"]*)"`).exec(h);
  return m ? m[1] : null;
};
const noteOf = (h, label) => {
  const m = new RegExp(`class="dl">${label}</div>[\\s\\S]*?<div class="note[^"]*"[^>]*><span data-fade="([^"]*)"`).exec(h);
  return m ? m[1] : null;
};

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

// 2. Idle -> pick a food of the list -> start: the food's default level is
//    preselected, the Start button names what it sends; the payload is the
//    food's key and the level's key (the integration takes the temperature and
//    the carry-over pre-alarm); a food with one target sends the food alone.
{
  const { card, hass, html } = await mount(IDLE);
  assert.ok(html().includes('data-roll="21,4"'), "temperature, German decimal comma");
  assert.ok(html().includes("Verbunden"));
  assert.ok(html().includes("Fühler 80 %") && html().includes("Station 100 %"));
  assert.ok(/data-action="start" disabled/.test(html()), "start disabled without a food");
  assert.ok(html().includes("Gargut wählen") && html().includes("dann hier starten"), "reason: no food");
  card._onAction("food", "beef_steak");
  assert.equal(card._sel.doneness, "medium", "the default level is preselected");
  assert.ok(!/data-action="start" disabled/.test(html()), "start enabled");
  for (const [label, c] of [["rare", 44], ["medium rare", 48], ["medium", 55], ["well done", 60]]) {
    assert.ok(html().includes(`>${c}\u00a0°C</span><span class="lb"><span class="l1">${label}</span>`), label);
  }
  card._onAction("doneness", "medium_rare");
  assert.ok(html().includes('class="seg sel" data-action="doneness" data-value="medium_rare"'));
  assert.ok(html().includes("Rindersteak · medium rare · 48\u00a0°C") && html().includes("ohne Garraum"), "summary with the short name and the oven line");
  await card._onAction("start");
  assert.deepEqual(hass.calls.at(-1), {
    domain: "inkbird_thermometer",
    service: "start_cook",
    data: { food: "beef_steak", doneness_level: "medium_rare" },
    target: { device_id: DEV },
  });
  // Brisket: one target (85 deg C), no level row; the food alone is sent.
  card._onAction("food", "brisket");
  assert.equal(card._sel.doneness, null);
  assert.ok(html().includes('class="single"') && html().includes("85\u00a0°C") && !html().includes('class="scale"'), "one target as a calm row");
  await card._onAction("start");
  assert.deepEqual(hass.calls.at(-1).data, { food: "brisket" });
  scenarios++;
}

// 3. Custom mode: stepper, lower limit -> range payload; the pre-alarm
//    exists with a target alone (locked and sent off in range, as in the app).
{
  const { card, hass, html } = await mount(IDLE);
  card._onAction("food", "custom");
  assert.equal(card._ui.cat, "custom");
  assert.ok(html().includes("60\u00a0°C"));
  card._onAction("target", "1");
  card._onAction("target", "1");
  card._onAction("pre-toggle");
  assert.equal(card._sel.pre, 5, "switched on: 5 deg C before the target");
  card._onAction("pre", "5");
  assert.equal(card._sel.pre, 10);
  assert.ok(html().includes('data-action="pre" data-value="5"'), "pre-alarm stepper in target mode");
  card._onAction("mode", "range");
  assert.equal(card._sel.low, 52);
  assert.ok(!html().includes('data-action="pre" data-value="5"'), "no pre-alarm stepper in range mode");
  assert.ok(/data-action="pre-toggle" disabled/.test(html()), "pre-alarm switch locked");
  assert.ok(html().includes("nur im Modus Ziel"), "reason");
  card._onAction("low", "-1");
  await card._onAction("start");
  assert.deepEqual(hass.calls.at(-1).data, { food: "custom", target: 62, mode: "range", pre_alarm: 0, low: 51 });
  // Lower limit stays below the target; the target cannot go under it.
  for (let i = 0; i < 20; i++) card._onAction("low", "1");
  assert.equal(card._sel.low, 61);
  card._onAction("target", "-1");
  assert.equal(card._sel.target, 62);
  // Back to target mode: the pre-alarm value is still there.
  card._onAction("mode", "target");
  assert.equal(card._sel.pre, 10);
  await card._onAction("start");
  assert.deepEqual(hass.calls.at(-1).data, { food: "custom", target: 62, mode: "target", pre_alarm: 10 });
  // Switched off: 0.
  card._onAction("pre-toggle");
  assert.deepEqual(startPayload(card._sel, PRESETS), { food: "custom", target: 62, mode: "target", pre_alarm: 0 });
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
    "sensor.cook_food": "beef_steak",
    "sensor.cook_doneness": "medium",
    "number.target_temperature": "55",
    "select.alarm_mode": "target",
  };
  const { card, hass, html } = await mount(states, { history, omit: OLD });
  const hist = hass.ws.find((m) => m.type === "history/history_during_period");
  assert.deepEqual(hist.entity_ids, ["sensor.grill_temp"]);
  assert.equal(hist.start_time, new Date(Date.parse(startIso)).toISOString());
  assert.ok(hass.ws.some((m) => m.type === "inkbird_thermometer/session" && m.device_id === DEV));
  const h = html();
  assert.ok(h.includes(">Rindersteak<"), "food name");
  assert.ok(h.includes("<span>medium · Ziel 55 °C</span>"), "doneness and target");
  assert.ok(h.includes("transform:scaleX(0.563)"), "bar scale");
  assert.ok(h.includes('<span class="pct"><span class="roll" data-roll="56 %">'), "percent");
  assert.ok(h.includes("<span>20 °C</span>"), "start temperature from the session");
  assert.equal(rolled(h, "Noch"), "23\u00a0min", `remaining minutes`);
  const hhmm = new Date(Date.parse(finishIso)).toLocaleTimeString("de-DE", { hour: "2-digit", minute: "2-digit" });
  assert.equal(rolled(h, "Fertig"), hhmm, "finish time");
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
  assert.ok(rolled(html(), "Fertig") === "—" && rolled(html(), "Noch") === "—");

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
    "sensor.cook_food": "beef_steak",
    "number.target_temperature": "55",
    "select.alarm_mode": "target",
    "number.oven_temperature": "unknown",
  };
  const noch = (h) => rolled(h, "Noch");
  const fertig = (h) => rolled(h, "Fertig");

  // estimating: no time, even if a stale finish were present.
  let r = await mount({ ...base, "sensor.cook_eta": "estimating", "sensor.cook_finish": finishIso });
  assert.equal(noch(r.html()), "Schätzung läuft");
  assert.equal(noteOf(r.html(), "Noch"), "(ab +6\u00a0°C)", "rise in the small note line");
  assert.equal(fertig(r.html()), "—");
  assert.ok(!r.html().includes('hint"'));

  // stall: label plus hint.
  r = await mount({ ...base, "sensor.cook_eta": "stall" });
  assert.equal(noch(r.html()), "Plateau");
  assert.equal(noteOf(r.html(), "Noch"), "Kerntemperatur steht, dauert länger", "hint without the repeated word");
  assert.ok(r.html().includes('<div class="note two hint">'), "the hint may wrap");
  r = await mount({ ...base, "sensor.cook_eta": "stall" }, { lang: "en" });
  assert.equal(rolled(r.html(), "Remaining"), "Stall");
  assert.equal(noteOf(r.html(), "Remaining"), "Core temperature plateau, takes longer");
  r = await mount({ ...base, "sensor.cook_eta": "estimating" }, { lang: "en" });
  assert.equal(rolled(r.html(), "Remaining"), "Estimating");
  assert.equal(noteOf(r.html(), "Remaining"), "(after +6\u00a0°C rise)");

  // estimate, line: time as before, no marker.
  r = await mount({ ...base, "sensor.cook_eta": { state: "estimate", attributes: { method: "line" } }, "sensor.cook_finish": finishIso });
  assert.equal(noch(r.html()), "23\u00a0min");
  assert.equal(fertig(r.html()), hhmm);
  assert.ok(!r.html().includes("(mit Garraum)"));
  // Review S2: the note line is kept (empty) so a switch to "(Kurve)"
  // does not move the chart.
  assert.equal(noteOf(r.html(), "Noch"), "", "reserved note line");
  assert.ok(r.html().includes('<div class="note two" aria-hidden="true"><span data-fade="">'), "kept, hidden from assistive technology");

  // estimate, newton: small oven marker (it follows the oven switch: with no
  // oven value the note is not shown).
  const withOven = { ...base, "number.oven_temperature": "160" };
  r = await mount({ ...withOven, "sensor.cook_eta": { state: "estimate", attributes: { method: "newton" } }, "sensor.cook_finish": finishIso });
  assert.equal(noteOf(r.html(), "Noch"), "(mit Garraum)", "oven note on its own line");
  r = await mount({ ...base, "sensor.cook_eta": { state: "estimate", attributes: { method: "newton" } }, "sensor.cook_finish": finishIso });
  assert.equal(noteOf(r.html(), "Noch"), "", "oven switched off: no oven note");
  r = await mount({ ...withOven, "sensor.cook_eta": { state: "estimate", attributes: { method: "newton" } }, "sensor.cook_finish": finishIso }, { lang: "en" });
  assert.equal(noteOf(r.html(), "Remaining"), "(oven-based)");

  // done (sticky): "fertig · HH:MM" from reached_at; without it "fertig".
  const status = (h) => plain(/Status<\/div>[\s\S]*?<div class="v">(.*?)<\/div><div class="note/.exec(h)[1]);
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
  // Start form: a switch and, when on, a stepper (default 160 deg C, then
  // the oven of the newest recent start); off = omitted.
  const { card, hass, html } = await mount(IDLE);
  card._onAction("food", "beef_steak");
  card._onAction("doneness", "medium");
  assert.ok(html().includes('data-action="oven-toggle"') && html().includes('aria-checked="false"'), "oven switch, off");
  assert.ok(html().includes('<div class="ocoll">') && !html().includes('<div class="ocoll open">'), "stepper folded while off");
  await card._onAction("start");
  assert.deepEqual(hass.calls.at(-1).data, { food: "beef_steak", doneness_level: "medium" });
  card._onAction("oven-toggle");
  assert.equal(card._sel.oven, "160", "default 160 deg C");
  assert.ok(html().includes('aria-checked="true"') && html().includes('<div class="ocoll open">') && html().includes("160\u00a0°C"));
  for (const d of ["-10", "-5", "5", "10"]) assert.ok(html().includes(`data-action="oven-step" data-value="${d}" data-repeat="1"`), d);
  card._onAction("oven-step", "10");
  card._onAction("oven-step", "-5");
  assert.equal(card._sel.oven, "165");
  await card._onAction("start");
  assert.deepEqual(hass.calls.at(-1).data, { food: "beef_steak", doneness_level: "medium", oven_temperature: 165 });
  assert.ok(html().includes("Garraum 165\u00a0°C"), "summary names the oven");
  // Limits 30..300; off again -> start without the field.
  for (let i = 0; i < 40; i++) card._onAction("oven-step", "10");
  assert.equal(card._sel.oven, "300");
  for (let i = 0; i < 40; i++) card._onAction("oven-step", "-10");
  assert.equal(card._sel.oven, "30");
  card._onAction("oven-toggle");
  await card._onAction("start");
  assert.ok(!("oven_temperature" in hass.calls.at(-1).data));
  // Custom food carries it too.
  card._onAction("food", "custom");
  card._onAction("oven-toggle");
  assert.equal(startPayload(card._sel, PRESETS).oven_temperature, 160);
  // Older backend: no oven control.
  const old = await mount(IDLE, { omit: ["number.oven_temperature"] });
  old.card._onAction("food", "beef_steak");
  assert.ok(!old.html().includes("oven-toggle"));
  // In deg F: 160 deg C is 320 deg F, limits 86..572.
  const f = await mount(IDLE, { unit: "°F" });
  f.card._onAction("food", "beef_steak");
  f.card._onAction("oven-toggle");
  assert.equal(f.card._sel.oven, "320");
  for (let i = 0; i < 80; i++) f.card._onAction("oven-step", "10");
  assert.equal(f.card._sel.oven, "572");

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
  // The oven of a running cook: a switch (default value when it goes on, "not
  // set" when it goes off) and a stepper that folds with it.
  let r = await mount({ ...running, "number.oven_temperature": "unknown" });
  assert.ok(r.html().includes('data-action="oven-run-toggle"') && r.html().includes('aria-checked="false"'), "switch, off");
  assert.ok(r.html().includes('<div class="ocoll">') && !r.html().includes('<div class="ocoll open">'), "stepper folded");
  for (const d of ["-10", "-5", "5", "10"]) assert.ok(r.html().includes(`data-action="oven-run-step" data-value="${d}" data-repeat="1"`), d);
  assert.ok(!r.html().includes('data-field="oven-run"'), "no number field any more");
  await r.card._onAction("oven-run-toggle");
  assert.deepEqual(r.hass.calls.at(-1), { domain: "number", service: "set_value", data: { entity_id: "number.grill_oven", value: 160 }, target: undefined });
  assert.ok(r.html().includes('aria-checked="true"') && r.html().includes('<div class="ocoll open">') && r.html().includes("160\u00a0°C"), "on at once, value shown");
  await r.card._onAction("oven-run-step", "10");
  assert.equal(r.hass.calls.at(-1).data.value, 170, "steps from the value just sent");
  await r.card._onAction("oven-run-step", "-5");
  assert.equal(r.hass.calls.at(-1).data.value, 165);
  await r.card._onAction("oven-run-toggle");
  assert.deepEqual(r.hass.calls.at(-1).data, { entity_id: "number.grill_oven", value: 0 }, "off sends the minimum / 0");
  assert.ok(r.html().includes('aria-checked="false"'));

  r = await mount({ ...running, "number.oven_temperature": "160.0" });
  assert.ok(r.html().includes('aria-checked="true"') && r.html().includes('<div class="ocoll open">') && r.html().includes('<span class="nval">160\u00a0°C</span>'));
  await r.card._onAction("oven-run-step", "-10");
  assert.equal(r.hass.calls.at(-1).data.value, 150);
  const k = r.hass.calls.length;
  for (let i = 0; i < 40; i++) await r.card._onAction("oven-run-step", "10");
  assert.equal(r.hass.calls.at(-1).data.value, 300, "upper limit");
  assert.ok(r.hass.calls.length > k);
  // a failed call drops the value just sent: the entity's shows again
  r.hass.callService = async () => {
    throw new Error("nope");
  };
  await r.card._onAction("oven-run-step", "-10");
  assert.ok(r.html().includes('<span class="nval">160\u00a0°C</span>'), "after an error the entity's value");

  // 0 counts as not set; unavailable or missing -> no control.
  r = await mount({ ...running, "number.oven_temperature": "0" });
  assert.ok(r.html().includes('aria-checked="false"'));
  r = await mount({ ...running, "number.oven_temperature": "unavailable" });
  assert.ok(!r.html().includes("oven-run-toggle"));
  r = await mount(running, { omit: ["number.oven_temperature"] });
  assert.ok(!r.html().includes("oven-run-toggle"));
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

// 6. Disconnected while a cook runs: the layout stays (the values are empty
//    blocks of their size, never the last value), the buttons are locked, the
//    session food still shows.
{
  const { html } = await mount({
    ...IDLE,
    "sensor.temperature": "unavailable",
    "sensor.probe_battery": "unavailable",
    "sensor.cook_start": "2026-11-22T17:00:00+00:00",
    "sensor.cook_food": "brisket",
  });
  const h = html();
  assert.ok(h.includes("Getrennt") && h.includes('class="off"'));
  assert.ok(h.includes('class="food">Rinderbrust<'));
  assert.ok(!/<button(?![^>]*disabled)/.test(h), "every button locked while disconnected");
  assert.ok(!h.includes("Fühler"), "no battery values");
  assert.ok(h.includes('class="dl">Fertig</div>') && h.includes('<span class="ph"></span>'), "the values row keeps its place as empty blocks");
  assert.ok(h.includes('<div class="chart" aria-hidden="true"><span class="empty">'), "empty chart area");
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
  assert.ok(g.line.startsWith("M0.00,"));
  assert.ok(g.hi >= 60 && g.lo <= 20);
  assert.ok(g.goalY >= 0 && g.goalY < 200);
  assert.equal(curveGeometry([], 0, 1, 5), null);
  assert.equal(startPayload({ food: "veal_steak", doneness: "rare" }, PRESETS), null, "veal steak has no rare level");
  scenarios++;
}

// 9. A stepper button held or focused is not replaced by an unrelated update;
//    the values still update (the temperature, the stepper's value part, which
//    sits inside the block that folds).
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
  const ovenPart = () => root.querySelector('ib-part[data-part="oven"]').innerHTML;
  const press = { tagName: "BUTTON", part: "oven", inRoot: true, dataset: { action: "oven-run-step", value: "10", repeat: "1" } };
  r.card._gestureEl = press;
  root.activeElement = press;
  const full = root.fullSets;
  const before = ovenPart();
  const set = (patch) => {
    r.hass.states = { ...r.hass.states, ...patch };
    r.card.hass = { ...r.hass };
  };
  // Live temperature while the finger is down: patched in place, no rebuild.
  set({ "sensor.grill_temp": { state: "45.3", last_updated: new Date().toISOString() } });
  assert.ok(r.html().includes('data-roll="45,3"'), "temperature updates while a button is held");
  assert.equal(root.fullSets, full, "no full rebuild while a button is held");
  assert.ok(root.partSets["head-temp"] >= 1);
  // A step while it is held: the value part updates, the block stays.
  await r.card._onAction("oven-run-step", "10");
  assert.equal(ovenPart(), before.replace("160\u00a0°C", "170\u00a0°C"), "only the value part changed");
  assert.ok(!root.partSets.oven, "the held button's block is never written");
  assert.ok(root.partSets["oven-run-val"] >= 1, "the value part is");
  // Focus moves on, the gesture ends: the block catches up.
  r.card._gestureEl = null;
  root.activeElement = null;
  r.card._render();
  await flush();
  assert.ok(ovenPart().includes("170\u00a0°C"));
  assert.equal(root.fullSets, full);
  scenarios++;
}

// 10. Oven steps in quick succession: the shown value follows at once, the
//     calls go out in order and none is dropped; backend errors are shown.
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
  const resolvers = [];
  r.hass.callService = (domain, service, data, target) => {
    r.hass.calls.push({ domain, service, data, target });
    return new Promise((res) => resolvers.push(res));
  };
  const one = r.card._onAction("oven-run-step", "10");
  const two = r.card._onAction("oven-run-step", "10");
  await flush();
  assert.ok(r.html().includes('<span class="nval">180\u00a0°C</span>'), "shown at once, not waiting for the entity");
  assert.equal(r.hass.calls.length, 1, "second call waits for the first");
  assert.ok(!/data-action="(finish|oven-run-step)"[^>]*disabled/.test(r.html()), "buttons stay tappable while busy");
  resolvers.shift()();
  await flush();
  await flush();
  resolvers.shift()();
  await one;
  await two;
  assert.deepEqual(r.hass.calls.map((c) => c.data.value), [170, 180], "no step dropped");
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
  assert.ok(r.html().includes('data-roll="21.4"') && r.html().includes("Connected") && r.html().includes("Probe 80 %"));
  assert.ok(r.html().includes('lang="en"'));
  // English: the group, its tiles, the groups in the rail.
  r.card._onAction("cat", "ente");
  for (const name of ["Duck breast", "Duck legs", "Whole duck", "Goose breast", "Whole goose"]) assert.ok(r.html().includes(`<span class="tn">${name}</span>`), name);
  assert.ok(r.html().includes("Beef &amp; Veal") && r.html().includes("Duck &amp; Goose") && r.html().includes("Fish &amp; Seafood") && r.html().includes(">Custom temperature<"));
  r.card._onAction("cat", "rind");
  store.data.clear(); // earlier scenarios remembered a doneness
  r.card._onAction("food", "beef_steak");
  assert.ok(r.html().includes('<span class="rn1">medium</span><span class="rn2"></span>'), "the default level, named in English");
  r.card._onAction("doneness", "medium_rare");
  assert.ok(r.html().includes('<span class="rn1">medium rare</span><span class="rn2"></span>'));
  assert.ok(r.html().includes("Beef steak · medium rare · 48"), "start summary in English");

  // English, deg F: live temperature as HA delivers it, presets from deg F.
  r = await mount({ ...IDLE, "sensor.temperature": "70.5" }, { lang: "en", unit: "°F" });
  assert.ok(r.html().includes('data-roll="70.5"'));
  r.card._onAction("food", "beef_steak");
  for (const [label, f] of [["rare", 111], ["medium rare", 118], ["medium", 131], ["well done", 140]]) {
    assert.ok(r.html().includes(`>${f}\u00a0°F</span><span class="lb"><span class="l1">${label}</span>`), label);
  }
  r.card._onAction("doneness", "medium");
  await r.card._onAction("start");
  assert.deepEqual(r.hass.calls.at(-1).data, { food: "beef_steak", doneness_level: "medium" }, "preset start unchanged");
  // Oven in deg F: default 320 F; 350 F -> 177 C.
  r.card._onAction("oven-toggle");
  assert.equal(r.card._sel.oven, "320");
  for (let i = 0; i < 6; i++) r.card._onAction("oven-step", "5");
  assert.equal(r.card._sel.oven, "350");
  await r.card._onAction("start");
  assert.equal(r.hass.calls.at(-1).data.oven_temperature, 177);
  // Custom in deg F: 140 F default; 141 F -> 60.6 C; range low 123 F -> 50.6 C.
  r.card._onAction("oven-toggle");
  r.card._onAction("food", "custom");
  assert.ok(r.html().includes("140\u00a0°F"));
  r.card._onAction("target", "1");
  r.card._onAction("pre-toggle");
  assert.equal(r.card._sel.pre, 9, "9 deg F = 5 deg C");
  assert.equal(startPayload(r.card._sel, PRESETS, "°F").pre_alarm, 5, "sent as whole deg C");
  r.card._onAction("pre", "1");
  assert.equal(startPayload(r.card._sel, PRESETS, "°F").pre_alarm, 6, "10 deg F = 6 deg C");
  r.card._onAction("mode", "range");
  await r.card._onAction("start");
  assert.deepEqual(r.hass.calls.at(-1).data, { food: "custom", target: 60.6, mode: "range", pre_alarm: 0, low: 50.6 });

  // Running, deg F + English: entity values shown as-is, session start
  // (deg C) converted, oven set_value in deg F unchanged.
  const now = Date.now();
  r = await mount(
    {
      ...IDLE,
      "sensor.temperature": { state: "102.4", last_updated: new Date(now).toISOString() },
      "sensor.cook_start": new Date(now - 20 * 60000).toISOString(),
      "sensor.cook_progress": "50",
      "sensor.cook_food": "beef_steak",
      "sensor.cook_doneness": "medium",
      "number.target_temperature": "131",
      "select.alarm_mode": "target",
      "sensor.cook_eta": "estimating",
      "number.oven_temperature": "350",
    },
    { lang: "en", unit: "°F" }
  );
  const h = r.html();
  assert.ok(h.includes('data-roll="102.4"') && h.includes(">Beef steak<"));
  assert.ok(h.includes("<span>medium · Target 131 °F</span>"));
  assert.ok(h.includes("<span>68 °F</span>"), "start 20 C -> 68 F");
  assert.equal(noteOf(h, "Remaining"), "(after +11\u00a0°F rise)");
  assert.ok(h.includes(">Finish cook<"));
  assert.ok(/<span class="mark[^"]*" style="top:[\d.]+%">Target 131 °F<\/span>/.test(h), "goal line labelled in deg F");
  assert.ok(h.includes('<span class="nval">350\u00a0°F</span>'), "oven in its unit");
  await r.card._onAction("oven-run-step", "10");
  assert.deepEqual(r.hass.calls.at(-1).data, { entity_id: "number.grill_oven", value: 360 }, "set_value in the HA unit");
  for (let i = 0; i < 40; i++) await r.card._onAction("oven-run-step", "-10");
  assert.equal(r.hass.calls.at(-1).data.value, 86, "not below 86 F");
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
  assert.ok(r.html().includes('aria-checked="true"'));
  await r.card._onAction("oven-run-toggle");
  assert.deepEqual(r.hass.calls.at(-1).data, { entity_id: "number.grill_oven", value: 32 }, "Off sends min");
  r = await mount({ ...running, "number.oven_temperature": ovenF("32") }, { lang: "en", unit: "°F" });
  assert.ok(r.html().includes('aria-checked="false"'), "min = not set");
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
  assert.ok(r.html().includes('data-roll="70.5"'), "live temp in the sensor unit");
  r.card._onAction("food", "beef_steak");
  assert.ok(r.html().includes(">55\u00a0°C</span>"), "doneness in the target unit");
  r.card._onAction("oven-toggle");
  assert.ok(r.html().includes("320\u00a0°F"), "oven in the oven unit");
  r.card._onAction("doneness", "medium");
  for (let i = 0; i < 6; i++) r.card._onAction("oven-step", "5");
  await r.card._onAction("start");
  assert.equal(r.hass.calls.at(-1).data.oven_temperature, 177, "350 F -> 177 C");
  r.card._onAction("oven-toggle");
  r.card._onAction("food", "custom");
  assert.ok(r.html().includes("60\u00a0°C"));
  r.card._onAction("target", "1");
  await r.card._onAction("start");
  assert.equal(r.hass.calls.at(-1).data.target, 61, "target in deg C stays deg C");
  // Unit system deg F, entities deg C: custom form in deg C.
  r = await mount(
    { ...IDLE, "number.oven_temperature": C("unknown"), "number.target_temperature": C("unknown") },
    { lang: "en", unit: "°F" }
  );
  r.card._onAction("food", "custom");
  assert.ok(r.html().includes("60\u00a0°C"));
  r.card._onAction("oven-toggle");
  for (let i = 0; i < 4; i++) r.card._onAction("oven-step", "5");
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
  assert.ok(h.includes('<span class="nval">350\u00a0°F</span>'));
  await r.card._onAction("oven-run-step", "5");
  assert.equal(r.hass.calls.at(-1).data.value, 355);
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
  assert.ok(r.html().includes('data-roll="21.4"') && r.html().includes("Fühler"));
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
  tap(root, button("foods", "food", "beef_steak"));
  await flush();
  tap(root, button("pick", "doneness", "medium_rare"));
  await flush();
  assert.ok(!/data-action="start" disabled/.test(html()), "start enabled after food + doneness");
  tap(root, button("start", "start"));
  await flush();
  await flush();
  assert.deepEqual(hass.calls.at(-1), {
    domain: "inkbird_thermometer",
    service: "start_cook",
    data: { food: "beef_steak", doneness_level: "medium_rare" },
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

// 20. Item 3: last level per food in localStorage; the food's default level
//     otherwise; works without storage.
{
  store.data.clear();
  store.broken = false;
  const { card, hass } = await mount(IDLE);
  card._onAction("food", "beef_steak");
  assert.equal(card._sel.doneness, "medium", "the default level without a remembered one");
  // Picking alone stores nothing (fix round item 12: only on Start).
  card._onAction("doneness", "rare");
  assert.equal(store.data.has("inkbird-cook-card.doneness"), false, "not stored on pick");
  card._onAction("food", "veal_steak");
  assert.equal(card._sel.doneness, "medium", "other food: its own default");
  card._onAction("food", "beef_steak");
  assert.equal(card._sel.doneness, "medium", "a pick without start is not remembered");
  card._onAction("doneness", "medium_rare");
  await card._onAction("start");
  assert.deepEqual(JSON.parse(store.data.get("inkbird-cook-card.doneness")), { beef_steak: "medium_rare" });
  card._onAction("food", "veal_steak");
  card._onAction("food", "beef_steak");
  assert.equal(card._sel.doneness, "medium_rare", "remembered after start");
  // Start remembers (veal: well done); a new card instance reads it back.
  card._onAction("food", "veal_steak");
  card._onAction("doneness", "well_done");
  await card._onAction("start");
  assert.equal(hass.calls.at(-1).data.doneness_level, "well_done");
  const r2 = await mount(IDLE);
  r2.card._onAction("food", "veal_steak");
  assert.equal(r2.card._sel.doneness, "well_done");
  r2.card._onAction("food", "beef_steak");
  assert.equal(r2.card._sel.doneness, "medium_rare");
  // A remembered level the food does not have (veal has no rare) -> its default.
  store.data.set("inkbird-cook-card.doneness", JSON.stringify({ veal_steak: "rare" }));
  r2.card._onAction("food", "veal_steak");
  assert.equal(r2.card._sel.doneness, "medium");
  // Garbage and blocked storage: the default, no exception.
  store.data.set("inkbird-cook-card.doneness", "{not json");
  r2.card._onAction("food", "beef_steak");
  assert.equal(r2.card._sel.doneness, "medium");
  store.broken = true;
  r2.card._onAction("food", "beef_steak");
  r2.card._onAction("doneness", "rare");
  assert.equal(r2.card._sel.doneness, "rare");
  r2.card._onAction("food", "beef_steak");
  assert.equal(r2.card._sel.doneness, "medium", "without storage: the default");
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
  card._onAction("food", "custom");
  for (const l of ["Ziel −5 °C", "Ziel −1 °C", "Ziel +1 °C", "Ziel +5 °C"]) assert.ok(html().includes(`aria-label="${l}"`), l);
  card._onAction("mode", "range");
  assert.ok(html().includes('aria-label="Untergrenze −1 °C"') && html().includes('aria-label="Untergrenze +5 °C"'));
  assert.ok(/<button class="nstep[^"]*" data-action="target" data-value="5" data-repeat="1"/.test(html()));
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
  assert.ok(html().includes(`<span class="nval">${held}\u00a0°C</span>`));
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
  r.card._onAction("food", "custom");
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
  card._onAction("food", "beef_steak");
  card._onAction("doneness", "medium");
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
  card._onAction("food", "custom");
  assert.ok(html().includes('data-action="mode" data-value="low" aria-pressed="false"'));
  card._onAction("mode", "low");
  assert.ok(html().includes('data-value="low" aria-pressed="true"'));
  assert.ok(!html().includes('data-action="target"'), "no target stepper");
  assert.ok(!html().includes('data-action="pre"'), "no pre-alarm");
  assert.equal(card._sel.low, 50);
  for (let i = 0; i < 4; i++) card._onAction("low", "5");
  assert.equal(card._sel.low, 70, "above the target is fine in low-only mode");
  await card._onAction("start");
  assert.deepEqual(hass.calls.at(-1).data, { food: "custom", low: 70, mode: "low", pre_alarm: 0 });
  // Back to range: the low limit is kept below the target.
  card._onAction("mode", "range");
  assert.ok(card._sel.low < card._sel.target);
  assert.equal(startPayload(card._sel, PRESETS).mode, "range");
  // deg F conversion.
  assert.deepEqual(startPayload({ food: "custom", mode: "low", low: 122, target: 140, pre: 10, oven: "" }, PRESETS, "°F"), {
    food: "custom",
    low: 50,
    mode: "low",
    pre_alarm: 0,
  });
  const r = await mount(IDLE, { lang: "en" });
  r.card._onAction("food", "custom");
  assert.ok(r.html().includes(">Lower limit only<"));
  scenarios++;
}

// 26. Review fix round 1 (0.4.1): remaining items.
{
  const css = Card.logic.STYLE;
  const rule = (sel) => css.slice(css.indexOf(`\n  ${sel} {`)).split("}")[0];
  // Item 6: notes never break mid-phrase.
  assert.ok(rule(".vt .note").includes("white-space: nowrap"));
  // Item 11: the header meta wraps / truncates instead of running past the edge.
  assert.ok(!rule(".meta").includes("white-space: nowrap") && rule(".meta").includes("min-width: 0"));
  assert.ok(rule(".bats").includes("flex-wrap: wrap"));
  assert.ok(rule(".conn .txt").includes("text-overflow: ellipsis"));

  // Item 10: range -> upper value "Obergrenze" / "Upper limit" in the form.
  let r = await mount(IDLE);
  r.card._onAction("food", "custom");
  r.card._onAction("mode", "range");
  let h = r.html();
  assert.ok(h.includes('<span class="nspn">Obergrenze</span>') && h.includes('aria-label="Obergrenze +1 °C"'));
  assert.ok(!h.includes('<span class="nspn">Ziel</span>'));
  r.card._onAction("target", "1");
  assert.ok(r.card._say.startsWith("Obergrenze "), "live region names the upper limit");
  r.card._onAction("mode", "target");
  assert.ok(r.html().includes('<span class="nspn">Ziel</span>'));
  r = await mount(IDLE, { lang: "en" });
  r.card._onAction("food", "custom");
  r.card._onAction("mode", "range");
  assert.ok(r.html().includes('<span class="nspn">Upper limit</span>'));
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
  assert.ok(r.html().includes('<div class="sub"><span>Untergrenze 50 °C</span></div>') && !/Ziel /.test(r.html()));

  // Item 18: aria-pressed on food tiles, doneness and pre-alarm chips.
  r = await mount(IDLE);
  r.card._onAction("food", "beef_steak");
  r.card._onAction("doneness", "well_done");
  h = r.html();
  assert.ok(h.includes('data-action="food" data-value="beef_steak" aria-pressed="true"') && h.includes('data-action="food" data-value="roast_beef" aria-pressed="false"'));
  assert.ok(h.includes('data-action="doneness" data-value="well_done" aria-pressed="true"') && h.includes('data-action="doneness" data-value="medium_rare" aria-pressed="false"'));
  r.card._onAction("food", "custom");
  assert.ok(r.html().includes('data-action="pre-toggle"') && r.html().includes('role="switch" aria-checked="false"'));
  r.card._onAction("pre-toggle");
  assert.ok(r.html().includes('aria-checked="true"'));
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
  r.card._onAction("food", "beef_steak");
  r.card._onAction("doneness", "medium");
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

// 22. 0.5.0: forecast curve (dashed, thinner, to the finish), pre-alarm line
//     (warning colour, labelled, no label collision), settings of a running
//     custom cook (collapsed, prefilled, update_cook, edits survive renders).
{
  const { forecastPoints, preAlarmKey, preAlarmDelta, updatePayload } = Card.logic;
  const now = Date.now();
  const s0 = Math.floor(now / 1000);
  const fc = [[s0 - 30, 45], [s0 + 600, 50], [s0 + 1200, 55], [s0 + 1800, 60]];
  const eta = { state: "estimate", attributes: { method: "line", forecast: fc } };
  assert.deepEqual(forecastPoints(eta), fc.map(([t, c]) => [t * 1000, c]));
  assert.deepEqual(forecastPoints(eta, "°F")[3], [(s0 + 1800) * 1000, 140]);
  assert.deepEqual(forecastPoints({ ...eta, state: "estimating" }), []);
  assert.deepEqual(forecastPoints(undefined), []);
  assert.equal(preAlarmKey({ state: "10" }, null), 10);
  assert.equal(preAlarmKey({ state: "off" }, { pre_alarm: 5 }), 0);
  assert.equal(preAlarmKey({ state: "unavailable" }, { pre_alarm: 5 }), 5, "session as fallback");
  assert.equal(preAlarmKey(undefined, null), 0);
  // Fix round 1 (F11): the number may be shown in deg F (a distance, x1.8).
  assert.equal(preAlarmKey({ state: "18.0", attributes: { unit_of_measurement: "°F" } }, null), 10);
  assert.equal(preAlarmKey({ state: "252", attributes: { unit_of_measurement: "°F" } }, null), 140);
  assert.equal(preAlarmKey({ state: "10", attributes: { unit_of_measurement: "°C" } }, null), 10);
  assert.equal(preAlarmDelta(10, "°F"), 18);
  assert.deepEqual(updatePayload({ mode: "target", target: 61, low: 50, pre: 10 }), { mode: "target", target: 61, pre_alarm: 10 });
  assert.deepEqual(updatePayload({ mode: "range", target: 61, low: 50, pre: 0 }), { mode: "range", target: 61, pre_alarm: 0, low: 50 });
  assert.deepEqual(updatePayload({ mode: "low", target: 61, low: 50, pre: 10 }), { mode: "low", low: 50, pre_alarm: 0 });
  assert.deepEqual(updatePayload({ mode: "target", target: 140, low: 120, pre: 9 }, "°F"), { mode: "target", target: 60, pre_alarm: 5 });
  // Review T4: against the running values only what changed is sent (an
  // untouched target keeps the device's exact deg F).
  const run0 = { mode: "target", target: 146, low: 128, pre: 0 };
  assert.deepEqual(updatePayload({ ...run0, pre: 9 }, "°F", run0), { pre_alarm: 5 }, "9 deg F = 5 deg C");
  assert.deepEqual(updatePayload(run0, "°F", run0), {});
  assert.deepEqual(updatePayload({ ...run0, mode: "range" }, "°F", run0), { mode: "range", low: 53.3 });
  assert.deepEqual(updatePayload({ ...run0, mode: "low", pre: 5 }, "°F", { ...run0, pre: 5 }), { mode: "low", low: 53.3, pre_alarm: 0 });
  const runLow = { mode: "low", target: 140, low: 128, pre: 0 };
  assert.deepEqual(updatePayload({ ...runLow, mode: "range" }, "°F", runLow), { mode: "range", target: 60 });
  // Owner decision: no pre-alarm in range mode - switching there with a
  // running pre-alarm sends it off; without one nothing is sent for it.
  assert.deepEqual(updatePayload({ ...run0, mode: "range", pre: 10 }, "°F", { ...run0, pre: 10 }), { mode: "range", low: 53.3, pre_alarm: 0 });
  assert.deepEqual(updatePayload({ mode: "range", target: 61, low: 50, pre: 10 }), { mode: "range", target: 61, low: 50, pre_alarm: 0 });

  const base = {
    ...IDLE,
    "sensor.temperature": { state: "45.0", last_updated: new Date(now).toISOString() },
    "sensor.cook_start": new Date(now - 20 * 60000).toISOString(),
    "sensor.cook_food": "custom",
    "number.target_temperature": "60",
    "number.low_temperature": "50",
    "select.alarm_mode": "target",
    "number.pre_alarm": "10",
    "sensor.cook_eta": eta,
  };
  const history = [
    { s: "20.0", lu: (now - 19 * 60000) / 1000 },
    { s: "35.0", lu: (now - 9 * 60000) / 1000 },
  ];
  const chart = (h) => /<ib-part data-part="chart">([\s\S]*?)<\/ib-part>/.exec(h)[1];
  let r = await mount(base, { history });
  let c = chart(r.html());
  // Forecast: dashed, thinner than the measured line, primary colour faded.
  const tail = /<path class="forecast" d="M([\d.]+),([\d.]+)L[^"]*" fill="none" stroke="color-mix\(in srgb, var\(--primary-color\) 60%, transparent\)" stroke-width="1.5" stroke-dasharray="5 5"/.exec(c);
  assert.ok(tail, "forecast path");
  assert.ok(c.includes('stroke="var(--primary-color)" stroke-width="2.5"'), "measured line stays the strong one");
  assert.ok(c.indexOf('class="forecast"') < c.indexOf('stroke-width="2.5"'), "forecast drawn below the measured line");
  // It starts at the newest measured point (45 deg C, now) and skips the
  // forecast point before it; the time axis ends at the finish.
  const measured = /<path class="line" d="(M[^"]*)" fill="none" stroke="var\(--primary-color\)" stroke-width="2.5"/.exec(c)[1];
  assert.ok(measured.endsWith(` ${tail[1]},${tail[2]}`), "from the end of the drawn curve (the last measured point)");
  assert.equal(/<path class="forecast" d="([^"]*)"/.exec(c)[1].split("L").length, 4, "3 forecast points after it");
  assert.ok(c.includes(`<span class="time t1">${clock(new Date((s0 + 1800) * 1000), localeOf(r.hass))}</span>`), "right label = finish");
  assert.ok(!c.includes("fc-arrow"), "not capped: no arrow");
  // Pre-alarm: thin warning-coloured dashed line at target - 10, labelled.
  assert.ok(/<line class="pre" [^>]*stroke="var\(--warning-color\)" stroke-width="1" stroke-dasharray="3 4"/.test(c), "pre-alarm line");
  assert.ok(/<span class="mark pre[^"]*" style="top:[\d.]+%">Vorwarnung 50 °C<\/span>/.test(c), "pre-alarm label");
  // Labels never overlap: each label's box (12 % high, above or below its top).
  const boxes = (html) =>
    [...html.matchAll(/<span class="mark([^"]*)" style="top:([\d.]+)%">/g)].map(([, cls, top]) => {
      const y = Number(top);
      return cls.includes("below") ? [y, y + 12] : [y - 12, y];
    });
  const disjoint = (bs) => bs.every((a, i) => bs.every((b, j) => i === j || a[1] <= b[0] + 0.05 || b[1] <= a[0] + 0.05));
  assert.equal(boxes(c).length, 2);
  assert.ok(disjoint(boxes(c)), "goal and pre-alarm labels apart");
  for (const [target, pre] of [["60", "5"], ["90", "5"], ["90", "30"], ["46", "5"]]) {
    const h = chart((await mount({ ...base, "number.target_temperature": target, "number.pre_alarm": pre }, { history })).html());
    assert.equal(boxes(h).length, 2, `${target}/${pre}`);
    assert.ok(disjoint(boxes(h)), `labels apart for ${target}/${pre}: ${JSON.stringify(boxes(h))}`);
  }
  r = await mount(base, { history, lang: "en" });
  assert.ok(chart(r.html()).includes(">Pre-alarm 50 °C</span>"));
  // deg F: 10 deg C pre-alarm = 18 deg F below the target.
  r = await mount(
    {
      ...base,
      "sensor.temperature": { state: "113.0", last_updated: new Date(now).toISOString(), attributes: { unit_of_measurement: "°F" } },
      "number.target_temperature": { state: "140", attributes: { unit_of_measurement: "°F" } },
    },
    { history: history.map((p) => ({ ...p, s: String(Number(p.s) * 1.8 + 32) })), unit: "°F" }
  );
  assert.ok(chart(r.html()).includes(">Vorwarnung 122 °F</span>"));
  // No pre-alarm line: off, range mode, lower limit only; session fallback.
  for (const extra of [{ "number.pre_alarm": "0" }, { "select.alarm_mode": "range" }, { "select.alarm_mode": "low" }]) {
    c = chart((await mount({ ...base, ...extra }, { history })).html());
    assert.ok(!c.includes('class="pre"') && !c.includes("Vorwarnung"), JSON.stringify(extra));
  }
  // No forecast without an estimate (nor in lower-limit-only mode).
  c = chart((await mount({ ...base, "sensor.cook_eta": "estimating" }, { history })).html());
  assert.ok(!c.includes('class="forecast"'));
  c = chart((await mount({ ...base, "select.alarm_mode": "low" }, { history })).html());
  assert.ok(!c.includes('class="forecast"'));

  // Settings: only for a custom cook, collapsed by default.
  r = await mount(base, { history });
  let h = r.html();
  assert.ok(/<button class="setrow" data-action="settings-toggle" aria-expanded="false"><svg class="ic s"[^>]*>.*?<\/svg><span>Einstellungen<\/span><\/button>/.test(h));
  assert.ok(!h.includes('data-action="edit-target"'));
  const preset = await mount({ ...base, "sensor.cook_food": "beef_steak" }, { history });
  assert.ok(preset.html().includes("settings-toggle"), "for a preset food too (0.6.0b2)");
  r.card._onAction("settings-toggle");
  h = r.html();
  assert.ok(h.includes('data-action="settings-toggle" aria-expanded="true"'));
  // Prefilled with the running values: target 60, pre-alarm 10, mode target.
  assert.ok(/<ib-part data-part="edit-target-val"><span class="nval">60\u00a0°C<\/span>/.test(h));
  assert.ok(/<ib-part data-part="edit-pre-val"><span class="nval">10\u00a0°C<\/span>/.test(h), "pre-alarm 10 shown");
  assert.ok(h.includes('class="mbtn sel" data-action="edit-mode" data-value="target"'));
  assert.ok(/data-action="edit-apply" disabled/.test(h), "nothing to apply yet");
  // Edit; a state update (new reading, new target from elsewhere) keeps it.
  r.card._onAction("edit-target", "1");
  r.card._onAction("edit-pre", "5");
  assert.equal(r.card._edit.pre, 15);
  r.hass.states[E["sensor.temperature"]] = { ...r.hass.states[E["sensor.temperature"]], state: "45.5", last_updated: new Date(now + 1000).toISOString() };
  r.hass.states[E["number.target_temperature"]] = { ...r.hass.states[E["number.target_temperature"]], state: "65" };
  r.card.hass = { ...r.hass };
  h = r.html();
  assert.ok(/<ib-part data-part="edit-target-val"><span class="nval">61\u00a0°C<\/span>/.test(h), "edit kept");
  assert.ok(/<ib-part data-part="edit-pre-val"><span class="nval">15\u00a0°C<\/span>/.test(h), "pre-alarm edit kept");
  assert.ok(!/data-action="edit-apply" disabled/.test(h));
  await r.card._onAction("edit-apply");
  assert.deepEqual(r.hass.calls.at(-1), {
    domain: "inkbird_thermometer",
    service: "update_cook",
    data: { target: 61, pre_alarm: 15 },
    target: { device_id: DEV },
  });
  assert.ok(!r.hass.calls.some((c2) => c2.service === "start_cook"), "no new cook");
  assert.equal(r.card._edit, null, "after success: the running values again");
  // Review F3: closed after success, "Übernommen" announced.
  assert.ok(r.html().includes('data-action="settings-toggle" aria-expanded="false"'));
  assert.equal(r.card._say, "Übernommen");
  assert.ok(r.hass.ws.filter((m) => m.type === "inkbird_thermometer/session").length >= 2, "session re-read");
  // Lower limit only: no target, no pre-alarm.
  r.card._onAction("settings-toggle");
  r.card._onAction("edit-mode", "low");
  h = r.html();
  assert.ok(!h.includes('data-action="edit-target"') && !h.includes('data-action="edit-pre"'));
  await r.card._onAction("edit-apply");
  assert.deepEqual(r.hass.calls.at(-1).data, { mode: "low", low: 55, pre_alarm: 0 });
  // Collapsing drops an unsent edit; reopened it shows the running values.
  r.card._onAction("settings-toggle");
  r.card._onAction("edit-target", "5");
  r.card._onAction("settings-toggle");
  assert.ok(!r.html().includes('data-action="edit-target"'));
  r.card._onAction("settings-toggle");
  assert.ok(/<ib-part data-part="edit-target-val"><span class="nval">65\u00a0°C<\/span>/.test(r.html()));
  scenarios++;
}

// 23. Review round 1: edits during a pending Apply (T5), settings below Mute
//     (F1), capped time axis and kept end (F4), "now" tick (F5), label sides
//     and clamping (F6), no edit lost while values are briefly unknown (F7).
{
  const now = Date.now();
  const s0 = Math.floor(now / 1000);
  const base = {
    ...IDLE,
    "sensor.temperature": { state: "45.0", last_updated: new Date(now).toISOString() },
    "sensor.cook_start": new Date(now - 20 * 60000).toISOString(),
    "sensor.cook_food": "custom",
    "number.target_temperature": "60",
    "number.low_temperature": "50",
    "select.alarm_mode": "target",
    "number.pre_alarm": "10",
    "binary_sensor.target_reached": "on",
    "sensor.cook_eta": { state: "estimate", attributes: { method: "line", forecast: [[s0, 45], [s0 + 5 * 3600, 52], [s0 + 10 * 3600, 60]] } },
  };
  const history = [
    { s: "20.0", lu: (now - 19 * 60000) / 1000 },
    { s: "35.0", lu: (now - 9 * 60000) / 1000 },
  ];
  const chart = (h) => /<ib-part data-part="chart">([\s\S]*?)<\/ib-part>/.exec(h)[1];
  const r = await mount(base, { history });
  // F1: Mute (alarm) comes before the open settings.
  r.card._onAction("settings-toggle");
  let h = r.html();
  assert.ok(h.indexOf('data-action="mute"') < h.indexOf('data-action="settings-toggle"'), "mute above the settings");
  // T5: an edit made while Apply runs stays (and the section stays open).
  let release;
  r.hass.callService = (domain, service, data, target) => {
    r.hass.calls.push({ domain, service, data, target });
    return new Promise((res) => (release = res));
  };
  r.card._onAction("edit-pre", "5");
  const applying = r.card._onAction("edit-apply");
  await flush();
  r.card._onAction("edit-target", "1");
  release();
  await applying;
  assert.deepEqual(r.hass.calls.at(-1).data, { pre_alarm: 15 });
  assert.ok(r.card._edit && r.card._edit.target === 61, "later edit kept");
  assert.ok(r.html().includes('data-action="settings-toggle" aria-expanded="true"'));
  // F7: mode briefly unknown: hidden, the edit is kept.
  r.hass.states[E["select.alarm_mode"]] = { ...r.hass.states[E["select.alarm_mode"]], state: "unknown" };
  r.card.hass = { ...r.hass };
  assert.ok(!r.html().includes("settings-toggle"));
  r.hass.states[E["select.alarm_mode"]] = { ...r.hass.states[E["select.alarm_mode"]], state: "target" };
  r.card.hass = { ...r.hass };
  assert.ok(r.card._edit && r.card._edit.target === 61, "edit survived");
  // F4: a 10 h forecast 20 min into the cook: axis capped at now + 2 x elapsed,
  // the dashed line cut at the right edge.
  let c = chart(r.html());
  const nowMin = Math.floor(now / 60000) * 60000;
  const capEnd = nowMin + Math.floor((2 * (nowMin - (now - 20 * 60000))) / 60000) * 60000;
  // Review round 3: capped, the right label names the finish with an
  // arrow, not the cap time; an arrow ends the cut dashed line.
  const finishClock = clock(new Date((s0 + 10 * 3600) * 1000), localeOf(r.hass));
  assert.ok(c.includes(`<span class="time t1 capped">→\u00a0${finishClock}</span>`), "capped: → finish");
  assert.ok(!c.includes(`>${clock(new Date(capEnd), localeOf(r.hass))}</span>`), "cap time not shown as a label");
  const pathD = /<path class="forecast" d="([^"]*)"/.exec(c)[1];
  assert.ok(pathD.split("L").at(-1).startsWith("600.00,"), "cut at the edge");
  const tipY = Number(pathD.split("L").at(-1).split(",")[1]);
  const arrowTop = Number(/<span class="fc-arrow" aria-hidden="true" style="top:([\d.]+)%">→<\/span>/.exec(c)[1]);
  assert.ok(Math.abs(arrowTop - (tipY / 200) * 100) < 0.11, "arrow at the end of the dashed line");
  // F5: "jetzt" tick at the boundary.
  assert.ok(/<line class="now" x1="([\d.]+)"/.test(c) && c.includes('<span class="time now" style="left:'), "now tick");
  assert.ok(c.includes(">jetzt</span>"));
  // F4: estimate -> stall keeps the right end; done drops it.
  r.hass.states[E["sensor.cook_eta"]] = { entity_id: E["sensor.cook_eta"], state: "stall" };
  r.card.hass = { ...r.hass };
  c = chart(r.html());
  assert.ok(c.includes(`<span class="time t1">${clock(new Date(capEnd), localeOf(r.hass))}</span>`), "end kept in the stall");
  assert.ok(!c.includes('class="forecast"') && !c.includes('class="now"') && !c.includes("fc-arrow"));
  r.hass.states[E["sensor.cook_eta"]] = { entity_id: E["sensor.cook_eta"], state: "done" };
  r.card.hass = { ...r.hass };
  c = chart(r.html());
  assert.ok(c.includes(`<span class="time t1">${clock(new Date(nowMin), localeOf(r.hass))}</span>`), "end dropped when done");
  // F6: target label above its line, pre-alarm label below its own; the
  // target near the top gets room; no label below the chart.
  const marksOf = (html) => [...html.matchAll(/<span class="mark([^"]*)" style="top:([\d.]+)%">([^<]*)</g)].map(([, cls, top, text]) => ({ cls, top: Number(top), text }));
  for (const [target, pre] of [["60", "5"], ["90", "5"], ["46", "30"], ["60", "30"]]) {
    const m = marksOf(chart((await mount({ ...base, "number.target_temperature": target, "number.pre_alarm": pre }, { history })).html()));
    const goalMark = m.find((x) => x.text.startsWith("Ziel"));
    const preMark = m.find((x) => x.text.startsWith("Vorwarnung"));
    assert.ok(!goalMark.cls.includes("below") && goalMark.top >= 12, `target above with room: ${target}/${pre}`);
    assert.ok(preMark.cls.includes("below") && preMark.top <= 88, `pre-alarm below, inside: ${target}/${pre}`);
  }
  // Owner decision: Settings offer no pre-alarm in range mode; switching a
  // cook with a pre-alarm to range sends it off.
  const rs = await mount({ ...base, "binary_sensor.target_reached": "off" }, { history });
  rs.card._onAction("settings-toggle");
  assert.ok(rs.html().includes('data-action="edit-pre"'));
  rs.card._onAction("edit-mode", "range");
  assert.ok(!rs.html().includes('data-action="edit-pre"'), "hidden in range mode");
  await rs.card._onAction("edit-apply");
  assert.deepEqual(rs.hass.calls.at(-1).data, { mode: "range", low: 50, pre_alarm: 0 });
  // Review round 3 (C): Apply compares with the values when editing began,
  // so a target changed elsewhere meanwhile is not reverted.
  const rc = await mount({ ...base, "binary_sensor.target_reached": "off" }, { history });
  rc.card._onAction("settings-toggle");
  rc.card._onAction("edit-pre", "5");
  rc.hass.states[E["number.target_temperature"]] = { ...rc.hass.states[E["number.target_temperature"]], state: "70" };
  rc.card.hass = { ...rc.hass };
  await rc.card._onAction("edit-apply");
  assert.deepEqual(rc.hass.calls.at(-1).data, { pre_alarm: 15 }, "the outside target 70 stays");
  scenarios++;
}

// 24. 0.5.0b2: the dashed forecast starts at the newest reading, no kink.
//     Live numbers of 2026-11-22: forecast (line) from [17:46:17, 35.3] to
//     [17:51:00, 50], newest reading 35.48 at 17:47:03; before, the dashed
//     line jumped from 35.48 to 37.8 within a second.
{
  const { reanchorForecast, forecastPoints } = Card.logic;
  const a = Date.parse("2026-11-22T16:46:17Z");
  const e = Date.parse("2026-11-22T16:51:00Z");
  const fc = [];
  for (let i = 0; i <= 12; i++) fc.push([Math.round(a + ((e - a) * i) / 12), Math.round((35.3 + ((50 - 35.3) * i) / 12) * 10) / 10]);
  const last = [Date.parse("2026-11-22T16:47:03Z"), 35.48];
  const out = reanchorForecast(fc, last);
  assert.deepEqual(out[0], last, "starts exactly at the newest reading");
  assert.equal(out.at(-1)[0], e);
  assert.ok(Math.abs(out.at(-1)[1] - 50) < 1e-9, "ends at (finish, goal)");
  const overall = (50 - 35.48) / (e - last[0]);
  // Straight (line method): every segment has the re-anchored line's slope
  // (3.7 deg C/min), up to the backend's 0.1 deg C rounding of the points
  // (scaled) - no kink: the old first segment was 2.3 deg C in 1 s.
  const scale = (50 - 35.48) / (50 - 37.75);
  out.slice(1).forEach((p, i) => {
    const dt = p[0] - out[i][0];
    const k = (p[1] - out[i][1]) / dt;
    assert.ok(Math.abs(k - overall) <= (0.1 * scale) / dt + 1e-12, `segment ${i}: ${k * 60000} vs ${overall * 60000} deg C/min`);
    assert.ok(k * 60000 < 4.5, "no steep segment");
  });
  assert.ok(out[1][1] < 37.8, "no jump to the old next point");
  // Newton: the exponential keeps its time constant (equal steps shrink by
  // the same factor), still from the reading to (finish, goal).
  const tau = 40 * 60000;
  const nf = [];
  for (let i = 0; i <= 12; i++) {
    const t = a + ((e - a) * i) / 12;
    nf.push([t, 110 - (110 - 35.3) * Math.exp(-(t - a) / tau)]);
  }
  const nLast = [nf[3][0], 36.0];
  const nOut = reanchorForecast(nf, nLast);
  assert.deepEqual(nOut[0], nLast);
  assert.ok(Math.abs(nOut.at(-1)[1] - nf.at(-1)[1]) < 1e-9);
  const inc = nOut.slice(2).map((p, i) => p[1] - nOut[i + 1][1]);
  const ratios = inc.slice(1).map((d, i) => d / inc[i]);
  const expected = Math.exp(-(e - a) / 12 / tau);
  for (const r of ratios) assert.ok(Math.abs(r - expected) < 1e-6, `same time constant ${JSON.stringify(ratios)}`);
  // Reading at or after the end: no tail; empty forecast: none.
  assert.deepEqual(reanchorForecast(fc, [e, 49]), []);
  assert.deepEqual(reanchorForecast([], last), []);
  // Review: at or above the goal: none (no falling line).
  assert.deepEqual(reanchorForecast(fc, [last[0], 50]), []);
  assert.deepEqual(reanchorForecast(fc, [last[0], 51.2]), []);
  // Reading above the forecast: flatter, from the reading to (finish, goal).
  const above = reanchorForecast(fc, [last[0], 40]);
  assert.deepEqual(above[0], [last[0], 40]);
  assert.ok(Math.abs(above.at(-1)[1] - 50) < 1e-9 && above.at(-1)[0] === e);
  const kAbove = (50 - 40) / (e - last[0]);
  above.slice(1).forEach((p, i) => {
    const k = (p[1] - above[i][1]) / (p[0] - above[i][0]);
    assert.ok(k > 0 && Math.abs(k - kAbove) <= (0.1 * (10 / (50 - 37.75))) / (p[0] - above[i][0]) + 1e-12, "steady, flatter");
  });
  // Reading before the forecast's first point: every forecast point is
  // ahead; the first one moves to the rescaled value.
  const early = reanchorForecast(fc, [a - 30000, 34.0]);
  assert.equal(early.length, fc.length + 1);
  assert.deepEqual(early[0], [a - 30000, 34.0]);
  assert.ok(Math.abs(early.at(-1)[1] - 50) < 1e-9);
  assert.ok(early.every((p, i) => i === 0 || p[1] > early[i - 1][1]), "rising");
  // A single-point forecast (only the finish): a straight line to it.
  const single = reanchorForecast([[e, 50]], last);
  assert.deepEqual(single, [last, [e, 50]]);
  // deg F: forecastPoints converts, the re-anchoring works the same.
  const fcF = forecastPoints({ state: "estimate", attributes: { forecast: fc.map(([t, c]) => [t / 1000, c]) } }, "°F");
  const outF = reanchorForecast(fcF, [last[0], 35.48 * 1.8 + 32]);
  assert.ok(Math.abs(outF[0][1] - 95.864) < 1e-9 && Math.abs(outF.at(-1)[1] - 122) < 1e-9);
  outF.forEach((p, i) => assert.ok(Math.abs(p[1] - (out[i][1] * 1.8 + 32)) < 1e-6, "deg F = deg C rescaled"));
  scenarios++;
}

// 25. Review: the chart uses the re-anchored tail (_chartHtml wiring), and
//     the rise note shows only before the rise (cook_eta attribute risen).
{
  const now = Date.now();
  const s0 = Math.floor(now / 1000);
  // Forecast anchored 2.3 deg C above the newest reading (45.0).
  const fc = [[s0 - 30, 47.0], [s0 + 885, 53.5], [s0 + 1800, 60.0]]; // straight
  const base = {
    ...IDLE,
    "sensor.temperature": { state: "45.0", last_updated: new Date(now).toISOString() },
    "sensor.cook_start": new Date(now - 20 * 60000).toISOString(),
    "sensor.cook_food": "custom",
    "number.target_temperature": "60",
    "select.alarm_mode": "target",
    "sensor.cook_eta": { state: "estimate", attributes: { method: "line", risen: true, forecast: fc } },
  };
  const history = [
    { s: "20.0", lu: (now - 19 * 60000) / 1000 },
    { s: "35.0", lu: (now - 9 * 60000) / 1000 },
  ];
  const chart = (h) => /<ib-part data-part="chart">([\s\S]*?)<\/ib-part>/.exec(h)[1];
  const r = await mount(base, { history });
  const d = /<path class="forecast" d="([^"]*)"/.exec(chart(r.html()))[1];
  const pts = d.slice(1).split("L").map((p) => p.split(",").map(Number));
  // Equal x steps would show; check the y steps per x are the same along
  // the path (straight from the reading), so no kink up to the raw 47.0.
  const k = pts.slice(1).map((p, i) => (p[1] - pts[i][1]) / (p[0] - pts[i][0]));
  for (const x of k) assert.ok(Math.abs(x - k[0]) < 0.02 * Math.abs(k[0]) + 1e-3, `no kink: ${k}`);
  const measured = /<path class="line" d="(M[^"]*)" fill="none" stroke="var\(--primary-color\)" stroke-width="2.5"/.exec(chart(r.html()))[1];
  assert.ok(measured.endsWith(` ${pts[0][0].toFixed(2)},${pts[0][1].toFixed(2)}`), "starts at the newest reading");
  // Rise note: before the rise (risen false or missing) with the note,
  // after it the plain "Schätzung läuft".
  const etaPart = (h) => /<ib-part data-part="eta">([\s\S]*?)<\/ib-part>/.exec(h)[1];
  let h = etaPart((await mount({ ...base, "sensor.cook_eta": { state: "estimating", attributes: { risen: false } } }, { history })).html());
  assert.ok(h.includes("Schätzung läuft") && h.includes("(ab +6"), "note before the rise");
  h = etaPart((await mount({ ...base, "sensor.cook_eta": { state: "estimating", attributes: { risen: true } } }, { history })).html());
  assert.ok(h.includes("Schätzung läuft") && !h.includes("(ab +6"), "no note after the rise");
  h = etaPart((await mount({ ...base, "sensor.cook_eta": "estimating" }, { history })).html());
  assert.ok(h.includes("(ab +6"), "older backend: note as before");
  scenarios++;
}

// 26. 0.5.0b4: curve model note, like the oven note.
{
  const now = Date.parse("2026-11-22T17:30:00Z");
  const finish = { state: "2026-11-22T17:45:00Z" };
  const de = localeOf({ locale: { language: "de" }, config: { unit_system: { temperature: "°C" } } });
  const en = localeOf({ locale: { language: "en" }, config: { unit_system: { temperature: "°C" } } });
  const curve = { state: "estimate", attributes: { method: "curve", asymptote: 104.2 } };
  assert.equal(etaView(curve, finish, now, de).note, "(Kurve)");
  assert.equal(etaView(curve, finish, now, en).note, "(curve)");
  assert.equal(etaView({ state: "estimate", attributes: { method: "line" } }, finish, now, en).note, "");
  assert.equal(etaView({ state: "estimate", attributes: { method: "newton" } }, finish, now, en).note, "(oven-based)");
  scenarios++;
}

// 27. 0.5.0b4: smooth chart updates (tween) and the "now" dot.
{
  const { tweenPoints, tweenChart, chartTweenPlan, ease, chartGeometry } = Card.logic;
  // tweenPoints: a common prefix stays, new points grow out of a's end, the
  // rest starts where a was at its time; k = 1 is b.
  const a = [[0, 10], [60, 12], [120, 14]];
  const b = [[0, 10], [60, 12], [120, 15], [180, 18]];
  assert.deepEqual(tweenPoints(a, b, 1), b);
  assert.deepEqual(tweenPoints(a, b, 0), [[0, 10], [60, 12], [120, 14], [120, 14]]);
  assert.deepEqual(tweenPoints(a, b, 0.5), [[0, 10], [60, 12], [120, 14.5], [150, 16]]);
  // Different times (resampled): b's point at 90 s starts at a(90) = 13.
  assert.deepEqual(tweenPoints(a, [[0, 10], [90, 20]], 0), [[0, 10], [90, 13]]);
  assert.deepEqual(tweenPoints([], b, 0), b);
  // Shorter b: fine too.
  assert.deepEqual(tweenPoints(b, a, 0), [[0, 10], [60, 12], [120, 15]]);
  // tweenChart: scale and marks glide in data space.
  const m1 = { t0: 0, t1: 600, lo: 0, hi: 100, goal: 60, extra: [50], pts: a, tail: [], labels: [] };
  const m2 = { ...m1, t1: 1200, lo: 10, hi: 80, goal: 70, extra: [40], pts: b };
  const mid = tweenChart(m1, m2, 0.5);
  assert.deepEqual([mid.t1, mid.lo, mid.hi, mid.goal, mid.extra[0]], [900, 5, 90, 65, 45]);
  assert.ok(chartGeometry(mid).line.startsWith("M0.00,"));
  assert.equal(ease(0), 0);
  assert.equal(ease(1), 1);
  assert.equal(ease(0.5), 0.875, "ease out: fast at first");
  assert.ok(ease(0.25) > 0.25 && ease(0.75) > 0.75 && ease(0.75) < 1);
  // chartTweenPlan: when not to animate.
  const base = { now: 1e6, shownAt: 1e6 - 5000, reduced: false, hidden: false };
  const s1 = { t0: 1, head: 0, sig: "a", structure: "x" };
  assert.equal(chartTweenPlan(null, s1, base), "first");
  assert.equal(chartTweenPlan({ ...s1, t0: 2 }, s1, base), "first", "new cook");
  assert.equal(chartTweenPlan({ ...s1, head: 5 }, { ...s1, sig: "b" }, base), "first", "history arrived");
  assert.equal(chartTweenPlan(s1, { ...s1 }, base), "same", "nothing changed (tick)");
  assert.equal(chartTweenPlan(s1, { ...s1, sig: "b", structure: "y" }, base), "structure");
  assert.equal(chartTweenPlan(s1, { ...s1, sig: "b" }, { ...base, shownAt: 0 }), "stale", "visible again after a long time");
  assert.equal(chartTweenPlan(s1, { ...s1, sig: "b" }, { ...base, hidden: true }), "stale");
  assert.equal(chartTweenPlan(s1, { ...s1, sig: "b" }, { ...base, reduced: true }), "reduced");
  assert.equal(chartTweenPlan(s1, { ...s1, sig: "b" }, base), "animate");

  // In the card: first render places, a tick changes nothing, a new
  // reading animates (one rAF loop, stopped when done); reduced motion and
  // no rAF place directly.
  const frames = [];
  globalThis.requestAnimationFrame = (fn) => {
    frames.push(fn);
    return frames.length;
  };
  globalThis.cancelAnimationFrame = () => {};
  let reduce = false;
  globalThis.matchMedia = (q) => ({ matches: reduce && q.includes("reduce") });
  try {
    const now = Date.now();
    const st = {
      ...IDLE,
      "sensor.temperature": { state: "45.0", last_updated: new Date(now - 30000).toISOString() },
      "sensor.cook_start": new Date(now - 20 * 60000).toISOString(),
      "sensor.cook_food": "custom",
      "number.target_temperature": "60",
      "select.alarm_mode": "target",
      "sensor.cook_eta": { state: "estimating", attributes: { risen: true } },
    };
    const history = [
      { s: "20.0", lu: (now - 19 * 60000) / 1000 },
      { s: "35.0", lu: (now - 9 * 60000) / 1000 },
    ];
    const r = await mount(st, { history });
    assert.equal(r.card._chartPlan, "first");
    r.card._render();
    assert.equal(r.card._chartPlan, "same", "tick-only render");
    assert.equal(frames.length, 0);
    // The dot: on the newest measured point, as the line's end.
    const chart = (h) => /<ib-part data-part="chart">([\s\S]*?)<\/ib-part>/.exec(h)[1];
    let c = chart(r.html());
    const line = /<path class="line" d="([^"]*)"/.exec(c)[1];
    const [, lx, ly] = /([\d.]+),([\d.]+)$/.exec(line).map(Number);
    const [, left, top] = /<span class="now-dot" aria-hidden="true" style="left:([\d.]+)%;top:([\d.]+)%"><i><\/i><\/span>/.exec(c).map(Number);
    assert.ok(Math.abs(left - lx / 6) < 0.05 && Math.abs(top - ly / 2) < 0.05, "dot at the newest point");
    // A new reading: animate, frames run, then stop.
    const label = { textContent: "" };
    const host = {
      attrs: {},
      querySelector: (sel) => (sel === "path.line" ? { setAttribute: (k, v) => (host.attrs[k] = v) } : sel === ".time.t1" ? label : null),
      querySelectorAll: () => [],
    };
    r.card._chartRoot = null;
    r.hass.states[E["sensor.temperature"]] = { ...r.hass.states[E["sensor.temperature"]], state: "47.0", last_updated: new Date(now).toISOString() };
    r.card.hass = { ...r.hass };
    assert.equal(r.card._chartPlan, "animate");
    assert.equal(frames.length, 1, "one loop");
    // Frames write into the chart (a fake chart part) until the end.
    r.card._chartRoot = { querySelector: () => host };
    const realNow = Date.now;
    const t0 = r.card._chartTween.start;
    try {
      Date.now = () => t0 + 300;
      frames.shift()();
      const midD = host.attrs.d;
      label.textContent = "old";
      r.card._chartText(r.card._chartTween.from.right);
      assert.equal(label.textContent, r.card._chartTween.from.right, "old time label during the glide");
      assert.ok(midD && r.card._chartCur, "mid frame written");
      assert.equal(frames.length, 1, "next frame requested");
      Date.now = () => t0 + 1000;
      frames.shift()();
      assert.equal(frames.length, 0, "stopped when done");
      assert.equal(r.card._chartTween, null);
      assert.notEqual(host.attrs.d, midD);
      assert.equal(host.attrs.d, chartGeometry(r.card._chartShown).line, "ends on the final geometry");
      assert.equal(label.textContent, r.card._chartShown.right, "time label switched at the end");
    } finally {
      Date.now = realNow;
    }
    // Reduced motion: placed directly, no frame.
    reduce = true;
    r.hass.states[E["sensor.temperature"]] = { ...r.hass.states[E["sensor.temperature"]], state: "48.0", last_updated: new Date(now + 1000).toISOString() };
    r.card.hass = { ...r.hass };
    assert.equal(r.card._chartPlan, "reduced");
    assert.equal(frames.length, 0);
    // Done: no dot.
    reduce = false;
    const done = await mount({ ...st, "sensor.cook_eta": { state: "done", attributes: {} } }, { history });
    assert.ok(!chart(done.html()).includes("now-dot"), "no dot when done");
  } finally {
    delete globalThis.requestAnimationFrame;
    delete globalThis.cancelAnimationFrame;
    delete globalThis.matchMedia;
  }
  // Without requestAnimationFrame (here: node), never animated.
  scenarios++;
}

// 28. 0.5.0b5: custom settings from the integration; "target may not be
//     reached" instead of a finish.
{
  const custom = { mode: "target", target: 62.5, low: null, pre_alarm: 5, oven_temperature: 120 };
  // deg C: prefilled when "Eigene" is picked.
  let r = await mount(IDLE);
  r.hass.custom = custom;
  r.card._fetchSession(null);
  await flush();
  r.card._onAction("food", "custom");
  assert.deepEqual([r.card._sel.mode, r.card._sel.target, r.card._sel.pre, r.card._sel.oven], ["target", 63, 5, "120"]);
  // Values being edited stay when the data arrives again or "Eigene" is
  // tapped again.
  r.card._onAction("target", "1");
  r.card._fetchSession(null);
  await flush();
  r.card._onAction("food", "custom");
  assert.equal(r.card._sel.target, 64);
  await r.card._onAction("start");
  assert.deepEqual(r.hass.calls.at(-1).data, { food: "custom", target: 64, mode: "target", pre_alarm: 5, oven_temperature: 120 });
  // Range: no pre-alarm.
  r.card._custom = { mode: "range", target: 70, low: 60, pre_alarm: 10, oven_temperature: null };
  r.card._onAction("food", "beef_steak");
  r.card._onAction("food", "custom");
  assert.deepEqual([r.card._sel.mode, r.card._sel.target, r.card._sel.low, r.card._sel.pre, r.card._sel.oven], ["range", 70, 60, 0, ""]);
  // deg F.
  const tempF = { state: "70.0", attributes: { unit_of_measurement: "°F" } };
  r = await mount({ ...IDLE, "sensor.temperature": tempF, "number.target_temperature": { state: "unknown", attributes: { unit_of_measurement: "°F" } }, "number.oven_temperature": { state: "32", attributes: { unit_of_measurement: "°F", min: 32 } } }, { unit: "°F" });
  r.card._custom = custom;
  r.card._onAction("food", "custom");
  assert.deepEqual([r.card._sel.target, r.card._sel.oven], [145, "248"]);
  // Review S5: "Eigene" still picked after a start; update_cook changed the
  // stored settings; the next fetch (no cook) takes them - not while edited.
  r = await mount(IDLE);
  r.hass.custom = { mode: "target", target: 60, low: null, pre_alarm: 0, oven_temperature: null };
  r.card._fetchSession(null);
  await flush();
  r.card._onAction("food", "custom");
  await r.card._onAction("start");
  r.hass.custom = { mode: "target", target: 65, low: null, pre_alarm: 5, oven_temperature: null };
  r.card._fetchSession(null);
  await flush();
  assert.deepEqual([r.card._sel.target, r.card._sel.pre], [65, 5], "re-prefilled");
  r.card._onAction("target", "1");
  r.hass.custom = { ...r.hass.custom, target: 70 };
  r.card._fetchSession(null);
  await flush();
  assert.equal(r.card._sel.target, 66, "an edit stays");
  // Nothing stored: the defaults.
  r = await mount(IDLE);
  r.card._onAction("food", "custom");
  assert.deepEqual([r.card._sel.mode, r.card._sel.target, r.card._sel.low, r.card._sel.pre], ["target", 60, 50, 0]);

  // Unreachable: the asymptote instead of a finish, no forecast.
  const now = Date.now();
  const st = {
    ...IDLE,
    "sensor.temperature": { state: "64.1", last_updated: new Date(now).toISOString() },
    "sensor.cook_start": new Date(now - 60 * 60000).toISOString(),
    "sensor.cook_food": "custom",
    "number.target_temperature": "70",
    "select.alarm_mode": "target",
    "sensor.cook_eta": { state: "unreachable", attributes: { method: "curve", asymptote: 69.6, reason: "level", risen: true } },
  };
  r = await mount(st);
  const eta = /<ib-part data-part="eta">([\s\S]*?)<\/ib-part>/.exec(r.html())[1];
  // Review S3: A below the goal - "levelling off", A with one decimal near
  // the goal (never "≈ 70" against 70).
  assert.ok(eta.includes("Kurve flacht bei ≈\u00a069,6\u00a0°C ab – Ziel wohl nicht erreichbar"), eta);
  assert.ok(!r.html().includes('class="forecast"'));
  const { etaView } = Card.logic;
  const en = localeOf({ locale: { language: "en" }, config: { unit_system: { temperature: "°F" } } });
  assert.equal(etaView(st["sensor.cook_eta"], undefined, now, en, "°F", 158).unreachable, "Levelling off at ≈\u00a0157.3\u00a0°F – target likely out of reach");
  // Far below the goal: whole degrees.
  assert.equal(etaView({ state: "unreachable", attributes: { asymptote: 60, reason: "level" } }, undefined, now, en, "°C", 70).unreachable, "Levelling off at ≈\u00a060\u00a0°C – target likely out of reach");
  // A above the goal, the time too uncertain: no temperature claimed.
  const late = { state: "unreachable", attributes: { asymptote: 70.8, reason: "late" } };
  assert.equal(etaView(late, undefined, now, en, "°C", 70).unreachable, "Target very late – time can't be estimated");
  r = await mount({ ...st, "sensor.cook_eta": late });
  assert.ok(r.html().includes("Ziel erst sehr spät – Zeit nicht schätzbar"));
  scenarios++;
}

// 29. In-place part updates (morphPart): value-only changes keep the nodes
//     (text and attributes updated), structure changes are replaced.
{
  const { morphPart, sameShape } = Card.logic;
  // Minimal DOM nodes.
  const text = (v) => ({ nodeType: 3, nodeValue: v });
  const elem = (tagName, attrs = {}, children = []) => {
    const a = new Map(Object.entries(attrs));
    return {
      nodeType: 1,
      tagName,
      childNodes: children,
      get attributes() {
        return [...a].map(([name, value]) => ({ name, value }));
      },
      hasAttribute: (n) => a.has(n),
      getAttribute: (n) => (a.has(n) ? a.get(n) : null),
      setAttribute: (n, v) => a.set(n, String(v)),
      removeAttribute: (n) => a.delete(n),
    };
  };
  const tree = (v, pct, extra) => [
    elem("DIV", { class: "progress" }, [
      elem("DIV", { class: "bar" }, [elem("DIV", { class: "fill", style: `transform:scaleX(${pct})`, ...extra })]),
      elem("SPAN", { class: "pct" }, [text(v)]),
    ]),
  ];
  const withTemplate = (source, fn) => {
    const orig = globalThis.document.createElement;
    globalThis.document.createElement = (n) => (n === "template" ? { set innerHTML(_v) {}, content: { childNodes: source } } : orig(n));
    try {
      return fn();
    } finally {
      globalThis.document.createElement = orig;
    }
  };
  const host = { childNodes: tree("41 %", 0.41, { "data-x": "1" }) };
  const [prog] = host.childNodes;
  const fill = prog.childNodes[0].childNodes[0];
  const pctText = prog.childNodes[1].childNodes[0];
  // Value-only: same nodes, new text and attributes, a dropped attribute removed.
  assert.equal(withTemplate(tree("42 %", 0.42, {}), () => morphPart(host, "x")), true);
  assert.equal(host.childNodes[0], prog, "same element");
  assert.equal(prog.childNodes[0].childNodes[0], fill, "same nested element");
  assert.equal(prog.childNodes[1].childNodes[0], pctText, "same text node");
  assert.equal(pctText.nodeValue, "42 %");
  assert.equal(fill.getAttribute("style"), "transform:scaleX(0.42)");
  assert.equal(fill.hasAttribute("data-x"), false);
  // Structure change (another element): not morphed, the caller replaces.
  const other = [elem("DIV", { class: "progress" }, [elem("SPAN", {}, [text("x")])])];
  assert.equal(withTemplate(other, () => morphPart(host, "x")), false);
  assert.equal(host.childNodes[0], prog, "untouched");
  assert.equal(sameShape(tree("1", 1, {})[0], tree("2", 2, {})[0]), true);
  // Without a DOM parser (here: node), never morphed.
  assert.equal(morphPart(host, "<div></div>"), false);
  scenarios++;
}

// 8. Design rules: theme colours only, no confirmation dialogs, 44 px targets.
{
  const src = readFileSync(CARD_FILE, "utf8");
  assert.ok(!/#[0-9a-fA-F]{3,8}\b/.test(src.replace(/&#39;/g, "")), "no hex colours");
  assert.ok(!/\brgba?\(|\bhsla?\(/.test(src), "no rgb()/hsl() colours");
  assert.ok(!/\bconfirm\(|confirmation/.test(src.replace(/^ \*.*$/gm, "")), "no confirmation");
  const css = Card.logic.STYLE;
  for (const sel of [".chip, .step, .toggle", ".primary", ".secondary", ".alarm", ".finish", ".timer-toggle", ".startbtn", ".rbtn", ".ftile", ".swrow", ".mbtn", ".backbtn"]) {
    const rule = css.slice(css.indexOf(`${sel} {`));
    const h = Number(/min-height: (\d+)px/.exec(rule.slice(0, rule.indexOf("}")))[1]);
    assert.ok(h >= 44, `${sel} min-height ${h}`);
  }
  // Icon buttons and steppers: the touch area is at least 44 x 44 px.
  for (const sel of [".lupe", ".sx", ".nstep"]) {
    const rule = css.slice(css.indexOf(`  ${sel} {`)).split("}")[0];
    assert.ok(Number(/width: (\d+)px/.exec(rule)[1]) >= 44 && Number(/height: (\d+)px/.exec(rule)[1]) >= 44, `${sel} 44 px`);
  }
  // The grips of the temperature bar: an invisible touch area of 44 px.
  const grip = css.slice(css.indexOf(".track .grip {")).split("}")[0];
  assert.ok(/width: 44px/.test(grip) && /height: 44px/.test(grip) && /pointer-events: none/.test(grip));
  scenarios++;
}

// 28. 0.5.1b2: "Done at" label and scrubbing the chart (scrubValue).
{
  const { scrubValue, STRINGS } = Card.logic;
  assert.equal(STRINGS.en.finishAt, "Done at");
  assert.equal(STRINGS.de.finishAt, "Fertig");
  assert.ok(STRINGS.en.forecast && STRINGS.de.forecast, "forecast word in both languages");
  // Measured 0..600 s (10 -> 16), forecast 600..1200 s (16 -> 22), scale 0..1200.
  const m = { t0: 0, t1: 1200, lo: 0, hi: 40, pts: [[0, 10], [300, 13], [600, 16]], tail: [[600, 16], [1200, 22]] };
  // Measured: interpolated, not a forecast; position on the curve.
  let r = scrubValue(m, 0.375); // t = 450 s
  assert.deepEqual([r.t, r.v, r.forecast], [450, 14.5, false]);
  assert.deepEqual([r.x, r.y], [0.375, 1 - 14.5 / 40]);
  // Forecast: right of the newest reading.
  r = scrubValue(m, 0.75); // t = 900 s
  assert.deepEqual([r.t, r.v, r.forecast], [900, 19, true]);
  // The newest reading itself is measured.
  r = scrubValue(m, 0.5);
  assert.deepEqual([r.t, r.v, r.forecast], [600, 16, false]);
  // Edges: left of the first reading holds the first; the right edge is the forecast's end.
  r = scrubValue({ ...m, pts: [[120, 11], [600, 16]] }, 0);
  assert.deepEqual([r.t, r.v, r.forecast, r.x], [120, 11, false, 0.1]);
  r = scrubValue(m, 1);
  assert.deepEqual([r.t, r.v, r.forecast, r.x], [1200, 22, true, 1]);
  // Fractions outside 0..1 are clamped.
  assert.equal(scrubValue(m, 7).t, 1200);
  assert.equal(scrubValue(m, -3).t, 0);
  // Forecast cut at the axis end (capped): held at the cut point.
  r = scrubValue({ ...m, t1: 900 }, 1);
  assert.deepEqual([r.t, r.v, r.forecast], [900, 19, true]);
  // No forecast: right of the newest reading holds it, as measured.
  r = scrubValue({ ...m, tail: [] }, 0.9);
  assert.deepEqual([r.t, r.v, r.forecast], [600, 16, false]);
  // Value above the scale stays inside the box.
  assert.equal(scrubValue({ ...m, hi: 10 }, 0.5).y, 0);
  // No points / bad input: nothing.
  assert.equal(scrubValue({ ...m, pts: [] }, 0.5), null);
  assert.equal(scrubValue(null, 0.5), null);
  assert.equal(scrubValue(m, NaN), null);
  // Works on a tween frame (the model between two states).
  const { tweenChart } = Card.logic;
  const m2 = { ...m, extra: [], pts: [...m.pts, [660, 17]] };
  const frame = tweenChart({ ...m, extra: [] }, m2, 0.5);
  assert.ok(scrubValue(frame, 0.5).v > 0);
  // Card: marks follow the model, label text, forecast mark, hide, re-apply
  // after a morph reset (stubbed scrub elements).
  const card = new Card();
  card._hass = { language: "en", locale: { time_format: "24" }, config: { unit_system: { temperature: "°C" } } };
  const el = () => ({ className: "x", style: {}, firstChild: { nodeValue: " " } });
  const els = { chart: {}, line: el(), dot: el(), bubble: el(), text: el() };
  card._scrubParts = () => els;
  card._chartShown = { ...m, unit: "°C" };
  card._scrub = { el: els.chart, frac: 0.375 };
  card._scrubApply();
  assert.match(els.text.firstChild.nodeValue, /^\d\d:\d\d · 14\.5\u00a0°C$/);
  assert.equal(els.dot.className, "x on");
  assert.equal(els.bubble.style.transform, "translateX(-37.50%)");
  card._scrub.frac = 0.75;
  card._scrubApply();
  assert.match(els.text.firstChild.nodeValue, /^Forecast\u00a0\d\d:\d\d · ≈19\.0\u00a0°C$/);
  assert.equal(els.line.className, "x on fc");
  els.line.className = "x"; // a morph resets it to the markup
  card._scrubApply();
  assert.equal(els.line.className, "x on fc");
  card._scrubEnd();
  assert.equal(els.line.className, "x");
  assert.equal(card._scrub, null);
  scenarios++;
}

// 29. Scrub bubble avoids the labels, deferred structure change, pointer ids.
{
  const { scrubPlace } = Card.logic;
  const cr = { left: 0, top: 0, width: 300, height: 160 };
  const label = { left: 4, right: 80, top: 8, bottom: 26, width: 76 }; // top left
  // Over the label (left third): the other row; away from it: unchanged.
  assert.equal(scrubPlace(cr, [label], { w: 100, h: 22 }, 0.1, 0.5, false).low, true);
  assert.equal(scrubPlace(cr, [label], { w: 100, h: 22 }, 0.9, 0.5, false).low, false);
  // Label at the bottom, the preferred low row hits it: top.
  const lowLabel = { left: 4, right: 80, top: 130, bottom: 150, width: 76 };
  assert.equal(scrubPlace(cr, [lowLabel], { w: 100, h: 22 }, 0, 0.5, true).low, false);
  // Both rows blocked / nothing to avoid / no size: the preferred row.
  assert.equal(scrubPlace(cr, [label, lowLabel], { w: 100, h: 22 }, 0, 0.5, false).low, false);
  assert.equal(scrubPlace(cr, [], { w: 100, h: 22 }, 0, 0.5, true).low, true);
  assert.equal(scrubPlace(cr, [label], { w: 0, h: 0 }, 0, 0.5, false).low, false);
  // Deferred structure change: the chart keeps the model that is drawn.
  const card = new Card();
  card._chartShown = { id: "old" };
  card._chartNext = { id: "new" };
  card._scrubDeferred = true;
  assert.equal(card._chartAnimate({}), "deferred");
  assert.equal(card._chartShown.id, "old");
  // Pointer ids: another pointer's up / cancel does not end the scrub.
  card._scrub = { el: {}, id: 7, type: "touch", frac: 0.5 };
  card._scrubUp({ type: "pointerup", pointerType: "touch", pointerId: 8 });
  assert.ok(card._scrub, "other pointer ignored");
  card._scrubUp({ type: "pointercancel", pointerType: "touch", pointerId: 7 });
  assert.equal(card._scrub, null);
  // A second finger does not take the scrub over.
  card._chartShown = { id: "x" };
  const chart = { getBoundingClientRect: () => ({ left: 0, width: 100 }) };
  card._scrubParts = () => null;
  card._scrubDown({ pointerType: "touch", pointerId: 1, clientX: 10, target: { closest: () => chart } });
  card._scrubDown({ pointerType: "touch", pointerId: 2, clientX: 90, target: { closest: () => chart } });
  assert.equal(card._scrub.id, 1);
  assert.equal(card._scrub.frac, 0.1);
  scenarios++;
}

// 30. 0.5.1b3: the scrub bubble covers neither the dot nor a label, at every
// position. The harness has no layout engine: the real _scrubApply runs on
// stubbed elements (chart rect, label rects, bubble size) and the bubble's
// rect is derived from what it wrote (left, transform, row and side classes,
// top in px, the side margin of the card's CSS). Sizes measured in headless
// Chromium on the real card: the bubble is 22.6 px high and 103.5 px wide
// ("08:00 · 8,4 °C"), 163.9 (en) / 168.9 (de) px with "Forecast" and a 24 h
// clock, 186-198 px with a 12 h clock ("Forecast 12:00 AM · ≈19,0 °C"); the
// goal label is 83.3 (en) / 68.3 (de) x 15 px at the left edge, the
// pre-alarm label 107-119 x 15 px; chart 272 x 180 (320 px viewport), 327 x
// 180 (375 px), 342 x 180 (390 px) and 670 x 260 px (1180 px viewport).
// The flat and early models put the dot low at the start of the forecast
// with the goal label at the top: neither row, nor either side of the line
// is free there, only the centred bubble at another height.
{
  const css = readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "custom_components", "inkbird_thermometer", "www", "inkbird-cook-card.js"), "utf8");
  const sideMargin = Number((css.match(/\.scrub-bubble\.side-r \{ margin-left: (\d+)px/) || [])[1] || 0);
  const sideMarginL = Number((css.match(/\.scrub-bubble\.side-l \{ margin-left: -(\d+)px/) || [])[1] || 0);
  assert.equal(sideMargin, Card.logic.SCRUB_GAP, "CSS side margin == SCRUB_GAP");
  assert.equal(sideMarginL, Card.logic.SCRUB_GAP, "CSS left side margin == SCRUB_GAP");
  // Cold start: the curve starts low and rises; goal label at the top left.
  const cold = { t0: 0, t1: 1000, lo: 0, hi: 100, pts: [[0, 8], [200, 14], [400, 30], [600, 52]], tail: [[600, 52], [1000, 95]] };
  // Flat curve under a far goal, forecast starts at 45 %; early cook (30 min).
  const flat = { t0: 0, t1: 1000, lo: 0, hi: 100, pts: [[0, 5], [450, 6]], tail: [[450, 6], [1000, 15]] };
  const early = { t0: 0, t1: 1000, lo: 6, hi: 91, pts: [[0, 6], [150, 8], [300, 11], [450, 15]], tail: [[450, 15], [1000, 60]] };
  const models = [cold, { ...cold, pts: [[0, 60], [600, 80]], tail: [[600, 80], [1000, 95]] }, flat, early];
  const rect = (left, top, w, h) => ({ left, top, right: left + w, bottom: top + h, width: w, height: h });
  const overlap = (a, b) => a.right > b.left && a.left < b.right && a.bottom > b.top && a.top < b.bottom;
  const BH = 22.6;
  // [chart width, chart height, label sets (en and de widths, pre-alarm)]
  const charts = [[272, 180], [327, 180], [342, 180], [670, 260]];
  const labelSets = (H) => {
    const g = H === 180 ? 15.3 : 21.2;
    const sets = [];
    for (const [gw, pw] of [[83.3, 107], [68.3, 119]]) {
      sets.push([rect(4, g, gw, 15)]); // goal label only
      sets.push([rect(4, g, gw, 15), rect(4, H === 180 ? 135.2 : 194.4, pw, 15)]); // plus a low pre-alarm label
      sets.push([rect(4, H === 180 ? 24.9 : 43.6, gw, 15), rect(4, H === 180 ? 58.7 : 83.9, pw, 15)]); // goal and pre-alarm mid-chart
    }
    sets.push([rect(4, g, 83.3, 15), rect(4, 90, 76, 15), rect(4, H - 24, 76, 15)]); // plus mid and bottom labels
    return sets;
  };
  let checked = 0;
  let centredAnyHeight = 0;
  for (const [W, H] of charts) {
    for (const bw of [103.5, 163.9, 168.9, 186, 198]) {
      for (const m of models) {
        const cr = rect(0, 0, W, H);
        for (const labels of labelSets(H)) {
          const card = new Card();
          card._hass = { language: "en", locale: { time_format: "24" }, config: { unit_system: { temperature: "°C" } } };
          const el = () => ({ className: "x", style: {}, firstChild: { nodeValue: " " } });
          const bubble = { ...el(), offsetWidth: bw, offsetHeight: BH };
          const chart = { getBoundingClientRect: () => cr, querySelectorAll: () => labels.map((r) => ({ getBoundingClientRect: () => r })) };
          const els = { chart, line: el(), dot: el(), bubble, text: el() };
          card._scrubParts = () => els;
          card._chartShown = { ...m, unit: "°C" };
          for (let k = 0; k <= 200; k++) {
            const pct = k / 2;
            card._scrub = { el: chart, frac: pct / 100 };
            card._scrubApply();
            const r = Card.logic.scrubValue(m, pct / 100);
            const cls = bubble.className.split(" ");
            const px = r.x * W;
            const tr = bubble.style.transform;
            const shift = tr === "none" ? 0 : tr.includes("100%") ? bw : r.x * bw;
            const margin = cls.includes("side-r") ? sideMargin : cls.includes("side-l") ? -sideMargin : 0;
            const left = (parseFloat(bubble.style.left) / 100) * W - shift + margin;
            const top = bubble.style.top ? parseFloat(bubble.style.top) : cls.includes("low") ? H - BH : 0;
            const b = rect(left, top, bw, BH);
            const dot = rect(px - 7, r.y * H - 7, 14, 14);
            const where = `W=${W} bw=${bw} pos=${pct}% labels=${JSON.stringify(labels.map((l) => [l.left, l.top, l.width]))} bubble=${JSON.stringify(b)} (${bubble.className})`;
            assert.ok(!overlap(b, dot), `bubble covers the dot: ${where}`);
            labels.forEach((l, i) => assert.ok(!overlap(b, l), `bubble covers label ${i}: ${where}`));
            assert.ok(b.left >= -0.5 && b.right <= W + 0.5, `bubble outside the chart: ${where}`);
            assert.ok(b.top >= -0.5 && b.bottom <= H + 0.5, `bubble above or below the chart: ${where}`);
            if (bubble.style.top && !cls.includes("side-r") && !cls.includes("side-l")) centredAnyHeight++;
            checked++;
          }
        }
      }
    }
  }
  assert.equal(checked, charts.length * 5 * models.length * (2 * 3 + 1) * 201);
  assert.ok(centredAnyHeight > 0, "the centred any-height placement is exercised");
  scenarios++;
}


// 31. The food list: 57 foods in 8 categories (names and members from the
//     presets, only the icons are the card's), Custom is its own view; the
//     tile has the full name, the detail, the start button and the cook card
//     the short one.
{
  const { groupsOf } = Card.logic;
  const { card, html } = await mount(IDLE);
  const groups = groupsOf(PRESETS);
  assert.deepEqual(groups.map((g) => g.id), ["rind", "schwein", "gefluegel", "ente", "lamm", "wild", "fisch", "hack"]);
  assert.deepEqual(groups.map((g) => g.foods.length), [9, 12, 6, 5, 3, 5, 12, 5]);
  const keys = groups.flatMap((g) => g.foods.map((f) => f.key));
  assert.equal(keys.length, 57);
  assert.equal(new Set(keys).size, 57);
  assert.ok(!keys.includes("custom") && !keys.includes("ribs") && !keys.includes("shellfish"), "custom and the legacy foods are no tiles");
  // Every category as the card renders it: a tile per food (full name), the count in the rail.
  let total = 0;
  for (const g of groups) {
    card._onAction("cat", g.id);
    const tiles = [...html().matchAll(/class="ftile[^"]*" data-action="food" data-value="([a-z_]+)"/g)].map((m) => m[1]);
    assert.deepEqual(tiles, g.foods.map((f) => f.key), g.id);
    total += tiles.length;
  }
  assert.equal(total, 57);
  const rail = /<ib-part data-part="rail">([\s\S]*?)<\/ib-part>/.exec(html())[1];
  assert.ok(rail.includes('data-action="cat" data-value="custom"') && rail.includes('data-action="cat" data-value="recent"'));
  for (const name of ["Rind &amp; Kalb", "Ente &amp; Gans", "Wild", "Hack &amp; Wurst", "Fisch &amp; Meer"]) assert.ok(rail.includes(name), name);
  assert.ok(rail.includes('<span class="rc">12</span>') && rail.includes('<span class="rc">3</span>'));
  // Tile: icon, full name, range and number of levels, or the one target.
  card._onAction("cat", "rind");
  assert.ok(html().includes('<span class="tn">Rindersteak (Rumpsteak, Entrecôte, Filet)</span><span class="ts">44–60\u00a0°C · 4 Gargrade</span>'), "full name, range, levels");
  assert.ok(html().includes('<span class="tn">Rinderbraten</span><span class="ts">80\u00a0°C</span>'), "one target: just the value");
  assert.ok(html().includes('<span class="tn">Kalbssteak / -medaillon</span><span class="ts">56–60\u00a0°C · 2 Gargrade</span>'));
  // Short name in the detail and the start button, the full one on the tile only.
  card._onAction("food", "beef_steak");
  assert.ok(html().includes('<div class="fname">Rindersteak</div>') && html().includes("Rindersteak · medium · 55"), "short name");
  assert.ok(!/<div class="fname">Rindersteak \(/.test(html()));
  // English: the English names, short and full.
  const en = await mount(IDLE, { lang: "en" });
  en.card._onAction("cat", "rind");
  en.card._onAction("food", "veal_steak");
  assert.ok(en.html().includes('<span class="tn">Veal steak, medallion</span><span class="ts">56–60\u00a0°C · 2 doneness levels</span>'), "full English name on the tile");
  assert.ok(en.html().includes('<div class="fname">Veal steak</div>') && en.html().includes("Veal steak · medium · 56"), "short English name");
  // Names and members come from the presets, not from the card.
  const renamed = { ...PRESETS, categories: PRESETS.categories.map((c) => (c.key === "lamm" ? { ...c, name: "Lämmchen" } : c)), foods: PRESETS.foods.map((f) => (f.key === "lamb_leg" ? { ...f, name: "Keule" } : f)) };
  const r2 = await mount(IDLE);
  r2.card._presets = renamed;
  r2.card._onAction("cat", "lamm");
  assert.ok(r2.html().includes(">Keule<") && r2.html().includes("Lämmchen"), "name from the presets");
  // Not yet loaded: an empty block that holds the height, no tiles.
  const early = new Card();
  early.setConfig({ entity: E["sensor.temperature"] });
  early._hass = makeHass(IDLE);
  early._render();
  assert.ok(early.shadowRoot.innerHTML.includes('class="idle-ph"') && !early.shadowRoot.innerHTML.includes("data-action=\"food\""));
  scenarios++;
}

// 32. Search: full and short names in both languages, umlauts (ae = ä), any
//     case; hits carry their category; no hit leads to Custom.
{
  const { searchFoods, searchKey } = Card.logic;
  const names = (q, lang = "de") => searchFoods(PRESETS, q, lang).map((h) => h.food.key);
  assert.deepEqual(names("Rindersteak"), ["beef_steak"]);
  assert.deepEqual(names("steak"), ["beef_steak", "veal_steak"], "in list order");
  assert.deepEqual(names("STEAK"), names("steak"), "upper case");
  assert.deepEqual(names("haehnchen"), ["chicken_breast", "chicken_thigh", "chicken_whole"], "ae = ä");
  assert.deepEqual(names("hähnchen"), names("haehnchen"));
  assert.deepEqual(names("hahnchen"), names("haehnchen"), "umlaut dropped");
  assert.deepEqual(names("gefluegel"), ["ground_poultry"], "ue = ü (the word, not the category)");
  assert.deepEqual(names("Wuerstchen"), [], "no such word");
  assert.deepEqual(names("wurst"), ["sausage_raw"]);
  assert.deepEqual(names("weiss"), [], "no food");
  assert.deepEqual(names("ente"), ["duck_breast", "duck_legs", "duck_whole"]);
  // English names are found in German, shown as "found as"; and the other way round.
  assert.deepEqual(names("salmon"), ["salmon"]);
  assert.equal(searchFoods(PRESETS, "salmon")[0].via, "Salmon");
  assert.deepEqual(names("veal"), ["veal_steak", "veal_roast", "veal_shank"]);
  assert.equal(searchFoods(PRESETS, "veal")[0].via, "Veal steak", "the short English name");
  assert.deepEqual(names("chicken", "en"), ["chicken_breast", "chicken_thigh", "chicken_whole"]);
  assert.equal(searchFoods(PRESETS, "chicken", "en")[0].via, "", "the shown name needs no note");
  assert.deepEqual(names("Rindersteak", "en"), ["beef_steak"]);
  assert.equal(searchFoods(PRESETS, "Rindersteak", "en")[0].via, "Rindersteak", "found as the German short name");
  assert.deepEqual(names("   "), [], "blank");
  assert.ok(!names("steak").includes("custom") && !names("e").includes("custom"), "Custom is no hit");
  assert.equal(searchKey("Größe"), "grosse");
  // The card: lupe, field, hits with category and temperatures, "found as" note.
  const { card, html } = await mount(IDLE);
  assert.ok(html().includes('data-action="search-open"') && html().includes('aria-label="In allen Kategorien suchen"'), "the lupe, a button with a label");
  assert.ok(!html().includes('data-field="search-head"'), "field closed");
  card._onAction("search-open");
  assert.ok(html().includes('data-field="search-head"') && html().includes('data-action="search-close"'));
  card._onAction("search", "steak");
  let h = html();
  assert.ok(h.includes("Treffer für „steak“") && h.includes("2 Treffer in allen Gruppen"));
  assert.ok(h.includes("Rind &amp; Kalb · 44–60\u00a0°C · 4 Gargrade</span>"), "category, range, no note on a name hit");
  card._onAction("search", "salmon");
  assert.ok(html().includes("gefunden als „Salmon“"), "found as the English name");
  assert.equal(card._view(), "list");
  assert.ok(!/class="rbtn sel"/.test(html()), "the category rail has no selection while searching");
  card._onAction("search", "zzz");
  h = html();
  assert.ok(h.includes("Kein Gargut gefunden. Für einen freien Wert:") && h.includes('data-action="cat" data-value="custom"'), "way to Custom");
  card._onAction("search", "ae");
  assert.ok(html().includes("Treffer für"));
  card._onAction("search-close");
  assert.equal(card._ui.query, "");
  assert.ok(!html().includes("Treffer für") && html().includes('data-action="search-open"'));
  // Picking a hit selects it; a food with one target has no level.
  card._onAction("search-open");
  card._onAction("search", "haehnchen");
  card._onAction("food", "chicken_breast");
  assert.equal(card._sel.food, "chicken_breast");
  assert.equal(card._sel.doneness, null, "one target, no level");
  // The field's event path: input -> search.
  card._onAction("search", "");
  card.shadowRoot.dispatch("input", { target: { dataset: { field: "search-head" }, value: "lachs", validity: {} } });
  assert.equal(card._ui.query, "lachs");
  assert.ok(html().includes(">Lachs<"));
  // English texts.
  const en = await mount(IDLE, { lang: "en" });
  en.card._onAction("search", "steak");
  assert.ok(en.html().includes("Results for “steak”") && en.html().includes("2 results in all groups"));
  en.card._onAction("search", "rindersteak");
  assert.ok(en.html().includes("found as “Rindersteak”") && en.html().includes("1 result in all groups"));
  scenarios++;
}

// 33. Start button: the summary of what is sent, or what is missing; the
//     oven line; English doneness names in both languages.
{
  const { card, hass, html } = await mount(IDLE);
  const start = () => /<ib-part data-part="start">([\s\S]*?)<\/ib-part>/.exec(html())[1];
  assert.ok(start().includes("Gargut wählen") && start().includes("dann hier starten") && start().includes(" disabled"));
  store.data.clear();
  card._onAction("food", "beef_steak");
  assert.ok(start().includes("Rindersteak · medium · 55\u00a0°C") && start().includes("ohne Garraum") && !start().includes(" disabled"));
  // The doneness names are English words in German, too.
  for (const [k, n] of [["rare", "rare"], ["medium_rare", "medium rare"], ["medium", "medium"], ["well_done", "well done"]]) {
    card._onAction("doneness", k);
    assert.ok(html().includes(`<span class="rn1">${n}</span><span class="rn2"></span>`), n);
    assert.ok(start().includes(` · ${n} · `), n);
  }
  card._onAction("oven-toggle");
  assert.ok(start().includes("Garraum 160\u00a0°C"));
  // A food with a missing level: the slot is hatched and locked.
  card._onAction("food", "veal_steak");
  assert.ok(/data-action="doneness" data-value="rare" disabled/.test(html()) && /data-action="doneness" data-value="medium_rare" disabled/.test(html()) && /class="seg off"/.test(html()));
  assert.ok(html().includes("nicht verfügbar"));
  assert.equal((html().match(/class="seg[ "]/g) || []).length, 4, "four slots");
  // Without a level the start is locked and says what is missing.
  card._sel.doneness = null;
  card._render();
  assert.ok(start().includes("Kalbssteak · Gargrad wählen") && start().includes("Gargrad fehlt noch") && start().includes(" disabled"));
  // Custom: the values in the summary.
  card._onAction("food", "custom");
  card._onAction("pre-toggle");
  card._onAction("oven-toggle"); // the custom values start without an oven
  assert.ok(start().includes("Eigene · Ziel 60\u00a0°C") && start().includes("Vorwarnung bei 55\u00a0°C · Garraum 160\u00a0°C"));
  card._onAction("mode", "range");
  assert.ok(start().includes("Eigene · Bereich 50–60\u00a0°C"));
  card._onAction("mode", "low");
  assert.ok(start().includes("Eigene · ab 50\u00a0°C"));
  card._onAction("mode", "target");
  await card._onAction("start");
  assert.equal(hass.calls.at(-1).data.pre_alarm, 5);
  // The English card: the same level names.
  const en = await mount(IDLE, { lang: "en" });
  en.card._onAction("food", "lamb_rack");
  assert.ok(en.html().includes('<span class="l1">medium rare</span>') && en.html().includes('<span class="l1">well done</span>'));
  scenarios++;
}

// 34. Recent: subscription with the entry id from the session, taking over a
//     start (preset, custom, oven), live pushes, items the presets lack,
//     no stale list.
{
  const RECENT = [
    { food: "beef_steak", doneness: "medium_rare", custom: null, oven_temperature: null, at: "2026-12-06T10:00:00Z" },
    { food: "chicken_breast", doneness: null, custom: null, oven_temperature: 180, at: "2026-12-05T10:00:00Z" },
    { food: "custom", doneness: null, custom: { mode: "range", target: 70, low: 60, pre_alarm: 0 }, oven_temperature: 120, at: "2026-12-04T10:00:00Z" },
    { food: "ribs", doneness: null, custom: null, oven_temperature: null, at: "2026-12-03T10:00:00Z" },
    { food: "ghost", doneness: null, custom: null, oven_temperature: null, at: "2026-12-02T10:00:00Z" },
  ];
  const { recentItems } = Card.logic;
  const items = recentItems(RECENT, PRESETS);
  assert.deepEqual(items.map((i) => [i.food.key, i.doneness, i.oven]), [["beef_steak", "medium_rare", null], ["chicken_breast", null, 180], ["custom", null, 120]], "ribs (readable only) and an unknown food are dropped");
  assert.deepEqual(items[2].custom, { mode: "range", target: 70, low: 60, pre: 0 });
  assert.deepEqual(recentItems([{ food: "beef_steak", doneness: null }], PRESETS), [], "a food with levels needs its level");
  assert.deepEqual(recentItems([{ food: "veal_steak", doneness: "rare" }], PRESETS), [], "a level the food does not have");
  assert.equal(recentItems([{ food: "chicken_breast", doneness: null }], PRESETS)[0].doneness, null, "one target: no level");
  assert.deepEqual(recentItems(null, PRESETS), []);
  const hass = makeHass(IDLE);
  // The first answer is held back to see the waiting state.
  let answer;
  hass.connection.subscribeMessage = async (cb, msg) => {
    hass.ws.push(msg);
    hass.pushRecent = (list) => cb({ entry_id: "e", recent: list });
    answer = () => cb({ entry_id: "e", recent: RECENT });
    return () => hass.ws.push({ unsubscribed: true });
  };
  const card = new Card();
  card.setConfig({ entity: E["sensor.temperature"] });
  card.hass = hass;
  assert.equal(card._recent, null, "no list before the answer");
  await flush();
  await flush();
  card._onAction("cat", "recent");
  assert.equal(card._recent, null);
  assert.ok(card.shadowRoot.innerHTML.includes('class="rph"'), "empty rows hold the height");
  answer();
  const sub = hass.ws.find((m) => m.type === "inkbird_thermometer/recent");
  assert.deepEqual(sub, { type: "inkbird_thermometer/recent", entry_id: "e", subscribe: true }, "subscribed with the entry id of the session");
  assert.equal(hass.ws.filter((m) => m.type === "inkbird_thermometer/recent").length, 1, "once");
  const html = () => card.shadowRoot.innerHTML;
  assert.ok(html().includes("Zuletzt gegart") && html().includes("Ein Tipp übernimmt alles"));
  assert.ok(html().includes("medium rare · 48\u00a0°C</span>") && html().includes("75\u00a0°C · Garraum 180\u00a0°C"));
  assert.ok(html().includes("Eigene Temperatur") && html().includes("Bereich 60–70 °C · Garraum 120 °C"));
  assert.equal((html().match(/data-action="recent"/g) || []).length, 3);
  // A tap takes everything over and starts nothing.
  card._onAction("recent", "1");
  assert.deepEqual([card._sel.food, card._sel.doneness, card._sel.oven], ["chicken_breast", null, "180"]);
  assert.equal(hass.calls.length, 0, "starting is a tap of its own");
  assert.ok(/data-action="recent" data-value="1" aria-pressed="true"/.test(html()), "marked as taken");
  assert.ok(html().includes("Hähnchenbrust") && html().includes("Garraum 180\u00a0°C"));
  await card._onAction("start");
  assert.deepEqual(hass.calls.at(-1).data, { food: "chicken_breast", oven_temperature: 180 });
  card._onAction("recent", "0");
  assert.deepEqual([card._sel.food, card._sel.doneness, card._sel.oven], ["beef_steak", "medium_rare", ""], "no oven: switched off");
  // Custom: mode, values, oven.
  card._onAction("recent", "2");
  assert.deepEqual([card._sel.food, card._sel.mode, card._sel.target, card._sel.low, card._sel.pre, card._sel.oven], ["custom", "range", 70, 60, 0, "120"]);
  assert.equal(card._view(), "detail");
  await card._onAction("start");
  assert.deepEqual(hass.calls.at(-1).data, { food: "custom", target: 70, mode: "range", pre_alarm: 0, low: 60, oven_temperature: 120 });
  // The oven of the newest start with one is the default of the switch.
  card._onAction("recent", "0"); // no oven
  card._onAction("oven-toggle");
  assert.equal(card._sel.oven, "180");
  // A change reaches the card without reloading.
  hass.pushRecent([RECENT[1]]);
  assert.equal((html().match(/data-action="recent"/g) || []).length, 1);
  hass.pushRecent([]);
  assert.ok(html().includes("Noch keine Garung gestartet."));
  // Another connection: the old list is dropped, subscribed again.
  const hass2 = makeHass(IDLE);
  let answer2;
  hass2.connection.subscribeMessage = async (cb) => {
    answer2 = () => cb({ entry_id: "e", recent: [RECENT[0]] });
    return () => hass2.ws.push({ unsubscribed: true });
  };
  card.hass = hass2;
  assert.equal(card._recent, null, "never the list of another connection");
  await flush();
  assert.equal(card._recent, null, "still waiting");
  answer2();
  assert.equal(card._recent.length, 1);
  // Off the page: unsubscribed.
  card.disconnectedCallback();
  assert.ok(hass2.ws.some((m) => m.unsubscribed));
  // Deg F: the values of a start in the display units.
  const f = makeHass(IDLE, { unit: "°F" });
  f.recent = [RECENT[2]];
  const fc = new Card();
  fc.setConfig({ entity: E["sensor.temperature"] });
  fc.hass = f;
  await flush();
  await flush();
  fc._onAction("recent", "0");
  assert.deepEqual([fc._sel.target, fc._sel.low, fc._sel.oven], [158, 140, "248"]);
  // Without subscribeMessage the list is asked for once.
  const old = makeHass(IDLE);
  old.recent = [RECENT[0]];
  delete old.connection.subscribeMessage;
  old.callWS = ((orig) => async (msg) => (msg.type === "inkbird_thermometer/recent" ? { entry_id: "e", recent: old.recent } : orig(msg)))(old.callWS);
  const oc = new Card();
  oc.setConfig({ entity: E["sensor.temperature"] });
  oc.hass = old;
  await flush();
  await flush();
  assert.equal(oc._recent.length, 1);
  scenarios++;
}

// 35. Temperature bar: a tap sets the nearest handle, a drag moves it (whole
//     degrees, on window listeners), limits; steppers stay; the same bar in
//     the running settings.
{
  const { trackValue, trackHandles, trackNearest, trackSet, LIMITS } = Card.logic;
  const lim = LIMITS["°C"];
  const rect = { left: 100, width: 332 }; // 300 px between the 16 px paddings = 2 px per deg C
  assert.equal(trackValue(100 + 16 + 120, rect, lim), 60);
  assert.equal(trackValue(100 + 16 + 121, rect, lim), 61, "rounded to whole degrees");
  assert.equal(trackValue(0, rect, lim), 0, "left of the bar: the limit");
  assert.equal(trackValue(9999, rect, lim), 150, "right of the bar: the limit");
  assert.deepEqual(trackHandles({ mode: "target", target: 60, low: 50, pre: 5 }), [{ id: "target", v: 60 }, { id: "pre", v: 55 }]);
  assert.deepEqual(trackHandles({ mode: "target", target: 60, low: 50, pre: 0 }), [{ id: "target", v: 60 }]);
  assert.deepEqual(trackHandles({ mode: "range", target: 60, low: 50, pre: 5 }), [{ id: "low", v: 50 }, { id: "target", v: 60 }]);
  assert.deepEqual(trackHandles({ mode: "low", target: 60, low: 50, pre: 5 }), [{ id: "low", v: 50 }]);
  assert.equal(trackNearest(trackHandles({ mode: "range", target: 60, low: 50, pre: 0 }), 54).id, "low");
  assert.equal(trackNearest(trackHandles({ mode: "range", target: 60, low: 50, pre: 0 }), 56).id, "target");
  // trackSet limits.
  let s = { mode: "range", target: 60, low: 50, pre: 0 };
  trackSet(s, "low", 99, lim);
  assert.equal(s.low, 59, "lower limit at most target - 1");
  trackSet(s, "target", 10, lim);
  assert.equal(s.target, 60, "target at least low + 1");
  s = { mode: "low", target: 60, low: 50, pre: 0 };
  trackSet(s, "low", 999, lim);
  assert.equal(s.low, 150, "alone: up to the limit");
  trackSet(s, "low", -5, lim);
  assert.equal(s.low, 0);

  const { card, hass, html } = await mount(IDLE);
  const root = card.shadowRoot;
  card._onAction("food", "custom");
  assert.ok(html().includes('data-track=""') && html().includes('aria-hidden="true"'), "the bar, hidden from assistive technology");
  const track = { dataset: { track: "" }, getBoundingClientRect: () => rect };
  const x = (v) => 100 + 16 + v * 2;
  const down = (v, id = 1) => root.dispatch("pointerdown", { composedPath: () => [track], target: track, button: 0, pointerType: "mouse", pointerId: id, clientX: x(v) });
  // Target 60 with the pre-alarm point at 55 (handles at 60 and 55).
  card._onAction("pre-toggle");
  assert.equal(card._sel.pre, 5);
  down(100);
  assert.equal(card._sel.target, 100, "a tap sets the nearest handle");
  assert.equal(card._sel.pre, 5, "the pre-alarm distance stays");
  winDispatch("pointerup", { pointerId: 1 });
  down(20);
  assert.equal(card._sel.pre, 80, "nearest handle is the pre-alarm point (95): distance 100 - 20");
  assert.equal(card._sel.target, 100);
  winDispatch("pointerup", { pointerId: 1 });
  // Drag.
  card._sel.pre = 5;
  down(100);
  assert.ok(card._drag, "drag running");
  winDispatch("pointermove", { pointerId: 1, clientX: x(110) });
  assert.equal(card._sel.target, 110);
  winDispatch("pointermove", { pointerId: 1, clientX: x(75.4) });
  assert.equal(card._sel.target, 75, "whole degrees");
  assert.equal(card._sel.pre, 5);
  winDispatch("pointermove", { pointerId: 2, clientX: x(10) }); // another pointer
  assert.equal(card._sel.target, 75);
  winDispatch("pointermove", { pointerId: 1, clientX: x(400) }); // far right of the bar, still dragging
  assert.equal(card._sel.target, 150, "limit");
  winDispatch("pointermove", { pointerId: 1, clientX: x(3) });
  assert.equal(card._sel.target, 3);
  assert.equal(card._sel.pre, 2, "pre-alarm at most target - 1");
  winDispatch("pointerup", { pointerId: 1 });
  assert.equal(card._drag, null);
  assert.equal(winCount("pointermove") + winCount("pointerup"), 0, "window listeners removed");
  winDispatch("pointermove", { pointerId: 1, clientX: x(90) });
  assert.equal(card._sel.target, 3, "no move after the release");
  // Bar content follows: labels, handles.
  const bar = () => /<ib-part data-part="track">([\s\S]*?)<\/ib-part>/.exec(html())[1];
  assert.ok(bar().includes("Ziel 3\u00a0°C") && bar().includes("Vorwarnung 1\u00a0°C") && (bar().match(/class="grip"/g) || []).length === 2);
  // The pre-alarm point stays between 1 and target - 1.
  down(3);
  winDispatch("pointermove", { pointerId: 1, clientX: x(0) });
  winDispatch("pointerup", { pointerId: 1 });
  assert.equal(card._sel.target, 0);
  assert.equal(card._sel.pre, 0, "target 0: no room for a pre-alarm, switched off");
  assert.ok(/data-action="pre-toggle" disabled/.test(html()), "cannot be switched on");
  // A tap that starts outside any bar does nothing.
  const before = JSON.stringify(card._sel);
  root.dispatch("pointerdown", { composedPath: () => [{ dataset: {} }], target: {}, button: 0, pointerType: "mouse", pointerId: 1, clientX: 5 });
  assert.equal(JSON.stringify(card._sel), before);
  // Range: two handles, tap near each; mode low: one.
  card._onAction("target", "5");
  card._onAction("target", "5");
  card._onAction("mode", "range");
  const { low, target } = card._sel;
  down(low + 1);
  winDispatch("pointermove", { pointerId: 1, clientX: x(low + 6) });
  winDispatch("pointerup", { pointerId: 1 });
  assert.ok(card._sel.low > low || card._sel.low === target - 1);
  card._onAction("mode", "low");
  down(100);
  winDispatch("pointerup", { pointerId: 1 });
  assert.equal(card._sel.low, 100);
  assert.deepEqual(trackHandles(card._sel), [{ id: "low", v: 100 }]);
  // Start sends the bar's values.
  await card._onAction("start");
  assert.deepEqual(hass.calls.at(-1).data, { food: "custom", low: 100, mode: "low", pre_alarm: 0 });

  // deg F: limits 32..302.
  const f = await mount(IDLE, { unit: "°F" });
  f.card._onAction("food", "custom");
  const ftrack = { dataset: { track: "" }, getBoundingClientRect: () => ({ left: 0, width: 332 }) };
  f.card.shadowRoot.dispatch("pointerdown", { composedPath: () => [ftrack], target: ftrack, button: 0, pointerType: "mouse", pointerId: 1, clientX: 16 + 300 });
  winDispatch("pointerup", { pointerId: 1 });
  assert.equal(f.card._sel.target, 302);
  assert.ok(f.html().includes("32 °F") && f.html().includes("302 °F"), "end values of the bar");

  // The running settings: the same bar, prefix edit-, a copy of the running values.
  const now = Date.now();
  const run = {
    ...IDLE,
    "sensor.temperature": { state: "45.0", last_updated: new Date(now).toISOString() },
    "sensor.cook_start": new Date(now - 20 * 60000).toISOString(),
    "sensor.cook_food": "custom",
    "sensor.cook_eta": "estimating",
    "select.alarm_mode": "target",
    "number.target_temperature": "60",
    "number.low_temperature": "50",
    "number.pre_alarm": "5",
  };
  const r = await mount(run, { history: [{ s: "20.0", lu: (now - 19 * 60000) / 1000 }] });
  r.card._onAction("settings-toggle");
  assert.ok(r.html().includes('data-track="edit-"') && r.html().includes("Vorwarnung 55 °C"), "the bar with the running values");
  const etrack = { dataset: { track: "edit-" }, getBoundingClientRect: () => rect };
  r.card.shadowRoot.dispatch("pointerdown", { composedPath: () => [etrack], target: etrack, button: 0, pointerType: "mouse", pointerId: 1, clientX: x(70) });
  winDispatch("pointerup", { pointerId: 1 });
  assert.equal(r.card._edit.target, 70);
  assert.equal(r.card._sel.target, 60, "the start form is untouched");
  assert.ok(/<ib-part data-part="edit-track">[\s\S]*Ziel 70 °C/.test(r.html()));
  await r.card._onAction("edit-apply");
  assert.deepEqual(r.hass.calls.at(-1).data, { target: 70 });
  scenarios++;
}

// 36. Pre-alarm: 1-140 deg C, at most target - 1, only in mode Target; the
//     steppers and the switch; whole deg C to the services.
{
  const { card, hass, html } = await mount(IDLE);
  card._onAction("food", "custom");
  assert.equal(card._sel.pre, 0);
  assert.ok(html().includes('aria-checked="false"') && html().includes(">Aus<"), "off");
  card._onAction("pre-toggle");
  assert.equal(card._sel.pre, 5);
  assert.ok(html().includes("5 °C vor Ziel · bei 55 °C"), "status line");
  card._onAction("pre", "-1");
  card._onAction("pre", "-5");
  assert.equal(card._sel.pre, 1, "at least 1");
  card._onAction("pre", "1");
  card._onAction("pre", "5");
  card._onAction("pre", "5");
  assert.equal(card._sel.pre, 12);
  // At most target - 1.
  card._onAction("target", "-5");
  card._onAction("target", "-5");
  assert.equal(card._sel.target, 50);
  for (let i = 0; i < 30; i++) card._onAction("pre", "5");
  assert.equal(card._sel.pre, 49, "target - 1");
  // A target step pulls it along; below 2 there is no room.
  card._onAction("target", "-5");
  assert.equal(card._sel.pre, 44);
  // Up to 140 with a high target.
  const high = await mount(IDLE);
  high.card._onAction("food", "custom");
  for (let i = 0; i < 30; i++) high.card._onAction("target", "5");
  assert.equal(high.card._sel.target, 150);
  high.card._onAction("pre-toggle");
  for (let i = 0; i < 40; i++) high.card._onAction("pre", "5");
  assert.equal(high.card._sel.pre, 140, "upper limit 140");
  assert.equal(startPayload(high.card._sel, PRESETS).pre_alarm, 140);
  assert.ok(high.html().includes("1–140 °C"), "the range is named");
  // Locked outside Target: switch disabled, note, nothing sent.
  card._onAction("mode", "low");
  assert.ok(/data-action="pre-toggle" disabled/.test(html()) && html().includes("Vorwarnung gibt es nur im Modus Ziel."));
  card._onAction("pre-toggle");
  assert.equal(card._sel.pre, 44, "a locked switch changes nothing");
  assert.equal(startPayload(card._sel, PRESETS).pre_alarm, 0);
  card._onAction("mode", "range");
  assert.equal(startPayload(card._sel, PRESETS).pre_alarm, 0);
  // The block keeps its place: the same pre-alarm block markup size class in every state.
  assert.ok(Card.logic.STYLE.includes(".preblock { display: flex; flex-direction: column; gap: 8px; min-height: 124px; }"));
  // Whole deg C in the service, also in deg F (9 deg F = 5 deg C).
  const f = await mount(IDLE, { unit: "°F" });
  f.card._onAction("food", "custom");
  f.card._onAction("pre-toggle");
  assert.equal(f.card._sel.pre, 9);
  assert.equal(startPayload(f.card._sel, PRESETS, "°F").pre_alarm, 5);
  assert.equal(Card.logic.preToC(2, "°F"), 1);
  assert.equal(Card.logic.preToC(252, "°F"), 140);
  assert.equal(Card.logic.preFromC(140, "°F"), 252);
  // Old string values of the entity / session are still understood.
  assert.equal(preAlarmKey({ state: "30" }, null), 30);
  assert.equal(preAlarmKey({ state: "7" }, null), 7, "a free value");
  assert.equal(preAlarmKey({ state: "141" }, { pre_alarm: 3 }), 3, "out of range: the session");
  scenarios++;
}

// 37. Settings of a running custom cook: the same controls as the start form
//     (modes with descriptions, bar, steppers, pre-alarm switch), Apply sends
//     numbers.
{
  const now = Date.now();
  const run = {
    ...IDLE,
    "sensor.temperature": { state: "45.0", last_updated: new Date(now).toISOString() },
    "sensor.cook_start": new Date(now - 20 * 60000).toISOString(),
    "sensor.cook_food": "custom",
    "sensor.cook_eta": "estimating",
    "select.alarm_mode": "target",
    "number.target_temperature": "60",
    "number.low_temperature": "50",
    "number.pre_alarm": "7",
  };
  const r = await mount(run, { history: [{ s: "20.0", lu: (now - 19 * 60000) / 1000 }] });
  r.card._onAction("settings-toggle");
  const h = r.html();
  const idle = (await mount(IDLE)).card;
  idle._onAction("food", "custom");
  const strip = (x) => x.replace(/data-action="(edit-)?/g, 'data-action="').replace(/data-part="(edit-)?/g, 'data-part="').replace(/data-track="(edit-)?"/g, 'data-track=""');
  const cust = (x) => strip(/<div class="cust">[\s\S]*?<\/ib-part><\/div><\/div>/.exec(x)[0]).replace(/<ib-part data-part="track">[\s\S]*?<\/ib-part>/, "").replace(/<ib-part data-part="[a-z-]+-val">[\s\S]*?<\/ib-part>/g, "").replace(/aria-checked="\w+"/g, "").replace(/ class="(mbtn|sw)( sel| on)?"/g, "").replace(/ disabled/g, "");
  assert.equal(cust(h).length > 400, true);
  for (const part of ["mbtn", "nstep", "swrow", "track", "thint", "preblock", "lbl", "nspn"]) assert.ok(h.includes(`class="${part}`) || h.includes(`"${part} `) || h.includes(part), part);
  assert.ok(h.includes("Meldet, wenn das Ziel erreicht ist") && h.includes("Kerntemperatur"), "mode texts and hints as in the start form");
  assert.ok(/data-part="edit-pre-val"><span class="nval">7 °C/.test(h), "the device's 7 deg C pre-alarm, a free value");
  r.card._onAction("edit-pre", "5");
  await r.card._onAction("edit-apply");
  assert.deepEqual(r.hass.calls.at(-1).data, { pre_alarm: 12 }, "a number, deg C");
  // Switch off: 0.
  r.card._onAction("settings-toggle");
  r.card._onAction("edit-pre-toggle");
  assert.equal(r.card._edit.pre, 0);
  await r.card._onAction("edit-apply");
  assert.deepEqual(r.hass.calls.at(-1).data, { pre_alarm: 0 });
  // Switch on again: the default; limits like the form (below the target).
  r.card._onAction("settings-toggle");
  r.card._onAction("edit-target", "-5");
  for (let i = 0; i < 30; i++) r.card._onAction("edit-target", "-5");
  assert.equal(r.card._edit.target, 0);
  assert.ok(/data-action="edit-pre-toggle" disabled/.test(r.html()));
  scenarios++;
}

// 38. Design rules of the picker: tokens only, the lupe is an icon button with
//     a label and no background, no developer hints in the markup.
{
  const css = Card.logic.STYLE;
  const rule = (sel) => css.slice(css.indexOf(`\n  ${sel} {`)).split("}")[0];
  assert.ok(/background: none/.test(rule(".lupe, .sx")) && !/border:\s*\d/.test(rule(".lupe, .sx")), "no background, no frame on the lupe");
  assert.ok(!css.includes("--input-fill-color") && !css.includes("--mdc-text-field-fill-color"));
  assert.ok(!/card-mod|card_mod/i.test(readFileSync(CARD_FILE, "utf8").replace(/^ \*.*$/gm, "")), "no card-mod");
  const { card, html } = await mount(IDLE);
  for (const id of [...Card.logic.groupsOf(PRESETS).map((g) => g.id), "recent", "custom"]) {
    card._onAction("cat", id);
    for (const word of ["ungetestet", "untested", "Protokoll", "protocol", "Tabelle", "App-Wert", "Inkbird-App"]) assert.ok(!html().includes(word), `${id}: ${word}`);
  }
  assert.ok(!/confirm|bestätig/i.test(html()));
  // All new strings in both languages.
  const { STRINGS } = Card.logic;
  assert.deepEqual(Object.keys(STRINGS.de).sort(), Object.keys(STRINGS.en).sort());
  // The lupe: a button with a label, in a part of its own (the head).
  assert.ok(/<button class="lupe" data-action="search-open" aria-label="In allen Kategorien suchen">/.test(html()));
  // Wide / narrow: the same markup, the view is set on the element.
  card._onAction("cat", "rind");
  assert.equal(card._view(), "list");
  card._onAction("food", "beef_steak");
  assert.equal(card._view(), "detail");
  card._onAction("back");
  assert.equal(card._view(), "list");
  card._onAction("cat", "custom");
  assert.equal(card._view(), "custom");
  card._onAction("back");
  assert.equal(card._view(), "list", "back from Custom: the list of the category before");
  assert.equal(card._ui.cat, "rind");
  scenarios++;
}

// 48. Foods are found by their key: start payload, summary, Custom start,
//     settings of a running custom cook.
{
  const start = (h) => /<ib-part data-part="start">([\s\S]*?)<\/ib-part>/.exec(h)[1];
  const { card, hass, html } = await mount(IDLE);
  store.data.clear();
  // Brisket: one target (85), no level.
  card._onAction("food", "brisket");
  assert.equal(card._sel.food, "brisket");
  assert.equal(card._sel.doneness, null, "one target, no level");
  assert.ok(start(html()).includes("Rinderbrust · 85\u00a0°C"), "summary names the food picked (short name)");
  assert.ok(!start(html()).includes("Hackfleisch"));
  await card._onAction("start");
  assert.deepEqual(hass.calls.at(-1).data, { food: "brisket" });
  // A food late in the list, with levels.
  card._onAction("food", "venison");
  card._onAction("doneness", "medium");
  assert.ok(start(html()).includes("Reh · medium · 55\u00a0°C"));
  await card._onAction("start");
  assert.deepEqual(hass.calls.at(-1).data, { food: "venison", doneness_level: "medium" });
  // Raw sausage: one target (70).
  card._onAction("food", "sausage_raw");
  await card._onAction("start");
  assert.deepEqual(hass.calls.at(-1).data, { food: "sausage_raw" });
  // Pre-alarm: never sent for a food of the list (the integration takes the
  // carry-over distance of the food; 0 would mean off).
  assert.ok(!("pre_alarm" in hass.calls.at(-1).data));
  // Custom: Start is not locked and sends the custom payload.
  card._onAction("food", "custom");
  assert.ok(!/data-action="start" disabled/.test(html()), "Custom: start not locked");
  assert.ok(!html().includes("Gargut wählen"));
  await card._onAction("start");
  assert.equal(hass.calls.at(-1).data.food, "custom");
  assert.equal(hass.calls.at(-1).data.mode, "target");
  // Settings of a running custom cook render and update_cook works.
  const now = Date.now();
  const r = await mount({
    ...IDLE,
    "sensor.temperature": { state: "45.0", last_updated: new Date(now).toISOString() },
    "sensor.cook_start": new Date(now - 20 * 60000).toISOString(),
    "sensor.cook_food": "custom",
    "number.target_temperature": "60",
    "select.alarm_mode": "target",
    "number.pre_alarm": "0",
  });
  assert.ok(r.html().includes('data-action="settings-toggle"'), "settings of the custom cook render");
  r.card._onAction("settings-toggle");
  r.card._onAction("edit-target", "1");
  await r.card._onAction("edit-apply");
  assert.deepEqual(r.hass.calls.at(-1), {
    domain: "inkbird_thermometer",
    service: "update_cook",
    data: { target: 61 },
    target: { device_id: DEV },
  });
  scenarios++;
}

// 49. Fix round 1 (F7): the search field of the wide head is a part of its
//     own; while it has focus the temperature, connection and batteries
//     still update (only that part is kept).
{
  const r = await mount(IDLE);
  const root = r.card.shadowRoot;
  r.card._onAction("search-open");
  // The part that holds the field, as rendered (the whole head before the fix).
  const holder = [...r.html().matchAll(/<ib-part data-part="([^"]+)">((?:(?!<\/ib-part>)[\s\S])*?data-field="search-head"[\s\S]*?)<\/ib-part>/g)].map((m) => m[1])[0];
  assert.ok(holder, "the search field sits in a part");
  const input = { tagName: "INPUT", part: holder, inRoot: true, dataset: { field: "search-head" }, value: "ri", validity: { badInput: false } };
  root.activeElement = input;
  const full = root.fullSets;
  const searchSets = root.partSets[holder] || 0;
  r.hass.states = {
    ...r.hass.states,
    "sensor.grill_temp": { state: "45.3", last_updated: new Date().toISOString() },
    "sensor.grill_probe_bat": { state: "33" },
  };
  r.card.hass = { ...r.hass };
  assert.ok(r.html().includes('data-roll="45,3"'), "temperature updates while the search has focus");
  assert.ok(r.html().includes("Fühler 33 %"), "battery updates too");
  assert.equal(root.fullSets, full, "no full rebuild");
  assert.equal(root.partSets[holder] || 0, searchSets, "the focused search part is untouched");
  scenarios++;
}

// 50. Fix round 1 (F9, F17): a rejected subscription shows the empty state
//     (never placeholder rows for good) and is retried after a back-off; a
//     card pointed at another device forgets the first one.
{
  const realNow = Date.now;
  let clock = realNow();
  Date.now = () => clock;
  try {
    const hass = makeHass(IDLE);
    let attempts = 0;
    hass.connection.subscribeMessage = async (cb, msg) => {
      attempts++;
      hass.ws.push(msg);
      if (attempts === 1) throw new Error("not_found"); // entry still setting up
      cb({ entry_id: "e", recent: [{ food: "beef_steak", doneness: "medium_rare", custom: null, oven_temperature: null, at: "2026-12-06T10:00:00Z" }] });
      return () => hass.ws.push({ unsubscribed: true });
    };
    const card = new Card();
    card.setConfig({ entity: E["sensor.temperature"] });
    card.hass = hass;
    await flush();
    await flush();
    card._onAction("cat", "recent");
    assert.equal(attempts, 1);
    assert.ok(!card.shadowRoot.innerHTML.includes('class="rph"'), "no placeholder rows after a rejection");
    assert.ok(card.shadowRoot.innerHTML.includes("Noch keine Garung gestartet."), "empty state instead");
    card.hass = { ...hass }; // an update inside the back-off: no new attempt
    await flush();
    assert.equal(attempts, 1, "back-off");
    clock += 6000;
    card.hass = { ...hass };
    await flush();
    await flush();
    assert.equal(attempts, 2, "retried after the back-off");
    assert.equal(card._recent.length, 1);
    assert.equal((card.shadowRoot.innerHTML.match(/data-action="recent"/g) || []).length, 1, "the list shows");
    // Another device: entry, recent list and subscription are dropped.
    assert.equal(card._entryId, "e");
    card.setConfig({ entity: "sensor.other_temp" });
    assert.equal(card._entryId, null);
    assert.equal(card._recent, null);
    assert.equal(card._sessionKey, undefined);
    assert.ok(hass.ws.some((m) => m.unsubscribed), "old subscription ended");
    card.setConfig({ entity: "sensor.other_temp" }); // same device again: nothing to reset
    assert.equal(card._sessionKey, undefined);
  } finally {
    Date.now = realNow;
  }
  scenarios++;
}

// 51. Fix round 1 (F12): in deg F the pre-alarm is kept on whole deg C, so the
//     value shown is exactly what the service sends and the device returns.
{
  const { preFromC } = Card.logic;
  const r = await mount(IDLE, { unit: "°F" });
  r.card._onAction("food", "custom");
  r.card._onAction("pre-toggle");
  const back = (pre) => preFromC(startPayload(r.card._sel, PRESETS, "°F").pre_alarm, "°F");
  const seen = new Set();
  for (const [action, v] of [["pre", "1"], ["pre", "1"], ["pre", "5"], ["pre", "-1"], ["pre", "-5"], ["pre", "-1"], ["pre", "5"], ["pre", "5"]]) {
    r.card._onAction(action, v);
    const shown = r.card._sel.pre;
    seen.add(shown);
    assert.equal(back(shown), shown, `shown ${shown} deg F comes back unchanged`);
  }
  assert.ok(seen.size >= 4, "the stepper moves");
  // Down to the minimum, up to the maximum: every value round-trips.
  for (let i = 0; i < 80; i++) {
    r.card._onAction("pre", "-1");
    assert.equal(back(r.card._sel.pre), r.card._sel.pre);
  }
  assert.equal(r.card._sel.pre, 2, "minimum 1 deg C = 2 deg F");
  // The bar: a tap anywhere lands on such a value too.
  for (const v of [100, 101, 103, 105, 108, 112, 117, 120]) {
    Card.logic.trackSet(r.card._sel, "pre", v, Card.logic.LIMITS["°F"]);
    assert.equal(back(r.card._sel.pre), r.card._sel.pre, `bar ${v}`);
  }
  // The target moving down below the distance keeps the distance valid.
  r.card._sel.pre = 40;
  r.card._onAction("target", "-1");
  for (let i = 0; i < 60; i++) {
    r.card._onAction("target", "-1");
    assert.equal(back(r.card._sel.pre), r.card._sel.pre, `target ${r.card._sel.target}`);
    assert.ok(r.card._sel.pre === 0 || r.card._sel.pre <= r.card._sel.target - 1);
  }
  scenarios++;
}

// 52. 0.6.0b2: the settings of a running cook also for a preset food: same
//     field as for Custom, start values = the running values, Apply = the
//     same update_cook; Target -> Lower limit only (rest up to a
//     temperature); the pre-alarm limits.
{
  const now = Date.now();
  const cook = (food, doneness, extra = {}) => ({
    ...IDLE,
    "sensor.temperature": { state: "45.0", last_updated: new Date(now).toISOString() },
    "sensor.cook_start": new Date(now - 20 * 60000).toISOString(),
    "sensor.cook_food": food,
    "sensor.cook_doneness": doneness,
    "select.alarm_mode": "target",
    "number.pre_alarm": "0",
    ...extra,
  });
  // Two preset foods and two modes: the section is there; start values are
  // the running ones (not the stored custom values).
  for (const [food, doneness, target, shown] of [["beef_steak", "medium", "55", "55"], ["brisket", "unknown", "85", "85"]]) {
    const r = await mount(cook(food, doneness, { "number.target_temperature": target, "number.low_temperature": "70" }));
    assert.ok(r.html().includes('data-action="settings-toggle" aria-expanded="false"'), `${food}: collapsed section`);
    assert.ok(!r.html().includes('data-action="edit-target"'));
    r.card._onAction("settings-toggle");
    const h = r.html();
    assert.ok(new RegExp(`<ib-part data-part="edit-target-val"><span class="nval">${shown}\\u00a0°C</span>`).test(h), `${food}: target ${shown} prefilled`);
    assert.ok(h.includes('class="mbtn sel" data-action="edit-mode" data-value="target"'), "mode target");
    assert.ok(/data-action="edit-apply" disabled/.test(h), "nothing to apply yet");
  }
  // Rest up to 75 deg C: Target -> Lower limit only, +5 on the limit.
  let r = await mount(cook("brisket", "well_done", { "number.target_temperature": "90.6", "number.low_temperature": "70", "number.pre_alarm": "10" }));
  r.card._onAction("settings-toggle");
  assert.equal(r.card._runningSettings().low, 70, "running lower limit as start value");
  r.card._onAction("edit-mode", "low");
  let h = r.html();
  assert.ok(!h.includes('data-action="edit-target"') && !h.includes('data-action="edit-pre"'), "no target, no pre-alarm in this mode");
  // As for Custom: the limit starts a gap below the target (91 deg C - gap).
  const fromTarget = 91 - Card.logic.LIMITS["°C"].gap;
  assert.ok(new RegExp(`<ib-part data-part="edit-low-val"><span class="nval">${fromTarget}\\u00a0°C</span>`).test(h), "lower limit shown");
  for (let i = 0; i < 30 && r.card._edit.low !== 75; i++) r.card._onAction("edit-low", r.card._edit.low < 75 ? "1" : "-1");
  await r.card._onAction("edit-apply");
  assert.deepEqual(r.hass.calls.at(-1), {
    domain: "inkbird_thermometer",
    service: "update_cook",
    data: { mode: "low", low: 75, pre_alarm: 0 },
    target: { device_id: DEV },
  });
  assert.ok(!r.hass.calls.some((c) => c.service === "start_cook"), "no new cook");
  // The same change on a Custom cook sends the same fields.
  const rc = await mount(cook("custom", "unknown", { "number.target_temperature": "60", "number.low_temperature": "70", "number.pre_alarm": "10" }));
  rc.card._onAction("settings-toggle");
  rc.card._onAction("edit-mode", "low");
  for (let i = 0; i < 30 && rc.card._edit.low !== 75; i++) rc.card._onAction("edit-low", rc.card._edit.low < 75 ? "1" : "-1");
  await rc.card._onAction("edit-apply");
  assert.deepEqual(rc.hass.calls.at(-1).data, { mode: "low", low: 75, pre_alarm: 0 });
  // Target step on a preset cook: only the target is sent.
  r = await mount(cook("beef_steak", "medium", { "number.target_temperature": "54", "number.low_temperature": "45" }));
  r.card._onAction("settings-toggle");
  r.card._onAction("edit-target", "5");
  await r.card._onAction("edit-apply");
  assert.deepEqual(r.hass.calls.at(-1).data, { target: 59 });
  // Pre-alarm limits: 1 .. target - 1 (also in deg F), only in target mode.
  for (const unit of ["°C", "°F"]) {
    const t = unit === "°C" ? "54" : "130";
    r = await mount(
      cook("beef_steak", "medium", {
        "number.target_temperature": { state: t, attributes: { unit_of_measurement: unit } },
        "number.pre_alarm": { state: unit === "°C" ? "10" : "18", attributes: { unit_of_measurement: unit } },
      }),
      { unit }
    );
    r.card._onAction("settings-toggle");
    for (let i = 0; i < 60; i++) r.card._onAction("edit-pre", "5");
    assert.ok(r.card._edit.pre <= Number(t) - 1, `${unit}: pre-alarm at most target - 1 (${r.card._edit.pre})`);
    assert.ok(r.card._edit.pre >= Number(t) - 6, `${unit}: reaches the top`);
    for (let i = 0; i < 80; i++) r.card._onAction("edit-pre", "-5");
    assert.ok(r.card._edit.pre >= 1, `${unit}: pre-alarm at least 1 (${r.card._edit.pre})`);
    assert.ok(r.card._edit.pre <= (unit === "°C" ? 5 : 9), `${unit}: reaches the bottom`);
  }
  // Running mode range / low: the section is there as well; mode unknown: not.
  for (const mode of ["range", "low"]) {
    r = await mount(cook("beef_steak", "medium", { "number.target_temperature": "70", "number.low_temperature": "60", "select.alarm_mode": mode }));
    assert.ok(r.html().includes("settings-toggle"), mode);
  }
  r = await mount(cook("beef_steak", "medium", { "number.target_temperature": "54", "select.alarm_mode": "unknown" }));
  assert.ok(!r.html().includes("settings-toggle"), "mode unknown: hidden");
  scenarios++;
}

// 53. 0.6.0b2: the doneness name in the head only while the running target is
//     the doneness' own. The device keeps whole deg F (91 deg C comes back
//     as 90.6), so the comparison is in deg F with less than 1 deg of
//     tolerance; a changed target, or lower limit only, drops the name.
{
  const now = Date.now();
  const cook = (food, doneness, target, extra = {}) => ({
    ...IDLE,
    "sensor.temperature": { state: "45.0", last_updated: new Date(now).toISOString() },
    "sensor.cook_start": new Date(now - 20 * 60000).toISOString(),
    "sensor.cook_food": food,
    "sensor.cook_doneness": doneness,
    "number.target_temperature": target,
    "number.low_temperature": "40",
    "select.alarm_mode": "target",
    "number.pre_alarm": "0",
    ...extra,
  });
  const sub = (h) => /<div class="sub">.*<span>([^<]*)<\/span><\/div>/.exec(h)[1];
  const named = async (states, opts) => sub((await mount(states, opts)).html());
  // Beef steak: well done is 60 deg C = 140 deg F. The device keeps whole deg F:
  // 59.9 and 60.4 hold, one degree F or more away does not.
  assert.equal(await named(cook("beef_steak", "well_done", "60")), "well done · Ziel 60 °C");
  assert.equal(await named(cook("beef_steak", "well_done", "59.9")), "well done · Ziel 60 °C");
  assert.equal(await named(cook("beef_steak", "well_done", "60.4")), "well done · Ziel 60 °C");
  assert.equal(await named(cook("beef_steak", "well_done", "59")), "Ziel 59 °C");
  assert.equal(await named(cook("beef_steak", "well_done", "62")), "Ziel 62 °C");
  // Medium (55 deg C = 131 deg F), and the doneness the sensor names must be the target's.
  assert.equal(await named(cook("beef_steak", "medium", "55")), "medium · Ziel 55 °C");
  assert.equal(await named(cook("beef_steak", "medium", "60")), "Ziel 60 °C", "the sensor says medium, the target is well done's");
  // A food with one target has no doneness to name.
  assert.equal(await named(cook("brisket", "unknown", "85")), "Ziel 85 °C");
  assert.equal(await named(cook("brisket", "well_done", "85")), "Ziel 85 °C", "a level a food does not have");
  // The short food name stays in all cases.
  assert.ok((await mount(cook("beef_steak", "medium", "56"))).html().includes('<div class="food">Rindersteak</div>'));
  // Range with the level's upper limit keeps the name; another upper limit drops it.
  assert.equal(await named(cook("beef_steak", "medium", "55", { "select.alarm_mode": "range" })), "medium · Bereich 40–55 °C");
  assert.equal(await named(cook("beef_steak", "medium", "60", { "select.alarm_mode": "range" })), "Bereich 40–60 °C");
  // Lower limit only: never the name, even when the stored target equals the level's.
  assert.equal(await named(cook("beef_steak", "medium", "55", { "select.alarm_mode": "low" })), "Untergrenze 40 °C");
  // deg F entities: 131 holds, 132 and 130 do not.
  const f = (t) => ({ "number.target_temperature": { state: t, attributes: { unit_of_measurement: "°F" } }, "number.low_temperature": { state: "104", attributes: { unit_of_measurement: "°F" } } });
  assert.equal(await named(cook("beef_steak", "medium", "131", f("131")), { unit: "°F" }), "medium · Ziel 131 °F");
  assert.equal(await named(cook("beef_steak", "medium", "132", f("132")), { unit: "°F" }), "Ziel 132 °F");
  assert.equal(await named(cook("beef_steak", "medium", "130", f("130")), { unit: "°F" }), "Ziel 130 °F");
  // English; Custom never has a name; unknown doneness none.
  assert.equal(await named(cook("beef_steak", "medium", "55"), { lang: "en" }), "medium · Target 55 °C");
  assert.equal(await named(cook("beef_steak", "medium", "57"), { lang: "en" }), "Target 57 °C");
  assert.equal(await named(cook("custom", "unknown", "54")), "Ziel 54 °C");
  // The English names in both languages: "rare" is the German card's word, too.
  assert.equal(await named(cook("beef_steak", "rare", "44")), "rare · Ziel 44 °C");
  // Presets not loaded yet: no name rather than an unchecked one.
  const { donenessHolds } = Card.logic;
  assert.equal(donenessHolds(null, "beef_steak", "medium", 55, "°C"), false);
  assert.equal(donenessHolds(PRESETS, "beef_steak", "medium", null, "°C"), false);
  assert.equal(donenessHolds(PRESETS, "beef_steak", "no_such", 55, "°C"), false);
  assert.equal(donenessHolds(PRESETS, "veal_steak", "rare", 44, "°C"), false, "a food without that level");
  scenarios++;
}

// 54. 0.6.0b2: running time as a third value next to "Fertig" / "Noch":
//     value like "Noch", start time of day below, 12/24 h after the profile,
//     in every state (also done, unreachable, lower limit only), updated
//     within the minute without redrawing the curve, placeholder of the same
//     height while the start is unreadable.
{
  const realNow = Date.now;
  const day = new Date(2026, 11, 6, 13, 41, 10); // local time
  const start = new Date(2026, 11, 6, 8, 29, 30); // 5 h 11 min 40 s before
  let clockNow = day.getTime();
  Date.now = () => clockNow;
  try {
    const eta = { state: "estimate", attributes: { method: "line", forecast: [[clockNow / 1000 - 30, 45], [clockNow / 1000 + 600, 50]] } };
    const cook = (extra = {}) => ({
      ...IDLE,
      "sensor.temperature": { state: "45.0", last_updated: new Date(clockNow).toISOString() },
      "sensor.cook_start": start.toISOString(),
      "sensor.cook_food": "beef_steak",
      "sensor.cook_doneness": "medium",
      "number.target_temperature": "54",
      "number.low_temperature": "40",
      "select.alarm_mode": "target",
      "number.pre_alarm": "0",
      "sensor.cook_eta": eta,
      "sensor.cook_finish": new Date(clockNow + 600000).toISOString(),
      ...extra,
    });
    const history = [{ s: "20.0", lu: start.getTime() / 1000 + 60 }, { s: "35.0", lu: clockNow / 1000 - 600 }];
    const cells = (h) =>
      h
        .split('<div class="vt c-')
        .slice(1)
        .map((chunk) => ({
          label: /class="dl">([^<]*)</.exec(chunk)[1],
          lead: /class="lead"><span data-fade="([^"]*)"/.exec(chunk)[1],
          v: (/data-roll="([^"]*)"/.exec(chunk) || [])[1],
          note: (/class="note[^"]*"[^>]*><span data-fade="([^"]*)"/.exec(chunk) || [])[1],
        }));
    const NB = " ";

    // German, language default (24 h): three values of one row, same markup.
    let r = await mount(cook(), { history });
    let c = cells(r.html());
    assert.deepEqual(c.map((x) => x.label), ["Fertig", "Noch", "Läuft seit"]);
    assert.equal(c[2].v, `5:11${NB}h`, "formatted like Noch");
    assert.equal(c[2].note, "ab 08:29");
    assert.equal(c[1].v, `10${NB}min`);
    assert.ok(/<div class="vt c-run"><div class="dl">Läuft seit<\/div><div class="lead">/.test(r.html()), "same tile form as Fertig and Noch");
    // English: 12 h and 24 h after the profile.
    r = await mount(cook(), { history, lang: "en", locale: { time_format: "12" } });
    c = cells(r.html());
    assert.deepEqual(c.map((x) => x.label), ["Done at", "Remaining", "Running for"]);
    assert.equal(c[2].v, `5${NB}h 11${NB}min`);
    assert.equal(c[2].note, "since 8:29 AM");
    assert.ok(c[0].v.endsWith("PM"), "the finish in the same clock");
    r = await mount(cook(), { history, lang: "en", locale: { time_format: "24" } });
    assert.equal(cells(r.html())[2].note, "since 08:29");
    r = await mount(cook(), { history, locale: { time_format: "12" } });
    assert.ok(/^ab 0?8:29 (AM|am|vorm\.)/i.test(cells(r.html())[2].note), `German 12 h: ${cells(r.html())[2].note}`);
    // Under an hour: minutes only, like Noch.
    r = await mount(cook({ "sensor.cook_start": new Date(clockNow - 25 * 60000).toISOString() }), { history });
    assert.equal(cells(r.html())[2].v, `25${NB}min`);

    // States: done, unreachable, estimating/stall, lower limit only.
    r = await mount(cook({ "sensor.cook_eta": { state: "done", attributes: { reached_at: new Date(clockNow - 60000).toISOString() } } }), { history });
    assert.ok(r.html().includes('<div class="eta"><div class="vt wide done"><div class="dl">Status</div>'), "status as before");
    assert.equal(cells(r.html()).at(-1).label, "Läuft seit");
    assert.equal(cells(r.html()).at(-1).v, `5:11${NB}h`);
    r = await mount(cook({ "sensor.cook_eta": { state: "unreachable", attributes: { reason: "late" } } }), { history });
    assert.ok(r.html().includes('class="v unreachable"'));
    assert.equal(cells(r.html()).at(-1).label, "Läuft seit");
    for (const state of ["estimating", "stall"]) {
      r = await mount(cook({ "sensor.cook_eta": { state, attributes: {} } }), { history });
      assert.deepEqual(cells(r.html()).map((x) => x.label), ["Fertig", "Noch", "Läuft seit"], state);
    }
    r = await mount(cook({ "select.alarm_mode": "low" }), { history });
    c = cells(r.html());
    assert.deepEqual(c.map((x) => x.label), ["Läuft seit"], "lower limit only: the running time alone");
    assert.ok(!r.html().includes(">Fertig<") && !r.html().includes(">Noch<"));
    assert.equal(c[0].note, "ab 08:29");

    // Updates within the minute, without touching the curve.
    r = await mount(cook(), { history });
    assert.equal(cells(r.html())[2].v, `5:11${NB}h`);
    const chartSets = r.card.shadowRoot.partSets.chart || 0;
    const etaSets = r.card.shadowRoot.partSets.eta || 0;
    clockNow = new Date(2026, 11, 6, 13, 41, 40).getTime(); // same wall minute, one more elapsed minute
    r.card._render();
    assert.equal(cells(r.html())[2].v, `5:12${NB}h`, "one minute later");
    assert.equal(r.card.shadowRoot.partSets.chart || 0, chartSets, "the curve is not redrawn");
    assert.ok((r.card.shadowRoot.partSets.eta || 0) > etaSets, "only the values part changed");
    // The card's own timer (a render every 30 s) stops with the card.
    r.card.connectedCallback();
    assert.ok(r.card._timer, "running while shown");
    r.card.disconnectedCallback();
    assert.equal(r.card._timer, null, "stopped when removed");

    // Placeholder: same cell, same height (a note line), never an old value.
    const { runtimeView } = Card.logic;
    const loc = localeOf(makeHass(IDLE));
    for (const st of [undefined, { state: "unknown" }, { state: "unavailable" }, { state: "garbage" }]) {
      assert.deepEqual(runtimeView(st, clockNow, loc), { value: "—", since: "" }, JSON.stringify(st));
    }
    // A real value has a note line that is read; the placeholder's (runtimeView above) is not.
    const full = cells((await mount(cook(), { history })).html()).at(-1);
    assert.match(full.v, /^5:1[12]/);
    assert.match(full.note, /^ab \d\d:\d\d$/);
    // A start in the future (clock skew): 0 min, never negative.
    assert.equal(runtimeView({ state: new Date(clockNow + 90000).toISOString() }, clockNow, loc).value, `0${NB}min`);
  } finally {
    Date.now = realNow;
  }
  scenarios++;
}

// 55. 0.6.0b3: during the plateau the lower bound (attribute finish_at_least
//     of cook_eta) shows as "frühestens HH:MM" / "mind. X" (en "not before" /
//     "at least"), in the clock and duration formats of "Fertig" / "Noch";
//     without it (or with a time that has passed) as before: a dash and
//     "Plateau"; the hint stays; the three cells and the note line stay.
{
  const realNow = Date.now;
  const NB = "\u00a0";
  const clockNow = new Date(2026, 11, 6, 13, 41, 10).getTime();
  Date.now = () => clockNow;
  try {
    const at = (min) => new Date(clockNow + min * 60000).toISOString();
    const stall = (attributes) => ({
      ...IDLE,
      "sensor.temperature": { state: "81.0", last_updated: new Date(clockNow).toISOString() },
      "sensor.cook_start": new Date(clockNow - 300 * 60000).toISOString(),
      "sensor.cook_food": "pulled_pork",
      "number.target_temperature": "90.6",
      "select.alarm_mode": "target",
      "number.pre_alarm": "0",
      "sensor.cook_eta": { state: "stall", attributes },
    });
    const cell = (h, cls) => {
      const chunk = h.split(`<div class="vt ${cls}">`)[1];
      return { label: /class="dl">([^<]*)</.exec(chunk)[1], lead: /class="lead"><span data-fade="([^"]*)"/.exec(chunk)[1], v: /data-roll="([^"]*)"/.exec(chunk)[1] };
    };
    const HINT_DE = '<div class="note two hint"><span data-fade="Kerntemperatur steht, dauert länger">Kerntemperatur steht, dauert länger</span></div>';

    // German, 24 h: 150 minutes ahead -> 16:11 and 2:30 h.
    let r = await mount(stall({ finish_at_least: at(150) }));
    let h = r.html();
    assert.deepEqual(cell(h, "c-fin"), { label: "Fertig", lead: "frühestens", v: "16:11" });
    assert.deepEqual(cell(h, "c-left"), { label: "Noch", lead: "mind.", v: `2:30${NB}h` });
    assert.ok(h.includes(HINT_DE), "the hint stays");
    // Same formats as an estimate: the same time gives the same texts.
    const est = await mount({ ...stall({}), "sensor.cook_eta": { state: "estimate", attributes: { method: "line" } }, "sensor.cook_finish": at(150) });
    assert.equal(cell(est.html(), "c-fin").v, cell(h, "c-fin").v, "clock like Fertig");
    assert.equal(cell(est.html(), "c-left").v, cell(h, "c-left").v, "duration like Noch");
    assert.equal(cell(est.html(), "c-fin").lead, "", "an estimate carries no word");
    // Under an hour: minutes, like Noch.
    r = await mount(stall({ finish_at_least: at(25) }));
    assert.equal(cell(r.html(), "c-left").v, `25${NB}min`);
    // Three cells, the running time stays.
    assert.deepEqual([...h.matchAll(/<div class="vt c-[a-z]+"><div class="dl">([^<]*)</g)].map((m) => m[1]), ["Fertig", "Noch", "Läuft seit"]);

    // English, 12 h and 24 h.
    r = await mount(stall({ finish_at_least: at(150) }), { lang: "en", locale: { time_format: "12" } });
    assert.deepEqual(cell(r.html(), "c-fin"), { label: "Done at", lead: "not before", v: "4:11 PM" });
    assert.deepEqual(cell(r.html(), "c-left"), { label: "Remaining", lead: "at least", v: `2${NB}h 30${NB}min` });
    assert.ok(r.html().includes('<span data-fade="Core temperature plateau, takes longer">'));
    r = await mount(stall({ finish_at_least: at(150) }), { lang: "en", locale: { time_format: "24" } });
    assert.equal(cell(r.html(), "c-fin").v, "16:11");
    // German, 12 h.
    r = await mount(stall({ finish_at_least: at(150) }), { locale: { time_format: "12" } });
    assert.ok(/^0?4:11 (PM|pm|nachm\.)/i.test(cell(r.html(), "c-fin").v), cell(r.html(), "c-fin").v);

    // Without the attribute, or one that cannot be used: as before.
    for (const attrs of [{}, { finish_at_least: null }, { finish_at_least: "garbage" }, { finish_at_least: at(-5) }, { finish_at_least: at(0) }]) {
      r = await mount(stall(attrs));
      h = r.html();
      assert.deepEqual(cell(h, "c-fin"), { label: "Fertig", lead: "", v: "—" }, JSON.stringify(attrs));
      assert.deepEqual(cell(h, "c-left"), { label: "Noch", lead: "", v: "Plateau" }, JSON.stringify(attrs));
      assert.ok(h.includes(HINT_DE));
      assert.ok(!h.includes("frühestens") && !h.includes("mind."), "no old or half value");
    }
    r = await mount(stall({}), { lang: "en" });
    assert.deepEqual(cell(r.html(), "c-left"), { label: "Remaining", lead: "", v: "Stall" });
    // Unknown / unavailable entity: placeholder, never an old value.
    for (const state of ["unknown", "unavailable"]) {
      r = await mount({ ...stall({}), "sensor.cook_eta": { state, attributes: { finish_at_least: at(150) } } });
      assert.deepEqual(cell(r.html(), "c-fin"), { label: "Fertig", lead: "", v: "—" }, state);
      assert.equal(cell(r.html(), "c-left").v, "—", state);
    }
    // Other states ignore the attribute.
    r = await mount({ ...stall({}), "sensor.cook_eta": { state: "estimating", attributes: { finish_at_least: at(150) } } });
    assert.equal(cell(r.html(), "c-fin").lead, "");
    // The text alternative names the bound.
    const { etaView } = Card.logic;
    const loc = localeOf(makeHass(stall({})));
    const ev = etaView({ state: "stall", attributes: { finish_at_least: at(150) } }, undefined, clockNow, loc);
    assert.equal(ev.finishLead, "frühestens");
    assert.equal(ev.leftLead, "mind.");
    // The card draws only colours of the theme in this change.
    const css = /<style>([\s\S]*?)<\/style>/.exec(r.html());
    assert.ok(!css || !/\.vt \.lead[^}]*#[0-9a-f]{3,8}\b/i.test(css[1]), "lead word: theme colour only");
  } finally {
    Date.now = realNow;
  }
  scenarios++;
}


// ------------------------------------------------------------ karte-polish (0.7.0)
// RED_CHECK=1 runs these against another card file (CARD_PATH) and counts the
// ones that fail (they must fail on the old card).
let polishFailed = 0;
let polishTotal = 0;
async function polish(name, fn) {
  polishTotal++;
  try {
    await fn();
    scenarios++;
  } catch (err) {
    if (!process.env.RED_CHECK) throw err;
    polishFailed++;
    console.log(`  red: ${name}`);
  }
}
const { smoothSeries, monoPath, stallSpans, chartExtras, rollTo, fadeTo, motionOk } = Card.logic;

// Minimal DOM nodes for the animated leaves: attributes, children, animate().
function leaf(kind, text) {
  const attrs = new Map([[kind === "roll" ? "data-roll" : "data-fade", text]]);
  const node = {
    nodeType: 1,
    tagName: "SPAN",
    attrs,
    animated: [],
    childNodes: [],
    textContent: text,
    innerHTML: "",
    children: [],
    hasAttribute: (n) => attrs.has(n),
    getAttribute: (n) => (attrs.has(n) ? attrs.get(n) : null),
    setAttribute: (n, v) => attrs.set(n, v),
    querySelector: () => null,
    animate(frames, opts) {
      node.animated.push(opts.duration);
      return { cancel() {}, onfinish: null, oncancel: null };
    },
  };
  if (kind === "roll") {
    const rc = { ...node, animated: [], animate: node.animate, querySelector: () => null, children: [], innerHTML: "" };
    rc.animate = (f, o) => {
      rc.animated.push(o.duration);
      return { cancel() {}, onfinish: null, oncancel: null };
    };
    node.rc = rc;
    node.querySelector = (sel) => (sel === ".rc" ? rc : sel === ".sr" ? { textContent: text } : null);
  }
  return node;
}

await polish("the plateau band follows the stall of cook_eta", async () => {
  // History of cook_eta: stall from minute 5 to 9 and again from 13 on.
  const items = [
    { s: "estimating", lu: 0 },
    { s: "stall", lu: 300 },
    { s: "estimate", lu: 540 },
    { s: "stall", lu: 780 },
  ];
  assert.deepEqual(stallSpans(items), [[300000, 540000], [780000, null]]);
  assert.deepEqual(stallSpans([{ s: "stall", lu: 5 }, { s: "unavailable", lu: 9 }]), [[5000, 9000]], "anything but stall ends it");
  assert.deepEqual(stallSpans([]), []);
  const now = Date.now();
  const startIso = new Date(now - 30 * 60000).toISOString();
  const history = [{ s: "20.0", lu: (now - 29 * 60000) / 1000 }, { s: "40.0", lu: (now - 15 * 60000) / 1000 }, { s: "41.0", lu: (now - 1 * 60000) / 1000 }];
  const etaHistory = [
    { s: "estimating", lu: (now - 29 * 60000) / 1000 },
    { s: "stall", lu: (now - 20 * 60000) / 1000 },
    { s: "estimate", lu: (now - 10 * 60000) / 1000 },
  ];
  const states = {
    ...IDLE,
    "sensor.temperature": { state: "41.0", last_updated: new Date(now).toISOString() },
    "sensor.cook_start": startIso,
    "sensor.cook_food": "custom",
    "number.target_temperature": "90",
    "select.alarm_mode": "target",
    "sensor.cook_eta": { state: "estimating", attributes: {}, last_changed: new Date(now - 10 * 60000).toISOString() },
  };
  const r = await mount(states, { history, etaHistory });
  const hist = r.hass.ws.find((m) => m.type === "history/history_during_period");
  assert.deepEqual(hist.entity_ids, ["sensor.grill_temp", "sensor.grill_eta"], "the states of cook_eta are asked for with the curve");
  const chart = (h) => /<ib-part data-part="chart">([\s\S]*?)<\/ib-part>/.exec(h)[1];
  const plat = /<g class="plat">([\s\S]*?)<\/g>/.exec(chart(r.html()))[1];
  assert.equal((plat.match(/<rect /g) || []).length, 1, "one band: the stall of the history");
  assert.ok(/<span class="plab"[^>]*>Plateau<\/span>/.test(chart(r.html())), "labelled");
  // Live: the state enters the stall -> an open band; it leaves -> closed.
  const live = (state, changed) => {
    r.hass.states = { ...r.hass.states, "sensor.grill_eta": { entity_id: "sensor.grill_eta", state, attributes: {}, last_changed: new Date(changed).toISOString() } };
    r.card.hass = { ...r.hass };
  };
  live("stall", now - 3 * 60000);
  assert.deepEqual(r.card._stalls.at(-1), [now - 3 * 60000, null]);
  assert.equal((/<g class="plat">([\s\S]*?)<\/g>/.exec(chart(r.html()))[1].match(/<rect /g) || []).length, 2);
  live("estimate", now - 1 * 60000);
  assert.equal(r.card._stalls.at(-1)[1], now - 1 * 60000);
  // No stall in the integration's data: no band, whatever the curve looks like.
  const none = await mount(states, { history, etaHistory: [{ s: "estimating", lu: (now - 29 * 60000) / 1000 }] });
  assert.ok(!/<g class="plat"><rect/.test(chart(none.html())));
});

await polish("gridlines: step 5 / 10 / 20 by the visible range, left out near the marks", async () => {
  const base = { t0: 0, t1: 600000, pts: [[0, 20], [600000, 60]], extra: [], pre: false, range: false, unit: "°C", stalls: [], zones: [] };
  const geo = (m) => ({ goalY: null, extraY: [] });
  const lines = (lo, hi, goalY = null) => {
    const ex = chartExtras({ ...base, lo, hi }, { goalY, extraY: [] }, 200, localeOf(null));
    return [...ex.glabs.matchAll(/>(\d+)\u00a0°C</g)].map((m) => Number(m[1]));
  };
  assert.deepEqual(lines(18, 42), [20, 25, 30, 35, 40], "range 24: step 5");
  assert.deepEqual(lines(20, 90), [30, 40, 50, 60, 70, 80], "range 70: step 10");
  assert.deepEqual(lines(0, 150), [20, 40, 60, 80, 100, 120, 140], "range 150: step 20");
  // 200 px for 200 units: 1 px per unit; a line within 24 px of the goal line is left out
  const nearGoal = lines(18, 42, 200 - ((30 - 18) / 24) * 200);
  assert.deepEqual(nearGoal, [20, 25, 35, 40], "the line under the goal's own is left out, the others stay");
  const ex = chartExtras({ ...base, lo: 18, hi: 42 }, { goalY: null, extraY: [] }, 200, localeOf(null));
  assert.ok(ex.grid.includes("color-mix(in srgb, var(--primary-text-color) 9%"), "very faint, theme colour");
  assert.equal(ex.grid.match(/<line /g).length, ex.glabs.match(/class="glab"/g).length, "every line is labelled");
});

await polish("smoothing is display only: the number and the scrub value stay raw", async () => {
  // A noisy series: the drawn line is calmer than the readings.
  const pts = [];
  for (let i = 0; i <= 600; i++) pts.push([i * 2000, 20 + i * 0.05 + (i % 2 ? 0.8 : -0.8)]);
  const sm = smoothSeries(pts);
  const dev = (a) => Math.max(...a.map(([t, v]) => Math.abs(v - (20 + (t / 2000) * 0.05))));
  assert.ok(dev(pts) > 0.7 && dev(sm.slice(10, -25)) < 0.15, `calmer: raw ${dev(pts)} smoothed ${dev(sm.slice(10, -25))}`);
  assert.ok(sm.length <= 202, "thinned to about 200 points");
  assert.deepEqual(sm[0], [0, sm[0][1]], "starts at the first time");
  assert.equal(sm.at(-1)[0], 1200000, "ends at the newest reading's time");
  // The newest 45 s have no future: the end value is a mean of the past only.
  const last = pts.at(-1)[1];
  assert.ok(Math.abs(sm.at(-1)[1] - last) < 1, "the end follows the readings, not a later value");
  // The line is a monotone cubic: no value outside its two neighbours
  const d = monoPath([[0, 10], [10, 10], [20, 30], [30, 30]]);
  const ys = [...d.matchAll(/C[\d.]+,([\d.]+) [\d.]+,([\d.]+) /g)].flatMap((m) => [Number(m[1]), Number(m[2])]);
  assert.ok(ys.every((y) => y >= 10 - 1e-6 && y <= 30 + 1e-6), "no overshoot: " + ys);
  assert.ok(d.startsWith("M0.00,10.00C"));
  // In the card: the big number shows the raw reading, the scrub the raw value.
  const now = Date.now();
  const history = [];
  for (let i = 0; i <= 120; i++) history.push({ s: (30 + i * 0.1 + (i % 2 ? 0.7 : -0.7)).toFixed(1), lu: (now - (120 - i) * 10000) / 1000 });
  const r = await mount({ ...IDLE, "sensor.temperature": { state: "42.3", last_updated: new Date(now).toISOString() }, "sensor.cook_start": new Date(now - 25 * 60000).toISOString(), "sensor.cook_food": "custom", "number.target_temperature": "60", "select.alarm_mode": "target", "sensor.cook_eta": "estimating" }, { history });
  assert.ok(r.html().includes('data-roll="42,3"'), "the number is the raw reading");
  const m = r.card._chartShown;
  assert.ok(m.pts.some((p) => p[1] === Number(history[1].s)), "the model keeps the raw readings");
  assert.equal(Card.logic.scrubValue(m, 1).v, m.pts.at(-1)[1], "scrub: the raw value");
});

await polish("no motion on the first load, after unknown, with reduced motion or a hidden page", async () => {
  const realMatch = globalThis.matchMedia;
  const realDoc = globalThis.document.hidden;
  try {
    globalThis.matchMedia = () => ({ matches: false });
    assert.equal(motionOk(), true, "motion allowed by default");
    // A rolling value takes digits: it animates ...
    let n = leaf("roll", "20,4");
    rollTo(n, "20,5");
    assert.deepEqual(n.rc.animated, [], "(the fake cell list is empty: the shape check passes, no cell to roll)");
    // ... a new text of another shape blends over (fade) unless motion is off
    n = leaf("roll", "9:59");
    rollTo(n, "10:00");
    assert.deepEqual(n.rc.animated, [120], "another shape blends over: out 120 ms");
    // after unknown: no digit in the old text -> set, no animation
    n = leaf("roll", "—");
    rollTo(n, "20,5");
    assert.deepEqual(n.rc.animated, [], "from a placeholder: set at once");
    assert.equal(n.getAttribute("data-roll"), "20,5");
    // crossfading text
    let f = leaf("fade", "frühestens");
    fadeTo(f, "mind.");
    assert.deepEqual(f.animated, [120], "text blends over");
    // reduced motion
    globalThis.matchMedia = (q) => ({ matches: q.includes("reduce") });
    assert.equal(motionOk(), false);
    n = leaf("roll", "9:59");
    rollTo(n, "10:00");
    assert.deepEqual(n.rc.animated, [], "reduced motion: nothing animates");
    assert.equal(n.rc.innerHTML.replace(/<[^>]*>/g, ""), "10:00", "the text is set");
    f = leaf("fade", "a");
    fadeTo(f, "b");
    assert.deepEqual(f.animated, []);
    assert.equal(f.textContent, "b");
    // hidden page
    globalThis.matchMedia = () => ({ matches: false });
    globalThis.document.hidden = true;
    assert.equal(motionOk(), false, "hidden page");
    n = leaf("roll", "9:59");
    rollTo(n, "10:00");
    assert.deepEqual(n.rc.animated, []);
  } finally {
    globalThis.matchMedia = realMatch;
    globalThis.document.hidden = realDoc;
  }
});

await polish("the chosen doneness is always named on the curve; the others give way", async () => {
  const { chartExtras } = Card.logic;
  const zones = [
    { i: "rare", v: 44, name: "rare" },
    { i: "medium_rare", v: 48, name: "medium rare" },
    { i: "medium", v: 55, name: "medium" },
    { i: "well_done", v: 60, name: "well done" },
  ];
  const loc = { unit: "°C", t: { stall: "Plateau" } };
  let cases = 0;
  for (const chH of [120, 180, 260]) {
    for (const hi of [64, 70, 75, 90]) {
      for (const lo of [30, 38, 42]) {
        for (const cur of ["rare", "medium_rare", "medium", "well_done"]) {
          const m = { lo, hi, t0: 0, t1: 1000, pts: [], zones, zoneCur: cur, unit: "°C", stalls: [] };
          const ex = chartExtras(m, { goalY: null, extraY: [] }, chH, loc);
          const labels = [...ex.zones.matchAll(/<span class="zl( cur)?" style="top:([\d.]+)%">([^<]*)<\/span>/g)];
          const curLabel = labels.filter((l) => l[1]);
          assert.equal(curLabel.length, 1, `chosen "${cur}" is named (chH ${chH}, ${lo}-${hi})`);
          const ys = labels.map((l) => (Number(l[2]) / 100) * chH);
          for (let a = 0; a < ys.length; a++) for (let b = a + 1; b < ys.length; b++) assert.ok(Math.abs(ys[a] - ys[b]) >= 15 - 1e-6, "labels do not touch");
          cases++;
        }
      }
    }
  }
  // Room enough: all four are named as before
  const roomy = chartExtras({ lo: 40, hi: 70, t0: 0, t1: 1000, pts: [], zones, zoneCur: "medium", unit: "°C", stalls: [] }, { goalY: null, extraY: [] }, 400, loc);
  assert.equal((roomy.zones.match(/class="zl/g) || []).length, 4, "with room, every level is named");
  assert.ok(cases === 144);
});

await polish("the oven switch folds the stepper and the hints (picker and running view)", async () => {
  const { card, html } = await mount(IDLE);
  card._onAction("food", "beef_steak");
  card._onAction("doneness", "medium");
  assert.ok(html().includes("ohne Garraum") && !html().includes("Garraum 160"), "off: the start button says so");
  assert.ok(html().includes('<div class="ocoll">'), "folded");
  card._onAction("oven-toggle");
  assert.ok(html().includes('<div class="ocoll open">') && html().includes("Garraum 160\u00a0°C"), "on: unfolded, the start button names it");
  card._onAction("oven-toggle");
  assert.ok(html().includes('<div class="ocoll">') && html().includes("ohne Garraum") && !html().includes("Garraum 160"), "off again: folds, hints follow");
  // The fold is a CSS transition of the block: 200 ms, the fixed ease
  const css = Card.logic.STYLE;
  assert.ok(/\.ocoll \{[^}]*grid-template-rows 200ms var\(--ease\)/.test(css) && css.includes("--ease: cubic-bezier(0.23, 1, 0.32, 1)"));
  // Running: the "(mit Garraum)" note follows the switch at once
  const now = Date.now();
  const running = { ...IDLE, "sensor.temperature": "39.1", "sensor.cook_start": new Date(now - 20 * 60000).toISOString(), "sensor.cook_finish": new Date(now + 23 * 60000).toISOString(), "sensor.cook_food": "custom", "select.alarm_mode": "target", "number.target_temperature": "54", "number.oven_temperature": "160", "sensor.cook_eta": { state: "estimate", attributes: { method: "newton" } } };
  const r = await mount(running);
  assert.equal(noteOf(r.html(), "Noch"), "(mit Garraum)");
  await r.card._onAction("oven-run-toggle");
  assert.equal(noteOf(r.html(), "Noch"), "", "switched off: the hint is gone at once");
  assert.ok(r.html().includes('<div class="ocoll">'));
});

await polish("a food with one level has no level row and the line says Ziel", async () => {
  const { card, html } = await mount(IDLE);
  card._onAction("food", "brisket"); // brisket: one level
  assert.ok(html().includes('class="single"'), "one calm line");
  assert.ok(!html().includes('class="scale"'), "no row of levels");
  assert.ok(html().includes('<div class="dlabel">Ziel</div>'), "labelled Ziel");
  card._onAction("food", "beef_steak");
  assert.ok(html().includes('<div class="dlabel">Gargrad</div>') && html().includes('class="scale"'), "several levels: the row, labelled Gargrad");
});

await polish("the tile shows the food's icon, the detail the large one; the cook card the icon before the temperature", async () => {
  const { FOOD_ICONS, ICONS } = Card.logic;
  for (const k of ["duck", "deer", "grinder"]) assert.ok(ICONS[k] && ICONS[k].startsWith("<"), `category icon ${k}`);
  assert.ok(Object.keys(FOOD_ICONS).length >= 58, "an icon for every food of the list");
  const now = Date.now();
  const r = await mount({ ...IDLE, "sensor.temperature": "39.1", "sensor.cook_start": new Date(now - 60000).toISOString(), "sensor.cook_food": "salmon", "select.alarm_mode": "target", "number.target_temperature": "54", "sensor.cook_eta": "estimating" });
  assert.ok(/<div class="head"><ib-part data-part="head-icon"><span class="hicon"><svg class="ic"/.test(r.html()), "icon first in the head, no surface");
  assert.ok(!/\.hicon[^}]*background/.test(Card.logic.STYLE), "no surface behind it");
});

await polish("the new list: categories and names from the presets, short name vs full name, English doneness names in both languages, one target without a level row", async () => {
  const { groupsOf } = Card.logic;
  assert.deepEqual(groupsOf(PRESETS).map((g) => g.foods.length), [9, 12, 6, 5, 3, 5, 12, 5]);
  for (const lang of ["de", "en"]) {
    const r = await mount(IDLE, { lang });
    r.card._onAction("cat", "rind");
    r.card._onAction("food", "beef_steak");
    const full = lang === "de" ? "Rindersteak (Rumpsteak, Entrecôte, Filet)" : "Beef steak";
    const short = lang === "de" ? "Rindersteak" : "Beef steak";
    assert.ok(r.html().includes(`<span class="tn">${full}</span>`), "tile: the full name");
    assert.ok(r.html().includes(`<div class="fname">${short}</div>`) && r.html().includes(`${short} · medium · 55`), "detail and start: the short name");
    for (const n of ["rare", "medium rare", "medium", "well done"]) assert.ok(r.html().includes(`<span class="l1">${n}</span>`), `${lang}: ${n}`);
    r.card._onAction("food", "beef_pot_roast");
    assert.ok(!r.html().includes('class="scale"') && r.html().includes('class="single"'), "one target: no level row");
  }
  const now = Date.now();
  const run = (food) => ({ ...IDLE, "sensor.temperature": "50.0", "sensor.cook_start": new Date(now - 60000).toISOString(), "sensor.cook_food": food, "select.alarm_mode": "target", "number.target_temperature": "60", "sensor.cook_eta": "estimating" });
  assert.ok((await mount(run("ribs"))).html().includes('<div class="food">Rippen</div>'), "a legacy food is named");
});

await polish("a remembered doneness adds no hint to any tile (category, search); the detail still preselects it", async () => {
  store.data.clear();
  store.broken = false;
  store.data.set("inkbird-cook-card.doneness", JSON.stringify({ beef_steak: "medium_rare", veal_steak: "well_done" }));
  for (const lang of ["de", "en"]) {
    const r = await mount(IDLE, { lang });
    r.card._onAction("cat", "rind");
    assert.ok(r.html().includes('class="ftile'), "tiles are rendered");
    assert.ok(!r.html().includes('class="tm"') && !/zuletzt|last:/.test(r.html()), `${lang}: category tiles carry no use hint`);
    r.card._onAction("search", "steak");
    assert.ok(r.html().includes('class="ftile'), "search tiles are rendered");
    assert.ok(!r.html().includes('class="tm"') && !/zuletzt|last:/.test(r.html()), `${lang}: search tiles carry no use hint`);
    r.card._onAction("search-clear");
    r.card._onAction("cat", "rind");
    r.card._onAction("food", "beef_steak");
    assert.equal(r.card._sel.doneness, "medium_rare", `${lang}: the detail preselects the remembered level`);
  }
  store.data.clear();
});

if (process.env.RED_CHECK) console.log(`RED ${polishFailed}/${polishTotal}`);

console.log(`${scenarios} scenarios OK`);
