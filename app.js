/* ── KONG CRM — app.js ─────────────────────────────────
 *
 * DEVELOPER HANDOFF NOTES
 * ────────────────────────
 * This file contains all application logic for KONG CRM.
 * Currently uses localStorage for persistence.
 *
 * TO MIGRATE TO SUPABASE:
 * 1. Replace the S.get() / S.set() calls with Supabase queries
 * 2. Add Supabase Auth for email/password login
 * 3. Replace photo storage (base64) with Supabase Storage URLs
 * 4. All data structures are documented below
 *
 * SUPABASE TABLES NEEDED:
 * - athletes (see athlete object structure below)
 * - sessions / attLog (attendance log)
 * - comps (competition results)
 * - events (upcoming events)
 * - actLog (activity log)
 *
 * See developer brief for full schema.
 * ─────────────────────────────────────────────────────── */

'use strict';

// ── CONSTANTS ──────────────────────────────────────────
const BELTS = [
  { name: 'White', color: '#d4d4d4' },
  { name: 'Blue', color: '#1d4ed8' },
  { name: 'Purple', color: '#7c3aed' },
  { name: 'Brown', color: '#92400e' },
  { name: 'Black', color: '#111111' },
];

const BELT_MAP = { white: 0, blue: 1, purple: 2, brown: 3, black: 4 };
const BELT_CLS = { white: 'bw', blue: 'bbl', purple: 'bp', brown: 'bbr', black: 'bk' };

const AVATAR_COLORS = [
  '#B549B6', '#7c3aed', '#1d4ed8', '#047857',
  '#b45309', '#9f1239', '#0369a1', '#6d28d9'
];

const SKILLS = [
  'Pin Escapes', 'Defense → Offense', 'Pinning & Progression', 'Structured Variety',
  'Leg Locks', 'Wrestling Base', 'Conditioning', 'Competition IQ'
];

const INACTIVE_REASONS = ['Injury', 'Moved away', 'Quit', 'School', 'Sports Season'];

const STANDARD_COMP_DIVISIONS = [
  'Adult NOGI / Male / M50 / Intermediate / Under 210lbs',
  'Adult NOGI / Male / Intermediate / Under 210lbs',
  'Adult GI / Male / Beginner / Under 170lbs',
  'Adult NOGI / Male / Beginner / Under 170lbs',
  'Adult GI / Male / Intermediate / Under 185lbs',
  'Adult NOGI / Male / Intermediate / Under 185lbs',
  'Adult GI / Female / Beginner / Under 135lbs',
  'Adult NOGI / Female / Intermediate / Under 135lbs',
  'Teen GI / Male / Beginner / 147-160lbs',
];

// ── STATE ──────────────────────────────────────────────
let athletes = [];
let comps = [];
let events = [];
let attLog = [];
let actLog = [];
let curAthId = null;
let pendingBelt = null;
let curFilter = 'all';
let pendingInactiveId = null;
let pendingReactivateId = null;
let editingCompId = null;

