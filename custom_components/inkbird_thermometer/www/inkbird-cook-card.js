/*
 * Inkbird cook card: food/doneness picker, cook progress, estimated finish
 * and the temperature curve of the running cook, for the inkbird_thermometer
 * integration. Plain custom element, no dependencies.
 *
 * Colours: Home Assistant theme variables only (and color-mix() of them).
 * Language follows Home Assistant (German for de*, English otherwise);
 * numbers and times use the HA locale (number_format, time_format).
 * Temperatures are shown in each entity's unit_of_measurement (HA unit system
 * as fallback); preset temperatures use the app's original deg F values,
 * service fields of start_cook are sent in deg C.
 *
 * Entities are found through the entity registry the frontend already has
 * (hass.entities): the device of `entity` (or `device_id`), then each of its
 * inkbird_thermometer entities by "<domain>.<translation_key>". Entity IDs
 * and names may be changed freely.
 *
 * Picker: a category rail (Recent, six fixed groups, Custom), food tiles, a
 *  search over all groups (names, English names, aliases, umlauts), the
 *  doneness row, an optional oven (switch + stepper) and a Start button that
 *  names what it sends. A card narrower than 1000 px shows the list, the
 *  detail and the custom values as separate views. Custom values: three
 *  modes, a temperature bar (tap or drag handles) and steppers; the running
 *  cook's settings use the same controls.
 *
 * Data:
 *  - presets: websocket inkbird_thermometer/presets (once per connection)
 *  - session start temperature (deg C): inkbird_thermometer/session
 *  - progress, finish, food, doneness, target, low, mode: entity states
 *  - remaining time: sensor.cook_eta (estimating | estimate | stall | done |
 *    unreachable; attribute method line | newton | curve, reached_at in
 *    done, risen: the rise note only while false, in unreachable asymptote
 *    and reason level | late); without that entity (older backend)
 *    sensor.cook_finish alone
 *  - forecast curve: attribute forecast of sensor.cook_eta in state estimate
 *    ([[unix s, deg C], ...] to the finish), drawn dashed after the curve
 *  - pre-alarm: number.pre_alarm (the device's answer, whole deg C distance,
 *    0 = off), else the session's pre_alarm
 *  - recent starts: websocket inkbird_thermometer/recent (subscribed with the
 *    config entry id from the session answer; list of the last 4 starts)
 *  - settings of a running cook: service update_cook (no new cook)
 *  - oven temperature: number.oven_temperature (0 = not set), offered in the
 *    start form and the running view only when that entity exists
 *  - curve: history/history_during_period of the temperature sensor from
 *    the session start, then the live states appended.
 *
 *  - device timer: number.timer_duration, button.start_countdown /
 *    start_count_up / reset_timer, sensor.timer_end (countdown end),
 *    binary_sensor.timer_running / timer_alarm; a count-up's elapsed time is
 *    counted from timer_running's last_changed (no entity has its start)
 *  - last doneness per food: localStorage (optional, every access guarded)
 *
 * Rendering: the markup is split into parts (<ib-part>). A render replaces
 * only the parts whose markup changed and never the part holding the focused
 * input, nor - while a finger or mouse button is down - the part holding the
 * pressed or focused button, so live values keep updating while typing and a
 * button under the finger is not replaced by an unrelated update. A render
 * never runs inside another one (focusout of a replaced button is deferred),
 * and a render error never leaves a service call half queued.
 */

const CARD_VERSION = "0.7.0";
const DOMAIN = "inkbird_thermometer";
const ALARM_KEYS = [
  "binary_sensor.target_reached",
  "binary_sensor.too_cold",
  "binary_sensor.pre_alarm_active",
  "binary_sensor.over_temperature",
  "binary_sensor.timer_alarm",
  "binary_sensor.probe_battery_alarm",
];
// Limits in the display unit.
// preMin / preMax: the pre-alarm distance below the target (1-140 deg C, a
// distance, so deg F is x1.8 without the offset); ovenDef: 160 deg C.
const LIMITS = {
  "°C": { def: 60, min: 0, max: 150, gap: 10, ovenMin: 30, ovenMax: 300, ovenDef: 160, preMin: 1, preMax: 140, preDef: 5, pf: 1 },
  "°F": { def: 140, min: 32, max: 302, gap: 18, ovenMin: 86, ovenMax: 572, ovenDef: 320, preMin: 2, preMax: 252, preDef: 9, pf: 1.8 },
};
// Temperature bar: padding at both ends of the bar (px), as in the design.
const TRACK_PAD = 16;
const RECENT_MAX = 4;
const CHART_W = 600;
const CHART_H = 200;
// Height of a chart label in % of the chart (0.8rem text; 180 px chart).
const LABEL_PCT = 12;
// Chart tween: new values glide over CHART_TWEEN_MS (eased); not when the
// chart was last shown more than CHART_TWEEN_STALE_MS ago (a large jump).
const CHART_TWEEN_MS = 450;
const CHART_TWEEN_STALE_MS = 90000;
// Forecast time axis: it ends at the finish, but at most FORECAST_SPAN times
// the elapsed cook time (at least FORECAST_MIN_MS) after now; the dashed
// line is cut at that edge.
const FORECAST_SPAN = 2;
const FORECAST_MIN_MS = 30 * 60000;
// Press-and-hold on a stepper: first repeat after REPEAT_DELAY, then every REPEAT_MS.
const REPEAT_DELAY = 400;
const REPEAT_MS = 110;
// Minimum rise before the backend estimates (README: 6 deg C), per unit.
const RISE = { "°C": 6, "°F": 11 };
const DONENESS_STORE = "inkbird-cook-card.doneness";
// Motion (see the motion helpers): digit roll, crossfade out / in.
const ROLL_MS = 350;
const FADE_OUT_MS = 120;
const FADE_IN_MS = 200;
const EASE_OUT = "cubic-bezier(0.23, 1, 0.32, 1)";
// Curve display: a centred mean over SMOOTH_S seconds (the newest SMOOTH_S / 2
// seconds use the past only), about CURVE_POINTS points across the chart.
const SMOOTH_S = 90;
const CURVE_POINTS = 200;
// Non-breaking space between a number and its unit (no "6 / °C" on phones).
const NB = "\u00a0";
const TIMER_KEYS = {
  duration: "number.timer_duration",
  countdown: "button.start_countdown",
  countUp: "button.start_count_up",
  reset: "button.reset_timer",
  end: "sensor.timer_end",
  running: "binary_sensor.timer_running",
  alarm: "binary_sensor.timer_alarm",
};

const STRINGS = {
  de: {
    connected: "Verbunden",
    disconnected: "Getrennt",
    probe: "Fühler",
    station: "Station",
    start: "Start",
    ovenOptional: "Garraum (optional)",
    oven: "Garraum",
    off: "Aus",
    on: "An",
    target: "Ziel",
    low: "Untergrenze",
    preAlarm: "Vorwarnung",
    settings: "Einstellungen",
    apply: "Übernehmen",
    applied: "Übernommen",
    now: "jetzt",
    forecast: "Prognose",
    range: "Bereich",
    inRange: "Im Bereich",
    finishAt: "Fertig",
    remaining: "Noch",
    runningFor: "Läuft seit",
    since: "ab {time}",
    status: "Status",
    high: "Obergrenze",
    duration: "Dauer",
    estimating: "Schätzung läuft",
    estimatingNote: "(ab {rise})",
    stall: "Plateau",
    stallHint: "Kerntemperatur steht, dauert länger",
    notBefore: "frühestens",
    atLeast: "mind.",
    chart: "Temperaturverlauf",
    ovenNote: "(mit Garraum)",
    curveNote: "(Kurve)",
    unreachableLevel: "Kurve flacht bei ≈{temp} ab – Ziel wohl nicht erreichbar",
    unreachableLate: "Ziel erst sehr spät – Zeit nicht schätzbar",
    done: "fertig",
    mute: "Alarm stummschalten",
    finish: "Garen beenden",
    failed: "Fehlgeschlagen",
    mode: "Modus",
    modeTarget: "Ziel",
    modeRange: "Bereich",
    modeLow: "Nur Untergrenze",
    timer: "Timer",
    countdown: "Countdown",
    countUp: "Hochzählen",
    resetTimer: "Zurücksetzen",
    timerDone: "Abgelaufen",
    search: "In allen Kategorien suchen",
    searchClose: "Suche schließen",
    searchClear: "Suche leeren",
    categories: "Kategorien",
    recent: "Zuletzt",
    recentTitle: "Zuletzt gegart",
    recentHint: "Ein Tipp übernimmt alles, dann nur noch starten.",
    recentEmpty: "Noch keine Garung gestartet.",
    customTemp: "Eigene Temperatur",
    customShort: "Eigene",
    customSub: "Ohne Gargut-Vorlage: Ziel oder Grenzen selbst setzen.",
    customSub2: "Ziel oder Grenzen selbst setzen",
    hitsFor: "Treffer für „{q}“",
    hitCount1: "1 Treffer in allen Gruppen",
    hitCountN: "{n} Treffer in allen Gruppen",
    noHits: "Kein Gargut gefunden. Für einen freien Wert:",
    foundAs: "gefunden als „{a}“",
    levels: "{n} Gargrade",
    doneness: "Gargrad",
    pleaseChoose: "Bitte wählen",
    noDonenessYet: "noch kein Gargrad",
    notAvailable: "nicht verfügbar",
    noFood: "Noch kein Gargut gewählt",
    noFoodHint: "Links eine Kategorie und ein Gargut antippen, oben suchen oder unter „Zuletzt“ eine frühere Garung übernehmen.",
    ovenTitle: "Garraum-Temperatur",
    ovenSub: "optional · Fertig-Zeit dann „mit Garraum“",
    chooseFood: "Gargut wählen",
    thenStart: "dann hier starten",
    chooseDoneness: "Gargrad wählen",
    donenessMissing: "Gargrad fehlt noch",
    noOven: "ohne Garraum",
    ovenAt: "Garraum {v}",
    fromTemp: "ab {v}",
    beforeTarget: "vor Ziel",
    preAt: "Vorwarnung bei {v}",
    modeTargetDesc: "Meldet, wenn das Ziel erreicht ist",
    modeRangeDesc: "Unter- und Obergrenze überwachen",
    modeLowDesc: "Nur die Untergrenze überwachen",
    coreHint: "Kerntemperatur",
    lowRangeHint: "unter der Obergrenze",
    lowAloneHint: "Alarm darunter",
    highHint: "Grenze, kein Ziel",
    trackHint: "Antippen oder ziehen, ganze Grad. Fein mit den Tasten.",
    preStatus: "{d} vor Ziel · bei {v}",
    preLocked: "nur im Modus Ziel",
    preLockedNote: "Vorwarnung gibt es nur im Modus Ziel.",
    distance: "Abstand",
    back: "Zurück",
    editorDevice: "Thermometer",
    editorHelp: "Leer: das einzige Thermometer wird automatisch verwendet",
    editorFallback: "Geräte-ID (leer = automatisch)",
  },
  en: {
    connected: "Connected",
    disconnected: "Disconnected",
    probe: "Probe",
    station: "Station",
    start: "Start",
    ovenOptional: "Oven (optional)",
    oven: "Oven",
    off: "Off",
    on: "On",
    target: "Target",
    low: "Lower limit",
    preAlarm: "Pre-alarm",
    settings: "Settings",
    apply: "Apply",
    applied: "Applied",
    now: "now",
    forecast: "Forecast",
    range: "Range",
    inRange: "In range",
    finishAt: "Done at",
    remaining: "Remaining",
    runningFor: "Running for",
    since: "since {time}",
    status: "Status",
    high: "Upper limit",
    duration: "Duration",
    estimating: "Estimating",
    estimatingNote: "(after {rise} rise)",
    stall: "Stall",
    stallHint: "Core temperature plateau, takes longer",
    notBefore: "not before",
    atLeast: "at least",
    chart: "Temperature curve",
    ovenNote: "(oven-based)",
    curveNote: "(curve)",
    unreachableLevel: "Levelling off at ≈{temp} – target likely out of reach",
    unreachableLate: "Target very late – time can't be estimated",
    done: "done",
    mute: "Mute alarm",
    finish: "Finish cook",
    failed: "Failed",
    mode: "Mode",
    modeTarget: "Target",
    modeRange: "Range",
    modeLow: "Lower limit only",
    timer: "Timer",
    countdown: "Count down",
    countUp: "Count up",
    resetTimer: "Reset",
    timerDone: "Time's up",
    search: "Search all categories",
    searchClose: "Close search",
    searchClear: "Clear search",
    categories: "Categories",
    recent: "Recent",
    recentTitle: "Recently cooked",
    recentHint: "One tap takes over everything. Then just start.",
    recentEmpty: "No cook started yet.",
    customTemp: "Custom temperature",
    customShort: "Custom",
    customSub: "Without a food preset: set a target or limits yourself.",
    customSub2: "Set a target or limits yourself",
    hitsFor: "Results for “{q}”",
    hitCount1: "1 result in all groups",
    hitCountN: "{n} results in all groups",
    noHits: "No food found. For a free value:",
    foundAs: "found as “{a}”",
    levels: "{n} doneness levels",
    doneness: "Doneness",
    pleaseChoose: "Please choose",
    noDonenessYet: "no doneness yet",
    notAvailable: "not available",
    noFood: "No food chosen yet",
    noFoodHint: "Tap a category and a food on the left, search above, or take over an earlier cook from “Recent”.",
    ovenTitle: "Oven temperature",
    ovenSub: "optional · finish time then “oven-based”",
    chooseFood: "Choose a food",
    thenStart: "then start here",
    chooseDoneness: "Choose doneness",
    donenessMissing: "Doneness is still missing",
    noOven: "no oven",
    ovenAt: "Oven {v}",
    fromTemp: "from {v}",
    beforeTarget: "before target",
    preAt: "Pre-alarm at {v}",
    modeTargetDesc: "Alerts when the target is reached",
    modeRangeDesc: "Watches a lower and an upper limit",
    modeLowDesc: "Watches the lower limit only",
    coreHint: "Core temperature",
    lowRangeHint: "below the upper limit",
    lowAloneHint: "alert below it",
    highHint: "limit, not a target",
    trackHint: "Tap or drag, whole degrees. Fine-tune with the buttons.",
    preStatus: "{d} before target · at {v}",
    preLocked: "target mode only",
    preLockedNote: "The pre-alarm needs the Target mode.",
    distance: "Distance",
    back: "Back",
    editorDevice: "Thermometer",
    editorHelp: "Empty: the only thermometer is used automatically",
    editorFallback: "Device ID (empty = automatic)",
  },
};

// ------------------------------------------------------------ pure helpers

