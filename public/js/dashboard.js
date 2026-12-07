/**
 * Dashboard: rivalry over time.
 *
 * Fetches the whole play log once (a single read-only SELECT through /v1/query)
 * and derives every chart client-side. Chart instances live outside Alpine so
 * its reactive proxies never wrap them.
 */

const DASHBOARD_SQL =
  'SELECT log.play_id AS playId, log.date AS date, log.id AS gameId, bgg.name AS name, log.winner AS winner ' +
  'FROM log LEFT JOIN bgg ON bgg.id = log.id ORDER BY log.date ASC, log.play_id ASC';

const RIVALS = ['Andrew', 'Trish'];

// ===== PURE STATS (no DOM, no Alpine) =====

const dashStats = {
  /** Plays per calendar month, gap months filled with 0. */
  playsPerMonth(rows) {
    if (rows.length === 0) return [];
    const counts = new Map();
    for (const r of rows) {
      const m = r.date.slice(0, 7);
      counts.set(m, (counts.get(m) || 0) + 1);
    }
    const first = rows[0].date.slice(0, 7);
    const now = new Date();
    const last = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
    const end = last > rows[rows.length - 1].date.slice(0, 7) ? last : rows[rows.length - 1].date.slice(0, 7);
    const out = [];
    let [y, mo] = first.split('-').map(Number);
    for (;;) {
      const key = `${y}-${String(mo).padStart(2, '0')}`;
      out.push({ month: key, plays: counts.get(key) || 0 });
      if (key >= end) break;
      mo += 1;
      if (mo > 12) { mo = 1; y += 1; }
    }
    return out;
  },

  /** Only plays that one rival won outright. Draws and co-op results are excluded. */
  decided(rows) {
    return rows.filter(r => RIVALS.includes(r.winner));
  },

  /**
   * Andrew's share of the last `window` decided games, after each decided game.
   * Starts once the window is full (or at the last game if there are fewer).
   */
  rollingShare(rows, window) {
    const d = this.decided(rows);
    const out = [];
    let andrew = 0;
    for (let i = 0; i < d.length; i++) {
      if (d[i].winner === 'Andrew') andrew++;
      if (i >= window && d[i - window].winner === 'Andrew') andrew--;
      const n = Math.min(i + 1, window);
      if (i + 1 >= Math.min(window, d.length)) {
        out.push({ n: i + 1, date: d[i].date, name: d[i].name, share: andrew / n, size: n });
      }
    }
    return out;
  },

  /**
   * Win streaks. A streak is consecutive outright wins by one rival.
   * A Draw ends the current streak. Co-op results ("Andrew & Trish", "Game")
   * are skipped and neither extend nor break a streak.
   */
  streaks(rows) {
    const longest = { Andrew: null, Trish: null };
    let cur = null;
    const close = () => {
      if (cur && (!longest[cur.player] || cur.length > longest[cur.player].length)) {
        longest[cur.player] = { ...cur };
      }
    };
    for (const r of rows) {
      if (RIVALS.includes(r.winner)) {
        if (cur && cur.player === r.winner) {
          cur.length++;
          cur.end = r.date;
        } else {
          close();
          cur = { player: r.winner, length: 1, start: r.date, end: r.date };
        }
      } else if (r.winner === 'Draw' || !r.winner) {
        close();
        cur = null;
      }
    }
    close();
    return { current: cur, longest };
  },

  /** Last n plays, newest last, with a short label so outcome is never colour-only. */
  recentStrip(rows, n = 40) {
    const short = { Andrew: 'A', Trish: 'T', Draw: '=', 'Andrew & Trish': '+', Game: '×' };
    return rows.slice(-n).map(r => ({
      ...r,
      label: short[r.winner] || '?',
      kind: r.winner === 'Andrew' ? 'andrew' : r.winner === 'Trish' ? 'trish' : 'other',
    }));
  },

  /** Per-game outright wins, games with at least `minDecided` decided plays, most played first. */
  headToHead(rows, minDecided = 3, top = 20) {
    const byGame = new Map();
    for (const r of rows) {
      const g = byGame.get(r.gameId) || { gameId: r.gameId, name: r.name || `#${r.gameId}`, andrew: 0, trish: 0, other: 0 };
      if (r.winner === 'Andrew') g.andrew++;
      else if (r.winner === 'Trish') g.trish++;
      else g.other++;
      byGame.set(r.gameId, g);
    }
    return [...byGame.values()]
      .filter(g => g.andrew + g.trish >= minDecided)
      .sort((a, b) => (b.andrew + b.trish) - (a.andrew + a.trish) || a.name.localeCompare(b.name))
      .slice(0, top);
  },

  totals(rows) {
    const d = this.decided(rows);
    const andrew = d.filter(r => r.winner === 'Andrew').length;
    const cutoff = new Date();
    cutoff.setFullYear(cutoff.getFullYear() - 1);
    const cutoffStr = cutoff.toISOString().slice(0, 10);
    return {
      plays: rows.length,
      lastYear: rows.filter(r => r.date >= cutoffStr).length,
      andrew,
      trish: d.length - andrew,
      decided: d.length,
    };
  },
};