// ── HELPERS ────────────────────────────────────────────
function newUUID() { return crypto.randomUUID(); }
function nowId() { return Date.now(); }
function todayISO() { return new Date().toISOString().split('T')[0]; }
function todayStr() { return new Date().toLocaleDateString('en-US', { month: 'short', year: 'numeric' }); }
function esc(s) { return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); }
function escAttr(s) { return esc(s).replace(/"/g, '&quot;'); }
function col(i) { return AVATAR_COLORS[i % AVATAR_COLORS.length]; }
function initials(a) { return (a.first[0] + a.last[0]).toUpperCase(); }
function beltIdx(b) { return BELT_MAP[b] || 0; }
function beltCls(b) { return BELT_CLS[b] || 'bw'; }

function fmtDate(d) {
  try { return new Date(d + 'T00:00:00').toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' }); }
  catch (e) { return d; }
}

function fmtShort(d) {
  try { return new Date(d + 'T00:00:00').toLocaleDateString('en-US', { month: 'short', day: 'numeric' }); }
  catch (e) { return d; }
}

function parseSinceText(str) {
  if (!str || typeof str !== 'string') return null;
  const yearMatch = str.match(/\b(20\d\d|19\d\d)\b/);
  if (!yearMatch) return null;
  const year = parseInt(yearMatch[1], 10);
  const months = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
  const lower = str.toLowerCase();
  let month = 0;
  for (let i = 0; i < months.length; i++) {
    if (lower.includes(months[i])) {
      month = i;
      break;
    }
  }
  return new Date(year, month, 1);
}

/**
 * TIME AT NLGA
 * Auto-calculates from sinceISO (YYYY-MM-DD) or sinceDisplay fallback.
 * Returns a short string like "2 yrs 3 mo" or "8 mo" or "3 wks"
 */
function timeAtNLGA(sinceISO, sinceDisplay = null) {
  let start = null;
  if (sinceISO) {
    const d = new Date(sinceISO.includes('T') ? sinceISO : sinceISO + 'T00:00:00');
    if (!isNaN(d.getTime())) start = d;
  }
  const parsedDisplay = parseSinceText(sinceDisplay);
  if (parsedDisplay) {
    if (!start || Math.abs(start.getFullYear() - parsedDisplay.getFullYear()) >= 1) {
      start = parsedDisplay;
    }
  }
  if (!start) return null;
  try {
    const now = new Date();
    let years = now.getFullYear() - start.getFullYear();
    let months = now.getMonth() - start.getMonth();
    if (months < 0) { years--; months += 12; }
    const totalMonths = years * 12 + months;
    if (totalMonths < 1) {
      const days = Math.floor((now - start) / (1000 * 60 * 60 * 24));
      if (days < 7) return days + ' day' + (days !== 1 ? 's' : '');
      return Math.floor(days / 7) + ' wk' + (Math.floor(days / 7) !== 1 ? 's' : '');
    }
    if (years === 0) return months + ' mo';
    if (months === 0) return years + ' yr' + (years !== 1 ? 's' : '');
    return years + ' yr ' + months + ' mo';
  } catch (e) { return null; }
}

function fmtContact(a) { return a.email || a.phone || '—'; }

function matchRecord(athleteId = null) {
  const rows = athleteId ? comps.filter(c => c.athleteId === athleteId) : comps;
  return rows.reduce((acc, c) => {
    acc.wins += c.matchesWon || 0;
    acc.losses += c.matchesLost || 0;
    return acc;
  }, { wins: 0, losses: 0 });
}

function paymentBadge(status) {
  const map = {
    active: ['pay-active', 'Active'],
    overdue: ['pay-overdue', 'Overdue'],
    cancelled: ['pay-cancelled', 'Cancelled'],
    inactive: ['pay-inactive', 'No Membership'],
  };
  const [cls, label] = map[status] || map.inactive;
  return `<span class="pay-badge ${cls}">${label}</span>`;
}

function addAct(txt) {
  const entry = { text: txt, time: todayStr() };
  actLog.unshift(entry);
  if (actLog.length > 20) actLog.pop();
  dbAddAct(txt, entry.time).catch(console.error);
}

// ── TOAST ──────────────────────────────────────────────
function toast(msg) {
  const t = document.getElementById('toast');
  t.textContent = msg;
  t.classList.add('show');
  setTimeout(() => t.classList.remove('show'), 2500);
}

/**
 * OPTIMISTIC UI HELPER
 * Runs an optimistic local mutation immediately, re-renders, then syncs
 * to Supabase in the background. On failure, rolls back using the
 * provided rollback function and shows an error toast.
 *
 * @param {Function} applyLocal   - mutates local state + calls render fns. Runs synchronously, first.
 * @param {Function} syncRemote   - async fn that performs the Supabase call. Must throw/reject on failure.
 * @param {Function} rollback     - undoes applyLocal's mutation + re-renders. Runs only on syncRemote failure.
 * @param {string}   errorMsg     - shown in the toast on failure.
 */
async function optimistic(applyLocal, syncRemote, rollback, errorMsg) {
  applyLocal();
  try {
    await syncRemote();
  } catch (err) {
    console.error(errorMsg, err);
    rollback();
    toast('⚠ ' + errorMsg);
  }
}

// ── AVATAR HTML ────────────────────────────────────────
function avHTML(a, size = 30, fs = 12) {
  const i = athletes.indexOf(a);
  const bg = col(i);
  if (a.photo) {
    return `<div class="av" style="width:${size}px;height:${size}px;">
      <img src="${a.photo}" style="width:100%;height:100%;object-fit:cover;border-radius:50%;">
    </div>`;
  }
  return `<div class="av" style="width:${size}px;height:${size}px;background:${bg};font-size:${fs}px;">${initials(a)}</div>`;
}

// ── MODAL HELPERS ──────────────────────────────────────
function openModal(id) { document.getElementById(id).style.display = 'flex'; }
function closeModal(id) { document.getElementById(id).style.display = 'none'; }

// ── NAVIGATION ─────────────────────────────────────────
function nav(page, el) {
  document.querySelectorAll('.page').forEach(p => p.classList.remove('on'));
  document.querySelectorAll('.ni').forEach(n => n.classList.remove('on'));
  document.getElementById('p-' + page).classList.add('on');
  if (el) el.classList.add('on');

  const titles = {
    dashboard: 'Dashboard', athletes: 'Athletes', attendance: 'Attendance',
    ranks: 'Ranks', competition: 'Competition Records', events: 'Events',
    merch: 'Merch Store', billing: 'Billing', profile: 'Athlete Profile'
  };
  document.getElementById('pg-title').textContent = titles[page] || page;
  renderPage(page);
}

function renderPage(p) {
  if (p === 'dashboard') renderDashboard();
  else if (p === 'athletes') renderAthletes();
  else if (p === 'attendance') renderAttendance();
  else if (p === 'ranks') renderRanks();
  else if (p === 'competition') renderComp();
  else if (p === 'events') renderEvents();
  else if (p === 'profile') renderProfile();
}

// ── DASHBOARD ──────────────────────────────────────────
function renderDashboard() {
  const active = athletes.filter(a => a.status === 'active');
  const inactive = athletes.filter(a => a.status === 'inactive');
  const wins = comps.reduce((sum, c) => sum + (c.matchesWon || 0), 0);
  const losses = comps.reduce((sum, c) => sum + (c.matchesLost || 0), 0);

  document.getElementById('s-active').textContent = active.length;
  document.getElementById('s-sessions').textContent = attLog.length;
  document.getElementById('s-record').textContent = wins + '-' + losses;
  document.getElementById('s-inactive').textContent = inactive.length;

  // Roster
  const rEl = document.getElementById('d-roster'); rEl.innerHTML = '';
  active.slice(0, 5).forEach(a => {
    rEl.innerHTML += `<div class="arow" data-profile="${a.id}">
      ${avHTML(a, 30, 12)}
      <div style="flex:1">
        <div style="font-weight:600;font-size:13px">${a.first} ${a.last}</div>
        <div style="font-size:11px;color:var(--text3)">${a.bg} · ${a.sessions} sessions</div>
      </div>
      <span class="bb ${beltCls(a.belt)}">${a.belt}</span>
    </div>`;
  });

  // Attendance bars
  const aEl = document.getElementById('d-att'); aEl.innerHTML = '';
  const mx = Math.max(...active.map(a => a.sessions), 1);
  active.slice(0, 5).forEach(a => {
    const p = Math.round((a.sessions / mx) * 100);
    aEl.innerHTML += `<div class="bar-row">
      <div class="bar-lbl" style="width:80px">${a.first} ${a.last[0]}.</div>
      <div class="bar-bg"><div class="bar-fill" style="width:${p}%"></div></div>
      <div class="bar-ct" style="width:20px">${a.sessions}</div>
    </div>`;
  });

  // Events
  const evEl = document.getElementById('d-events'); evEl.innerHTML = '';
  if (!events.length) { evEl.innerHTML = '<div class="empty-state">No upcoming events.</div>'; }
  events.slice(0, 3).forEach(ev => {
    const d = new Date(ev.date + 'T00:00:00');
    const mo = d.toLocaleDateString('en-US', { month: 'short' }).toUpperCase();
    const dy = d.getDate();
    evEl.innerHTML += `<div class="ev-item">
      <div class="ev-box"><div class="ev-mo">${mo}</div><div class="ev-dy">${dy}</div></div>
      <div>
        <div style="font-weight:600;font-size:13px">${ev.name}</div>
        <div style="font-size:11px;color:var(--text3)">${ev.loc}</div>
      </div>
    </div>`;
  });

  // Win/Loss
  const wlEl = document.getElementById('d-wl'); wlEl.innerHTML = '';
  athletes
    .map(a => ({ a, rec: matchRecord(a.id) }))
    .filter(({ rec }) => rec.wins + rec.losses > 0)
    .slice(0, 5)
    .forEach(({ a, rec }) => {
      const t = rec.wins + rec.losses || 1;
      const p = Math.round((rec.wins / t) * 100);
      wlEl.innerHTML += `<div class="wl-row">
        <div class="wl-n">${a.first} ${a.last[0]}.</div>
        <div class="wl-w">${rec.wins}W</div>
        <div class="wl-bg"><div class="wl-wf" style="width:${p}%"></div></div>
        <div class="wl-l">${rec.losses}L</div>
      </div>`;
    });

  // Activity log
  const lEl = document.getElementById('d-log'); lEl.innerHTML = '';
  (actLog.length ? actLog : [{ text: 'No activity yet.', time: '' }]).slice(0, 6).forEach(l => {
    lEl.innerHTML += `<div class="log-e">
      <div class="log-t">${l.time}</div>
      <div class="log-dot"></div>
      <div class="log-a">${l.text}</div>
    </div>`;
  });
}

// ── ATHLETES ───────────────────────────────────────────
function renderFTabs() {
  const all = athletes.length;
  const act = athletes.filter(a => a.status === 'active').length;
  const ina = athletes.filter(a => a.status === 'inactive').length;
  document.getElementById('ftabs').innerHTML = [
    { k: 'all', l: 'All', n: all },
    { k: 'active', l: 'Active', n: act },
    { k: 'inactive', l: 'Inactive', n: ina },
  ].map(t => `<button class="ftab${curFilter === t.k ? ' on' : ''}" data-filter="${t.k}">${t.l}<span class="ftab-ct">${t.n}</span></button>`).join('');
}

function renderAthletes(search = '') {
  renderFTabs();
  let list = athletes;
  if (search) list = list.filter(a => (a.first + ' ' + a.last + a.email + a.phone).toLowerCase().includes(search.toLowerCase()));
  const activeList = curFilter === 'inactive' ? [] : list.filter(a => a.status === 'active');
  const inactiveList = curFilter === 'active' ? [] : list.filter(a => a.status === 'inactive');

  const aEl = document.getElementById('a-list'); aEl.innerHTML = '';
  if (!activeList.length && curFilter !== 'inactive') {
    aEl.innerHTML = '<div class="empty-state">No active athletes.</div>';
  }
  activeList.forEach(a => {
    aEl.innerHTML += `<div class="td-row at8">
      <div class="td"><div class="ac">${avHTML(a, 28, 11)}<span style="font-weight:600;cursor:pointer" data-profile="${a.id}">${a.first} ${a.last}</span></div></div>
      <div class="td"><span class="bb ${beltCls(a.belt)}">${a.belt}</span></div>
      <div class="td"><span class="sb-active">● Active</span></div>
      <div class="td tdm" style="font-size:11px">${fmtContact(a)}</div>
      <div class="td tdm">${a.sessions}</div>
      <div class="td">${(() => { const r = matchRecord(a.id); return `<span style="color:var(--green)">${r.wins}W</span> <span style="color:var(--text3)">-</span> <span style="color:var(--red)">${r.losses}L</span>`; })()}</div>
      <div class="td">${paymentBadge(a.paymentStatus)}</div>
      <div class="td" style="display:flex;gap:4px">
        <button class="btn btn-sm" data-profile="${a.id}">View</button>
        <button class="btn btn-sm btn-red" data-inactive="${a.id}">Inactive</button>
      </div>
    </div>`;
  });

  const inacSec = document.getElementById('inactive-sec');
  const inacList = document.getElementById('inactive-list');
  inacList.innerHTML = '';
  if (!inactiveList.length) { inacSec.style.display = 'none'; return; }
  inacSec.style.display = 'block';
  inactiveList.forEach(a => {
    inacList.innerHTML += `<div class="inactive-card">
      ${avHTML(a, 32, 12)}
      <div style="flex:1">
        <div style="font-weight:600;font-size:13px">${a.first} ${a.last}</div>
        <div style="font-size:11px;color:var(--red);margin-top:1px">⚠ ${a.inactiveReason}${a.inactiveSince ? ' · since ' + a.inactiveSince : ''}</div>
        ${a.inactiveNotes ? `<div style="font-size:11px;color:var(--text3);margin-top:1px">${a.inactiveNotes}</div>` : ''}
      </div>
      <span class="bb ${beltCls(a.belt)}">${a.belt}</span>
      <button class="btn btn-sm" data-profile="${a.id}">View</button>
      <button class="btn btn-sm btn-green" data-reactivate="${a.id}">Reactivate</button>
    </div>`;
  });
}

// ── ATTENDANCE ─────────────────────────────────────────
function renderAttendance() {
  const lEl = document.getElementById('att-log'); lEl.innerHTML = '';
  if (!attLog.length) { lEl.innerHTML = '<div class="empty-state">No sessions logged yet.</div>'; }
  attLog.slice().reverse().slice(0, 10).forEach(s => {
    const names = s.athletes.map(id => {
      const a = athletes.find(x => x.id === id);
      return a ? a.first + ' ' + a.last[0] + '.' : '?';
    }).join(', ');
    lEl.innerHTML += `<div class="log-e">
      <div class="log-t" style="width:90px">${s.date}</div>
      <div class="log-dot"></div>
      <div class="log-a">${s.type} · ${s.athletes.length} athletes<br><span style="color:var(--text3);font-size:11px">${names}</span></div>
    </div>`;
  });

  document.getElementById('att-total').textContent = attLog.length;

  const counts = {};
  attLog.forEach(s => s.athletes.forEach(id => counts[id] = (counts[id] || 0) + 1));
  const topId = Object.keys(counts).sort((a, b) => counts[b] - counts[a])[0];
  const topA = topId ? athletes.find(a => a.id === topId) : null;
  document.getElementById('att-top').textContent = topA ? topA.first + ' ' + topA.last : '—';

  const bEl = document.getElementById('att-bars'); bEl.innerHTML = '';
  const mx = Math.max(...athletes.map(a => a.sessions), 1);
  athletes.forEach(a => {
    const p = Math.round((a.sessions / mx) * 100);
    bEl.innerHTML += `<div class="bar-row" style="margin-bottom:9px">
      <div class="bar-lbl" style="width:110px">${a.first} ${a.last}${a.status === 'inactive' ? ' ⚠' : ''}</div>
      <div class="bar-bg"><div class="bar-fill" style="width:${p}%"></div></div>
      <div class="bar-ct" style="width:40px">${a.sessions}</div>
    </div>`;
  });
}

// ── RANKS ──────────────────────────────────────────────
function renderRanks() {
  const active = athletes.filter(a => a.status === 'active');
  const rEl = document.getElementById('rank-list'); rEl.innerHTML = '';
  active.forEach(a => {
    rEl.innerHTML += `<div class="promo-row">
      <div class="pr-av" style="background:${col(athletes.indexOf(a))}">${avHTML(a, 34, 12)}</div>
      <div style="flex:1">
        <div style="font-weight:600;font-size:13px">${a.first} ${a.last}</div>
        <div style="font-size:11px;color:var(--text3)">${a.sessions} sessions</div>
      </div>
      <span class="bb ${beltCls(a.belt)}">${a.belt}</span>
    </div>`;
  });

  const dEl = document.getElementById('belt-dist'); dEl.innerHTML = '';
  BELTS.forEach(b => {
    const count = active.filter(a => a.belt === b.name.toLowerCase()).length;
    if (!count) return;
    const p = Math.round((count / active.length) * 100);
    dEl.innerHTML += `<div class="bar-row" style="margin-bottom:11px">
      <div class="bar-lbl" style="width:70px"><span class="bb ${beltCls(b.name.toLowerCase())}">${b.name}</span></div>
      <div class="bar-bg" style="margin-left:6px"><div class="bar-fill" style="width:${p}%"></div></div>
      <div class="bar-ct" style="width:24px">${count}</div>
    </div>`;
  });
}

// ── COMPETITION ─────────────────────────────────────────
function renderComp() {
  const wins = comps.reduce((sum, c) => sum + (c.matchesWon || 0), 0);
  const losses = comps.reduce((sum, c) => sum + (c.matchesLost || 0), 0);
  document.getElementById('c-wins').textContent = wins;
  document.getElementById('c-losses').textContent = losses;
  document.getElementById('c-gold').textContent = comps.filter(c => c.place === '1').length;
  document.getElementById('c-events').textContent = [...new Set(comps.map(c => c.event))].length;

  const el = document.getElementById('comp-list'); el.innerHTML = '';
  comps.slice().reverse().forEach(c => {
    const a = athletes.find(x => x.id === c.athleteId);
    const pMap = { '1': ['rg', 'GOLD'], '2': ['rs', 'SILVER'], '3': ['rbrz', 'BRONZE'], 'loss': ['rl', 'LOSS'] };
    const [cls, lbl] = pMap[c.place] || ['rl', '?'];
    const placeText = { '1': '1st', '2': '2nd', '3': '3rd', 'loss': 'Loss' }[c.place] || c.place;
    const matchRec = (c.matchesWon || c.matchesLost)
      ? `<span style="font-size:11px;color:var(--text3)">${c.matchesWon}-${c.matchesLost}</span>`
      : '';
    el.innerHTML += `<div class="td-row ct7">
      <div class="td" style="font-size:12px">${esc(c.event)}</div>
      <div class="td" style="font-size:12px">${esc(a ? a.first + ' ' + a.last : '?')}</div>
      <div class="td tdm">${esc(c.div)}</div>
      <div class="td tdm">${esc(fmtDate(c.date))}</div>
      <div class="td"><span class="rb ${cls}">${lbl}</span> ${matchRec}</div>
      <div class="td tdm">${esc(placeText)}</div>
      <div class="td" style="text-align:right">
        <button class="btn btn-sm btn-ghost" data-edit-comp="${escAttr(c.id)}">Edit</button>
      </div>
    </div>`;
  });
}

// ── EVENTS ─────────────────────────────────────────────
function renderEvents() {
  const el = document.getElementById('events-list'); el.innerHTML = '';
  if (!events.length) { el.innerHTML = '<div class="cs" style="text-align:center;color:var(--text3);font-size:13px;padding:30px">No events yet.</div>'; return; }
  events.forEach(ev => {
    const d = new Date(ev.date + 'T00:00:00');
    const mo = d.toLocaleDateString('en-US', { month: 'short' }).toUpperCase();
    const dy = d.getDate();
    el.innerHTML += `<div class="card" style="margin-bottom:10px;display:flex;align-items:center;gap:13px">
      <div class="ev-box" style="padding:6px 10px"><div class="ev-mo">${mo}</div><div class="ev-dy">${dy}</div></div>
      <div style="flex:1">
        <div style="font-family:'Bebas Neue',sans-serif;font-size:16px;letter-spacing:1px">${ev.name}</div>
        <div style="font-size:11px;color:var(--text3);margin-top:2px">${ev.loc}</div>
      </div>
      <button class="btn btn-sm btn-red" data-del-event="${ev.id}">Remove</button>
    </div>`;
  });
}

// ── PROFILE ────────────────────────────────────────────
function openProfile(id) {
  curAthId = id;
  pendingBelt = null;
  nav('profile', null);
}

function renderProfile() {
  const a = athletes.find(x => x.id === curAthId);
  if (!a) return;
  if (pendingBelt === null) pendingBelt = beltIdx(a.belt);

  const i = athletes.indexOf(a);
  const avEl = document.getElementById('prof-av');
  avEl.style.background = a.photo ? 'transparent' : col(i);
  avEl.innerHTML = a.photo
    ? `<img src="${a.photo}" style="width:100%;height:100%;object-fit:cover;">`
    : initials(a);

  document.getElementById('prof-name').textContent = a.first + ' ' + a.last;
  document.getElementById('prof-tag').textContent = 'NLGA · Member since ' + a.since;
  document.getElementById('prof-bg').innerHTML = `<span class="tag tag-comp">${a.bg || 'Athlete'}</span>`;

  // Time at NLGA
  const timeEl = document.getElementById('prof-time-nlga');
  const t = timeAtNLGA(a.sinceISO, a.since);
  if (t) { timeEl.innerHTML = `⏱ Time at NLGA: <span>${t}</span>`; timeEl.style.display = 'flex'; }
  else { timeEl.style.display = 'none'; }

  // Status tag
  const stTag = document.getElementById('prof-status-tag');
  stTag.innerHTML = a.status === 'active'
    ? '<span class="tag tag-act">Active</span>'
    : '<span class="tag tag-inact">Inactive</span>';

  // Inactive banner
  const banner = document.getElementById('prof-inactive-banner');
  if (a.status === 'inactive') {
    banner.style.display = 'flex';
    document.getElementById('prof-inactive-reason').textContent = '⚠ ' + a.inactiveReason + (a.inactiveSince ? ' · since ' + a.inactiveSince : '');
    document.getElementById('prof-inactive-notes').textContent = a.inactiveNotes || '';
  } else {
    banner.style.display = 'none';
  }

  // Status button
  const stBtn = document.getElementById('btn-toggle-status');
  stBtn.textContent = a.status === 'active' ? 'Mark Inactive' : 'Reactivate';
  stBtn.className = 'btn btn-sm ' + (a.status === 'active' ? 'btn-red' : 'btn-green');

  // Promotion date — default to today
  const promoDtEl = document.getElementById('promo-date');
  if (promoDtEl && !promoDtEl.value) promoDtEl.value = todayISO();

  // Belt
  const b = BELTS[beltIdx(a.belt)];
  document.getElementById('prof-swatch').style.background = b.color;
  document.getElementById('prof-belt-title').textContent = b.name + ' Belt';
  document.getElementById('prof-belt-title').style.color = beltIdx(a.belt) === 0 ? '#555' : b.color;
  document.getElementById('prof-since').textContent = 'Since ' + (a.history && a.history[0] ? a.history[0].date : '—');

  // Stats
  document.getElementById('prof-sess').textContent = a.sessions;
  const profRecord = matchRecord(a.id);
  document.getElementById('prof-wins').textContent = profRecord.wins;
  document.getElementById('prof-losses').textContent = profRecord.losses;
  document.getElementById('prof-medals').textContent = comps.filter(c => c.athleteId === a.id && c.place === '1').length;

  // Contact
  function setVal(id, val) {
    const el = document.getElementById(id);
    el.textContent = val || 'Not provided';
    el.className = 'cl-val' + (val ? '' : ' empty');
  }
  setVal('prof-email', a.email);
  setVal('prof-phone', a.phone);
  setVal('prof-addr', [a.street, a.city, a.statzip].filter(Boolean).join(', '));
  setVal('prof-physical', [a.age ? a.age + ' yrs' : null, a.weight || null, a.wclass || null].filter(Boolean).join(' · '));

  // Belt picker
  const pkEl = document.getElementById('prof-picker'); pkEl.innerHTML = '';
  BELTS.forEach((blt, idx) => {
    const wrap = document.createElement('div');
    wrap.className = 'bp-opt';
    const sw = document.createElement('div');
    sw.className = 'bp-sw' + (idx === pendingBelt ? ' sel' : '');
    sw.style.background = blt.color;
    sw.title = blt.name;
    sw.dataset.beltIdx = idx;
    const nm = document.createElement('div');
    nm.className = 'bp-nm';
    nm.textContent = blt.name;
    wrap.appendChild(sw);
    wrap.appendChild(nm);
    pkEl.appendChild(wrap);
  });

  // Timeline
  const tlEl = document.getElementById('prof-timeline'); tlEl.innerHTML = '';
  (a.history || []).forEach((item, idx) => {
    tlEl.innerHTML += `<div class="ti">
      <div class="ti-dot${idx === 0 ? ' fill' : ''}"></div>
      <div class="ti-date">${item.date}</div>
      <div class="ti-label">${item.label}</div>
    </div>`;
  });

  // Skills
  const skEl = document.getElementById('prof-skills'); skEl.innerHTML = '';
  const left = document.createElement('div');
  const right = document.createElement('div');
  SKILLS.forEach((s, idx) => {
    const val = a.skills ? a.skills[idx] : 65;
    const html = `<div class="sk-row">
      <div class="sk-lbl">${s}</div>
      <div class="sk-track"><div class="sk-fill" style="width:${val}%"></div></div>
      <div class="sk-val">${val}</div>
    </div>`;
    (idx < 4 ? left : right).innerHTML += html;
  });
  skEl.appendChild(left);
  skEl.appendChild(right);

  // Heatmap
  const hmEl = document.getElementById('prof-hm');
  const dateSet = new Set(attLog.filter(s => s.athletes.includes(a.id)).map(s => s.rawDate || s.date));
  let hh = '';
  const now = new Date();
  for (let w = 12; w >= 0; w--) {
    for (let d = 6; d >= 0; d--) {
      const dt = new Date(now);
      dt.setDate(dt.getDate() - (w * 7 + d));
      const iso = dt.toISOString().split('T')[0];
      hh += `<div class="hc ${dateSet.has(iso) ? 'h3' : 'h0'}" title="${fmtShort(iso)}"></div>`;
    }
  }
  hmEl.innerHTML = hh;
  document.getElementById('prof-hm-stat').textContent = a.sessions + ' total sessions';

  // Competition
  const cpEl = document.getElementById('prof-comp'); cpEl.innerHTML = '';
  const myComps = comps.filter(c => c.athleteId === a.id);
  if (!myComps.length) { cpEl.innerHTML = '<div class="empty-state">No results yet.</div>'; }
  myComps.slice().reverse().forEach(c => {
    const pMap = { '1': ['cri-g', '🥇', '1st'], '2': ['cri-s', '🥈', '2nd'], '3': ['cri-s', '🥉', '3rd'], 'loss': ['cri-l', '✕', 'Loss'] };
    const [cls, ico, lbl] = pMap[c.place] || ['cri-l', '?', '?'];
    const matchRec = (c.matchesWon || c.matchesLost) ? `${c.matchesWon}-${c.matchesLost}` : '';
    cpEl.innerHTML += `<div class="cr">
      <div class="cri ${cls}">${ico}</div>
      <div style="flex:1">
        <div style="font-weight:600;font-size:12px">${esc(c.event)}</div>
        <div style="font-size:11px;color:var(--text3)">${esc(c.div)}</div>
      </div>
      <div style="text-align:right">
        <div style="font-family:'Bebas Neue',sans-serif;font-size:14px">${lbl}</div>
        ${matchRec ? `<div style="font-size:11px;font-weight:600;color:var(--text2)">${matchRec}</div>` : ''}
        <div style="font-size:10px;color:var(--text3)">${esc(fmtDate(c.date))}</div>
      </div>
      <button class="btn btn-sm btn-ghost" data-edit-comp="${escAttr(c.id)}" style="margin-left:4px">Edit</button>
    </div>`;
  });

  renderNotes(a);
  renderMembership(a);
}

function renderMembership(a) {
  document.getElementById('prof-payment-badge').innerHTML = paymentBadge(a.paymentStatus);

  const lines = [];
  if (a.lastPaymentDate) lines.push(`Last payment: ${fmtDate(a.lastPaymentDate)}`);
  if (a.nextPaymentDue) lines.push(`Next payment due: ${fmtDate(a.nextPaymentDue)}`);
  if (!lines.length) lines.push('No billing history yet.');
  document.getElementById('prof-billing-info').innerHTML = lines.join('<br>');

  document.getElementById('prof-payment-link-box').style.display = 'none';
  document.getElementById('prof-payment-link-box').textContent = '';

  const btn = document.getElementById('btn-send-payment-link');
  btn.textContent = a.paymentStatus === 'active' ? 'Send New Payment Link' : 'Send Payment Link';
}

async function sendPaymentLink() { const a = athletes.find(x => x.id === curAthId); if (!a) return; if (!a.email) { toast('Add an email address for this athlete first.'); return; } const btn = document.getElementById('btn-send-payment-link'); const originalText = btn.textContent; btn.textContent = 'Creating link…'; btn.disabled = true; try { const { data: { session } } = await db.auth.getSession(); if (!session) { toast('Your session expired — please sign in again.'); return; } const res = await fetch('/api/create-checkout-session', { method: 'POST', headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + session.access_token, }, body: JSON.stringify({ athleteId: a.id }), }); const result = await res.json(); if (!res.ok) { toast('⚠ ' + (result.error || 'Could not create payment link.')); return; } const box = document.getElementById('prof-payment-link-box'); box.textContent = result.url; box.style.display = 'block'; try { await navigator.clipboard.writeText(result.url); if (result.emailSent) { toast(`Payment link emailed to ${a.first} and copied`); } else { toast(`Payment link created and copied — share it with ${a.first}`); } } catch (clipErr) { if (result.emailSent) { toast(`Payment link emailed to ${a.first}`); } else { toast('Payment link created — copy it below'); } } } catch (err) { console.error('Create checkout session failed:', err); toast('⚠ Could not create payment link — please try again.'); } finally { btn.textContent = originalText; btn.disabled = false; } }

// ── NOTES ──────────────────────────────────────────────
function renderNotes(a) {
  if (!a) a = athletes.find(x => x.id === curAthId);
  if (!a) return;
  const el = document.getElementById('prof-notes'); el.innerHTML = '';
  if (!a.notes || !a.notes.length) { el.innerHTML = '<div class="empty-state">No notes yet.</div>'; return; }
  [...a.notes].reverse().forEach(n => {
    if (n.editing) {
      el.innerHTML += `<div class="note-wrap"><div class="note-edit">
        <div class="note-d">${n.date}</div>
        <textarea class="note-ta" id="edit-${n.id}" rows="3">${esc(n.text)}</textarea>
        <div class="note-ea">
          <button class="btn btn-sm btn-ghost" data-cancel-edit="${n.id}">Cancel</button>
          <button class="btn btn-sm btn-p" data-save-edit="${n.id}">Save</button>
        </div>
      </div></div>`;
    } else {
      el.innerHTML += `<div class="note-wrap"><div class="note-view">
        <div class="note-d">
          <span>${n.date}</span>
          <div class="note-actions">
            <button class="btn btn-sm btn-ghost" data-start-edit="${n.id}" style="padding:2px 6px;font-size:10px">Edit</button>
            <button class="btn btn-sm btn-red" data-del-note="${n.id}" style="padding:2px 6px;font-size:10px">Del</button>
          </div>
        </div>
        <div class="note-t">${esc(n.text)}</div>
      </div></div>`;
    }
  });
}

// ── PROMOTION ──────────────────────────────────────────
function promote() {
  const a = athletes.find(x => x.id === curAthId);
  if (!a) return;
  const prevBelt = a.belt;
  const prevHistory = a.history ? [...a.history] : [];
  const prevName = BELTS[beltIdx(prevBelt)].name;

  const promoDateEl = document.getElementById('promo-date');
  const promoISO = promoDateEl && promoDateEl.value ? promoDateEl.value : todayISO();
  const promoParts = promoISO.split('-');
  const promoDisplay = promoParts.length === 3
    ? new Date(+promoParts[0], +promoParts[1] - 1, +promoParts[2]).toLocaleDateString('en-US', { month: 'short', year: 'numeric' })
    : todayStr();
  const newBeltName = BELTS[pendingBelt].name;

  optimistic(
    () => {
      a.belt = newBeltName.toLowerCase();
      a.history = [{ date: promoDisplay, label: newBeltName + ' Belt' }, ...prevHistory];
      addAct(`${a.first} ${a.last} promoted: ${prevName} → ${newBeltName} Belt`);
      renderProfile();
      toast('🎉 ' + prevName + ' → ' + newBeltName + ' Belt');
    },
    () => dbUpdateAthlete(a),
    () => {
      a.belt = prevBelt;
      a.history = prevHistory;
      renderProfile();
    },
    `Could not save promotion for ${a.first} ${a.last} — please try again.`
  );
}

// ── STATUS ─────────────────────────────────────────────
function openMarkInactive(id) {
  pendingInactiveId = id;
  const a = athletes.find(x => x.id === id);
  document.getElementById('inactive-sub').textContent = `${a.first} ${a.last} will be moved off the active roster. All data and history is preserved.`;
  document.getElementById('inactive-notes').value = '';
  openModal('inactive-modal');
}

function markInactive() {
  const a = athletes.find(x => x.id === pendingInactiveId);
  if (!a) return;
  const prior = { status: a.status, inactiveReason: a.inactiveReason, inactiveNotes: a.inactiveNotes, inactiveSince: a.inactiveSince };
  const reason = document.getElementById('inactive-reason').value;
  const notes = document.getElementById('inactive-notes').value.trim();

  closeModal('inactive-modal');

  optimistic(
    () => {
      a.status = 'inactive';
      a.inactiveReason = reason;
      a.inactiveNotes = notes;
      a.inactiveSince = todayStr();
      addAct(`${a.first} ${a.last} marked inactive — ${reason}`);
      if (curAthId === a.id) renderProfile();
      renderAthletes();
      toast(`${a.first} ${a.last} moved to inactive`);
    },
    () => dbUpdateAthlete(a),
    () => {
      Object.assign(a, prior);
      if (curAthId === a.id) renderProfile();
      renderAthletes();
    },
    `Could not update status for ${a.first} ${a.last} — please try again.`
  );
}

function openDeleteAthlete(id) {
  pendingInactiveId = id; // reuse this variable for pending delete
  const a = athletes.find(x => x.id === id);
  document.getElementById('delete-athlete-sub').textContent = `You are about to permanently delete ${a.first} ${a.last}.`;
  openModal('delete-athlete-modal');
}

async function confirmDeleteAthlete() {
  const a = athletes.find(x => x.id === pendingInactiveId);
  if (!a) return;
  const name = `${a.first} ${a.last}`;
  const btn = document.getElementById('btn-confirm-delete-athlete');
  btn.disabled = true; btn.textContent = 'Deleting…';
  try {
    await dbDeleteAthlete(a.id);
    athletes = athletes.filter(x => x.id !== a.id);
    comps = comps.filter(c => c.athleteId !== a.id);
    curAthId = null;
    closeModal('delete-athlete-modal');
    nav('athletes', document.querySelectorAll('.ni')[1]);
    toast(`${name} permanently deleted`);
  } catch (err) {
    console.error('Delete athlete failed:', err);
    toast(`⚠ Could not delete ${name} — please try again.`);
  } finally {
    btn.disabled = false; btn.textContent = 'Delete Permanently';
  }
}

// ── PORTAL INVITE ──────────────────────────────────────
async function inviteToPortal() {
  const a = athletes.find(x => x.id === curAthId);
  if (!a) return;
  if (!a.email) { toast('Add an email address for this athlete first.'); return; }

  const btn = document.getElementById('btn-invite-portal');
  const originalText = btn.textContent;
  btn.textContent = 'Sending…'; btn.disabled = true;

  try {
    const { data: { session } } = await db.auth.getSession();
    if (!session) { toast('Your session expired — please sign in again.'); return; }

    const res = await fetch('/api/invite-athlete', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': 'Bearer ' + session.access_token,
      },
      body: JSON.stringify({ athleteId: a.id }),
    });
    const result = await res.json();

    if (!res.ok) {
      toast('⚠ ' + (result.error || 'Could not send invite.'));
      return;
    }

    if (result.resent) {
      addAct(`${a.first} ${a.last} — new portal sign-in link sent`);
      toast(`New sign-in link sent to ${result.email}`);
    } else {
      addAct(`${a.first} ${a.last} invited to the athlete portal`);
      toast(`Invite sent to ${result.email}`);
    }
  } catch (err) {
    console.error('Invite to portal failed:', err);
    toast('⚠ Could not send invite — please try again.');
  } finally {
    btn.textContent = originalText; btn.disabled = false;
  }
}

