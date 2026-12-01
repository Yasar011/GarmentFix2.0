import { requireRole, logout } from "./auth.js";
import { db, ref, onValue, query, orderByKey, limitToLast, PATHS, serverNow, watchConnection } from "./firebase.js";
import {
  STATES, stateInfo, chip, escapeHtml, fmtNum, fmtTime, fmtDateTime, fmtDuration, fmtAgo, startOfToday,
  cssVar, crosshairPlugin, baseChartOptions, lineDataset, onThemeChange,
  seriesColor, endLabelPlugin, thresholdPlugin, renderLegend, downloadCsv
} from "./common.js";

requireRole("admin");

// ---------------- settings ----------------
const COUNTS_PER_REV = 364.1;          // encoder counts per handwheel turn (calibrated) = 1 stitch
const TEMP_WARN = 60, TEMP_CRIT = 80;  // °C
const VIB_WARN = 0.5, VIB_CRIT = 1.0;  // g
const HIST_POINTS = 2880;              // ~24 h of history per machine (30 s each)
const BUCKET_MS = 10 * 60 * 1000;      // 10-minute buckets for the all-lines graphs
const MAX_GAP = 2 * 60 * 1000;         // gap longer than this = device was offline
const LIVE_WINDOW_MS = 5 * 60 * 1000;
const NEEDLE_LATE_MS = 5 * 60 * 1000;

const $ = (id) => document.getElementById(id);
const setHtml = (el, html) => { if (el && el.innerHTML !== html) el.innerHTML = html; };
const STATE_COLOR = { good: "--good", warning: "--warning", serious: "--serious", critical: "--critical", needle: "--needle", info: "--info" };

$("logout").onclick = logout;
$("menuBtn").onclick = () => $("sidebar").classList.toggle("open");

// ---------------- data ----------------
let live = {};              // machineId -> latest live record
const hist = {};            // machineId -> history entries sorted by time
const histUnsub = {};
const buffers = {};         // machineId -> live points (5 min) for the live charts
let requests = [];
let selected = null;        // machine shown in the Machines view
let rangeHours = 1;
let dirty = true;           // history changed -> recompute analytics

watchConnection((ok) => {
  $("conn").className = "conn " + (ok ? "ok" : "bad");
  $("connText").textContent = ok ? "Connected" : "Offline";
});

onValue(ref(db, PATHS.live), (snap) => {
  live = snap.val() || {};
  const now = serverNow();
  for (const [id, rec] of Object.entries(live)) {
    if (!histUnsub[id]) subscribeHistory(id);
    if (!rec || !rec.updatedAt) continue;
    const buf = (buffers[id] ||= []);
    if (!buf.length || buf[buf.length - 1].t !== rec.updatedAt) {
      buf.push({ t: rec.updatedAt, rpm: rec.rpm, temp: rec.tempC, vib: rec.vibration });
    }
    while (buf.length && buf[0].t < now - LIVE_WINDOW_MS) buf.shift();
  }
  if (!selected || !live[selected]) selected = Object.keys(live).sort()[0] || null;
  renderFast();
});

function subscribeHistory(id) {
  const q = query(ref(db, `${PATHS.history}/${id}`), orderByKey(), limitToLast(HIST_POINTS));
  histUnsub[id] = onValue(q, (snap) => {
    hist[id] = Object.values(snap.val() || {}).filter((e) => e && e.time).sort((a, b) => a.time - b.time);
    dirty = true;
  });
}

onValue(query(ref(db, PATHS.requests), orderByKey(), limitToLast(500)), (snap) => {
  requests = Object.entries(snap.val() || {}).map(([key, r]) => ({ key, ...r }))
    .filter((r) => r.requestedAt).sort((a, b) => b.requestedAt - a.requestedAt);
  dirty = true;
  renderFast();
});

// ---------------- analytics ----------------
const machineIds = () => Object.keys(live).sort();
const lineOf = (id) => live[id]?.line || hist[id]?.[hist[id].length - 1]?.line || "Unknown";
const isOnline = (id, now) => stateInfo(live[id], now).cls !== "muted";

function linesMap() {
  const m = {};
  machineIds().forEach((id) => (m[lineOf(id)] ||= []).push(id));
  return Object.fromEntries(Object.entries(m).sort(([a], [b]) => a.localeCompare(b, undefined, { numeric: true })));
}

// Time in each state, running speed, stitches and peaks for one machine between from and to
function analyse(entries = [], from, to) {
  const r = { states: {}, total: 0, run: 0, rpmTime: 0, stitches: 0, maxTemp: null, maxVib: null };
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i], next = entries[i + 1];
    const end = next ? next.time : Math.min(to, e.time + MAX_GAP);
    const a = Math.max(e.time, from), b = Math.min(end, e.time + MAX_GAP, to);
    if (b > a) {
      const dt = b - a;
      r.states[e.state] = (r.states[e.state] || 0) + dt;
      r.total += dt;
      if (e.state === 0) { r.run += dt; r.rpmTime += (e.rpm || 0) * dt; }
    }
    if (e.time >= from && e.time <= to) {
      if (e.tempC !== null && e.tempC !== undefined) r.maxTemp = Math.max(r.maxTemp ?? -Infinity, e.tempC);
      if (e.vibration !== null && e.vibration !== undefined) r.maxVib = Math.max(r.maxVib ?? -Infinity, e.vibration);
    }
    if (next && next.time >= from && next.time <= to) r.stitches += stitchesBetween(e, next);
  }
  r.util = r.total ? r.run / r.total : null;
  r.avgRpm = r.run ? r.rpmTime / r.run : null;
  return r;
}