function esc(value) {
  return String(value ?? "").replace(
    /[&<>"']/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]
  );
}

// Language, locale, unit and strings of a hass object.
function localeOf(hass) {
  const raw = (hass && ((hass.locale && hass.locale.language) || hass.language)) || "en";
  const lang = String(raw).toLowerCase().startsWith("de") ? "de" : "en";
  let locale = String(raw);
  try {
    Intl.NumberFormat(locale);
  } catch (_err) {
    locale = lang;
  }
  // unit: HA unit system, the fallback for entities without a unit.
  const unitRaw = hass && hass.config && hass.config.unit_system && hass.config.unit_system.temperature;
  const unit = unitRaw === "°F" ? "°F" : "°C";
  const timeFormat = (hass && hass.locale && hass.locale.time_format) || "language";
  const numberFormat = (hass && hass.locale && hass.locale.number_format) || "language";
  return { lang, locale, unit, timeFormat, numberFormat, t: STRINGS[lang] };
}

// Temperature unit of an entity (unit_of_measurement), else the fallback.
function unitOf(state, fallback = "°C") {
  const u = state && state.attributes && state.attributes.unit_of_measurement;
  return u === "°F" || u === "°C" ? u : fallback;
}

function convertTemp(value, from, to) {
  if (value === null || value === undefined || from === to) return value;
  return to === "°F" ? cToF(value) : fToC(value);
}

// Locale and options for numbers after hass.locale.number_format.
const NUMBER_LOCALES = { comma_decimal: "en-US", decimal_comma: "de-DE", space_comma: "fr-FR" };
function numberLocale(loc) {
  if (typeof loc === "string") return [loc, {}];
  const l = loc || {};
  switch (l.numberFormat) {
    case "system":
      return [undefined, {}];
    case "none":
      return [l.locale, { useGrouping: false }];
    default:
      return [NUMBER_LOCALES[l.numberFormat] || l.locale || "en", {}];
  }
}

// loc: localeOf() result (or a plain locale string).
function fmt(value, digits = 0, loc = "en") {
  if (value === null || value === undefined || !Number.isFinite(Number(value))) return "—";
  const [locale, extra] = numberLocale(loc);
  return Number(value).toLocaleString(locale, {
    ...extra,
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  });
}

function num(state) {
  if (!state || state.state === "unavailable" || state.state === "unknown") return null;
  const v = Number(state.state);
  return Number.isFinite(v) ? v : null;
}

function known(state) {
  return !!state && state.state !== "unavailable" && state.state !== "unknown" && state.state !== "";
}

// Does the browser's own locale use a 12-hour clock?
function systemUses12h() {
  try {
    const o = new Intl.DateTimeFormat(undefined, { hour: "numeric" }).resolvedOptions();
    if (o.hourCycle) return o.hourCycle === "h11" || o.hourCycle === "h12";
    return !!o.hour12;
  } catch (_err) {
    return false;
  }
}

// Time of day after hass.locale.time_format: "language" (default of the
// language), "system" (browser default), "12" or "24".
function clock(date, loc = localeOf(null)) {
  const opts = { hour: loc.lang === "de" ? "2-digit" : "numeric", minute: "2-digit" };
  if (loc.timeFormat === "12") opts.hour12 = true;
  else if (loc.timeFormat === "24") opts.hour12 = false;
  else if (loc.timeFormat === "system") opts.hour12 = systemUses12h();
  return date.toLocaleTimeString(loc.locale, opts);
}

// Remaining time: "N min" below an hour, then "H:MM h" (de) / "H h M min" (en).
function remainingText(minutes, loc = localeOf(null)) {
  if (minutes < 60) return `${minutes}${NB}min`;
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return loc.lang === "de" ? `${h}:${String(m).padStart(2, "0")}${NB}h` : `${h}${NB}h ${m}${NB}min`;
}

const cToF = (c) => c * 1.8 + 32;
const fToC = (f) => (f - 32) / 1.8;

// Display-unit value -> deg C for the start_cook service.
function toServiceC(value, unit, digits = 1) {
  const c = unit === "°F" ? fToC(value) : value;
  const k = 10 ** digits;
  return Math.round(c * k) / k;
}

// Device and its entities ("<domain>.<translation_key>" -> entity_id).
function findEntities(hass, config) {
  const reg = (hass && hass.entities) || {};
  let deviceId = config.device_id || null;
  if (!deviceId && config.entity && reg[config.entity]) deviceId = reg[config.entity].device_id || null;
  if (!deviceId && !config.entity) {
    const devices = new Set(
      Object.values(reg)
        .filter((e) => e.platform === DOMAIN && e.device_id)
        .map((e) => e.device_id)
    );
    if (devices.size === 1) deviceId = [...devices][0];
  }
  const ids = {};
  if (deviceId) {
    for (const e of Object.values(reg)) {
      if (e.device_id !== deviceId || e.platform !== DOMAIN || !e.translation_key) continue;
      const key = `${e.entity_id.split(".")[0]}.${e.translation_key}`;
      if (!ids[key]) ids[key] = e.entity_id;
    }
  }
  // device_id wins: `entity` only when it belongs to that device (or there
  // is no device_id).
  const entityDevice = config.entity && reg[config.entity] ? reg[config.entity].device_id : null;
  if (config.entity && (!config.device_id || entityDevice === config.device_id)) ids["sensor.temperature"] = config.entity;
  return { deviceId, ids };
}

// Oven field text (display unit) -> 0 (empty = not set), whole degrees, or
// null (invalid). A comma is accepted as decimal separator.
function ovenInput(text, unit = "°C") {
  const s = String(text ?? "").trim().replace(",", ".");
  if (s === "") return 0;
  const v = Number(s);
  const lim = LIMITS[unit] || LIMITS["°C"];
  return Number.isFinite(v) && v >= lim.ovenMin && v <= lim.ovenMax ? Math.round(v) : null;
}

// Custom mode of the selection: "target" | "range" | "low" (service modes).
// sel.lowOn (older callers) means range.
function customMode(sel) {
  if (sel.mode === "range" || sel.mode === "low" || sel.mode === "target") return sel.mode;
  return sel.lowOn ? "range" : "target";
}

// ------------------------------------------------------------ food picker

// Categories of the picker: names and the foods of each come from the presets
// (`categories`, a food's `category`); the card only knows the icon of each
// category key. The custom category is not a group (it has its own view).
const CATEGORY_ICONS = { rind: "cow", schwein: "pig", gefluegel: "chicken", ente: "duck", lamm: "sheep", wild: "deer", fisch: "fish", hack: "grinder" };
const FIRST_CATEGORY = "rind";
function groupsOf(presets) {
  if (!presets || !Array.isArray(presets.categories)) return [];
  return presets.categories
    .filter((c) => c.key !== presets.custom)
    .map((c) => ({ id: c.key, icon: CATEGORY_ICONS[c.key] || "pot", name: c.name, name_en: c.name_en, foods: presets.foods.filter((f) => f.category === c.key) }));
}
function groupOfFood(presets, food) {
  return food ? groupsOf(presets).find((g) => g.id === food.category) || null : null;
}

// Inline stroke icons (24 x 24), the inner markup.
const ICONS = {
  search: '<circle cx="11" cy="11" r="6.5"></circle><path d="m16 16 4.5 4.5"></path>',
  close: '<path d="M6 6l12 12M18 6 6 18"></path>',
  clock: '<circle cx="12" cy="12" r="9"></circle><path d="M12 7v5l3 2"></path>',
  thermo: '<path d="M10 13.5V5a2 2 0 0 1 4 0v8.5a4 4 0 1 1-4 0z"></path><path d="M12 9.5v6"></path>',
  flame: '<path d="M12 3c1 3 5 5 5 10a5 5 0 0 1-10 0c0-3 2-4 2-7 1.5 1 2.5 2.5 3 4 .5-2 0-5 0-7z"></path>',
  chevron: '<path d="M9 6l6 6-6 6"></path>',
  back: '<path d="M15 6l-6 6 6 6"></path>',
  play: '<path d="M7 5l12 7-12 7z"></path>',
  cow: '<path d="M5.5 3.5c0 2.5 1.3 4.5 3.5 4.5h6c2.2 0 3.5-2 3.5-4.5"></path><path d="M9 8.5c-1.6 0-3.6.4-4.8 1.8 1 1 2.6 1.3 3.8 1.2"></path><path d="M15 8.5c1.6 0 3.6.4 4.8 1.8-1 1-2.6 1.3-3.8 1.2"></path><path d="M8 8v6.5M16 8v6.5"></path><rect x="7" y="14" width="10" height="6.5" rx="3.25"></rect><path d="M10.3 17.2h.01M13.7 17.2h.01"></path>',
  pig: '<path d="M6.6 8.2 5 3.8l4.4 2"></path><path d="M17.4 8.2 19 3.8l-4.4 2"></path><circle cx="12" cy="13" r="7.5"></circle><ellipse cx="12" cy="15.3" rx="3.2" ry="2.3"></ellipse><path d="M10.9 15.3h.01M13.1 15.3h.01M9 11h.01M15 11h.01"></path>',
  chicken: '<circle cx="9.5" cy="7.5" r="2.8"></circle><path d="M8.3 4.4c.2-1.3 2-1.6 2.6-.4"></path><path d="M6.8 7.4 5 8.2l1.9.6"></path><path d="M11.8 9.2c3.6.2 7.7 2.1 7.7 6a5 5 0 0 1-5 5h-3.3a5 5 0 0 1-5-5c0-2.1.9-3.6 2.4-4.6"></path><path d="M11 20.2v1.8M14.5 20.2v1.8"></path>',
  sheep: '<path d="M6.8 9.3A2.6 2.6 0 0 1 8.6 5a2.6 2.6 0 0 1 3.4-1.6A2.6 2.6 0 0 1 15.4 5a2.6 2.6 0 0 1 1.8 4.3"></path><path d="M8 9v5.5a4 4 0 0 0 8 0V9"></path><path d="M8 10.5 4.6 11.8M16 10.5l3.4 1.3"></path><path d="M10.4 12.3h.01M13.6 12.3h.01"></path>',
  fish: '<path d="M2.5 12c3-5 9.5-6 13.5-2l5-3v10l-5-3c-4 4-10.5 3-13.5-2z"></path><path d="M7.5 11h.01"></path>',
  pot: '<path d="M4.5 11h15v5a4 4 0 0 1-4 4h-7a4 4 0 0 1-4-4z"></path><path d="M3 11h18M2 13h2.5M19.5 13H22"></path><path d="M9.5 3.5c-.9.9.9 1.8 0 3M14.5 3.5c-.9.9.9 1.8 0 3"></path>',
  duck: '<circle cx="8.5" cy="7" r="2.6"></circle><path d="M6 7.6H3.2l2.6 1.4"></path><path d="M10.6 8.9c-.8 1-1.3 2.2-1.3 3.6H4.5c0 4 3.2 6.5 8 6.5s8-2.6 8-6.5c0-1.8-.8-3.2-2-4-1 1.8-3.2 2.8-5.5 2.5"></path><path d="M8.6 6.4h.01"></path>',
  deer: '<path d="M9.5 11c0 3.8 1.2 7.4 2.5 8.9 1.3-1.5 2.5-5.1 2.5-8.9a2.5 2.5 0 0 0-5 0z"></path><path d="M10 9.2C8 7.8 6.6 5.8 6.6 3M6.6 5.8 4.6 4.3M8.2 7.6l-2.1.2M14 9.2c2-1.4 3.4-3.4 3.4-6.2M17.4 5.8l2-1.5M15.8 7.6l2.1.2"></path><path d="M9.6 11.4 6.6 10.6l2.9 2.1M14.4 11.4l3-.8-2.9 2.1"></path><path d="M12 17.6h.01"></path>',
  grinder: '<path d="M5.5 3.5h8l-2 4.5h-4z"></path><rect x="4" y="8" width="11" height="6" rx="2"></rect><path d="M15 9h2.5v4H15"></path><path d="M17.5 10h3M17.5 12h3"></path><path d="M7 14v4.5h5V14M5 20.5h9"></path>',
};
function icon(name, cls = "") {
  return `<svg class="ic${cls ? ` ${cls}` : ""}" viewBox="0 0 24 24" aria-hidden="true">${ICONS[name] || ""}</svg>`;
}

// One line icon per food, by preset key (24 x 24 grid, stroke 1.75, round
// caps; drawn in currentColor). A key without an icon shows none.
const FOOD_ICONS = {
  beef_steak: '<path d="M5 9c1-3.5 4.5-5 8-4.6 4 .5 6.6 3.3 6.2 6.8-.3 2.8-2.3 4-4.4 5.2-1.7 1-2.6 2.9-5.4 2.9C6 19.3 4 16.6 4.2 13c.1-1.4.4-2.8.8-4z"></path><path d="M7.8 8.6c2-1.7 5.4-1.8 7.6 0"></path><circle cx="13.3" cy="12.4" r="1.9"></circle>',
  roast_beef: '<rect x="3" y="6.5" width="18" height="11" rx="4"></rect><rect x="7" y="9.5" width="10" height="5" rx="2.5"></rect>',
  beef_pot_roast: '<rect x="3" y="8" width="10.5" height="9" rx="3"></rect><path d="M5.5 11.5h5.5"></path><path d="M15.5 8h2.4l2.4 9h-2.4z"></path>',
  tafelspitz: '<path d="M4.5 12h15v4.5a4 4 0 0 1-4 4h-7a4 4 0 0 1-4-4z"></path><path d="M3 12h18"></path><path d="M7.5 12c0-2.2 2-3.6 4.5-3.6s4.5 1.4 4.5 3.6"></path><path d="M12 3c-.9.9.9 1.8 0 3"></path>',
  brisket: '<rect x="3" y="7.5" width="18" height="10" rx="3"></rect><path d="M3.3 11c3 1 5.5-1 8.7 0s5.7 1 8.7 0"></path><path d="M9 13.8v3.4M13 13.8v3.4M17 13.8v3.4"></path>',
  pulled_beef: '<path d="M3 20h13"></path><path d="M3.5 17c2-1 3.5.4 5.5-.4s3.5.4 5.5-.4M4.5 13.8c2-1 3.5.4 5.5-.4s3 .4 4.5-.3M6 10.8c1.6-.8 3 .4 4.5-.3"></path><path d="M17.5 3v5M19.5 3v5M21.5 3v5M17.5 8a2 2 0 0 0 4 0M19.5 10v10"></path>',
  veal_steak: '<path d="M4.6 10.2C5.3 6.8 8.3 4.6 12 4.6c4.2 0 7.4 2.4 7.4 6 0 3.4-2.8 4.8-5.2 6.2-2 1.2-3.3 3.2-6 3.2-2.4 0-4.2-2-4.2-4.8 0-1.8.3-3.4.6-5z"></path><path d="M8.6 9.2h6.2M11.7 9.2v6.6"></path>',
  veal_roast: '<rect x="2.5" y="10" width="14" height="9" rx="4.5"></rect><path d="M7.5 10.2c-.7 2.8-.7 5.8 0 8.6M12 10.2c-.7 2.8-.7 5.8 0 8.6"></path><path d="M15.5 8.5 21 3"></path><path d="M17.3 6.7c-1-.2-1.6-1-1.5-2 1 .1 1.6 1 1.5 2zM19.2 4.8c-1-.2-1.6-1-1.5-2 1 .1 1.6 1 1.5 2zM17.3 6.7c.2 1 1 1.6 2 1.5-.1-1-1-1.6-2-1.5z"></path>',
  veal_shank: '<path d="M12 3.5c2.5 0 3.6 1.4 5.4 2.4s3.1 3 3.1 5.6-1 4-2.6 5.6S14.4 20.5 12 20.5s-4-1.1-5.6-2.6S3.5 14.6 3.5 12s1.5-4 3-5.4S9.5 3.5 12 3.5z"></path><circle cx="12.5" cy="12" r="3.2"></circle><circle cx="12.5" cy="12" r="1.2"></circle>',
  pork_tenderloin: '<path d="M3 13.5c0-2 1.8-3.5 4-3.5h7.5v7H7c-2.2 0-4-1.5-4-3.5z"></path><ellipse cx="17.3" cy="13.5" rx="1.5" ry="3.5"></ellipse><ellipse cx="20.6" cy="13.5" rx="1.2" ry="3"></ellipse>',
  pork_chop: '<path d="M13.8 4.5c3.5 0 6.2 2.6 6.2 5.9 0 4-3.6 7.1-8 7.1h-2.3l-3.4 3.2a1.5 1.5 0 0 1-2.2-2l2.3-2.8C5.6 14.6 5 13.1 5 11.4 5 7.6 8.9 4.5 13.8 4.5z"></path><path d="M8.4 8.3c1.4-1.5 3.4-2.2 5.6-2.1"></path><circle cx="14" cy="11.2" r="2.3"></circle>',
  pork_loin_roast: '<rect x="3" y="8.5" width="18" height="9.5" rx="4"></rect><path d="M5.2 11.6c4.5-1.2 9.1-1.2 13.6 0"></path>',
  pork_neck: '<path d="M4 9.5C4 7 6.5 5 9.5 5h5c3 0 5.5 2 5.5 5v4c0 3-2.5 5-5.5 5h-5C6.5 19 4 17 4 14.5z"></path><path d="M8 9c1.2 1 1 2.5 2.5 3s2.5 2 2 3.5M14.5 8c-.2 1.5 1 2.5 2 3"></path>',
  pork_roast: '<rect x="3.5" y="7.5" width="17" height="10" rx="5"></rect><path d="M8.2 7.8c-.8 3-.8 6.4 0 9.4M12 7.5c-.8 3.2-.8 6.8 0 10M15.8 7.8c-.8 3-.8 6.4 0 9.4"></path>',
  crackling_roast: '<path d="M3 18h18"></path><path d="M3.5 18C3.5 11.5 7.3 7 12 7s8.5 4.5 8.5 11"></path><path d="M7 11.5l4 4M10 8.6l6 6M14.5 8.3l3.8 3.8M17.2 11.4l-4 4M14 8.6l-6 6M9.5 8.3 5.8 12"></path>',
  pork_belly: '<rect x="3" y="7" width="18" height="11" rx="2.5"></rect><path d="M3 10.5c3 .8 6-.8 9 0s6 .8 9 0M3 14.5c3-.8 6 .8 9 0s6-.8 9 0"></path>',
  spareribs: '<rect x="3" y="10.5" width="18" height="7" rx="2.5"></rect><path d="M7.5 9v10M12 9v10M16.5 9v10"></path><path d="M9.6 6.8c-.9-.9.9-1.8 0-3.1M14.4 6.8c-.9-.9.9-1.8 0-3.1"></path>',
  pulled_pork: '<path d="M6.2 9c1.8-2.6 5-3.6 8-3 3.2.6 5.4 3 5.6 6.2.2 3.4-2.2 6.6-5.8 7.6-3.6 1-7.2-.4-8.6-3.4-1-2.4-.8-5.2.8-7.4z"></path><path d="M6.6 8.6 4.6 6.6"></path><circle cx="3.8" cy="5.8" r="1.15"></circle><path d="M9.5 7.4l7.8 9.4M13.6 6.4l5.6 6.8M5.8 12l5.4 6.6M15.8 7.4l-8.9 10M19.4 11.2l-6.6 7.6"></path>',
  kassler: '<path d="M12 8c3 0 5 2 5 4.5 0 3.2-2.8 5.5-6.4 5.5H9l-2.7 2.6a1.2 1.2 0 0 1-1.8-1.6l1.8-2.2c-.8-.9-1.3-2.1-1.3-3.4C5 10.4 8.1 8 12 8z"></path><circle cx="12" cy="12.6" r="1.8"></circle><path d="M17.5 6.5c-.9-.9.9-1.8 0-3M20.5 7.5c-.9-.9.9-1.8 0-3"></path>',
  fresh_ham: '<path d="M15.3 14.3c-1.6 1.6-4 2.2-6.3 1.7-3.2-.6-5.5-3-5.5-6 0-3.6 2.9-6.5 6.5-6.5 3 0 5.4 2 6.2 4.8.5 2.2 0 4.4-.9 6z"></path><path d="M15.3 14.3l2.4 2.4"></path><circle cx="19.2" cy="17.4" r="1.25"></circle><circle cx="17.4" cy="19.2" r="1.25"></circle><path d="M6.4 10.4c.3-2.4 2.2-4.2 4.6-4.4"></path>',
  precooked_ham: '<ellipse cx="12" cy="13.5" rx="8.5" ry="6.5"></ellipse><ellipse cx="12" cy="14" rx="5.8" ry="4"></ellipse><path d="M9 3c-.9.9.9 1.8 0 3M15 3c-.9.9.9 1.8 0 3"></path>',
  chicken_breast: '<path d="M6 17.5C3.6 15.2 4 10 7.5 7S16 3.7 18.5 6s1.5 7.7-2.5 10.8S8.4 19.8 6 17.5z"></path><path d="M9 14c2.2-.6 4.4-2.4 5.6-4.6"></path>',
  chicken_thigh: '<ellipse cx="9.4" cy="9.4" rx="6.2" ry="4.6" transform="rotate(45 9.4 9.4)"></ellipse><path d="M13.6 13.6l3.6 3.6"></path><circle cx="18.9" cy="17.6" r="1.3"></circle><circle cx="17.6" cy="18.9" r="1.3"></circle>',
  chicken_whole: '<ellipse cx="10.5" cy="12.5" rx="7.5" ry="5.5"></ellipse><path d="M7 12c1.6 1.8 4.2 2 6.4 1"></path><path d="M16.2 15.8l2.4 2.4"></path><circle cx="20" cy="18.2" r="1.15"></circle><circle cx="18.6" cy="19.6" r="1.15"></circle>',
  turkey_breast: '<path d="M5 16.5C2.8 14.4 3.4 9.6 7 7s9.4-3 11.6-.8 1.2 7.2-2.6 10S7.2 18.6 5 16.5z"></path><path d="M8.4 7.4 12.6 17M13.4 5.7l3.8 8.4"></path>',
  turkey_leg: '<path d="M15.5 9.5C14.3 7.4 12.2 6 9.5 6 5.9 6 3 8.7 3 12s2.9 6 6.5 6c2.7 0 4.8-1.4 6-3.5"></path><path d="M15.5 9.5l2.5 1v3l-2.5 1"></path><path d="M18 10.5h1.5l1 .7-1 .8 1 .7-1 .8H18"></path>',
  turkey_whole: '<path d="M3.5 15.5c0-4.5 3.8-7.5 8.5-7.5s8.5 3 8.5 7.5z"></path><path d="M2.5 18.5h19"></path><path d="M7.3 9.6 5.6 6.8M16.7 9.6l1.7-2.8"></path><circle cx="5" cy="5.8" r="1.1"></circle><circle cx="19" cy="5.8" r="1.1"></circle><path d="M9.6 12.3c1.4 1.2 3.4 1.2 4.8 0"></path>',
  duck_breast: '<path d="M3.5 14c1.5-4.5 5.5-7.5 10-7.5 3.5 0 6.5 1.5 7 4-2 3.5-6 6-10.5 6.5-3 .3-5.5-.8-6.5-3z"></path><path d="M8.4 10.6l4.6 4.6M12 8.6l4.8 4.8M16.6 8.6l-5.8 5.8M12.6 8.3 7.6 13.3"></path>',
  duck_legs: '<ellipse cx="7.2" cy="7.2" rx="4.4" ry="3.2" transform="rotate(45 7.2 7.2)"></ellipse><path d="M10.3 10.3l6.4 6.4"></path><circle cx="18.6" cy="17.2" r="1.05"></circle><circle cx="17.2" cy="18.6" r="1.05"></circle><ellipse cx="16.8" cy="7.2" rx="4.4" ry="3.2" transform="rotate(-45 16.8 7.2)"></ellipse><path d="M13.7 10.3l-6.4 6.4"></path><circle cx="5.4" cy="17.2" r="1.05"></circle><circle cx="6.8" cy="18.6" r="1.05"></circle>',
  duck_whole: '<path d="M3 13.5c0-2.5 2.5-4.5 6-4.5h6.5c2.5 0 4.5 1.2 6 3.5-1.5.5-2.5 1.3-3 2.5-.8 2-3 3.5-6 3.5H8c-3 0-5-2-5-5z"></path><path d="M2.5 20.5h19"></path><path d="M7.5 12.5c2 1.5 5 1.5 7 0"></path>',
  goose_breast: '<path d="M3.5 15c1.5-5 5.5-8.5 10.5-8.5 3.5 0 6.5 1.8 7 4.5-2 4-6.5 6.5-11 7-3.2.3-5.6-1-6.5-3z"></path><path d="M6.6 13.4c1.5-3.2 4.4-5.2 7.6-5.2 2.2 0 4.2.9 5 2.4"></path>',
  goose_whole: '<path d="M2.5 16c0-4.4 3.4-7.5 7.5-7.5s7.5 3.1 7.5 7.5z"></path><path d="M2 19h20"></path><path d="M6 10.2 4.8 7.8M14 10.2l1.2-2.4"></path><circle cx="4.4" cy="6.8" r="1"></circle><circle cx="15.6" cy="6.8" r="1"></circle><circle cx="20" cy="14.5" r="2"></circle><path d="M20 12.5v-1.5"></path>',
  lamb_rack: '<circle cx="8.5" cy="15" r="4.8"></circle><circle cx="8.5" cy="15" r="2"></circle><path d="M11.9 11.6 18 5.5"></path><circle cx="19.2" cy="4.8" r="1.3"></circle>',
  lamb_leg: '<path d="M4.5 17.5c-2-2-1.6-5.8 1.2-8.6s7-4 10-2.5c1.8.9 2 2.8 1 4.4l-2.2 3.3c-1 1.5-2.6 2.6-4.4 3.3-2 .8-4.2 1.4-5.6.1z"></path><path d="M16.2 8.6 19.8 5"></path><circle cx="20.7" cy="4.1" r="1.15"></circle>',
  lamb_shoulder: '<path d="M4 8.5 18 5.5c1.6-.3 2.8 1 2.4 2.6L18 17.5c-.4 1.4-1.8 2.2-3.2 1.8L5.5 16.6C3.9 16.2 3 14.6 3.4 13z"></path><path d="M8.5 10.5l6.5-1.5-1.5 6z"></path>',
  venison: '<ellipse cx="8.5" cy="15.3" rx="5.5" ry="2.8"></ellipse><path d="M3 15.3v1.6c0 1.6 2.5 2.9 5.5 2.9s5.5-1.3 5.5-2.9v-1.6"></path><path d="M18 14.5V4.5M18 7.2l-2.6-2.6M18 10.4l2.6-2.6M18 5.6l1.8-1.8"></path>',
  red_deer_saddle: '<rect x="2.5" y="11" width="14" height="5.5" rx="2.75"></rect><path d="M5.5 16.5V20M9.5 16.5V20M13.5 16.5V20"></path><path d="M19 11V3.5M19 6.2 17 4.2M19 8.6l2.2-2.2M19 4.8l1.6-1.6"></path>',
  red_deer_roast: '<rect x="2.5" y="10" width="14" height="9" rx="4.5"></rect><path d="M6.6 10.3c-.7 2.7-.7 5.7 0 8.4M10.5 10c-.7 2.9-.7 6.1 0 9M14 10.4c-.6 2.6-.6 5.6 0 8.2"></path><path d="M19 11V3.5M19 6.2 17 4.2M19 8.6l2.2-2.2M19 4.8l1.6-1.6"></path>',
  wild_boar_saddle: '<rect x="2.5" y="11" width="14" height="5.5" rx="2.75"></rect><path d="M5.5 16.5V20M9.5 16.5V20M13.5 16.5V20"></path><path d="M16 3.6c3.5-.4 5.8 2 5.5 5.8-1.2-1.8-3-2.7-5-2.5"></path><path d="M16 3.6c-.3 1.2 0 2.3.5 3.3"></path>',
  wild_boar_roast: '<rect x="2.5" y="10" width="14" height="9" rx="4.5"></rect><path d="M6.6 10.3c-.7 2.7-.7 5.7 0 8.4M10.5 10c-.7 2.9-.7 6.1 0 9M14 10.4c-.6 2.6-.6 5.6 0 8.2"></path><path d="M16 3.6c3.5-.4 5.8 2 5.5 5.8-1.2-1.8-3-2.7-5-2.5"></path><path d="M16 3.6c-.3 1.2 0 2.3.5 3.3"></path>',
  fish: '<path d="M3 12c2.5-4 7-5.5 11-4.5 1.6.4 3 1.3 4 2.5l3-2.5v9l-3-2.5c-1 1.2-2.4 2.1-4 2.5-4 1-8.5-.5-11-4.5z"></path><path d="M8.2 9.4c.9 1.7.9 3.5 0 5.2"></path><path d="M11.2 10.2l1.6 3.6M14.2 10l1.6 3.6"></path><path d="M5.6 11.4h.01"></path>',
  salmon: '<path d="M3.5 17.5 8.8 6.5h11.7l-5.3 11z"></path><path d="M11.4 9l-2.5 6M14.4 9l-2.5 6M17.4 9l-2.5 6"></path>',
  tuna: '<path d="M4 9.8c1-3.5 4.5-5.5 8.5-5.2 4.5.3 7.8 3.5 7.5 7.5-.3 4.2-4 7-8.5 7s-7.9-2.8-7.9-6.6c0-.9.1-1.8.4-2.7z"></path><path d="M10.8 10.8 7.5 7.3M13.2 10.8l3.6-3M10.8 13.2l-4.6 2.4M13.2 13.2l3 3.6"></path><circle cx="12" cy="12" r="1.3"></circle>',
  pike_perch: '<path d="M2.5 13c3-4.5 9-5.5 13-2l5-2.8v9.6l-5-2.8c-4 3.5-10 2.5-13-2z"></path><path d="M7 9.4 8 6.2l1.3 2.7 1.4-3.2 1.1 3 1.6-2.6.4 2.9"></path><path d="M6.4 12.4h.01"></path>',
  pollock: '<path d="M3 8.5c3-1.5 6-1.5 9 0s6 1.5 9 0v8c-3 1.5-6 1.5-9 0s-6-1.5-9 0z"></path><path d="M7.5 10l1.5 2.5-1.5 2.5M12 10.3l1.5 2.5-1.5 2.5M16.5 10l1.5 2.5-1.5 2.5"></path>',
  sea_bream: '<path d="M2.5 12c2.5-5 6-7.5 9.5-7.5 3 0 5.5 2.5 6.5 5l3-2.5v10l-3-2.5c-1 2.5-3.5 5-6.5 5-3.5 0-7-2.5-9.5-7.5z"></path><path d="M9.5 8c1 2.6 1 5.4 0 8"></path><path d="M6.4 10.6h.01"></path>',
  cod: '<path d="M3 12c3-3.8 8.5-5 12.5-2l5-2.5v9l-5-2.5C11.5 17 6 15.8 3 12z"></path><path d="M4.4 13.3c-.2 1.4-.9 2.4-2 2.9"></path><path d="M7.5 12.6c3 .6 6 .4 8.5-.6"></path><path d="M6 11.1h.01"></path>',
  trout: '<path d="M2.5 12c3.5-3.5 9-4.4 13-1.5l5-2.5v8l-5-2.5c-4 2.9-9.5 2-13-1.5z"></path><path d="M9 11.3h.01M11.5 13.2h.01M13.8 11h.01M11.3 10h.01M5.4 11.5h.01"></path>',
  halibut: '<path d="M3 12c2.2-3.8 5.8-5.6 9.4-5.6 2.8 0 4.9 1.4 6 3.1L21 8v8l-2.6-1.5c-1.1 1.7-3.2 3.1-6 3.1-3.6 0-7.2-1.8-9.4-5.6z"></path><path d="M7.5 12.3h9"></path><path d="M6.4 10h.01M8.3 9.2h.01"></path>',
  shrimp: '<path d="M19 7.5C17.5 5 15 4 12 4 7.6 4 4 7.6 4 12c0 3 1.7 5.4 4 6.5"></path><path d="M15.5 9.5c-1-1-2.2-1.5-3.5-1.5-2.2 0-4 1.8-4 4 0 1.4.7 2.6 1.8 3.3"></path><path d="M19 7.5l-3.5 2M8 18.5l1.8-3.2"></path><path d="M8 18.5l-1.2 2.8M8 18.5l2.7 1.8"></path><path d="M9.6 4.6l1 3.4M5.8 8l2.8 1.9"></path><path d="M19 7.5c1.5-.6 2.2-1.9 2-3.4"></path>',
  lobster: '<path d="M12 8.5c-1.7 0-2.5 1.3-2.5 3.5v3.5c0 1.5 1.1 2.5 2.5 2.5s2.5-1 2.5-2.5V12c0-2.2-.8-3.5-2.5-3.5z"></path><path d="M10.5 18l1.5 2.5 1.5-2.5"></path><path d="M7.2 8.3C5 8.5 3.6 6.8 4 4.5l2 1.5.3-2.3c1.9 1 2.4 3.3.9 4.6zM16.8 8.3c2.2.2 3.6-1.5 3.2-3.8l-2 1.5-.3-2.3c-1.9 1-2.4 3.3-.9 4.6z"></path><path d="M9.7 10.3 7.4 8.5M14.3 10.3l2.3-1.8M9.5 13.2H7.6M14.5 13.2h1.9M9.5 15.4H7.9M14.5 15.4h1.6"></path>',
  scallops: '<path d="M12 18.5 4.2 9.8C5.6 6.2 8.6 4 12 4s6.4 2.2 7.8 5.8z"></path><path d="M12 18.5 8.3 5.1M12 18.5V4M12 18.5l3.7-13.4"></path><path d="M9.2 17.6 8.3 20.3h7.4l-.9-2.7"></path>',
  burger: '<path d="M4 10.5C4 7 7.6 4.5 12 4.5s8 2.5 8 6z"></path><rect x="3.5" y="12.5" width="17" height="3" rx="1.5"></rect><path d="M4.5 17.5h15a2.5 2.5 0 0 1-2.5 2.5H7a2.5 2.5 0 0 1-2.5-2.5z"></path><path d="M10 7.5h.01M14 7.5h.01M12 6.5h.01"></path>',
  ground_meat: '<path d="M3 15.5h18l-1.5 3.5h-15z"></path><path d="M5 15.5c0-3.5 3-6 7-6s7 2.5 7 6"></path><path d="M8.5 12.6c.6-.6 1.2.6 1.8 0M12.6 11.6c.6-.6 1.2.6 1.8 0M11 14.1c.6-.6 1.2.6 1.8 0"></path>',
  meatloaf: '<path d="M3 17.5V11c0-2.8 2.5-4.5 5.5-4.5h7c3 0 5.5 1.7 5.5 4.5v6.5z"></path><path d="M2 17.5h20"></path><path d="M8 8.9v8.6M13 8.6v8.9"></path><path d="M5.5 10.5c3-1.4 10-1.4 13 0"></path>',
  ground_poultry: '<path d="M3.5 13.5h17c0 3.6-3.8 6-8.5 6s-8.5-2.4-8.5-6z"></path><path d="M6.2 13.5c0-2.4 2.6-4.2 5.8-4.2s5.8 1.8 5.8 4.2"></path><path d="M9.2 11.6c.6-.6 1.2.6 1.8 0M12.6 11.4c.6-.6 1.2.6 1.8 0"></path><path d="M14.8 7.3c.9-2.3 3.4-3.7 5.6-3.4.2 2-1.4 4.2-3.8 5"></path><path d="M17.2 6.3l-2.6 2.8"></path>',
  sausage_raw: '<rect x="4.5" y="9.5" width="15" height="5" rx="2.5" transform="rotate(-35 12 12)"></rect><path d="M19.6 6.6l1.6-1.2M4.4 17.4l-1.6 1.2"></path><path d="M9.2 13.4c1.8-.5 3.5-1.5 4.8-2.9"></path>',
  custom: '<path d="M7 13.5V5a2 2 0 0 1 4 0v8.5a4 4 0 1 1-4 0z"></path><path d="M9 9.5v6"></path><path d="M17.5 5.5v6M14.5 8.5h6"></path>',
};
function foodIcon(key, cls = "") {
  const inner = FOOD_ICONS[key];
  return inner ? `<svg class="ic${cls ? ` ${cls}` : ""}" viewBox="0 0 24 24" aria-hidden="true">${inner}</svg>` : "";
}

// Doneness colours by level key: tints of the primary colour (dark text), the
// highest level its dark variant (light text); theme tokens only.
const CARD_BG = "var(--card-background-color, var(--ha-card-background))";
const tint = (n) => `color-mix(in srgb, var(--primary-color) ${n}%, ${CARD_BG})`;
const LEVEL_BOX = {
  rare: tint(26),
  medium_rare: tint(42),
  medium: tint(60),
  well_done: "var(--dark-primary-color, color-mix(in srgb, var(--primary-color) 75%, var(--primary-text-color)))",
};
const LEVEL_INK = {
  rare: "var(--primary-text-color)",
  medium_rare: "var(--primary-text-color)",
  medium: "var(--primary-text-color)",
  well_done: "var(--text-primary-color)",
};

// Search text: lower case, no accents, ae/oe/ue = a/o/u, ss = ß.
function searchKey(text) {
  return String(text ?? "")
    .toLowerCase()
    .trim()
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/ß/g, "ss")
    .replace(/ae/g, "a")
    .replace(/oe/g, "o")
    .replace(/ue/g, "u");
}

// Food of the presets by its key. Map built once per list.
const FOOD_MAPS = new WeakMap();
function foodAt(presets, key) {
  if (!presets || !Array.isArray(presets.foods) || key === null || key === undefined) return undefined;
  let map = FOOD_MAPS.get(presets.foods);
  if (!map) {
    map = new Map(presets.foods.map((f) => [f.key, f]));
    FOOD_MAPS.set(presets.foods, map);
  }
  return map.get(key);
}

// Search over all categories: [{ food, group, via }] in list order. Finds the
// full and the short name in both languages. via: the name that matched when
// it is not the shown name; the short name is preferred ("" otherwise).
function searchFoods(presets, query, lang = "de") {
  const q = searchKey(query);
  if (!q) return [];
  const out = [];
  for (const group of groupsOf(presets)) {
    for (const food of group.foods) {
      const de = [food.short, food.name];
      const en = [food.short_en, food.name_en];
      const shown = lang === "de" ? de : en;
      const other = lang === "de" ? en : de;
      if (shown.some((n) => n && searchKey(n).includes(q))) out.push({ food, group, via: "" });
      else {
        const via = other.find((n) => n && searchKey(n).includes(q));
        if (via) out.push({ food, group, via });
      }
    }
  }
  return out;
}

// Short doneness name: "Rosa (medium rare)" -> "Rosa".
function shortName(name) {
  return String(name ?? "").replace(/\s*\(.*\)\s*$/, "");
}

// Temperatures of a food in the display unit, ascending: its levels, or its
// one target.
function foodTemps(food, unit = "°C") {
  if (food.levels && food.levels.length) return food.levels.map((d) => (unit === "°F" ? d.fahrenheit : d.celsius)).sort((a, b) => a - b);
  if (food.target !== null && food.target !== undefined) return [unit === "°F" ? food.target_fahrenheit : food.target];
  return [];
}

// One target of a food (no levels)?
const isSingle = (food) => !!food && !(food.levels && food.levels.length) && food.target !== null && food.target !== undefined;

// Recent starts of the integration (websocket inkbird_thermometer/recent,
// newest first) -> items the picker can take over: { food, doneness (level
// key | null), custom: null | { mode, target, low, pre } (deg C), oven (deg C
// | null), at }. An item whose food the list does not offer (ribs, shellfish:
// readable, not startable), or whose level the food does not have, is dropped.
function recentItems(raw, presets) {
  const out = [];
  if (!presets || !Array.isArray(raw)) return out;
  const number = (v) => (v === null || v === undefined || !Number.isFinite(Number(v)) ? null : Number(v));
  for (const it of raw.slice(0, RECENT_MAX)) {
    const food = it && foodAt(presets, it.food);
    if (!food) continue;
    const base = { food, oven: number(it.oven_temperature), at: it.at || null };
    if (food.key === presets.custom) {
      const c = it.custom;
      if (!c || !["target", "range", "low"].includes(c.mode)) continue;
      out.push({ ...base, doneness: null, custom: { mode: c.mode, target: number(c.target), low: number(c.low), pre: number(c.pre_alarm) || 0 } });
      continue;
    }
    if (isSingle(food)) {
      out.push({ ...base, doneness: null, custom: null });
      continue;
    }
    if (it.doneness && food.levels.some((d) => d.key === it.doneness)) out.push({ ...base, doneness: it.doneness, custom: null });
  }
  return out;
}

// ---- temperature bar (custom values)

const clampTo = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

// Position of a value on the bar, 0..1.
function trackFrac(v, lim) {
  return clampTo((v - lim.min) / (lim.max - lim.min), 0, 1);
}

// Whole-degree value under a pointer; rect: the bar's { left, width }.
function trackValue(clientX, rect, lim) {
  const width = Math.max(1, rect.width - 2 * TRACK_PAD);
  const v = lim.min + ((clientX - rect.left - TRACK_PAD) / width) * (lim.max - lim.min);
  return clampTo(Math.round(v), lim.min, lim.max);
}

// Handles of the current mode: [{ id, v }] (v: temperature on the bar).
// target: the target and, with a pre-alarm, its point; range: both limits;
// low: the lower limit.
function trackHandles(sel) {
  const mode = customMode(sel);
  if (mode === "target") {
    const h = [{ id: "target", v: sel.target }];
    if (sel.pre) h.push({ id: "pre", v: sel.target - sel.pre });
    return h;
  }
  if (mode === "range") return [{ id: "low", v: sel.low }, { id: "target", v: sel.target }];
  return [{ id: "low", v: sel.low }];
}

// The handle closest to a value (the first one on a tie).
function trackNearest(handles, v) {
  let best = null;
  for (const h of handles) if (!best || Math.abs(h.v - v) < Math.abs(best.v - v)) best = h;
  return best;
}

// The service takes whole deg C, so a pre-alarm in deg F is kept on the
// values that are a whole deg C (shown rounded): what the card shows is what
// comes back from the device. snapPre moves a distance (display unit) to the
// nearest such value not above cap; 0 when none is left.
function snapPre(pre, lim, cap) {
  if (!pre) return 0;
  if (lim.pf === 1) return Math.min(pre, cap) < lim.preMin ? 0 : Math.min(pre, cap);
  let c = Math.max(1, Math.floor(pre / lim.pf + 0.5));
  while (c >= 1 && Math.floor(c * lim.pf + 0.5) > cap) c--;
  const v = Math.floor(c * lim.pf + 0.5);
  return c >= 1 && v >= lim.preMin ? v : 0;
}

// A stepper press on the pre-alarm: one whole deg C per press in deg F (a
// press of 1 or 5 in the display unit = 1 or 3 deg C), the value as shown.
function stepPre(pre, step, lim, cap) {
  if (lim.pf === 1) return Math.min(cap, Math.max(lim.preMin, pre + step));
  const dc = Math.sign(step) * Math.max(1, Math.floor(Math.abs(step) / lim.pf + 0.5));
  const c = Math.min(Math.floor(cap / lim.pf), Math.max(1, Math.floor(pre / lim.pf + 0.5) + dc));
  return snapPre(Math.floor(c * lim.pf + 0.5), lim, cap) || pre;
}

// The pre-alarm stays between preMin and target - 1; off when none fits.
function fixPre(sel, lim) {
  if (!sel.pre) return;
  sel.pre = snapPre(sel.pre, lim, Math.min(lim.preMax, sel.target - 1));
}

// Moves one handle to a bar value (limits as the steppers: range keeps the
// target above the lower limit, a lower limit below the target unless it is
// alone, the pre-alarm 1..target - 1). v is a point on the bar; for the
// pre-alarm handle the distance to the target follows.
function trackSet(sel, id, v, lim) {
  const mode = customMode(sel);
  if (id === "target") {
    sel.target = clampTo(v, mode === "range" ? sel.low + 1 : lim.min, lim.max);
    fixPre(sel, lim);
  } else if (id === "low") {
    sel.low = clampTo(v, lim.min, mode === "low" ? lim.max : sel.target - 1);
  } else if (id === "pre") {
    const max = Math.min(lim.preMax, sel.target - 1);
    if (max >= lim.preMin) sel.pre = snapPre(clampTo(sel.target - v, lim.preMin, max), lim, max) || sel.pre;
  }
}

// Remembered doneness per food key (localStorage, optional).
function storedDoneness() {
  try {
    const raw = globalThis.localStorage && globalThis.localStorage.getItem(DONENESS_STORE);
    const all = raw ? JSON.parse(raw) : {};
    return all && typeof all === "object" && !Array.isArray(all) ? all : {};
  } catch (_err) {
    return {};
  }
}

function storeDoneness(foodKey, level) {
  if (!foodKey || typeof level !== "string") return;
  try {
    const all = storedDoneness();
    if (all[foodKey] === level) return;
    all[foodKey] = level;
    globalThis.localStorage.setItem(DONENESS_STORE, JSON.stringify(all));
  } catch (_err) {
    // No storage (private mode, blocked): the food's default is used next time.
  }
}

// Level (key) to preselect for a food: the one this browser remembered (if the
// food has it), else the food's default level. None for a food without levels.
function initialDoneness(food) {
  if (!food || !food.levels || !food.levels.length) return null;
  const remembered = storedDoneness()[food.key];
  if (typeof remembered === "string" && food.levels.some((d) => d.key === remembered)) return remembered;
  return food.default_level && food.levels.some((d) => d.key === food.default_level) ? food.default_level : null;
}

// Clock-style duration: "M:SS" below an hour, else "H:MM:SS".
function durationText(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = String(s % 60).padStart(2, "0");
  return h ? `${h}:${String(m).padStart(2, "0")}:${sec}` : `${m}:${sec}`;
}

// Device timer view: { running, countdown, alarm, text } (text "" when idle).
function timerView(st, now, t = STRINGS.en) {
  const on = (s) => !!s && s.state === "on";
  const running = on(st.running);
  const alarm = on(st.alarm);
  const end = known(st.end) ? Date.parse(st.end.state) : NaN;
  if (alarm && !running) return { running, countdown: false, alarm, text: t.timerDone };
  if (!running) return { running, countdown: false, alarm, text: "" };
  if (Number.isFinite(end)) {
    return { running, countdown: true, alarm, text: end > now ? durationText(end - now) : t.timerDone };
  }
  const since = Date.parse((st.running && (st.running.last_changed || st.running.last_updated)) || "");
  return { running, countdown: false, alarm, text: Number.isFinite(since) ? durationText(now - since) : "—" };
}

// Service call of the picker selection (start_cook fields in deg C).
// sel.target / sel.low / sel.oven are in the display unit.
// unit: unit shown for target/low, ovenUnit: unit shown in the oven field.
function startPayload(sel, presets, unit = "°C", ovenUnit = unit) {
  if (!presets || sel.food === null || sel.food === undefined) return null;
  if (sel.ovenBad) return null;
  const oven = ovenInput(sel.oven, ovenUnit);
  if (oven === null) return null;
  let data;
  if (sel.food === presets.custom) {
    const mode = customMode(sel);
    if (mode === "low") {
      // Lower limit only: no target, no pre-alarm (it warns before a target).
      data = { food: sel.food, low: toServiceC(sel.low, unit), mode: "low", pre_alarm: 0 };
    } else {
      data = {
        food: sel.food,
        target: toServiceC(sel.target, unit),
        mode,
        // Pre-alarm (whole deg C distance, 0 = off) with a target alone only
        // (range: off, as in the app).
        pre_alarm: mode === "target" && sel.pre ? preToC(sel.pre, unit) : 0,
      };
      if (mode === "range") data.low = toServiceC(sel.low, unit);
    }
  } else {
    // A food of the list: the integration takes the temperature of the level
    // (or the food's one target) and the food's carry-over pre-alarm; the card
    // sends neither (a pre-alarm only when the user changes it: 0 = off).
    const food = foodAt(presets, sel.food);
    if (!food) return null;
    if (isSingle(food)) data = { food: food.key };
    else {
      if (!food.levels.some((d) => d.key === sel.doneness)) return null;
      data = { food: food.key, doneness_level: sel.doneness };
    }
  }
  if (oven) data.oven_temperature = toServiceC(oven, ovenUnit, 0);
  return data;
}

// Remaining-time display: { finish, left, note, hint, done } as HTML-safe text,
// plus finishLead / leftLead (a small word above the value) during the plateau.
// eta: cook_eta state or undefined when the entity does not exist.
// unit: temperature unit of the minimum rise named while estimating.
// goal: the cook's goal in the display unit (the asymptote near it with one
// decimal).
function etaView(eta, finishState, now, loc = localeOf(null), unit = loc.unit, goal = null) {
  const t = loc.t || STRINGS.en;
  const u = unit === "°F" ? "°F" : "°C";
  const riseNote = t.estimatingNote.replace("{rise}", `+${RISE[u]}${NB}${u}`);
  const finish = known(finishState) ? Date.parse(finishState.state) : NaN;
  const hasFinish = Number.isFinite(finish);
  const at = hasFinish ? clock(new Date(finish), loc) : "—";
  const left = hasFinish ? remainingText(remainingMinutes(finish, now), loc) : "—";
  if (eta === undefined) return { finish: at, left, note: "", hint: "", done: "" };
  switch (eta.state) {
    case "estimating":
      // The rise note only before the rise (attribute risen; an older
      // backend without it: always, as before). After the rise the rate
      // still needs its first minute of readings past the probe's settling.
      return { finish: "—", left: t.estimating, note: eta.attributes && eta.attributes.risen === true ? "" : riseNote, hint: "", done: "" };
    case "stall": {
      // The lower bound the backend keeps during the plateau (attribute
      // finish_at_least, only while still ahead): "not before 14:05" and
      // "at least 2:30 h" in the formats of the finish and the remaining
      // time. Without it (or when it has passed): as before.
      const until = Date.parse(eta.attributes ? eta.attributes.finish_at_least : "");
      if (!Number.isFinite(until) || until <= now) return { finish: "—", left: t.stall, note: "", hint: t.stallHint, done: "" };
      return {
        finish: clock(new Date(until), loc),
        finishLead: t.notBefore,
        left: remainingText(remainingMinutes(until, now), loc),
        leftLead: t.atLeast,
        note: "",
        hint: t.stallHint,
        done: "",
      };
    }
    case "estimate":
      return {
        finish: at,
        left,
        // The note line is kept (empty) for every estimate: switching
        // between line and curve / oven does not move the layout.
        reserve: true,
        // Newton with the oven temperature, or the curve model without one.
        note: !hasFinish || !eta.attributes ? "" : eta.attributes.method === "newton" ? t.ovenNote : eta.attributes.method === "curve" ? t.curveNote : "",
        hint: "",
        done: "",
      };
    case "unreachable": {
      // No time: the curve levels off at or below the goal (reason level,
      // with the asymptote - one decimal when it is within about 2 deg C of
      // the goal, so "≈ 70" never reads like the goal itself), or the goal
      // comes so late the time is too uncertain (late).
      const attrs = eta.attributes || {};
      const a = Number(attrs.asymptote);
      const level = attrs.reason === "level" || (attrs.reason === undefined && Number.isFinite(a) && goal !== null && (u === "°F" ? cToF(a) : a) <= goal);
      if (!level || !Number.isFinite(a)) {
        return { finish: "—", left: "—", note: "", hint: "", done: "", unreachable: t.unreachableLate };
      }
      const value = u === "°F" ? cToF(a) : a;
      const near = goal !== null && Math.abs(value - goal) < (u === "°F" ? 3.6 : 2);
      const shown = `${NB}${fmt(value, near ? 1 : 0, loc)}${NB}${u}`;
      return { finish: "—", left: "—", note: "", hint: "", done: "", unreachable: t.unreachableLevel.replace("{temp}", shown) };
    }
    case "done": {
      const reached = Date.parse((eta.attributes && eta.attributes.reached_at) || "");
      const doneAt = Number.isFinite(reached) ? clock(new Date(reached), loc) : "";
      const done = doneAt ? `${t.done} · ${doneAt}` : t.done;
      return { finish: "—", left: "—", note: "", hint: "", done, doneAt };
    }
    default:
      return { finish: "—", left: "—", note: "", hint: "", done: "" };
  }
}