function openReactivate(id) {
  pendingReactivateId = id;
  const a = athletes.find(x => x.id === id);
  document.getElementById('reactivate-sub').textContent = `${a.first} ${a.last} will be moved back to the active roster. Previous reason: ${a.inactiveReason}.`;
  document.getElementById('reactivate-notes').value = '';
  openModal('reactivate-modal');
}

function reactivate() {
  const a = athletes.find(x => x.id === pendingReactivateId);
  if (!a) return;
  const prior = { status: a.status, inactiveReason: a.inactiveReason, inactiveNotes: a.inactiveNotes, inactiveSince: a.inactiveSince };
  const notes = document.getElementById('reactivate-notes').value.trim();

  closeModal('reactivate-modal');

  optimistic(
    () => {
      a.status = 'active';
      a.inactiveReason = '';
      a.inactiveNotes = notes ? 'Returned: ' + notes : '';
      a.inactiveSince = '';
      addAct(`${a.first} ${a.last} reactivated — was: ${prior.inactiveReason}`);
      if (curAthId === a.id) renderProfile();
      renderAthletes();
      toast(`${a.first} ${a.last} is back on the active roster`);
    },
    () => dbUpdateAthlete(a),
    () => {
      Object.assign(a, prior);
      if (curAthId === a.id) renderProfile();
      renderAthletes();
    },
    `Could not reactivate ${a.first} ${a.last} — please try again.`
  );
}

