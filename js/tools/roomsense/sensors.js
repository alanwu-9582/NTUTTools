// js/tools/roomsense/sensors.js — RoomSense demo: simulated IoT readings + rule-based scoring.
//
// No DOM here. Schedules are the real snapshot (room-info/rooms.js); every sensor
// value is simulated in the browser. Thresholds and weights are proposals, not validated.

import { isFree } from "../room-info/rooms.js";

const minutesOf = (time) => {
  const [h, m] = String(time).split(":").map(Number);
  return h * 60 + m;
};

/** Deterministic per-room random, so a room looks the same on every reload. */
function seeded(text) {
  let h = 2166136261;
  for (const ch of String(text)) h = Math.imul(h ^ ch.charCodeAt(0), 16777619);
  return () => {
    h = Math.imul(h ^ (h >>> 15), 2246822507);
    h = Math.imul(h ^ (h >>> 13), 3266489909);
    return ((h ^= h >>> 16) >>> 0) / 4294967296;
  };
}

export const SCENARIOS = {
  normal: { label: "Normal conditions", target: {} },
  activity: { label: "Unscheduled activity", target: { radar: 80, co2: 1250, noise: 66, temp: 27.4 } },
  hot: { label: "High temperature", target: { temp: 31.2, humidity: 72 } },
  stuffy: { label: "Poor ventilation", target: { co2: 1450, humidity: 74 } },
  offline: { label: "Device disconnected", target: {} },
};

/** Baseline for an empty room, plus a few rooms that are "naturally" busy / hot / offline. */
function baseline(room) {
  const rnd = seeded(room.code);
  const base = {
    temp: 23 + rnd() * 4.5,
    humidity: 48 + rnd() * 16,
    co2: 450 + rnd() * 230,
    noise: 30 + rnd() * 10,
    light: 300 + rnd() * 380,
    radar: rnd() * 14,
  };
  const roll = rnd();
  const scenario = roll < 0.14 ? "activity" : roll < 0.22 ? "hot" : roll < 0.27 ? "stuffy" : roll < 0.3 ? "offline" : "normal";
  return { base, scenario };
}

/** Sensor state for every room. `tick()` moves readings toward their targets with jitter. */
export function createSimulation(rooms) {
  const devices = new Map();
  rooms.forEach((room, at) => {
    const { base, scenario } = baseline(room);
    devices.set(room.code, {
      id: `RS-${String(at + 1).padStart(3, "0")}`,
      base,
      scenario,
      reading: { ...base, ...SCENARIOS[scenario].target },
      history: [],
      updated: Date.now(),
    });
  });

  const step = (device, now) => {
    if (device.scenario === "offline") return;
    const target = { ...device.base, ...SCENARIOS[device.scenario].target };
    const jitter = { temp: 0.15, humidity: 0.6, co2: 18, noise: 2, light: 12, radar: 4 };
    for (const key of Object.keys(target)) {
      const value = device.reading[key] + (target[key] - device.reading[key]) * 0.35
        + (Math.random() - 0.5) * 2 * jitter[key];
      device.reading[key] = Math.max(0, value);
    }
    device.history.push({ t: now, co2: device.reading.co2 });
    if (device.history.length > 40) device.history.shift();
    device.updated = now;
  };

  // Pre-fill some history so the CO₂ chart is not empty on first open.
  const start = Date.now() - 40 * 3000;
  for (let i = 0; i < 40; i++) for (const device of devices.values()) step(device, start + i * 3000);

  return {
    get: (room) => devices.get(room.code),
    tick() { const now = Date.now(); for (const device of devices.values()) step(device, now); },
    setScenario(room, scenario) {
      const device = devices.get(room.code);
      device.scenario = scenario;
      if (scenario !== "offline") device.updated = Date.now();
    },
  };
}

/* ---------------- occupancy (sensor fusion, not people counting) ---------------- */

export const OCCUPANCY = ["Possibly empty", "Low", "Moderate", "High"];

export function occupancy(device) {
  if (device.scenario === "offline") return "Unknown";
  const { radar, co2, noise } = device.reading;
  const points = (radar > 60 ? 2 : radar > 25 ? 1 : 0)
    + (co2 > 1000 ? 2 : co2 > 750 ? 1 : 0)
    + (noise > 60 ? 2 : noise > 45 ? 1 : 0);
  return points === 0 ? "Possibly empty" : points <= 2 ? "Low" : points <= 4 ? "Moderate" : "High";
}

export const activityLevel = (radar) => (radar > 60 ? "High" : radar > 25 ? "Moderate" : "Low");

/* ---------------- schedule ---------------- */

/**
 * Free time from `startMinute` until the next scheduled class (or end of day).
 * @returns {{ free: boolean, minutes: number, next: object|null }}
 */
export function freeWindow(data, room, day, periodKey, startMinute) {
  const from = data.periodAt.get(periodKey);
  if (!isFree(data, room, day, periodKey)) return { free: false, minutes: 0, next: data.periods[from] };
  let at = from;
  while (at + 1 < data.periods.length && isFree(data, room, day, data.periods[at + 1].key)) at++;
  const end = minutesOf(data.periods[at].end);
  return { free: true, minutes: Math.max(0, end - startMinute), next: data.periods[at + 1] || null };
}

