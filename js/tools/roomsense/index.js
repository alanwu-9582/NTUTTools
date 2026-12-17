// js/tools/roomsense/index.js — RoomSense: IoT smart-classroom finder (demo prototype).
//
// Real classroom schedules (data/ntut-rooms.json) + simulated sensor nodes in every room
// (mmWave radar, CO₂, temperature/humidity, sound, light). The point of the demo: a room the
// timetable calls "free" can still be taken, and the sensors catch it.
//
// Layout and controls follow _DOCS/Design/介面設計規範.md: content left, a fixed-width
// settings column right, controls picked by value type (§5), status bar at the bottom.
// Search and time selection (single slot / multiple slots) work like the room-info tool.
//
// shortcut: all sensor data is simulated in the browser; swap createSimulation() for a real
// feed (MQTT/HTTP from the ESP32 nodes) when hardware exists.
// shortcut: tooltips use the native title attribute, not the spec's self-drawn tooltip (§4.15).
// shortcut: the multi-slot dialog reuses the site's modal + room-info's timetable picker, so it
// wears the site theme rather than the spec tokens; restyle if the spec must cover dialogs too.

import { el } from "../kit.js";
import { normalizeText, debounce, highlightTerms, queryTerms } from "../../utils/utils.js";
import { openModal, closeModal } from "../../ui/modal.js";
import {
  loadRooms, currentSlot, buildingOf, entriesAt, courseLine, sortSlots,
} from "../room-info/rooms.js";
import { DAY_ORDER, timetablePicker, timetableStyles, slotKey } from "../timetable.js";
import {
  createSimulation, evaluate, compareResults, activityLevel, SCENARIOS,
} from "./sensors.js";

export const styles = [timetableStyles, new URL("./roomsense.css", import.meta.url).href];
export const meta = { title: "RoomSense" };

const TICK_MS = 3000;
const PAGE = 12; // divisible by 1/2/3/4/6 columns, so the first page is always a full rectangle
const DAYS_EN = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const BUILDING_EN = {
  一教: "First Academic Building", 二教: "Second Academic Building", 三教: "Third Academic Building",
  四教: "Fourth Academic Building", 五教: "Fifth Academic Building", 六教: "Sixth Academic Building",
  綜科: "General Science Building", 共同: "Common Science Building", 科研大樓: "Research Building",
};
const SCENARIO_SHORT = { normal: "Normal", activity: "Activity", hot: "Hot", stuffy: "Stuffy", offline: "Offline" };
const DISCLAIMER = "Schedules are the real NTUT timetable snapshot. Sensor readings, occupancy rules and scoring weights are simulated proposals, not measured data. Classroom access permission is not verified.";

const buildingName = (key) => BUILDING_EN[key] || key;
const minutesOf = (time) => { const [h, m] = time.split(":").map(Number); return h * 60 + m; };
/** "3|1" → "Wed P1" */
const slotName = (key) => { const [d, p] = key.split("|"); return `${DAYS_EN[d].slice(0, 3)} P${p}`; };

/** "三教302" → 3, "科研1201" → 12, "一教1F(e)" → 1. */
function floorOf(room) {
  const m = /(\d)F/.exec(room.name) || /(\d{1,2})\d{2}(?!\d)/.exec(room.name);
  return m ? Number(m[1]) : null;
}

/* ============================ controls (spec §4) ============================ */

function btn(label, { variant = "secondary", onClick, title, key } = {}) {
  return el("button", { type: "button", class: `rs-btn is-${variant}`, onclick: onClick, title, dataset: key ? { focusKey: key } : null }, label);
}