// ── CONTACT EDIT ───────────────────────────────────────
function openEditContact() {
  const a = athletes.find(x => x.id === curAthId);
  if (!a) return;
  const fields = ['fname', 'lname', 'bg', 'since', 'email', 'phone', 'street', 'city', 'statzip', 'age', 'weight', 'wclass'];
  const keys = ['first', 'last', 'bg', 'since', 'email', 'phone', 'street', 'city', 'statzip', 'age', 'weight', 'wclass'];
  fields.forEach((f, i) => {
    const el = document.getElementById('e-' + f);
    if (el) el.value = a[keys[i]] || '';
  });
  const isoEl = document.getElementById('e-since-iso');
  if (isoEl) isoEl.value = a.sinceISO || '';
  openModal('edit-modal');
}

function saveContact() {
  const a = athletes.find(x => x.id === curAthId);
  if (!a) return;
  const fields = ['first', 'last', 'bg', 'since', 'sinceISO', 'email', 'phone', 'street', 'city', 'statzip', 'age', 'weight', 'wclass'];
  const prior = Object.fromEntries(fields.map(k => [k, a[k]]));

  const sinceDisplay = document.getElementById('e-since').value.trim();
  const newISO = document.getElementById('e-since-iso').value;
  const next = {
    first: document.getElementById('e-fname').value.trim(),
    last: document.getElementById('e-lname').value.trim(),
    bg: document.getElementById('e-bg').value.trim(),
    email: document.getElementById('e-email').value.trim(),
    phone: document.getElementById('e-phone').value.trim(),
    street: document.getElementById('e-street').value.trim(),
    city: document.getElementById('e-city').value.trim(),
    statzip: document.getElementById('e-statzip').value.trim(),
    age: document.getElementById('e-age').value.trim(),
    weight: document.getElementById('e-weight').value.trim(),
    wclass: document.getElementById('e-wclass').value.trim(),
  };
  if (newISO) {
    next.sinceISO = newISO;
    next.since = new Date(newISO + 'T00:00:00').toLocaleDateString('en-US', { month: 'short', year: 'numeric' });
  } else {
    next.since = sinceDisplay;
  }

  closeModal('edit-modal');

  optimistic(
    () => {
      Object.assign(a, next);
      addAct(`${a.first} ${a.last} contact info updated`);
      renderProfile();
      toast('Contact info saved');
    },
    () => dbUpdateAthlete(a),
    () => {
      Object.assign(a, prior);
      renderProfile();
    },
    'Could not save contact info — please try again.'
  );
}

