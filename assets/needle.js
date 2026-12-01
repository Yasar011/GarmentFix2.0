import { requireRole, logout } from "./auth.js";
import { db, ref, onValue, query, orderByKey, limitToLast, update, serverTimestamp, PATHS, serverNow, watchConnection } from "./firebase.js";
import { escapeHtml, fmtDuration, fmtTime, startOfToday } from "./common.js";

// Same screen for the needle room (type "needle") and maintenance (type "emergency")
const TYPE = document.body.dataset.type || "needle";
const TEAM = TYPE === "needle" ? "needle room" : "maintenance";
const DONE_LABEL = TYPE === "needle" ? "✓ Needle changed" : "✓ Fixed";
const role = requireRole(TYPE === "needle" ? "needle" : "maintenance", "admin");
document.getElementById("logout").onclick = logout;
if (role === "admin") document.getElementById("adminLink").hidden = false;

const $ = (id) => document.getElementById(id);
const setHtml = (el, html) => { if (el.innerHTML !== html) el.innerHTML = html; };
const LATE_MS = 5 * 60 * 1000;

watchConnection((ok) => {
  $("conn").className = "conn " + (ok ? "ok" : "bad");
  $("connText").textContent = ok ? "Connected" : "Offline";
});

// ---------------- sound alert for new requests ----------------
let soundOn = false;
let audioCtx = null;
$("sound").onclick = () => {
  soundOn = !soundOn;
  if (soundOn && !audioCtx) audioCtx = new (window.AudioContext || window.webkitAudioContext)();
  $("sound").setAttribute("aria-pressed", String(soundOn));
  $("sound").textContent = soundOn ? "🔔 Sound on" : "🔕 Sound off";
  if (soundOn) beep();
};
function beep() {
  if (!soundOn || !audioCtx) return;
  [0, 0.25].forEach((delay) => {
    const o = audioCtx.createOscillator(), g = audioCtx.createGain();
    o.type = "sine";
    o.frequency.value = 880;
    g.gain.setValueAtTime(0.25, audioCtx.currentTime + delay);
    g.gain.exponentialRampToValueAtTime(0.001, audioCtx.currentTime + delay + 0.2);
    o.connect(g).connect(audioCtx.destination);
    o.start(audioCtx.currentTime + delay);
    o.stop(audioCtx.currentTime + delay + 0.2);
  });
}

// ---------------- data ----------------
let needle = [];          // needle requests, newest data from Firebase
let seen = null;          // keys already shown (to detect new requests)
const baseTitle = document.title;

onValue(query(ref(db, PATHS.requests), orderByKey(), limitToLast(300)), (snap) => {
  const val = snap.val() || {};
  needle = Object.entries(val)
    .map(([key, r]) => ({ key, ...r }))
    .filter((r) => r.type === TYPE && r.requestedAt);

  const openKeys = needle.filter((r) => r.status !== "done").map((r) => r.key);
  if (seen) {
    const fresh = openKeys.filter((k) => !seen.has(k));
    if (fresh.length) {
      beep();
      flashTitle();
      setTimeout(() => fresh.forEach((k) => document.querySelector(`[data-key="${k}"]`)?.classList.add("flash")), 50);
    }
  }
  seen = new Set(openKeys);
  render();
});

function flashTitle() {
  let n = 0;
  const t = setInterval(() => {
    document.title = n % 2 ? baseTitle : (TYPE === "needle" ? "🔔 NEW NEEDLE REQUEST" : "⚠ NEW EMERGENCY");
    if (++n > 7) { clearInterval(t); document.title = baseTitle; }
  }, 700);
}

// ---------------- actions ----------------
async function setStatus(key, status) {
  const changes = status === "accepted"
    ? { status: "accepted", acceptedAt: serverTimestamp() }
    : { status: "done", doneAt: serverTimestamp(), doneBy: TEAM };
  try {
    await update(ref(db, `${PATHS.requests}/${key}`), changes);
  } catch (e) {
    alert("Could not save: " + e.message);
  }
}

