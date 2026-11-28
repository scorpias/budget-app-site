Warning: truncated output (original token count: 19922)
Total output lines: 986

(() => {
'use strict';

/* ============ Data model ============
 * groups:  {id,name,type:'income'|'expense'|'savings',color}
 * cats:    {id,groupId,name,budget}   budget = monthly (per budget period) amount
 * tx:      {id,date:'YYYY-MM-DD',amount>0,cat,note}
 * rules:   {normalisedNote: catId}  learned from your categorising, used on CSV import
 */
const KEY = 'budget.v1';
const CLOUD_CONFIG = (() => { try { return JSON.parse(localStorage.getItem('budget.sync.config') || '{}'); } catch (e) { return {}; } })();
let cloudClient = null, cloudUser = null, cloudVersion = null, cloudMessage = 'Not connected';
let cloudConflict = null, pendingInitialCloud = null, cloudTimer = null, cloudBusy = false, cloudDirty = false, cloudChanges = 0, handledCloudUser = '';
const CLOUD_TABLE = 'budget_sync';
const DEFAULT_ACCOUNTS = ['Cheque Account', 'Discovery CC', 'Nedbank R110', 'Nedbank R100', 'Nedbank R66', 'Nedbank R45'];
const GROUP_DEFS = [
  ['income', 'Income', 'income', '#10b981', ['Salaries & Wages', 'Interest', 'Friends & Family', 'Cash', 'Other income']],
  ['day', 'Day-to-day', 'expense', '#94a3b8', ['Groceries', 'Eating out & takeaways', 'Fuel', 'Transport & e-hailing', 'Clothing', 'Personal care', 'Health & pharmacy', 'Entertainment', 'Gifts & donations', 'Household & maintenance', 'Cash withdrawals', 'Pets', 'Shopping', 'Vehicle running costs']],
  ['rec', 'Recurring', 'expense', '#5fc4a8', ['Rent / Bond', 'Rates & utilities', 'Electricity & water', 'Subscriptions', 'School fees & education', 'Domestic worker']],
  ['fees', 'Bank Fees', 'expense', '#e3d58a', ['Monthly account fees', 'Transaction fees', 'Finance charges']],
  ['comm', 'Communications', 'expense', '#6ea8f5', ['Cellphone', 'Internet & fibre']],
  ['debt', 'Debt', 'expense', '#e08a9a', ['Credit card', 'Personal loan', 'Vehicle finance', 'Store accounts']],
  ['ins', 'Insurance', 'expense', '#7fbcc4', ['Medical aid', 'Vehicle insurance', 'Home & contents', 'Life & funeral cover', 'Other insurance']],
  ['sav', 'Savings & Investments', 'savings', '#a78bfa', ['Emergency fund', 'Retirement annuity', 'Tax-free savings', 'Investments']],
  ['xfer', 'Transfers & loans', 'transfer', '#9aa5ad', ['Loan proceeds', 'Transfers in', 'Transfers out']],
  ['unc', 'Uncategorised', 'expense', '#b0b7bb', ['Uncategorised']],
];
// 'transfer' groups are excluded from income/expense/savings totals (own-account moves, loan proceeds).
const DIR = { 'Loan proceeds': 'in', 'Transfers in': 'in', 'Transfers out': 'out' };
// Categories added after v1 shipped: migrated into existing data once (so deleting them later sticks).
const ADDED = ['Cash withdrawals', 'Pets', 'Shopping', 'Vehicle running costs', 'Loan proceeds', 'Transfers in', 'Transfers out'].map(n => 'c_' + n.toLowerCase().replace(/[^a-z0-9]+/g, '_'));
const slug = s => 'c_' + s.toLowerCase().replace(/[^a-z0-9]+/g, '_');
const uid = () => Math.random().toString(36).slice(2, 10);

function seedMissing(st) {
  st.seeded = st.seeded || [];
  for (const [id, name, type, color, cs] of GROUP_DEFS) {
    const gid = 'g_' + id;
    if (!st.groups.some(g => g.id === gid) && cs.some(c => !st.seeded.includes(slug(c)))) st.groups.push({ id: gid, name, type, color });
    if (!st.groups.some(g => g.id === gid)) continue;
    for (const c of cs) {
      const cid = slug(c); if (st.seeded.includes(cid)) continue;
      st.seeded.push(cid);
      if (!st.cats.some(x => x.id === cid)) st.cats.push({ id: cid, groupId: gid, name: c, budget: 0, ...(DIR[c] ? { dir: DIR[c] } : {}) });
    }
  }
  return st;
}
function ensureAccounts(st) {
  if (!Array.isArray(st.accounts)) st.accounts = [...DEFAULT_ACCOUNTS];
  if (!st.accountAliases || typeof st.accountAliases !== 'object') st.accountAliases = {};
  if (!st.accountSettings || typeof st.accountSettings !== 'object') st.accountSettings = {};
  st.accountAliases['6941'] = st.accountAliases['6941'] || 'Cheque Account';
  for (const tx of st.tx || []) {
    const m = String(tx.acct || '').match(/(\d{4})$/), name = m && st.accountAliases[m[1]];
    if (name) tx.acct = name;
  }
  return st;
}
function defaults() {
  return ensureAccounts(seedMissing({ v: 1, settings: { startDay: 1 }, groups: [], cats: [], tx: [], rules: {}, seeded: [] }));
}
let S = load();
function load() {
  try {
    const r = JSON.parse(localStorage.getItem(KEY));
    if (r && r.v === 1) {
      if (!r.seeded) r.seeded = GROUP_DEFS.flatMap(g => g[4]).map(slug).filter(id => !ADDED.includes(id));
      return ensureAccounts(seedMissing(r));
    }
  } catch (e) {}
  return defaults();
}
let saveWarned = false;
function save() {
  try { localStorage.setItem(KEY, JSON.stringify(S)); }
  catch (e) { if (!saveWarned) { saveWarned = true; alert('Could not save to this browser (storage blocked or full). Export a backup from Settings.'); } }
  queueCloudSave();
}


/* ============ Helpers ============ */
const $ = (s, el = document) => el.querySelector(s);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const r2 = n => Math.round((n + Number.EPSILON) * 100) / 100;
const money = (n, sign) => {
  const v = r2(n), a = Math.abs(v).toLocaleString('en-GB', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return (v < 0 ? '-' : sign && v > 0 ? '+' : '') + 'R' + a;
};
const moneyShort = n => 'R' + Math.round(n).toLocaleString('en-GB');
const iso = d => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const parseIso = s => { const [y, m, d] = s.split('-').map(Number); return new Date(y, m - 1, d); };
const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const dShort = d => `${d.getDate()} ${MON[d.getMonth()]}`;
const dLong = d => `${d.getDate()} ${MON[d.getMonth()]} ${d.getFullYear()}`;
const clamp = (n, a, b) => Math.min(b, Math.max(a, n));
const today = () => { const t = new Date(); return new Date(t.getFullYear(), t.getMonth(), t.getDate()); };
const grp = id => S.groups.find(g => g.id === id);
const cat = id => S.cats.find(c => c.id === id);
const grpOfCat = id => { const c = cat(id); return c && grp(c.groupId); };
const typeOf = id => (grpOfCat(id) || {}).type;
// Direction of money relative to the account it was recorded in. Imported rows store it; manual rows derive it.
const dirOf = t => t.dir || (typeOf(t.cat) === 'income' || (cat(t.cat) || {}).dir === 'in' ? 'in' : 'out');
function accountBalance(name) {
  const cfg = S.accountSettings[name] || {}, since = cfg.asOf || '0000-00-00';
  const movement = S.tx.filter(t => t.acct === name && t.date > since).reduce((sum, t) => sum + (dirOf(t) === 'in' ? t.amount : -t.amount), 0);
  return r2((Number(cfg.openingBalance) || 0) + movement);
}
// Money coming back into an expense category (e.g. a Takealot refund) reduces spending instead of counting as income.
const isRefund = t => dirOf(t) === 'in' && typeOf(t.cat) === 'expense';
// Other transactions with the same payee: normalised descriptions where one starts with the other
// (so "DASHPAY*54 Mel" on a cheque statement matches "DASHPAY*54 Melville 21 Scott" on a card). Same direction only.
function similarTx(t) {
  const k = norm(t.note || ''); if (k.length < 5) return [];
  return S.tx.filter(x => {
    if (x.id === t.id || x.link || dirOf(x) !== dirOf(t)) return false;
    const y = norm(x.note || ''), [a, b] = k.length <= y.length ? [k, y] : [y, k];
    return a.length >= 5 && b.startsWith(a);
  });
}
function toast(msg) { const d = document.createElement('div'); d.className = 'toast'; d.textContent = msg; document.body.appendChild(d); setTimeout(() => d.remove(), 3500); }

/* ============ Budget periods ============ */
function period(off) {
  const t = today(), sd = S.settings.startDay;
  let m = t.getMonth(); if (t.getDate() < sd) m--;
  const s = new Date(t.getFullYear(), m + off, sd), e = new Date(t.getFullYear(), m + off + 1, sd - 1);
  const days = Math.round((e - s) / 864e5) + 1;
  const elapsed = clamp(Math.round((t - s) / 864e5) + 1, 0, days);
  return { off, s: iso(s), e: iso(e), sd: s, ed: e, days, elapsed, left: days - elapsed,
    label: sd === 1 ? `${['January','February','March','April','May','June','July','August','September','October','November','December'][s.getMonth()]} ${s.getFullYear()}` : `${dShort(s)} - ${dLong(e)}`,
    tag: MON[e.getMonth()] };
}
function totals(p) {
  const by = {}; let income = 0, spent = 0, saved = 0;
  for (const t of S.tx) {
    if (t.date < p.s || t.date > p.e) continue;
    const v = isRefund(t) ? -t.amount : t.amount;
    by[t.cat] = (by[t.cat] || 0) + v;
    const ty = typeOf(t.cat);
    if (ty === 'income') income += v; else if (ty === 'savings') saved += v; else if (ty === 'expense') spent += v;
  }
  return { by, income: r2(income), spent: r2(spent), saved: r2(saved) };
}
const groupCats = g => S.cats.filter(c => c.groupId === g.id);
const budgetOf = type => r2(S.cats.filter(c => (grpOfCat(c.id) || {}).type === type).reduce((a, c) => a + (c.budget || 0), 0));
const groupSum = (g, by) => r2(groupCats(g).reduce((a, c) => a + (by[c.id] || 0), 0));
const groupBudget = g => r2(groupCats(g).reduce((a, c) => a + (c.budget || 0), 0));

/* ============ UI state ============ */
const ui = { tab: 'budget', off: 0, range: 6, open: new Set(['g_income']), q: '', fcat: null, scrollByTab: {} };
const app = $('#app');
if ('scrollRestoration' in history) history.scrollRestoration = 'manual';

function navigationState() {
  return { budgetApp: true, appDepth: history.state && history.state.budgetApp ? Number(history.state.appDepth) || 0 : 0,
    tab: ui.tab, off: ui.off, range: ui.range, q: ui.q, fcat: ui.fcat, scroll: window.scrollY };
}
function navigateTab(tab, options = {}) {
  if (tab === ui.tab) return;
  ui.scrollByTab[ui.tab] = window.scrollY;
  if (history.state && history.state.budgetApp) history.replaceState(navigationState(), '');
  if (tab !== 'tx') ui.fcat = null;
  if (options.fcat !== undefined) ui.fcat = options.fcat;
  if (options.q !== undefined) ui.q = options.q;
  if (options.resetScroll) ui.scrollByTab[tab] = 0;
  ui.tab = tab;
  const next = navigationState();
  next.appDepth = (history.state && history.state.budgetApp ? Number(history.state.appDepth) || 0 : 0) + 1;
  next.scroll = ui.scrollByTab[tab] || 0;
  history.pushState(next, '');
  render();
  requestAnimationFrame(() => window.scrollTo(0, next.scroll));
}
function restoreNavigation(state) {
  if (!state || !state.budgetApp) return;
  ui.tab = state.tab || 'budget'; ui.off = Number(state.off) || 0;
  ui.range = Number(state.range) || 6; ui.q = state.q || ''; ui.fcat = state.fcat || null;
  ui.scrollByTab[ui.tab] = Number(state.scroll) || 0;
  render();
  requestAnimationFrame(() => window.scrollTo(0, Number(state.scroll) || 0));
}

/* ============ Components ============ */
function ring(pct, color, size, stroke, over) {
  const r = (size - stroke) / 2, c = 2 * Math.PI * r, p = clamp(pct, 0, 1);
  return `<svg viewBox="0 0 ${size} ${size}"><circle cx="${size / 2}" cy="${size / 2}" r="${r}" fill="none" stroke="var(--track)" stroke-width="${stroke}"/>` +
    (p > 0 ? `<circle cx="${size / 2}" cy="${size / 2}" r="${r}" fill="none" stroke="${over ? 'var(--red)' : color}" stroke-width="${stroke}" stroke-linecap="round" stroke-dasharray="${c * p} ${c}"/>` : '') + '</svg>';
}
const chev = '<svg class="chev" width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M6 9l6 6 6-6"/></svg>';
const pencil = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9M16.5 3.5a2.1 2.1 0 013 3L7 19l-4 1 1-4z"/></svg>';

function periodPicker(p) {
  return `<div class="period"><button data-action="prev" aria-label="Previous period">‹</button>
    <button class="label" data-action="now" title="Back to current period">${esc(p.label)}</button>
    <button data-action="next" aria-label="Next period">›</button></div>`;
}
function pageBack() { return '<button class="page-back" type="button" data-action="back">← Back</button>'; }

function trendSVG(n) {
  const data = [];
  for (let i = n - 1; i >= 0; i--) { const p = period(ui.off - i); data.push({ p, spent: totals(p).spent }); }
  const budget = budgetOf('expense'), max = Math.max(budget, ...data.map(d => d.spent), 1);
  const W = 600, H = 190, top = 20, base = H - 24, bw = W / n * 0.52;
  let out = `<svg viewBox="0 0 ${W} ${H}" width="100%" role="img" aria-label="Spending trend">`;
  data.forEach((d, i) => {
    const cx = (i + 0.5) * W / n, x = cx - bw / 2, h = (base - top) * d.spent / max, hb = (base - top) * Math.max(budget, d.spent) / max;
    const over = budget > 0 && d.spent > budget, last = i === n - 1;
    out += `<rect x="${x}" y="${base - hb}" width="${bw}" height="${hb}" rx="6" fill="var(--track)"/>`;
    if (d.spent > 0) out += `<rect x="${x}" y="${base - h}" width="${bw}" height="${h}" rx="6" fill="${over ? 'var(--red)' : 'var(--green)'}"/>`;
    if (n <= 6 && d.spent > 0) out += `<text x="${cx}" y="${base - hb - 5}" text-anchor="middle">${moneyShort(d.spent)}</text>`;
    out += `<text x="${cx}" y="${H - 6}" text-anchor="middle" ${last ? 'style="fill:var(--ink);font-weight:700"' : ''}>${d.p.tag}</text>`;
  });
  if (budget > 0) { const y = base - (base - top) * budget / max; out += `<line x1="0" x2="${W}" y1="${y}" y2="${y}" stroke="var(--mute)" stroke-dasharray="4 4" stroke-width="1"/>`; }
  return out + '</svg>';
}

/* ============ Views ============ */
function budgetView() {
  const p = period(ui.off), t = totals(p), prev = totals(period(ui.off - 1));
  const bSpend = budgetOf('expense'), bInc = budgetOf('income');
  const hasData = S.tx.length > 0;
  const pct = bSpend > 0 ? t.spent / bSpend : 0, pace = p.days ? p.elapsed / p.days : 0;
  const left = r2(bSpend - t.spent), perDay = left > 0 && p.left > 0 ? left / p.left : 0;
  let status, pace_pill, head;
  if (bSpend <= 0) { head = 'Set budgets to track progress'; status = ['Not set', 'amber']; pace_pill = null; }
  else if (t.spent > bSpend) { head = "You've overspent"; status = ['Over budget', 'red']; pace_pill = ['Over pace', 'red']; }
  else if (pct > pace + 0.1 && ui.off === 0) { head = 'Spending is ahead of pace'; status = ['At risk', 'amber']; pace_pill = ['Over pace', 'amber']; }
  else { head = "You're on track"; status = ['On track', 'green']; pace_pill = [ui.off === 0 ? 'Under pace' : 'Within budget', 'green']; }
  const delta = prev.spent > 0 ? (t.spent - prev.spent) / prev.spent : null;
  const incLeft = r2(bInc - t.income);

  let html = `<div class="row between"><h1>Budget</h1></div>${periodPicker(p)}`;
  if (!hasData) html += `<div class="card empty"><b style="color:var(--ink)">Welcome</b><br>Add your first transaction with the + button, set budgets on the categories below, or try it with sample data.<br><button class="btn sm" style="margin-top:12px" data-action="demo">Load sample data</button></div>`;

  html += `<div class="card budget-hero"><div class="row">
    <div class="ring">${ring(pct, 'var(--green)', 84, 12, t.spent > bSpend && bSpend > 0)}<div class="c">${bSpend > 0 ? Math.round(pct * 100) + '%' : '-'}</div></div>
    <div class="grow"><div class="pills">${pace_pill ? `<span class="pill ${pace_pill[1] === 'green' ? '' : pace_pill[1]}">${pace_pill[0]}</span>` : ''}<span class="pill ${status[1] === 'green' ? '' : status[1]}">${status[0]}</span></div>
    <div class="big" style="margin:8px 0 6px;font-size:22px">${head}</div>
    <div class="row" style="gap:26px"><div><div class="mute small">Spent</div><b class="num">${money(t.spent)}</b></div><div><div class="mute small">Budget</div><b class="num">${money(bSpend)}</b></div></div></div></div></div>`;

  html += `<div class="grid2"><div class="card"><div class="mute small">${left < 0 ? 'over budget' : 'left on your budget'}</div><div class="big num ${left < 0 ? 'neg' : ''}" style="margin:6px 0">${money(Math.abs(left))}</div>
    <div class="small ${perDay ? 'pos' : 'mute'}">${perDay ? money(perDay) + ' / day' : '&nbsp;'}</div></div>
    <div class="card"><div class="mute small">${ui.off === 0 ? 'of your budget period' : ui.off < 0 ? 'past period' : 'upcoming period'}</div><div class="big" style="margin:6px 0">${ui.off === 0 ? p.left : p.days} Days</div>
    <div class="small mute">${ui.off === 0 ? 'left' : 'in period'}</div></div></div>`;

  html += `<div class="card" style="margin-top:12px"><div class="row between"><b style="font-size:18px">vs last period</b>
    ${delta === null ? '' : `<span class="pill ${delta > 0 ? 'red' : ''}">${delta > 0 ? '↗' : '↘'} ${Math.abs(delta * 100).toFixed(1)}% ${delta > 0 ? 'more' : 'less'}</span>`}</div>
    <div class="row" style="margin-top:12px"><div class="grow"><div class="mute small">This period</div><b class="num" style="font-size:20px">${money(t.spent)}</b></div>
    <div style="width:1px;align-self:stretch;background:var(--line)"></div><div class="grow" style="padding-left:12px"><div class="mute small">Last period</div><b class="num" style="font-size:20px">${money(prev.spent)}</b></div></div></div>`;

  html += `<div class="card"><div class="row between"><b style="font-size:18px">Spending trend</b>
    <div class="seg">${[6, 12].map(n => `<button class="${ui.range === n ? 'on' : ''}" data-action="range" data-n="${n}">${n}M</button>`).join('')}</div></div>
    <div class="trend-chart">${trendSVG(ui.range)}</div><div class="small mute">Dashed line = monthly spending budget</div></div>`;

  // Income
  const incG = S.groups.filter(g => g.type === 'income');
  html += `<h2>Income</h2>`;
  for (const g of incG) html += groupCard(g, t, p, true, incLeft);
  html += `<h2>Spending groups</h2>`;
  for (const g of S.groups.filter(g => g.type === 'expense')) html += groupCard(g, t, p);
  const sg = S.groups.filter(g => g.type === 'savings');
  if (sg.length) { html += `<h2>Savings &amp; investments</h2>`; for (const g of sg) html += groupCard(g, t, p); }
  return html;
}

function groupCard(g, t, p, isIncome, incLeft) {
  const sum = groupSum(g, t.by), bud = groupBudget(g), open = ui.open.has(g.id);
  const over = !isIncome && bud > 0 && sum > bud;
  const pct = bud > 0 ? sum / bud : 0;
  const sub = isIncome && bud > 0 ? `<div class="small mute">${incLeft > 0 ? money(incLeft) + ' still to receive' : 'Target reached'}</div>` : '';
  let rows = '';
  for (const c of groupCats(g)) {
    const a = t.by[c.id] || 0, b = c.budget || 0, o = !isIncome && b > 0 && a > b;
    rows += `<div class="cat"><button class="grow" style="text-align:left" data-action="cat-tx" data-id="${c.id}">
      <div class="${a || b ? '' : 'mute'}">${esc(c.name)}</div>
      ${b > 0 ? `<div class="bar"><i class="${o ? 'over' : ''}" style="width:${clamp(a / b, 0, 1) * 100}%"></i></div>` : ''}</button>
      <div style="text-align:right">${b > 0 || a > 0 ? `<b class="num ${o ? 'neg' : ''}">${money(a)}</b>${b > 0 ? `<span class="mute small num"> / ${money(b)}</span>` : ''}` : `<span class="setbudget">Set budget</span>`}</div>
      <button class="edit" data-action="edit-budget" data-id="${c.id}" aria-label="Edit budget for ${esc(c.name)}">${pencil}</button></div>`;
  }
  return `<div class="card group ${open ? 'open' : ''}"><button class="head" data-action="toggle" data-id="${g.id}">
    <div class="mini">${ring(pct, g.color, 42, 5, over)}</div>
    <div class="grow"><div style="font-size:17px">${esc(g.name)}</div>
    <div><b class="num ${over ? 'neg' : ''}">${money(sum)}</b> <span class="mute small num">/ ${money(bud)}</span></div>${sub}</div>${chev}</button>
    <div class="body">${rows || '<div class="empty small">No categories</div>'}</div></div>`;
}

function txView() {
  const p = period(ui.off), q = ui.q.trim().toLowerCase();
  let list = S.tx.filter(t => t.date >= p.s && t.date <= p.e);
  if (ui.fcat) list = list.filter(t => t.cat === ui.fcat);
  if (q) list = list.filter(t => ((t.note || '') + ' ' + ((cat(t.cat) || {}).name || '') + ' ' + (t.acct || '')).toLowerCase().includes(q) || String(t.amount).includes(q));
  list.sort((a, b) => b.date.localeCompare(a.date) || (b.id > a.id ? 1 : -1));
  return `${pageBack()}<h1>Transactions</h1>${periodPicker(p)}
    <input class="search" id="q" type="search" placeholder="Search description, category or amount" value="${esc(ui.q)}">
    ${ui.fcat ? `<span class="chip">${esc((cat(ui.fcat) || {}).name)} <button data-action="clear-fcat" aria-label="Clear filter">✕</button></span>` : ''}
    <div id="txlist">${txList(list)}</div>`;
}
function txList(list) {
  if (!list.length) return '<div class="empty">No transactions in this period.</div>';
  let out = '', lastDay = '', open = false;
  const net = list.reduce((a, t) => a + (dirOf(t) === 'in' ? t.amount : -t.amount), 0);
  for (const t of list) {
    if (t.date !== lastDay) { if (open) out += '</div>'; const d = parseIso(t.date); out += `<div class="day">${['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][d.getDay()]} ${dLong(d)}</div><div>`; lastDay = t.date; open = true; }
    const c = cat(t.cat), g = c && grp(c.groupId), inc = dirOf(t) === 'in', other = t.link && S.tx.find(x => x.id === t.link);
    const sub = [c ? c.name : 'Uncategorised', other ? '⇄ ' + (other.acct || 'linked') : t.acct].filter(Boolean).join(' · ');
    out += `<button class="tx" data-action="edit-tx" data-id="${t.id}"><span class="dot" style="background:${g ? g.color : '#999'}"></span>
      <span class="grow"><div>${esc(t.note || (c ? c.name : 'Uncategorised'))}</div><div class="small mute">${esc(sub)}</div></span>
      <b class="num ${inc ? 'pos' : ''}">${inc ? '+' : '-'}${money(t.amount)}</b></button>`;
  }
  return `<div class="small mute" style="margin:0 4px">${list.length} transactions · net ${money(net, true)}</div>` + out + '</div>';
}

function reportsView() {
  const p = period(ui.off), t = totals(p);
  let xin = 0, xout = 0; for (const c of S.cats) { const a = t.by[c.id] || 0; if (c.dir === 'in') xin += a; else if (c.dir === 'out') xout += a; }
  const surplus = r2(t.income - t.spent), unalloc = r2(surplus - t.saved);
  const rate = t.income > 0 ? t.saved / t.income : null;
  const debtG = S.groups.find(g => g.id === 'g_debt'), debt = debtG ? groupSum(debtG, t.by) : 0;
  const dti = t.income > 0 ? debt / t.income : null, exr = t.income > 0 ? t.spent / t.income : null;
  const pc = v => v === null ? '-' : (v * 100).toFixed(1) + '%';
  let inc = '', exp = '', sav = '', variance = '';
  for (const g of S.groups) {
    const rows = groupCats(g).filter(c => t.by[c.id]).map(c => `<tr class="ind"><td>${esc(c.name)}</td><td class="num">${money(t.by[c.id])}</td></tr>`).join('');
    const sum = groupSum(g, t.by);
    if (!rows) continue;
    const block = `<tr class="sub"><td>${esc(g.name)}</td><td class="num">${money(sum)}</td></tr>${rows}`;
    if (g.type === 'income') inc += block; else if (g.type === 'savings') sav += block; else exp += block;
    if (g.type === 'expense') { const b = groupBudget(g); }
  }
  for (const g of S.groups.filter(g => g.type === 'expense')) {
    const a = groupSum(g, t.by), b = groupBudget(g);
    if (!a && !b) continue;
    const v = r2(b - a);
    variance += `<tr><td>${esc(g.name)}</td><td class="num">${money(b)}</td><td class="num">${money(a)}</td><td class="num ${b > 0 && v < 0 ? 'neg' : 'pos'}">${b > 0 ? money(v, true) : '-'}</td></tr>`;
  }
  const hist = [];
  for (let i = 11; i >= 0; i--) { const pp = period(ui.off - i), tt = totals(pp); hist.push({ pp, tt }); }
  const histRows = hist.reverse().map(({ pp, tt }) => `<tr><td>${esc(pp.tag)} ${pp.ed.getFullYear()}</td><td class="num">${moneyShort(tt.income)}</td><td class="num">${moneyShort(tt.spent)}</td><td class="num ${tt.income - tt.spent < 0 ? 'neg' : ''}">${moneyShort(tt.income - tt.spent)}</td></tr>`).join('');

  return `${pageBack()}<h1>Reports</h1>${periodPicker(p)}
  <div class="kpis"><div class="kpi"><span class="mute …7922 tokens truncated…0, 6).find(r => /account number/i.test(r[0])), dscRow = rows.slice(0, 6).find(r => /account description/i.test(r[0]));
  if (numRow) { sourceKey = String(numRow[1] || '').replace(/\D/g, '').slice(-4); acct = `${String(dscRow && dscRow[1] || 'Account').trim()} ••${sourceKey}`; }
  const items = []; let bad = 0, skipped = 0;
  const push = (date, raw, a) => {
    if (SKIP_ROW.test(raw.trim())) { skipped++; return; }
    if (!date || !isFinite(a) || a === 0) { bad++; return; }
    items.push({ date, raw: raw.trim(), amount: Math.abs(r2(a)), dir: a > 0 ? 'in' : 'out' });
  };
  const h = rows[0].map(x => x.trim().toLowerCase()), find = (...k) => h.findIndex(x => k.some(y => x.includes(y)));
  const iD = find('date'), iN = find('description', 'narrative', 'details', 'reference', 'memo', 'payee'), iA = find('amount'), iDr = find('debit'), iCr = find('credit');
  if (iD >= 0 && (iA >= 0 || iDr >= 0 || iCr >= 0)) {          // generic CSV with a header row
    for (const r of rows.slice(1)) push(parseDate(r[iD]), iN >= 0 ? r[iN] || '' : '', iA >= 0 ? parseAmt(r[iA]) : (parseAmt(r[iCr]) || 0) - (parseAmt(r[iDr]) || 0));
    return { acct, sourceKey, items, bad, skipped, kind: 'csv' };
  }
  let kind = '';
  for (const r of rows) {                                        // Nedbank: no header row
    const d0 = parseDate(r[0]); if (!d0) continue;
    if (parseDate(r[1])) { kind = 'card'; const a = [3, 4].map(i => parseAmt(r[i])).find(isFinite); push(d0, r[2] || '', a === undefined ? NaN : a); }   // date, posted, description, amount
    else { kind = 'cheque'; push(d0, r[1] || '', parseAmt(r[2])); }                                                                                   // date, description, amount, balance
  }
  if (!kind) return { err: 'Could not find Date and Amount columns. Expected headers like Date, Description, Amount, or a Nedbank statement export.' };
  return { acct, sourceKey, items, bad, skipped, kind };
}

/* Link the two sides of a transfer between your own accounts (e.g. cheque debit "A P O PAYMENT" <-> card credit
 * "A P O PAYMENT - THANK YOU"): same amount, different accounts, within 4 days. Linked pairs are excluded from totals. */
const TRANSFERISH = /payment - thank you|a p o payment|nedcard|debicheck|internet banking trans|^g3 |^cc$|^cheque$|discbank|nedbank - |own account|transfer (to|from)/i;
function pairTransfers() {
  if (!cat('c_transfers_in') || !cat('c_transfers_out')) return 0;
  const cand = S.tx.filter(t => !t.link && t.acct && TRANSFERISH.test(t.note || ''));
  const outs = cand.filter(t => dirOf(t) === 'out'), ins = cand.filter(t => dirOf(t) === 'in'), pairs = [];
  for (const o of outs) for (const i of ins) {
    if (o.acct === i.acct || o.amount !== i.amount) continue;
    const dd = Math.abs(parseIso(o.date) - parseIso(i.date)) / 864e5; if (dd <= 4) pairs.push([dd, o, i]);
  }
  pairs.sort((a, b) => a[0] - b[0]);
  const used = new Set(); let n = 0;
  for (const [, o, i] of pairs) {
    if (used.has(o.id) || used.has(i.id)) continue; used.add(o.id); used.add(i.id);
    o.link = i.id; i.link = o.id; o.cat = 'c_transfers_out'; i.cat = 'c_transfers_in'; o.dir = 'out'; i.dir = 'in'; n++;
  }
  return n;
}

let pendingImports = [];
function importFiles(files) {
  const ready = [], errors = [];
  for (const file of files) {
    const st = parseStatement(file.text);
    if (st.err) { errors.push(`${file.name}: ${st.err}`); continue; }
    ready.push({ name: file.name, st });
  }
  if (!ready.length) return alert(`No statements could be read.\n${errors.join('\n')}`);
  pendingImports = ready;
  const opts = selected => `<option value="" ${selected ? '' : 'selected'} disabled>Choose account</option>` + S.accounts.map(a => `<option value="${esc(a)}" ${a === selected ? 'selected' : ''}>${esc(a)}</option>`).join('');
  const rows = ready.map((entry, i) => {
    const known = entry.st.sourceKey && S.accountAliases[entry.st.sourceKey];
    const filename = entry.name.replace(/\d{5,}/g, n => `••${n.slice(-4)}`);
    const detected = entry.st.sourceKey ? `Statement ending ••${entry.st.sourceKey}` : 'Account not shown in statement';
    return `<div class="card" style="margin:10px 0"><b>${esc(filename)}</b><div class="small mute">${detected}</div><label for="import-account-${i}">Which account is this for?</label><select id="import-account-${i}" name="account_${i}" required>${opts(known)}</select></div>`;
  }).join('');
  openModal(`<h3>Choose an account for each statement</h3><form data-form="import-map">${rows}
    ${errors.length ? `<div class="small mute">Skipped unreadable file(s): ${esc(errors.map(x => x.replace(/\d{5,}/g, n => `••${n.slice(-4)}`)).join('; '))}</div>` : ''}
    <button class="btn" type="submit">Continue import</button><button class="btn ghost" type="button" data-action="close">Cancel</button></form>`);
}
function importMapped(entries) {
  for (const entry of entries) {
    if (entry.st.sourceKey) {
      S.accountAliases[entry.st.sourceKey] = entry.account;
      for (const t of S.tx) { const m = String(t.acct || '').match(/(\d{4})$/); if (m && m[1] === entry.st.sourceKey) t.acct = entry.account; }
    }
  }
  const key = (acct, date, amount, dir, note) => `${acct}|${date}|${amount}|${dir}|${String(note).toLowerCase()}`;
  const have = new Map(); for (const t of S.tx) { const k = key(t.acct || '', t.date, t.amount, dirOf(t), t.note || ''); have.set(k, (have.get(k) || 0) + 1); }
  const fresh = [], lines = []; let dup = 0, skipped = 0;
  for (const { name, st, account } of entries) {
    let n = 0; skipped += st.skipped + st.bad;
    for (const it of st.items) {
      const note = cleanNote(it.raw), k = key(account, it.date, it.amount, it.dir, note), c = have.get(k) || 0;
      if (c > 0) { have.set(k, c - 1); dup++; continue; }
      fresh.push({ id: uid(), date: it.date, amount: it.amount, dir: it.dir, acct: account, ...(st.sourceKey ? { sourceKey: st.sourceKey } : {}), cat: suggestCat(it.raw, it.dir === 'in'), note }); n++;
    }
    lines.push(`${account} (${name.replace(/\d{5,}/g, n => `••${n.slice(-4)}`)}): ${n} new`);
  }
  if (!fresh.length) return alert(`Nothing to import.\n${lines.join('\n')}\n${dup} already imported.`);
  const review = fresh.filter(t => t.cat === 'c_uncategorised' || t.cat === 'c_other_income').length;
  if (!confirm(`Import ${fresh.length} transactions?\n\n${lines.join('\n')}\n\n${fresh.length - review} auto-categorised, ${review} for you to review (Uncategorised / Other income).\n${dup} duplicates and ${skipped} non-transaction rows skipped.\nTransfers between your own accounts are linked automatically.`)) return;
  S.tx.push(...fresh);
  const linked = pairTransfers();
  save(); ui.tab = 'budget'; ui.off = 0; ui.fcat = null; render();
  alert(`Imported ${fresh.length} transactions. Linked ${linked} transfer pair${linked === 1 ? '' : 's'} between your accounts (excluded from income and spending).`);
}

/* ---- sample data ---- */
function demoData() {
  const b = { 'Salaries & Wages': 36507.3, 'Interest': 0.01, 'Groceries': 7500, 'Eating out & takeaways': 2200, 'Fuel': 2800, 'Entertainment': 1200, 'Clothing': 1000, 'Health & pharmacy': 800, 'Personal care': 700, 'Rent / Bond': 12500, 'Subscriptions': 900, 'Electricity & water': 1600, 'Monthly account fees': 120, 'Transaction fees': 200, 'Cellphone': 600, 'Internet & fibre': 999, 'Vehicle finance': 4850, 'Credit card': 2500, 'Medical aid': 3100, 'Vehicle insurance': 1250, 'Emergency fund': 1500, 'Retirement annuity': 1000 };
  for (const c of S.cats) if (b[c.name] != null && !c.budget) c.budget = b[c.name];
  let seed = 7; const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const id = n => slug(n), td = iso(today());
  const add = (d, name, amt, note) => { const date = iso(d); if (date <= td && cat(id(name))) S.tx.push({ id: uid(), date, amount: r2(amt), cat: id(name), note }); };
  const sd = S.settings.startDay;
  for (let o = -5; o <= 0; o++) {
    const p = period(o), y = p.sd.getFullYear(), m = p.sd.getMonth(), D = k => new Date(y, m, sd + k);
    add(D(Math.max(0, 24 - sd)), 'Salaries & Wages', 36507.3, 'Salary'); add(D(27 - sd < 0 ? 0 : 27 - sd), 'Interest', 0.01, 'Interest');
    add(D(0), 'Rent / Bond', 12500, 'Bond payment'); add(D(1), 'Medical aid', 3100, 'Medical aid'); add(D(2), 'Vehicle finance', 4850, 'Vehicle finance instalment');
    add(D(2), 'Vehicle insurance', 1250, 'Car insurance'); add(D(3), 'Cellphone', 600, 'Cellphone contract'); add(D(3), 'Internet & fibre', 999, 'Fibre');
    add(D(4), 'Credit card', 2500, 'Credit card payment'); add(D(5), 'Monthly account fees', 120, 'Account fee'); add(D(6), 'Subscriptions', 199, 'Streaming'); add(D(6), 'Subscriptions', 99, 'Music');
    add(D(7), 'Electricity & water', 1100 + rnd() * 600, 'Prepaid electricity'); add(D(10), 'Emergency fund', 1500, 'Savings transfer'); add(D(11), 'Retirement annuity', 1000, 'RA contribution');
    for (let w = 0; w < 4; w++) { add(D(w * 7 + 1), 'Groceries', 1300 + rnd() * 900, 'Supermarket'); add(D(w * 7 + 3), 'Fuel', 600 + rnd() * 300, 'Fuel'); add(D(w * 7 + 4), 'Eating out & takeaways', 150 + rnd() * 450, 'Restaurant'); add(D(w * 7 + 5), 'Transaction fees', 25 + rnd() * 30, 'Bank charges'); }
    add(D(14), 'Clothing', 300 + rnd() * 900, 'Clothing'); add(D(16), 'Health & pharmacy', 200 + rnd() * 400, 'Pharmacy'); add(D(18), 'Entertainment', 200 + rnd() * 700, 'Movies / outing');
  }
}

/* ============ Private cloud sync ============ */
function syncPanelRefresh() { if (ui.tab === 'settings') render(); }
function queueCloudSave() {
  if (!cloudUser || !cloudClient || pendingInitialCloud || cloudConflict) return;
  cloudDirty = true; cloudChanges++;
  clearTimeout(cloudTimer); cloudTimer = setTimeout(uploadCloud, 800);
}
async function getCloudRow() {
  const { data, error } = await cloudClient.from(CLOUD_TABLE).select('revision,payload,updated_at').eq('user_id', cloudUser.id).maybeSingle();
  if (error) throw error; return data;
}
function validCloudPayload(p) { return p && p.v === 1 && Array.isArray(p.tx) && Array.isArray(p.cats) && Array.isArray(p.groups); }
function applyCloudRow(row) {
  if (!row || !validCloudPayload(row.payload)) { cloudMessage = 'Cloud data could not be read. Local data has been kept.'; return syncPanelRefresh(); }
  S = ensureAccounts(seedMissing(row.payload));
  try { localStorage.setItem(KEY, JSON.stringify(S)); } catch (e) {}
  cloudVersion = Number(row.revision); cloudDirty = false; cloudConflict = pendingInitialCloud = null;
  cloudMessage = `Synced · ${new Date(row.updated_at).toLocaleString()}`; render();
}
async function uploadCloud() {
  if (!cloudUser || !cloudClient || cloudBusy || pendingInitialCloud || cloudConflict) return;
  cloudBusy = true; clearTimeout(cloudTimer);
  const version = cloudVersion, changes = cloudChanges, payload = JSON.parse(JSON.stringify(S));
  try {
    let q;
    if (version == null) q = await cloudClient.from(CLOUD_TABLE).insert({ user_id: cloudUser.id, revision: 1, payload }).select('revision,updated_at').maybeSingle();
    else q = await cloudClient.from(CLOUD_TABLE).update({ revision: version + 1, payload, updated_at: new Date().toISOString() }).eq('user_id', cloudUser.id).eq('revision', version).select('revision,updated_at').maybeSingle();
    if (q.error) throw q.error;
    if (!q.data) {
      const latest = await getCloudRow();
      if (latest) { cloudConflict = latest; cloudMessage = 'Another device changed the budget. Choose which copy to keep.'; }
      else { cloudMessage = 'Could not find the cloud copy. Check the sync table setup.'; }
    } else {
      cloudVersion = Number(q.data.revision); cloudDirty = changes !== cloudChanges;
      cloudMessage = cloudDirty ? 'Saving latest changes…' : `Synced · ${new Date(q.data.updated_at).toLocaleTimeString()}`;
      if (cloudDirty) cloudTimer = setTimeout(uploadCloud, 800);
    }
  } catch (e) {
    if (e.code === '23505' || e.code === 'PGRST116') {
      try { const latest = await getCloudRow(); if (latest) { cloudConflict = latest; cloudMessage = 'Another device created a cloud copy. Choose which copy to keep.'; } }
      catch (readError) { cloudMessage = 'Sync error. Check the database policy.'; }
    } else cloudMessage = 'Sync failed. Your device copy is saved; reconnect to try again.';
  } finally { cloudBusy = false; syncPanelRefresh(); }
}
async function checkCloud() {
  if (!cloudUser || !cloudClient || pendingInitialCloud || cloudConflict) return;
  if (cloudDirty) return uploadCloud();
  try {
    const row = await getCloudRow();
    if (!row) { cloudVersion = null; if (cloudDirty) uploadCloud(); else cloudMessage = 'Cloud copy is missing. Your device data is safe.'; return syncPanelRefresh(); }
    if (cloudVersion == null) {
      if (localHasData()) { pendingInitialCloud = row; cloudMessage = 'Choose which existing copy to keep.'; return syncPanelRefresh(); }
      return applyCloudRow(row);
    }
    if (Number(row.revision) !== cloudVersion) {
      if (cloudDirty) { cloudConflict = row; cloudMessage = 'Both devices have changes. Choose which copy to keep.'; return syncPanelRefresh(); }
      return applyCloudRow(row);
    }
    cloudMessage = `Up to date · ${new Date(row.updated_at).toLocaleTimeString()}`; syncPanelRefresh();
  } catch (e) { cloudMessage = 'Could not check the cloud. Your device copy is safe.'; syncPanelRefresh(); }
}
function localHasData() {
  const expectedCats = GROUP_DEFS.reduce((n, g) => n + g[4].length, 0);
  return S.tx.length > 0 || S.cats.some(c => c.budget > 0) || S.settings.startDay !== 1 ||
    S.groups.length !== GROUP_DEFS.length || S.cats.length !== expectedCats || Object.keys(S.rules || {}).length > 0 ||
    Object.values(S.accountSettings || {}).some(a => a && (a.isDebt || Number(a.openingBalance) || Number(a.allowedDebt))) ||
    JSON.stringify(S.accounts) !== JSON.stringify(DEFAULT_ACCOUNTS);
}
async function startCloudSession(session) {
  if (!session) {
    handledCloudUser = ''; cloudUser = null; cloudVersion = null; cloudConflict = pendingInitialCloud = null; cloudDirty = false; cloudMessage = 'Signed out';
    return syncPanelRefresh();
  }
  if (handledCloudUser === session.user.id) return;
  handledCloudUser = session.user.id; cloudUser = session.user; cloudMessage = 'Checking cloud data…'; syncPanelRefresh();
  try {
    const row = await getCloudRow();
    if (!row) {
      cloudVersion = null; cloudDirty = true; cloudMessage = 'Saving this device as your first cloud copy…'; await uploadCloud();
    } else if (!localHasData()) applyCloudRow(row);
    else { pendingInitialCloud = row; cloudMessage = 'Choose which existing copy to keep.'; syncPanelRefresh(); }
  } catch (e) { cloudMessage = 'Could not connect. Check the database setup and sign-in.'; syncPanelRefresh(); }
  if (!window.budgetSyncPoll) window.budgetSyncPoll = setInterval(checkCloud, 15000);
}
function initCloud() {
  if (!CLOUD_CONFIG.url || !CLOUD_CONFIG.anonKey) { cloudMessage = 'Cloud sync setup is not complete.'; return; }
  if (!window.supabase || !window.supabase.createClient) { cloudMessage = 'Sync service is unavailable. Check your connection.'; return; }
  cloudClient = window.supabase.createClient(CLOUD_CONFIG.url, CLOUD_CONFIG.anonKey);
  cloudClient.auth.onAuthStateChange((_event, session) => { setTimeout(() => startCloudSession(session), 0); });
  cloudClient.auth.getSession().then(({ data, error }) => { if (error) { cloudMessage = 'Could not restore sync sign-in.'; return syncPanelRefresh(); } startCloudSession(data.session); });
  document.addEventListener('visibilitychange', () => { if (!document.hidden) checkCloud(); });
}

/* ============ Events ============ */
document.addEventListener('click', e => {
  const el = e.target.closest('[data-action]'); if (el) { const f = actions[el.dataset.action]; if (f) { e.preventDefault(); f(el); } return; }
  const tab = e.target.closest('[data-tab]'); if (tab) navigateTab(tab.dataset.tab);
});
window.addEventListener('popstate', e => restoreNavigation(e.state));
let backSwipe = null;
document.addEventListener('touchstart', e => {
  const t = e.touches[0], state = history.state;
  if (e.touches.length !== 1 || !t || t.clientX > 28 || !state || !state.budgetApp || !(Number(state.appDepth) > 0) || $('.modal.open')) {
    backSwipe = null; return;
  }
  backSwipe = { x: t.clientX, y: t.clientY, claimed: false };
}, { passive: true });
document.addEventListener('touchmove', e => {
  if (!backSwipe || e.touches.length !== 1) return;
  const t = e.touches[0], dx = t.clientX - backSwipe.x, dy = t.clientY - backSwipe.y;
  if (Math.abs(dy) > 12 && Math.abs(dy) > dx) { backSwipe = null; return; }
  if (dx > 12 && dx > Math.abs(dy) * 1.25) {
    backSwipe.claimed = true;
    if (e.cancelable) e.preventDefault();
  }
}, { passive: false });
document.addEventListener('touchend', e => {
  if (!backSwipe) return;
  const t = e.changedTouches[0], dx = t ? t.clientX - backSwipe.x : 0, dy = t ? t.clientY - backSwipe.y : 0;
  const goBack = backSwipe.claimed && dx >= 72 && dx > Math.abs(dy) * 1.35;
  backSwipe = null;
  if (goBack) history.back();
}, { passive: true });
document.addEventListener('touchcancel', () => { backSwipe = null; }, { passive: true });
document.addEventListener('input', e => {
  if (e.target.id === 'q') { ui.q = e.target.value; const p = period(ui.off), q = ui.q.trim().toLowerCase(); let l = S.tx.filter(t => t.date >= p.s && t.date <= p.e); if (ui.fcat) l = l.filter(t => t.cat === ui.fcat); if (q) l = l.filter(t => ((t.note || '') + ' ' + ((cat(t.cat) || {}).name || '') + ' ' + (t.acct || '')).toLowerCase().includes(q) || String(t.amount).includes(q)); l.sort((a, b) => b.date.localeCompare(a.date)); $('#txlist').innerHTML = txList(l); }
});
document.addEventListener('change', e => { if (e.target.id === 'startDay') { S.settings.startDay = +e.target.value; ui.off = 0; save(); render(); } });
document.addEventListener('submit', async e => {
  const f = e.target.closest('form[data-form]'); if (!f) return; e.preventDefault();
  const d = Object.fromEntries(new FormData(f)), id = f.dataset.id;
  if (f.dataset.form === 'sync-config') {
    let url; try { url = new URL(d.url); } catch (e) { return alert('Enter a valid Supabase project URL.'); }
    if (url.protocol !== 'https:' || !d.anonKey.trim()) return alert('Use the HTTPS project URL and its publishable key.');
    try { localStorage.setItem('budget.sync.config', JSON.stringify({ url: url.origin, anonKey: d.anonKey.trim() })); }
    catch (e) { return alert('Could not save the sync settings in this browser.'); }
    location.reload(); return;
  }
  if (f.dataset.form === 'sync-auth') {
    const action = e.submitter && e.submitter.value;
    cloudMessage = 'Connecting…'; syncPanelRefresh();
    const result = action === 'signup'
      ? await cloudClient.auth.signUp({ email: d.email, password: d.password, options: { emailRedirectTo: location.origin + location.pathname } })
      : await cloudClient.auth.signInWithPassword({ email: d.email, password: d.password });
    if (result.error) cloudMessage = result.error.message;
    else if (action === 'signup' && !result.data.session) cloudMessage = 'Check your email to confirm the account, then sign in here.';
    else cloudMessage = 'Signed in. Checking your cloud copy…';
    syncPanelRefresh(); return;
  }
  if (f.dataset.form === 'import-map') {
    if (!pendingImports.length) return alert('Choose the statement files again.');
    const entries = pendingImports.map((entry, i) => ({ ...entry, account: d[`account_${i}`] }));
    if (entries.some(x => !x.account)) return alert('Choose an account for every statement.');
    pendingImports = []; closeModal(); importMapped(entries); return;
  }
  if (f.dataset.form === 'account') {
    const oldName = f.dataset.name, name = cleanAccount(d.name), index = S.accounts.indexOf(oldName);
    if (index < 0 || !name) return alert('Enter an account name.');
    if (S.accounts.some((a, i) => i !== index && a.toLowerCase() === name.toLowerCase())) return alert('That account name already exists.');
    const isDebt = d.isDebt === 'on', openingBalance = d.openingBalance === '' ? 0 : r2(Number(d.openingBalance)), allowedDebt = d.allowedDebt === '' ? 0 : r2(Number(d.allowedDebt));
    if (!d.asOf) return alert('Choose the opening balance date.');
    if (isDebt && openingBalance > 0) return alert('Enter debt as a negative opening balance, for example -25000.');
    if (allowedDebt < 0 || !Number.isFinite(openingBalance) || !Number.isFinite(allowedDebt)) return alert('Enter valid amounts.');
    S.accounts[index] = name;
    if (oldName !== name) {
      S.tx.forEach(t => { if (t.acct === oldName) t.acct = name; });
      for (const k in S.accountAliases) if (S.accountAliases[k] === oldName) S.accountAliases[k] = name;
      delete S.accountSettings[oldName];
    }
    S.accountSettings[name] = { isDebt, openingBalance: isDebt ? openingBalance : 0, asOf: d.asOf, allowedDebt: isDebt ? allowedDebt : 0 };
    save(); closeModal(); render(); return;
  }
  if (f.dataset.form === 'transfer') {
    const amount = r2(parseFloat(d.amount)), from = cleanAccount(d.from), to = cleanAccount(d.to);
    if (!(amount > 0) || !d.date || !from || !to) return;
    if (from.toLowerCase() === to.toLowerCase()) return alert('Choose two different accounts.');
    const note = String(d.note || '').trim().slice(0, 80), oid = uid(), iid = uid();
    const outgoing = { id: oid, date: d.date, amount, cat: 'c_transfers_out', dir: 'out', acct: from, note: `Transfer to ${to}${note ? ' · ' + note : ''}`, link: iid };
    const incoming = { id: iid, date: d.date, amount, cat: 'c_transfers_in', dir: 'in', acct: to, note: `Transfer from ${from}${note ? ' · ' + note : ''}`, link: oid };
    if (id) {
      const old = S.tx.find(x => x.id === id), linked = old && old.link;
      if (!old || !linked || !S.tx.some(x => x.id === linked)) return alert('This transfer pair is incomplete. Please restore a backup or record it again.');
      S.tx = S.tx.filter(x => x.id !== old.id && x.id !== linked);
    }
    S.tx.push(outgoing, incoming); save(); closeModal(); ui.tab = 'tx'; ui.off = 0; ui.fcat = null; render();
    toast(id ? 'Transfer pair updated' : 'Transfer recorded on both accounts'); return;
  }
  if (f.dataset.form === 'tx') {
    const amount = r2(parseFloat(d.amount)); if (!(amount > 0) || !d.date || !d.cat) return;
    const note = (d.note || '').trim();
    const kc = cat(d.cat), dir = typeOf(d.cat) === 'income' ? 'in' : kc && kc.dir ? kc.dir : d.refund ? 'in' : 'out';
    if (id) {
      const orig = S.tx.find(t => t.id === id), sim = d.applyall ? similarTx(orig) : [];   // find matches before the note/category change
      Object.assign(orig, { amount, date: d.date, cat: d.cat, note, dir, acct: d.acct || '' });
      sim.forEach(x => { x.cat = d.cat; x.dir = dir; });
      if (sim.length) setTimeout(() => toast(`Also updated ${sim.length} similar transaction${sim.length === 1 ? '' : 's'}`), 0);
    } else S.tx.push({ id: uid(), amount, date: d.date, cat: d.cat, note, dir, ...(d.acct ? { acct: d.acct } : {}) });
    if (note) S.rules[norm(note)] = d.cat;
  } else if (f.dataset.form === 'budget') { cat(id).budget = d.budget === '' ? 0 : Math.max(0, r2(parseFloat(d.budget) || 0)); }
  else if (f.dataset.form === 'group') {
    const name = d.name.trim(); if (!name) return;
    if (id) grp(id).name = name; else { const pal = ['#f59e0b', '#06b6d4', '#ec4899', '#84cc16', '#f97316']; S.groups.push({ id: 'g_' + uid(), name, type: d.type, color: pal[S.groups.length % pal.length] }); }
  } else if (f.dataset.form === 'newcat') {
    const name = d.name.trim(); if (!name) return; let cid = slug(name); if (cat(cid)) cid += '_' + uid();
    S.cats.push({ id: cid, groupId: id, name, budget: 0 }); save(); actions['edit-group']({ dataset: { id } }); render(); return;
  }
  save(); closeModal(); render();
});

history.replaceState(navigationState(), '');
render();
initCloud();
})();