// ===== CHARTS =====

const dashCharts = {};

function cssVar(name) {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
}

function alpha(hex, a) {
  const h = hex.replace('#', '');
  const n = parseInt(h.length === 3 ? h.split('').map(c => c + c).join('') : h, 16);
  return `rgba(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}, ${a})`;
}

function themeColors() {
  return {
    andrew: cssVar('--primary-color'),
    trish: cssVar('--pink'),
    neutral: cssVar('--secondary-color'),
    text: cssVar('--text-primary'),
    muted: cssVar('--text-secondary'),
    grid: cssVar('--border'),
  };
}

function replaceChart(key, canvasId, config) {
  if (dashCharts[key]) dashCharts[key].destroy();
  const el = document.getElementById(canvasId);
  if (!el || typeof Chart === 'undefined') return;
  dashCharts[key] = new Chart(el, config);
}

function baseScales(c) {
  return {
    x: { grid: { display: false }, ticks: { color: c.muted }, border: { color: c.grid } },
    y: { grid: { color: c.grid }, ticks: { color: c.muted }, border: { display: false } },
  };
}

function renderDashboardCharts(store) {
  const c = themeColors();
  Chart.defaults.font.family = getComputedStyle(document.body).fontFamily;
  Chart.defaults.color = c.muted;

  // 1. Plays per month (single series, neutral: it's volume, not a rival).
  const monthly = store.monthly;
  replaceChart('monthly', 'chart-monthly', {
    type: 'bar',
    data: {
      labels: monthly.map(m => m.month),
      datasets: [{
        label: 'Plays',
        data: monthly.map(m => m.plays),
        backgroundColor: c.neutral,
        borderRadius: { topLeft: 4, topRight: 4 },
        borderSkipped: 'bottom',
        maxBarThickness: 18,
        categoryPercentage: 0.85,
      }],
    },
    options: {
      maintainAspectRatio: false,
      plugins: {
        legend: { display: false },
        tooltip: { callbacks: { label: ctx => `${ctx.parsed.y} play${ctx.parsed.y === 1 ? '' : 's'}` } },
      },
      scales: {
        ...baseScales(c),
        x: { ...baseScales(c).x, ticks: { color: c.muted, autoSkip: true, maxRotation: 0, autoSkipPadding: 12 } },
        y: { ...baseScales(c).y, beginAtZero: true, ticks: { color: c.muted, precision: 0 } },
      },
    },
  });

  // 2. Rolling win share: one line (Andrew's share), shaded towards whoever leads.
  const rolling = store.rolling;
  replaceChart('rolling', 'chart-rolling', {
    type: 'line',
    data: {
      datasets: [
        {
          label: "Andrew's share",
          data: rolling.map(p => ({ x: p.n, y: Math.round(p.share * 1000) / 10 })),
          borderWidth: 2,
          pointRadius: 0,
          pointHitRadius: 6,
          pointHoverRadius: 4,
          tension: 0.2,
          segment: { borderColor: ctx => (ctx.p1.parsed.y >= 50 ? c.andrew : c.trish) },
          borderColor: c.andrew,
          fill: { target: { value: 50 }, above: alpha(c.andrew, 0.15), below: alpha(c.trish, 0.15) },
        },
      ],
    },
    options: {
      maintainAspectRatio: false,
      interaction: { mode: 'nearest', axis: 'x', intersect: false },
      plugins: {
        legend: { display: false },
        tooltip: {
          callbacks: {
            title: items => {
              const p = rolling[items[0].dataIndex];
              return `Game ${p.n} · ${p.date}`;
            },
            label: items => {
              const p = rolling[items.dataIndex];
              const a = Math.round(p.share * 100);
              return `Andrew ${a}% · Trish ${100 - a}% (last ${p.size})`;
            },
          },
        },
      },
      scales: {
        x: { type: 'linear', grid: { display: false }, ticks: { color: c.muted, precision: 0 },
             title: { display: true, text: 'Decided game #', color: c.muted }, border: { color: c.grid } },
        y: { min: 0, max: 100, grid: { color: ctx => (ctx.tick.value === 50 ? c.muted : c.grid) },
             ticks: { color: c.muted, stepSize: 25, callback: v => `${v}%` }, border: { display: false } },
      },
    },
  });

  // 3. Head-to-head per game: diverging bars, Andrew left, Trish right.
  const h2h = store.h2h;
  replaceChart('h2h', 'chart-h2h', {
    type: 'bar',
    data: {
      labels: h2h.map(g => g.name),
      datasets: [
        { label: 'Andrew', data: h2h.map(g => -g.andrew), backgroundColor: c.andrew,
          borderRadius: 4, borderSkipped: false, maxBarThickness: 16 },
        { label: 'Trish', data: h2h.map(g => g.trish), backgroundColor: c.trish,
          borderRadius: 4, borderSkipped: false, maxBarThickness: 16 },
      ],
    },
    options: {
      indexAxis: 'y',
      maintainAspectRatio: false,
      plugins: {
        legend: { position: 'top', align: 'start', labels: { color: c.text, boxWidth: 12, boxHeight: 12 } },
        tooltip: {
          callbacks: {
            label: ctx => `${ctx.dataset.label}: ${Math.abs(ctx.parsed.x)} win${Math.abs(ctx.parsed.x) === 1 ? '' : 's'}`,
            afterBody: items => {
              const g = h2h[items[0].dataIndex];
              return g.other ? `Draws / co-op: ${g.other}` : '';
            },
          },
        },
      },
      scales: {
        x: { stacked: true, grid: { color: ctx => (ctx.tick.value === 0 ? c.muted : c.grid) },
             ticks: { color: c.muted, precision: 0, callback: v => Math.abs(v) }, border: { display: false } },
        y: { stacked: true, grid: { display: false }, ticks: { color: c.text, autoSkip: false }, border: { display: false } },
      },
    },
  });
}