// ── ADD ATHLETE ────────────────────────────────────────
function openAddModal() {
  const ids = ['m-fname', 'm-lname', 'm-bg', 'm-email', 'm-phone', 'm-street', 'm-city', 'm-statzip', 'm-age', 'm-weight', 'm-wclass', 'm-since-iso'];
  ids.forEach(id => { const el = document.getElementById(id); if (el) el.value = ''; });
  openModal('add-modal');
}

async function addAthlete() {
  const f = document.getElementById('m-fname').value.trim();
  const l = document.getElementById('m-lname').value.trim();
  if (!f || !l) { toast('Enter first and last name.'); return; }
  const belt = document.getElementById('m-belt').value;
  const newA = {
    id: newUUID(),
    first: f, last: l, belt,
    bg: document.getElementById('m-bg').value.trim() || 'Athlete',
    email: document.getElementById('m-email').value.trim(),
    phone: document.getElementById('m-phone').value.trim(),
    street: document.getElementById('m-street').value.trim(),
    city: document.getElementById('m-city').value.trim(),
    statzip: document.getElementById('m-statzip').value.trim(),
    age: document.getElementById('m-age').value.trim(),
    weight: document.getElementById('m-weight').value.trim(),
    wclass: document.getElementById('m-wclass').value.trim(),
    since: (document.getElementById('m-since-iso').value
      ? new Date(document.getElementById('m-since-iso').value + 'T00:00:00')
        .toLocaleDateString('en-US', { month: 'short', year: 'numeric' })
      : todayStr()),
    sinceISO: document.getElementById('m-since-iso').value || todayISO(),
    photo: '', sessions: 0, wins: 0, losses: 0,
    status: 'active', inactiveReason: '', inactiveNotes: '', inactiveSince: '',
    history: [{ date: todayStr(), label: BELTS[beltIdx(belt)].name + ' Belt' }],
    notes: [],
    skills: [65, 65, 65, 65, 65, 65, 65, 65],
  };

  closeModal('add-modal'); // close immediately, don't wait on network

  await optimistic(
    () => {
      athletes.push(newA);
      addAct(`${f} ${l} added to roster`);
      renderDashboard();
      renderAthletes();
      toast(f + ' ' + l + ' added to roster');
    },
    () => dbInsertAthlete(newA),
    () => {
      athletes = athletes.filter(a => a.id !== newA.id);
      renderDashboard();
      renderAthletes();
    },
    `Could not save ${f} ${l} — please try again.`
  );
}