function stitchesBetween(a, b) {
  let d = Math.abs((b.count || 0) - (a.count || 0));
  const plausible = ((b.time - a.time) / 60000) * 7000 * COUNTS_PER_REV;   // faster than 7000 RPM = Nano restarted
  if (d > plausible) d = Math.abs(b.count || 0);
  return d / COUNTS_PER_REV;
}

function todayStats() {
  const from = startOfToday(), to = serverNow();
  const out = {};
  machineIds().forEach((id) => (out[id] = analyse(hist[id], from, to)));
  return out;
}

function bucketStarts(from, to) {
  let first = Infinity;
  machineIds().forEach((id) => { const h = hist[id]; if (h?.length) first = Math.min(first, ...h.filter((e) => e.time >= from).slice(0, 1).map((e) => e.time)); });
  if (first === Infinity) return [];
  const starts = [];
  for (let t = Math.floor(first / BUCKET_MS) * BUCKET_MS; t <= to; t += BUCKET_MS) starts.push(t);
  return starts;
}

const hhmm = (t) => new Date(t).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
const reqEnd = (r) => r.doneAt || r.machineClearedAt || null;
const avg = (arr) => (arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : null);

function healthOf(id, now, today) {
  const r = live[id];
  if (!isOnline(id, now)) return { level: 0, label: "Offline", cls: "muted", icon: "○" };
  const t = r.tempC, v = r.vibration;
  if ((t ?? 0) >= TEMP_CRIT || (v ?? 0) >= VIB_CRIT) return { level: 3, label: "Critical", cls: "critical", icon: "⚠" };
  if ((t ?? 0) >= TEMP_WARN || (v ?? 0) >= VIB_WARN) return { level: 2, label: "Warning", cls: "serious", icon: "!" };
  if (t === null || t === undefined || v === null || v === undefined || !r.nanoOnline)
    return { level: 1, label: "Sensor issue", cls: "warning", icon: "?" };
  return { level: 0, label: "OK", cls: "good", icon: "✓" };
}

// ---------------- charts ----------------
Chart.register(crosshairPlugin, endLabelPlugin, thresholdPlugin);
const charts = {};
const builders = {};

function lineOpts(unit, multi) {
  const o = baseChartOptions(unit);
  if (multi) {
    o.layout = { padding: { right: 64 } };
    o.plugins.tooltip.displayColors = true;
    o.plugins.tooltip.callbacks.label = (c) => `${c.dataset.label}: ${fmtNum(c.parsed.y, unit === "g" ? 3 : unit === "°C" ? 1 : 0)} ${unit}`;
  }
  return o;
}

function barOpts(unit, { horizontal = false, stacked = false, digits = 0 } = {}) {
  const o = baseChartOptions(unit);
  o.interaction = { mode: "index", intersect: false, axis: horizontal ? "y" : "x" };
  if (horizontal) o.indexAxis = "y";
  const val = horizontal ? "x" : "y", cat = horizontal ? "y" : "x";
  o.scales[val] = { beginAtZero: true, stacked, ticks: { color: cssVar("--text-muted"), maxTicksLimit: 5, font: { size: 11 } }, grid: { color: cssVar("--grid") }, border: { display: false } };
  o.scales[cat] = { stacked, ticks: { color: cssVar("--text-secondary"), font: { size: 12 }, autoSkip: true, maxRotation: 0 }, grid: { display: false }, border: { color: cssVar("--axis") } };
  o.plugins.tooltip.displayColors = true;
  o.plugins.tooltip.callbacks.label = (c) => `${c.dataset.label ? c.dataset.label + ": " : ""}${fmtNum(c.parsed[val], digits)} ${unit}`;
  return o;
}

const barDs = (label, color) => ({ label, data: [], backgroundColor: color, borderRadius: 4, borderSkipped: "start", barPercentage: 0.8, categoryPercentage: 0.8, maxBarThickness: 40 });

function define(name, build) { builders[name] = build; }
function buildAll() {
  Object.values(charts).forEach((c) => c.destroy());
  for (const [name, build] of Object.entries(builders)) charts[name] = build();
  dirty = true;
}