// ===== ALPINE STORE =====

document.addEventListener('alpine:init', () => {
  Alpine.store('dashboard', {
    rows: [],
    loaded: false,
    window: 20,
    minDecided: 3,

    async load() {
      Alpine.store('app').setLoading(true, 'Loading dashboard...');
      const response = await api.query(DASHBOARD_SQL);
      const rows = response && response.success && response.data && (response.data.data || response.data);
      if (Array.isArray(rows)) {
        this.rows = rows.filter(r => r.date);
        this.loaded = true;
        this.render();
      } else {
        console.error('Failed to load dashboard data:', response);
        Alpine.store('app').setError((response && response.error) || 'Failed to load dashboard data');
      }
      Alpine.store('app').setLoading(false);
    },

    render() {
      // Wait until x-show has made the view visible so canvases have a real size;
      // Chart.js lays out wrongly if created inside a display:none container.
      let tries = 0;
      const attempt = () => {
        const el = document.getElementById('chart-monthly');
        if (typeof Chart !== 'undefined' && el && el.offsetWidth > 0) {
          renderDashboardCharts(this);
        } else if (tries++ < 60) {
          requestAnimationFrame(attempt);
        }
      };
      requestAnimationFrame(attempt);
    },

    setWindow(w) {
      this.window = Number(w);
      this.render();
    },

    get totals() { return dashStats.totals(this.rows); },
    get monthly() { return dashStats.playsPerMonth(this.rows); },
    get rolling() { return dashStats.rollingShare(this.rows, this.window); },
    get streaks() { return dashStats.streaks(this.rows); },
    get strip() { return dashStats.recentStrip(this.rows, 40); },
    get h2h() { return dashStats.headToHead(this.rows, this.minDecided, 20); },

    get leaderLine() {
      const r = this.rolling;
      if (r.length === 0) return '';
      const a = Math.round(r[r.length - 1].share * 100);
      if (a === 50) return `Level over the last ${r[r.length - 1].size} decided games`;
      return a > 50
        ? `Andrew leads ${a}–${100 - a} over the last ${r[r.length - 1].size} decided games`
        : `Trish leads ${100 - a}–${a} over the last ${r[r.length - 1].size} decided games`;
    },
  });
});

// Re-theme charts when the OS colour scheme flips.
window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => {
  if (window.Alpine && Alpine.store('dashboard').loaded) Alpine.store('dashboard').render();
});

window.dashStats = dashStats;