function remainingMinutes(finish, now) {
  return Math.max(0, Math.ceil((finish - now) / 60000));
}

// Running time of the cook: { value, since } from cook_start (the value as
// "Remaining" is written, whole minutes elapsed; since: the start's time of
// day). Placeholder dashes (same height) while the start is not readable.
function runtimeView(startState, now, loc = localeOf(null)) {
  const t = loc.t || STRINGS.en;
  const start = known(startState) ? Date.parse(startState.state) : NaN;
  if (!Number.isFinite(start)) return { value: "—", since: "" };
  const minutes = Math.max(0, Math.floor((now - start) / 60000));
  return { value: remainingText(minutes, loc), since: t.since.replace("{time}", clock(new Date(start), loc)) };
}

// Does the running target still belong to the doneness the cook was
// started with? The device keeps whole deg F (a preset of 91 deg C comes
// back as 90.6 deg C), so the comparison is in deg F with less than one
// degree of tolerance: rounding passes, a changed target does not.
function donenessHolds(presets, foodKey, donenessKey, target, unit) {
  if (!presets || target === null) return false;
  const food = foodAt(presets, foodKey);
  const entry = food && food.levels && food.levels.find((d) => d.key === donenessKey);
  if (!entry) return false;
  const f = unit === "°F" ? target : cToF(target);
  return Math.round(Math.abs(f - entry.fahrenheit) * 10) / 10 < 1;
}

// Forecast of cook_eta (state estimate only) -> [[ms, value in unit], ...];
// [] without one. The backend sends deg C.
function forecastPoints(eta, unit = "°C") {
  const raw = eta && eta.state === "estimate" && eta.attributes ? eta.attributes.forecast : null;
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const p of raw) {
    const t = Array.isArray(p) ? Number(p[0]) * 1000 : NaN;
    const c = Array.isArray(p) ? Number(p[1]) : NaN;
    if (Number.isFinite(t) && Number.isFinite(c)) out.push([t, unit === "°F" ? cToF(c) : c]);
  }
  return out.sort((a, b) => a[0] - b[0]);
}

// Forecast re-anchored on the newest reading: the backend's forecast starts
// at the last per-minute curve point (it changes once a minute, not with
// every reading), so the newest reading can lie off it. Between that
// reading and the end (finish, goal) the forecast is rescaled in value -
// v' = v_last + (F(t) - F(t_last)) * (goal - v_last) / (goal - F(t_last)) -
// so it starts exactly at the reading, still ends at (finish, goal) and
// keeps the model's shape (a straight line stays straight, Newton's
// exponential keeps its time constant). [] when the reading is at or after
// the end or at or above the goal. last: [ms, value]; forecast: forecastPoints().
function reanchorForecast(forecast, last) {
  if (!forecast.length || !last) return [];
  const [tl, vl] = last;
  const end = forecast[forecast.length - 1];
  // At or after the finish, or at or above the goal: nothing ahead (no
  // falling line).
  if (tl >= end[0] || vl >= end[1]) return [];
  // Forecast value at the reading's time: interpolated; before the
  // forecast starts, its first segment extended back (one point: its value).
  let ft = forecast[0][1];
  if (forecast.length > 1 && tl < forecast[0][0]) {
    const [[ta, va], [tb, vb]] = forecast;
    ft = va - ((vb - va) * (ta - tl)) / (tb - ta);
  }
  for (let i = 1; i < forecast.length; i++) {
    const [ta, va] = forecast[i - 1];
    const [tb, vb] = forecast[i];
    if (tl >= ta && tl <= tb) {
      ft = va + ((vb - va) * (tl - ta)) / (tb - ta);
      break;
    }
  }
  const span = end[1] - ft;
  const scale = Math.abs(span) > 1e-9 ? (end[1] - vl) / span : null;
  const out = [[tl, vl]];
  for (const [t, v] of forecast) {
    if (t <= tl) continue;
    // Degenerate (forecast flat at the reading's time): straight line.
    const value = scale === null ? vl + ((end[1] - vl) * (t - tl)) / (end[0] - tl) : vl + (v - ft) * scale;
    out.push([t, value]);
  }
  return out;
}

// Pre-alarm distance in whole deg C (0 = off) from number.pre_alarm (the
// device's answer, in deg C or deg F by the unit of the state; an older backend's select.pre_alarm: "off" or deg C),
// else from the session; 0 without a usable value.
function preAlarmKey(state, session) {
  if (state && state.state === "off") return 0;
  const usable = (v) => Number.isFinite(v) && v >= 0 && v <= 140;
  let v = state && known(state) ? Number(state.state) : NaN;
  // The number has the device class temperature_delta: its unit option can be
  // deg F (a distance, x1.8, no offset); the unit system does not convert it.
  // The service takes whole deg C.
  if (state && state.attributes && state.attributes.unit_of_measurement === "°F") v /= 1.8;
  if (usable(v)) return Math.round(v);
  const s = session && session.pre_alarm !== null && session.pre_alarm !== undefined ? Number(session.pre_alarm) : NaN;
  return usable(s) ? Math.round(s) : 0;
}

// Pre-alarm distance below the target in the display unit (a distance: deg F
// is x1.8, no offset; rounded half up like the integration).
function preAlarmDelta(key, unit = "°C") {
  return unit === "°F" ? preFromC(key || 0, unit) : key || 0;
}

// Distance in the display unit <-> whole deg C of the services and entity.
function preFromC(c, unit) {
  return unit === "°F" ? Math.floor(c * 1.8 + 0.5) : c;
}
function preToC(pre, unit) {
  return unit === "°F" ? Math.max(1, Math.floor(pre / 1.8 + 0.5)) : pre;
}

// update_cook fields of the running view's settings (values in the display
// unit, sent in deg C): only what differs from base (the running settings,
// _runningSettings), so an untouched value keeps the device's exact deg F
// (a rounded deg C would move 146 deg F to 145). A bound the running mode
// does not use is always sent (base only has a default for it). Lower limit
// only: no target. Pre-alarm only with a target alone (as in the Inkbird
// app, INT11iCustomPresetActivity): range and lower limit send it off when
// one is set. Without base: all.
function updatePayload(edit, unit = "°C", base = null) {
  const mode = customMode(edit);
  const from = base ? customMode(base) : null;
  const data = {};
  if (mode !== from) data.mode = mode;
  const usesHigh = (m) => m === "target" || m === "range";
  const usesLow = (m) => m === "range" || m === "low";
  if (usesHigh(mode) && (!base || !usesHigh(from) || edit.target !== base.target)) data.target = toServiceC(edit.target, unit);
  if (usesLow(mode) && (!base || !usesLow(from) || edit.low !== base.low)) data.low = toServiceC(edit.low, unit);
  if (mode !== "target") {
    if (!base || base.pre) data.pre_alarm = 0;
  } else if (!base || edit.pre !== base.pre) data.pre_alarm = edit.pre ? preToC(edit.pre, unit) : 0;
  return data;
}

// History (compressed or full format) -> [[ms, value], ...], oldest first.
function historyPoints(list) {
  const out = [];
  for (const item of list || []) {
    const v = Number(item.s ?? item.state);
    const t =
      item.lu !== undefined
        ? item.lu * 1000
        : Date.parse(item.last_updated || item.last_changed || "");
    if (Number.isFinite(v) && Number.isFinite(t)) out.push([t, v]);
  }
  out.sort((a, b) => a[0] - b[0]);
  return out;
}

// SVG path data of the curve in a CHART_W x CHART_H box. extra: further
// values (range bounds, lower limit, pre-alarm) that must be in view; their y
// in extraY. tail: forecast points; its path (tail) starts at the newest
// measured point and takes the forecast points after it.
function curveGeometry(points, t0, t1, goal, extra = [], tail = [], include = []) {
  if (!points.length) return null;
  const ahead = forecastAhead(points[points.length - 1], tail, t1);
  const values = [...points, ...ahead].map((p) => p[1]);
  if (goal !== null && goal !== undefined) values.push(goal);
  const marks = [...extra, ...include].filter((v) => v !== null && v !== undefined && Number.isFinite(Number(v)));
  values.push(...marks);
  let lo = Math.min(...values);
  let hi = Math.max(...values);
  const pad = Math.max(2, (hi - lo) * 0.08);
  lo = Math.floor(lo - pad);
  hi = Math.ceil(hi + pad);
  return chartGeometry({ pts: points, t0, t1, lo, hi, goal, extra, tail });
}

// Forecast points after the newest measured one, cut at t1 (the point at t1
// interpolated).
function forecastAhead(last, tail, t1) {
  const ahead = [];
  let prev = last;
  for (const p of tail) {
    if (p[0] <= last[0]) continue;
    if (p[0] > t1) {
      if (prev[0] < t1) ahead.push([t1, prev[1] + ((p[1] - prev[1]) * (t1 - prev[0])) / (p[0] - prev[0])]);
      break;
    }
    ahead.push(p);
    prev = p;
  }
  return ahead;
}

// Geometry of a chart model with a given scale: { pts, t0, t1, lo, hi, goal,
// extra, tail } (data space) -> path data and positions in the CHART_W x
// CHART_H box. Used for the markup and for every frame of the tween.
function chartGeometry(m) {
  const { pts: points, t0, t1, lo, hi, goal } = m;
  const extra = m.extra || [];
  if (!points.length) return null;
  const last = points[points.length - 1];
  const ahead = forecastAhead(last, m.tail || [], t1);
  const span = Math.max(1, t1 - t0);
  const x = (t) => ((Math.min(Math.max(t, t0), t1) - t0) / span) * CHART_W;
  const y = (v) => CHART_H - ((v - lo) / Math.max(1e-9, hi - lo)) * CHART_H;
  // Display only: the curve is the smoothed series (the readings, the
  // forecast and the scrub value stay as they are).
  const disp = smoothSeries(points);
  const end = disp[disp.length - 1];
  const line = monoPath(disp.map(([t, v]) => [x(t), y(v)]));
  const future = ahead.length ? `M${[end, ...ahead].map(([t, v]) => `${x(t).toFixed(2)},${y(v).toFixed(2)}`).join("L")}` : "";
  const area = `${line}L${x(end[0]).toFixed(1)},${CHART_H}L${x(disp[0][0]).toFixed(1)},${CHART_H}Z`;
  const goalY = goal === null || goal === undefined ? null : y(goal);
  const extraY = extra.map((v) => (v === null || v === undefined || !Number.isFinite(Number(v)) ? null : y(v)));
  const tip = ahead.length ? ahead[ahead.length - 1] : null;
  return { line, area, lo, hi, goalY, extraY, tail: future, nowX: ahead.length ? x(end[0]) : null, tipY: tip ? y(tip[1]) : null, dot: [x(end[0]), y(end[1])] };
}

// ---- curve display (never the numbers)

// Smoothed series for drawing: a centred mean over SMOOTH_S seconds, the
// newest half window with the past only (no value that is not there yet),
// thinned to about CURVE_POINTS points. points: [[ms, value], ...].
function smoothSeries(points) {
  const n = points.length;
  if (n < 3) return points.map((p) => [p[0], p[1]]);
  const half = (SMOOTH_S / 2) * 1000;
  const tEnd = points[n - 1][0];
  const out = new Array(n);
  let a = 0;
  let b = 0;
  let sum = 0;
  for (let i = 0; i < n; i++) {
    const t = points[i][0];
    if (t > tEnd - half) {
      let s = 0;
      let c = 0;
      for (let q = i; q >= 0 && points[q][0] >= t - half; q--) {
        s += points[q][1];
        c++;
      }
      out[i] = [t, s / c];
      continue;
    }
    while (b < n && points[b][0] <= t + half) sum += points[b++][1];
    while (points[a][0] < t - half) sum -= points[a++][1];
    out[i] = [t, sum / (b - a)];
  }
  const span = Math.max(1, tEnd - points[0][0]);
  const bucket = span / CURVE_POINTS;
  const res = [];
  let bt = 0;
  let bv = 0;
  let bc = 0;
  let bi = 0;
  for (const p of out) {
    const k = Math.floor((p[0] - points[0][0]) / bucket);
    if (bc && k !== bi) {
      res.push([bt / bc, bv / bc]);
      bt = bv = bc = 0;
    }
    bi = k;
    bt += p[0];
    bv += p[1];
    bc++;
  }
  if (bc) res.push([bt / bc, bv / bc]);
  res[0] = out[0];
  res[res.length - 1] = out[n - 1];
  return res;
}

// Path through points [[x, y], ...] as a monotone cubic (Fritsch-Carlson): it
// does not overshoot the data between two points.
function monoPath(P) {
  const n = P.length;
  const f = (v) => v.toFixed(2);
  if (n < 3) return `M${P.map((p) => `${f(p[0])},${f(p[1])}`).join("L")}`;
  const d = [];
  const m = new Array(n);
  for (let i = 0; i < n - 1; i++) d.push((P[i + 1][1] - P[i][1]) / Math.max(1e-6, P[i + 1][0] - P[i][0]));
  m[0] = d[0];
  m[n - 1] = d[n - 2];
  for (let i = 1; i < n - 1; i++) m[i] = d[i - 1] * d[i] <= 0 ? 0 : (d[i - 1] + d[i]) / 2;
  for (let i = 0; i < n - 1; i++) {
    if (d[i] === 0) {
      m[i] = m[i + 1] = 0;
      continue;
    }
    const a = m[i] / d[i];
    const b = m[i + 1] / d[i];
    const q = a * a + b * b;
    if (q > 9) {
      const tau = 3 / Math.sqrt(q);
      m[i] = tau * a * d[i];
      m[i + 1] = tau * b * d[i];
    }
  }
  let out = `M${f(P[0][0])},${f(P[0][1])}`;
  for (let i = 0; i < n - 1; i++) {
    const h = (P[i + 1][0] - P[i][0]) / 3;
    out += `C${f(P[i][0] + h)},${f(P[i][1] + m[i] * h)} ${f(P[i + 1][0] - h)},${f(P[i + 1][1] - m[i + 1] * h)} ${f(P[i + 1][0])},${f(P[i + 1][1])}`;
  }
  return out;
}

// Stall spans [[from ms, to ms | null], ...] (null: still going) from the
// history of cook_eta: the times its state was "stall".
function stallSpans(list) {
  const out = [];
  for (const item of list || []) {
    const state = item.s ?? item.state;
    const t = item.lu !== undefined ? item.lu * 1000 : Date.parse(item.last_updated || item.last_changed || "");
    if (!Number.isFinite(t)) continue;
    const open = out.length && out[out.length - 1][1] === null;
    if (state === "stall") {
      if (!open) out.push([t, null]);
    } else if (open) out[out.length - 1][1] = t;
  }
  return out;
}

// What the chart draws besides the curve, for a chart model m (scale lo / hi,
// t0 / t1), its geometry g and the chart's height in px (labels keep their
// distance in px): horizontal gridlines at 5 / 10 / 20 deg by the visible
// range with their labels (left out near the goal, the pre-alarm and the
// baseline), the stall band(s) up to the newest reading, and the doneness
// zones along the right edge. Used for the markup and for every tween frame.
function chartExtras(m, g, chH, loc) {
  const { lo, hi, t0, t1 } = m;
  const ts = Math.max(1, t1 - t0);
  const x = (t) => ((Math.min(Math.max(t, t0), t1) - t0) / ts) * CHART_W;
  const y = (v) => CHART_H - ((v - lo) / Math.max(1e-9, hi - lo)) * CHART_H;
  const px = (units) => (units * chH) / CHART_H;
  const unit = m.unit || loc.unit;
  const head = m.pts.length ? m.pts[m.pts.length - 1][0] : t0;
  // gridlines
  const range = hi - lo;
  const step = range <= 30 ? 5 : range <= 70 ? 10 : 20;
  const goalY = g.goalY;
  const preY = m.pre && g.extraY && g.extraY[0] !== null && g.extraY[0] !== undefined ? g.extraY[0] : null;
  const bandY = m.range && g.extraY ? g.extraY.filter((v) => v !== null && v !== undefined) : [];
  let grid = "";
  let glabs = "";
  for (let v = Math.ceil((lo + 0.01) / step) * step; v < hi; v += step) {
    const yy = y(v);
    const near = (goalY !== null && goalY !== undefined && Math.abs(px(yy - goalY)) < 24) || (preY !== null && px(yy - preY) > -24 && px(yy - preY) < 42) || bandY.some((b) => Math.abs(px(yy - b)) < 24) || px(CHART_H - yy) < 16;
    if (near) continue;
    grid += `<line x1="0" x2="${CHART_W}" y1="${yy.toFixed(2)}" y2="${yy.toFixed(2)}" stroke="color-mix(in srgb, var(--primary-text-color) 9%, var(--ib-surface))" stroke-width="1" vector-effect="non-scaling-stroke"></line>`;
    glabs += `<span class="glab" style="top:${((yy / CHART_H) * 100).toFixed(2)}%">${v}${NB}${unit}</span>`;
  }
  // stall band(s)
  let plat = "";
  let plabs = "";
  for (const [from, to] of m.stalls || []) {
    const a = x(Math.max(from, t0));
    const b = x(Math.min(to === null || to === undefined ? head : to, head));
    if (!(b > a)) continue;
    plat += `<rect x="${a.toFixed(2)}" y="0" width="${(b - a).toFixed(2)}" height="${CHART_H}" fill="color-mix(in srgb, var(--secondary-text-color) 11%, transparent)"></rect>`;
    if (b - a > 50) plabs += `<span class="plab" style="left:${((a / CHART_W) * 100).toFixed(2)}%">${esc(loc.t.stall)}</span>`;
  }
  // doneness zones: from a level up to the next, the highest up to the top
  let zones = "";
  const zs = m.zones || [];
  const labels = [];
  zs.forEach((z, k) => {
    const topV = k < zs.length - 1 ? zs[k + 1].v : hi;
    const y1 = Math.max(0, y(topV));
    const y2 = Math.min(CHART_H, y(z.v));
    if (y2 <= y1 + 1) return;
    const hp = ((y2 - y1) / CHART_H) * 100;
    zones += `<span class="zone" style="top:${((y1 / CHART_H) * 100).toFixed(2)}%;height:${hp.toFixed(2)}%;background:${LEVEL_BOX[z.i] || LEVEL_BOX.well_done}"></span>`;
    labels.push({ z, mid: (y1 + y2) / 2, cur: z.i === m.zoneCur });
  });
  // The chosen level is always named; the others only where they do not touch
  // a label that is already placed (15 px apart, the chosen one first).
  const placed = [];
  const shown = new Set();
  for (const l of [...labels.filter((q) => q.cur), ...labels.filter((q) => !q.cur)]) {
    const at = px(l.mid);
    if (!l.cur && placed.some((o) => Math.abs(o - at) < 15)) continue;
    placed.push(at);
    shown.add(l);
  }
  for (const l of labels) {
    if (shown.has(l)) zones += `<span class="zl${l.cur ? " cur" : ""}" style="top:${((l.mid / CHART_H) * 100).toFixed(2)}%">${esc(l.z.name)}</span>`;
  }
  return { grid, glabs, plat, plabs, zones };
}

// Placement of the scrub bubble. cr: chart rect, marks: rects of the labels,
// b: { w, h } the bubble's size, x, y: 0..1 the scrub dot's place in the chart
// (y from the top), low: the preferred row. Returns { low, side }: low = the
// bottom row, side 0 = centred on the line (left edge at x * (width - w)),
// 1 / -1 = right / left of the line, a gap away; top (only then) = a free
// height in px instead of a row. The bubble never covers the
// dot or a label. Order: the preferred row, the other row, then beside the
// line (the side away from the nearer edge first, in the row free of labels),
// then beside the line at any height ("top": px from the chart's top, the
// nearest free one), then centred on the line at any height. Nothing free:
// the preferred row, centred.
const SCRUB_DOT = 14; // the dot with its ring, px
const SCRUB_GAP = 10; // bubble beside the line: clear of the dot, px
function scrubPlace(cr, marks, b, x, y, low) {
  const keep = { low: !!low, side: 0, top: null };
  if (!(cr.width > 0) || !(cr.height > 0) || !(b.w > 0) || !(b.h > 0)) return keep;
  const px = cr.left + x * cr.width;
  const py = cr.top + y * cr.height;
  const dot = { left: px - SCRUB_DOT / 2, right: px + SCRUB_DOT / 2, top: py - SCRUB_DOT / 2, bottom: py + SCRUB_DOT / 2, width: SCRUB_DOT };
  const spot = (row, side, at = null) => {
    const w = b.w;
    const left = side === 0 ? cr.left + x * Math.max(0, cr.width - w) : side > 0 ? px + SCRUB_GAP : px - SCRUB_GAP - w;
    const top = cr.top + (at !== null ? at : row ? cr.height - b.h : 0);
    return { left, right: left + w, top, bottom: top + b.h };
  };
  const hits = (r, m) => m.width > 0 && m.right > r.left && m.left < r.right && m.bottom > r.top && m.top < r.bottom;
  const free = (row, side, at = null) => {
    const r = spot(row, side, at);
    if (r.left < cr.left - 0.5 || r.right > cr.left + cr.width + 0.5) return false;
    return !hits(r, dot) && !marks.some((m) => hits(r, m));
  };
  const near = x < 0.5 ? 1 : -1; // away from the nearer edge
  const tries = [[low, 0], [!low, 0], [low, near], [!low, near], [low, -near], [!low, -near]];
  for (const [row, side] of tries) if (free(row, side)) return { low: !!row, side, top: null };
  // Beside the line at any height, the nearest to the preferred row first.
  const span = Math.max(0, cr.height - b.h);
  const heights = [];
  for (let at = 0; at <= span; at += 2) heights.push(at);
  heights.sort((p, q) => Math.abs(p - (low ? span : 0)) - Math.abs(q - (low ? span : 0)));
  for (const at of heights) for (const side of [near, -near]) if (free(low, side, at)) return { low: !!low, side, top: at };
  // Neither fits beside the line: centred on it at any height, the nearest
  // to the preferred row first.
  for (const at of heights) if (free(low, 0, at)) return { low: !!low, side: 0, top: at };
  return keep;
}

// Scrubbing the chart: the value under a horizontal position. m: chart model
// ({ pts, tail, t0, t1, lo, hi }, data space; also a tween frame); frac:
// 0..1 across the chart (clamped). Left of the newest reading: the measured
// curve (interpolated; before the first reading its first value); right of
// it: the dashed forecast, cut at t1 like the drawn one ("forecast": true),
// held at its end. Without a forecast: held at the newest reading. Returns
// { t (ms), v, forecast, x, y } - x, y: 0..1 position in the chart box (y
// from the top) - or null without points.
function scrubValue(m, frac) {
  const pts = m && m.pts;
  if (!pts || !pts.length || !Number.isFinite(frac)) return null;
  const span = Math.max(1, m.t1 - m.t0);
  const t = m.t0 + Math.min(1, Math.max(0, frac)) * span;
  const last = pts[pts.length - 1];
  const at = (tt, v, forecast) => ({
    t: tt,
    v,
    forecast,
    x: Math.min(1, Math.max(0, (tt - m.t0) / span)),
    y: Math.min(1, Math.max(0, 1 - (v - m.lo) / Math.max(1e-9, m.hi - m.lo))),
  });
  if (t <= last[0]) {
    const tt = Math.max(t, pts[0][0]);
    return at(tt, valueAt(pts, tt), false);
  }
  const ahead = forecastAhead(last, m.tail || [], m.t1);
  if (!ahead.length) return at(last[0], last[1], false);
  const tt = Math.min(t, ahead[ahead.length - 1][0]);
  return at(tt, valueAt([last, ...ahead], tt), true);
}

// Label positions: specs [{ y (box units), side }] in drawing order -> [{ at
// (% of the chart), below }]. Just above the line; below it when the line is
// at the very top or the space above is taken by an earlier label; below the
// lowest label it would overlap otherwise. side "above" / "below" forces the
// side. Never below the chart (100 %). LABEL_PCT: label height in %.
function placeLabels(specs) {
  const placed = [];
  return specs.map(({ y, side = "" }) => {
    const pct = (y / CHART_H) * 100;
    const free = (top) => !placed.some(([a, b]) => top < b && a < top + LABEL_PCT);
    let top = pct - LABEL_PCT;
    let at = pct;
    let below = side === "below";
    if (below || (side !== "above" && (top < 0 || !free(top)))) {
      below = true;
      top = pct;
      if (!side && !free(top)) top = at = Math.max(...placed.map(([, b]) => b));
      if (top + LABEL_PCT > 100) top = at = 100 - LABEL_PCT;
    }
    placed.push([top, top + LABEL_PCT]);
    return { at, below };
  });
}

// ------------------------------------------------------------ chart tween

// Value of points a (oldest first) at time t: interpolated; before / after
// it, its first / last value.
function valueAt(a, t) {
  if (t <= a[0][0]) return a[0][1];
  for (let i = 1; i < a.length; i++) {
    if (t <= a[i][0]) {
      const [ta, va] = a[i - 1];
      const [tb, vb] = a[i];
      return tb === ta ? vb : va + ((vb - va) * (t - ta)) / (tb - ta);
    }
  }
  return a[a.length - 1][1];
}

// Points between a and b at k (0 = a, 1 = b), in b's length: each point of b
// starts where a was at its time (a resampled onto b's times); points beyond
// a's end grow out of a's last point. A common prefix is taken as it is.
function tweenPoints(a, b, k) {
  if (!a || !a.length || k >= 1) return b.slice();
  const out = [];
  let i = 0;
  while (i < b.length && i < a.length && a[i][0] === b[i][0] && a[i][1] === b[i][1]) out.push(b[i++]);
  const aEnd = a[a.length - 1];
  for (; i < b.length; i++) {
    const [t, v] = b[i];
    const from = t > aEnd[0] ? aEnd : [t, valueAt(a, t)];
    out.push([from[0] + (t - from[0]) * k, from[1] + (v - from[1]) * k]);
  }
  return out;
}

const lerp = (a, b, k) => (a === null || a === undefined || b === null || b === undefined ? b : a + (b - a) * k);

// Chart model between a and b at k: scale (t1, lo, hi), goal and marks, the
// measured points and the forecast, all in data space.
function tweenChart(a, b, k) {
  return {
    ...b,
    t1: lerp(a.t1, b.t1, k),
    lo: lerp(a.lo, b.lo, k),
    hi: lerp(a.hi, b.hi, k),
    goal: lerp(a.goal, b.goal, k),
    extra: b.extra.map((v, i) => lerp(a.extra[i], v, k)),
    pts: tweenPoints(a.pts, b.pts, k),
    tail: tweenPoints(a.tail.length ? a.tail : a.pts.slice(-1), b.tail, k),
  };
}

// Ease out (cubic): fast at first, settling at the end.
function ease(k) {
  return 1 - (1 - k) ** 3;
}

// What changes when the chart shows a new model: "first" (nothing shown, a
// new cook, the history arrived: another first point), "same" (nothing to move: tick-only renders), "structure"
// (other elements), "stale" (last shown long ago, hidden page), "reduced"
// (prefers-reduced-motion), else "animate".
function chartTweenPlan(shown, next, { now, shownAt, reduced, hidden }) {
  if (!shown || !next || shown.t0 !== next.t0 || shown.head !== next.head) return "first";
  if (shown.sig === next.sig) return "same";
  if (shown.structure !== next.structure) return "structure";
  if (hidden || now - shownAt > CHART_TWEEN_STALE_MS) return "stale";
  if (reduced) return "reduced";
  return "animate";
}

// ------------------------------------------------------------ motion

// Nothing moves on the first load, after a value was unknown, with
// prefers-reduced-motion, or while the page is hidden (and a moment after it
// shows again: the values then jump, they do not roll). Nothing runs for good.
let motionHoldUntil = 0;
if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
  document.addEventListener("visibilitychange", () => {
    motionHoldUntil = Date.now() + 1500;
  });
}
function motionOk() {
  if (typeof document === "undefined" || document.hidden === true) return false;
  if (Date.now() < motionHoldUntil) return false;
  try {
    if (globalThis.matchMedia && globalThis.matchMedia("(prefers-reduced-motion: reduce)").matches) return false;
  } catch (_err) {
    return false;
  }
  return true;
}

const digitShape = (text) => String(text ?? "").replace(/\d/g, "0");

// Cells of a rolling value: one box per digit, the rest as it is.
function rollCells(text) {
  return [...String(text ?? "")].map((c) => (/\d/.test(c) ? `<span class="d"><span class="g">${c}</span></span>` : `<span class="s">${esc(c)}</span>`)).join("");
}

// Markup of a rolling value (tabular digits). The text for assistive
// technology is real text; the cells are decoration.
function rollHtml(text, extra = "") {
  const v = String(text ?? "");
  return `<span class="roll" data-roll="${esc(v)}"${extra}><span class="sr">${esc(v)}</span><span class="rc" aria-hidden="true">${rollCells(v)}</span></span>`;
}

// Markup of a text that crossfades when it changes.
function fadeHtml(text, cls = "") {
  const v = String(text ?? "");
  return `<span${cls ? ` class="${cls}"` : ""} data-fade="${esc(v)}">${esc(v)}</span>`;
}

function stopFade(el) {
  if (el._fade) {
    el._fade.forEach((a) => a.cancel());
    el._fade = null;
  }
}

// Out (FADE_OUT_MS), swap, in (FADE_IN_MS): the content blends over. dir: the
// way the content drifts (+1 up).
function fadeSwap(el, swap, dir = 1) {
  stopFade(el);
  const out = el.animate([{ opacity: 1, transform: "none" }, { opacity: 0, transform: `translateY(${dir >= 0 ? -3 : 3}px)` }], { duration: FADE_OUT_MS, easing: "ease-in", fill: "forwards" });
  el._fade = [out];
  out.onfinish = () => {
    swap();
    const inn = el.animate([{ opacity: 0, transform: `translateY(${dir >= 0 ? 3 : -3}px)` }, { opacity: 1, transform: "none" }], { duration: FADE_IN_MS, easing: EASE_OUT });
    el._fade = [inn];
    out.cancel();
    inn.onfinish = () => {
      el._fade = null;
    };
  };
}

// A rolling value takes a new text: the digits that changed roll (up when the
// value grew, down when it fell), the others stay. Another shape ("9:59" ->
// "10:00", a word -> a time) blends over. No motion: the text is set.
function rollTo(el, text) {
  const old = el.getAttribute("data-roll");
  if (old === text) return;
  el.setAttribute("data-roll", text);
  const sr = el.querySelector(".sr");
  const rc = el.querySelector(".rc");
  if (sr) sr.textContent = text;
  if (!rc) return;
  // A blend that is cut short never runs its swap: the cells then still hold
  // the text before it. Put the previous text back first, so the digits below
  // roll from what the value was and the shown text ends as the newest one.
  const cut = !!rc._fade;
  stopFade(rc);
  for (const cell of [...rc.children]) if (cell._anim) cell._anim.cancel();
  if (cut && typeof old === "string") rc.innerHTML = rollCells(old);
  const set = () => {
    rc.innerHTML = rollCells(text);
  };
  // Nothing rolls out of a placeholder (the first value, or after unknown).
  if (!motionOk() || typeof rc.animate !== "function" || !/\d/.test(old || "")) {
    set();
    return;
  }
  const dir = Number(text.replace(/\D/g, "")) >= Number(old.replace(/\D/g, "")) ? 1 : -1;
  if (digitShape(old) !== digitShape(text)) {
    fadeSwap(rc, set, dir);
    return;
  }
  const cells = rc.children;
  for (let i = 0; i < text.length; i++) {
    if (old[i] === text[i] || !/\d/.test(text[i]) || !cells[i]) continue;
    const cell = cells[i];
    cell.classList.add("run");
    const g = cell.querySelector(".g");
    if (g) g.textContent = text[i];
    let col = cell.querySelector(".col");
    if (!col) {
      col = document.createElement("span");
      col.className = "col";
      cell.appendChild(col);
    }
    col.innerHTML = dir >= 0 ? `<span>${old[i]}</span><span>${text[i]}</span>` : `<span>${text[i]}</span><span>${old[i]}</span>`;
    const from = dir >= 0 ? "translateY(0)" : "translateY(-50%)";
    const to = dir >= 0 ? "translateY(-50%)" : "translateY(0)";
    const anim = col.animate([{ transform: from }, { transform: to }], { duration: ROLL_MS, easing: EASE_OUT });
    cell._anim = anim;
    anim.onfinish = () => {
      if (cell._anim === anim) {
        cell.classList.remove("run");
        col.remove();
        cell._anim = null;
      }
    };
    anim.oncancel = () => {
      cell.classList.remove("run");
      col.remove();
    };
  }
}