// ── ATTENDANCE MODAL ───────────────────────────────────
function openAttModal() {
  document.getElementById('att-date').value = todayISO();
  const cl = document.getElementById('att-checks'); cl.innerHTML = '';
  athletes.filter(a => a.status === 'active').forEach(a => {
    cl.innerHTML += `<label class="att-check">
      <input type="checkbox" value="${a.id}">
      ${avHTML(a, 26, 10)}
      <span style="font-size:13px;flex:1">${a.first} ${a.last}</span>
      <span class="bb ${beltCls(a.belt)}">${a.belt}</span>
    </label>`;
  });
  openModal('att-modal');
}

async function logAttendance() {
  const date = document.getElementById('att-date').value;
  const type = document.getElementById('att-type').value;
  const checked = [...document.querySelectorAll('#att-checks input:checked')].map(i => i.value);
  if (!checked.length) { toast('Select at least one athlete.'); return; }

  const session = { id: newUUID(), date: fmtShort(date), rawDate: date, type, athletes: checked };
  const touched = checked
    .map(id => athletes.find(x => x.id === id))
    .filter(Boolean);
  const priorSessions = new Map(touched.map(a => [a.id, a.sessions]));

  closeModal('att-modal');

  await optimistic(
    () => {
      attLog.push(session);
      touched.forEach(a => a.sessions++);
      addAct(`${type} logged — ${checked.length} athletes (${fmtShort(date)})`);
      renderDashboard();
      toast('Session logged — ' + checked.length + ' athletes');
    },
    async () => {
      await dbInsertAtt(session);
      await Promise.all(touched.map(a => dbUpdateAthlete(a)));
    },
    () => {
      attLog = attLog.filter(s => s.id !== session.id);
      touched.forEach(a => { a.sessions = priorSessions.get(a.id); });
      renderDashboard();
      if (document.getElementById('p-attendance').classList.contains('on')) renderAttendance();
    },
    'Could not save attendance session — please try again.'
  );
}

// ── COMPETITION MODAL ──────────────────────────────────
function populateDivisionSuggestions() {
  const dl = document.getElementById('comp-division-suggestions');
  if (!dl) return;
  const seen = new Set();
  const options = [];
  STANDARD_COMP_DIVISIONS.concat(comps.map(c => c.div)).forEach(raw => {
    const val = (raw || '').trim();
    if (!val || seen.has(val)) return;
    seen.add(val);
    options.push(val);
  });
  dl.innerHTML = options.map(val => `<option value="${escAttr(val)}"></option>`).join('');
}

function openCompModal(compId = null) {
  const existing = compId ? comps.find(c => c.id === compId) : null;
  editingCompId = existing ? existing.id : null;

  const titleEl = document.getElementById('comp-modal-title');
  if (titleEl) titleEl.textContent = existing ? 'Edit Competition Result' : 'Add Competition Result';

  const sel = document.getElementById('c-athlete'); sel.innerHTML = '';
  athletes.forEach(a => {
    sel.innerHTML += `<option value="${escAttr(a.id)}">${esc(a.first + ' ' + a.last)}</option>`;
  });
  populateDivisionSuggestions();

  if (existing) {
    document.getElementById('c-event').value = existing.event || '';
    document.getElementById('c-athlete').value = existing.athleteId || '';
    document.getElementById('c-date').value = existing.date || todayISO();
    document.getElementById('c-div').value = existing.div || '';
    document.getElementById('c-place').value = existing.place || '1';
    document.getElementById('c-matches-won').value = existing.matchesWon || '';
    document.getElementById('c-matches-lost').value = existing.matchesLost || '';
  } else {
    document.getElementById('c-date').value = todayISO();
    document.getElementById('c-event').value = '';
    document.getElementById('c-div').value = '';
    document.getElementById('c-place').value = '1';
    document.getElementById('c-matches-won').value = '';
    document.getElementById('c-matches-lost').value = '';
  }
  openModal('comp-modal');
}