define("linesSpeed", () => new Chart($("cLinesSpeed"), { type: "line", data: { labels: [], datasets: [] }, options: lineOpts("RPM", true) }));
define("linesUtil", () => new Chart($("cLinesUtil"), { type: "bar", data: { labels: [], datasets: [barDs("Running time", cssVar("--good"))] }, options: (() => { const o = barOpts("%", { horizontal: true }); o.scales.x.max = 100; return o; })() }));
define("hourly", () => new Chart($("cHourly"), { type: "bar", data: { labels: [], datasets: [barDs("Stitches", cssVar("--s1"))] }, options: barOpts("stitches") }));
define("linesStitch", () => new Chart($("cLinesStitch"), { type: "bar", data: { labels: [], datasets: [barDs("Stitches", cssVar("--s1"))] }, options: barOpts("stitches", { horizontal: true }) }));
define("linesReq", () => new Chart($("cLinesReq"), { type: "bar", data: { labels: [], datasets: [barDs("Needle change", cssVar("--s1")), barDs("Emergency", cssVar("--s2"))] }, options: barOpts("requests") }));
define("rpm", () => new Chart($("cRpm"), { type: "line", data: { labels: [], datasets: [lineDataset(cssVar("--series-rpm"))] }, options: baseChartOptions("RPM") }));
define("temp", () => new Chart($("cTemp"), { type: "line", data: { labels: [], datasets: [lineDataset(cssVar("--series-temp"))] }, options: baseChartOptions("°C") }));
define("vib", () => new Chart($("cVib"), { type: "line", data: { labels: [], datasets: [lineDataset(cssVar("--series-vib"))] }, options: baseChartOptions("g") }));
define("hist", () => new Chart($("cHist"), { type: "line", data: { labels: [], datasets: [lineDataset(cssVar("--series-rpm"))] }, options: baseChartOptions("RPM") }));
define("states", () => new Chart($("cStates"), { type: "bar", data: { labels: [], datasets: [{ ...barDs("", []), backgroundColor: [] }] }, options: barOpts("min", { horizontal: true, digits: 1 }) }));
define("reqHour", () => new Chart($("cReqHour"), { type: "bar", data: { labels: [], datasets: [barDs("Needle change", cssVar("--s1")), barDs("Emergency", cssVar("--s2"))] }, options: barOpts("requests") }));
define("healthTemp", () => new Chart($("cHealthTemp"), { type: "line", data: { labels: [], datasets: [] }, options: (() => { const o = lineOpts("°C", true); o.plugins.thresholds = { lines: [{ value: TEMP_WARN, label: `Warning ${TEMP_WARN} °C`, colorVar: "--serious" }, { value: TEMP_CRIT, label: `Critical ${TEMP_CRIT} °C`, colorVar: "--critical" }] }; return o; })() }));
define("healthVib", () => new Chart($("cHealthVib"), { type: "line", data: { labels: [], datasets: [] }, options: (() => { const o = lineOpts("g", true); o.plugins.thresholds = { lines: [{ value: VIB_WARN, label: `Warning ${VIB_WARN} g`, colorVar: "--serious" }, { value: VIB_CRIT, label: `Critical ${VIB_CRIT} g`, colorVar: "--critical" }] }; return o; })() }));

onThemeChange(() => { buildAll(); renderSlow(); });

function setChart(name, labels, datasets) {
  const c = charts[name];
  if (!c) return;
  c.data.labels = labels;
  datasets.forEach((d, i) => {
    if (!c.data.datasets[i]) c.data.datasets[i] = {};
    Object.assign(c.data.datasets[i], d);
  });
  c.data.datasets.length = datasets.length;
  c.update("none");
}

// ---------------- views / routing ----------------
const VIEWS = {
  overview: ["Overview", "Whole factory, today"],
  lines: ["Lines", "Compare every production line, today"],
  machine: ["Machines", "Live data for one machine"],
  requests: ["Requests", "Needle changes and emergencies"],
  health: ["Machine health", `Warning at ${TEMP_WARN} °C / ${VIB_WARN} g, critical at ${TEMP_CRIT} °C / ${VIB_CRIT} g`],
  reports: ["Reports", "Today's summary and CSV downloads"],
  people: ["People & roles", "Logins and who responds to what"]
};
let view = "overview";

function route() {
  const [v, id] = location.hash.slice(1).split("/");
  view = VIEWS[v] ? v : "overview";
  if (view === "machine" && id) selected = decodeURIComponent(id);
  document.querySelectorAll(".view").forEach((s) => (s.hidden = s.dataset.view !== view));
  document.querySelectorAll(".nav-item[data-view]").forEach((b) => {
    if (b.dataset.view === view) b.setAttribute("aria-current", "page");
    else b.removeAttribute("aria-current");
  });
  $("pageTitle").textContent = VIEWS[view][0];
  $("pageSub").textContent = VIEWS[view][1];
  $("sidebar").classList.remove("open");
  requestAnimationFrame(() => Object.values(charts).forEach((c) => c.resize()));
  dirty = true;
  renderSlow();
}
document.querySelectorAll(".nav-item[data-view]").forEach((b) => (b.onclick = () => { location.hash = b.dataset.view; }));
window.addEventListener("hashchange", route);

document.querySelectorAll("#range button").forEach((btn) => {
  btn.onclick = () => {
    document.querySelectorAll("#range button").forEach((b) => b.setAttribute("aria-pressed", String(b === btn)));
    rangeHours = Number(btn.dataset.h);
    dirty = true;
    renderSlow();
  };
});
["fType", "fStatus", "fLine"].forEach((id) => ($(id).onchange = () => renderRequestsView()));