/**
 * Multi-slot query (same rule as room-info): free only if every selected slot is free.
 * `minutes` is the total length of the selected periods; there is no single "next class".
 */
export function multiWindow(data, room, keys) {
  const minutes = keys.reduce((sum, key) => {
    const p = data.periods[data.periodAt.get(key.split("|")[1])];
    return sum + minutesOf(p.end) - minutesOf(p.start);
  }, 0);
  const busy = keys.filter((key) => room.slots[key]).length;
  return { free: busy === 0, busy, minutes, next: null, multi: true };
}

/* ---------------- recommendation ---------------- */

/** Proposed weights per purpose (sum to 1). Schedule and duration are filters, not weights. */
export const WEIGHTS = {
  rest: { occupancy: 0.3, comfort: 0.25, noise: 0.2, co2: 0.15, light: 0.1 },
  study: { occupancy: 0.25, comfort: 0.2, noise: 0.25, co2: 0.15, light: 0.15 },
  group: { occupancy: 0.35, comfort: 0.25, noise: 0.05, co2: 0.25, light: 0.1 },
};

const clamp01 = (x) => Math.min(1, Math.max(0, x));
const ramp = (value, good, bad) => clamp01((bad - value) / (bad - good));

/** Sub-scores 0..1 for one room. */
export function subScores(device, prefs) {
  const { temp, humidity, co2, noise, light } = device.reading;
  const occ = { "Possibly empty": 1, Low: 0.8, Moderate: 0.35, High: 0, Unknown: 0.3 }[occupancy(device)];
  const tempScore = temp < 22 ? ramp(-temp, -22, -18) : ramp(temp, 26, prefs.maxTemp + 2);
  const humScore = humidity >= 40 && humidity <= 65 ? 1 : 0.6;
  return {
    occupancy: occ,
    comfort: tempScore * humScore,
    noise: prefs.quiet ? ramp(noise, 35, 60) : ramp(noise, 50, 75),
    co2: ramp(co2, 600, 1400),
    light: light >= 300 && light <= 800 ? 1 : ramp(Math.abs(light - 550), 250, 500),
  };
}

/**
 * Classify + score a room for the given preferences.
 * @returns {{ status: string, tone: string, score: number, reasons: string[], window, occupancy: string }}
 */
export function evaluate(data, device, room, slot, prefs) {
  const window = slot.keys
    ? multiWindow(data, room, slot.keys)
    : freeWindow(data, room, slot.day, slot.period, slot.minute);
  const occ = occupancy(device);
  const parts = subScores(device, prefs);
  const weights = WEIGHTS[prefs.purpose] || WEIGHTS.rest;
  const score = Math.round(100 * Object.entries(weights).reduce((sum, [k, w]) => sum + w * parts[k], 0));
  const { temp, co2, noise } = device.reading;

  const result = (status, tone, reasons) => ({ status, tone, score, reasons, window, occupancy: occ });

  if (!window.free) {
    return result("In class", "muted", [window.multi
      ? `A class is scheduled in ${window.busy} of the ${slot.keys.length} selected slots.`
      : "A class is scheduled in this period."]);
  }
  if (occ === "Unknown") return result("Device offline", "muted", ["No recent sensor data — status unknown."]);
  if (occ === "High" || occ === "Moderate") {
    return result("Possible activity", "danger", [
      `Schedule says free, but sensors detect ${occ.toLowerCase()} occupancy (radar, CO₂ ${Math.round(co2)} ppm, noise ${Math.round(noise)} dBA).`,
    ]);
  }
  if (!window.multi && window.minutes < prefs.duration) {
    return result("Insufficient time", "warn", [`Only ${window.minutes} min until the next class; you need ${prefs.duration} min.`]);
  }
  const issues = [];
  if (temp > prefs.maxTemp) issues.push(`temperature ${temp.toFixed(1)} °C is above your ${prefs.maxTemp} °C limit`);
  if (co2 > 1000) issues.push(`CO₂ ${Math.round(co2)} ppm indicates poor ventilation`);
  if (prefs.quiet && noise > 50) issues.push(`noise ${Math.round(noise)} dBA is too loud for a quiet space`);
  if (issues.length) return result("Uncomfortable", "warn", [`Free, but ${issues.join("; ")}.`]);

  const good = [];
  good.push(occ === "Possibly empty" ? "likely empty" : "low occupancy");
  if (parts.comfort > 0.8) good.push("comfortable temperature");
  if (parts.noise > 0.8) good.push("quiet environment");
  if (parts.co2 > 0.8) good.push("fresh air");
  good.push(window.multi ? `free in all ${slot.keys.length} selected slots` : `${window.minutes} min of scheduled free time`);
  return result("Recommended", "ok", [`${good[0][0].toUpperCase()}${good.join(", ").slice(1)}.`]);
}

/** Display order: recommended first, then by score. */
const RANK = { Recommended: 0, Uncomfortable: 1, "Insufficient time": 2, "Possible activity": 3, "Device offline": 4, "In class": 5 };
export const compareResults = (a, b) => RANK[a.status] - RANK[b.status] || b.score - a.score;