// A crossfading text takes a new text.
function fadeTo(el, text) {
  const old = el.getAttribute("data-fade");
  if (old === text) return;
  el.setAttribute("data-fade", text);
  stopFade(el);
  if (!motionOk() || typeof el.animate !== "function" || old === null) {
    el.textContent = text;
    return;
  }
  fadeSwap(el, () => {
    el.textContent = text;
  });
}

// ------------------------------------------------------------ in-place updates

// Elements that animate their own change: a rolling value (data-roll) and a
// text that crossfades (data-fade). Their content is not compared by shape
// (it is built by the animation); the attribute carries the value.
function leafKind(n) {
  if (n.nodeType !== 1 || typeof n.hasAttribute !== "function") return "";
  return n.hasAttribute("data-roll") ? "roll" : n.hasAttribute("data-fade") ? "fade" : "";
}

// Same node structure (types, tags, child counts), recursively.
function sameShape(a, b) {
  if (a.nodeType !== b.nodeType) return false;
  if (a.nodeType !== 1) return true;
  if (a.tagName !== b.tagName) return false;
  const leaf = leafKind(a);
  if (leaf || leafKind(b)) return leaf === leafKind(b);
  if (a.childNodes.length !== b.childNodes.length) return false;
  for (let i = 0; i < a.childNodes.length; i++) if (!sameShape(a.childNodes[i], b.childNodes[i])) return false;
  return true;
}

// Copies the attributes of b onto a (skip: names left alone).
function copyAttributes(a, b, skip = []) {
  for (const { name } of [...a.attributes]) if (!skip.includes(name) && !b.hasAttribute(name)) a.removeAttribute(name);
  for (const { name, value } of [...b.attributes]) {
    if (skip.includes(name) || a.getAttribute(name) === value) continue;
    a.setAttribute(name, value);
    // An input's shown value is its property once typed into (the attribute
    // only sets the default): follow a new value (focused parts are skipped).
    if (name === "value" && a.tagName === "INPUT") a.value = value;
  }
}

// Copies text and attributes of b onto a (same shape).
function copyValues(a, b) {
  if (a.nodeType !== 1) {
    if (a.nodeValue !== b.nodeValue) a.nodeValue = b.nodeValue;
    return;
  }
  const leaf = leafKind(a);
  if (leaf) {
    copyAttributes(a, b, ["data-roll", "data-fade"]);
    if (leaf === "roll") rollTo(a, b.getAttribute("data-roll"));
    else fadeTo(a, b.getAttribute("data-fade"));
    return;
  }
  copyAttributes(a, b);
  for (let i = 0; i < a.childNodes.length; i++) copyValues(a.childNodes[i], b.childNodes[i]);
}

