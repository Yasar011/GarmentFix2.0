// Shared helpers: machine states, formatting, chart theme

// State codes sent by the ESP32. Each state has a label + icon so color never carries meaning alone.
export const STATES = {
  0: { label: "Running",       cls: "good",     icon: "▶" },
  5: { label: "Stopped",       cls: "warning",  icon: "■" },
  3: { label: "Idle 2 min",    cls: "serious",  icon: "⏸" },
  2: { label: "Emergency",     cls: "critical", icon: "⚠" },
  4: { label: "Needle change", cls: "needle",   icon: "✂" },
  1: { label: "2+ changes",    cls: "info",     icon: "↻" }
};
export const OFFLINE = { label: "Offline", cls: "muted", icon: "○" };

export const DEVICE_TIMEOUT_MS = 10000;   // no live update for 10 s = machine offline

export function stateInfo(live, now) {
  if (!live || !live.updatedAt || now - live.updatedAt > DEVICE_TIMEOUT_MS) return OFFLINE;
  return STATES[live.state] || { label: live.stateText || "Unknown", cls: "muted", icon: "?" };
}

export function chip(info) {
  return `<span class="chip chip-${info.cls}"><span aria-hidden="true">${info.icon}</span> ${info.label}</span>`;
}

export function escapeHtml(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

export const fmtNum = (v, digits = 0) =>
  v === null || v === undefined || Number.isNaN(v) ? "–" : Number(v).toLocaleString(undefined, { minimumFractionDigits: digits, maximumFractionDigits: digits });

export function fmtTime(ms) {
  if (!ms) return "–";
  return new Date(ms).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

export function fmtDateTime(ms) {
  if (!ms) return "–";
  const d = new Date(ms);
  return d.toLocaleDateString([], { day: "2-digit", month: "short" }) + " " +
         d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

export function fmtDuration(ms) {
  if (ms === null || ms === undefined || ms < 0) return "–";
  const s = Math.floor(ms / 1000);
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
  if (h > 0) return `${h}h ${String(m).padStart(2, "0")}m`;
  if (m > 0) return `${m}m ${String(sec).padStart(2, "0")}s`;
  return `${sec}s`;
}

export function fmtAgo(ms, now) {
  if (!ms) return "never";
  const d = now - ms;
  if (d < 5000) return "just now";
  return fmtDuration(d) + " ago";
}

export function startOfToday() {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

// ---------------- Chart theme (reads the CSS variables, light or dark) ----------------
export function cssVar(name) {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
}

// Vertical crosshair line on hover (line charts)
export const crosshairPlugin = {
  id: "crosshair",
  afterDraw(chart) {
    const active = chart.tooltip?.getActiveElements?.() || [];
    if (!active.length || chart.config.type !== "line") return;
    const x = active[0].element.x;
    const { top, bottom } = chart.chartArea;
    const ctx = chart.ctx;
    ctx.save();
    ctx.strokeStyle = cssVar("--axis");
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(x, top);
    ctx.lineTo(x, bottom);
    ctx.stroke();
    ctx.restore();
  }
};

export function baseChartOptions(unit) {
  const muted = cssVar("--text-muted");
  const grid = cssVar("--grid");
  const axis = cssVar("--axis");
  return {
    responsive: true,
    maintainAspectRatio: false,
    animation: false,
    interaction: { mode: "index", intersect: false },
    plugins: {
      legend: { display: false },          // single series: the card title names it
      tooltip: {
        backgroundColor: cssVar("--surface-2"),
        titleColor: cssVar("--text-primary"),
        bodyColor: cssVar("--text-secondary"),
        borderColor: cssVar("--border"),
        borderWidth: 1,
        padding: 10,
        displayColors: false,
        callbacks: { label: (c) => `${fmtNum(c.parsed.y ?? c.parsed.x, unit === "g" ? 3 : unit === "°C" ? 1 : 0)} ${unit}` }
      }
    },
    scales: {
      x: {
        ticks: { color: muted, maxRotation: 0, autoSkip: true, maxTicksLimit: 6, font: { size: 11 } },
        grid: { display: false },
        border: { color: axis }
      },
      y: {
        beginAtZero: unit !== "°C",
        ticks: { color: muted, maxTicksLimit: 5, font: { size: 11 } },
        grid: { color: grid },
        border: { display: false }
      }
    },
    elements: {
      line: { borderWidth: 2, cubicInterpolationMode: "monotone" },   // smooth, never overshoots below 0
      point: { radius: 0, hoverRadius: 4, hoverBorderWidth: 2, hoverBorderColor: cssVar("--surface-1") }
    }
  };
}

export function lineDataset(color) {
  return { data: [], borderColor: color, backgroundColor: color, pointHoverBackgroundColor: color, spanGaps: true, fill: false };
}

// Categorical colors in fixed order (color follows the entity, never its rank)
export const seriesColor = (i) => cssVar(`--s${(i % 8) + 1}`);

// Name label at the end of each line (multi-series line charts with up to 4 series)
export const endLabelPlugin = {
  id: "endLabels",
  afterDatasetsDraw(chart) {
    if (chart.config.type !== "line" || chart.data.datasets.length < 2 || chart.data.datasets.length > 4) return;
    const ctx = chart.ctx;
    ctx.save();
    ctx.font = "600 11px system-ui, -apple-system, 'Segoe UI', sans-serif";
    ctx.fillStyle = cssVar("--text-secondary");
    ctx.textBaseline = "middle";
    chart.data.datasets.forEach((ds, i) => {
      const meta = chart.getDatasetMeta(i);
      if (meta.hidden) return;
      for (let p = meta.data.length - 1; p >= 0; p--) {
        if (ds.data[p] !== null && ds.data[p] !== undefined) {
          const pt = meta.data[p];
          ctx.fillText(ds.label, pt.x + 6, pt.y);
          break;
        }
      }
    });
    ctx.restore();
  }
};

// Dashed warning / critical limit lines: options.plugins.thresholds = [{ value, label, colorVar }]
export const thresholdPlugin = {
  id: "thresholds",
  afterDatasetsDraw(chart, _args, opts) {
    const list = opts?.lines || [];
    if (!list.length) return;
    const { ctx, chartArea: { left, right, top, bottom }, scales: { y } } = chart;
    ctx.save();
    list.forEach((t) => {
      const py = y.getPixelForValue(t.value);
      if (py < top || py > bottom) return;
      ctx.strokeStyle = cssVar(t.colorVar);
      ctx.setLineDash([5, 4]);
      ctx.lineWidth = 1.5;
      ctx.beginPath(); ctx.moveTo(left, py); ctx.lineTo(right, py); ctx.stroke();
      ctx.setLineDash([]);
      ctx.fillStyle = cssVar("--text-secondary");
      ctx.font = "11px system-ui, -apple-system, 'Segoe UI', sans-serif";
      ctx.textAlign = "right";
      ctx.fillText(t.label, right, py - 5);
    });
    ctx.restore();
  }
};

// HTML legend: items = [{ label, color, box }]
export function renderLegend(el, items) {
  const html = items.map((it) =>
    `<span><i class="${it.box ? "box" : ""}" style="background:${it.color}"></i>${escapeHtml(it.label)}</span>`).join("");
  if (el.innerHTML !== html) el.innerHTML = html;
}

export function downloadCsv(filename, rows) {
  const esc = (v) => {
    const s = v === null || v === undefined ? "" : String(v);
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const csv = rows.map((r) => r.map(esc).join(",")).join("\n");
  const blob = new Blob([csv], { type: "text/csv;charset=utf-8" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

// Re-theme all charts when the OS switches light/dark
export function onThemeChange(cb) {
  window.matchMedia("(prefers-color-scheme: dark)").addEventListener("change", cb);
}