// ---------------- rendering ----------------
// Fast: every live update (1 s). Slow: analytics from history (every 3 s when something changed).
function renderFast() {
  const now = serverNow();
  $("clock").textContent = new Date().toLocaleTimeString();
  renderBanner(now);
  renderBadges(now);
  if (view === "overview") renderOverviewLive(now);
  if (view === "machine") renderMachineLive(now);
  if (view === "requests") renderRequestsView();
  if (view === "health") renderHealthTable(now);
}

let stats = {};
function renderSlow() {
  if (!dirty) return;
  dirty = false;
  stats = todayStats();
  if (view === "overview") renderOverviewSlow();
  if (view === "lines") renderLines();
  if (view === "machine") renderMachineSlow();
  if (view === "requests") renderRequestsView();
  if (view === "health") renderHealthCharts();
  if (view === "reports") renderReports();
  if (view === "people") renderPeople();
  renderFast();
}

function renderBanner(now) {
  const open = requests.filter((r) => r.type === "emergency" && r.status !== "done");
  const msgs = open.map((r) => `${r.line} · ${r.machine} (${fmtDuration(now - r.requestedAt)})`);
  $("banner").classList.toggle("show", msgs.length > 0);
  $("bannerText").textContent = msgs.length ? `EMERGENCY / BREAKAGE: ${msgs.join(", ")}` : "";
}

function renderBadges(now) {
  $("badgeReq").textContent = requests.filter((r) => r.status !== "done").length || "";
  $("badgeHealth").textContent = machineIds().filter((id) => healthOf(id, now).level >= 2).length || "";
}

// ----- Overview -----
function renderOverviewLive(now) {
  const ids = machineIds();
  const online = ids.filter((id) => isOnline(id, now));
  const running = online.filter((id) => live[id].state === 0);
  $("oOnline").textContent = `${online.length}/${ids.length}`;
  $("oOnlineSub").textContent = ids.length - online.length ? `${ids.length - online.length} offline` : "all connected";
  $("oRunning").textContent = running.length;
  $("oRunningSub").textContent = running.length ? `avg ${fmtNum(avg(running.map((id) => live[id].rpm || 0)))} RPM` : "nothing sewing";
  const open = requests.filter((r) => r.status !== "done");
  $("oOpen").textContent = open.length;
  $("oOpenSub").textContent = `${open.filter((r) => r.type === "needle").length} needle · ${open.filter((r) => r.type === "emergency").length} emergency`;

  // Line board
  const lm = linesMap();
  const board = Object.entries(lm).map(([line, mids]) => {
    const u = lineUtil(mids);
    const rows = mids.map((id) => `<div class="machine-row"><a href="#machine/${encodeURIComponent(id)}">${escapeHtml(id)}</a>
      <span class="muted">${isOnline(id, now) ? fmtNum(live[id].rpm) + " RPM" : ""}</span>${chip(stateInfo(live[id], now))}</div>`).join("");
    return `<div class="card line-card"><div class="line-head"><span class="line-name">${escapeHtml(line)}</span>
      <span class="line-util">${u === null ? "–" : fmtNum(u * 100) + "%"}</span></div>
      <div class="bar-track" title="Running time today"><div class="bar-fill" style="width:${u === null ? 0 : Math.round(u * 100)}%"></div></div>
      <div class="muted" style="font-size:12px">Running time today · ${mids.length} machine${mids.length > 1 ? "s" : ""}</div>${rows}</div>`;
  }).join("");
  setHtml($("lineBoard"), board || `<p class="muted">Waiting for machines…</p>`);

  // Alerts
  const alerts = [];
  requests.filter((r) => r.status !== "done").forEach((r) => {
    const info = r.type === "emergency" ? STATES[2] : STATES[4];
    const late = r.type === "needle" && now - r.requestedAt > NEEDLE_LATE_MS;
    alerts.push({ html: `${chip(info)}<span><strong>${escapeHtml(r.line)}</strong> · ${escapeHtml(r.machine)}${r.status === "accepted" ? " · someone is on the way" : ""}${late ? " · <strong>waiting too long</strong>" : ""}</span>`, when: fmtDuration(now - r.requestedAt), sort: r.type === "emergency" ? 0 : 1 });
  });
  ids.forEach((id) => {
    const r = live[id];
    if (!isOnline(id, now)) alerts.push({ html: `${chip({ label: "Offline", cls: "muted", icon: "○" })}<span><strong>${escapeHtml(lineOf(id))}</strong> · ${escapeHtml(id)} not sending data</span>`, when: fmtAgo(r?.updatedAt, now), sort: 3 });
    else {
      if (r.state === 3) alerts.push({ html: `${chip(STATES[3])}<span><strong>${escapeHtml(lineOf(id))}</strong> · ${escapeHtml(id)} idle for 2+ minutes</span>`, when: "", sort: 2 });
      const h = healthOf(id, now);
      if (h.level >= 2) alerts.push({ html: `${chip(h)}<span><strong>${escapeHtml(lineOf(id))}</strong> · ${escapeHtml(id)} temp ${fmtNum(r.tempC, 1)} °C, vibration ${fmtNum(r.vibration, 2)} g</span>`, when: "", sort: 1 });
      if (!r.nanoOnline) alerts.push({ html: `${chip({ label: "Sensors", cls: "warning", icon: "?" })}<span><strong>${escapeHtml(lineOf(id))}</strong> · ${escapeHtml(id)} sensor board (Nano) not sending</span>`, when: "", sort: 2 });
    }
  });
  alerts.sort((a, b) => a.sort - b.sort);
  setHtml($("alerts"), alerts.length ? alerts.map((a) => `<div class="alert-item">${a.html}<span class="when">${a.when}</span></div>`).join("") : `<p class="muted">No alerts. All good.</p>`);
}