/** Segmented control: equal-width segments, arrow keys move the selection (§4.2). */
function segmented(items, { value, onChange, label }) {
  const host = el("div", { class: "rs-seg", role: "radiogroup", "aria-label": label });
  const nodes = items.map((item) => el("button", {
    type: "button", role: "radio", class: "rs-seg-item", title: item.title,
    onclick: () => { host.set(item.value); onChange(item.value); },
  }, item.label));
  host.set = (next) => nodes.forEach((node, i) => {
    const on = items[i].value === next;
    node.setAttribute("aria-checked", String(on));
    node.tabIndex = on ? 0 : -1;
  });
  host.addEventListener("keydown", (e) => {
    const dir = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[e.key];
    if (!dir) return;
    e.preventDefault();
    const at = nodes.indexOf(document.activeElement);
    const next = nodes[(at + dir + nodes.length) % nodes.length];
    next.focus();
    next.click();
  });
  host.append(...nodes);
  host.set(value);
  return host;
}

/**
 * Stepper for ordered values with more than 5 steps (§4.3).
 * The middle is a native <select>, so clicking it lists every option with the current one checked.
 */
function stepper(options, { value, onChange, label }) {
  const sel = el("select", { class: "rs-step-value", "aria-label": label },
    options.map((o) => el("option", { value: String(o.value) }, o.label)));
  const at = () => options.findIndex((o) => String(o.value) === sel.value);
  const go = (i) => { host.set(options[i].value); onChange(options[i].value); };
  const prev = el("button", { type: "button", class: "rs-step-arrow", "aria-label": `Previous ${label.toLowerCase()}`, onclick: () => go(at() - 1) }, "‹");
  const next = el("button", { type: "button", class: "rs-step-arrow", "aria-label": `Next ${label.toLowerCase()}`, onclick: () => go(at() + 1) }, "›");
  sel.addEventListener("change", () => { host.set(sel.value); onChange(options[at()].value); });
  const host = el("div", { class: "rs-step" }, prev, sel, next);
  host.set = (v) => {
    sel.value = String(v);
    prev.disabled = at() <= 0;
    next.disabled = at() >= options.length - 1;
  };
  host.set(value);
  return host;
}

/** Dropdown for unordered or many options (§4.6). */
function dropdown(options, { value, onChange, label }) {
  const sel = el("select", { "aria-label": label, onchange: () => onChange(sel.value) },
    options.map((o) => el("option", { value: o.value }, o.label)));
  sel.value = value;
  const host = el("span", { class: "rs-select" }, sel);
  host.control = sel;
  return host;
}

/** Switch row: text left, capsule switch right; the whole row toggles (§4 Switch). */
function switchRow(label, { checked, onChange }) {
  const row = el("button", { type: "button", role: "switch", class: "rs-switch-row", "aria-checked": String(checked) },
    el("span", {}, label),
    el("span", { class: "rs-switch", "aria-hidden": "true" }, el("span", { class: "rs-switch-thumb" })));
  row.addEventListener("click", () => {
    const on = row.getAttribute("aria-checked") !== "true";
    row.setAttribute("aria-checked", String(on));
    onChange(on);
  });
  return row;
}

const field = (label, control) => el("div", { class: "rs-field" }, el("span", { class: "rs-field-label" }, label), control);
const pair = (a, b) => el("div", { class: "rs-pair" }, a, b);
const section = (title, ...children) => el("section", { class: "rs-section" }, el("h3", { class: "rs-section-title" }, title), ...children);

/* ============================ tool ============================ */