// Updates the children of el to markup in place when only values differ;
// false when the structure differs or there is no DOM parser (caller
// replaces the markup).
function morphPart(el, markup) {
  let source;
  try {
    const tpl = document.createElement("template");
    if (!tpl || !tpl.content) return false;
    tpl.innerHTML = markup;
    source = tpl.content;
  } catch (_err) {
    return false;
  }
  const a = el.childNodes;
  const b = source.childNodes;
  if (!a || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (!sameShape(a[i], b[i])) return false;
  for (let i = 0; i < a.length; i++) copyValues(a[i], b[i]);
  return true;
}

// Markup with parts: part(key, html) returns a placeholder; assemble()
// gives the frame (placeholders only), the parts and the full markup. A part
// may hold parts of its own (the stepper's value inside the block that
// folds): each is replaced on its own, and the outer one holds its markup.
function partBuilder() {
  const parts = {};
  const order = [];
  return {
    part(key, html) {
      parts[key] = html;
      order.push(key);
      return `\u0000${key}\u0000`;
    },
    assemble(frame) {
      const expand = (html) => html.replace(/\u0000([^\u0000]+)\u0000/g, (_m, k) => `<ib-part data-part="${k}">${expand(parts[k])}</ib-part>`);
      const out = {};
      for (const k of order) out[k] = expand(parts[k]);
      return { frame: `${frame}|${order.join(",")}`, parts: out, html: expand(frame) };
    },
  };
}

// ------------------------------------------------------------ card

const STYLE = `
  :host { display: block; }
  ib-part { display: contents; }
  ha-card { container-type: inline-size; padding: 16px; box-sizing: border-box; display: flex; flex-direction: column; gap: 16px; color: var(--primary-text-color); }
  button { font: inherit; color: inherit; cursor: pointer; border: none; -webkit-tap-highlight-color: transparent; }
  button:focus-visible { outline: 2px solid var(--primary-color); outline-offset: 2px; }
  button[disabled] { cursor: default; opacity: 0.45; }

  .head { display: flex; align-items: flex-end; gap: 16px; padding-bottom: 4px; }
  .temp { display: flex; align-items: baseline; gap: 4px; font-variant-numeric: tabular-nums; line-height: 1; }
  .temp .value { position: relative; font-size: 3.25rem; font-weight: 500; letter-spacing: -0.02em; }
  .temp .value .ph { display: none; position: absolute; left: 0; right: 0; top: 0.14em; height: 0.72em; border-radius: 8px; background: var(--ib-surface-hi); }
  .off .temp .value .roll { visibility: hidden; }
  .off .temp .value .ph { display: block; }
  .off .temp .value { width: 2.6ch; }
  .head .hicon { align-self: center; color: var(--primary-color); flex: none; display: flex; }
  .head .hicon .ic { width: 52px; height: 52px; stroke-width: 1.5; }
  .temp .unit { font-size: 1.25rem; color: var(--secondary-text-color); }
  .temp { flex: none; }
  .meta { margin-left: auto; min-width: 0; display: flex; flex-direction: column; align-items: flex-end; gap: 4px; font-size: 0.85rem; color: var(--secondary-text-color); font-variant-numeric: tabular-nums; text-align: right; }
  .conn { display: inline-flex; align-items: center; gap: 6px; max-width: 100%; min-width: 0; }
  .conn .txt { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .conn .dot { flex: none; }
  .conn .dot { width: 8px; height: 8px; border-radius: 50%; background: var(--primary-color); }
  .off .conn .dot { background: var(--disabled-text-color, var(--secondary-text-color)); }
  .bats { display: flex; flex-wrap: wrap; justify-content: flex-end; column-gap: 12px; row-gap: 2px; }
  .bats span { white-space: nowrap; }
  .off .temp .value { color: var(--secondary-text-color); }

  .label { font-size: 0.75rem; text-transform: uppercase; letter-spacing: 0.06em; color: var(--secondary-text-color); margin-bottom: 8px; }
  .chip, .step, .toggle { min-height: 44px; border-radius: 12px; background: var(--secondary-background-color); border: 1px solid transparent; padding: 8px 12px; text-align: left; line-height: 1.2; }
  .chip.sel, .toggle.sel { background: color-mix(in srgb, var(--primary-color) 18%, var(--card-background-color, var(--ha-card-background))); border-color: var(--primary-color); }
  .chips { display: flex; flex-wrap: wrap; gap: 8px; }
  .chip { display: inline-flex; flex-direction: column; justify-content: center; gap: 2px; min-width: 88px; }
  .chip .c { font-size: 1.05rem; font-weight: 500; font-variant-numeric: tabular-nums; }
  .chip .n { font-size: 0.8rem; color: var(--secondary-text-color); }
  .chip.small { min-width: 64px; align-items: center; }
  .row { display: flex; align-items: center; gap: 12px; flex-wrap: wrap; }
  .stepper { display: inline-flex; align-items: center; gap: 8px; }
  .stepper { gap: 6px; }
  .step { width: 48px; padding: 0; text-align: center; font-size: 1.05rem; font-weight: 500; line-height: 1; font-variant-numeric: tabular-nums; }
  .step.big { background: color-mix(in srgb, var(--primary-text-color) 6%, var(--secondary-background-color)); }
  [data-repeat] { touch-action: manipulation; user-select: none; -webkit-user-select: none; -webkit-touch-callout: none; }
  .stepper .val { min-width: 84px; text-align: center; font-size: 1.6rem; font-weight: 500; font-variant-numeric: tabular-nums; }
  .primary { min-height: 52px; border-radius: 14px; background: var(--primary-color); color: var(--text-primary-color); font-size: 1.05rem; font-weight: 500; padding: 0 24px; }
  .secondary { min-height: 48px; border-radius: 14px; background: var(--secondary-background-color); color: var(--primary-text-color); font-size: 1rem; padding: 0 20px; }
  button.alarm { min-height: 48px; border-radius: 14px; background: var(--error-color); color: var(--text-primary-color); font-size: 1rem; font-weight: 500; padding: 0 20px; }
  .error { font-size: 0.9rem; color: var(--error-color); }
  .sr { position: absolute; width: 1px; height: 1px; margin: -1px; padding: 0; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; border: 0; }

  .run { display: grid; gap: 16px; }
  .run .left { display: flex; flex-direction: column; gap: 20px; min-width: 0; }
  .run .left > .head { margin-bottom: -4px; }
  .what { display: flex; flex-direction: column; gap: 4px; min-width: 0; }
  .what .food { font-size: 1.75rem; font-weight: 600; line-height: 1.2; overflow-wrap: anywhere; }
  .what .sub { display: flex; align-items: center; gap: 6px; font-size: 0.95rem; color: var(--ib-sec); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .what .sub .ic { width: 18px; height: 18px; }
  .what .sub .sep { opacity: 0.8; }
  .pill { display: inline-block; margin-left: 8px; font-size: 0.75rem; font-weight: 600; letter-spacing: 0.04em; text-transform: uppercase; color: var(--primary-color); border: 1px solid currentColor; border-radius: 999px; padding: 1px 8px; vertical-align: middle; }
  .progress .bar { height: 12px; border-radius: 6px; background: var(--ib-surface-hi); overflow: hidden; }
  .progress .bar .fill { width: 100%; height: 100%; background: var(--primary-color); transform-origin: left center; transition: transform 500ms var(--ease); }
  .ends { display: flex; justify-content: space-between; align-items: baseline; margin-top: 8px; height: 20px; font-size: 0.8125rem; color: var(--ib-sec); font-variant-numeric: tabular-nums; }
  .ends .pct { font-size: 1.05rem; font-weight: 600; color: var(--primary-text-color); }
  .ends .ph { display: inline-block; width: 2.4em; height: 0.8em; border-radius: 4px; background: var(--ib-surface-hi); }
  .eta { display: flex; flex-wrap: wrap; gap: 10px; align-content: flex-start; }
  /* Fixed bases: the longest value each cell can show in the card's language and clock ("Schätzung läuft", "33 h 59 min",
     "11:59 PM"). The cells may not grow with their content (min-width: 0), so which cells share a row is a function of the
     card's width and the language alone - the row never tips when a value gets longer (one more digit). */
  ha-card { --ease: cubic-bezier(0.23, 1, 0.32, 1); --w-fin: 5.5rem; --w-left: 11.75rem; --w-run: 6.5rem; }
  ha-card[lang="en"] { --w-left: 9rem; --w-run: 9.25rem; }
  ha-card[data-clock12] { --w-fin: 7.75rem; }
  .vt { flex: 1 1 6rem; min-width: 0; display: flex; flex-direction: column; padding: 12px 14px; border-radius: 10px; background: var(--ib-surface); box-sizing: border-box; }
  .vt.c-fin { flex-basis: calc(var(--w-fin) + 28px); }
  .vt.c-left { flex-basis: calc(var(--w-left) + 28px); }
  .vt.c-run { flex-basis: calc(var(--w-run) + 28px); }
  /* The status takes the width of Fertig + Noch, so it shares a row with the running time exactly where those three would. */
  .vt.wide { flex-basis: calc(var(--w-fin) + var(--w-left) + 66px); }
  .vt .dl { font-size: 0.95rem; font-weight: 600; color: var(--ib-sec); }
  /* Every value has a small line above it (empty unless the value carries a word like "not before"): the values of the
     cells stay on one baseline and the row keeps its height whether the word is there or not. */
  .vt .lead { min-height: 1.15em; margin-top: 4px; font-size: 0.8125rem; line-height: 1.15; color: var(--ib-sec); white-space: nowrap; }
  .vt .v { font-size: 1.625rem; font-weight: 600; font-variant-numeric: tabular-nums; white-space: nowrap; line-height: 1.15; min-height: 1.15em; display: flex; align-items: center; gap: 8px; }
  .vt .v.unreachable { font-size: 1.15rem; line-height: 1.3; white-space: normal; }
  .vt .note { min-height: 1.25em; margin-top: 2px; font-size: 0.875rem; line-height: 1.25; color: var(--ib-sec); white-space: nowrap; }
  /* Under Noch and Status the note line is two lines high in every state (the plateau hint needs two): the row keeps its height. */
  .vt .note.two { min-height: 2.5em; }
  .vt .note.hint { white-space: normal; }
  .vt .ph { display: inline-block; width: 4.2em; height: 0.8em; border-radius: 6px; background: var(--ib-surface-hi); }
  .vt.done .v { color: var(--ib-accent); }
  .vt.done .chk { width: 26px; height: 26px; flex: none; stroke-width: 2.4; }
  .vt.done .chk path { stroke-dasharray: 20; stroke-dashoffset: 0; }
  .vt.done .chk.draw path { animation: ib-draw 420ms var(--ease) 140ms both; }
  @keyframes ib-draw { from { stroke-dashoffset: 20; } to { stroke-dashoffset: 0; } }
  /* rolling digits */
  .roll { display: inline-block; white-space: pre; --lh: 1.15; line-height: var(--lh); }
  .temp .roll { --lh: 1; }
  .roll .d { display: inline-block; position: relative; clip-path: inset(0 -0.2em); }
  .roll .d.run > .g { visibility: hidden; }
  .roll .col { position: absolute; left: 0; right: 0; top: 0; display: flex; flex-direction: column; }
  .roll .col > span { display: block; height: calc(var(--lh) * 1em); line-height: var(--lh); text-align: center; }
  .oven .row { gap: 8px; }
  .chartbox { background: var(--ib-surface); border-radius: 10px; padding: 20px 20px 16px; box-sizing: border-box; min-width: 0; }
  .chart { position: relative; height: 180px; contain: layout; }
  .chart svg { display: block; width: 100%; height: 100%; overflow: visible; }
  .chart .mark { position: absolute; left: 4px; transform: translateY(calc(-100% - 2px)); font-size: 0.8rem; font-weight: 500; color: var(--primary-text-color); font-variant-numeric: tabular-nums; white-space: nowrap; background: color-mix(in srgb, var(--ib-surface) 85%, transparent); padding: 0 6px; border-radius: 4px; pointer-events: none; }
  .chart .mark.below { transform: translateY(2px); }
  .chart .mark.pre { border-left: 3px solid var(--warning-color); font-weight: 400; }
  .chart .time { position: absolute; bottom: -22px; font-size: 0.75rem; color: var(--secondary-text-color); font-variant-numeric: tabular-nums; }
  .chart .t0 { left: 0; }
  .chart .t1 { right: 0; }
  .chart .time.now { transform: translateX(-50%); }
  .chart .glab { position: absolute; left: 0; transform: translateY(-100%); padding: 0 4px; border-radius: 4px; background: color-mix(in srgb, var(--ib-surface) 85%, transparent); font-size: 0.75rem; line-height: 1.3; color: var(--secondary-text-color); font-variant-numeric: tabular-nums; pointer-events: none; }
  .chart .plab { position: absolute; top: 2px; font-size: 0.75rem; color: var(--secondary-text-color); white-space: nowrap; pointer-events: none; padding-left: 6px; }
  .chart .zone { position: absolute; right: -13px; width: 6px; border-radius: 3px; box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--primary-text-color) 10%, transparent); pointer-events: none; }
  .chart.zoned { margin-right: 84px; }
  .chart .zl { position: absolute; left: calc(100% + 20px); transform: translateY(-50%); font-size: 0.75rem; line-height: 1.2; white-space: nowrap; color: var(--ib-sec); background: color-mix(in srgb, var(--ib-surface) 85%, transparent); padding: 0 4px; border-radius: 4px; pointer-events: none; }
  .chart .zl.cur { color: var(--primary-text-color); font-weight: 600; }
  .chart .empty { position: absolute; inset: 0; border-radius: 6px; background: repeating-linear-gradient(180deg, transparent 0 43px, var(--divider-color) 43px 44px); opacity: 0.8; }
  .chart .now-dot { position: absolute; width: 8px; height: 8px; margin: -4px 0 0 -4px; border-radius: 50%; background: var(--primary-color); box-shadow: 0 0 0 2px var(--ib-surface); pointer-events: none; }
  .chart .now-dot i { position: absolute; inset: 0; border-radius: 50%; background: var(--primary-color); opacity: 0; pointer-events: none; }
  .chart .fc-arrow { position: absolute; right: -2px; transform: translateY(-50%); font-size: 0.9rem; line-height: 1; color: color-mix(in srgb, var(--primary-color) 60%, transparent); pointer-events: none; }
  .chart-wrap { padding-bottom: 22px; }
  .chart { touch-action: pan-y; -webkit-user-select: none; user-select: none; -webkit-touch-callout: none; }
  .chart .scrub-line, .chart .scrub-dot, .chart .scrub-bubble { display: none; position: absolute; pointer-events: none; }
  .chart .scrub-line.on, .chart .scrub-dot.on, .chart .scrub-bubble.on { display: block; }
  .chart .scrub-line { top: 0; bottom: 0; width: 0; border-left: 1px solid color-mix(in srgb, var(--primary-text-color) 45%, transparent); }
  .chart .scrub-line.fc { border-left-style: dashed; }
  .chart .scrub-dot { width: 10px; height: 10px; margin: -5px 0 0 -5px; box-sizing: border-box; border-radius: 50%; background: var(--primary-color); box-shadow: 0 0 0 2px var(--ib-surface); }
  .chart .scrub-dot.fc { background: var(--ib-surface); border: 2px solid var(--primary-color); box-shadow: none; }
  .chart .scrub-bubble { top: 0; z-index: 1; padding: 2px 8px; border-radius: 8px; font-size: 0.8rem; font-weight: 500; line-height: 1.3; white-space: nowrap; font-variant-numeric: tabular-nums; color: var(--primary-text-color); background: color-mix(in srgb, var(--card-background-color, var(--ha-card-background)) 92%, var(--primary-text-color)); border: 1px solid color-mix(in srgb, var(--primary-text-color) 25%, transparent); }
  .chart .scrub-bubble.low { top: auto; bottom: 0; }
  .chart .scrub-bubble.side-r { margin-left: 10px; }
  .chart .scrub-bubble.side-l { margin-left: -10px; }
  .chart .scrub-bubble.fc { font-style: italic; }
  .actions { display: flex; gap: 12px; flex-wrap: wrap; }
  .actions:empty { display: none; }
  .actions button { flex: 1 1 180px; }
  .end { display: flex; justify-content: flex-end; border-top: 1px solid var(--divider-color); padding-top: 8px; }
  .finish { min-height: 44px; border-radius: 12px; background: none; color: var(--secondary-text-color); font-size: 0.95rem; padding: 0 12px; text-decoration: underline; text-underline-offset: 3px; }
  .timer { display: grid; gap: 12px; }
  .settings { display: grid; gap: 12px; }
  .settings .primary { width: 100%; }
  .setrow { display: flex; align-items: center; gap: 12px; min-height: 52px; width: 100%; box-sizing: border-box; padding: 0 14px 0 12px; border-radius: 10px; background: var(--ib-surface); text-align: left; font-size: 1.05rem; font-weight: 600; }
  .setrow .ic { color: var(--ib-sec); transition: transform 200ms var(--ease); }
  .setrow[aria-expanded="true"] .ic { transform: rotate(90deg); }
  .timer .bar-row { display: flex; align-items: center; gap: 12px; min-height: 52px; padding: 0 14px 0 0; border-radius: 10px; background: var(--ib-surface); }
  .timer-toggle { flex: 1; min-height: 52px; border-radius: 10px; background: none; padding: 0 0 0 12px; display: flex; align-items: center; gap: 12px; text-align: left; font-size: 1.05rem; font-weight: 600; }
  .timer-toggle .ic { color: var(--ib-sec); transition: transform 200ms var(--ease); }
  .timer-toggle[aria-expanded="true"] .ic { transform: rotate(90deg); }
  .timer .tv { font-size: 1.8rem; font-weight: 500; line-height: 1.1; font-variant-numeric: tabular-nums; }
  .timer .tv.due { color: var(--error-color); }
  .timer .tbtns { display: flex; gap: 8px; flex-wrap: wrap; }
  .timer .tbtns button { flex: 1 1 120px; }

  ha-card { --ib-surface: color-mix(in srgb, var(--primary-text-color) 5%, var(--card-background-color, var(--ha-card-background))); --ib-surface-hi: color-mix(in srgb, var(--primary-text-color) 9%, var(--card-background-color, var(--ha-card-background))); --ib-line: color-mix(in srgb, var(--primary-text-color) 16%, var(--card-background-color, var(--ha-card-background))); --ib-tint: color-mix(in srgb, var(--primary-color) 14%, var(--card-background-color, var(--ha-card-background))); --ib-accent: color-mix(in srgb, var(--primary-color) 45%, var(--primary-text-color)); --ib-sec: color-mix(in srgb, var(--secondary-text-color) 70%, var(--primary-text-color)); --ib-off: color-mix(in srgb, var(--primary-text-color) 52%, var(--card-background-color, var(--ha-card-background))); }
  .ic { width: 22px; height: 22px; fill: none; stroke: currentColor; stroke-width: 1.75; stroke-linecap: round; stroke-linejoin: round; flex: none; }
  .ic.s { width: 18px; height: 18px; }
  .ic.fill { fill: currentColor; stroke: none; }
  .num { font-variant-numeric: tabular-nums; }

  /* search in the head (wide) and in its own row (narrow) */
  .shead { display: flex; align-items: center; margin-left: 8px; min-width: 0; }
  .lupe, .sx { padding: 0; border-radius: 10px; background: none; display: flex; align-items: center; justify-content: center; color: var(--ib-sec); }
  .lupe { width: 48px; height: 48px; }
  .sx { width: 44px; height: 44px; border-radius: 8px; position: absolute; right: 2px; }
  .sbox, .srow { position: relative; display: flex; align-items: center; }
  .sbox { width: 440px; max-width: 100%; }
  .sbox > .ic, .srow > .ic { position: absolute; left: 14px; color: var(--ib-sec); pointer-events: none; }
  .sbox input, .srow input { width: 100%; min-height: 48px; box-sizing: border-box; border-radius: 10px; border: 1px solid var(--ib-line); background: var(--ib-surface); color: var(--primary-text-color); font: inherit; font-size: 1.05rem; padding: 0 50px 0 46px; -webkit-appearance: none; appearance: none; }
  .sbox input:focus-visible, .srow input:focus-visible { outline: 2px solid var(--primary-color); outline-offset: 2px; }
  .sbox input::-webkit-search-cancel-button, .srow input::-webkit-search-cancel-button { display: none; }
  .srow { display: none; }
  .backbtn { display: none; align-items: center; gap: 4px; align-self: flex-start; min-height: 44px; padding: 0 12px 0 4px; margin-left: -4px; border-radius: 10px; background: none; font-size: 1rem; font-weight: 500; color: var(--primary-text-color); }

  /* picker */
  .idle-ph { min-height: 420px; }
  .idle { display: grid; grid-template-columns: minmax(0, 1fr); gap: 12px; }
  .rail { display: flex; flex-direction: column; gap: 4px; min-width: 0; }
  .rbtn { display: flex; align-items: center; gap: 10px; width: 100%; min-height: 52px; padding: 0 12px; border-radius: 10px; box-sizing: border-box; text-align: left; font-size: 1.05rem; background: none; line-height: 1.2; }
  .rbtn .rl { flex: 1; }
  .rbtn .rc { font-size: 0.875rem; font-weight: 400; color: var(--ib-sec); font-variant-numeric: tabular-nums; }
  .rbtn.sel { background: var(--ib-tint); font-weight: 600; }
  .rbtn.sel .ic { color: var(--primary-color); }
  .rbtn .short { display: none; }
  .rdiv { height: 1px; background: var(--divider-color); margin: 6px 4px; }
  .main { display: flex; flex-direction: column; gap: 16px; min-width: 0; }
  .main h2 { margin: 0; font-size: 1.5rem; font-weight: 600; line-height: 1.25; }
  .main .sub { margin: 4px 0 0; font-size: 0.95rem; color: var(--ib-sec); }
  .main .note { margin: 0; font-size: 1rem; color: var(--ib-sec); line-height: 1.5; }
  .linkbtn { background: none; padding: 0; text-decoration: underline; text-underline-offset: 3px; color: var(--primary-text-color); font-weight: 500; }
  .tiles { display: grid; grid-template-columns: repeat(auto-fill, minmax(200px, 1fr)); gap: 10px; }
  .rlist { display: flex; flex-direction: column; gap: 10px; }
  .ftile { display: flex; flex-direction: row; align-items: center; gap: 14px; min-height: 84px; padding: 12px 16px; border-radius: 10px; border: 2px solid transparent; background: var(--ib-surface); text-align: left; box-sizing: border-box; min-width: 0; }
  .ftile > .ic { width: 28px; height: 28px; stroke-width: 1.6; color: var(--ib-sec); }
  .ftile.sel > .ic { color: var(--primary-color); }
  .ftile.sel { background: var(--ib-tint); border-color: var(--primary-color); }
  .ftile .tt { display: flex; flex-direction: column; gap: 3px; min-width: 0; flex: 1; }
  .ftile .tn { font-size: 1.125rem; font-weight: 600; line-height: 1.2; overflow-wrap: anywhere; }
  .ftile .ts { font-size: 0.875rem; color: var(--ib-sec); font-variant-numeric: tabular-nums; }
  .ftile.row { gap: 14px; min-height: 76px; }
  .ftile.row .ts { font-size: 0.95rem; }
  .ftile.row > .ic:last-child { margin-left: auto; }
  .rph { min-height: 76px; border-radius: 10px; background: var(--ib-surface); }

  .side { display: flex; flex-direction: column; gap: 24px; min-width: 0; background: var(--ib-surface); border-radius: 10px; padding: 24px; box-sizing: border-box; }
  .detail { flex: 1; display: flex; flex-direction: column; gap: 24px; min-width: 0; }
  .detail .empty { flex: 1; display: flex; flex-direction: column; justify-content: center; gap: 8px; }
  .empty b { font-size: 1.375rem; font-weight: 600; }
  .empty span { font-size: 1rem; color: var(--ib-sec); line-height: 1.4; }
  .fname { font-size: 1.75rem; font-weight: 600; line-height: 1.2; overflow-wrap: anywhere; }
  .fgroup { font-size: 0.95rem; color: var(--ib-sec); margin-top: 4px; }
  .dtop { display: flex; flex-direction: column; gap: 24px; }
  .dhead { display: flex; align-items: flex-start; justify-content: space-between; gap: 16px; }
  .dicon { color: var(--primary-color); flex: none; }
  .dicon .ic { width: 52px; height: 52px; stroke-width: 1.5; }
  .dsec { display: flex; flex-direction: column; gap: 12px; }
  .dlabel { font-size: 0.95rem; font-weight: 600; color: var(--ib-sec); }
  .readout { display: flex; align-items: baseline; gap: 14px; min-height: 52px; }
  .rtemp { font-size: 2.75rem; font-weight: 600; line-height: 1; letter-spacing: -0.02em; font-variant-numeric: tabular-nums; }
  .rtemp.dim { color: var(--ib-sec); }
  .rn { display: flex; flex-direction: column; }
  .rn1 { font-size: 1.25rem; font-weight: 600; }
  .rn2 { font-size: 0.875rem; color: var(--ib-sec); min-height: 1.2em; }
  .scale { display: grid; grid-template-columns: repeat(var(--n, 6), minmax(0, 1fr)); gap: 6px; }
  .seg { display: flex; flex-direction: column; align-items: center; gap: 6px; padding: 0; background: none; min-width: 0; }
  .seg[disabled] { opacity: 1; }
  .seg .bx { width: 100%; height: 32px; border-radius: 6px; box-sizing: border-box; display: flex; align-items: center; justify-content: center; font-size: 0.875rem; font-weight: 700; font-variant-numeric: tabular-nums; white-space: nowrap; }
  .seg.off .bx { background: repeating-linear-gradient(135deg, var(--divider-color) 0 3px, transparent 3px 8px); color: var(--ib-sec); box-shadow: inset 0 0 0 1px var(--divider-color); }
  .seg.sel .bx { box-shadow: 0 0 0 2px var(--ib-surface), 0 0 0 4px var(--primary-text-color); }
  .seg .lb { display: flex; flex-direction: column; align-items: center; min-height: 32px; width: 100%; }
  .seg .l1 { font-size: 0.8125rem; line-height: 16px; text-align: center; overflow-wrap: anywhere; }
  .seg.sel .l1 { font-weight: 700; }
  .seg.off .l1 { color: var(--ib-sec); }
  .seg .l2 { display: none; }
  .single { display: flex; align-items: center; gap: 14px; }
  .single .box { width: 40px; height: 40px; border-radius: 8px; background: var(--primary-color); flex: none; }
  .single .rtemp { font-size: 2.75rem; }

  .ovn { display: flex; flex-direction: column; gap: 0; }
  .ocoll { display: grid; grid-template-rows: 0fr; transition: grid-template-rows 200ms var(--ease); }
  .ocoll.open { grid-template-rows: 1fr; }
  .ocoll > .oin { overflow: hidden; min-height: 0; }
  .ocoll .ostep { padding-top: 10px; }
  .ocoll:not(.open) .ostep { visibility: hidden; transition: visibility 0s 200ms; }
  .swrow { display: flex; align-items: center; gap: 12px; min-height: 56px; padding: 0; background: none; text-align: left; width: 100%; }
  .swrow > .ic { color: var(--ib-sec); }
  .swt { flex: 1; display: flex; flex-direction: column; gap: 2px; min-width: 0; }
  .swt1 { font-size: 1.05rem; font-weight: 600; }
  .swt2 { font-size: 0.875rem; color: var(--ib-sec); font-variant-numeric: tabular-nums; }
  .sw { width: 52px; height: 32px; border-radius: 16px; flex: none; position: relative; background: var(--ib-off); transition: background-color 160ms ease; }
  .sw .knob { position: absolute; top: 3px; left: 3px; width: 26px; height: 26px; border-radius: 50%; background: var(--card-background-color, var(--ha-card-background)); transition: transform 160ms cubic-bezier(0.23, 1, 0.32, 1); }
  .sw.on { background: var(--primary-color); }
  .sw.on .knob { transform: translateX(20px); }
  .ostep { display: flex; align-items: center; gap: 6px; }
  .nstep { width: 52px; height: 52px; flex: none; padding: 0; border-radius: 10px; font-size: 1.05rem; font-weight: 600; background: var(--ib-surface-hi); font-variant-numeric: tabular-nums; text-align: center; line-height: 1; touch-action: manipulation; user-select: none; -webkit-user-select: none; -webkit-touch-callout: none; }
  .nstep.big { background: color-mix(in srgb, var(--primary-text-color) 13%, var(--card-background-color, var(--ha-card-background))); }
  .nval { flex: 1; text-align: center; font-size: 1.625rem; font-weight: 600; font-variant-numeric: tabular-nums; white-space: nowrap; min-width: 0; }

  .startbtn { margin-top: auto; min-height: 76px; border-radius: 10px; padding: 10px 20px; display: flex; align-items: center; gap: 16px; text-align: left; background: var(--primary-color); color: var(--text-primary-color); width: 100%; box-sizing: border-box; }
  .startbtn[disabled] { opacity: 1; background: color-mix(in srgb, var(--primary-text-color) 9%, var(--card-background-color, var(--ha-card-background))); color: var(--ib-sec); }
  .startbtn .sl { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 3px; }
  .startbtn .s1 { font-size: 1.125rem; font-weight: 600; line-height: 1.25; font-variant-numeric: tabular-nums; overflow-wrap: anywhere; }
  .startbtn .s2 { font-size: 0.95rem; font-variant-numeric: tabular-nums; min-height: 1.2em; }
  .startbtn .sgo { display: flex; align-items: center; gap: 8px; font-size: 1.25rem; font-weight: 600; }
  .startbtn .sgo .ic { width: 26px; height: 26px; }

  .facts { display: flex; flex-direction: column; gap: 10px; }
  .fact { display: flex; justify-content: space-between; gap: 12px; font-size: 1rem; padding-bottom: 10px; border-bottom: 1px solid var(--divider-color); }
  .fact .k { color: var(--ib-sec); }
  .fact .v { font-weight: 600; text-align: right; font-variant-numeric: tabular-nums; }

  /* custom values (start form and running settings) */
  .cust { display: flex; flex-direction: column; gap: 20px; min-width: 0; }
  .cust .lbl { font-size: 0.95rem; font-weight: 600; color: var(--ib-sec); margin-bottom: 8px; }
  .modes { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 6.5rem), 1fr)); gap: 6px; }
  .mbtn { min-height: 56px; padding: 6px 6px; min-width: 0; overflow-wrap: normal; word-break: normal; border-radius: 10px; box-sizing: border-box; text-align: left; display: flex; flex-direction: column; justify-content: center; gap: 4px; border: 2px solid transparent; background: var(--ib-surface); font-size: 0.9rem; font-weight: 600; line-height: 1.2; }
  .mbtn .md { display: none; font-size: 0.8125rem; font-weight: 400; line-height: 1.3; color: var(--ib-sec); }
  .mbtn.sel { background: var(--ib-tint); border-color: var(--primary-color); }
  .mdesc { font-size: 0.875rem; color: var(--ib-sec); margin-top: 8px; min-height: 2.6em; }
  .track { position: relative; height: 92px; touch-action: none; user-select: none; -webkit-user-select: none; cursor: pointer; }
  .track .tl { position: absolute; font-size: 0.95rem; font-weight: 600; white-space: nowrap; pointer-events: none; transform: translateX(-50%); font-variant-numeric: tabular-nums; }
  .track .tl.above { top: 0; }
  .track .tl.below { top: 72px; font-size: 0.8125rem; font-weight: 400; color: var(--ib-sec); }
  .track .tl.el { transform: translateX(-12px); }
  .track .tl.er { transform: translateX(calc(-100% + 12px)); }
  .track .bar { position: absolute; left: 16px; right: 16px; top: 40px; height: 12px; border-radius: 6px; background: var(--ib-surface-hi); overflow: hidden; pointer-events: none; }
  .track .band { position: absolute; top: 0; bottom: 0; }
  .track .grip { position: absolute; top: 24px; width: 44px; height: 44px; margin-left: -22px; display: flex; align-items: center; justify-content: center; pointer-events: none; }
  .track .grip i { display: block; width: 4px; border-radius: 2px; box-shadow: 0 0 0 2px var(--card-background-color, var(--ha-card-background)); }
  .track .edge { position: absolute; top: 72px; font-size: 0.8125rem; color: var(--ib-sec); pointer-events: none; font-variant-numeric: tabular-nums; }
  .track .edge.lo { left: 0; }
  .track .edge.hi { right: 0; }
  .thint { font-size: 0.8125rem; color: var(--ib-sec); margin-top: 2px; }
  .nsp { display: flex; flex-direction: column; gap: 6px; }
  .nspl { display: flex; align-items: baseline; gap: 8px; }
  .nspn { font-size: 1.05rem; font-weight: 600; }
  .nsph { font-size: 0.8125rem; color: var(--ib-sec); }
  .nspc { display: flex; align-items: center; gap: 6px; }
  .preblock { display: flex; flex-direction: column; gap: 8px; min-height: 124px; }
  .preblock .swrow { min-height: 52px; }
  .pnote { font-size: 0.875rem; color: var(--ib-sec); }
  .pspace { min-height: 52px; }
  .sp-list { display: flex; flex-direction: column; gap: 12px; }
  .settings .cust { gap: 16px; }
  .settings .preblock { min-height: 116px; }

  @container (min-width: 1000px) {
    .idle { grid-template-columns: 192px minmax(0, 1fr) 392px; column-gap: 20px; min-height: 580px; }
    .idle .nsp { flex-direction: row; align-items: center; }
    .idle .nspl { flex: none; width: 120px; flex-direction: column; align-items: flex-start; gap: 2px; }
    .idle .nspc { flex: 1; }
    .idle .nval { font-size: 1.875rem; }
    .idle .nspc .nval { flex: none; width: 108px; }
    .idle .ostep .nval { font-size: 1.625rem; }
    .idle > .rail { grid-column: 1; grid-row: 1; }
    .idle > .main { grid-column: 2; grid-row: 1; }
    .idle > .side { grid-column: 3; grid-row: 1; }
    .idle-ph { min-height: 580px; }
    .nstep { width: 56px; height: 56px; font-size: 1.125rem; }
    .side .nstep { background: var(--card-background-color, var(--ha-card-background)); }
    .mbtn { min-height: 80px; padding: 10px 14px; font-size: 1.05rem; gap: 4px; }
    .mbtn .md { display: block; }
    .mdesc { display: none; }
    .rtemp, .single .rtemp { font-size: 2.75rem; }
  }
  @container (max-width: 999px) {
    .shead { display: none; }
    .idle { grid-template-columns: minmax(0, 1fr); }
    .idle .srow { display: flex; }
    .idle[data-view="detail"] .srow, .idle[data-view="custom"] .srow { display: none; }
    .rail { flex-direction: row; overflow-x: auto; gap: 8px; margin: 0 -16px; padding: 0 16px; scrollbar-width: none; }
    .rail::-webkit-scrollbar { display: none; }
    .rdiv, .rbtn .rc { display: none; }
    .rbtn { flex: none; width: auto; min-height: 44px; padding: 0 14px 0 12px; border-radius: 22px; font-size: 0.95rem; white-space: nowrap; background: var(--ib-surface); gap: 6px; }
    .rbtn .rl { flex: none; }
    .rbtn.sel { background: var(--ib-tint); }
    .rbtn .ic { width: 18px; height: 18px; }
    .rbtn .long { display: none; }
    .rbtn .short { display: inline; }
    .idle[data-view="detail"] > .rail, .idle[data-view="custom"] > .rail { display: none; }
    .idle[data-view="detail"] > .main { display: none; }
    .idle[data-view="list"] .detail { display: none; }
    .idle[data-view="custom"] .dtop { display: none; }
    .idle:not([data-view="list"]) .backbtn { display: flex; }
    .tiles { grid-template-columns: minmax(0, 1fr); gap: 6px; }
    .rlist { gap: 6px; }
    .ftile, .ftile.row { flex-direction: row; align-items: center; gap: 12px; min-height: 62px; padding: 8px 12px 8px 14px; }
    .ftile .tn { font-size: 1.05rem; }
    .ftile .ts, .ftile.row .ts { font-size: 0.8125rem; }
    .main h2 { font-size: 1.5rem; }
    .side { display: contents; }
    .detail { gap: 16px; }
    .idle[data-view="detail"] .detail, .idle[data-view="custom"] .detail { padding: 0; }
    .fname { font-size: 1.625rem; }
    .fgroup { display: none; }
    .readout { display: none; }
    .scale { grid-template-columns: minmax(0, 1fr); gap: 4px; }
    .seg { flex-direction: row; align-items: center; gap: 12px; min-height: 50px; padding: 0 14px 0 10px; border-radius: 10px; border: 2px solid transparent; text-align: left; box-sizing: border-box; }
    .seg.sel { background: var(--ib-tint); border-color: var(--primary-color); }
    .seg .bx { width: 56px; height: 28px; flex: none; }
    .seg.sel .bx { box-shadow: none; }
    .seg .lb { flex-direction: row; align-items: baseline; gap: 8px; min-height: 0; width: auto; }
    .seg .l1 { font-size: 1rem; text-align: left; }
    .seg .l2 { display: inline; font-size: 0.75rem; color: var(--ib-sec); }
    .single .box { width: 32px; height: 32px; border-radius: 6px; }
    .single .rtemp { font-size: 2.125rem; }
    .ovn { margin-top: 4px; }
    .startbtn { position: sticky; bottom: 8px; z-index: 2; min-height: 72px; padding: 10px 18px; box-shadow: 0 0 0 6px var(--card-background-color, var(--ha-card-background)); }
    .startbtn .s1 { font-size: 1.05rem; }
    .startbtn .s2 { font-size: 0.875rem; }
    .startbtn .sgo { font-size: 1.125rem; }
    .startbtn .sgo .ic { width: 24px; height: 24px; }
    .nval { font-size: 1.5rem; }
    .cust .modes { gap: 6px; }
  }

  .ftile, .rbtn, .seg, .startbtn, .nstep, .step, .setrow { transition: transform 160ms var(--ease); }
  .ftile:active, .rbtn:active, .seg:active, .startbtn:active, .nstep:active, .step:active, .setrow:active { transform: scale(0.97); }
  @media (prefers-reduced-motion: reduce) {
    ha-card *, ha-card *::before, ha-card *::after { transition: none !important; animation: none !important; }
    .ftile:active, .rbtn:active, .seg:active, .startbtn:active, .nstep:active, .step:active, .setrow:active { transform: none; }
  }

  @container (min-width: 720px) {
    .temp .value { font-size: 4rem; }
    .run { grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); align-items: stretch; column-gap: 24px; }
    .chartbox { display: flex; flex-direction: column; }
    .chartbox .chart-wrap { flex: 1; display: flex; flex-direction: column; }
    .chartbox .chart { flex: 1; height: auto; min-height: 260px; }
  }
`;

class InkbirdCookCard extends HTMLElement {
  constructor() {
    super();
    this.attachShadow({ mode: "open" });
    this._config = {};
    this._hass = null;
    this._presets = null;
    this._presetsDone = false; // answer (or failure) of the presets call
    this._sessionDone = false; // answer (or failure) of the session call
    this._armed = false; // first data is in: part blends may run
    this._presetsConn = null;
    this._sel = { food: null, doneness: null, target: 60, mode: "target", low: 50, pre: 0, oven: "", ovenBad: false };
    this._selUnit = "°C";
    // Picker view state: category ("recent" | a group id | "custom"), the
    // search (open, text), and whether the detail is shown (narrow card).
    this._ui = { cat: FIRST_CATEGORY, prevCat: FIRST_CATEGORY, searchOpen: false, query: "", detail: false };
    this._focusSearch = null; // field to focus after the next render
    // Recent starts of the integration (raw list, null until the first
    // answer), the config entry they belong to and the subscription.
    this._entryId = null;
    this._recent = null;
    this._recentKey = null;
    this._recentUnsub = null;
    this._recentLast = null; // { conn, entry } of the last subscription attempt
    this._recentFails = 0; // rejected subscriptions in a row (back-off)
    this._recentRetryAt = 0;
    this._drag = null; // temperature bar being dragged: { prefix, id, rect, pid }
    this._dragMoveBound = (ev) => this._dragMove(ev);
    this._dragEndBound = (ev) => this._dragEnd(ev);
    this._sessionKey = undefined; // cook_start state the session data belongs to (undefined: not read yet)
    this._session = null; // websocket session (start temperature, deg C)
    this._curve = []; // [[ms, value in the HA unit], ...]
    this._curveKey = null;
    this._lastTempState = null;
    this._busy = 0; // pending service calls
    this._pending = new Map(); // key of a queued call -> its promise (duplicate taps)
    this._queue = Promise.resolve();
    this._error = "";
    this._html = null; // full markup of the last render
    this._frame = null; // structure of the rendered DOM
    this._parts = {}; // part markup as it is in the DOM
    this._timer = null;
    this._tick = null; // 1 s interval while the device timer runs
    this._connected = false;
    this._entities = null;
    this._entitiesFrom = null;
    this._rendering = false; // inside _render (no re-entry)
    this._renderAgain = false;
    this._gestureEl = null; // button under a pressed pointer
    this._gestureEnd = null;
    this._repeat = null; // { el, delay, interval, started } of a held stepper button
    this._suppressClick = null; // the click after a hold that repeated
    this._windowOn = false; // window-level end-of-gesture listeners registered
    this._timerOpen = false;
    // Chart tween (_chartAnimate): the model shown (final), when, the frame
    // on screen mid-tween, the running tween and its animation frame.
    this._chartNext = null;
    this._chartShown = null;
    this._chartShownAt = 0;
    this._chartCur = null;
    this._chartTween = null;
    this._chartRaf = null;
    this._chartRoot = null;
    this._chartPlan = "";
    this._chartStepBound = () => this._chartStep();
    // Scrubbing (finger or mouse on the chart): { el, id, type, frac } while
    // active; the position is kept as a fraction of the chart width.
    this._scrub = null;
    this._scrubDeferred = false;
    this._scrubEndBound = (ev) => this._scrubUp(ev);
    this._settingsOpen = false; // running cook: settings section
    this._custom = null; // last custom settings (websocket session, deg C)
    this._selEdited = false; // custom values changed in the form since the prefill
    this._edit = null; // its edited values (display unit), null = unchanged
    this._editVer = 0; // counts edits (one made while Apply runs is kept)
    this._editBase = null; // running values when the edit copy was taken
    this._axisEnd = null; // right end of the chart while a forecast is missing
    this._stalls = []; // stall spans of the running cook [[from ms, to ms | null], ...] (cook_eta in state stall)
    this._lastEtaState = null;
    this._ovenRun = null; // oven value just sent { value, until }: shown until the entity has it
    this._chartPx = 180; // the chart's drawn height in px (labels keep their distance in px)
    this._timerMin = null; // duration picked in the card (minutes), null = entity's
    // A pointer released or cancelled anywhere (outside the card, over a
    // replaced node) still ends the gesture.
    this._windowUpBound = () => this._onPointerUp();
    this._windowCancelBound = () => this._endGesture();
    this._say = ""; // text of the polite live region (stepper value, ETA state)
    this._etaSay = undefined;
    const root = this.shadowRoot;
    root.addEventListener("click", (ev) => this._onClick(ev));
    root.addEventListener("input", (ev) => this._onField(ev, "input"));
    root.addEventListener("change", (ev) => this._onField(ev, "change"));
    root.addEventListener("pointerdown", (ev) => this._onPointerDown(ev));
    root.addEventListener("pointerup", () => this._onPointerUp());
    root.addEventListener("pointercancel", () => this._endGesture());
    root.addEventListener("pointerout", (ev) => this._onPointerOut(ev));
    root.addEventListener("pointerdown", (ev) => this._trackDown(ev));
    root.addEventListener("pointerdown", (ev) => this._scrubDown(ev));
    root.addEventListener("pointermove", (ev) => this._scrubMove(ev));
    root.addEventListener("pointerup", (ev) => this._scrubUp(ev));
    root.addEventListener("pointercancel", (ev) => this._scrubUp(ev));
    root.addEventListener("pointerout", (ev) => this._scrubOut(ev));
    root.addEventListener("contextmenu", (ev) => {
      // Long press on a stepper is a repeat, not a context menu.
      if (this._actionEl(ev, true) && typeof ev.preventDefault === "function") ev.preventDefault();
    });
    root.addEventListener("focusout", (ev) => {
      // Focus moves to a control of the card: its click handler renders.
      const to = ev && ev.relatedTarget;
      if (to && typeof root.contains === "function" && root.contains(to)) return;
      // Deferred: a focused button removed by a render fires focusout during
      // that render (Chromium); rendering inside it breaks the DOM update.
      queueMicrotask(() => this._render());
    });
  }

  static getConfigElement() {
    return document.createElement("inkbird-cook-card-editor");
  }

  static getStubConfig(hass) {
    const reg = (hass && hass.entities) || {};
    const temp = Object.values(reg).find((e) => e.platform === DOMAIN && e.translation_key === "temperature");
    return temp ? { entity: temp.entity_id } : {};
  }

  setConfig(config) {
    if (!config || typeof config !== "object") throw new Error("Invalid configuration");
    const sameDevice = this._config && config.entity === this._config.entity && config.device_id === this._config.device_id;
    this._config = { ...config };
    this._entities = null;
    if (!sameDevice) this._resetDevice();
    this._render();
  }

  // Another device: nothing of the old one (entry, cook session, recent list,
  // subscription, custom settings) may show or be sent for the new one.
  _resetDevice() {
    this._recentStop();
    this._recentLast = null;
    this._entryId = null;
    this._recent = null;
    this._recentFails = 0;
    this._recentRetryAt = 0;
    this._sessionKey = undefined;
    this._session = null;
    this._sessionDone = false;
    this._custom = null;
    this._curve = [];
    this._curveKey = null;
    this._lastTempState = null;
    this._edit = null;
    this._settingsOpen = false;
  }

  set hass(hass) {
    this._hass = hass;
    this._sync();
    this._render();
  }

  get hass() {
    return this._hass;
  }

  connectedCallback() {
    this._connected = true;
    if (this._hass) this._syncRecent();
    if (!this._timer && typeof setInterval === "function") {
      // Remaining minutes count down without a state change.
      this._timer = setInterval(() => this._render(), 30000);
    }
    if (typeof ResizeObserver === "function" && !this._resize) {
      this._resize = new ResizeObserver(() => this._measureChart(this.shadowRoot));
      this._resize.observe(this);
    }
    this._render();
  }

  disconnectedCallback() {
    this._connected = false;
    if (this._resize) this._resize.disconnect();
    this._resize = null;
    if (this._timer) clearInterval(this._timer);
    this._timer = null;
    this._setTick(false);
    this._chartStop();
    this._scrubEnd();
    this._stopRepeat();
    this._endGesture();
    this._dragStop();
    this._recentStop(); // subscribed again with the next hass update
  }

  // Seconds of the device timer tick only while it runs and the card is shown.
  _setTick(on) {
    if (on && !this._tick && this._connected && typeof setInterval === "function") {
      this._tick = setInterval(() => this._render(), 1000);
    } else if (!on && this._tick) {
      clearInterval(this._tick);
      this._tick = null;
    }
  }

  getCardSize() {
    return 8;
  }

  getGridOptions() {
    return { columns: 12, min_columns: 6 };
  }

  // ---------------------------------------------------------- data

  _loc() {
    return localeOf(this._hass);
  }

  _ents() {
    const reg = this._hass && this._hass.entities;
    if (!this._entities || this._entitiesFrom !== reg) {
      this._entities = findEntities(this._hass, this._config);
      this._entitiesFrom = reg;
    }
    return this._entities;
  }

  _st(key) {
    const id = this._ents().ids[key];
    return id && this._hass ? this._hass.states[id] : undefined;
  }

  // Unit of an entity as HA reports it; HA unit system when missing.
  _unit(key, loc = this._loc()) {
    return unitOf(this._st(key), loc.unit);
  }

  // Units of the start form: target/low numbers and the oven number.
  _formUnits(loc = this._loc()) {
    return { unit: this._unit("number.target_temperature", loc), ovenUnit: this._unit("number.oven_temperature", loc) };
  }

  // Oven value that means "not set": the entity's minimum (fallback 0).
  _ovenClearValue() {
    const st = this._st("number.oven_temperature");
    const min = Number(st && st.attributes && st.attributes.min);
    return Number.isFinite(min) ? min : 0;
  }

  _target() {
    const { deviceId, ids } = this._ents();
    return deviceId ? { device_id: deviceId } : { entity_id: ids["sensor.temperature"] };
  }

  _sync() {
    const hass = this._hass;
    if (!hass) return;
    const { unit, ovenUnit } = this._formUnits();
    if (unit !== this._selUnit) {
      // Custom values are kept in the display unit: start over in the new one.
      const lim = LIMITS[unit];
      Object.assign(this._sel, { target: lim.def, low: lim.def - lim.gap, pre: 0 });
      this._selUnit = unit;
    }
    if (ovenUnit !== this._selOvenUnit) {
      Object.assign(this._sel, { oven: "", ovenBad: false });
      this._selOvenUnit = ovenUnit;
    }
    this._syncRecent();
    if (this._presetsConn !== hass.connection) {
      this._presetsConn = hass.connection;
      hass
        .callWS({ type: `${DOMAIN}/presets` })
        .then((p) => {
          this._presets = p;
          this._render();
        })
        .catch(() => {})
        .then(() => {
          this._presetsDone = true;
          this._armed = this._presetsDone && this._sessionDone;
        });
    }
    const start = this._st("sensor.cook_start");
    const startKey = known(start) ? start.state : null;
    if (startKey !== this._sessionKey) {
      this._sessionKey = startKey;
      this._session = null;
      this._sessionDone = !this._hass.callWS;
      // A new cook starts with its settings collapsed and unedited; the next
      // picker view starts without a chosen food.
      this._settingsOpen = false;
      if (startKey) Object.assign(this._sel, { food: null, doneness: null });
      this._ui.detail = false;
      this._edit = null;
      this._axisEnd = null;
      this._stalls = [];
      this._ovenRun = null;
      this._curve = [];
      this._curveKey = startKey;
      if (startKey) this._loadSession(startKey);
      // No cook (first view, a cook ended): the custom settings, which a
      // cook may just have changed.
      else if (this._hass.callWS) this._fetchSession(null);
    }
    if (this._entryId) this._syncRecent(); // also the retry after a rejected subscription
    const temp = this._st("sensor.temperature");
    if (startKey && temp && temp !== this._lastTempState) {
      const v = num(temp);
      const t = Date.parse(temp.last_updated || temp.last_changed || "");
      const last = this._curve[this._curve.length - 1];
      if (v !== null && Number.isFinite(t) && (!last || t > last[0])) this._curve.push([t, v]);
    }
    this._lastTempState = temp;
    const eta = this._st("sensor.cook_eta");
    if (startKey && eta && eta !== this._lastEtaState) this._followStall(eta);
    this._lastEtaState = eta;
    // Duration changed on the entity (our set_value or elsewhere): show it.
    const dur = num(this._st(TIMER_KEYS.duration));
    if (dur !== this._lastTimerDur) {
      if (this._lastTimerDur !== undefined) this._timerMin = null;
      this._lastTimerDur = dur;
    }
  }

  _fetchSession(startKey) {
    this._hass
      .callWS({ type: `${DOMAIN}/session`, ...this._target() })
      .then((res) => {
        if (res && res.entry_id) {
          this._entryId = res.entry_id;
          this._syncRecent();
        }
        // The last custom settings (deg C; integration store, per device).
        if (res && "custom" in res) {
          this._custom = res.custom || null;
          // No cook, "Eigene" already picked and nothing being edited (e.g.
          // the form of the last start, changed since by update_cook): the
          // stored settings again.
          const p = this._presets;
          if (startKey === null && p && this._sel.food === p.custom && !this._selEdited) {
            this._prefillCustom({ ...this._formUnits(), t: this._loc().t });
            this._render();
          }
        }
        if (this._sessionKey === startKey) {
          this._session = res && res.session;
          this._render();
          this._sessionDone = true;
          this._armed = this._presetsDone;
        }
      })
      .catch(() => {
        if (this._sessionKey === startKey) {
          this._sessionDone = true;
          this._armed = this._presetsDone;
        }
      });
  }

  // Recent starts: subscribed once per connection and config entry (the
  // integration sends the list at once and after each change); a connection
  // without subscribeMessage asks once.
  _syncRecent() {
    const hass = this._hass;
    const conn = hass && hass.connection;
    if (!conn || !this._entryId) return;
    if (this._recentKey && this._recentKey.conn === conn && this._recentKey.entry === this._entryId) return;
    if (Date.now() < this._recentRetryAt) return; // back-off after a rejection
    const last = this._recentLast;
    this._recentStop();
    const key = { conn, entry: this._entryId };
    this._recentKey = key;
    this._recentLast = key;
    // Never the list of another entry or connection; a retry for the same one
    // keeps what the card shows (the empty state) instead of flashing rows.
    if (!last || last.conn !== conn || last.entry !== this._entryId) this._recent = null;
    const msg = { type: `${DOMAIN}/recent`, entry_id: this._entryId };
    // Rejected (the entry is still setting up, an older backend): no list is
    // known, the empty state shows, and the next hass update after the
    // back-off asks again.
    const fail = () => {
      if (this._recentKey !== key) return;
      this._recentKey = null;
      this._recentFails += 1;
      this._recentRetryAt = Date.now() + Math.min(60000, 5000 * 2 ** (this._recentFails - 1));
      if (this._recent === null) this._recent = [];
      this._render();
    };
    const take = (res) => {
      if (this._recentKey !== key) return;
      this._recentFails = 0;
      this._recent = res && Array.isArray(res.recent) ? res.recent : [];
      this._render();
    };
    if (typeof conn.subscribeMessage === "function") {
      Promise.resolve(conn.subscribeMessage(take, { ...msg, subscribe: true })).then(
        (unsub) => {
          if (this._recentKey === key) this._recentUnsub = unsub;
          else if (typeof unsub === "function") unsub();
        },
        fail
      );
    } else if (hass.callWS) {
      hass.callWS(msg).then(take, fail);
    }
  }

  _recentStop() {
    const unsub = this._recentUnsub;
    this._recentUnsub = null;
    this._recentKey = null;
    if (typeof unsub === "function") {
      try {
        unsub();
      } catch (_err) {
        // The connection is gone already.
      }
    }
  }

  // Recent items the picker can take over (parsed with the presets).
  _recentItems() {
    return recentItems(this._recent, this._presets);
  }

  _loadSession(startKey) {
    const hass = this._hass;
    this._fetchSession(startKey);
    const tempId = this._ents().ids["sensor.temperature"];
    if (!tempId) return;
    // The curve and, for the stall band, the states of cook_eta.
    const etaId = this._ents().ids["sensor.cook_eta"];
    hass
      .callWS({
        type: "history/history_during_period",
        start_time: new Date(Date.parse(startKey)).toISOString(),
        entity_ids: etaId ? [tempId, etaId] : [tempId],
        minimal_response: true,
        no_attributes: true,
        significant_changes_only: false,
      })
      .then((res) => {
        if (this._curveKey !== startKey) return;
        const past = historyPoints(res && res[tempId]);
        const first = past.length ? past[past.length - 1][0] : -Infinity;
        this._curve = [...past, ...this._curve.filter((p) => p[0] > first)];
        if (etaId) {
          this._stalls = stallSpans(res && res[etaId]);
          const eta = this._st("sensor.cook_eta");
          if (eta) this._followStall(eta);
        }
        this._render();
      })
      .catch(() => {});
  }

  // The stall band follows the integration: a span opens when cook_eta enters
  // the state stall and closes when it leaves it (at the state's own time).
  _followStall(eta) {
    const at = Date.parse(eta.last_changed || eta.last_updated || "");
    const now = Number.isFinite(at) ? at : Date.now();
    const last = this._stalls[this._stalls.length - 1];
    const open = last && last[1] === null;
    if (eta.state === "stall") {
      if (!open) this._stalls = [...this._stalls, [now, null]];
    } else if (open) {
      this._stalls = [...this._stalls.slice(0, -1), [last[0], Math.max(last[0], now)]];
    }
  }

  // ---------------------------------------------------------- actions

  // Element with data-action on the event path (with data-repeat only: a stepper).
  _actionEl(ev, repeatOnly = false) {
    const path = ev && typeof ev.composedPath === "function" ? ev.composedPath() : [];
    const el = path.find((n) => n && n.dataset && n.dataset.action);
    return el && (!repeatOnly || el.dataset.repeat) ? el : null;
  }

  _onClick(ev) {
    const el = this._actionEl(ev);
    // The gesture ends with its click; the action below renders the update.
    if (this._gestureEnd) clearTimeout(this._gestureEnd);
    this._gestureEnd = null;
    this._gestureEl = null;
    this._listenWindow(false);
    this._stopRepeat();
    // Only the click that ends a repeating hold is dropped; a keyboard click
    // (detail 0) is never the tail of a press.
    const suppressed = el && el === this._suppressClick && !(ev && ev.detail === 0);
    this._suppressClick = null;
    // Steppers too take their first step here (a tap, or the keyboard): a
    // pan that starts on one ends in pointercancel and no click, so it
    // changes nothing.
    if (el && !el.disabled && !suppressed) this._onAction(el.dataset.action, el.dataset.value);
    if (this._html === null) this._render(); // parts skipped during the gesture
  }

  _onPointerDown(ev) {
    if (ev && ev.button !== undefined && ev.button !== 0) return;
    const el = this._actionEl(ev);
    if (this._gestureEnd) clearTimeout(this._gestureEnd);
    this._gestureEnd = null;
    this._gestureEl = el && !el.disabled ? el : null;
    this._suppressClick = null;
    this._stopRepeat();
    this._listenWindow(!!this._gestureEl);
    if (!el || el.disabled || !el.dataset.repeat) return;
    // Press-and-hold: pointerdown only arms the hold. Held for REPEAT_DELAY,
    // it steps and repeats; the click that follows is then dropped.
    const step = () => this._onAction(el.dataset.action, el.dataset.value);
    const r = { el, delay: null, interval: null, started: false };
    this._repeat = r;
    r.delay = setTimeout(() => {
      r.delay = null;
      if (this._repeat !== r) return;
      r.started = true;
      this._suppressClick = el;
      step();
      if (this._repeat === r) r.interval = setInterval(step, REPEAT_MS);
    }, REPEAT_DELAY);
  }

  // pointerup in the card or anywhere in the window (both may come).
  _onPointerUp() {
    this._stopRepeat();
    // Normally the click follows and ends the gesture; this is the fallback
    // when none comes (finger slid off the button, released outside).
    if (this._gestureEnd) clearTimeout(this._gestureEnd);
    this._gestureEnd = this._gestureEl ? setTimeout(() => this._endGesture(), 400) : null;
    if (!this._gestureEl) this._listenWindow(false);
  }

  _onPointerOut(ev) {
    const r = this._repeat;
    if (!r) return;
    const to = ev && ev.relatedTarget;
    if (to && typeof r.el.contains === "function" && r.el.contains(to)) return;
    const path = ev && typeof ev.composedPath === "function" ? ev.composedPath() : [];
    if (path.length && !path.includes(r.el)) return;
    this._stopRepeat();
  }

  _listenWindow(on) {
    if (on === this._windowOn) return;
    const w = typeof window !== "undefined" ? window : null;
    const fn = w && (on ? w.addEventListener : w.removeEventListener);
    if (typeof fn !== "function") return;
    this._windowOn = on;
    fn.call(w, "pointerup", this._windowUpBound, true);
    fn.call(w, "pointercancel", this._windowCancelBound, true);
    // Not capturing: only the window itself losing focus, not an element's blur.
    fn.call(w, "blur", this._windowCancelBound, false);
  }

  _stopRepeat() {
    const r = this._repeat;
    if (!r) return;
    this._repeat = null;
    if (r.delay) clearTimeout(r.delay);
    if (r.interval) clearInterval(r.interval);
  }

  // pointercancel (a pan took over), window blur, the fallback after a
  // release without click, disconnect: nothing pressed any more.
  _endGesture() {
    this._stopRepeat();
    this._suppressClick = null;
    this._listenWindow(false);
    if (this._gestureEnd) clearTimeout(this._gestureEnd);
    this._gestureEnd = null;
    if (!this._gestureEl) return;
    this._gestureEl = null;
    if (this._html === null) this._render(); // catch up on skipped parts
  }

  // ---- temperature bar: a tap sets the nearest handle, a drag moves it
  // (whole degrees). The gesture runs on window listeners and the bar's
  // rectangle taken at the start, so a re-render of the bar cannot end it.

  _trackDown(ev) {
    if (!ev || (ev.pointerType === "mouse" && ev.button !== undefined && ev.button !== 0)) return;
    const path = typeof ev.composedPath === "function" ? ev.composedPath() : [];
    const el = path.find((n) => n && n.dataset && n.dataset.track !== undefined);
    if (!el || typeof el.getBoundingClientRect !== "function") return;
    const r = el.getBoundingClientRect();
    if (!(r.width > 0) || !Number.isFinite(ev.clientX)) return;
    const prefix = el.dataset.track;
    const lim = LIMITS[this._formUnits().unit];
    const handle = trackNearest(trackHandles(prefix ? this._editSel() : this._sel), trackValue(ev.clientX, r, lim));
    if (!handle) return;
    this._dragStop();
    this._drag = { prefix, id: handle.id, rect: { left: r.left, width: r.width }, pid: ev.pointerId };
    if (typeof globalThis.addEventListener === "function") {
      globalThis.addEventListener("pointermove", this._dragMoveBound);
      globalThis.addEventListener("pointerup", this._dragEndBound);
      globalThis.addEventListener("pointercancel", this._dragEndBound);
    }
    this._trackApply(ev.clientX);
  }

  _dragMove(ev) {
    const d = this._drag;
    if (!d || (d.pid !== undefined && ev.pointerId !== undefined && ev.pointerId !== d.pid)) return;
    this._trackApply(ev.clientX);
  }

  _dragEnd(ev) {
    const d = this._drag;
    if (!d || (d.pid !== undefined && ev && ev.pointerId !== undefined && ev.pointerId !== d.pid)) return;
    this._dragStop();
    if (this._html === null) this._render(); // parts skipped during the drag
  }

  _dragStop() {
    if (typeof globalThis.removeEventListener === "function") {
      globalThis.removeEventListener("pointermove", this._dragMoveBound);
      globalThis.removeEventListener("pointerup", this._dragEndBound);
      globalThis.removeEventListener("pointercancel", this._dragEndBound);
    }
    this._drag = null;
  }

  _trackApply(clientX) {
    const d = this._drag;
    if (!d || !Number.isFinite(clientX)) return;
    const lim = LIMITS[this._formUnits().unit];
    const v = trackValue(clientX, d.rect, lim);
    this._mutate(!!d.prefix, (sel) => trackSet(sel, d.id, v, lim));
    this._render();
  }

  _onField(ev, kind) {
    const el = ev.target;
    if (!el || !el.dataset || !el.dataset.field) return;
    if (el.dataset.field === "search-head" || el.dataset.field === "search-row") {
      if (kind === "input") this._onAction("search", el.value);
    }
  }

  _onAction(action, value, bad = false, el = null) {
    const sel = this._sel;
    const ui = this._ui;
    const p = this._presets;
    const units = { ...this._formUnits(), t: this._loc().t };
    const lim = LIMITS[units.unit];
    switch (action) {
      case "food": {
        // A food of the picker (never Custom: that is a category).
        if (p && value === p.custom) {
          this._pickCat("custom", units);
          break;
        }
        if (!foodAt(p, String(value))) break;
        sel.food = String(value);
        sel.doneness = initialDoneness(foodAt(p, sel.food));
        ui.detail = true;
        if (ui.cat === "custom") ui.cat = ui.prevCat;
        break;
      }
      case "doneness":
        // Remembered only when a cook is started with it (_start).
        sel.doneness = String(value);
        break;
      case "cat":
        this._pickCat(String(value), units);
        break;
      case "recent":
        this._takeRecent(Number(value), units);
        break;
      case "search-open":
        ui.searchOpen = true;
        this._focusSearch = "search-head";
        break;
      case "search-close":
        ui.searchOpen = false;
        ui.query = "";
        break;
      case "search-clear":
        ui.query = "";
        this._focusSearch = "search-row";
        break;
      case "search":
        ui.query = String(value ?? "");
        ui.detail = false;
        break;
      case "back":
        ui.detail = false;
        if (ui.cat === "custom") ui.cat = ui.prevCat;
        break;
      case "oven-toggle":
        sel.oven = sel.oven ? "" : String(this._ovenDefault(units));
        break;
      case "oven-step": {
        const o = LIMITS[units.ovenUnit];
        const from = Number(sel.oven) || this._ovenDefault(units);
        sel.oven = String(Math.min(o.ovenMax, Math.max(o.ovenMin, from + Number(value))));
        this._say = `${units.t.oven} ${sel.oven}${NB}${units.ovenUnit}`;
        break;
      }
      case "target":
      case "mode":
      case "low":
      case "pre":
      case "pre-toggle":
      case "edit-target":
      case "edit-mode":
      case "edit-low":
      case "edit-pre":
      case "edit-pre-toggle": {
        // The start form's values, or (edit-) a copy of the running values:
        // the first change takes the copy and keeps the running values as
        // the base Apply compares with, so a change made elsewhere meanwhile
        // is not reverted; renders show the copy, never wipe it.
        const edit = action.startsWith("edit-");
        this._mutate(edit, (v) => this._adjust(v, edit ? action.slice(5) : action, value, units, lim));
        break;
      }
      case "settings-toggle":
        // Opened: the running values again (an unsent edit is dropped).
        this._settingsOpen = !this._settingsOpen;
        this._edit = null;
        break;
      case "edit-apply":
        return this._applySettings();
      case "timer-toggle":
        this._timerOpen = !this._timerOpen;
        break;
      case "timer-dur": {
        const { min, max } = this._timerLimits();
        const base = this._timerMinutes() ?? min;
        this._timerMin = Math.min(max, Math.max(min, base + Number(value)));
        this._say = `${units.t.duration} ${this._timerMin}${NB}min`;
        break;
      }
      case "timer-countdown":
        return this._startTimer(true);
      case "timer-count-up":
        return this._startTimer(false);
      case "timer-reset": {
        const id = this._ents().ids[TIMER_KEYS.reset];
        return id ? this._call("button", "press", { entity_id: id }) : undefined;
      }
      case "oven-run-toggle": {
        // Running cook: on = the default value, off = not set.
        const now = this._ovenRunValue();
        return this._ovenRunSet(now === null ? Math.round(this._ovenDefault(units)) : 0, units);
      }
      case "oven-run-step": {
        const o = LIMITS[units.ovenUnit];
        const from = this._ovenRunValue() ?? Math.round(this._ovenDefault(units));
        const next = Math.min(o.ovenMax, Math.max(o.ovenMin, from + Number(value)));
        this._say = `${units.t.oven} ${next}${NB}${units.ovenUnit}`;
        return this._ovenRunSet(next, units);
      }
      case "start":
        return this._start();
      case "finish":
        return this._call(DOMAIN, "finish_cook", {}, this._target());
      case "mute": {
        const mute = this._ents().ids["button.mute_alarm"];
        if (mute) return this._call("button", "press", { entity_id: mute });
        return undefined;
      }
      default:
        return undefined;
    }
    this._render();
    return undefined;
  }

  // The start form's custom values from the stored settings (deg C, from
  // the integration), in the display units; the defaults without them.
  _prefillCustom(units) {
    this._applyCustom(this._custom, units);
  }

  // Custom values c (deg C: mode, target, low, pre_alarm, oven_temperature)
  // into the start form, in the display units; the defaults for none. The
  // pre-alarm only in target mode.
  _applyCustom(c, units) {
    this._selEdited = false;
    const lim = LIMITS[units.unit];
    const sel = this._sel;
    const show = (v) => (v === null || v === undefined ? null : Math.round(units.unit === "°F" ? cToF(v) : v));
    if (!c || !["target", "range", "low"].includes(c.mode)) {
      Object.assign(sel, { mode: "target", target: lim.def, low: lim.def - lim.gap, pre: 0, oven: "", ovenBad: false });
      return;
    }
    const target = Math.min(lim.max, Math.max(lim.min, show(c.target) ?? lim.def));
    let low = show(c.low) ?? target - lim.gap;
    if (c.mode === "range" && low >= target) low = target - 1;
    const oven = c.oven_temperature ? Math.round(units.ovenUnit === "°F" ? cToF(c.oven_temperature) : c.oven_temperature) : "";
    Object.assign(sel, {
      mode: c.mode,
      target,
      low: Math.min(lim.max, Math.max(lim.min, low)),
      pre: c.mode === "target" && c.pre_alarm > 0 ? preFromC(c.pre_alarm, units.unit) : 0,
      oven: String(oven),
      ovenBad: false,
    });
    fixPre(sel, lim);
    delete sel.lowOn;
  }

  // Category of the picker ("recent", a group id or "custom"). Custom picks
  // the custom values: the stored ones unless Custom is already the choice
  // (values being edited stay).
  _pickCat(cat, units) {
    const ui = this._ui;
    const p = this._presets;
    if (cat !== "recent" && cat !== "custom" && !groupsOf(p).some((g) => g.id === cat)) return;
    if (cat === "custom") {
      if (!p) return;
      if (ui.cat !== "custom") ui.prevCat = ui.cat;
      if (this._sel.food !== p.custom) {
        this._prefillCustom(units);
        this._sel.food = p.custom;
        this._sel.doneness = null;
      }
    }
    ui.cat = cat;
    ui.query = "";
    ui.detail = false;
  }

  // A recent start into the picker: food, doneness or the custom values,
  // and the oven. Starting stays a tap of its own.
  _takeRecent(index, units) {
    const item = this._recentItems()[index];
    const sel = this._sel;
    if (!item) return;
    const ovenShown = item.oven === null ? "" : String(Math.round(units.ovenUnit === "°F" ? cToF(item.oven) : item.oven));
    if (item.custom) {
      this._applyCustom({ ...item.custom, pre_alarm: item.custom.pre, oven_temperature: item.oven }, units);
      sel.food = item.food.key;
      sel.doneness = null;
    } else {
      sel.food = item.food.key;
      sel.doneness = item.doneness;
      sel.oven = ovenShown;
    }
    this._selEdited = true;
    this._ui.detail = true;
    if (this._ui.cat === "custom") this._ui.cat = this._ui.prevCat;
  }

  // Oven value when the oven is switched on: the oven of the newest recent
  // start that had one, else 160 deg C (display unit).
  _ovenDefault(units) {
    const o = LIMITS[units.ovenUnit];
    const last = this._recentItems().find((i) => i.oven !== null);
    const v = last ? Math.round(units.ovenUnit === "°F" ? cToF(last.oven) : last.oven) : o.ovenDef;
    return Math.min(o.ovenMax, Math.max(o.ovenMin, v));
  }

  // Changes the start form's custom values (edit false) or the copy of the
  // running values (edit true; taken with the first change, see _onAction).
  _mutate(edit, fn) {
    if (edit) {
      if (!this._edit) this._editBase = this._runningSettings();
      const copy = this._edit || { ...this._editBase };
      fn(copy);
      this._edit = copy;
      this._editVer++;
    } else {
      fn(this._sel);
      this._selEdited = true;
    }
  }

  // Stepper and mode changes of the custom values (start form or running
  // settings): target above the lower limit in range mode, lower limit
  // below the target unless it is alone, pre-alarm 1..target - 1 (a target
  // change pulls it along).
  _adjust(sel, action, value, units, lim) {
    if (action === "target") {
      const range = customMode(sel) === "range";
      const min = range ? sel.low + 1 : lim.min;
      sel.target = Math.min(lim.max, Math.max(min, sel.target + Number(value)));
      fixPre(sel, lim);
      this._say = `${range ? units.t.high : units.t.target} ${sel.target}${NB}${units.unit}`;
    } else if (action === "mode") {
      const from = customMode(sel);
      if (!["target", "range", "low"].includes(value) || value === from) return;
      if (from === "target") sel.low = Math.max(lim.min, sel.target - lim.gap);
      if (value === "range" && sel.low >= sel.target) sel.target = Math.min(lim.max, sel.low + 1);
      if (value === "range" && sel.low >= sel.target) sel.low = sel.target - 1;
      sel.mode = value;
      fixPre(sel, lim);
      delete sel.lowOn;
    } else if (action === "low") {
      const max = customMode(sel) === "low" ? lim.max : sel.target - 1;
      sel.low = Math.min(max, Math.max(lim.min, sel.low + Number(value)));
      this._say = `${units.t.low} ${sel.low}${NB}${units.unit}`;
    } else if (action === "pre") {
      const max = Math.min(lim.preMax, sel.target - 1);
      if (!sel.pre || max < lim.preMin) return;
      sel.pre = stepPre(sel.pre, Number(value), lim, max);
      this._say = `${units.t.preAlarm} ${sel.pre}${NB}${units.unit}`;
    } else if (action === "pre-toggle") {
      // Locked outside the Target mode (the switch is disabled there too).
      if (customMode(sel) !== "target") return;
      if (sel.pre) sel.pre = 0;
      else if (sel.target - 1 >= lim.preMin) sel.pre = snapPre(lim.preDef, lim, Math.min(lim.preMax, sel.target - 1));
    }
  }

  // update_cook with the changed settings. On success the section closes
  // and "Applied" is announced, unless it was edited again while the call
  // ran (that edit stays); the session is re-read (its pre-alarm).
  async _applySettings() {
    const edit = this._edit;
    if (!edit) return;
    const { unit } = this._formUnits();
    const data = updatePayload(edit, unit, this._editBase);
    if (!Object.keys(data).length) return;
    const ver = this._editVer;
    const ok = await this._call(DOMAIN, "update_cook", data, this._target());
    if (ok && this._editVer === ver) {
      this._edit = null;
      this._settingsOpen = false;
      this._say = this._loc().t.applied;
    }
    if (ok && this._sessionKey) this._fetchSession(this._sessionKey);
    this._render();
  }

  async _start() {
    const { unit, ovenUnit } = this._formUnits();
    const data = startPayload(this._sel, this._presets, unit, ovenUnit);
    if (!data) return;
    if (data.doneness_level !== undefined) storeDoneness(data.food, data.doneness_level);
    // Started: the form is no edit any more (the stored custom settings
    // are taken again when they change, e.g. by update_cook).
    if (await this._call(DOMAIN, "start_cook", data, this._target())) this._selEdited = false;
  }

  // Timer duration limits (minutes) of the number entity.
  _timerLimits() {
    const a = (this._st(TIMER_KEYS.duration) || {}).attributes || {};
    const min = Number.isFinite(Number(a.min)) ? Number(a.min) : 1;
    const max = Number.isFinite(Number(a.max)) ? Number(a.max) : 1439;
    return { min, max };
  }

  // Duration shown and used for a start: picked in the card, else the entity's.
  _timerMinutes() {
    if (this._timerMin !== null) return this._timerMin;
    const v = num(this._st(TIMER_KEYS.duration));
    return v === null ? null : Math.round(v);
  }

  // Sets the picked duration first (if it differs), then presses the button.
  async _startTimer(countdown) {
    const ids = this._ents().ids;
    const button = ids[countdown ? TIMER_KEYS.countdown : TIMER_KEYS.countUp];
    if (!button) return;
    const want = this._timerMinutes();
    const have = num(this._st(TIMER_KEYS.duration));
    if (ids[TIMER_KEYS.duration] && want !== null && want !== have) {
      const ok = await this._call("number", "set_value", { entity_id: ids[TIMER_KEYS.duration], value: want });
      if (!ok) return;
    }
    await this._call("button", "press", { entity_id: button });
  }

  // The running cook's oven value as shown now (entity unit): the one just
  // sent, else the entity's; null = not set.
  _ovenRunValue() {
    const want = this._ovenRun;
    if (want && Date.now() < want.until) return want.value > this._ovenClearValue() ? want.value : null;
    const v = num(this._st("number.oven_temperature"));
    return v !== null && v > this._ovenClearValue() ? Math.round(v) : null;
  }

  // Sends the oven value (entity unit, 0 = clear). The value shows at once and
  // until the entity has it; a failed call drops it.
  async _ovenRunSet(value, units) {
    const id = this._ents().ids["number.oven_temperature"];
    if (!id) return;
    // Clear = the entity's minimum (0 deg C is 32 deg F; HA rejects 0 in deg F).
    const v = value === 0 ? this._ovenClearValue() : value;
    this._ovenRun = { value: v, until: Date.now() + 5000 };
    this._render();
    const ok = await this._call("number", "set_value", { entity_id: id, value: v });
    if (!ok && this._ovenRun && this._ovenRun.value === v) {
      this._ovenRun = null;
      this._render();
    }
  }

  // Calls run one after the other; a later tap is queued, never dropped.
  // Only an identical call that is still pending is ignored (double tap).
  _call(domain, service, data, target) {
    if (!this._hass) return Promise.resolve();
    const key = JSON.stringify([domain, service, data, target || null]);
    // Double tap: the pending call's own promise (not the queue tail, which
    // may be a later, different call).
    if (this._pending.has(key)) return this._pending.get(key);
    this._busy++;
    this._error = "";
    // Resolves true when the service call succeeded. Queued before anything
    // can throw, and the counters are restored whatever happens.
    const run = async () => {
      try {
        await this._hass.callService(domain, service, data, target);
        return true;
      } catch (err) {
        this._error = (err && (err.message || err.code)) || this._loc().t.failed;
        return false;
      } finally {
        this._pending.delete(key);
        this._busy = Math.max(0, this._busy - 1);
        this._render();
      }
    };
    const promise = this._queue.then(run, run);
    this._pending.set(key, promise);
    this._queue = promise;
    this._render();
    return promise;
  }

  // ---------------------------------------------------------- render

  _build() {
    const b = partBuilder();
    const frame = `<style>${STYLE}</style>${this._hass ? this._cardHtml(b.part) : "<ha-card></ha-card>"}`;
    return b.assemble(frame);
  }

  _buildHtml() {
    return this._build().html;
  }

  // Never re-entrant and never throws: a render requested during a render
  // runs right after it; after an error the next render rebuilds everything.
  _render() {
    if (this._rendering) {
      this._renderAgain = true;
      return;
    }
    this._rendering = true;
    try {
      this._renderNow();
    } catch (err) {
      this._html = null;
      this._frame = null;
      if (typeof console !== "undefined" && console.warn) console.warn("inkbird-cook-card: render failed", err);
    } finally {
      this._rendering = false;
    }
    if (this._renderAgain) {
      this._renderAgain = false;
      queueMicrotask(() => this._render());
    }
  }

  _renderNow() {
    const root = this.shadowRoot;
    if (!root) return;
    this._renderDom(root);
    this._applyView(root);
    this._chartAnimate(root);
    this._scrubApply();
    this._measureChart(root);
    // Live region: frame-level node, never inside a replaced part; its text
    // is set here, not in the markup (a change does not rebuild anything).
    const live = typeof root.querySelector === "function" ? root.querySelector("[data-live]") : null;
    if (live && live.textContent !== this._say) live.textContent = this._say;
  }

  // The picker's view for a narrow card (set on the element, not part of the
  // markup: a view change rebuilds nothing), and the search field's focus
  // after the search was opened.
  _applyView(root) {
    if (typeof root.querySelector !== "function") return;
    const idle = root.querySelector(".idle");
    if (idle && typeof idle.setAttribute === "function") {
      const view = this._view();
      if (idle.getAttribute("data-view") !== view) idle.setAttribute("data-view", view);
    }
    if (this._focusSearch) {
      const field = this._focusSearch;
      this._focusSearch = null;
      const el = root.querySelector(`[data-field="${field}"]`);
      if (el && typeof el.focus === "function") el.focus({ preventScroll: true });
    }
  }

  // The part blends of _settle wait until the first data is in (presets and,
  // for a running cook, the session): what arrives late is part of the load.
  _renderDom(root) {
    try {
      this._renderDomNow(root);
    } finally {
      this._armed = this._presetsDone && this._sessionDone;
    }
  }

  _renderDomNow(root) {
    const { frame, parts, html } = this._build();
    this._setTick(this._timerTicking);
    this._scrubDeferred = false;
    if (html === this._html) return;
    const focused = root.activeElement || null;
    const active = focused && focused.tagName === "INPUT" ? focused : null;
    // While a pointer is down: neither the pressed nor the focused button is
    // replaced (Chromium focuses a button on press), so the click lands.
    const keep = [active];
    if (this._gestureEl) keep.push(this._gestureEl, focused);
    if (frame === this._frame && typeof root.querySelector === "function") {
      // Same structure: replace only the changed parts, keep the focused one.
      let ok = true;
      let skipped = false;
      for (const [key, markup] of Object.entries(parts)) {
        if (markup === this._parts[key]) continue;
        const el = root.querySelector(`ib-part[data-part="${key}"]`);
        if (!el) {
          ok = false;
          break;
        }
        if (keep.some((n) => n && el.contains(n))) {
          skipped = true; // updated on the next render after focus / gesture ends
          continue;
        }
        // Scrubbing: values still update in place (the finger stays on its
        // node); a structure change waits until the finger is up. The
        // chart then keeps the model that is drawn (_chartAnimate), so the
        // marks match the DOM. A mouse has no implicit capture and may rest
        // on the chart for good: its structure changes apply at once.
        if (this._scrub && this._scrub.el && el.contains(this._scrub.el)) {
          if (morphPart(el, markup)) this._parts[key] = markup;
          else if (this._scrub.type === "mouse") {
            el.innerHTML = markup;
            this._parts[key] = markup;
            const chart = typeof el.querySelector === "function" ? el.querySelector(".chart") : null;
            if (chart) this._scrub.el = chart;
          } else {
            skipped = true;
            this._scrubDeferred = true;
          }
          continue;
        }
        // Same structure: values updated in place (text, attributes), the
        // nodes stay - replacing them above the viewport moved the page on
        // WebKit (no scroll anchoring). Else replaced.
        if (!morphPart(el, markup)) {
          el.innerHTML = markup;
          this._settle(key, el);
        }
        this._parts[key] = markup;
      }
      if (ok) {
        this._html = skipped ? null : html;
        return;
      }
    }
    root.innerHTML = html;
    this._html = html;
    this._frame = frame;
    this._parts = { ...parts };
    // Structure changed under a focused field: put the same node back.
    const field = active && active.dataset && active.dataset.field;
    if (field && typeof root.querySelector === "function") {
      const fresh = root.querySelector(`[data-field="${field}"]`);
      if (fresh && typeof fresh.replaceWith === "function") {
        fresh.replaceWith(active);
        if (typeof active.focus === "function") active.focus({ preventScroll: true });
      }
    }
  }

  // A part whose structure changed in place (a state change: the finish time
  // becomes "done", the goal line appears) blends in; the check mark of "done"
  // draws itself. Not on the first load, after unknown, with reduced motion.
  _settle(key, el) {
    if (!this._armed || !["eta", "what", "progress"].includes(key) || !motionOk() || typeof el.querySelector !== "function") return;
    for (const child of el.children || []) {
      if (typeof child.animate === "function") child.animate([{ opacity: 0 }, { opacity: 1 }], { duration: FADE_IN_MS, easing: EASE_OUT });
    }
    const chk = el.querySelector(".chk");
    if (chk) chk.classList.add("draw");
  }

  _cardHtml(part) {
    const loc = this._loc();
    const temp = this._st("sensor.temperature");
    const online = known(temp) || (temp && temp.state === "unknown");
    const running = known(this._st("sensor.cook_start"));
    let body = "";
    this._timerTicking = false;
    this._chartNext = null; // set by _chartHtml when the chart is shown
    if (running) body = this._runningHtml(temp, part, loc, online);
    else if (!online) body = "";
    else body = `${this._idleHtml(part, loc)}${this._timerHtml(part, loc, true)}`;
    // A running cook has its head inside the left column (the curve takes the
    // right one over its full height); else the head tops the card.
    const head = running ? "" : this._headHtml(part, temp, online, loc, online);
    return `<ha-card lang="${loc.lang}" class="${online ? "on" : "off"}"${clock(new Date(2000, 0, 1, 23, 59), loc).length > 5 ? " data-clock12" : ""}>${head}${body}<div class="sr" aria-live="polite" data-live></div></ha-card>`;
  }

  _errorHtml() {
    return this._error ? `<div class="error" role="alert">${esc(this._error)}</div>` : "";
  }

  // idle: the picker is shown (the search sits in the head then).
  // The search is a part of its own: the part with the focused field is never
  // replaced while typing, the temperature, connection and batteries still are.
  _headHtml(part, temp, online, loc, idle = false, foodKey = null) {
    const { t } = loc;
    const unit = unitOf(temp, loc.unit);
    const probe = num(this._st("sensor.probe_battery"));
    const station = num(this._st("sensor.station_battery"));
    const bats = online
      ? `<div class="bats"><span>${t.probe} ${fmt(probe, 0, loc)} %</span><span>${t.station} ${fmt(station, 0, loc)} %</span></div>`
      : "";
    // Offline: an empty block of the value's size, never the last value.
    const shown = online ? fmt(num(temp), 1, loc) : "00,0";
    const tempHtml = `<div class="temp"><span class="value">${rollHtml(shown, online ? "" : ' aria-hidden="true"')}<span class="ph" aria-hidden="true"></span></span><span class="unit">${unit}</span></div>`;
    const metaHtml = `<div class="meta"><span class="conn"><span class="dot"></span><span class="txt">${online ? t.connected : t.disconnected}</span></span>${bats}</div>`;
    const searchHtml = idle && this._presets ? this._searchHeadHtml(loc) : "";
    // The food's icon before the temperature while a cook runs (no surface).
    const lead = foodKey && FOOD_ICONS[foodKey] ? `<span class="hicon">${foodIcon(foodKey)}</span>` : "";
    return `<div class="head">${lead ? part("head-icon", lead) : ""}${part("head-temp", tempHtml)}${part("head-search", searchHtml)}${part("head-meta", metaHtml)}</div>`;
  }

  _name(item) {
    if (!item) return "";
    return this._loc().lang === "de" ? item.name : item.name_en || item.name;
  }

  // Short name of a food: its own short name when the presets have one
  // (short_name / short_name_en), else the name without a bracketed part.
  _shortName(food) {
    if (!food) return "";
    const own = this._loc().lang === "de" ? food.short : food.short_en || food.short;
    return own || shortName(this._name(food));
  }

  // Name of a food state: a food of the list, or one the list does not offer
  // any more (ribs, shellfish: readable only).
  _foodName(key) {
    const p = this._presets;
    return this._name(p && (foodAt(p, key) || (p.legacy_foods || []).find((f) => f.key === key)));
  }

  // Name of a doneness level (key) in the card's language.
  _levelName(key) {
    const p = this._presets;
    const d = p && p.doneness.find((x) => x.key === key);
    return d ? shortName(this._name(d)) : "";
  }

  _donenessName(key) {
    const p = this._presets;
    return this._name(p && p.doneness.find((x) => x.key === key));
  }

  // Stepper −5 −1 value +1 +5; the buttons are static markup (held for
  // auto-repeat), only the value is a part. label: for the aria-labels.
  _stepperHtml(part, action, label, value, unit) {
    const btn = (d) => {
      const sign = d < 0 ? "−" : "+";
      const text = `${sign}${Math.abs(d)}`;
      return `<button class="step${Math.abs(d) > 1 ? " big" : ""}" data-action="${action}" data-value="${d}" data-repeat="1" aria-label="${esc(`${label} ${text} ${unit}`)}">${text}</button>`;
    };
    return `<div class="stepper" role="group" aria-label="${esc(label)}">${btn(-5)}${btn(-1)}${part(`${action}-val`, `<span class="val">${esc(value)}</span>`)}${btn(1)}${btn(5)}</div>`;
  }

  // ---- picker

  // Temperature range text of a food: "74 °C" or "43–71 °C · 6 doneness levels".
  _tempSub(food, unit, t) {
    const temps = foodTemps(food, unit);
    if (!temps.length) return "";
    if (temps.length === 1) return `${temps[0]}${NB}${unit}`;
    return `${temps[0]}–${temps[temps.length - 1]}${NB}${unit} · ${t.levels.replace("{n}", temps.length)}`;
  }

  _groupName(group) {
    return this._loc().lang === "de" ? group.name : group.name_en || group.name;
  }

  _idleHtml(part, loc) {
    const p = this._presets;
    // Presets not there yet: an empty block of the picker's height.
    if (!p) return '<div class="idle-ph" aria-hidden="true"></div>';
    const { t } = loc;
    const sel = this._sel;
    const custom = sel.food === p.custom;
    const editor = this._ui.cat === "custom" && custom && searchKey(this._ui.query) === "";
    const main = editor ? this._customMainHtml(part, loc) : part("main", this._mainHtml(loc));
    let detail;
    if (sel.food === null) detail = `<div class="empty"><b>${esc(t.noFood)}</b><span>${esc(t.noFoodHint)}</span></div>`;
    else if (custom) detail = this._customAsideHtml(part, loc);
    else detail = this._foodAsideHtml(part, loc);
    return `<div class="idle">
      <button class="backbtn" data-action="back">${icon("back")}<span>${esc(t.back)}</span></button>
      ${this._searchRowHtml(part, loc)}
      <nav class="rail" aria-label="${esc(t.categories)}">${part("rail", this._railHtml(loc))}</nav>
      <section class="main">${main}</section>
      <div class="side"><div class="detail">${detail}</div>${part("start", this._startHtml(loc))}${part("error", this._errorHtml())}</div>
    </div>`;
  }

  // Which part of the picker a narrow card shows: the list, the detail of
  // the chosen food, or the custom values. A wide card shows all of it.
  _view() {
    const p = this._presets;
    const sel = this._sel;
    if (!p) return "list";
    const custom = sel.food === p.custom;
    if (searchKey(this._ui.query) !== "") return "list";
    if (this._ui.cat === "custom" && custom) return "custom";
    return sel.food !== null && this._ui.detail ? "detail" : "list";
  }

  _searchHeadHtml(loc) {
    const { t } = loc;
    const ui = this._ui;
    if (!ui.searchOpen) {
      return `<span class="shead"><button class="lupe" data-action="search-open" aria-label="${esc(t.search)}">${icon("search")}</button></span>`;
    }
    return `<span class="shead"><span class="sbox">${icon("search")}<input type="search" data-field="search-head" value="${esc(ui.query)}" placeholder="${esc(t.search)}" aria-label="${esc(t.search)}" autocomplete="off"><button class="sx" data-action="search-close" aria-label="${esc(t.searchClose)}">${icon("close")}</button></span></span>`;
  }

  // The narrow search row: the field and the clear button are parts of
  // their own (the part with the focused field is never replaced while typing).
  _searchRowHtml(part, loc) {
    const { t } = loc;
    const q = this._ui.query;
    const field = `<input type="search" data-field="search-row" value="${esc(q)}" placeholder="${esc(t.search)}" aria-label="${esc(t.search)}" autocomplete="off">`;
    const clear = q ? `<button class="sx" data-action="search-clear" aria-label="${esc(t.searchClear)}">${icon("close")}</button>` : "";
    return `<div class="srow">${icon("search")}${part("srow-field", field)}${part("srow-clear", clear)}</div>`;
  }

  _railHtml(loc) {
    const { t } = loc;
    const p = this._presets;
    const ui = this._ui;
    const searching = searchKey(ui.query) !== "";
    const btn = (cat, ic, body) => {
      const on = !searching && ui.cat === cat;
      return `<button class="rbtn${on ? " sel" : ""}" data-action="cat" data-value="${cat}" aria-pressed="${on}">${icon(ic)}${body}</button>`;
    };
    const groups = groupsOf(p).map((g) => btn(g.id, g.icon, `<span class="rl">${esc(this._groupName(g))}</span><span class="rc">${g.foods.length}</span>`)).join("");
    return `${btn("recent", "clock", `<span class="rl">${esc(t.recent)}</span>`)}<div class="rdiv"></div>${groups}<div class="rdiv"></div>${btn("custom", "thermo", `<span class="rl"><span class="long">${esc(t.customTemp)}</span><span class="short">${esc(t.customShort)}</span></span>`)}`;
  }

  // A food tile (group list, search hit).
  _tileHtml(food, sub) {
    const on = food.key === this._sel.food;
    return `<button class="ftile${on ? " sel" : ""}" data-action="food" data-value="${food.key}" aria-pressed="${on}">${foodIcon(food.key)}<span class="tt"><span class="tn">${esc(this._name(food))}</span><span class="ts">${esc(sub)}</span></span></button>`;
  }

  _mainHtml(loc) {
    const { t } = loc;
    const p = this._presets;
    const ui = this._ui;
    const { unit } = this._formUnits(loc);
    if (searchKey(ui.query) !== "") {
      const hits = searchFoods(p, ui.query, loc.lang);
      const title = t.hitsFor.replace("{q}", ui.query.trim());
      const count = hits.length === 1 ? t.hitCount1 : t.hitCountN.replace("{n}", hits.length);
      const tiles = hits
        .map((h) => {
          const parts = [this._groupName(h.group), this._tempSub(h.food, unit, t)];
          if (h.via) parts.push(t.foundAs.replace("{a}", h.via));
          return this._tileHtml(h.food, parts.join(" · "));
        })
        .join("");
      const none = hits.length ? "" : `<p class="note">${esc(t.noHits)} <button class="linkbtn" data-action="cat" data-value="custom">${esc(t.customTemp)}</button>.</p>`;
      return `<div><h2>${esc(title)}</h2><p class="sub">${esc(count)}</p></div><div class="tiles">${tiles}</div>${none}`;
    }
    if (ui.cat === "recent") return this._recentHtml(loc);
    const groups = groupsOf(p);
    const group = groups.find((g) => g.id === ui.cat) || groups[0];
    if (!group) return "";
    const tiles = group.foods.map((f) => this._tileHtml(f, this._tempSub(f, unit, t))).join("");
    return `<div><h2>${esc(this._groupName(group))}</h2></div><div class="tiles">${tiles}</div>`;
  }

  // Display-unit values of a custom recent item (deg C in the item).
  _recentShown(item, units) {
    const show = (v) => (v === null || v === undefined ? null : Math.round(units.unit === "°F" ? cToF(v) : v));
    const c = item.custom;
    return {
      mode: c ? c.mode : null,
      target: c ? show(c.target) : null,
      low: c ? show(c.low) : null,
      pre: c && c.mode === "target" && c.pre > 0 ? preFromC(c.pre, units.unit) : 0,
      oven: item.oven === null ? "" : String(Math.round(units.ovenUnit === "°F" ? cToF(item.oven) : item.oven)),
    };
  }

  // Mode text of custom values (display unit): "Target 60 °C".
  _modeText(c, unit, t) {
    const u = (v) => `${v}${NB}${unit}`;
    if (c.mode === "range") return `${t.range} ${c.low}–${c.target}${NB}${unit}`;
    if (c.mode === "low") return t.fromTemp.replace("{v}", u(c.low));
    return `${t.target} ${u(c.target)}`;
  }

  _recentHtml(loc) {
    const { t } = loc;
    const p = this._presets;
    const units = this._formUnits(loc);
    const head = `<div><h2>${esc(t.recentTitle)}</h2><p class="sub">${esc(t.recentHint)}</p></div>`;
    // No answer yet: empty rows of the list's height, never an old list.
    if (this._recent === null) return `${head}<div class="rlist" aria-hidden="true">${'<div class="rph"></div>'.repeat(RECENT_MAX)}</div>`;
    const items = this._recentItems();
    if (!items.length) return `${head}<p class="note">${esc(t.recentEmpty)}</p>`;
    const sel = this._sel;
    const rows = items
      .map((it, i) => {
        const shown = this._recentShown(it, units);
        const oven = shown.oven ? t.ovenAt.replace("{v}", `${shown.oven}${NB}${units.ovenUnit}`) : "";
        let name;
        let sub;
        let on;
        if (it.custom) {
          name = t.customTemp;
          const pre = shown.pre ? t.preAt.replace("{v}", `${shown.target - shown.pre}${NB}${units.unit}`) : "";
          sub = [this._modeText(shown, units.unit, t), pre, oven].filter(Boolean).join(" · ");
          on = sel.food === it.food.key && customMode(sel) === shown.mode && sel.target === shown.target && (shown.mode === "target" || sel.low === shown.low) && sel.pre === shown.pre && sel.oven === shown.oven;
        } else {
          const entry = it.doneness ? it.food.levels.find((d) => d.key === it.doneness) : null;
          name = this._name(it.food);
          const temp = foodTemps(it.food, units.unit)[0];
          const shownTemp = entry ? (units.unit === "°F" ? entry.fahrenheit : entry.celsius) : temp;
          sub = [it.doneness ? this._levelName(it.doneness) : "", `${shownTemp}${NB}${units.unit}`, oven].filter(Boolean).join(" · ");
          on = sel.food === it.food.key && sel.doneness === it.doneness && sel.oven === shown.oven;
        }
        return `<button class="ftile row${on ? " sel" : ""}" data-action="recent" data-value="${i}" aria-pressed="${on}">${foodIcon(it.food.key)}<span class="tt"><span class="tn">${esc(name)}</span><span class="ts">${esc(sub)}</span></span>${icon("chevron")}</button>`;
      })
      .join("");
    return `${head}<div class="rlist">${rows}</div>`;
  }

  _foodAsideHtml(part, loc) {
    const { t } = loc;
    const p = this._presets;
    const food = foodAt(p, this._sel.food);
    const group = groupOfFood(p, food);
    return `<div class="dtop">${part("fhead", `<div class="dhead"><div><div class="fname">${esc(this._shortName(food))}</div><div class="fgroup">${esc(group ? this._groupName(group) : "")}</div></div>${foodIcon(food.key) ? `<span class="dicon">${foodIcon(food.key)}</span>` : ""}</div>`)}
      <div class="dsec"><div class="dlabel">${esc(isSingle(food) ? t.target : t.doneness)}</div>${part("scale", this._scaleHtml(food, loc))}</div></div>
      ${this._ovenHtml(part, loc)}`;
  }

  // Doneness: a food with one target = a calm row (no level row); several
  // levels = the large read-out and the row of the four levels (levels the food
  // does not have are hatched and locked).
  _scaleHtml(food, loc) {
    const { t } = loc;
    const p = this._presets;
    const { unit } = this._formUnits(loc);
    const value = (d) => (unit === "°F" ? d.fahrenheit : d.celsius);
    if (isSingle(food)) {
      return `<div class="single"><span class="box"></span><span class="rtemp">${unit === "°F" ? food.target_fahrenheit : food.target}${NB}${unit}</span></div>`;
    }
    const cur = food.levels.find((d) => d.key === this._sel.doneness);
    const readout = `<div class="readout"><span class="rtemp${cur ? "" : " dim"}">${cur ? `${value(cur)}${NB}${unit}` : `—${NB}${unit}`}</span><span class="rn"><span class="rn1">${esc(cur ? this._levelName(cur.key) : t.pleaseChoose)}</span><span class="rn2">${esc(cur ? "" : t.noDonenessYet)}</span></span></div>`;
    const levels = p.doneness
      .map((dn) => {
        const d = food.levels.find((x) => x.key === dn.key);
        const on = !!d && this._sel.doneness === dn.key;
        const label = this._levelName(dn.key);
        const aria = d ? `${label}, ${value(d)} ${unit}` : `${label}, ${t.notAvailable}`;
        const style = d ? ` style="background:${LEVEL_BOX[dn.key]};color:${LEVEL_INK[dn.key]}"` : "";
        return `<button class="seg${d ? "" : " off"}${on ? " sel" : ""}" data-action="doneness" data-value="${dn.key}"${d ? "" : " disabled"} aria-pressed="${on}" aria-label="${esc(aria)}"><span class="bx"${style}>${d ? `${value(d)}${NB}${unit}` : "–"}</span><span class="lb"><span class="l1">${esc(label)}</span></span></button>`;
      })
      .join("");
    return `${readout}<div class="scale" style="--n:${p.doneness.length}" role="group" aria-label="${esc(t.doneness)}">${levels}</div>`;
  }

  // Oven: a switch and a stepper (-10 -5 value +5 +10) that folds with it
  // (the block is a part: the fold animates in place; the value is a part of
  // its own, so a held step button never freezes it). Only with the oven entity.
  _ovenHtml(part, loc) {
    if (!this._ents().ids["number.oven_temperature"]) return "";
    const { t } = loc;
    const units = { ...this._formUnits(loc), t };
    const { ovenUnit } = units;
    const sel = this._sel;
    const on = !!sel.oven;
    const btn = (d) => {
      const text = `${d < 0 ? "−" : "+"}${Math.abs(d)}`;
      return `<button class="nstep${Math.abs(d) > 5 ? " big" : ""}" data-action="oven-step" data-value="${d}" data-repeat="1" aria-label="${esc(`${t.oven} ${text} ${ovenUnit}`)}">${text}</button>`;
    };
    const shown = on ? sel.oven : String(this._ovenDefault(units));
    const stepper = `<div class="ocoll${on ? " open" : ""}"><div class="oin"><div class="ostep" role="group" aria-label="${esc(t.oven)}">${btn(-10)}${btn(-5)}${part("oven-val", `<span class="nval">${esc(shown)}${NB}${ovenUnit}</span>`)}${btn(5)}${btn(10)}</div></div></div>`;
    return part("oven-pick", `<div class="ovn"><button class="swrow" role="switch" aria-checked="${on}" data-action="oven-toggle">${icon("flame")}<span class="swt"><span class="swt1">${esc(t.ovenTitle)}</span><span class="swt2">${esc(t.ovenSub)}</span></span><span class="sw${on ? " on" : ""}"><span class="knob"></span></span></button>${stepper}</div>`);
  }

  _customMainHtml(part, loc) {
    const { t } = loc;
    return `<div><h2>${esc(t.customTemp)}</h2><p class="sub">${esc(t.customSub)}</p></div>${this._customHtml(part, loc)}`;
  }

  // The chosen custom values as facts, beside the oven.
  _customAsideHtml(part, loc) {
    const { t } = loc;
    return `<div class="dtop"><div class="dhead"><div><div class="fname">${esc(t.customTemp)}</div><div class="fgroup">${esc(t.customSub2)}</div></div><span class="dicon">${foodIcon("custom")}</span></div>
      ${part("facts", this._factsHtml(loc))}</div>
      ${this._ovenHtml(part, loc)}`;
  }

  _factsHtml(loc) {
    const { t } = loc;
    const { unit } = this._formUnits(loc);
    const sel = this._sel;
    const mode = customMode(sel);
    const u = (v) => `${v}${NB}${unit}`;
    const rows = [[t.mode, { target: t.modeTarget, range: t.modeRange, low: t.modeLow }[mode]]];
    if (mode === "target") rows.push([t.target, u(sel.target)], [t.preAlarm, sel.pre ? `${u(sel.pre)} ${t.beforeTarget}` : t.off]);
    else if (mode === "range") rows.push([t.low, u(sel.low)], [t.high, u(sel.target)]);
    else rows.push([t.low, u(sel.low)]);
    return `<div class="facts">${rows.map(([k, v]) => `<div class="fact"><span class="k">${esc(k)}</span><span class="v">${esc(v)}</span></div>`).join("")}</div>`;
  }

  // Start button text: what a tap sends, or what is missing.
  _summary(loc) {
    const { t } = loc;
    const p = this._presets;
    const sel = this._sel;
    const { unit, ovenUnit } = this._formUnits(loc);
    const hasOven = !!this._ents().ids["number.oven_temperature"];
    const ovenLine = !hasOven ? "" : sel.oven ? t.ovenAt.replace("{v}", `${sel.oven}${NB}${ovenUnit}`) : t.noOven;
    const ready = startPayload(sel, p, unit, ovenUnit) !== null;
    if (sel.food === null || !foodAt(p, sel.food)) return { ready: false, l1: t.chooseFood, l2: t.thenStart };
    if (sel.food === p.custom) {
      const pre = customMode(sel) === "target" && sel.pre ? t.preAt.replace("{v}", `${sel.target - sel.pre}${NB}${unit}`) : "";
      return { ready, l1: `${t.customShort} · ${this._modeText({ ...sel, mode: customMode(sel) }, unit, t)}`, l2: [pre, ovenLine].filter(Boolean).join(" · ") };
    }
    const food = foodAt(p, sel.food);
    if (isSingle(food)) return { ready, l1: `${this._shortName(food)} · ${foodTemps(food, unit)[0]}${NB}${unit}`, l2: ovenLine };
    const entry = food.levels.find((d) => d.key === sel.doneness);
    if (!entry) return { ready: false, l1: `${this._shortName(food)} · ${t.chooseDoneness}`, l2: t.donenessMissing };
    const temp = unit === "°F" ? entry.fahrenheit : entry.celsius;
    return { ready, l1: `${this._shortName(food)} · ${this._levelName(entry.key)} · ${temp}${NB}${unit}`, l2: ovenLine };
  }

  _startHtml(loc) {
    const { t } = loc;
    const s = this._summary(loc);
    return `<button class="startbtn" data-action="start"${s.ready && !this._busy ? "" : " disabled"}><span class="sl"><span class="s1">${esc(s.l1)}</span><span class="s2">${esc(s.l2)}</span></span><span class="sgo">${icon("play", "fill")}<span>${esc(t.start)}</span></span></button>`;
  }

  // Stepper with a name and a hint: -5 -1 value +1 +5 (held buttons repeat).
  // The buttons are static markup; only the value is a part.
  _nstepHtml(part, action, name, hint, value, unit) {
    const btn = (d) => {
      const text = `${d < 0 ? "−" : "+"}${Math.abs(d)}`;
      return `<button class="nstep${Math.abs(d) > 1 ? " big" : ""}" data-action="${action}" data-value="${d}" data-repeat="1" aria-label="${esc(`${name} ${text} ${unit}`)}">${text}</button>`;
    };
    return `<div class="nsp" role="group" aria-label="${esc(name)}"><span class="nspl"><span class="nspn">${esc(name)}</span><span class="nsph">${esc(hint)}</span></span><span class="nspc">${btn(-5)}${btn(-1)}${part(`${action}-val`, `<span class="nval">${esc(value)}</span>`)}${btn(1)}${btn(5)}</span></div>`;
  }

  // The temperature bar's inner markup: bands, handles, labels.
  _trackInner(sel, loc, unit, lim) {
    const { t } = loc;
    const mode = customMode(sel);
    const pos = (v) => `calc(${TRACK_PAD}px + (100% - ${2 * TRACK_PAD}px) * ${trackFrac(v, lim).toFixed(4)})`;
    const pct = (v) => `${(trackFrac(v, lim) * 100).toFixed(2)}%`;
    const span = (a, b) => `${(Math.max(0, trackFrac(b, lim) - trackFrac(a, lim)) * 100).toFixed(2)}%`;
    const u = (v) => `${v}${NB}${unit}`;
    const tint = (n) => `color-mix(in srgb, var(--primary-color) ${n}%, var(--ib-surface))`;
    const bands = [];
    const grips = [];
    const labels = [];
    const grip = (v, color, small) => grips.push(`<span class="grip" style="left:${pos(v)}"><i style="height:${small ? 20 : 28}px;background:${color}"></i></span>`);
    const label = (v, where, text) => {
      const f = trackFrac(v, lim);
      const edge = f < 0.14 ? " el" : f > 0.86 ? " er" : "";
      labels.push({ where, f, html: `<span class="tl ${where}${edge}" style="left:${pos(v)}">${esc(text)}</span>` });
    };
    if (mode === "target") {
      bands.push(`<span class="band" style="left:0;width:${span(lim.min, sel.target)};background:${tint(22)}"></span>`);
      if (sel.pre) {
        const at = sel.target - sel.pre;
        bands.push(`<span class="band" style="left:${pct(at)};width:${span(at, sel.target)};background:var(--warning-color)"></span>`);
        grip(at, "var(--warning-color)", true);
        label(at, "below", `${t.preAlarm} ${u(at)}`);
      }
      grip(sel.target, "var(--primary-color)", false);
      label(sel.target, "above", `${t.target} ${u(sel.target)}`);
    } else if (mode === "range") {
      bands.push(`<span class="band" style="left:${pct(sel.low)};width:${span(sel.low, sel.target)};background:${tint(45)}"></span>`);
      grip(sel.low, "var(--primary-color)", false);
      grip(sel.target, "var(--primary-color)", false);
      label(sel.low, "below", `${t.low} ${u(sel.low)}`);
      label(sel.target, "above", `${t.high} ${u(sel.target)}`);
    } else {
      bands.push(`<span class="band" style="left:${pct(sel.low)};width:${span(sel.low, lim.max)};background:${tint(22)}"></span>`);
      grip(sel.low, "var(--primary-color)", false);
      label(sel.low, "above", `${t.low} ${u(sel.low)}`);
    }
    // The end values, unless a label below the bar is near them.
    const nearLo = labels.some((l) => l.where === "below" && l.f < 0.3);
    const nearHi = labels.some((l) => l.where === "below" && l.f > 0.7);
    const edges = `${nearLo ? "" : `<span class="edge lo">${esc(u(lim.min))}</span>`}${nearHi ? "" : `<span class="edge hi">${esc(u(lim.max))}</span>`}`;
    return `${labels.map((l) => l.where === "above" ? l.html : "").join("")}<span class="bar">${bands.join("")}</span>${grips.join("")}${edges}${labels.map((l) => l.where === "below" ? l.html : "").join("")}`;
  }

  // Custom values (start form and, with prefix "edit-", the running
  // settings): modes, the temperature bar, steppers, the pre-alarm.
  // sel: the values; prefix: of the actions and parts.
  _customHtml(part, loc, sel = this._sel, prefix = "") {
    const { t } = loc;
    const { unit } = this._formUnits(loc);
    const lim = LIMITS[unit];
    const mode = customMode(sel);
    const modes = [
      ["target", t.modeTarget, t.modeTargetDesc],
      ["range", t.modeRange, t.modeRangeDesc],
      ["low", t.modeLow, t.modeLowDesc],
    ]
      .map(([m, name, desc]) => `<button class="mbtn${m === mode ? " sel" : ""}" data-action="${prefix}mode" data-value="${m}" aria-pressed="${m === mode}"><span>${esc(name)}</span><span class="md">${esc(desc)}</span></button>`)
      .join("");
    const descNow = { target: t.modeTargetDesc, range: t.modeRangeDesc, low: t.modeLowDesc }[mode];
    const val = (v) => `${v}${NB}${unit}`;
    const steps = [];
    if (mode === "range") {
      steps.push(this._nstepHtml(part, `${prefix}low`, t.low, t.lowRangeHint, val(sel.low), unit));
      steps.push(this._nstepHtml(part, `${prefix}target`, t.high, t.highHint, val(sel.target), unit));
    } else if (mode === "low") {
      steps.push(this._nstepHtml(part, `${prefix}low`, t.low, t.lowAloneHint, val(sel.low), unit));
    } else {
      steps.push(this._nstepHtml(part, `${prefix}target`, t.target, t.coreHint, val(sel.target), unit));
    }
    // Pre-alarm: a distance below the target, only with a target alone
    // (the Inkbird app turns it off with a lower limit). The block keeps its
    // height in every state.
    const locked = mode !== "target";
    const on = !locked && sel.pre > 0;
    const canPre = sel.target - 1 >= lim.preMin;
    const preText = locked ? t.preLocked : on ? t.preStatus.replace("{d}", val(sel.pre)).replace("{v}", val(sel.target - sel.pre)) : t.off;
    const preBody = on
      ? this._nstepHtml(part, `${prefix}pre`, t.distance, `${lim.preMin}–${lim.preMax}${NB}${unit}`, val(sel.pre), unit)
      : locked
        ? `<div class="pnote">${esc(t.preLockedNote)}</div>`
        : '<div class="pspace"></div>';
    const pre = `<div class="preblock"><button class="swrow" role="switch" aria-checked="${on}" data-action="${prefix}pre-toggle"${locked || !canPre ? " disabled" : ""}><span class="swt"><span class="swt1">${esc(t.preAlarm)}</span><span class="swt2">${esc(preText)}</span></span><span class="sw${on ? " on" : ""}"><span class="knob"></span></span></button>${preBody}</div>`;
    const track = `<div><div class="track" data-track="${prefix}" aria-hidden="true">${part(`${prefix}track`, this._trackInner(sel, loc, unit, lim))}</div><div class="thint">${esc(t.trackHint)}</div></div>`;
    return `<div class="cust">
      <div><div class="lbl">${esc(t.mode)}</div><div class="modes" role="group" aria-label="${esc(t.mode)}">${modes}</div><div class="mdesc">${esc(descNow)}</div></div>
      ${track}
      <div class="sp-list">${steps.join("")}</div>
      ${pre}
    </div>`;
  }

  // Device timer: a toggle row with the live time; opened: duration stepper,
  // count down / count up / reset. While a timer runs or rings only Reset
  // (and Mute) are offered. withMute: mute for a timer alarm (the running
  // view has its own mute button).
  _timerHtml(part, loc, withMute) {
    const ids = this._ents().ids;
    if (!ids[TIMER_KEYS.countdown] && !ids[TIMER_KEYS.countUp]) return "";
    const { t } = loc;
    const st = {};
    for (const [k, key] of Object.entries(TIMER_KEYS)) st[k] = this._st(key);
    const view = timerView(st, Date.now(), t);
    this._timerTicking = view.running && !!view.text && view.text !== t.timerDone;
    const due = view.alarm || view.text === t.timerDone;
    const live = part(
      "timer-live",
      view.text ? `<span class="tv${due ? " due" : ""}" role="timer">${esc(view.text)}</span>` : ""
    );
    const head = `<div class="bar-row"><button class="timer-toggle" data-action="timer-toggle" aria-expanded="${this._timerOpen}">${icon("chevron", "s")}<span>${esc(t.timer)}</span></button>${live}</div>`;
    if (!this._timerOpen) return `<div class="timer">${head}</div>`;
    const active = view.running || view.alarm;
    const avail = (key) => ids[key] && (this._st(key) || {}).state !== "unavailable";
    const buttons = `<div class="tbtns">
        ${!active && avail(TIMER_KEYS.countdown) ? `<button class="secondary" data-action="timer-countdown">${t.countdown}</button>` : ""}
        ${!active && avail(TIMER_KEYS.countUp) ? `<button class="secondary" data-action="timer-count-up">${t.countUp}</button>` : ""}
        ${avail(TIMER_KEYS.reset) ? `<button class="secondary" data-action="timer-reset"${active ? "" : " disabled"}>${t.resetTimer}</button>` : ""}
        ${withMute && view.alarm && ids["button.mute_alarm"] ? `<button class="alarm" data-action="mute">${t.mute}</button>` : ""}
      </div>`;
    let stepper = "";
    if (!active && ids[TIMER_KEYS.duration]) {
      const minutes = this._timerMinutes();
      stepper = `<div><div class="label">${t.duration}</div>${this._stepperHtml(part, "timer-dur", t.duration, minutes === null ? "—" : `${minutes}${NB}min`, "min")}</div>`;
    }
    return `<div class="timer">${head}
      ${stepper}
      ${part("timer-buttons", buttons)}
    </div>`;
  }

  // Pre-alarm distance of the running cook in whole deg C (0 = off).
  _preAlarmC() {
    return preAlarmKey(this._st("number.pre_alarm") || this._st("select.pre_alarm"), this._session);
  }

  // Settings of the running cook as they are now (display unit of the target
  // number): mode, target, lower limit, pre-alarm.
  _runningSettings(loc = this._loc()) {
    const unit = this._unit("number.target_temperature", loc);
    const lim = LIMITS[unit];
    const state = (this._st("select.alarm_mode") || {}).state;
    const mode = ["target", "range", "low"].includes(state) ? state : "target";
    const round = (v) => (v === null ? null : Math.round(v));
    const target = round(num(this._st("number.target_temperature"))) ?? lim.def;
    let low = round(convertTemp(num(this._st("number.low_temperature")), this._unit("number.low_temperature", loc), unit));
    if (low === null || (mode !== "low" && low >= target)) low = Math.max(lim.min, target - lim.gap);
    return { mode, target, low, pre: mode === "low" ? 0 : preAlarmDelta(this._preAlarmC(), unit) };
  }

  // Values shown in the settings: the edited copy once something changed
  // (kept across renders), else the running values.
  _editSel() {
    return this._edit || this._runningSettings();
  }

  // Collapsible settings of a running cook (like the timer): the
  // start form's controls, prefilled; Apply sends update_cook (no new cook).
  _settingsHtml(part, loc, mode) {
    // Every running cook, preset or custom. Briefly unknown mode: hidden, an
    // edit is kept (it is dropped only with a new cook, _sync).
    if (!["target", "range", "low"].includes(mode)) return "";
    const { t } = loc;
    const head = `<button class="setrow" data-action="settings-toggle" aria-expanded="${this._settingsOpen}">${icon("chevron", "s")}<span>${esc(t.settings)}</span></button>`;
    if (!this._settingsOpen) return `<div class="settings">${head}</div>`;
    const edit = this._editSel();
    const { unit } = this._formUnits(loc);
    const changed = !!this._edit && Object.keys(updatePayload(this._edit, unit, this._editBase)).length > 0;
    const ready = changed && !this._busy;
    return `<div class="settings">${head}
      ${this._customHtml(part, loc, edit, "edit-")}
      ${part("edit-apply", `<button class="primary" data-action="edit-apply"${ready ? "" : " disabled"}>${t.apply}</button>`)}
    </div>`;
  }

  _runningHtml(temp, part, loc, online = true) {
    const { t } = loc;
    const load = !online;
    // Each value in the unit of its own entity; the progress bar and chart
    // follow the temperature sensor.
    const unit = this._unit("number.target_temperature", loc);
    const tempUnit = unitOf(temp, loc.unit);
    const ovenUnit = this._unit("number.oven_temperature", loc);
    const f = (v, d = 0) => fmt(v, d, loc);
    const mode = (this._st("select.alarm_mode") || {}).state;
    const target = num(this._st("number.target_temperature"));
    const low = convertTemp(num(this._st("number.low_temperature")), this._unit("number.low_temperature", loc), unit);
    const cur = num(temp);
    const food = this._st("sensor.cook_food");
    const doneness = this._st("sensor.cook_doneness");
    const p = this._presets;
    const foodKey = known(food) ? food.state : null;
    const foodObj = foodKey && p ? foodAt(p, foodKey) : null;
    const foodName = foodObj ? this._shortName(foodObj) : foodKey ? this._foodName(foodKey) : "";
    const ph = '<span class="ph"></span>';
    const parts = [];
    // The doneness name only while the target is still the doneness' own
    // (a changed target or lower limit only no longer is "medium").
    if (known(doneness) && mode !== "low" && known(food) && donenessHolds(p, food.state, doneness.state, target, unit)) {
      parts.push(esc(shortName(this._donenessName(doneness.state))));
    }
    let goal = target;
    let pill = "";
    if (mode === "range") {
      goal = low;
      // Upper limit unknown: name the lower limit only (never "target").
      parts.push(target === null ? `${t.low} ${f(low)} ${unit}` : `${t.range} ${f(low)}–${f(target)} ${unit}`);
      if (cur !== null && low !== null && target !== null && cur >= low && cur <= target) pill = `<span class="pill">${t.inRange}</span>`;
    } else if (mode === "low") {
      goal = null;
      parts.push(`${t.low} ${f(low)} ${unit}`);
    } else {
      parts.push(`${t.target} ${f(target)} ${unit}`);
    }
    // Category (icon and name), the doneness and the goal under the name.
    const group = groupOfFood(p, foodObj);
    const lead = group ? `${icon(group.icon, "s")}<span>${esc(this._groupName(group))}</span><span class="sep">·</span>` : "";
    const sub = `${lead}<span>${parts.join(" · ")}</span>`;

    goal = convertTemp(goal, unit, tempUnit);
    const pct = num(this._st("sensor.cook_progress"));
    let start = this._session ? this._session.start_temperature : null;
    if (start !== null && start !== undefined && tempUnit === "°F") start = cToF(start); // websocket: deg C
    const progress =
      mode === "low"
        ? ""
        : `<div class="progress">
        <div class="bar"><div class="fill" style="transform:scaleX(${load || pct === null ? 0 : Math.min(100, Math.max(0, pct)) / 100})"></div></div>
        <div class="ends"><span>${load || start === null || start === undefined ? ph : `${f(start)} ${tempUnit}`}</span><span class="pct">${load ? ph : rollHtml(pct === null ? "—" : `${f(pct)} %`)}</span><span>${load || goal === null ? ph : `${f(goal)} ${tempUnit}`}</span></div>
      </div>`;

    const etaSt = this._st("sensor.cook_eta");
    const ev = etaView(
      this._ents().ids["sensor.cook_eta"] ? etaSt || { state: "unknown" } : undefined,
      this._st("sensor.cook_finish"),
      Date.now(),
      loc,
      tempUnit,
      goal
    );
    // Oven: unit as the entity reports it; set_value takes that unit. Values
    // at or below the entity's minimum mean "not set". A value just sent
    // shows until the entity has it (steps in quick succession).
    const hasOven = !!this._ents().ids["number.oven_temperature"];
    const ovenState = this._st("number.oven_temperature");
    const ovenAvail = hasOven && (load || (ovenState && ovenState.state !== "unavailable"));
    const clearV = this._ovenClearValue();
    const entityV = num(ovenState);
    let ovenV = entityV !== null && entityV > clearV ? Math.round(entityV) : null;
    const want = this._ovenRun;
    if (want && !load) {
      const wanted = want.value > clearV ? want.value : null;
      if (Date.now() >= want.until || wanted === ovenV) this._ovenRun = null;
      else ovenV = wanted;
    }
    const ovenOn = ovenV !== null;
    // Running time: a third value of the same row, in every state.
    const rt = runtimeView(this._st("sensor.cook_start"), Date.now(), loc);
    const vt = (cls, label, lead_, value, note = "", noteCls = "") =>
      `<div class="${cls}"><div class="dl">${label}</div><div class="lead">${fadeHtml(lead_)}</div><div class="v">${value}</div><div class="note${noteCls}"${note ? "" : ' aria-hidden="true"'}>${fadeHtml(note)}</div></div>`;
    const runtime = vt("vt c-run", t.runningFor, "", load ? ph : rollHtml(rt.value), load ? "" : rt.since);
    let eta = "";
    // ETA state for the live region and the chart's text alternative: the
    // state and finish time, not the minutes left (no announcement a minute).
    let etaState = "";
    if (load) {
      eta = `<div class="eta">${vt("vt c-fin", t.finishAt, "", ph, "", " two")}${vt("vt c-left", t.remaining, "", ph, "", " two")}${runtime}</div>`;
    } else if (mode !== "low" && ev.done) {
      const chk = '<svg class="ic chk" viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12.5l4.5 4.5L19 7.5"></path></svg>';
      const when = ev.doneAt ? `${esc(t.done)} · ${rollHtml(ev.doneAt)}` : esc(t.done);
      eta = `<div class="eta"><div class="vt wide done"><div class="dl">${t.status}</div><div class="lead"></div><div class="v">${chk}<span>${when}</span></div><div class="note two" aria-hidden="true">${NB}</div></div>${runtime}</div>`;
      etaState = ev.done;
    } else if (mode !== "low" && ev.unreachable) {
      // Instead of a finish: the goal may not be reached (≈ asymptote).
      eta = `<div class="eta"><div class="vt wide"><div class="dl">${t.status}</div><div class="lead"></div><div class="v unreachable">${esc(ev.unreachable)}</div><div class="note two" aria-hidden="true">${NB}</div></div>${runtime}</div>`;
      etaState = ev.unreachable;
    } else if (mode !== "low") {
      // Note ("(ab +6 °C)", "(mit Garraum)") on its own small line, unbroken.
      // "(mit Garraum)" follows the oven switch at once.
      let note = ev.note || ev.hint || "";
      if (note === t.ovenNote && !ovenOn) note = "";
      eta = `<div class="eta">
        ${vt("vt c-fin", t.finishAt, ev.finishLead || "", rollHtml(ev.finish), "", " two")}
        ${vt("vt c-left", t.remaining, ev.leftLead || "", rollHtml(ev.left), note, ` two${ev.hint && !ev.note ? " hint" : ""}`)}
        ${runtime}
      </div>`;
      etaState = ev.finish !== "—" ? `${t.finishAt} ${ev.finishLead ? `${ev.finishLead} ` : ""}${ev.finish}` : ev.left !== "—" ? ev.left : "";
    } else {
      // Lower limit only: no finish, the running time alone.
      eta = `<div class="eta">${runtime}</div>`;
    }
    // Announce a change of the ETA state, not the first value.
    if (this._etaSay !== undefined && etaState !== this._etaSay && etaState) this._say = etaState;
    this._etaSay = etaState;

    const stepBtn = (d) => {
      const text = `${d < 0 ? "−" : "+"}${Math.abs(d)}`;
      return `<button class="nstep${Math.abs(d) > 5 ? " big" : ""}" data-action="oven-run-step" data-value="${d}" data-repeat="1" aria-label="${esc(`${t.oven} ${text} ${ovenUnit}`)}"${load ? " disabled" : ""}>${text}</button>`;
    };
    const ovenShown = ovenOn ? ovenV : Math.round(this._ovenDefault({ ...this._formUnits(loc), t }));
    const oven = !ovenAvail
      ? ""
      : `<div class="ovn"><button class="swrow" role="switch" aria-checked="${ovenOn}" data-action="oven-run-toggle"${load ? " disabled" : ""}>${icon("flame")}<span class="swt"><span class="swt1">${esc(t.ovenTitle)}</span><span class="swt2">${esc(t.ovenSub)}</span></span><span class="sw${ovenOn ? " on" : ""}"><span class="knob"></span></span></button><div class="ocoll${ovenOn ? " open" : ""}"><div class="oin"><div class="ostep" role="group" aria-label="${esc(t.oven)}">${stepBtn(-10)}${stepBtn(-5)}${part("oven-run-val", `<span class="nval">${esc(ovenShown)}${NB}${ovenUnit}</span>`)}${stepBtn(5)}${stepBtn(10)}</div></div></div></div>`;

    // Buttons stay enabled while a call runs: taps are queued (_call).
    // Mute stays prominent (only during an alarm); finishing the cook is a
    // low-emphasis text button at the very end, apart from the controls.
    const alarm = ALARM_KEYS.some((k) => (this._st(k) || {}).state === "on");
    const actions = `<div class="actions">${alarm ? `<button class="alarm" data-action="mute">${t.mute}</button>` : ""}</div>`;
    const chartTarget = convertTemp(target, unit, tempUnit);
    const preKey = this._preAlarmC();
    // Doneness zones along the curve: only a food with several levels and a
    // target goal; the current level is named in bold while it holds.
    let zones = [];
    let zoneCur = null;
    if (mode === "target" && foodObj && foodObj.levels && foodObj.levels.length > 1) {
      zones = foodObj.levels
        .map((d) => ({ i: d.key, v: tempUnit === "°F" ? d.fahrenheit : d.celsius, name: this._levelName(d.key) }))
        .sort((a, b) => a.v - b.v);
      if (known(doneness) && donenessHolds(p, food.state, doneness.state, target, unit)) zoneCur = doneness.state;
    }
    const marks = {
      mode,
      target: chartTarget,
      low: convertTemp(low, unit, tempUnit),
      pre: mode === "target" && preKey && chartTarget !== null ? chartTarget - preAlarmDelta(preKey, tempUnit) : null,
      forecast: mode === "low" ? [] : forecastPoints(etaSt, tempUnit),
      zones,
      zoneCur,
      stalls: load ? [] : this._stalls,
    };
    // Keep the forecast's right end while the estimate briefly gives way to
    // stall / estimating, so the time axis does not jump back and forth;
    // dropped when done or in lower-limit-only mode.
    const etaNow = etaSt && etaSt.state;
    if (marks.forecast.length) this._axisEnd = marks.forecast[marks.forecast.length - 1][0];
    else if (etaNow !== "stall" && etaNow !== "estimating") this._axisEnd = null;
    marks.axisEnd = this._axisEnd;
    // The "now" dot only while the cook is not done.
    marks.done = etaNow === "done";

    const chart = load ? '<div class="chart-wrap"><div class="chart" aria-hidden="true"><span class="empty"></span></div></div>' : this._chartHtml(goal, loc, tempUnit, { ...marks, summary: [cur === null ? "" : `${f(cur, 1)}${NB}${tempUnit}`, parts[parts.length - 1], etaState].filter(Boolean).join(", ") });
    if (load) this._chartNext = null;
    const settings = load ? `<button class="setrow" disabled>${icon("chevron", "s")}<span>${esc(t.settings)}</span></button>` : this._settingsHtml(part, loc, mode);
    return `<div class="run">
      <div class="left">
        ${this._headHtml(part, temp, online, loc, false, foodKey)}
        ${part("what", `<div class="what"><div class="food">${esc(foodName) || NB}${pill}</div><div class="sub">${sub}</div></div>`)}
        ${part("progress", progress)}${part("eta", eta)}${part("oven", oven)}${part("actions", actions)}${settings}${load ? "" : this._timerHtml(part, loc, false)}${part("error", this._errorHtml())}
      </div>
      <div class="chartbox">${part("chart", chart)}</div>
    </div>
    ${part("finish", `<div class="end"><button class="finish" data-action="finish"${load ? " disabled" : ""}>${t.finish}</button></div>`)}`;
  }

  // marks: { mode, target, low, pre, forecast } in the chart unit. target
  // mode: dashed goal line labelled with its value, and a thin warning-
  // coloured dashed line at the pre-alarm (pre: its value, null = off);
  // range: shaded band low..target; low only: dashed lower-limit line.
  // forecast: [[ms, value], ...], a thinner dashed continuation of the curve
  // to the finish (the time axis then ends there). No value axis (no number
  // reads like a target).
  _chartHtml(goal, loc, unit = loc.unit, marks = { mode: "target", target: goal, low: null }) {
    const { t } = loc;
    const start = this._st("sensor.cook_start");
    const t0 = Date.parse(start ? start.state : "");
    const pts = this._curve.filter((p) => p[0] >= t0 - 60000);
    this._chartNext = null;
    if (!Number.isFinite(t0) || !pts.length) return `<div class="chart-wrap"><div class="chart" aria-hidden="true"><span class="empty"></span></div></div>`;
    // Right end: now to the minute, or the newest point; with a forecast its
    // end (the finish). A tick-only render (device timer, every second)
    // gives the same markup: no redraw.
    // Capped at FORECAST_SPAN x the elapsed time after now (at least
    // FORECAST_MIN_MS); marks.axisEnd keeps it while a forecast is missing.
    const forecast = marks.forecast || [];
    const nowMin = Math.floor(Date.now() / 60000) * 60000;
    const end = forecast.length ? forecast[forecast.length - 1][0] : marks.axisEnd || -Infinity;
    const span = Math.max(FORECAST_MIN_MS, FORECAST_SPAN * (nowMin - t0));
    const cap = nowMin + Math.floor(span / 60000) * 60000; // whole minutes
    const t1 = Math.max(nowMin, pts[pts.length - 1][0], Math.min(end, cap));
    // Capped forecast: the right label names the finish ("→ 21:40") and an
    // arrow ends the cut dashed line, so the edge is not read as the finish.
    const capped = forecast.length > 0 && end > t1;
    const f = (v) => fmt(v, 0, loc);
    const range = marks.mode === "range" && marks.low !== null && marks.target !== null;
    const lowOnly = marks.mode === "low" && marks.low !== null;
    const lineValue = range ? null : lowOnly ? marks.low : marks.mode === "low" ? null : goal;
    // Pre-alarm: target mode only, below a known goal.
    const pre = marks.mode === "target" && lineValue !== null && marks.pre !== null && marks.pre !== undefined ? marks.pre : null;
    const tailPts = reanchorForecast(forecast, pts[pts.length - 1]);
    let extra = range ? [marks.target, marks.low] : pre !== null ? [pre] : [];
    // The doneness zones above the goal stay in view (the next level up).
    const zones = marks.zones || [];
    const above = lineValue !== null ? zones.find((z) => z.v > lineValue) : null;
    const include = above ? [above.v + (unit === "°F" ? 3.6 : 2)] : [];
    let g = curveGeometry(pts, t0, t1, lineValue, extra, tailPts, include);
    if (pre !== null && (g.goalY / CHART_H) * 100 < LABEL_PCT + 1) {
      // Room for the target label above its line (the pre-alarm's goes
      // below its own): a value above the goal widens the scale.
      extra = [pre, lineValue + (g.hi - g.lo) * 0.2];
      g = curveGeometry(pts, t0, t1, lineValue, extra, tailPts, include);
    }
    // Labels: target and pre-alarm - the target label above, the
    // pre-alarm's below its line, so neither sits in the gap reading like
    // the other's. At the left edge (CSS), away from the live end.
    const labelSpecs = [];
    if (range) labelSpecs.push({ kind: "band", side: "" });
    else if (g.goalY !== null) labelSpecs.push({ kind: "goal", side: pre !== null ? "above" : "" });
    if (pre !== null) labelSpecs.push({ kind: "pre", side: "below" });
    const model = {
      t0,
      t1,
      lo: g.lo,
      hi: g.hi,
      pts,
      tail: tailPts,
      goal: lineValue,
      extra,
      range,
      pre: pre !== null,
      capped,
      labels: labelSpecs,
      // The "now" dot while the cook runs (not when done).
      dot: !marks.done,
      unit,
      stalls: marks.stalls || [],
      zones: lineValue !== null && marks.mode === "target" ? zones : [],
      zoneCur: marks.zoneCur ?? null,
    };
    const frame = chartFrame(model, g);
    model.structure = [range, pre !== null, lineValue !== null, !!g.tail, frame.nowLabel, capped, model.dot, labelSpecs.length].join("|");
    model.head = pts[0][0];
    // Right time label: switched at the end of a tween (_chartText).
    model.right = capped ? `→${NB}${clock(new Date(end), loc)}` : clock(new Date(t1), loc);
    model.sig = JSON.stringify([t1, g.lo, g.hi, lineValue, extra, pts.length, pts[0], pts[pts.length - 1], tailPts, model.stalls, model.zones]);
    this._chartNext = model;
    const markLabels = frame.labels;
    let mark = "";
    let markLabel = "";
    const labelHtml = (i, text, cls = "") => {
      const p = markLabels[i];
      return `<span class="mark${cls}${p.below ? " below" : ""}" style="top:${p.at.toFixed(1)}%">${text}</span>`;
    };
    let li = 0;
    if (range) {
      const { top, bottom } = frame.band;
      const edge = (y) =>
        `<line class="band-edge" x1="0" x2="${CHART_W}" y1="${y.toFixed(1)}" y2="${y.toFixed(1)}" stroke="var(--success-color)" stroke-width="1" stroke-dasharray="3 4" vector-effect="non-scaling-stroke"></line>`;
      // Success-coloured band with thin dashed edges; the curve has no fill
      // in this mode, so the two never merge (light or dark theme).
      mark = `<rect class="band" x="0" y="${top.toFixed(1)}" width="${CHART_W}" height="${Math.max(1, bottom - top).toFixed(1)}" fill="color-mix(in srgb, var(--success-color) 22%, transparent)" stroke="none"></rect>${edge(top)}${edge(bottom)}`;
      markLabel = labelHtml(li++, `${t.range} ${f(marks.low)}–${f(marks.target)} ${unit}`);
    } else if (g.goalY !== null) {
      mark = `<line class="goal" x1="0" x2="${CHART_W}" y1="${g.goalY.toFixed(1)}" y2="${g.goalY.toFixed(1)}" stroke="var(--secondary-text-color)" stroke-width="1.5" stroke-dasharray="6 5" vector-effect="non-scaling-stroke"></line>`;
      // Range with unknown upper value: this line is the lower limit.
      const name = lowOnly || marks.mode === "range" ? t.low : t.target;
      markLabel = labelHtml(li++, `${name} ${f(lineValue)} ${unit}`);
    }
    if (pre !== null) {
      const y = g.extraY[0];
      mark += `<line class="pre" x1="0" x2="${CHART_W}" y1="${y.toFixed(1)}" y2="${y.toFixed(1)}" stroke="var(--warning-color)" stroke-width="1" stroke-dasharray="3 4" vector-effect="non-scaling-stroke"></line>`;
      markLabel += labelHtml(li++, `${t.preAlarm} ${f(pre)} ${unit}`, " pre");
    }
    const area = range ? "" : `<path class="area" d="${g.area}" fill="color-mix(in srgb, var(--primary-color) 14%, transparent)" stroke="none"></path>`;
    // Forecast: same colour, thinner, dashed and faded - below the measured line.
    const tail = g.tail
      ? `<path class="forecast" d="${g.tail}" fill="none" stroke="color-mix(in srgb, var(--primary-color) 60%, transparent)" stroke-width="1.5" stroke-dasharray="5 5" stroke-linejoin="round" stroke-linecap="round" vector-effect="non-scaling-stroke"></path>`
      : "";
    // "now" at the boundary of measured and forecast curve: a short tick on
    // the axis, its word only where it does not meet the time labels.
    let nowTick = "";
    let nowLabel = "";
    if (g.tail && g.nowX !== null) {
      nowTick = `<line class="now" x1="${g.nowX.toFixed(1)}" x2="${g.nowX.toFixed(1)}" y1="${CHART_H - 8}" y2="${CHART_H}" stroke="var(--secondary-text-color)" stroke-width="1.5" vector-effect="non-scaling-stroke"></line>`;
      if (frame.nowLabel) nowLabel = `<span class="time now" style="left:${frame.nowPct.toFixed(1)}%">${t.now}</span>`;
    }
    const arrow = frame.arrowPct !== null ? `<span class="fc-arrow" aria-hidden="true" style="top:${frame.arrowPct.toFixed(1)}%">→</span>` : "";
    // "Now" dot on the newest measured point (where the dashed forecast
    // starts): HTML over the chart, the SVG is stretched (preserveAspectRatio
    // none) and would make a circle an ellipse.
    const dot = model.dot ? `<span class="now-dot" aria-hidden="true" style="left:${frame.dotPct[0].toFixed(2)}%;top:${frame.dotPct[1].toFixed(2)}%"><i></i></span>` : "";
    const extras = chartExtras(model, g, this._chartPx, loc);
    const right = model.right;
    const alt = esc([t.chart, marks.summary].filter(Boolean).join(": "));
    return `<div class="chart-wrap"><div class="chart${model.zones.length ? " zoned" : ""}" role="img" aria-label="${alt}">
      <svg viewBox="0 0 ${CHART_W} ${CHART_H}" preserveAspectRatio="none" aria-hidden="true">
        <g class="grid">${extras.grid}</g>
        <g class="plat">${extras.plat}</g>
        <line x1="0" x2="${CHART_W}" y1="${CHART_H}" y2="${CHART_H}" stroke="var(--divider-color)" stroke-width="1" vector-effect="non-scaling-stroke"></line>
        ${mark}
        ${area}
        ${tail}${nowTick}
        <path class="line" d="${g.line}" fill="none" stroke="var(--primary-color)" stroke-width="2.5" stroke-linejoin="round" stroke-linecap="round" vector-effect="non-scaling-stroke"></path>
      </svg>
      <div class="glabs">${extras.glabs}</div><div class="plabs">${extras.plabs}</div><div class="zones">${extras.zones}</div>
      ${markLabel}${nowLabel}${dot}
      <span class="scrub-line" aria-hidden="true"></span><span class="scrub-dot" aria-hidden="true"></span><span class="scrub-bubble" aria-hidden="true"><span class="scrub-text">&nbsp;</span></span>
      <span class="time t0">${clock(new Date(t0), loc)}</span><span class="time t1${capped ? " capped" : ""}">${right}</span>${arrow}
    </div></div>`;
  }

  // ---------------------------------------------------------- chart tween

  // After a render: a changed chart glides from what is shown (mid-tween:
  // the current frame) to the new model; see chartTweenPlan for when not.
  // One requestAnimationFrame loop per card, stopped when done. Returns the
  // plan (tests).
  _chartAnimate(root) {
    const next = this._chartNext;
    // A structure change deferred during a scrub: the DOM still shows the
    // old model, which stays the one shown (and under the scrub marks).
    if (this._scrubDeferred && this._chartShown) {
      this._chartPlan = "deferred";
      return "deferred";
    }
    const now = Date.now();
    const raf = globalThis.requestAnimationFrame;
    const reduced = !!(globalThis.matchMedia && globalThis.matchMedia("(prefers-reduced-motion: reduce)").matches);
    const hidden = typeof document !== "undefined" && document.hidden === true;
    let plan = chartTweenPlan(this._chartShown, next, { now, shownAt: this._chartShownAt, reduced, hidden });
    if (plan === "animate" && typeof raf !== "function") plan = "reduced";
    this._chartPlan = plan;
    if (plan === "same") return plan;
    const from = this._chartCur || this._chartShown;
    const prev = this._chartShown;
    this._chartShown = next;
    this._chartShownAt = now;
    if (plan !== "animate") {
      this._chartStop();
      return plan;
    }
    // The "now" dot breathes once for a new reading (never for good).
    const lastOf = (m) => (m && m.pts.length ? m.pts[m.pts.length - 1][0] : null);
    if (lastOf(prev) !== lastOf(next)) this._breathe(root);
    this._chartRoot = root;
    this._chartTween = { from, to: next, start: now };
    this._chartCur = from;
    this._chartApply(from); // first frame at once: no flash of the new state
    this._chartText(from.right); // the old time label until the end
    if (!this._chartRaf) this._chartRaf = raf(this._chartStepBound);
    return plan;
  }

  _breathe(root) {
    if (!motionOk() || !root || typeof root.querySelector !== "function") return;
    const host = root.querySelector('ib-part[data-part="chart"]');
    const el = host && typeof host.querySelector === "function" ? host.querySelector(".now-dot i") : null;
    if (!el || typeof el.animate !== "function" || el._breath) return;
    el._breath = el.animate([{ transform: "scale(1)", opacity: 0.45 }, { transform: "scale(2.8)", opacity: 0 }], { duration: 1400, easing: "cubic-bezier(0.25, 1, 0.5, 1)" });
    el._breath.onfinish = el._breath.oncancel = () => {
      el._breath = null;
    };
  }

  // The chart's height in px changed (another width, another layout): the
  // gridlines and zone labels keep their distance in px, so they are drawn again.
  _measureChart(root) {
    const el = root && typeof root.querySelector === "function" ? root.querySelector(".chart") : null;
    const h = el ? el.clientHeight : 0;
    if (h > 0 && Math.abs(h - this._chartPx) > 1 && !this._chartTween) {
      this._chartPx = h;
      this._render();
    }
  }

  _chartStep() {
    this._chartRaf = null;
    const tw = this._chartTween;
    if (!tw) return;
    const k = Math.min(1, (Date.now() - tw.start) / CHART_TWEEN_MS);
    const m = k >= 1 ? tw.to : tweenChart(tw.from, tw.to, ease(k));
    this._chartCur = k >= 1 ? null : m;
    this._chartApply(m);
    if (k >= 1) {
      this._chartText(tw.to.right);
      this._chartTween = null;
      return;
    }
    const raf = globalThis.requestAnimationFrame;
    // (disconnectedCallback stops the loop.)
    if (typeof raf === "function") this._chartRaf = raf(this._chartStepBound);
  }

  _chartStop() {
    if (this._chartRaf && typeof globalThis.cancelAnimationFrame === "function") globalThis.cancelAnimationFrame(this._chartRaf);
    this._chartRaf = null;
    this._chartTween = null;
    this._chartCur = null;
  }

  // Right time label (the finish or the axis end): the old one while the
  // chart glides, the new one at its end - not a jump at frame 0.
  _chartText(text) {
    const root = this._chartRoot;
    const host = root && typeof root.querySelector === "function" ? root.querySelector('ib-part[data-part="chart"]') : null;
    const el = host && typeof host.querySelector === "function" ? host.querySelector(".time.t1") : null;
    if (el && text !== undefined && el.textContent !== text) el.textContent = text;
  }

  // Writes one frame into the chart's elements (attributes and positions
  // only; the markup of the part stays the final one).
  _chartApply(m) {
    const root = this._chartRoot;
    const host = root && typeof root.querySelector === "function" ? root.querySelector('ib-part[data-part="chart"]') : null;
    if (!host || typeof host.querySelector !== "function" || !m) return;
    const g = chartGeometry(m);
    if (!g) return;
    const fr = chartFrame(m, g);
    const q = (sel) => host.querySelector(sel);
    const set = (el, attrs) => {
      if (!el) return;
      for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
    };
    set(q("path.line"), { d: g.line });
    set(q("path.area"), { d: g.area });
    set(q("path.forecast"), { d: g.tail });
    if (g.goalY !== null) set(q("line.goal"), { y1: g.goalY.toFixed(1), y2: g.goalY.toFixed(1) });
    if (m.pre) set(q("line.pre"), { y1: g.extraY[0].toFixed(1), y2: g.extraY[0].toFixed(1) });
    if (m.range && fr.band) {
      set(q("rect.band"), { y: fr.band.top.toFixed(1), height: Math.max(1, fr.band.bottom - fr.band.top).toFixed(1) });
      const edges = typeof host.querySelectorAll === "function" ? host.querySelectorAll("line.band-edge") : [];
      [fr.band.top, fr.band.bottom].forEach((y, i) => set(edges[i], { y1: y.toFixed(1), y2: y.toFixed(1) }));
    }
    if (g.nowX !== null) set(q("line.now"), { x1: g.nowX.toFixed(1), x2: g.nowX.toFixed(1) });
    const marks = typeof host.querySelectorAll === "function" ? host.querySelectorAll(".mark") : [];
    fr.labels.forEach((p, i) => {
      const el = marks[i];
      if (!el) return;
      el.style.top = `${p.at.toFixed(1)}%`;
      el.classList.toggle("below", p.below);
    });
    const nowEl = q(".time.now");
    if (nowEl && fr.nowPct !== null) nowEl.style.left = `${fr.nowPct.toFixed(1)}%`;
    const arrowEl = q(".fc-arrow");
    if (arrowEl && fr.arrowPct !== null) arrowEl.style.top = `${fr.arrowPct.toFixed(1)}%`;
    // Gridlines, stall band and doneness zones follow the scale.
    const chartEl = q(".chart");
    const px = chartEl && chartEl.clientHeight ? chartEl.clientHeight : this._chartPx;
    const ex = chartExtras(m, g, px, this._loc());
    const into = (sel, html) => {
      const el = q(sel);
      if (el && el.innerHTML !== html) el.innerHTML = html;
    };
    into("g.grid", ex.grid);
    into("g.plat", ex.plat);
    into(".glabs", ex.glabs);
    into(".plabs", ex.plabs);
    into(".zones", ex.zones);
    const dotEl = q(".now-dot");
    if (dotEl) {
      dotEl.style.left = `${fr.dotPct[0].toFixed(2)}%`;
      dotEl.style.top = `${fr.dotPct[1].toFixed(2)}%`;
    }
    this._scrubApply(m);
  }

  // ---------------------------------------------------------- scrubbing

  // The chart's scrub elements, or null (no chart, no DOM).
  _scrubParts() {
    const root = this.shadowRoot;
    const host = root && typeof root.querySelector === "function" ? root.querySelector('ib-part[data-part="chart"]') : null;
    if (!host || typeof host.querySelector !== "function") return null;
    const chart = host.querySelector(".chart");
    const line = host.querySelector(".scrub-line");
    const dot = host.querySelector(".scrub-dot");
    const bubble = host.querySelector(".scrub-bubble");
    const text = host.querySelector(".scrub-text");
    return chart && line && dot && bubble && text && text.firstChild ? { chart, line, dot, bubble, text } : null;
  }

  // Draws the scrub marks for the current position on a chart model (default:
  // the one on screen, mid-tween the frame shown). Called after every render
  // and every tween frame, so a new reading moves the marks along the curve
  // and a morph (which resets the markup's classes and text) never drops them.
  _scrubApply(m = this._chartCur || this._chartShown) {
    const s = this._scrub;
    if (!s) return;
    const els = this._scrubParts();
    const r = els && m ? scrubValue(m, s.frac) : null;
    if (!els || !r) {
      if (els) this._scrubHide(els);
      return;
    }
    s.el = els.chart; // the node may have been replaced by a render
    const loc = this._loc();
    const pct = (v) => `${(v * 100).toFixed(2)}%`;
    const fc = r.forecast;
    const value = `${fc ? "≈" : ""}${fmt(r.v, 1, loc)}${NB}${m.unit || loc.unit}`;
    const label = `${fc ? `${loc.t.forecast}${NB}` : ""}${clock(new Date(r.t), loc)} · ${value}`;
    for (const el of [els.line, els.dot, els.bubble]) el.className = `${el.className.split(" ")[0]} on${fc ? " fc" : ""}`;
    if (els.text.firstChild.nodeValue !== label) els.text.firstChild.nodeValue = label;
    let low = r.y < 0.22;
    let side = 0;
    let top = null;
    // The target / band / pre-alarm labels stay readable: the bubble takes
    // the other row when it would cover one of them (measured, no layout
    // shift - everything is absolutely positioned).
    const host = els.chart;
    if (typeof host.getBoundingClientRect === "function" && typeof host.querySelectorAll === "function") {
      const cr = host.getBoundingClientRect();
      const rects = [...host.querySelectorAll(".mark")].map((el) => el.getBoundingClientRect());
      const bw = els.bubble.offsetWidth;
      const bh = els.bubble.offsetHeight;
      ({ low, side, top } = scrubPlace(cr, rects, { w: bw, h: bh }, r.x, r.y, low));
    }
    if (low && top === null) els.bubble.className += " low";
    els.bubble.style.top = top === null ? "" : `${top.toFixed(1)}px`;
    if (side) els.bubble.className += side > 0 ? " side-r" : " side-l";
    els.line.style.left = pct(r.x);
    els.dot.style.left = pct(r.x);
    els.dot.style.top = pct(r.y);
    // Centred: the bubble's own width moves with x (left edge at 0 %, right
    // edge at 100 %, no measuring). Beside the line: its edge at the line.
    els.bubble.style.left = pct(r.x);
    els.bubble.style.transform = side > 0 ? "none" : side < 0 ? "translateX(-100%)" : `translateX(-${pct(r.x)})`;
  }

  _scrubHide(els) {
    for (const el of [els.line, els.dot, els.bubble]) el.className = el.className.split(" ")[0];
  }

  // Fraction of the chart width under the pointer.
  _scrubFrac(ev, chart) {
    if (!chart || typeof chart.getBoundingClientRect !== "function") return null;
    const r = chart.getBoundingClientRect();
    if (!(r.width > 0) || !Number.isFinite(ev.clientX)) return null;
    return Math.min(1, Math.max(0, (ev.clientX - r.left) / r.width));
  }

  _scrubChart(ev) {
    const t = ev && ev.target;
    return t && typeof t.closest === "function" ? t.closest(".chart") : null;
  }

  _scrubSet(ev, chart) {
    const frac = this._scrubFrac(ev, chart);
    if (frac === null) return;
    this._scrub = { el: chart, id: ev.pointerId, type: ev.pointerType, frac };
    this._scrubApply();
  }

  _scrubDown(ev) {
    if (ev.pointerType === "mouse" && ev.button !== undefined && ev.button !== 0) return;
    const chart = this._scrubChart(ev);
    if (!chart || !this._chartShown) return;
    const cur = this._scrub;
    // A second finger does not take the scrub over.
    if (cur && cur.type !== "mouse" && ev.pointerType !== "mouse" && ev.pointerId !== cur.id) return;
    this._scrubSet(ev, chart);
    // The finger may be lifted over a replaced node: end on the window too.
    if (this._scrub && ev.pointerType !== "mouse" && typeof globalThis.addEventListener === "function") {
      globalThis.addEventListener("pointerup", this._scrubEndBound);
      globalThis.addEventListener("pointercancel", this._scrubEndBound);
    }
  }

  _scrubMove(ev) {
    if (ev.pointerType === "mouse") {
      // Hover: follows the mouse over the chart (no button needed).
      const chart = this._scrubChart(ev);
      if (chart && this._chartShown) this._scrubSet(ev, chart);
      else if (this._scrub) this._scrubEnd();
      return;
    }
    const s = this._scrub;
    if (!s || (s.id !== undefined && ev.pointerId !== s.id)) return;
    const frac = this._scrubFrac(ev, s.el);
    if (frac === null) return;
    s.frac = frac;
    this._scrubApply();
  }

  // Finger or pen up / cancelled (a vertical swipe becomes a scroll: cancel):
  // gone at once. A mouse button released keeps the hover.
  _scrubUp(ev) {
    if (ev.pointerType === "mouse" && ev.type === "pointerup") return;
    const s = this._scrub;
    // Another pointer's up / cancel does not end this scrub.
    if (s && s.id !== undefined && ev.pointerId !== undefined && ev.pointerId !== s.id) return;
    this._scrubEnd();
  }

  _scrubOut(ev) {
    const s = this._scrub;
    if (!s || s.type !== "mouse") return;
    const to = ev.relatedTarget;
    if (to && s.el && typeof s.el.contains === "function" && s.el.contains(to)) return;
    this._scrubEnd();
  }

  _scrubEnd() {
    if (typeof globalThis.removeEventListener === "function") {
      globalThis.removeEventListener("pointerup", this._scrubEndBound);
      globalThis.removeEventListener("pointercancel", this._scrubEndBound);
    }
    if (!this._scrub) return;
    this._scrub = null;
    const els = this._scrubParts();
    if (els) this._scrubHide(els);
    // A structure change deferred during the scrub.
    if (this._html === null && this._connected) this._render();
  }
}

// Positions of one chart frame (markup and tween): label places, band, the
// "now" label, the arrow and the dot in % of the chart.
function chartFrame(m, g) {
  let band = null;
  if (m.range) {
    const [yHi, yLo] = g.extraY;
    band = { top: Math.min(yHi, yLo), bottom: Math.max(yHi, yLo) };
  }
  const ys = { band: band && band.top, goal: g.goalY, pre: m.pre ? g.extraY[0] : null };
  const labels = placeLabels((m.labels || []).map((l) => ({ y: ys[l.kind], side: l.side })));
  const nowPct = g.tail && g.nowX !== null ? (g.nowX / CHART_W) * 100 : null;
  return {
    band,
    labels,
    nowPct,
    nowLabel: nowPct !== null && nowPct > 18 && nowPct < 82,
    arrowPct: m.capped && g.tail && g.tipY !== null ? (g.tipY / CHART_H) * 100 : null,
    dotPct: [(g.dot[0] / CHART_W) * 100, (g.dot[1] / CHART_H) * 100],
  };
}

// ------------------------------------------------------------ editor

// Visual editor: the thermometer device (HA device selector limited to this
// integration via ha-form; a plain text field when ha-form is not loaded).
// Empty = the only configured thermometer. Picking a device drops `entity`.
class InkbirdCookCardEditor extends HTMLElement {
  constructor() {
    super();
    this.attachShadow({ mode: "open" });
    this._config = {};
    this._hass = null;
    this._form = null;
    this._waiting = false;
    this.shadowRoot.addEventListener("change", (ev) => {
      const el = ev.target;
      if (el && el.dataset && el.dataset.field === "device_id") this._changed(String(el.value || "").trim());
    });
  }

  setConfig(config) {
    this._config = { ...(config || {}) };
    this._render();
  }

  set hass(hass) {
    this._hass = hass;
    this._render();
  }

  get hass() {
    return this._hass;
  }

  // Device shown: the configured one, else the device of `entity`.
  _deviceId() {
    if (this._config.device_id) return this._config.device_id;
    if (!this._config.entity) return "";
    return findEntities(this._hass, { entity: this._config.entity }).deviceId || "";
  }

  _changed(deviceId) {
    const config = { ...this._config };
    delete config.entity;
    if (deviceId) config.device_id = deviceId;
    else delete config.device_id;
    if (JSON.stringify(config) === JSON.stringify(this._config)) return;
    this._config = config;
    this.dispatchEvent(new CustomEvent("config-changed", { detail: { config }, bubbles: true, composed: true }));
  }

  _render() {
    const root = this.shadowRoot;
    const { t } = localeOf(this._hass);
    const value = this._deviceId();
    if (customElements.get("ha-form")) {
      if (!this._form) {
        this._form = document.createElement("ha-form");
        this._form.addEventListener("value-changed", (ev) => {
          const v = ev && ev.detail && ev.detail.value;
          this._changed((v && v.device_id) || "");
        });
        // Set once: a new schema or function on every hass update would make
        // ha-form re-render its selector each time. The texts follow the
        // current language when ha-form asks.
        this._form.schema = [{ name: "device_id", selector: { device: { filter: { integration: DOMAIN } } } }];
        this._form.computeLabel = () => localeOf(this._hass).t.editorDevice;
        this._form.computeHelper = () => localeOf(this._hass).t.editorHelp;
        root.innerHTML = "";
        root.appendChild(this._form);
      }
      this._form.hass = this._hass;
      if (!this._formData || this._formData.device_id !== (value || undefined)) {
        this._formData = { device_id: value || undefined };
        this._form.data = this._formData;
      }
      return;
    }
    // Fallback: text field; ha-form may still be loading - switch when it is.
    const field = root.querySelector && root.querySelector('[data-field="device_id"]');
    if (field) {
      if (root.activeElement !== field) field.value = value;
    } else {
      root.innerHTML = `<style>label { display: grid; gap: 4px; font: inherit; color: var(--primary-text-color); } input { min-height: 44px; box-sizing: border-box; border-radius: 8px; border: 1px solid var(--divider-color); background: var(--secondary-background-color); color: var(--primary-text-color); font: inherit; padding: 0 12px; } small { color: var(--secondary-text-color); }</style>
        <label>${esc(t.editorFallback)}<input data-field="device_id" value="${esc(value)}" autocomplete="off"><small>${esc(t.editorHelp)}</small></label>`;
    }
    if (!this._waiting && typeof customElements.whenDefined === "function") {
      this._waiting = true;
      customElements.whenDefined("ha-form").then(() => this._render(), () => {});
    }
  }
}

InkbirdCookCard.logic = {
  DOMAIN,
  groupsOf,
  groupOfFood,
  isSingle,
  foodAt,
  LEVEL_BOX,
  searchKey,
  searchFoods,
  recentItems,
  shortName,
  foodTemps,
  trackFrac,
  trackValue,
  trackHandles,
  trackNearest,
  trackSet,
  fixPre,
  preFromC,
  preToC,
  initialDoneness,
  LIMITS,
  findEntities,
  startPayload,
  ovenInput,
  etaView,
  localeOf,
  unitOf,
  fmt,
  clock,
  remainingText,
  remainingMinutes,
  runtimeView,
  smoothSeries,
  monoPath,
  stallSpans,
  chartExtras,
  rollHtml,
  fadeHtml,
  rollTo,
  fadeTo,
  motionOk,
  partBuilder,
  FOOD_ICONS,
  ICONS,
  foodIcon,
  donenessHolds,
  historyPoints,
  curveGeometry,
  morphPart,
  sameShape,
  copyValues,
  chartGeometry,
  placeLabels,
  scrubValue,
  scrubPlace,
  SCRUB_GAP,
  tweenPoints,
  tweenChart,
  chartTweenPlan,
  ease,
  forecastPoints,
  reanchorForecast,
  preAlarmKey,
  preAlarmDelta,
  updatePayload,
  customMode,
  storedDoneness,
  storeDoneness,
  initialDoneness,
  timerView,
  durationText,
  DONENESS_STORE,
  STRINGS,
  STYLE,
};

if (!customElements.get("inkbird-cook-card")) {
  customElements.define("inkbird-cook-card", InkbirdCookCard);
}
if (!customElements.get("inkbird-cook-card-editor")) {
  customElements.define("inkbird-cook-card-editor", InkbirdCookCardEditor);
}

window.customCards = window.customCards || [];
if (!window.customCards.some((c) => c.type === "inkbird-cook-card")) {
  window.customCards.push({
    type: "inkbird-cook-card",
    name: "Inkbird Thermometer – Cook card",
    description: "Cook with an Inkbird thermometer: presets, progress, finish time, curve, timer",
    preview: false,
  });
}

console.info(`%c INKBIRD-COOK-CARD %c ${CARD_VERSION} `, "font-weight: bold", "");