function lineUtil(mids) {
  let run = 0, total = 0;
  mids.forEach((id) => { const s = stats[id]; if (s) { run += s.run; total += s.total; } });
  return total ? run / total : null;
}

function renderOverviewSlow() {
  const ids = machineIds();
  let run = 0, total = 0, stitches = 0;
  ids.forEach((id) => { const s = stats[id]; if (s) { run += s.run; total += s.total; stitches += s.stitches; } });
  $("oUtil").textContent = total ? fmtNum((run / total) * 100) : "–";
  $("oStitches").textContent = fmtNum(stitches);
  const today = startOfToday();
  const times = requests.filter((r) => r.type === "needle" && r.requestedAt >= today && reqEnd(r)).map((r) => reqEnd(r) - r.requestedAt);
  $("oResp").textContent = times.length ? fmtDuration(avg(times)) : "–";

  // All lines · average speed (10-min buckets)
  const now = serverNow();
  const starts = bucketStarts(today, now);
  const lm = linesMap();
  const lineNames = Object.keys(lm);
  const ds = lineNames.map((line, i) => ({
    label: line, borderColor: seriesColor(i), backgroundColor: seriesColor(i), pointHoverBackgroundColor: seriesColor(i), spanGaps: true, fill: false,
    data: starts.map((s) => {
      const vals = [];
      lm[line].forEach((id) => (hist[id] || []).forEach((e) => { if (e.time >= s && e.time < s + BUCKET_MS) vals.push(e.rpm || 0); }));
      return vals.length ? Math.round(avg(vals)) : null;
    })
  }));
  setChart("linesSpeed", starts.map(hhmm), ds);
  renderLegend($("legLinesSpeed"), lineNames.map((l, i) => ({ label: l, color: seriesColor(i) })));

  // All lines · running time %
  setChart("linesUtil", lineNames, [{ data: lineNames.map((l) => { const u = lineUtil(lm[l]); return u === null ? 0 : Math.round(u * 100); }) }]);

  // Stitches per hour
  const hours = [];
  for (let h = new Date(today).getTime(); h <= now; h += 3600000) hours.push(h);
  const perHour = hours.map((h) => {
    let s = 0;
    ids.forEach((id) => { const e = hist[id] || []; for (let i = 1; i < e.length; i++) if (e[i].time >= h && e[i].time < h + 3600000) s += stitchesBetween(e[i - 1], e[i]); });
    return Math.round(s);
  });
  const firstHour = perHour.findIndex((v) => v > 0);
  const from = firstHour < 0 ? Math.max(0, hours.length - 1) : firstHour;
  setChart("hourly", hours.slice(from).map(hhmm), [{ data: perHour.slice(from) }]);
}

// ----- Lines -----
function renderLines() {
  const now = serverNow(), today = startOfToday();
  const lm = linesMap();
  const names = Object.keys(lm);
  const todayReq = requests.filter((r) => r.requestedAt >= today);
  const rows = names.map((line) => {
    const mids = lm[line];
    let run = 0, total = 0, rpmTime = 0, st = 0;
    mids.forEach((id) => { const s = stats[id]; if (s) { run += s.run; total += s.total; rpmTime += s.rpmTime; st += s.stitches; } });
    const lr = todayReq.filter((r) => r.line === line);
    const resp = lr.filter(reqEnd).map((r) => reqEnd(r) - r.requestedAt);
    const util = total ? run / total : null;
    return { line, mids, online: mids.filter((id) => isOnline(id, now)).length, util, avgRpm: run ? rpmTime / run : null, st,
      needle: lr.filter((r) => r.type === "needle").length, emerg: lr.filter((r) => r.type === "emergency").length, resp: avg(resp) };
  });
  setHtml($("linesTable"), rows.length ? rows.map((r) => `<tr><td><strong>${escapeHtml(r.line)}</strong></td><td class="num">${r.mids.length}</td><td class="num">${r.online}</td>
    <td><div style="display:flex;align-items:center;gap:8px"><div class="bar-track" style="width:90px"><div class="bar-fill" style="width:${r.util === null ? 0 : Math.round(r.util * 100)}%"></div></div>${r.util === null ? "–" : fmtNum(r.util * 100) + "%"}</div></td>
    <td class="num">${fmtNum(r.avgRpm)}</td><td class="num">${fmtNum(r.st)}</td><td class="num">${r.needle}</td><td class="num">${r.emerg}</td><td class="num">${r.resp === null ? "–" : fmtDuration(r.resp)}</td></tr>`).join("")
    : `<tr><td colspan="9" class="empty">No data yet</td></tr>`);
  setChart("linesStitch", names, [{ data: rows.map((r) => Math.round(r.st)) }]);
  setChart("linesReq", names, [{ data: rows.map((r) => r.needle) }, { data: rows.map((r) => r.emerg) }]);
  renderLegend($("legLinesReq"), [{ label: "Needle change", color: cssVar("--s1"), box: true }, { label: "Emergency", color: cssVar("--s2"), box: true }]);
}