async function saveComp() {
  const event = document.getElementById('c-event').value.trim();
  if (!event) { toast('Enter event name.'); return; }
  const athleteId = document.getElementById('c-athlete').value;
  const date = document.getElementById('c-date').value;
  const div = document.getElementById('c-div').value.trim() || 'Open';
  const place = document.getElementById('c-place').value;
  const matchesWon = parseInt(document.getElementById('c-matches-won').value, 10) || 0;
  const matchesLost = parseInt(document.getElementById('c-matches-lost').value, 10) || 0;
  const a = athletes.find(x => x.id === athleteId);

  if (editingCompId) {
    const idx = comps.findIndex(c => c.id === editingCompId);
    if (idx === -1) {
      editingCompId = null;
      closeModal('comp-modal');
      return;
    }
    const priorComp = { ...comps[idx] };
    const updatedComp = { ...priorComp, event, athleteId, div, date, place, matchesWon, matchesLost };
    editingCompId = null;
    closeModal('comp-modal');

    await optimistic(
      () => {
        comps[idx] = updatedComp;
        renderComp();
        renderDashboard();
        if (curAthId === athleteId || curAthId === priorComp.athleteId) renderProfile();
        toast('Result updated');
      },
      () => dbUpdateComp(updatedComp),
      () => {
        comps[idx] = priorComp;
        renderComp();
        renderDashboard();
        if (curAthId === athleteId || curAthId === priorComp.athleteId) renderProfile();
      },
      'Could not update competition result — please try again.'
    );
    return;
  }

  const newComp = { id: newUUID(), event, athleteId, div, date, place, matchesWon, matchesLost };
  closeModal('comp-modal');

  await optimistic(
    () => {
      comps.push(newComp);
      const placeText = { '1': '1st place', '2': '2nd place', '3': '3rd place', 'loss': 'Loss' }[place] || place;
      const matchLabel = (matchesWon || matchesLost) ? ` (${matchesWon}-${matchesLost})` : '';
      addAct(`${a ? a.first + ' ' + a.last : 'Athlete'} — ${placeText} at ${event}${matchLabel}`);
      renderComp();
      renderDashboard();
      if (curAthId === athleteId) renderProfile();
      toast('Result saved');
    },
    () => dbInsertComp(newComp),
    () => {
      comps = comps.filter(c => c.id !== newComp.id);
      renderComp();
      renderDashboard();
      if (curAthId === athleteId) renderProfile();
    },
    'Could not save competition result — please try again.'
  );
}

// ── EVENT MODAL ────────────────────────────────────────
function openEventModal() {
  document.getElementById('ev-name').value = '';
  document.getElementById('ev-date').value = '';
  document.getElementById('ev-loc').value = '';
  openModal('event-modal');
}

async function addEvent() {
  const name = document.getElementById('ev-name').value.trim();
  const date = document.getElementById('ev-date').value;
  const loc = document.getElementById('ev-loc').value.trim() || 'TBD';
  if (!name || !date) { toast('Enter name and date.'); return; }
  const newEv = { id: newUUID(), name, date, loc };

  closeModal('event-modal');

  await optimistic(
    () => {
      events.push(newEv);
      addAct(`Event added: ${name}`);
      renderEvents();
      toast('Event added');
    },
    () => dbInsertEvent(newEv),
    () => {
      events = events.filter(ev => ev.id !== newEv.id);
      renderEvents();
    },
    `Could not save event "${name}" — please try again.`
  );
}

// ── NOTE MODAL ─────────────────────────────────────────
function saveNote() {
  const text = document.getElementById('note-text').value.trim();
  if (!text) { toast('Write something first.'); return; }
  const a = athletes.find(x => x.id === curAthId);
  if (!a) return;
  if (!a.notes) a.notes = [];
  const note = { id: nowId(), date: todayStr(), text, editing: false };

  document.getElementById('note-text').value = '';
  closeModal('note-modal');

  optimistic(
    () => {
      a.notes.push(note);
      addAct(`Coach note added for ${a.first} ${a.last}`);
      renderNotes(a);
      toast('Note saved');
    },
    () => dbUpdateAthlete(a),
    () => {
      a.notes = a.notes.filter(n => n.id !== note.id);
      renderNotes(a);
    },
    'Could not save note — please try again.'
  );
}

// ── EVENT DELEGATION ───────────────────────────────────
document.addEventListener('click', function (e) {
  const t = e.target;

  // Nav items
  if (t.classList.contains('ni') || t.closest('.ni')) {
    const ni = t.closest('.ni') || t;
    const page = ni.dataset.page;
    if (page) nav(page, ni);
    return;
  }

  // Filter tabs
  if (t.classList.contains('ftab') && t.dataset.filter) {
    curFilter = t.dataset.filter;
    renderAthletes(document.getElementById('athlete-search').value);
    return;
  }

  // Open profile
  if (t.dataset.profile) { openProfile(t.dataset.profile); return; }
  if (t.closest('[data-profile]')) { openProfile(t.closest('[data-profile]').dataset.profile); return; }

  // Mark inactive from roster
  if (t.dataset.inactive) { openMarkInactive(t.dataset.inactive); return; }

  // Reactivate from roster
  if (t.dataset.reactivate) { openReactivate(t.dataset.reactivate); return; }

  // Delete event
  if (t.dataset.delEvent) {
    const id = t.dataset.delEvent;
    const removed = events.find(ev => ev.id === id);
    const idx = events.indexOf(removed);
    optimistic(
      () => { events = events.filter(ev => ev.id !== id); renderEvents(); toast('Event removed'); },
      () => dbDeleteEvent(id),
      () => { events.splice(idx, 0, removed); renderEvents(); },
      'Could not remove event — please try again.'
    );
    return;
  }

  // Belt picker swatches
  if (t.classList.contains('bp-sw') && t.dataset.beltIdx !== undefined) {
    pendingBelt = +t.dataset.beltIdx;
    renderProfile();
    return;
  }

  // Note actions
  if (t.dataset.startEdit) {
    const a = athletes.find(x => x.id === curAthId);
    if (!a) return;
    a.notes = a.notes.map(n => ({ ...n, editing: n.id === +t.dataset.startEdit }));
    renderNotes(a);
    const ta = document.getElementById('edit-' + t.dataset.startEdit);
    if (ta) { ta.focus(); ta.setSelectionRange(ta.value.length, ta.value.length); }
    return;
  }

  if (t.dataset.cancelEdit) {
    const a = athletes.find(x => x.id === curAthId);
    if (!a) return;
    a.notes = a.notes.map(n => ({ ...n, editing: false }));
    renderNotes(a);
    return;
  }

  if (t.dataset.saveEdit) {
    const a = athletes.find(x => x.id === curAthId);
    if (!a) return;
    const ta = document.getElementById('edit-' + t.dataset.saveEdit);
    if (!ta) return;
    const text = ta.value.trim();
    if (!text) { toast('Note cannot be empty.'); return; }
    const noteId = +t.dataset.saveEdit;
    const note = a.notes.find(n => n.id === noteId);
    if (!note) return;
    const priorText = note.text;
    optimistic(
      () => {
        a.notes = a.notes.map(n => n.id === noteId ? { ...n, text, editing: false } : n);
        renderNotes(a);
        toast('Note updated');
      },
      () => dbUpdateAthlete(a),
      () => {
        a.notes = a.notes.map(n => n.id === noteId ? { ...n, text: priorText, editing: false } : n);
        renderNotes(a);
      },
      'Could not update note — please try again.'
    );
    return;
  }

  if (t.dataset.delNote) {
    if (!confirm('Delete this note?')) return;
    const a = athletes.find(x => x.id === curAthId);
    if (!a) return;
    const noteId = +t.dataset.delNote;
    const removed = a.notes.find(n => n.id === noteId);
    const idx = a.notes.indexOf(removed);
    optimistic(
      () => {
        a.notes = a.notes.filter(n => n.id !== noteId);
        renderNotes(a);
        toast('Note deleted');
      },
      () => dbUpdateAthlete(a),
      () => {
        a.notes.splice(idx, 0, removed);
        renderNotes(a);
      },
      'Could not delete note — please try again.'
    );
    return;
  }

  // Close modals
  if (t.dataset.close) { closeModal(t.dataset.close); return; }
  if (t.classList.contains('modal-ov')) { t.style.display = 'none'; return; }

  const editCompBtn = t.closest('[data-edit-comp]');
  if (editCompBtn) { openCompModal(editCompBtn.dataset.editComp); return; }

  // Top-level buttons
  if (t.id === 'btn-add-athlete') { openAddModal(); return; }
  if (t.id === 'btn-log-att') { openAttModal(); return; }
  if (t.id === 'btn-add-comp') { openCompModal(); return; }
  if (t.id === 'btn-add-event') { openEventModal(); return; }
  if (t.id === 'btn-promote') { promote(); return; }
  if (t.id === 'btn-save-athlete') { addAthlete(); return; }
  if (t.id === 'btn-save-att') { logAttendance(); return; }
  if (t.id === 'btn-save-comp') { saveComp(); return; }
  if (t.id === 'btn-save-event') { addEvent(); return; }
  if (t.id === 'btn-save-note') { saveNote(); return; }
  if (t.id === 'btn-save-contact') { saveContact(); return; }
  if (t.id === 'btn-edit-contact') { openEditContact(); return; }
  if (t.id === 'btn-confirm-inactive') { markInactive(); return; }
  if (t.id === 'btn-confirm-reactivate') { reactivate(); return; }
  if (t.id === 'btn-delete-athlete') { openDeleteAthlete(curAthId); return; }
  if (t.id === 'btn-invite-portal') { inviteToPortal(); return; }
  if (t.id === 'btn-send-payment-link') { sendPaymentLink(); return; }
  if (t.id === 'btn-confirm-delete-athlete') { confirmDeleteAthlete(); return; }
  if (t.id === 'btn-add-note') { openModal('note-modal'); return; }
  if (t.id === 'btn-back-athletes') { nav('athletes', document.querySelectorAll('.ni')[1]); return; }

  if (t.id === 'btn-toggle-status') {
    const a = athletes.find(x => x.id === curAthId);
    if (!a) return;
    if (a.status === 'active') openMarkInactive(a.id);
    else openReactivate(a.id);
    return;
  }

  if (t.id === 'btn-reactivate-profile') { openReactivate(curAthId); return; }

  // Auth buttons
  if (t.id === 'btn-login') { handleLogin(); return; }
  if (t.id === 'btn-reset-pw') { handleResetPassword(); return; }
  if (t.id === 'btn-logout') { handleLogout(); return; }
  if (t.id === 'btn-set-password') { handleSetNewPassword(); return; }

  // Dashboard roster rows
  if (t.closest('.arow')) {
    const id = t.closest('.arow').dataset.profile;
    if (id) openProfile(id);
    return;
  }
});