// ---------------- rendering ----------------
function render() {
  const now = serverNow();
  const today = startOfToday();

  const open = needle.filter((r) => r.status !== "done").sort((a, b) => a.requestedAt - b.requestedAt);
  const doneToday = needle
    .filter((r) => r.status === "done" && (r.doneAt || r.machineClearedAt || 0) >= today)
    .sort((a, b) => (b.doneAt || b.machineClearedAt) - (a.doneAt || a.machineClearedAt));

  $("sPending").textContent = open.filter((r) => r.status !== "accepted").length;
  $("sAccepted").textContent = open.filter((r) => r.status === "accepted").length;
  $("sDone").textContent = doneToday.length;
  const times = doneToday.map((r) => (r.doneAt || r.machineClearedAt) - r.requestedAt).filter((t) => t >= 0);
  $("sAvg").textContent = times.length ? fmtDuration(times.reduce((a, b) => a + b, 0) / times.length) : "–";

  // Open request cards
  const cards = open.map((r) => {
    const wait = now - r.requestedAt;
    const accepted = r.status === "accepted";
    return `<article class="card req-card ${accepted ? "accepted" : ""}" data-key="${escapeHtml(r.key)}">
      <div>
        <div class="line">${escapeHtml(r.line || "Unknown line")}</div>
        <div class="meta">Machine ${escapeHtml(r.machine || "–")} · requested ${fmtTime(r.requestedAt)}</div>
      </div>
      <div>
        <div class="meta">${accepted ? `On the way since ${fmtTime(r.acceptedAt)}` : "Waiting for"}</div>
        <div class="wait ${wait > LATE_MS ? "late" : ""}">${fmtDuration(wait)}</div>
      </div>
      <div class="actions">
        ${accepted ? "" : `<button class="btn" data-act="accepted" data-key="${escapeHtml(r.key)}">I'm going</button>`}
        <button class="btn btn-good" data-act="done" data-key="${escapeHtml(r.key)}">${DONE_LABEL}</button>
      </div>
    </article>`;
  }).join("");
  const box = $("open");
  const html = cards || `<p class="muted">No open requests. New ones appear here instantly.</p>`;
  if (box.innerHTML !== html) {
    const flashing = new Set([...box.querySelectorAll(".flash")].map((e) => e.dataset.key));
    box.innerHTML = html;
    flashing.forEach((k) => box.querySelector(`[data-key="${k}"]`)?.classList.add("flash"));
    box.querySelectorAll("button[data-act]").forEach((b) => (b.onclick = () => setStatus(b.dataset.key, b.dataset.act)));
  }

  // Requests by line today
  const todayAll = needle.filter((r) => r.requestedAt >= today);
  const lines = {};
  todayAll.forEach((r) => {
    const l = (lines[r.line || "Unknown"] ||= { n: 0, times: [] });
    l.n++;
    const end = r.doneAt || r.machineClearedAt;
    if (end) l.times.push(end - r.requestedAt);
  });
  const lineRows = Object.entries(lines).sort((a, b) => b[1].n - a[1].n).map(([name, l]) => {
    const avg = l.times.length ? l.times.reduce((a, b) => a + b, 0) / l.times.length : null;
    const max = l.times.length ? Math.max(...l.times) : null;
    return `<tr><td><strong>${escapeHtml(name)}</strong></td><td class="num">${l.n}</td>
      <td class="num">${avg === null ? "–" : fmtDuration(avg)}</td><td class="num">${max === null ? "–" : fmtDuration(max)}</td></tr>`;
  }).join("");
  setHtml($("byLine"), lineRows || `<tr><td colspan="4" class="empty">No requests today</td></tr>`);

  // Finished today
  const doneRows = doneToday.map((r) => {
    const end = r.doneAt || r.machineClearedAt;
    return `<tr><td><strong>${escapeHtml(r.line || "–")}</strong></td><td>${escapeHtml(r.machine || "–")}</td>
      <td>${fmtTime(r.requestedAt)}</td><td>${fmtTime(end)}</td>
      <td>${r.doneBy ? escapeHtml(r.doneBy) : "machine button"}</td><td class="num">${fmtDuration(end - r.requestedAt)}</td></tr>`;
  }).join("");
  setHtml($("done"), doneRows || `<tr><td colspan="6" class="empty">Nothing finished yet today</td></tr>`);
}

// Update waiting timers every second
setInterval(render, 1000);