// ----- Machine detail -----
function renderMachineLive(now) {
  const ids = machineIds();
  const html = ids.map((id) => `<button class="machine-btn" data-id="${escapeHtml(id)}" aria-pressed="${id === selected}">
      <span><strong>${escapeHtml(id)}</strong><small>${escapeHtml(lineOf(id))}</small></span>${chip(stateInfo(live[id], now))}</button>`).join("");
  const box = $("machines");
  if (ids.length && box.innerHTML !== html) {
    box.innerHTML = html;
    box.querySelectorAll(".machine-btn").forEach((b) => (b.onclick = () => { location.hash = "machine/" + encodeURIComponent(b.dataset.id); }));
  }
  const r = live[selected];
  if (!r) return;
  const h = healthOf(selected, now);
  setHtml($("tState"), chip(stateInfo(r, now)));
  $("tLine").textContent = `${lineOf(selected)} · ${selected}`;
  $("tRpm").textContent = fmtNum(r.rpm);
  $("tDir").textContent = r.dir > 0 ? "Forward" : r.dir < 0 ? "Reverse" : "Not turning";
  $("tTemp").textContent = fmtNum(r.tempC, 1);
  $("tTempSub").textContent = (r.tempC ?? 0) >= TEMP_WARN ? `Above ${TEMP_WARN} °C limit` : "K-type probe";
  $("tVib").textContent = fmtNum(r.vibration, 3);
  $("tVibSub").textContent = (r.vibration ?? 0) >= VIB_WARN ? `Above ${VIB_WARN} g limit` : `MPU6050 · health ${h.label}`;
  $("tSeen").textContent = `updated ${fmtAgo(r.updatedAt, now)}${r.nanoOnline ? "" : " · Nano offline"}`;

  const buf = buffers[selected] || [];
  const labels = buf.map((p) => fmtTime(p.t));
  setChart("rpm", labels, [{ data: buf.map((p) => p.rpm ?? null) }]);
  setChart("temp", labels, [{ data: buf.map((p) => p.temp ?? null) }]);
  setChart("vib", labels, [{ data: buf.map((p) => p.vib ?? null) }]);
}

function renderMachineSlow() {
  const s = stats[selected];
  $("tUtil").textContent = s?.util === null || !s ? "–" : fmtNum(s.util * 100);
  $("tUtilSub").textContent = s?.total ? `${fmtDuration(s.run)} of ${fmtDuration(s.total)} today` : "no history yet";
  $("tStitch").textContent = s ? fmtNum(s.stitches) : "–";

  const now = serverNow();
  const from = now - rangeHours * 3600000;
  const entries = (hist[selected] || []).filter((e) => e.time >= from);
  setChart("hist", entries.map((e) => hhmm(e.time)), [{ data: entries.map((e) => e.rpm ?? null) }]);
  $("histSub").textContent = entries.length ? `${fmtDateTime(entries[0].time)} – ${fmtDateTime(entries[entries.length - 1].time)} · ${entries.length} points` : "No history in this range yet";

  const a = analyse(hist[selected], from, now);
  const order = [0, 5, 3, 2, 4, 1].filter((st) => a.states[st]);
  setChart("states", order.map((st) => `${STATES[st].icon} ${STATES[st].label}`), [{
    data: order.map((st) => +(a.states[st] / 60000).toFixed(1)),
    backgroundColor: order.map((st) => cssVar(STATE_COLOR[STATES[st].cls]))
  }]);
}