// ── SEARCH ─────────────────────────────────────────────
document.getElementById('athlete-search').addEventListener('input', function () {
  renderAthletes(this.value);
});

// ── PHOTO UPLOAD ───────────────────────────────────────
document.getElementById('prof-photo').addEventListener('change', async function (e) {
  const file = e.target.files[0];
  if (!file) return;
  const a = athletes.find(x => x.id === curAthId);
  if (!a) return;
  try {
    toast('Uploading photo...');
    const url = await dbUploadPhoto(a.id, file);
    a.photo = url;
    await dbUpdateAthlete(a);
    renderProfile();
    toast('Photo updated');
  } catch (err) {
    console.error('Photo upload error:', err);
    toast('Photo upload failed — check Storage bucket');
  }
});

// ── AUTH HANDLERS ──────────────────────────────────────
async function handleLogin() {
  const email = document.getElementById('login-email').value.trim();
  const password = document.getElementById('login-password').value;
  const errEl = document.getElementById('login-error');
  errEl.style.color = 'var(--red)';
  errEl.textContent = '';
  if (!email || !password) { errEl.textContent = 'Enter email and password.'; return; }
  const btn = document.getElementById('btn-login');
  btn.textContent = 'Signing in…'; btn.disabled = true;
  const { error } = await signIn(email, password);
  btn.textContent = 'Sign In'; btn.disabled = false;
  if (error) { errEl.textContent = error.message; }
}

async function handleResetPassword() {
  const email = document.getElementById('login-email').value.trim();
  const errEl = document.getElementById('login-error');
  if (!email) { errEl.style.color = 'var(--red)'; errEl.textContent = 'Enter your email first.'; return; }
  const { error } = await sendPasswordReset(email);
  if (error) { errEl.style.color = 'var(--red)'; errEl.textContent = error.message; }
  else { errEl.style.color = 'var(--green)'; errEl.textContent = 'Password reset email sent!'; }
}

async function handleLogout() {
  await signOut();
}

async function handleSetNewPassword() {
  const pw1 = document.getElementById('new-password').value;
  const pw2 = document.getElementById('confirm-password').value;
  const errEl = document.getElementById('reset-error');
  errEl.style.color = 'var(--red)';
  errEl.textContent = '';
  if (!pw1) { errEl.textContent = 'Enter a new password.'; return; }
  if (pw1.length < 6) { errEl.textContent = 'Password must be at least 6 characters.'; return; }
  if (pw1 !== pw2) { errEl.textContent = 'Passwords do not match.'; return; }
  const btn = document.getElementById('btn-set-password');
  btn.textContent = 'Saving…'; btn.disabled = true;
  const { error } = await db.auth.updateUser({ password: pw1 });
  btn.textContent = 'Set New Password'; btn.disabled = false;
  if (error) { errEl.textContent = error.message; }
  else {
    document.getElementById('reset-screen').style.display = 'none';
    showLogin();
    document.getElementById('login-error').style.color = 'var(--green)';
    document.getElementById('login-error').textContent = 'Password updated! Please sign in.';
  }
}

// ── LOGIN / APP VISIBILITY ─────────────────────────────
function showLogin() {
  athletes = []; comps = []; events = []; attLog = []; actLog = [];
  curAthId = null;
  document.getElementById('login-screen').style.display = 'flex';
  document.getElementById('crm').style.display = 'none';
}

function showApp() {
  document.getElementById('login-screen').style.display = 'none';
  document.getElementById('crm').style.display = 'flex';
}

// ── INIT APP (after login) ─────────────────────────────
async function initApp() {
  showApp();
  const data = await loadAllData();
  athletes = data.athletes;
  comps = data.comps;
  events = data.events;
  attLog = data.attLog;
  actLog = data.actLog.length
    ? data.actLog
    : [{ text: 'KONG initialized — welcome to the mat', time: 'Today' }];
  renderDashboard();
}

// ── ENTER KEY ON LOGIN ─────────────────────────────────
document.getElementById('login-password').addEventListener('keydown', e => {
  if (e.key === 'Enter') handleLogin();
});
document.getElementById('login-email').addEventListener('keydown', e => {
  if (e.key === 'Enter') handleLogin();
});

async function isAthleteSession(session) {
  if (!session) return false;
  const { data } = await db
    .from('athlete_accounts')
    .select('id')
    .eq('auth_user_id', session.user.id)
    .maybeSingle();
  return !!data;
}

async function rejectAthleteAndRedirect() {
  await signOut();
  showLogin();
  const errEl = document.getElementById('login-error');
  errEl.style.color = 'var(--red)';
  errEl.innerHTML = `This is the coach dashboard. Athletes should use the <a href="/portal" style="color:var(--purple)">Athlete Portal</a> — if your link expired, ask your coach to resend it.`;
}

// ── AUTH INIT (runs on page load) ──────────────────────
function handoffToPortal(session) {
  sessionStorage.setItem('kong_recovery_handoff', JSON.stringify({
    access_token: session.access_token,
    refresh_token: session.refresh_token,
  }));
  window.location.href = '/portal';
}

(async function () {
  showLogin(); // default: show login while checking session

  const isRecovery = window.location.hash.includes('type=recovery');
  const isInvite = window.location.hash.includes('type=invite');
  const session = await getSession();
  if (session && !isRecovery && !isInvite) {
    if (await isAthleteSession(session)) { await rejectAthleteAndRedirect(); }
    else { await initApp(); }
  }

  onAuthChange(async (event, session) => {
    if (event === 'PASSWORD_RECOVERY') {
      if (await isAthleteSession(session)) { handoffToPortal(session); return; }
      document.getElementById('login-screen').style.display = 'none';
      document.getElementById('crm').style.display = 'none';
      document.getElementById('reset-screen').style.display = 'flex';
      return;
    }
    if (event === 'SIGNED_IN' && session) {
      if (await isAthleteSession(session)) {
        const h = window.location.hash;
        if (h.includes('type=invite') || h.includes('type=recovery')) { handoffToPortal(session); return; }
        await rejectAthleteAndRedirect();
      } else {
        await initApp();
      }
    }
    if (event === 'SIGNED_OUT') showLogin();
  });
})();