export async function mount(host) {
  let data;
  try {
    data = await loadRooms();
  } catch (error) {
    host.appendChild(el("div", { class: "banner banner-danger" }, error.message));
    return null;
  }

  const sim = createSimulation(data.rooms);
  const now = currentSlot(data);
  const prefs = {
    purpose: "rest", query: "", duration: 60, maxTemp: 28, quiet: true, emptyOnly: false,
    day: now.day, period: now.period,
    slots: new Set(), // multi-slot query; when non-empty it replaces day/period (like room-info)
  };
  const ui = { tab: "find", room: null, limit: PAGE, consoleRoom: null, lastTick: Date.now() };

  const multi = () => prefs.slots.size > 0;
  const activeSlots = () => (multi() ? sortSlots(data, prefs.slots) : [slotKey(prefs.day, prefs.period)]);
  const periodOf = (key) => data.periods[data.periodAt.get(key)];

  /** What evaluate() needs. Single slot: real clock if it is the live period. */
  function slot() {
    if (multi()) {
      const keys = activeSlots();
      const [day, period] = keys[0].split("|");
      return { keys, day: Number(day), period, minute: minutesOf(periodOf(period).start) };
    }
    const live = now.live && prefs.day === now.day && prefs.period === now.period;
    const d = new Date();
    const minute = live ? d.getHours() * 60 + d.getMinutes() : minutesOf(periodOf(prefs.period).start);
    return { day: prefs.day, period: prefs.period, minute };
  }
  const judge = (room) => evaluate(data, sim.get(room), room, slot(), prefs);

  /** Courses held in the selected slot(s): [{ key, course }]. */
  const classesAt = (room) => activeSlots().flatMap((key) => {
    const [day, period] = key.split("|");
    return entriesAt(data, room, Number(day), period).map((course) => ({ key, course }));
  });

  /* ---------------- settings column: time (like room-info) ---------------- */

  const dayStep = stepper(DAY_ORDER.map((d) => ({ value: d, label: DAYS_EN[d] })), {
    value: prefs.day, label: "Day", onChange: (v) => { prefs.day = Number(v); timeChanged(); },
  });
  const periodStep = stepper(data.periods.map((p) => ({ value: p.key, label: `P${p.key} · ${p.start}` })), {
    value: prefs.period, label: "Period", onChange: (v) => { prefs.period = v; timeChanged(); },
  });
  const nowBtn = btn("Back to Now", {
    variant: "primary",
    onClick: () => { prefs.day = now.day; prefs.period = now.period; dayStep.set(now.day); periodStep.set(now.period); timeChanged(); },
    title: `Jump to ${now.live ? "the current" : "the next"} period`,
  });
  const singleTime = el("div", { class: "rs-stack" },
    pair(field("Day", dayStep), field("Period", periodStep)),
    pair(nowBtn, btn("Multiple Slots…", { onClick: openSlotPicker, title: "Find rooms free in every slot you pick" })));

  const slotChips = el("div", { class: "rs-chips" });
  const multiTime = el("div", { class: "rs-stack" },
    slotChips,
    pair(
      btn("Edit Slots…", { onClick: openSlotPicker }),
      btn("Single Slot", { onClick: () => { prefs.slots = new Set(); timeChanged(); } })));

  const durationSection = section("Duration",
    segmented([30, 60, 90, 120].map((m) => ({ value: m, label: `${m} min` })), {
      value: prefs.duration, label: "Duration", onChange: (v) => { prefs.duration = v; refresh(); },
    }));

  function timeChanged() {
    const atNow = prefs.day === now.day && prefs.period === now.period;
    nowBtn.disabled = atNow;
    nowBtn.textContent = atNow ? "Showing Now" : "Back to Now";
    // Multi-slot hides the single selectors: two sets of conditions on screen make people guess which applies.
    singleTime.hidden = multi();
    multiTime.hidden = !multi();
    durationSection.hidden = multi();
    slotChips.replaceChildren(...activeSlots().map((key) => el("span", { class: "rs-chip" }, slotName(key))));
    ui.limit = PAGE;
    if (ui.tab === "console") fillConsoleRooms();
    refresh();
  }

  /** Same dialog as room-info: edits a copy, only "Apply" commits. */
  function openSlotPicker() {
    const draft = new Set(multi() ? prefs.slots : [slotKey(prefs.day, prefs.period)]);
    const summary = el("p", { class: "tool-note" });
    const apply = el("button", { type: "button", class: "btn btn-primary" }, "Apply");
    const sync = () => {
      summary.textContent = draft.size ? `${draft.size} selected: ${sortSlots(data, draft).map(slotName).join(", ")}` : "No slot selected.";
      apply.disabled = draft.size === 0;
    };
    const grid = timetablePicker({ periods: data.periods, selected: draft, onChange: sync });
    const clear = el("button", { type: "button", class: "btn btn-ghost" }, "Clear All");
    clear.addEventListener("click", () => { draft.clear(); grid.repaint(); sync(); });
    apply.addEventListener("click", () => {
      prefs.slots = new Set(draft);
      // One slot picked is just a single-slot query.
      if (prefs.slots.size === 1) {
        const [d, p] = [...prefs.slots][0].split("|");
        prefs.day = Number(d); prefs.period = p; dayStep.set(prefs.day); periodStep.set(p);
        prefs.slots = new Set();
      }
      closeModal();
      timeChanged();
    });
    sync();
    openModal({
      title: "Select Time Slots",
      body: el("div", { class: "rs-picker" }, grid, summary),
      footer: el("div", { class: "rs-picker-foot" }, clear, apply),
      maxWidth: "760px",
    });
  }

  const timeSection = section("Time", singleTime, multiTime);

  /* ---------------- settings column: search preferences ---------------- */

  const search = el("input", {
    type: "search", class: "rs-input", placeholder: "Room or building, e.g. 三教 or 302",
    "aria-label": "Search classrooms", autocomplete: "off", spellcheck: "false",
    oninput: debounce(() => { prefs.query = search.value; ui.limit = PAGE; ui.room = null; refresh(); }, 80),
  });

  const findSettings = el("div", { class: "rs-settings-group" },
    section("Search", search),
    section("Purpose",
      segmented([
        { value: "rest", label: "Rest" }, { value: "study", label: "Study" }, { value: "group", label: "Group", title: "Group discussion" },
      ], { value: prefs.purpose, label: "Purpose", onChange: (v) => { prefs.purpose = v; refresh(); } })),
    durationSection,
    section("Comfort",
      pair(
        field("Max temperature", stepper(Array.from({ length: 11 }, (_, i) => ({ value: 22 + i, label: `${22 + i} °C` })), {
          value: prefs.maxTemp, label: "Max temperature", onChange: (v) => { prefs.maxTemp = Number(v); refresh(); },
        })),
        field("Occupancy", segmented([
          { value: false, label: "Low", title: "Low occupancy or empty" }, { value: true, label: "Empty", title: "Possibly empty only" },
        ], { value: false, label: "Occupancy", onChange: (v) => { prefs.emptyOnly = v; refresh(); } }))),
      switchRow("Prefer a quiet environment", { checked: prefs.quiet, onChange: (v) => { prefs.quiet = v; refresh(); } })),
  );

  /* ---------------- settings column: simulation console ---------------- */

  const consoleRoomSel = dropdown([], { value: "", label: "Device", onChange: (v) => { ui.consoleRoom = data.roomByCode.get(v); refresh(); } });
  const scenarioSeg = segmented(Object.entries(SCENARIOS).map(([value, s]) => ({ value, label: SCENARIO_SHORT[value], title: s.label })), {
    value: "normal", label: "Scenario",
    onChange: (v) => { sim.setScenario(ui.consoleRoom, v); sim.tick(); ui.lastTick = Date.now(); refresh(); },
  });
  const consoleSettings = el("div", { class: "rs-settings-group" },
    section("Device", consoleRoomSel),
    section("Scenario", scenarioSeg));

  function fillConsoleRooms() {
    const free = candidates().filter((room) => judge(room).window.free);
    const rooms = free.length ? free : data.rooms;
    if (!ui.consoleRoom || !rooms.includes(ui.consoleRoom)) {
      ui.consoleRoom = rooms.map((room) => ({ room, r: judge(room) })).sort((a, b) => compareResults(a.r, b.r))[0].room;
    }
    consoleRoomSel.control.replaceChildren(...rooms.map((room) => el("option", { value: room.code }, `${room.name} · ${sim.get(room).id}`)));
    consoleRoomSel.control.value = ui.consoleRoom.code;
  }

  /* ---------------- content: shared pieces ---------------- */

  /** Typed search like room-info: every term must appear in the short name, full name or building. */
  function candidates() {
    const terms = queryTerms(prefs.query);
    if (!terms.length) return data.rooms;
    return data.rooms.filter((room) => {
      const hay = normalizeText(`${room.name} ${room.full} ${buildingName(buildingOf(room))}`);
      return terms.every((t) => hay.includes(t));
    });
  }

  const badge = (r) => el("span", { class: `rs-badge is-${r.tone}` }, el("span", { class: "rs-dot", "aria-hidden": "true" }), r.status);
  const metric = (label, value, cls = "rs-metric") => el("div", { class: cls }, el("span", { class: "rs-metric-label" }, label), el("span", { class: "rs-metric-value" }, value));
  const reading = (device, offline) => {
    const v = (text) => (offline ? "—" : text);
    const { temp, humidity, co2, noise, light, radar } = device.reading;
    return {
      temp: v(`${temp.toFixed(1)} °C`), humidity: v(`${Math.round(humidity)} %`), co2: v(`${Math.round(co2)} ppm`),
      noise: v(`${Math.round(noise)} dBA`), light: v(`${Math.round(light)} lx`), radar: v(activityLevel(radar)),
    };
  };
  const freeLabel = (r) => (r.window.multi ? `${activeSlots().length} slots` : `${r.window.minutes} min`);

  /* ---------------- content: explorer ---------------- */

  function card(room, r, terms) {
    const v = reading(sim.get(room), r.occupancy === "Unknown");
    const classes = classesAt(room);
    return el("button", {
      type: "button", class: `rs-card${r.window.free ? "" : " is-busy"}`, dataset: { focusKey: room.code },
      title: classes.length ? classes.map(({ key, course }) => `${slotName(key)} · ${courseLine(course)}`).join("\n") : r.reasons.join(" "),
      onclick: () => { ui.room = room; refresh(); },
    },
      el("div", { class: "rs-card-head" },
        el("div", { class: "rs-card-titles" },
          el("span", { class: "rs-card-name", html: highlightTerms(room.name, terms) }),
          el("span", { class: "rs-card-sub", html: highlightTerms(`${buildingName(buildingOf(room))}${room.seats ? ` · ${room.seats} seats` : ""}`, terms) })),
        badge(r)),
      classes.length
        // Current course instead of occupancy, like room-info's "有課" pill.
        ? el("div", { class: "rs-card-course" }, classes[0].course.name,
          classes.length > 1 ? el("span", { class: "rs-card-more" }, ` +${classes.length - 1}`) : null)
        : el("div", { class: "rs-card-occ" },
          el("span", {}, r.occupancy === "Unknown" ? "Unknown status" : `${r.occupancy} occupancy`),
          r.status === "Recommended" ? el("span", { class: "rs-card-score", title: "Suitability score" }, `${r.score}`) : null),
      el("div", { class: "rs-card-metrics" },
        metric("Temp.", v.temp), metric("CO₂", v.co2), metric("Noise", v.noise), metric("Free", r.window.free ? freeLabel(r) : "—")),
    );
  }

  /** When the last row is short, the last card spans the gap so the grid stays a rectangle (§4.9). */
  function fillTail(grid) {
    const cards = grid.children;
    if (!cards.length) return;
    for (const c of cards) c.style.gridColumn = "";
    const cols = getComputedStyle(grid).gridTemplateColumns.split(" ").length;
    const rem = cards.length % cols;
    if (rem) cards[cards.length - 1].style.gridColumn = `span ${cols - rem + 1}`;
  }
  const tailObserver = new ResizeObserver((entries) => entries.forEach((e) => fillTail(e.target)));

  function explorer() {
    const terms = queryTerms(prefs.query);
    const evaluated = candidates()
      .map((room) => ({ room, r: judge(room) }))
      .filter(({ r }) => !prefs.emptyOnly || r.occupancy === "Possibly empty" || r.status !== "Recommended")
      .sort((a, b) => compareResults(a.r, b.r));
    const free = evaluated.filter(({ r }) => r.window.free).length;
    const recommended = evaluated.filter(({ r }) => r.status === "Recommended").length;
    ui.counts = `${evaluated.length} rooms · ${free} free by schedule · ${recommended} recommended`;

    const head = el("div", { class: "rs-content-head" },
      el("div", {},
        el("h2", { class: "rs-large" }, "Explore Classrooms"),
        el("div", { class: "rs-subtitle" },
          el("strong", {}, String(recommended)), " recommended · ", el("strong", {}, String(free)), ` free ${multi() ? `in all ${activeSlots().length} slots` : "by schedule"} · ${evaluated.length} rooms`)));

    if (!evaluated.length) {
      return [head, el("div", { class: "rs-empty" },
        el("div", { class: "rs-empty-title" }, "No matching classrooms"),
        el("div", { class: "rs-empty-msg" }, "Try a building name or room number, e.g. 三教 or 302."))];
    }
    const grid = el("div", { class: "rs-grid" }, evaluated.slice(0, ui.limit).map(({ room, r }) => card(room, r, terms)));
    tailObserver.disconnect();
    tailObserver.observe(grid);
    return [
      head,
      grid,
      evaluated.length > ui.limit
        ? btn(`Show All ${evaluated.length}`, { key: "show-all", onClick: () => { ui.limit = Infinity; refresh(); } })
        : null,
    ];
  }

  /* ---------------- content: details ---------------- */

  function scheduleBar(room, day) {
    const picked = new Set(activeSlots());
    return el("div", { class: "rs-sched", role: "list", "aria-label": `${DAYS_EN[day]} schedule` }, data.periods.map((p) => {
      const entries = entriesAt(data, room, day, p.key);
      const busy = entries.length > 0;
      const current = picked.has(slotKey(day, p.key));
      return el("div", {
        role: "listitem",
        class: `rs-sched-cell${busy ? " is-busy" : ""}${current ? " is-now" : ""}`,
        title: `Period ${p.key} · ${p.start}–${p.end} · ${busy ? entries.map(courseLine).join(" / ") : "Free"}${current ? " · selected" : ""}`,
      }, el("span", { class: "rs-sched-time" }, p.start), el("span", {}, busy ? "Class" : "Free"));
    }));
  }

  function co2Chart(history) {
    const W = 560, H = 160, L = 44, lo = 400, hi = 1500;
    const y = (v) => H - 18 - ((Math.min(hi, Math.max(lo, v)) - lo) / (hi - lo)) * (H - 30);
    const x = (i) => L + (i / Math.max(1, history.length - 1)) * (W - L - 8);
    const grid = [400, 600, 800, 1000, 1200, 1400].map((v) =>
      `<line x1="${L}" x2="${W - 8}" y1="${y(v)}" y2="${y(v)}" class="rs-chart-grid"/><text x="${L - 6}" y="${y(v) + 4}" class="rs-chart-axis">${v}</text>`).join("");
    const pts = history.map((h, i) => `${x(i).toFixed(1)},${y(h.co2).toFixed(1)}`).join(" ");
    const dots = history.map((h, i) =>
      `<circle cx="${x(i).toFixed(1)}" cy="${y(h.co2).toFixed(1)}" r="5" class="rs-chart-hit"><title>CO₂: ${Math.round(h.co2)} ppm</title></circle>`).join("");
    const span = Math.round((history.length * TICK_MS) / 1000);
    return el("div", {
      class: "rs-chart",
      html: `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="CO₂ over the last ${span} seconds">${grid}
        <line x1="${L}" x2="${W - 8}" y1="${y(1000)}" y2="${y(1000)}" class="rs-chart-limit"/>
        <polyline points="${pts}" class="rs-chart-line"/>${dots}
        <text x="${L}" y="${H - 2}" class="rs-chart-axis" style="text-anchor:start">−${span} s</text>
        <text x="${W - 8}" y="${H - 2}" class="rs-chart-axis">now</text></svg>`,
    });
  }

  function details(room) {
    const device = sim.get(room);
    const r = judge(room);
    const offline = r.occupancy === "Unknown";
    const v = reading(device, offline);
    const ago = Math.round((Date.now() - device.updated) / 1000);
    const floor = floorOf(room);
    const classes = classesAt(room);
    const days = [...new Set(activeSlots().map((key) => Number(key.split("|")[0])))];
    ui.counts = `Device ${device.id} · ${offline ? "Disconnected" : "Online"} · last reading ${ago} s ago`;

    const scheduleTitle = (day) => {
      if (multi() || day !== prefs.day) return `${DAYS_EN[day]} schedule`;
      if (!r.window.free) return `${DAYS_EN[day]} schedule · Class in session`;
      return `${DAYS_EN[day]} schedule · ${r.window.next ? `Next class ${r.window.next.start}` : "No more classes today"}`;
    };

    return [
      btn("‹ All Classrooms", { variant: "plain", key: "back", onClick: () => { ui.room = null; refresh(); } }),
      el("div", { class: "rs-content-head" },
        el("div", {},
          el("h2", { class: "rs-large" }, `Classroom ${room.name}`),
          el("div", { class: "rs-subtitle", title: room.full },
            [buildingName(buildingOf(room)), floor ? `Floor ${floor}` : null, room.seats ? `${room.seats} seats` : null].filter(Boolean).join(" · "))),
        badge(r)),
      // Current course for the selected slot(s), like room-info's 現在 / 接下來 card.
      el("div", { class: `rs-group rs-current${classes.length ? " is-busy" : ""}` },
        el("span", { class: "rs-group-label" }, multi() ? `Classes in ${activeSlots().length} selected slots` : `Current class · ${slotName(activeSlots()[0])} ${periodOf(prefs.period).start}–${periodOf(prefs.period).end}`),
        classes.length
          ? classes.map(({ key, course }) => el("div", { class: "rs-current-row" },
            multi() ? el("span", { class: "rs-current-slot" }, slotName(key)) : null,
            el("span", { class: "rs-current-name" }, course.name),
            el("span", { class: "rs-current-class" }, (course.classes || []).join("、"))))
          : el("div", { class: "rs-current-name is-none" }, "No class scheduled")),
      el("div", { class: "rs-tiles is-3" },
        metric("Estimated occupancy", r.occupancy, "rs-tile"),
        metric(multi() ? "Free in selected slots" : "Scheduled free time", r.window.free ? freeLabel(r) : "In class", "rs-tile"),
        metric("Suitability score", `${r.score} / 100`, "rs-tile")),
      el("div", { class: `rs-group rs-reason is-${r.tone}` },
        el("h3", { class: "rs-title3" }, r.status === "Recommended" ? "Why we recommend this room" : "Why this room is not recommended"),
        el("p", {}, r.reasons.join(" "))),
      el("h3", { class: "rs-title2" }, "Environmental Conditions"),
      el("div", { class: "rs-tiles is-3" },
        metric("Temperature", v.temp, "rs-tile"), metric("Humidity", v.humidity, "rs-tile"), metric("CO₂", v.co2, "rs-tile"),
        metric("Noise", v.noise, "rs-tile"), metric("Light", v.light, "rs-tile"), metric("Radar activity", v.radar, "rs-tile")),
      ...days.flatMap((day) => [el("h3", { class: "rs-title2" }, scheduleTitle(day)), scheduleBar(room, day)]),
      el("div", { class: "rs-group" },
        el("div", { class: "rs-group-head" }, el("h3", { class: "rs-title3" }, "CO₂ Trend"), el("span", { class: "rs-caption" }, "ppm · dashed line 1,000 ppm")),
        co2Chart(device.history)),
    ];
  }

  /* ---------------- content: simulation console ---------------- */

  function consoleView() {
    const room = ui.consoleRoom;
    const device = sim.get(room);
    const r = judge(room);
    const v = reading(device, r.occupancy === "Unknown");
    scenarioSeg.set(device.scenario);
    ui.counts = `Device ${device.id} · ${room.name} · Demo mode`;
    return [
      el("div", { class: "rs-content-head" },
        el("div", {},
          el("h2", { class: "rs-large" }, "IoT Simulation Console"),
          el("div", { class: "rs-subtitle" }, `${device.id} · ${room.name}`)),
        badge(r)),
      el("div", { class: "rs-tiles is-3" },
        metric("Class schedule", r.window.free ? "No class" : "In class", "rs-tile"),
        metric("Occupancy", r.occupancy, "rs-tile"),
        metric("Radar activity", v.radar, "rs-tile"),
        metric("Temperature", v.temp, "rs-tile"),
        metric("CO₂", v.co2, "rs-tile"),
        metric("Noise", v.noise, "rs-tile")),
      el("div", { class: `rs-group rs-reason is-${r.tone}` },
        el("h3", { class: "rs-title3" }, `Updated status: ${r.status}`),
        el("p", {}, r.reasons.join(" "))),
      el("div", { class: "rs-actions" },
        btn("Open Classroom Details", { key: "open-details", onClick: () => { ui.room = room; tabs.set("find"); showTab("find"); } })),
    ];
  }

  /* ---------------- layout ---------------- */

  const content = el("div", { class: "rs-content rs-scroll" });
  const settings = el("div", { class: "rs-settings rs-scroll" }, timeSection, findSettings, consoleSettings);
  const statusText = el("span", {});
  const statusBar = el("div", { class: "rs-statusbar" },
    el("span", { class: "rs-live", title: DISCLAIMER }, el("span", { class: "rs-dot", "aria-hidden": "true" }), "Simulated sensors"),
    statusText);

  const tabs = segmented([
    { value: "find", label: "Find Classrooms" }, { value: "console", label: "Simulation Console" },
  ], { value: "find", label: "View", onChange: (v) => showTab(v) });

  function showTab(tab) {
    ui.tab = tab;
    findSettings.hidden = tab !== "find";
    consoleSettings.hidden = tab !== "console";
    if (tab === "console") fillConsoleRooms();
    content.scrollTop = 0;
    refresh();
  }

  function refresh() {
    // Repaint keeps keyboard focus: the same card/button gets it back after the rebuild.
    const focusKey = content.contains(document.activeElement) ? document.activeElement.dataset.focusKey : null;
    const view = ui.tab === "console" ? "console" : ui.room ? "detail" : "find";
    if (view !== ui.view) { ui.view = view; content.scrollTop = 0; }
    content.replaceChildren(...(view === "console" ? consoleView() : view === "detail" ? details(ui.room) : explorer()).filter(Boolean));
    if (focusKey) content.querySelector(`[data-focus-key="${CSS.escape(focusKey)}"]`)?.focus({ preventScroll: true });
    const when = multi()
      ? `${prefs.slots.size} slots`
      : `${DAYS_EN[prefs.day]} P${prefs.period} ${periodOf(prefs.period).start}–${periodOf(prefs.period).end}`;
    statusText.textContent = `${when} · ${ui.counts} · updated ${Math.round((Date.now() - ui.lastTick) / 1000)} s ago`;
  }

  host.appendChild(el("div", { class: "rs-root" },
    el("div", { class: "rs-toolbar" }, tabs),
    el("div", { class: "rs-body" }, content, settings),
    statusBar,
  ));
  timeChanged();
  showTab("find");

  const timer = setInterval(() => { sim.tick(); ui.lastTick = Date.now(); refresh(); }, TICK_MS);
  return () => { clearInterval(timer); tailObserver.disconnect(); closeModal(); };
}