// ----- Requests -----
function renderRequestsView() {
  if (view !== "requests") return;
  const now = serverNow(), today = startOfToday();
  const open = requests.filter((r) => r.status !== "done");
  const todayReq = requests.filter((r) => r.requestedAt >= today);
  $("rOpen").textContent = open.length;
  $("rOpenSub").textContent = open.length ? `oldest waiting ${fmtDuration(now - Math.min(...open.map((r) => r.requestedAt)))}` : "nothing waiting";
  $("rToday").textContent = todayReq.length;
  $("rTodaySub").textContent = `${todayReq.filter((r) => r.type === "needle").length} needle · ${todayReq.filter((r) => r.type === "emergency").length} emergency`;
  const respOf = (type) => avg(todayReq.filter((r) => r.type === type && reqEnd(r)).map((r) => reqEnd(r) - r.requestedAt));
  const rn = respOf("needle"), re = respOf("emergency");
  $("rNeedle").textContent = rn === null ? "–" : fmtDuration(rn);
  $("rEmerg").textContent = re === null ? "–" : fmtDuration(re);

  // Line filter options
  const lines = [...new Set(requests.map((r) => r.line).filter(Boolean))].sort();
  const sel = $("fLine"), cur = sel.value;
  const optHtml = `<option value="">All lines</option>` + lines.map((l) => `<option ${l === cur ? "selected" : ""}>${escapeHtml(l)}</option>`).join("");
  if (sel.innerHTML !== optHtml) sel.innerHTML = optHtml;

  const fT = $("fType").value, fS = $("fStatus").value, fL = $("fLine").value;
  const list = requests.filter((r) => (!fT || r.type === fT) && (!fS || (fS === "done" ? r.status === "done" : r.status !== "done")) && (!fL || r.line === fL));
  setHtml($("reqTable"), list.length ? list.map((r) => {
    const end = reqEnd(r);
    const status = r.status === "done" ? `<span class="chip chip-good">✓ Done</span>` : r.status === "accepted" ? `<span class="chip chip-warning">… On the way</span>` : `<span class="chip chip-critical">! Waiting</span>`;
    return `<tr><td>${chip(r.type === "emergency" ? STATES[2] : STATES[4])}</td><td><strong>${escapeHtml(r.line || "–")}</strong></td><td>${escapeHtml(r.machine || "–")}</td>
      <td>${fmtDateTime(r.requestedAt)}</td><td>${status}</td><td>${r.status === "done" ? escapeHtml(r.doneBy || "machine button") : "–"}</td>
      <td class="num">${end ? fmtDuration(end - r.requestedAt) : fmtDuration(now - r.requestedAt) + " so far"}</td></tr>`;
  }).join("") : `<tr><td colspan="7" class="empty">No requests match</td></tr>`);

  // Requests per hour today
  const hours = [];
  for (let h = today; h <= now; h += 3600000) hours.push(h);
  const count = (type) => hours.map((h) => todayReq.filter((r) => r.type === type && r.requestedAt >= h && r.requestedAt < h + 3600000).length);
  const n = count("needle"), e = count("emergency");
  const first = Math.max(0, Math.min(...[n.findIndex((v) => v), e.findIndex((v) => v)].filter((i) => i >= 0), hours.length - 1));
  setChart("reqHour", hours.slice(first).map(hhmm), [{ data: n.slice(first) }, { data: e.slice(first) }]);
  renderLegend($("legReqHour"), [{ label: "Needle change", color: cssVar("--s1"), box: true }, { label: "Emergency", color: cssVar("--s2"), box: true }]);
}

// ----- Health -----
function renderHealthTable(now) {
  const ids = machineIds();
  setHtml($("healthTable"), ids.length ? ids.map((id) => {
    const r = live[id], s = stats[id] || {}, h = healthOf(id, now);
    const sensors = !isOnline(id, now) ? "ESP32 offline" : r.nanoOnline ? `${r.tempC === null ? "No temp probe · " : ""}${r.vibration === null ? "No MPU6050" : "OK"}` : "Nano not sending";
    return `<tr><td><strong>${escapeHtml(id)}</strong></td><td>${escapeHtml(lineOf(id))}</td><td>${chip(h)}</td>
      <td class="num">${fmtNum(r.tempC, 1)}</td><td class="num">${fmtNum(s.maxTemp, 1)}</td>
      <td class="num">${fmtNum(r.vibration, 3)}</td><td class="num">${fmtNum(s.maxVib, 3)}</td><td>${sensors}</td></tr>`;
  }).join("") : `<tr><td colspan="8" class="empty">No machines yet</td></tr>`);
}

function renderHealthCharts() {
  const now = serverNow(), today = startOfToday();
  const ids = machineIds();
  const starts = bucketStarts(today, now);
  const series = (key) => ids.map((id, i) => ({
    label: id, borderColor: seriesColor(i), backgroundColor: seriesColor(i), pointHoverBackgroundColor: seriesColor(i), spanGaps: true, fill: false,
    data: starts.map((s) => {
      let m = null;
      (hist[id] || []).forEach((e) => { if (e.time >= s && e.time < s + BUCKET_MS && e[key] !== null && e[key] !== undefined) m = Math.max(m ?? -Infinity, e[key]); });
      return m;
    })
  }));
  setChart("healthTemp", starts.map(hhmm), series("tempC"));
  setChart("healthVib", starts.map(hhmm), series("vibration"));
  const leg = ids.map((id, i) => ({ label: `${id} (${lineOf(id)})`, color: seriesColor(i) }));
  renderLegend($("legHealthTemp"), leg);
  renderLegend($("legHealthVib"), leg);
  renderHealthTable(now);
}

// ----- Reports -----
function reportRows() {
  const today = startOfToday();
  return machineIds().map((id) => {
    const s = stats[id] || { states: {} };
    const reqs = requests.filter((r) => r.machine === id && r.requestedAt >= today).length;
    return { id, line: lineOf(id), run: s.states[0] || 0, stop: s.states[5] || 0, idle: s.states[3] || 0, emerg: s.states[2] || 0, needle: s.states[4] || 0,
      util: s.util, avgRpm: s.avgRpm, stitches: s.stitches || 0, reqs };
  });
}

function renderReports() {
  const rows = reportRows();
  setHtml($("reportTable"), rows.length ? rows.map((r) => `<tr><td><strong>${escapeHtml(r.id)}</strong></td><td>${escapeHtml(r.line)}</td>
    <td class="num">${fmtDuration(r.run)}</td><td class="num">${fmtDuration(r.stop)}</td><td class="num">${fmtDuration(r.idle)}</td>
    <td class="num">${fmtDuration(r.emerg)}</td><td class="num">${fmtDuration(r.needle)}</td>
    <td class="num">${r.util === null || r.util === undefined ? "–" : fmtNum(r.util * 100) + "%"}</td><td class="num">${fmtNum(r.avgRpm)}</td>
    <td class="num">${fmtNum(r.stitches)}</td><td class="num">${r.reqs}</td></tr>`).join("") : `<tr><td colspan="11" class="empty">No data yet</td></tr>`);
}

const dateTag = () => new Date().toISOString().slice(0, 10);
const mins = (ms) => (ms / 60000).toFixed(1);
$("dlReport").onclick = () => downloadCsv(`garmentfix-report-${dateTag()}.csv`, [
  ["machine", "line", "running_min", "stopped_min", "idle_min", "emergency_min", "needle_min", "running_pct", "avg_rpm", "stitches", "requests"],
  ...reportRows().map((r) => [r.id, r.line, mins(r.run), mins(r.stop), mins(r.idle), mins(r.emerg), mins(r.needle),
    r.util === null || r.util === undefined ? "" : (r.util * 100).toFixed(1), r.avgRpm === null ? "" : Math.round(r.avgRpm), Math.round(r.stitches), r.reqs])
]);
$("dlHistory").onclick = () => {
  const today = startOfToday();
  const rows = [["time", "machine", "line", "state", "rpm", "temp_c", "vibration_g", "count"]];
  machineIds().forEach((id) => (hist[id] || []).filter((e) => e.time >= today).forEach((e) =>
    rows.push([new Date(e.time).toISOString(), id, e.line || lineOf(id), e.stateText || e.state, e.rpm, e.tempC, e.vibration, e.count])));
  downloadCsv(`garmentfix-history-${dateTag()}.csv`, rows);
};
$("dlRequests").onclick = () => downloadCsv(`garmentfix-requests-${dateTag()}.csv`, [
  ["requested", "type", "line", "machine", "status", "accepted", "done", "closed_by", "response_s"],
  ...requests.map((r) => [new Date(r.requestedAt).toISOString(), r.type, r.line, r.machine, r.status,
    r.acceptedAt ? new Date(r.acceptedAt).toISOString() : "", reqEnd(r) ? new Date(reqEnd(r)).toISOString() : "",
    r.status === "done" ? r.doneBy || "machine button" : "", reqEnd(r) ? Math.round((reqEnd(r) - r.requestedAt) / 1000) : ""])
]);

// ----- People -----
function renderPeople() {
  const today = startOfToday();
  const handled = (type, by) => {
    const list = requests.filter((r) => r.type === type && r.status === "done" && r.doneBy === by && (reqEnd(r) || 0) >= today);
    return { n: list.length, avg: avg(list.map((r) => reqEnd(r) - r.requestedAt)) };
  };
  const nd = handled("needle", "needle room"), mt = handled("emergency", "maintenance");
  const op = requests.filter((r) => r.status === "done" && !r.doneBy && (reqEnd(r) || 0) >= today);
  const rows = [
    ["admin", "Administrator", "admin.html", "Sees everything: all lines, machines, graphs, requests, health, reports", "–", "–"],
    ["needle", "Needle room", "needle.html", "Sees needle-change requests by line, marks them “on the way” and “done”", nd.n, nd.avg === null ? "–" : fmtDuration(nd.avg)],
    ["maintenance", "Maintenance", "maintenance.html", "Sees emergency / breakage requests, marks them “on the way” and “fixed”", mt.n, mt.avg === null ? "–" : fmtDuration(mt.avg)],
    ["(machine buttons)", "Operator", "On the machine", "Presses emergency / needle buttons; pressing again closes the request", op.length, "–"]
  ];
  setHtml($("peopleTable"), rows.map((r) => `<tr><td><strong>${escapeHtml(r[0])}</strong></td><td>${escapeHtml(r[1])}</td>
    <td>${r[2].endsWith(".html") ? `<a href="${r[2]}">${r[2]}</a>` : escapeHtml(r[2])}</td><td style="white-space:normal">${escapeHtml(r[3])}</td>
    <td class="num">${r[4]}</td><td class="num">${r[5]}</td></tr>`).join(""));
}

// ---------------- start ----------------
buildAll();
route();
setInterval(renderFast, 1000);
setInterval(renderSlow, 3000);
setInterval(() => { dirty = true; }, 30000);   // refresh "today" numbers even when nothing changes
