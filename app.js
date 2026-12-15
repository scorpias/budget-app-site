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
  ['income', 'Income', 'income', '#10b981', ['Salaries & Wages', 'Interest', 'Friends & Family', 'Cash', 'Other income', 'Loan proceeds']],
  ['day', 'Day-to-day', 'expense', '#8b5cf6', ['Groceries', 'Eating out & takeaways', 'Fuel', 'Transport & e-hailing', 'Clothing', 'Personal care', 'Health & pharmacy', 'Entertainment', 'Gifts & donations', 'Household & maintenance', 'Cash withdrawals', 'Pets', 'Shopping', 'Vehicle running costs']],
  ['rec', 'Recurring', 'expense', '#ec4899', ['Rent / Bond', 'Rates & utilities', 'Electricity & water', 'Subscriptions', 'School fees & education', 'Domestic worker']],
  ['fees', 'Bank Fees', 'expense', '#e3b928', ['Monthly account fees', 'Transaction fees', 'Finance charges']],
  ['comm', 'Communications', 'expense', '#4f8ee8', ['Cellphone', 'Internet & fibre']],
  ['debt', 'Debt', 'expense', '#f97316', ['Credit card', 'Loan repayments', 'Vehicle finance', 'Store accounts']],
  ['ins', 'Insurance', 'expense', '#9a6b45', ['Medical aid', 'Vehicle insurance', 'Home & contents', 'Life & funeral cover', 'Other insurance']],
  ['sav', 'Savings & Investments', 'savings', '#a78bfa', ['Emergency fund', 'Retirement annuity', 'Tax-free savings', 'Investments']],
  ['xfer', 'Transfers', 'transfer', '#9aa5ad', ['Transfers in', 'Transfers out']],
  ['unc', 'Uncategorised', 'expense', '#b0b7bb', ['Uncategorised']],
];
// Loan proceeds are included in the user's income total; repayments are debt expenses.
const DIR = { 'Loan proceeds': 'in', 'Transfers in': 'in', 'Transfers out': 'out' };
// Categories added after v1 shipped: migrated into existing data once (so deleting them later sticks).
const ADDED = ['Cash withdrawals', 'Pets', 'Shopping', 'Vehicle running costs', 'Loan proceeds', 'Transfers in', 'Transfers out'].map(n => 'c_' + n.toLowerCase().replace(/[^a-z0-9]+/g, '_'));
const slug = s => s === 'Loan repayments' ? 'c_personal_loan' : 'c_' + s.toLowerCase().replace(/[^a-z0-9]+/g, '_');
const uid = () => Math.random().toString(36).slice(2, 10);

function seedMissing(st) {
  st.seeded = st.seeded || [];
  for (const [id, name, type, color, cs] of GROUP_DEFS) {
    const gid = 'g_' + id;
    if (!st.groups.some(g => g.id === gid) && (id === 'loan' || cs.some(c => !st.seeded.includes(slug(c))))) st.groups.push({ id: gid, name, type, color });
    if (!st.groups.some(g => g.id === gid)) continue;
    for (const c of cs) {
      const cid = slug(c); if (st.seeded.includes(cid)) continue;
      st.seeded.push(cid);
      if (!st.cats.some(x => x.id === cid)) st.cats.push({ id: cid, groupId: gid, name: c, budget: 0, ...(DIR[c] ? { dir: DIR[c] } : {}) });
    }
  }
  const proceeds = st.cats.find(c => c.id === 'c_loan_proceeds');
  if (proceeds) { proceeds.groupId = 'g_income'; proceeds.name = 'Loan proceeds'; proceeds.dir = 'in'; }
  st.groups = st.groups.filter(g => g.id !== 'g_loan');
  // Consolidate legacy loan labels without changing transaction IDs, accounts or dates.
  const repayment = st.cats.find(c => c.id === 'c_personal_loan');
  const oldRepayment = st.cats.find(c => c.id === 'c_loan_repayment');
  if (repayment) {
    repayment.groupId = 'g_debt'; repayment.name = 'Loan repayments';
    if (oldRepayment) {
      for (const field of ['budget', 'budgetPeriods', 'budgetSchedule']) {
        if ((field === 'budget' && !(Number(repayment[field]) > 0)) || (field !== 'budget' && repayment[field] == null)) {
          if (oldRepayment[field] != null) repayment[field] = oldRepayment[field];
        }
      }
      for (const tx of st.tx || []) if (tx.cat === oldRepayment.id) tx.cat = repayment.id;
      for (const sub of st.subgroups || []) if (sub.catId === oldRepayment.id) sub.catId = repayment.id;
      for (const key of Object.keys(st.rules || {})) if (st.rules[key] === oldRepayment.id) st.rules[key] = repayment.id;
      st.cats = st.cats.filter(c => c.id !== oldRepayment.id);
    }
  }
  for (const tx of st.tx || []) {
    if (tx.cat === 'c_loan_proceeds' && (tx.dir || 'in') === 'out' && repayment) tx.cat = repayment.id;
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
  const extras = [...new Set((st.tx || []).map(tx => tx.acct).filter(Boolean))]
    .filter(name => !st.accounts.includes(name)).sort((a, b) => a.localeCompare(b));
  st.accounts.push(...extras);
  return st;
}
function ensureAppCollections(st) {
  if (!Array.isArray(st.subgroups)) st.subgroups = [];
  if (!Array.isArray(st.debitOrders)) st.debitOrders = [];
  if (!Array.isArray(st.amountUndo)) st.amountUndo = [];
  st.amountUndo = st.amountUndo.slice(-10);
  const standardColors = Object.fromEntries(GROUP_DEFS.map(([id, , , color]) => ['g_' + id, color]));
  for (const g of st.groups) if (standardColors[g.id]) g.color = standardColors[g.id];
  return st;
}
function defaults() {
  return ensureAppCollections(ensureAccounts(seedMissing({ v: 1, settings: { startDay: 1 }, groups: [], cats: [], tx: [], rules: {}, seeded: [], subgroups: [], debitOrders: [] })));
}
let S = load();
function load() {
  try {
    const r = JSON.parse(localStorage.getItem(KEY));
    if (r && r.v === 1) {
      if (!r.seeded) r.seeded = GROUP_DEFS.flatMap(g => g[4]).map(slug).filter(id => !ADDED.includes(id));
      return ensureAppCollections(ensureAccounts(seedMissing(r)));
    }
  } catch (e) {}
  return defaults();
}
let saveWarned = false;
const cloneData = value => JSON.parse(JSON.stringify(value));
function amountState() {
  const project = (rows, fields) => Object.fromEntries((rows || []).filter(x => x && x.id).map(x => [x.id, { fields: Object.fromEntries(fields.map(k => [k, { present: Object.prototype.hasOwnProperty.call(x, k), value: x[k] }])), row: cloneData(x) }]));
  const settings = Object.fromEntries(Object.entries(S.accountSettings || {}).map(([k, v]) => [k, { fields: Object.fromEntries(['isDebt', 'openingBalance', 'allowedDebt', 'asOf'].map(f => [f, { present: !!v && Object.prototype.hasOwnProperty.call(v, f), value: v && v[f] }])), row: cloneData(v) }]));
  return {
    tx: project(S.tx, ['amount']),
    debitOrders: project(S.debitOrders, ['amount']),
    cats: project(S.cats, ['budget', 'budgetPeriods', 'budgetSchedule']),
    accountSettings: settings
  };
}
let lastAmountState = amountState(), applyingAmountUndo = false;
function amountChange(before, after) {
  const patch = {};
  const fieldsByCollection = { tx: ['amount'], debitOrders: ['amount'], cats: ['budget', 'budgetPeriods', 'budgetSchedule'], accountSettings: ['isDebt', 'openingBalance', 'allowedDebt', 'asOf'] };
  for (const [collection, fields] of Object.entries(fieldsByCollection)) {
    const oldRows = before[collection] || {}, newRows = after[collection] || {}, changes = [];
    for (const id of new Set([...Object.keys(oldRows), ...Object.keys(newRows)])) {
      if (!(id in oldRows)) changes.push({ id, remove: true });
      else if (!(id in newRows)) {
        changes.push({ id, restore: oldRows[id].row });
      } else {
        const changed = fields.filter(f => JSON.stringify(oldRows[id].fields[f]) !== JSON.stringify(newRows[id].fields[f]));
        if (changed.length) changes.push({ id, fields: Object.fromEntries(changed.map(f => [f, oldRows[id].fields[f]])) });
      }
    }
    if (changes.length) patch[collection] = changes;
  }
  return Object.keys(patch).length ? patch : null;
}
function save() {
  const current = amountState();
  if (!applyingAmountUndo) {
    const patch = amountChange(lastAmountState, current);
    if (patch) S.amountUndo = [...(S.amountUndo || []), patch].slice(-10);
  }
  lastAmountState = current;
  try { localStorage.setItem(KEY, JSON.stringify(S)); }
  catch (e) { if (!saveWarned) { saveWarned = true; alert('Could not save to this browser (storage blocked or full). Export a backup from Settings.'); } }
  queueCloudSave();
}
function undoAmountChange() {
  const patch = S.amountUndo && S.amountUndo.pop();
  if (!patch) return;
  for (const [collection, changes] of Object.entries(patch)) {
    if (collection === 'accountSettings') {
      for (const change of changes) {
        if (change.remove) { delete S.accountSettings[change.id]; continue; }
        if (change.restore) S.accountSettings[change.id] = change.restore;
        else {
          const cfg = S.accountSettings[change.id] || {};
          for (const [field, value] of Object.entries(change.fields)) value.present ? cfg[field] = value.value : delete cfg[field];
          S.accountSettings[change.id] = cfg;
        }
      }
      continue;
    }
    for (const change of changes) {
      const rows = S[collection], index = rows.findIndex(x => x.id === change.id);
      if (change.remove) { if (index >= 0) rows.splice(index, 1); }
      else if (change.restore) { if (index >= 0) rows[index] = change.restore; else rows.push(change.restore); }
      else if (index >= 0) for (const [field, value] of Object.entries(change.fields)) value.present ? rows[index][field] = value.value : delete rows[index][field];
    }
  }
  applyingAmountUndo = true;
  lastAmountState = amountState();
  save();
  applyingAmountUndo = false;
  render(); toast('Amount change undone');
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
const dShort = d => `${String(d.getDate()).padStart(2, '0')}/${String(d.getMonth() + 1).padStart(2, '0')}`;
const dLong = d => `${String(d.getDate()).padStart(2, '0')}/${String(d.getMonth() + 1).padStart(2, '0')}/${d.getFullYear()}`;
const dateForInput = value => value ? `${value.slice(8, 10)}/${value.slice(5, 7)}/${value.slice(0, 4)}` : '';
function isoFromDateInput(value) {
  const normalized = String(value || '').trim();
  if (BudgetCore.validIsoDate(normalized)) return normalized;
  const match = normalized.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  if (!match) return '';
  const isoDate = `${match[3]}-${match[2].padStart(2, '0')}-${match[1].padStart(2, '0')}`;
  return BudgetCore.validIsoDate(isoDate) ? isoDate : '';
}
function dateControl(id, name, value, required = false) {
  return `<span class="date-control"><input id="${id}" class="date-entry" name="${name}" type="text" inputmode="text" placeholder="dd/mm/yyyy" value="${dateForInput(value)}" ${required ? 'required' : ''}><button class="date-picker-trigger" type="button" data-action="show-date-picker" data-target="${id}" aria-label="Choose ${name} date">${calendarIcon}</button><input class="native-date-picker" id="${id}-picker" data-date-target="${id}" type="date" lang="en-GB" value="${esc(value)}" tabindex="-1" aria-label="Choose ${name} date"></span>`;
}
const clamp = (n, a, b) => Math.min(b, Math.max(a, n));
const today = () => { const t = new Date(); return new Date(t.getFullYear(), t.getMonth(), t.getDate()); };
const grp = id => S.groups.find(g => g.id === id);
const cat = id => S.cats.find(c => c.id === id);
const grpOfCat = id => { const c = cat(id); return c && grp(c.groupId); };
const typeOf = id => (grpOfCat(id) || {}).type;
const accountNames = () => {
  const ordered = [...(S.accounts || [])];
  const extras = [...new Set(S.tx.map(t => t.acct).filter(Boolean))].filter(a => !ordered.includes(a)).sort((a, b) => a.localeCompare(b));
  return [...ordered, ...extras];
};
// Direction of money relative to the account it was recorded in. Imported rows store it; manual rows derive it.
const dirOf = t => t.dir || (typeOf(t.cat) === 'income' || (cat(t.cat) || {}).dir === 'in' ? 'in' : 'out');
function accountBalance(name) {
  const cfg = S.accountSettings[name] || {}, since = cfg.asOf || '0000-00-00';
  return BudgetCore.accountBalance(S.tx.filter(t => t.acct === name), { ...cfg, asOf: since }, dirOf);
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
function shiftMonthDate(date, offset) {
  const day = date.getDate(), target = new Date(date.getFullYear(), date.getMonth() + offset, 1);
  return new Date(target.getFullYear(), target.getMonth(), Math.min(day, new Date(target.getFullYear(), target.getMonth() + 1, 0).getDate()));
}
function dateLabel(start, end) {
  const a = parseIso(start), b = parseIso(end);
  if (start === end) return dLong(a);
  return `${dLong(a)} - ${dLong(b)}`;
}
function period(off) {
  if (ui.dateRange) {
    const start = shiftMonthDate(parseIso(ui.dateRange.start), off), end = shiftMonthDate(parseIso(ui.dateRange.end), off);
    const s = iso(start), e = iso(end), days = Math.round((end - start) / 864e5) + 1, t = today();
    const elapsed = t < start ? 0 : t > end ? days : clamp(Math.round((t - start) / 864e5) + 1, 0, days);
    return { off, s, e, sd: start, ed: end, days, elapsed, left: days - elapsed, label: dateLabel(s, e), tag: MON[end.getMonth()] };
  }
  const t = today(), sd = S.settings.startDay;
  let m = t.getMonth(); if (t.getDate() < sd) m--;
  const s = new Date(t.getFullYear(), m + off, sd), e = new Date(t.getFullYear(), m + off + 1, sd - 1);
  const days = Math.round((e - s) / 864e5) + 1;
  const elapsed = clamp(Math.round((t - s) / 864e5) + 1, 0, days);
  return { off, s: iso(s), e: iso(e), sd: s, ed: e, days, elapsed, left: days - elapsed,
    label: sd === 1 ? `${['January','February','March','April','May','June','July','August','September','October','November','December'][s.getMonth()]} ${s.getFullYear()}` : `${dLong(s)} - ${dLong(e)}`,
    tag: MON[e.getMonth()] };
}
function debitOrderOccurrences(p, includeRecorded = false) {
  const occurrences = [], monthCursor = parseIso(p.s), end = parseIso(p.e);
  monthCursor.setDate(1);
  const activeFromDefault = period(0).s;
  for (const order of S.debitOrders || []) {
    const start = order.startDate || activeFromDefault, finish = order.endDate || '';
    let month = new Date(monthCursor.getFullYear(), monthCursor.getMonth(), 1);
    while (month <= end) {
      const lastDay = new Date(month.getFullYear(), month.getMonth() + 1, 0).getDate();
      const runDate = iso(new Date(month.getFullYear(), month.getMonth(), Math.min(Number(order.day) || 1, lastDay)));
      if (runDate >= p.s && runDate <= p.e && runDate >= start && (!finish || runDate <= finish)) {
        const alreadyRecorded = S.tx.some(t => t.acct === order.acct && t.cat === order.cat && dirOf(t) === 'out' && Math.abs(t.amount - Number(order.amount)) < 0.01 && Math.abs(parseIso(t.date) - parseIso(runDate)) <= 3 * 864e5);
        if (includeRecorded || !alreadyRecorded) occurrences.push({ ...order, date: runDate });
      }
      month = new Date(month.getFullYear(), month.getMonth() + 1, 1);
    }
  }
  return occurrences;
}
function totals(p) {
  const by = {}, plannedBy = {}, plannedSubgroups = {}; let income = 0, spent = 0, saved = 0;
  for (const t of S.tx) {
    if (t.date < p.s || t.date > p.e) continue;
    const v = isRefund(t) ? -t.amount : t.amount;
    by[t.cat] = (by[t.cat] || 0) + v;
    const ty = typeOf(t.cat);
    if (ty === 'income') income += v; else if (ty === 'savings') saved += v; else if (ty === 'expense') spent += v;
  }
  for (const occurrence of debitOrderOccurrences(p)) {
    plannedBy[occurrence.cat] = (plannedBy[occurrence.cat] || 0) + occurrence.amount;
    if (occurrence.subgroupId) plannedSubgroups[occurrence.subgroupId] = (plannedSubgroups[occurrence.subgroupId] || 0) + occurrence.amount;
  }
  return { by, plannedBy, plannedSubgroups, income: r2(income), spent: r2(spent), saved: r2(saved) };
}
const groupCats = g => S.cats.filter(c => c.groupId === g.id);
const catSubgroups = id => S.subgroups.filter(s => s.catId === id);
function budgetFor(c, p = period(ui.off)) {
  const perPeriod = c.budgetPeriods || {};
  if (Object.prototype.hasOwnProperty.call(perPeriod, p.s)) return r2(Number(perPeriod[p.s]) || 0);
  const changes = (Array.isArray(c.budgetSchedule) ? c.budgetSchedule : [])
    .filter(x => x && typeof x.from === 'string' && x.from <= p.s && Number.isFinite(Number(x.amount)))
    .sort((a, b) => a.from.localeCompare(b.from));
  return r2(changes.length ? Number(changes[changes.length - 1].amount) : Number(c.budget) || 0);
}
function budgetCycleStart(date) {
  const startDay = Number(S.settings.startDay) || 1;
  let start = new Date(date.getFullYear(), date.getMonth(), startDay);
  if (start > date) start = new Date(date.getFullYear(), date.getMonth() - 1, startDay);
  return start;
}
function nextBudgetCycle(start) {
  const startDay = Number(S.settings.startDay) || 1;
  const nominalMonth = start.getDate() < startDay ? start.getMonth() - 1 : start.getMonth();
  return new Date(start.getFullYear(), nominalMonth + 1, startDay);
}
function budgetCycleRange(date) {
  const start = budgetCycleStart(date), next = nextBudgetCycle(start);
  const end = new Date(next.getFullYear(), next.getMonth(), next.getDate() - 1);
  return { s: iso(start), e: iso(end) };
}
function scheduledBudget(c, p) {
  return r2(debitOrderOccurrences(p, true).filter(order =>
    c.catId ? order.subgroupId === c.id : order.cat === c.id
  ).reduce((sum, order) => sum + Number(order.amount || 0), 0));
}
function budgetForRange(c, p = period(ui.off)) {
  const rangeStart = parseIso(p.s), rangeEnd = parseIso(p.e);
  let cursor = budgetCycleStart(rangeStart);
  let expected = 0;
  while (cursor <= rangeEnd) {
    const nextCycle = nextBudgetCycle(cursor);
    const periodEnd = new Date(nextCycle.getFullYear(), nextCycle.getMonth(), nextCycle.getDate() - 1);
    const overlapStart = rangeStart > cursor ? rangeStart : cursor;
    const overlapEnd = rangeEnd < periodEnd ? rangeEnd : periodEnd;
    if (overlapStart <= overlapEnd) {
      const overlapDays = Math.round((overlapEnd - overlapStart) / 864e5) + 1;
      const periodDays = Math.round((periodEnd - cursor) / 864e5) + 1;
      const budgetShare = budgetFor(c, { s: iso(cursor) }) * overlapDays / periodDays;
      const scheduled = scheduledBudget(c, { s: iso(overlapStart), e: iso(overlapEnd) });
      expected += Math.max(budgetShare, scheduled);
    }
    cursor = nextCycle;
  }
  return r2(expected);
}
function setBudget(c, amount, p, scope) {
  const changes = Array.isArray(c.budgetSchedule) ? c.budgetSchedule : [];
  const overrides = c.budgetPeriods && typeof c.budgetPeriods === 'object' ? c.budgetPeriods : {};
  if (scope === 'all') {
    c.budget = amount; delete c.budgetSchedule; delete c.budgetPeriods; return;
  }
  if (scope === 'past') {
    c.budget = amount;
    c.budgetSchedule = changes.filter(x => x && typeof x.from === 'string' && x.from > p.s);
    c.budgetPeriods = Object.fromEntries(Object.entries(overrides).filter(([start]) => start > p.s));
  }
  if (scope === 'future') {
    c.budgetSchedule = changes.filter(x => x && typeof x.from === 'string' && x.from < p.s);
    c.budgetSchedule.push({ from: p.s, amount });
    c.budgetPeriods = Object.fromEntries(Object.entries(overrides).filter(([start]) => start < p.s));
  } else if (scope === 'period') {
    c.budgetPeriods = { ...overrides, [p.s]: amount };
  }
}
const budgetOf = (type, p = period(ui.off)) => r2(S.cats.filter(c => (grpOfCat(c.id) || {}).type === type).reduce((a, c) => a + budgetForRange(c, p), 0));
const groupSum = (g, by) => r2(groupCats(g).reduce((a, c) => a + (by[c.id] || 0), 0));
const groupBudget = (g, p = period(ui.off)) => r2(groupCats(g).reduce((a, c) => a + budgetForRange(c, p), 0));

/* ============ UI state ============ */
const ui = { tab: 'budget', off: 0, dateRange: null, calendarMonth: iso(new Date(today().getFullYear(), today().getMonth(), 1)), range: 6, open: new Set(['g_income', ...(window.matchMedia('(min-width:900px)').matches ? ['g_transfers'] : [])]), openSubgroups: new Set(), q: '', fcat: null, accountFilter: null, selectedAccount: null, scrollByTab: {} };
const startupRoute = new URLSearchParams(location.search);
const validTabs = ['budget', 'tx', 'accounts', 'calendar', 'debit-orders', 'reports', 'settings'];
if (validTabs.includes(startupRoute.get('tab'))) ui.tab = startupRoute.get('tab');
ui.selectedAccount = startupRoute.get('account') || null;
ui.fcat = startupRoute.get('category') || null;
const app = $('#app');
if ('scrollRestoration' in history) history.scrollRestoration = 'manual';

function navigationState() {
  return { budgetApp: true, appDepth: history.state && history.state.budgetApp ? Number(history.state.appDepth) || 0 : 0,
    tab: ui.tab, off: ui.off, dateRange: ui.dateRange, calendarMonth: ui.calendarMonth, range: ui.range, q: ui.q, fcat: ui.fcat, accountFilter: ui.accountFilter, selectedAccount: ui.selectedAccount, scroll: window.scrollY };
}
function navigateTab(tab, options = {}) {
  if (tab === ui.tab) return;
  ui.scrollByTab[ui.tab] = window.scrollY;
  if (history.state && history.state.budgetApp) history.replaceState(navigationState(), '');
  if (tab !== 'tx') { ui.fcat = null; ui.accountFilter = null; }
  else if (options.account === undefined) ui.accountFilter = null;
  if (tab === 'accounts') ui.q = '';
  if (options.fcat !== undefined) ui.fcat = options.fcat;
  if (options.account !== undefined) ui.accountFilter = options.account;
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
  ui.tab = state.tab || 'budget'; ui.off = Number(state.off) || 0; ui.dateRange = state.dateRange || null; ui.calendarMonth = state.calendarMonth || ui.calendarMonth;
  ui.range = Number(state.range) || 6; ui.q = state.q || ''; ui.fcat = state.fcat || null; ui.accountFilter = state.accountFilter || null; ui.selectedAccount = state.selectedAccount || null;
  ui.scrollByTab[ui.tab] = Number(state.scroll) || 0;
  render();
  requestAnimationFrame(() => window.scrollTo(0, Number(state.scroll) || 0));
}

/* ============ Components ============ */
function ring(pct, color, size, stroke, over) {
  const r = (size - stroke) / 2, c = 2 * Math.PI * r, p = clamp(pct, 0, 1);
  return `<svg viewBox="0 0 ${size} ${size}"><circle cx="${size / 2}" cy="${size / 2}" r="${r}" fill="none" stroke="var(--track)" stroke-width="${stroke}"/>` +
    (p > 0 ? `<circle cx="${size / 2}" cy="${size / 2}" r="${r}" fill="none" stroke="${color}" stroke-width="${stroke}" stroke-linecap="round" stroke-dasharray="${c * p} ${c}"/>` : '') + '</svg>';
}
const chev = '<svg class="chev" width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M6 9l6 6 6-6"/></svg>';
const pencil = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9M16.5 3.5a2.1 2.1 0 013 3L7 19l-4 1 1-4z"/></svg>';

function periodPicker(p) {
  return `<div class="period"><button data-action="prev" aria-label="Previous period">‹</button>
    <button class="label" data-action="now" title="Back to the current budget period">${esc(p.label)}</button>
    <button class="date-pick" data-action="custom-date" aria-label="Choose a date range" title="Choose a date range">${calendarIcon}</button>
    <button data-action="next" aria-label="Next period">›</button></div>`;
}
const calendarIcon = '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="5" width="18" height="16" rx="2"/><path d="M16 3v4M8 3v4M3 10h18M8 14h.01M12 14h.01M16 14h.01M8 17h.01M12 17h.01"/></svg>';
function shiftPeriod(delta) {
  ui.off += delta;
}
function resetPeriod() { ui.off = 0; ui.dateRange = null; }
function pageBack() { return '<button class="page-back" type="button" data-action="back">← Back</button>'; }

function trendSVG(n) {
  const data = [];
  for (let i = n - 1; i >= 0; i--) { const p = period(ui.off - i); data.push({ p, spent: totals(p).spent, budget: budgetOf('expense', p) }); }
  const max = Math.max(...data.flatMap(d => [d.spent, d.budget]), 1);
  const W = 600, H = 190, top = 20, base = H - 24, bw = W / n * 0.52;
  let out = `<svg viewBox="0 0 ${W} ${H}" width="100%" role="img" aria-label="Spending trend">`;
  data.forEach((d, i) => {
    const cx = (i + 0.5) * W / n, x = cx - bw / 2, h = (base - top) * d.spent / max, hb = (base - top) * Math.max(d.budget, d.spent) / max;
    const over = d.budget > 0 && d.spent > d.budget, last = i === n - 1;
    out += `<rect x="${x}" y="${base - hb}" width="${bw}" height="${hb}" rx="6" fill="var(--track)"/>`;
    if (d.spent > 0) out += `<rect x="${x}" y="${base - h}" width="${bw}" height="${h}" rx="6" fill="${over ? 'var(--red)' : 'var(--green)'}"/>`;
    if (d.budget > 0) { const y = base - (base - top) * d.budget / max; out += `<line x1="${i * W / n}" x2="${(i + 1) * W / n}" y1="${y}" y2="${y}" stroke="var(--mute)" stroke-dasharray="4 4" stroke-width="1"/>`; }
    if (n <= 6 && d.spent > 0) out += `<text x="${cx}" y="${base - hb - 5}" text-anchor="middle">${moneyShort(d.spent)}</text>`;
    out += `<text x="${cx}" y="${H - 6}" text-anchor="middle" ${last ? 'style="fill:var(--ink);font-weight:700"' : ''}>${d.p.tag}</text>`;
  });
  return out + '</svg>';
}

/* ============ Views ============ */
function accountAvailable(name) {
  const cfg = S.accountSettings[name];
  if (!cfg) return null;
  return BudgetCore.availableBalance(cfg.isDebt, accountBalance(name), cfg.allowedDebt);
}
function totalAvailable() {
  return r2(Object.keys(S.accountSettings).reduce((sum, name) => sum + (accountAvailable(name) || 0), 0));
}
function availableBreakdown() {
  const names = accountNames();
  const rows = names.map(name => {
    const cfg = S.accountSettings[name], amount = accountAvailable(name);
    if (!cfg) return `<button class="available-row untracked" data-action="available-account" data-account="${esc(name)}"><span><b>${esc(name)}</b><span class="small mute">Balance or debt limit not configured</span></span><span class="small mute">Set up →</span></button>`;
    const balance = accountBalance(name), debt = Math.max(0, -balance), limit = Number(cfg.allowedDebt) || 0;
    const detail = cfg.isDebt ? `Unused credit · balance ${money(balance)} · limit ${money(limit)}` : 'Cash balance';
    const over = cfg.isDebt && debt > limit;
    return `<button class="available-row" data-action="available-account" data-account="${esc(name)}"><span><b>${esc(name)}</b><span class="small mute">${detail}${over ? ` · ${money(debt - limit)} over limit` : ''}</span></span><b class="num ${amount < 0 ? 'neg' : 'pos'}">${money(amount)}</b></button>`;
  }).join('');
  openModal(`<h3>Available by account</h3><div class="small mute">Cash balances plus unused credit. Select an account to see its transactions and balance.</div><div class="available-rows">${rows || '<div class="empty">Add an account and set its balance or credit limit to see it here.</div>'}</div><button class="btn ghost" type="button" data-action="close">Close</button>`);
}
function budgetView() {
  const p = period(ui.off), t = totals(p), prev = totals(period(ui.off - 1));
  const bSpend = budgetOf('expense', p), bInc = budgetOf('income', p);
  const hasData = S.tx.length > 0 || S.debitOrders.length > 0;
  const pct = bSpend > 0 ? t.spent / bSpend : 0, pace = p.days ? p.elapsed / p.days : 0;
  const overBudget = r2(Math.max(0, t.spent - bSpend));
  let status, pace_pill, head;
  if (bSpend <= 0) { head = 'Set budgets to track progress'; status = ['Not set', 'amber']; pace_pill = null; }
  else if (t.spent > bSpend) { head = "You've overspent"; status = ['Over budget', 'red']; pace_pill = ['Over pace', 'red']; }
  else if (pct > pace + 0.1 && ui.off === 0) { head = 'Spending is ahead of pace'; status = ['At risk', 'amber']; pace_pill = ['Over pace', 'amber']; }
  else { head = "You're on track"; status = ['On track', 'green']; pace_pill = [ui.off === 0 ? 'Under pace' : 'Within budget', 'green']; }
  const delta = prev.spent > 0 ? (t.spent - prev.spent) / prev.spent : null;
  const incLeft = r2(bInc - t.income);
  const available = totalAvailable();

  let html = `<div class="row between"><h1>Budget</h1></div>${periodPicker(p)}`;
  if (!hasData) html += `<div class="card empty"><b style="color:var(--ink)">Welcome</b><br>Add your first transaction with the + button, set budgets on the categories below, or try it with sample data.<br><button class="btn sm" style="margin-top:12px" data-action="demo">Load sample data</button></div>`;

  html += `<div class="card budget-hero"><div class="row">
    <div class="ring">${ring(pct, 'var(--green)', 84, 12, t.spent > bSpend && bSpend > 0)}<div class="c">${bSpend > 0 ? Math.round(pct * 100) + '%' : '-'}</div></div>
    <div class="grow"><div class="pills">${pace_pill ? `<span class="pill ${pace_pill[1] === 'green' ? '' : pace_pill[1]}">${pace_pill[0]}</span>` : ''}<span class="pill ${status[1] === 'green' ? '' : status[1]}">${status[0]}</span></div>
    <div class="big" style="margin:8px 0 6px;font-size:22px">${head}</div>
    <div class="row" style="gap:26px"><div><div class="mute small">Spent</div><b class="num">${money(t.spent)}</b></div><div><div class="mute small">Budget</div><b class="num">${money(bSpend)}</b></div></div></div></div></div>`;

  const rangeLabel = ui.dateRange ? 'Selected date range' : ui.off === 0 ? 'Days left' : 'Selected period';
  const rangeValue = ui.dateRange || ui.off !== 0 ? `${p.days} Days` : `${p.left} Days`;
  const rangeDetail = ui.dateRange ? `${dLong(p.sd)} – ${dLong(p.ed)}` : ui.off === 0 ? 'in your budget period' : `${dLong(p.sd)} – ${dLong(p.ed)}`;
  html += `<div class="budget-summary-grid">
    <div class="card"><div class="mute small">Expected budget</div><div class="big num budget-expected-value" style="margin:6px 0">${money(bSpend)}</div><div class="small mute">Budget for these dates</div></div>
    <div class="card"><div class="mute small">Spent</div><div class="big num" style="margin:6px 0">${money(t.spent)}</div><div class="small mute">Actual recorded spending</div></div>
    <div class="card"><div class="mute small">Over budget</div><div class="big num ${overBudget > 0 ? 'neg' : ''}" style="margin:6px 0">${money(overBudget)}</div><div class="small mute">Spent above expected budget</div></div>
    <div class="card"><div class="mute small">${rangeLabel}</div><div class="big" style="margin:6px 0">${rangeValue}</div><div class="small mute">${rangeDetail}</div></div>
  </div>`;

  html += `<button type="button" class="card available-card" data-action="available-breakdown" aria-label="Available to spend ${money(available)}. View by account"><span class="small mute">Available to spend · cash balances + unused credit</span><span class="big num ${available < 0 ? 'neg' : 'pos'}" style="margin-top:6px">${money(available)}</span><span class="small mute">View by account →</span></button>`;

  html += `<div class="card" style="margin-top:12px"><div class="row between"><b style="font-size:18px">vs last period</b>
    ${delta === null ? '' : `<span class="pill ${delta > 0 ? 'red' : ''}">${delta > 0 ? '↗' : '↘'} ${Math.abs(delta * 100).toFixed(1)}% ${delta > 0 ? 'more' : 'less'}</span>`}</div>
    <div class="row" style="margin-top:12px"><div class="grow"><div class="mute small">This period</div><b class="num" style="font-size:20px">${money(t.spent)}</b></div>
    <div style="width:1px;align-self:stretch;background:var(--line)"></div><div class="grow" style="padding-left:12px"><div class="mute small">Last period</div><b class="num" style="font-size:20px">${money(prev.spent)}</b></div></div></div>`;

  html += `<div class="card"><div class="row between"><b style="font-size:18px">Spending trend</b>
    <div class="seg">${[6, 12].map(n => `<button class="${ui.range === n ? 'on' : ''}" data-action="range" data-n="${n}">${n}M</button>`).join('')}</div></div>
    <div class="trend-chart">${trendSVG(ui.range)}</div><div class="small mute">Dashed line = monthly spending budget</div></div>`;

  const incG = S.groups.filter(g => g.type === 'income');
  html += `<div class="budget-group-layout">
    <section class="budget-section income-section"><h2>Income</h2><div class="group-list income-groups">`;
  for (const g of incG) html += groupCard(g, t, p, true, incLeft);
  html += `</div></section>
    <section class="budget-section transfer-section"><h2>Transfers</h2>${transferGroupCard(p)}</section>
    <section class="budget-section spending-section"><h2>Spending groups</h2><div class="group-list spending-groups">`;
  for (const g of S.groups.filter(g => g.type === 'expense')) html += groupCard(g, t, p);
  html += `</div></section></div>`;
  const sg = S.groups.filter(g => g.type === 'savings');
  if (sg.length) { html += `<h2>Savings &amp; investments</h2><div class="group-list">`; for (const g of sg) html += groupCard(g, t, p); html += `</div>`; }
  return html;
}

function transferGroupCard(p) {
  const orderedAccounts = accountNames();
  const transfers = S.tx.filter(x => x.date >= p.s && x.date <= p.e && typeOf(x.cat) === 'transfer');
  const isIn = x => x.cat === 'c_transfers_in' || (cat(x.cat) || {}).name === 'Transfers in';
  const isOut = x => x.cat === 'c_transfers_out' || (cat(x.cat) || {}).name === 'Transfers out';
  const totalIn = r2(transfers.filter(isIn).reduce((n, x) => n + x.amount, 0));
  const totalOut = r2(transfers.filter(isOut).reduce((n, x) => n + x.amount, 0));
  const accountKey = x => x.acct || 'Unlinked account';
  if (transfers.some(x => !x.acct)) orderedAccounts.push('Unlinked account');
  const rows = orderedAccounts.map(name => {
    const received = r2(transfers.filter(x => accountKey(x) === name && isIn(x)).reduce((n, x) => n + x.amount, 0));
    const sent = r2(transfers.filter(x => accountKey(x) === name && isOut(x)).reduce((n, x) => n + x.amount, 0));
    return `<div class="transfer-row"><b>${esc(name)}</b><span><small>In</small><strong class="num">${money(received)}</strong></span><span><small>Out</small><strong class="num">${money(sent)}</strong></span></div>`;
  }).join('');
  const open = ui.open.has('g_transfers');
  return `<div class="card group transfer-group ${open ? 'open' : ''}"><button class="head" type="button" data-action="toggle" data-id="g_transfers">
    <div class="mini">${ring(0, '#9aa5ad', 42, 5)}</div><div class="grow"><div style="font-size:17px">Transfers</div>
    <div class="transfer-totals"><span><small>In</small><b class="num">${money(totalIn)}</b></span><span><small>Out</small><b class="num">${money(totalOut)}</b></span></div></div>${chev}</button>
    <div class="body"><div class="transfer-head"><span>Account</span><span>In</span><span>Out</span></div>${rows || '<div class="empty small">No transfers in this period</div>'}</div></div>`;
}

function groupCard(g, t, p, isIncome, incLeft) {
  const sum = groupSum(g, t.by), bud = groupBudget(g, p), open = ui.open.has(g.id);
  const over = !isIncome && bud > 0 && sum > bud;
  const pct = bud > 0 ? sum / bud : 0;
  const sub = isIncome && bud > 0 ? `<div class="small mute">${incLeft > 0 ? money(incLeft) + ' still to receive' : 'Target reached'}</div>` : '';
  let rows = '';
  for (const c of groupCats(g)) {
    const a = t.by[c.id] || 0, b = budgetForRange(c, p), o = !isIncome && b > 0 && a > b;
    const planned = t.plannedBy[c.id] || 0;
    const categorySubgroups = catSubgroups(c.id);
    const subs = categorySubgroups.map(s => {
      const actual = r2(S.tx.filter(x => x.date >= p.s && x.date <= p.e && x.subgroupId === s.id && x.cat === c.id).reduce((n, x) => n + (isRefund(x) ? -x.amount : x.amount), 0));
      const scheduled = t.plannedSubgroups[s.id] || 0;
      const subgroupBudget = budgetForRange(s, p);
      return `<div class="subgroup-budget-row"><span class="subgroup-budget-name">${esc(s.name)}${scheduled ? `<span class="small mute subgroup-scheduled">${money(scheduled)} scheduled</span>` : ''}</span><span class="subgroup-budget-amount"><b class="num">${money(actual)}</b><span class="mute small num"> / ${subgroupBudget > 0 ? money(subgroupBudget) : 'No budget'}</span></span><button class="icon-btn" data-action="edit-subgroup-budget" data-id="${esc(s.id)}" aria-label="Edit budget for ${esc(s.name)}">${pencil}</button></div>`;
    }).join('');
    rows += `<div class="cat"><a class="grow category-transactions-link" href="?tab=tx&amp;category=${encodeURIComponent(c.id)}" data-action="cat-tx" data-id="${esc(c.id)}">
      <div class="${a || b ? '' : 'mute'}"><span class="dot category-dot" style="background:${g.color}"></span>${esc(c.name)}${planned ? `<span class="small mute subgroup-scheduled">${money(planned)} scheduled</span>` : ''}</div>
      ${b > 0 ? `<div class="bar"><i style="--bar-color:${g.color};width:${clamp(a / b, 0, 1) * 100}%"></i></div>` : ''}</a>
      <div style="text-align:right">${b > 0 || a > 0 ? `<b class="num">${money(a)}</b>${b > 0 ? `<span class="mute small num"> / ${money(b)}</span>` : ''}` : `<span class="setbudget">Set budget</span>`}</div>
      <button class="edit" data-action="edit-budget" data-id="${c.id}" aria-label="Edit budget for ${esc(c.name)}">${pencil}</button></div>`;
    if (subs) {
      const expanded = ui.openSubgroups.has(c.id);
      rows += `<button type="button" class="subgroup-toggle ${expanded ? 'expanded' : ''}" data-action="toggle-subgroups" data-id="${esc(c.id)}" aria-expanded="${expanded}" aria-controls="subgroups-${esc(c.id)}"><span class="subgroup-chevron" aria-hidden="true">⌄</span><span>Subcategories · ${categorySubgroups.length}</span></button><div id="subgroups-${esc(c.id)}" class="subgroup-budget-list ${expanded ? 'expanded' : ''}">${subs}</div>`;
    }
  }
  return `<div class="card group ${open ? 'open' : ''}"><button class="head" data-action="toggle" data-id="${g.id}">
    <div class="mini">${ring(pct, g.color, 42, 5, over)}</div>
    <div class="grow"><div style="font-size:17px">${esc(g.name)}</div>
    <div><b class="num">${money(sum)}</b> <span class="mute small num">/ ${money(bud)}</span></div>${sub}</div>${chev}</button>
    <div class="body">${rows || '<div class="empty small">No categories</div>'}</div></div>`;
}

function txView() {
  const p = period(ui.off), q = ui.q.trim().toLowerCase(), account = ui.accountFilter;
  let list = S.tx.filter(t => t.date >= p.s && t.date <= p.e);
  if (account) list = list.filter(t => t.acct === account);
  if (ui.fcat) list = list.filter(t => t.cat === ui.fcat);
  if (q) list = list.filter(t => ((t.note || '') + ' ' + ((cat(t.cat) || {}).name || '') + ' ' + (t.acct || '')).toLowerCase().includes(q) || String(t.amount).includes(q));
  list.sort((a, b) => b.date.localeCompare(a.date) || (b.id > a.id ? 1 : -1));
  const heading = account ? `${pageBack()}<h1>${esc(account)}</h1>` : `${pageBack()}<h1>Transactions</h1>`;
  let summary = '';
  if (account) {
    const received = r2(list.filter(t => dirOf(t) === 'in').reduce((n, t) => n + t.amount, 0));
    const spent = r2(list.filter(t => dirOf(t) !== 'in').reduce((n, t) => n + t.amount, 0));
    const cfg = S.accountSettings[account] || {}, balance = accountBalance(account), limit = Number(cfg.allowedDebt) || 0, debt = Math.max(0, -balance);
    summary = `<div class="grid2"><div class="card"><div class="small mute">Received this period</div><div class="big num pos">${money(received)}</div></div><div class="card"><div class="small mute">Spent this period</div><div class="big num">${money(spent)}</div></div></div>` +
      (cfg.isDebt ? `<div class="card account-balance-card"><div><div class="small mute">Current balance</div><div class="big num ${debt > limit ? 'neg' : ''}">${money(balance)}</div></div><div class="small mute">Allowed debt ${money(limit)}${debt > limit ? ` · ${money(debt - limit)} over limit` : ''}</div></div>` : '');
  }
  return `${heading}${periodPicker(p)}${summary}
    <input class="search" id="q" type="search" placeholder="Search description, category or amount" value="${esc(ui.q)}">
    ${account ? `<span class="chip">Account: ${esc(account)} <button data-action="clear-account-filter" aria-label="Show all transactions">✕</button></span>` : ''}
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
    const subgroup = S.subgroups.find(s => s.id === t.subgroupId && s.catId === t.cat);
    const sub = [c ? c.name : 'Uncategorised', subgroup && subgroup.name, other ? '⇄ ' + (other.acct || 'linked') : t.acct].filter(Boolean).join(' · ');
    out += `<a class="tx" href="?tab=tx&amp;transaction=${encodeURIComponent(t.id)}" data-action="edit-tx" data-id="${esc(t.id)}"><span class="dot" style="background:${g ? g.color : '#999'}"></span>
      <span class="grow"><div>${esc(t.note || (c ? c.name : 'Uncategorised'))}</div><div class="small mute">${esc(sub)}</div></span>
      <b class="num ${inc ? 'pos' : ''}">${inc ? '+' : '-'}${money(t.amount)}</b></a>`;
  }
  return `<div class="small mute" style="margin:0 4px">${list.length} transactions · net ${money(net, true)}</div>` + out + '</div>';
}

function accountsView() {
  const names = accountNames();
  if (!names.length) return `${pageBack()}<h1>Accounts</h1><div class="empty">Add an account in Settings to get started.</div>`;
  const account = names.includes(ui.selectedAccount) ? ui.selectedAccount : names.find(a => S.tx.some(t => t.acct === a)) || names[0];
  const p = period(ui.off), q = ui.q.trim().toLowerCase(), cfg = S.accountSettings[account] || {};
  let list = S.tx.filter(t => t.acct === account && t.date >= p.s && t.date <= p.e);
  if (q) list = list.filter(t => ((t.note || '') + ' ' + ((cat(t.cat) || {}).name || '') + ' ' + String(t.amount)).toLowerCase().includes(q));
  list.sort((a, b) => b.date.localeCompare(a.date) || (b.id > a.id ? 1 : -1));
  const received = r2(list.filter(t => dirOf(t) === 'in').reduce((n, t) => n + t.amount, 0));
  const spent = r2(list.filter(t => dirOf(t) !== 'in').reduce((n, t) => n + t.amount, 0));
  const balance = accountBalance(account), limit = Number(cfg.allowedDebt) || 0, debt = Math.max(0, -balance), over = cfg.isDebt && debt > limit;
  const accountAvailable = cfg.isDebt ? Math.max(0, limit - debt) : balance;
  const balanceCard = cfg.isDebt
    ? `<div class="card account-balance-card"><div><div class="small mute">Available Balance</div><div class="big num pos">${money(accountAvailable)}</div></div><div><div class="small mute">Current balance</div><div class="big num ${over ? 'neg' : ''}">${money(balance)}</div></div><div><div class="small mute">Allowed debt</div><div class="big num">${money(limit)}</div>${over ? `<div class="small neg">${money(debt - limit)} over limit</div>` : ''}</div><button class="btn sm ghost" data-action="configure-account" data-account="${esc(account)}">Adjust balance</button></div>`
    : `<div class="card account-balance-card"><div><div class="small mute">Available Balance</div><div class="big num ${accountAvailable < 0 ? 'neg' : 'pos'}">${money(accountAvailable)}</div></div><div><div class="small mute">Current cash balance</div><div class="big num ${balance < 0 ? 'neg' : ''}">${money(balance)}</div></div><button class="btn sm ghost" data-action="configure-account" data-account="${esc(account)}">Set or adjust balance</button></div>`;
  return `${pageBack()}<h1>Accounts</h1>
    <div class="selected-account-card"><label for="account-select">Selected account</label><select id="account-select">${names.map(a => `<option value="${esc(a)}" ${a === account ? 'selected' : ''}>${esc(a)}</option>`).join('')}</select></div>
    ${periodPicker(p)}${balanceCard}
    <div class="grid2"><div class="card"><div class="small mute">Received this period</div><div class="big num pos">${money(received)}</div></div><div class="card"><div class="small mute">Spent this period</div><div class="big num">${money(spent)}</div></div></div>
    <h2>Account transactions</h2><input class="search" id="q" type="search" placeholder="Search this account" value="${esc(ui.q)}">
    <div id="txlist">${txList(list)}</div>`;
}

function debitOrdersView() {
  const orders = S.debitOrders.slice().sort((a, b) => Number(a.day) - Number(b.day) || a.name.localeCompare(b.name));
  const rows = orders.map(o => {
    const c = cat(o.cat), sub = S.subgroups.find(s => s.id === o.subgroupId);
    return `<div class="debit-order-row"><div class="grow"><b>${esc(o.name)}</b><div class="small mute">${esc(c ? c.name : 'Category missing')}${sub ? ` · ${esc(sub.name)}` : ''} · ${esc(o.acct || 'Account not set')}</div><div class="small mute">${esc(o.startDate || 'Current period')} – ${esc(o.endDate || 'Ongoing')}</div></div><div class="debit-order-detail"><span class="small mute">Day ${Number(o.day)}</span><b class="num">${money(o.amount)}</b></div><button class="icon-btn" data-action="edit-debit-order" data-id="${esc(o.id)}" aria-label="Edit ${esc(o.name)}">${pencil}</button><button class="icon-btn neg" data-action="delete-debit-order" data-id="${esc(o.id)}" aria-label="Delete ${esc(o.name)}">×</button></div>`;
  }).join('');
  return `${pageBack()}<div class="row between"><h1>Debit Order</h1><button class="btn sm" data-action="add-debit-order">Add</button></div>
    <div class="small mute" style="margin:-8px 0 14px">Track monthly debit orders and link them to a budget category. Day 29–31 runs on the last day of shorter months.</div>
    <div class="card debit-order-list">${rows || '<div class="empty">No debit orders yet. Add one to track its run date and budget category.</div>'}</div>`;
}

function openCalendarActions(date) {
  openModal(`<h3>Add for ${esc(dLong(parseIso(date)))}</h3><div class="small mute">Choose what you want to add on this date.</div>
    <button class="btn" data-action="calendar-add-tx" data-date="${date}">Income or expense transaction</button>
    <button class="btn ghost" data-action="calendar-add-transfer" data-date="${date}">Transfer between accounts</button>
    <button class="btn ghost" data-action="calendar-add-debit-order" data-date="${date}">Recurring debit order</button>
    <button class="btn ghost" data-action="close">Cancel</button>`);
}
function calendarView() {
  const monthStart = parseIso(ui.calendarMonth), year = monthStart.getFullYear(), month = monthStart.getMonth();
  const monthEnd = new Date(year, month + 1, 0), monthS = iso(monthStart), monthE = iso(monthEnd);
  const pad = (monthStart.getDay() + 6) % 7, count = Math.ceil((pad + monthEnd.getDate()) / 7) * 7;
  const events = new Map();
  const addEvent = (date, html) => events.set(date, [...(events.get(date) || []), html]);
  for (const t of S.tx.filter(x => x.date >= monthS && x.date <= monthE)) {
    const c = cat(t.cat), label = t.note || (c && c.name) || 'Transaction';
    const sign = dirOf(t) === 'in' ? '+' : '−';
    addEvent(t.date, `<a class="calendar-event ${dirOf(t) === 'in' ? 'in' : 'out'}" href="?tab=tx&amp;transaction=${encodeURIComponent(t.id)}" data-action="edit-tx" data-id="${esc(t.id)}" title="${esc(label)} · ${esc(t.acct || 'No account')}">${esc(sign + money(t.amount))} ${esc(label)}</a>`);
  }
  for (const o of debitOrderOccurrences({ s: monthS, e: monthE })) {
    addEvent(o.date, `<button class="calendar-event scheduled" data-action="edit-debit-order" data-id="${esc(o.id)}" title="Scheduled debit order · ${esc(o.acct || '')}">${esc(money(o.amount))} ${esc(o.name)}</button>`);
  }
  const weekdays = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].map(d => `<div class="calendar-weekday">${d}</div>`).join('');
  let days = '';
  for (let i = 0; i < count; i++) {
    const day = i - pad + 1, inMonth = day > 0 && day <= monthEnd.getDate();
    if (!inMonth) { days += '<div class="calendar-day outside"></div>'; continue; }
    const date = iso(new Date(year, month, day)), items = events.get(date) || [];
    const visible = items.slice(0, 3).join(''), more = items.length > 3 ? `<span class="calendar-more">+${items.length - 3} more</span>` : '';
    days += `<div class="calendar-day ${date === iso(today()) ? 'today' : ''}" data-calendar-date="${date}">
      <div class="calendar-day-head"><span>${day}</span><button data-action="calendar-add" data-date="${date}" aria-label="Add item on ${date}">+</button></div>
      <div class="calendar-events">${visible}${more}</div></div>`;
  }
  const heading = monthStart.toLocaleDateString('en-ZA', { month: 'long', year: 'numeric' });
  return `${pageBack()}<div class="row between calendar-title"><h1>Calendar</h1><div class="calendar-nav"><button class="btn sm ghost" data-action="calendar-today">Today</button><button class="btn sm ghost" data-action="calendar-prev" aria-label="Previous month">‹</button><b>${esc(heading)}</b><button class="btn sm ghost" data-action="calendar-next" aria-label="Next month">›</button></div></div>
    <div class="calendar-grid">${weekdays}${days}</div><div class="small mute calendar-hint">Double-click a date to add an item. On mobile, tap +.</div>`;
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
  <div class="kpis"><div class="kpi"><span class="mute small">Savings rate</span><b>${pc(rate)}</b></div>
    <div class="kpi"><span class="mute small">Spend / income</span><b class="${exr > 1 ? 'neg' : ''}">${pc(exr)}</b></div>
    <div class="kpi"><span class="mute small">Debt / income</span><b class="${dti > 0.3 ? 'neg' : ''}">${pc(dti)}</b></div></div>
  <div class="small mute" style="margin:6px 4px 0">Common rules of thumb: save 10-20% of income; keep debt repayments below about 30%. Guidance only, not financial advice.</div>
  <h2>Income statement</h2><div class="card"><table>
    <tr><th>${esc(p.label)}</th><th>Amount</th></tr>
    ${inc}<tr class="total"><td>Total income</td><td class="num">${money(t.income)}</td></tr>
    ${exp}<tr class="total"><td>Total expenses</td><td class="num">${money(t.spent)}</td></tr>
    <tr class="total"><td>Surplus / (deficit)</td><td class="num ${surplus < 0 ? 'neg' : 'pos'}">${money(surplus)}</td></tr>
    ${sav}<tr class="total"><td>Total saved / invested</td><td class="num">${money(t.saved)}</td></tr>
    <tr class="total"><td>Unallocated cash</td><td class="num ${unalloc < 0 ? 'neg' : 'pos'}">${money(unalloc)}</td></tr>
    <tr><td class="mute small" colspan="2" style="padding-top:12px">Memo (excluded above): loans &amp; transfers in ${money(xin)}, transfers out ${money(xout)}</td></tr></table></div>
  <h2>Budget vs actual</h2><div class="card"><table><tr><th>Group</th><th>Budget</th><th>Actual</th><th>Variance</th></tr>${variance || '<tr><td colspan="4" class="mute">Set budgets to see variances.</td></tr>'}
    <tr class="total"><td>Total</td><td class="num">${moneyShort(budgetOf('expense'))}</td><td class="num">${moneyShort(t.spent)}</td><td class="num ${budgetOf('expense') - t.spent < 0 ? 'neg' : 'pos'}">${moneyShort(budgetOf('expense') - t.spent)}</td></tr></table></div>
  <h2>Last 12 periods</h2><div class="card"><table><tr><th>Period</th><th>Income</th><th>Spent</th><th>Net</th></tr>${histRows}</table></div>`;
}

function syncPanel() {
  const configured = !!(CLOUD_CONFIG.url && CLOUD_CONFIG.anonKey);
  let body = '';
  if (!configured) body = `<div class="small mute">Create a Supabase project, run the setup SQL file, then enter its URL and publishable key here. Repeat this setup on your other device. Your budget data stays in this browser until you sign in.</div>
    <form data-form="sync-config"><label for="sync-url">Project URL</label><input id="sync-url" name="url" type="url" inputmode="url" autocomplete="url" placeholder="https://your-project.supabase.co" required>
    <label for="sync-key">Publishable key</label><input id="sync-key" name="anonKey" type="text" autocomplete="off" required>
    <button class="btn" type="submit">Connect sync service</button></form>
    <div class="small mute">Use the publishable key only. Never enter a secret or service-role key. Your budget is stored in your Supabase project and protected by its per-user database rules.</div>`;
  else if (!cloudClient) body = '<div class="small mute">The sync service could not load. Check your internet connection and reload.</div>';
  else if (!cloudUser) body = `<div class="small mute">Sign in with the same account on your iPhone and Mac.</div>
    <form data-form="sync-auth"><label for="sync-email">Email</label><input id="sync-email" type="email" name="email" autocomplete="email" required>
    <label for="sync-password">Password</label><input id="sync-password" type="password" name="password" autocomplete="current-password" minlength="8" required>
    <button class="btn" type="submit" name="cloud-action" value="signin">Sign in</button>
    <button class="btn ghost" type="submit" name="cloud-action" value="signup">Create sync account</button></form>`;
  else {
    body = `<div class="small mute">Signed in as ${esc(cloudUser.email || 'your account')}.</div><div class="small" style="margin-top:8px">${esc(cloudMessage)}</div>
      ${pendingInitialCloud ? '<div class="small mute" style="margin-top:10px">This browser and cloud already contain data. Choose which copy to keep.</div><button class="btn" data-action="use-cloud-copy">Use cloud copy on this device</button><button class="btn ghost" data-action="replace-cloud-copy">Replace cloud copy with this device</button>' : ''}
      ${cloudConflict ? '<div class="small mute" style="margin-top:10px">The other device has newer changes. Choose which copy to keep.</div><button class="btn" data-action="use-cloud-copy">Use newer cloud copy</button><button class="btn ghost" data-action="replace-cloud-copy">Keep this device and update cloud</button>' : ''}
      <div class="btns"><button class="btn ghost" data-action="sync-now" ${pendingInitialCloud || cloudConflict ? 'disabled' : ''}>Sync now</button><button class="btn ghost" data-action="sync-signout">Sign out</button></div>`;
  }
  return `<div class="card"><b>Sync between devices</b><div class="small mute" style="margin:4px 0 8px">Use the same sign-in on your iPhone and Mac. Changes sync while the app is open.</div>${body}</div>`;
}

function settingsView() {
  const startOpts = Array.from({ length: 28 }, (_, i) => `<option value="${i + 1}" ${S.settings.startDay === i + 1 ? 'selected' : ''}>${i + 1}${['st', 'nd', 'rd'][i] || 'th'}</option>`).join('');
  const groups = S.groups.map(g => `<button class="list-btn" data-action="edit-group" data-id="${g.id}"><span><span class="dot" style="display:inline-block;background:${g.color};margin-right:10px"></span>${esc(g.name)}</span><span class="mute small">${groupCats(g).length} categories · ${g.type}</span></button>`).join('');
  return `${pageBack()}<h1>Settings</h1>
  <div class="card"><b>Budget period</b><div class="small mute">Your budget month starts on this day. Use your pay day (e.g. 25th) for pay-cycle budgeting.</div>
    <label for="startDay">Period starts on the</label><select id="startDay">${startOpts}</select></div>
  ${syncPanel()}
  <div class="card"><b>Accounts</b><div class="small mute" style="margin-bottom:6px">Use the arrows to set the account order used throughout the app. Configure debt accounts with their signed balance and allowed debt; transactions and transfers update balances automatically.</div>${S.accounts.map((a, i) => {
    const cfg = S.accountSettings[a] || {}, bal = accountBalance(a), limit = Number(cfg.allowedDebt) || 0, debt = Math.max(0, -bal), over = cfg.isDebt && debt > limit;
    const details = cfg.isDebt ? `<div class="small ${over ? 'neg' : 'mute'}">Balance ${money(bal)} · Allowed debt ${money(limit)}${over ? ` · ${money(debt - limit)} over limit` : ''}</div>` : cfg.asOf ? `<div class="small mute">Cash balance ${money(bal)}</div>` : '<div class="small mute">Cash balance not set</div>';
    return `<div class="account-setting"><div class="account-order"><button class="account-order-btn" data-action="move-account" data-index="${i}" data-direction="up" aria-label="Move ${esc(a)} up" ${i === 0 ? 'disabled' : ''}>↑</button><button class="account-order-btn" data-action="move-account" data-index="${i}" data-direction="down" aria-label="Move ${esc(a)} down" ${i === S.accounts.length - 1 ? 'disabled' : ''}>↓</button></div><div class="grow"><b>${esc(a)}</b>${details}</div><a class="btn sm ghost" href="?tab=accounts&amp;account=${encodeURIComponent(a)}" data-action="view-account" data-account="${esc(a)}">Activity</a><button class="btn sm ghost" data-action="configure-account" data-index="${i}">Configure</button></div>`;
  }).join('')}
    <button class="btn ghost" data-action="add-account">Add account</button></div>
  <div class="card"><b>Categories</b><div class="small mute" style="margin-bottom:6px">Tap a group to rename it, add or remove categories.</div>${groups}
    <button class="btn ghost" data-action="add-group">Add group</button></div>
  <div class="card"><b>Data</b><div class="small mute">Everything is stored only in this browser. Export a backup regularly: this data is personal information, so keep backups somewhere secure. Clearing transactions, deleting all data or restoring a backup first downloads a safety copy.</div>
    <div class="btns"><button class="btn ghost" data-action="export-json">Backup (JSON)</button><button class="btn ghost" data-action="import-json">Restore</button></div>
    <div class="btns"><button class="btn ghost" data-action="export-csv">Export CSV</button><button class="btn ghost" data-action="import-csv">Import bank CSV</button></div>
    <button class="btn ghost" data-action="demo">Load sample data</button>
    <button class="btn danger" data-action="clear-transactions">Clear transactions and totals</button>
    <div class="small mute">Keeps budgets, accounts, opening balances and debt limits. A full JSON safety backup downloads first.</div>
    <button class="btn danger" data-action="wipe">Delete all data</button></div>
  <div class="small mute" style="text-align:center">App version 14 · Amounts in ZAR. Record amounts as they appear on your statements (VAT-inclusive).</div>`;
}

const views = { budget: budgetView, tx: txView, accounts: accountsView, calendar: calendarView, 'debit-orders': debitOrdersView, reports: reportsView, settings: settingsView };
function render() {
  app.innerHTML = views[ui.tab]();
  document.querySelectorAll('#nav [data-tab]').forEach(b => b.classList.toggle('on', b.dataset.tab === ui.tab));
  $('#fab').style.display = ['settings', 'debit-orders', 'calendar'].includes(ui.tab) ? 'none' : '';
  const undo = $('#undo-amount');
  if (undo) { undo.disabled = !S.amountUndo.length; undo.textContent = `Undo${S.amountUndo.length ? ` · ${S.amountUndo.length}` : ''}`; }
}

/* ============ Modal ============ */
const modal = $('#modal');
function openModal(html) { modal.innerHTML = `<div class="sheet">${html}</div>`; modal.classList.add('open'); const f = modal.querySelector('input:not([type=radio]),select'); if (f && !matchMedia('(pointer:coarse)').matches) f.focus(); }
function closeModal() { modal.classList.remove('open'); modal.innerHTML = ''; }
modal.addEventListener('click', e => { if (e.target === modal) closeModal(); });
document.addEventListener('keydown', e => { if (e.key === 'Escape') closeModal(); });

function catOptions(type, sel) {
  return S.groups.filter(g => g.type === type).map(g =>
    `<optgroup label="${esc(g.name)}">${groupCats(g).map(c => `<option value="${c.id}" ${c.id === sel ? 'selected' : ''}>${esc(c.name)}</option>`).join('')}</optgroup>`).join('');
}
function subgroupOptions(catId, selected) {
  return `<option value="">No subgroup</option>${catSubgroups(catId).map(s => `<option value="${esc(s.id)}" ${s.id === selected ? 'selected' : ''}>${esc(s.name)}</option>`).join('')}`;
}
function debitOrderForm(id, startDate, sourceTx = null) {
  const o = id ? S.debitOrders.find(x => x.id === id) : null;
  const cats = S.cats.filter(c => typeOf(c.id) === 'expense');
  const selectedCat = o && cat(o.cat) ? o.cat : sourceTx && cat(sourceTx.cat) ? sourceTx.cat : cats[0]?.id || '';
  const accounts = accountNames(), defaultStart = startDate || (o && o.startDate) || (sourceTx && sourceTx.date) || period(0).s;
  const sourceTransactionId = sourceTx ? sourceTx.id : o && o.sourceTransactionId;
  openModal(`<h3>${o ? 'Edit' : 'Add'} debit order</h3><form data-form="debit-order" data-id="${o ? esc(o.id) : ''}">
    ${sourceTransactionId ? `<input type="hidden" name="sourceTransactionId" value="${esc(sourceTransactionId)}">` : ''}
    <label for="do-name">Name</label><input id="do-name" name="name" required maxlength="60" value="${esc(o ? o.name : sourceTx && sourceTx.note || '')}" placeholder="e.g. Fibre">
    <label for="do-start">Start date (dd/mm/yyyy)</label>${dateControl('do-start', 'startDate', defaultStart, true)}
    <label for="do-end">End date (optional, dd/mm/yyyy)</label>${dateControl('do-end', 'endDate', o && o.endDate || '')}<div class="small mute">Leave the end date blank if this debit order continues indefinitely.</div>
    <label for="do-day">Monthly run day</label><input id="do-day" name="day" type="number" min="1" max="31" step="1" required value="${o ? Number(o.day) : Number(defaultStart.slice(-2))}" placeholder="1–31">
    <label for="do-amount">Amount (R)</label><input id="do-amount" name="amount" type="number" min="0.01" step="0.01" required value="${o ? Number(o.amount) : sourceTx ? Number(sourceTx.amount) : ''}">
    <label for="do-account">From account</label><select id="do-account" name="acct" required><option value="" disabled ${!(o && o.acct) && !(sourceTx && sourceTx.acct) ? 'selected' : ''}>Choose account</option>${accounts.map(a => `<option value="${esc(a)}" ${(o && o.acct === a) || (!o && sourceTx && sourceTx.acct === a) ? 'selected' : ''}>${esc(a)}</option>`).join('')}</select>
    <label for="do-cat">Budget category</label><select id="do-cat" name="cat" required>${cats.map(c => `<option value="${esc(c.id)}" ${c.id === selectedCat ? 'selected' : ''}>${esc(grp(c.groupId)?.name || '')} · ${esc(c.name)}</option>`).join('')}</select>
    <label for="do-subgroup">Subgroup (optional)</label><select id="do-subgroup" name="subgroupId">${subgroupOptions(selectedCat, o && o.subgroupId || sourceTx && sourceTx.subgroupId)}</select>
    ${sourceTx ? '<div class="small mute">This repeats monthly from the transaction date. It creates a planned item only; future transactions are not added to your account automatically.</div>' : ''}
    <button class="btn" type="submit">${o ? 'Save changes' : 'Add debit order'}</button><button class="btn ghost" type="button" data-action="close">Cancel</button></form>`);
  $('#do-cat').addEventListener('change', e => { $('#do-subgroup').innerHTML = subgroupOptions(e.target.value, null); });
}
function simBox(t) {
  if (!t) return '';
  const n = similarTx(t).length; if (!n) return '';
  const first = ['c_uncategorised', 'c_other_income'].includes(t.cat);
  return `<label style="display:flex;gap:10px;align-items:center;color:var(--ink);font-size:14px;margin-top:14px"><input type="checkbox" name="applyall" style="width:auto" ${first ? 'checked' : ''}> Also apply to ${n} other similar transaction${n === 1 ? '' : 's'} (all periods)</label>`;
}
function txForm(id, defaultDate) {
  const t = id ? S.tx.find(x => x.id === id) : null;
  const type = t ? (['income', 'transfer'].includes(typeOf(t.cat)) ? typeOf(t.cat) : 'expense') : 'expense';
  const canSchedule = !!(t && type === 'expense' && dirOf(t) === 'out');
  const linkedOrder = canSchedule && S.debitOrders.find(o => o.sourceTransactionId === t.id);
  const types = [['expense', 'Expense'], ['income', 'Income'], ['transfer', 'Transfer']];
  const defDate = t ? t.date : defaultDate || (() => { const p = period(ui.off); const td = today(); return iso(ui.off === 0 ? td : p.sd); })();
  const accountOpts = [`<option value="" ${!t || !t.acct ? 'selected' : ''} disabled>Choose account</option>`, ...accountNames().map(a => `<option value="${esc(a)}" ${t && t.acct === a ? 'selected' : ''}>${esc(a)}</option>`)].join('');
  openModal(`${t ? '<button class="detail-back" type="button" data-action="close">← Back to transactions</button>' : ''}<h3>${t ? 'Edit' : 'Add'} transaction</h3><form data-form="tx" data-id="${t ? t.id : ''}">
    <div class="seg" style="width:100%">${types.map(([value, label]) => `<label style="flex:1;margin:0"><input type="radio" name="type" value="${value}" ${type === value ? 'checked' : ''} hidden><span class="segb">${label}</span></label>`).join('')}</div>
    <label for="f-amt">Amount (R)</label><input id="f-amt" name="amount" type="number" inputmode="decimal" step="0.01" min="0.01" required value="${t ? t.amount : ''}">
    <label for="f-date">Date (dd/mm/yyyy)</label>${dateControl('f-date', 'date', t ? t.date : defDate, true)}
    <label for="f-acct">Account</label><select id="f-acct" name="acct" required>${accountOpts}</select><div class="small mute">Choose where the money was spent or received; this account’s balance will update.</div>
    <label for="f-cat">Category</label><select id="f-cat" name="cat">${catOptions(type, t ? t.cat : null)}</select>
    <label for="f-subgroup">Subgroup (optional)</label><select id="f-subgroup" name="subgroupId">${subgroupOptions(t ? t.cat : '', t && t.subgroupId)}</select>
    <label for="f-note">Description</label><input id="f-note" name="note" type="text" maxlength="120" value="${esc(t ? t.note : '')}">
    ${simBox(t)}
    <label style="display:flex;gap:10px;align-items:center;color:var(--ink);font-size:14px;margin-top:14px"><input type="checkbox" name="refund" style="width:auto" ${t && isRefund(t) ? 'checked' : ''}> Refund / money back (reduces spending)</label>
    <button class="btn" type="submit">Save</button>
    ${canSchedule ? `<button class="btn ghost" type="button" data-action="create-order-from-tx" data-id="${esc(t.id)}">${linkedOrder ? 'Edit scheduled order' : 'Create debit / scheduled order'}</button>` : ''}
    ${t ? '<button class="btn danger" type="button" data-action="del-tx" data-id="' + t.id + '">Delete</button>' : ''}
    <button class="btn ghost" type="button" data-action="close">Cancel</button></form>`);
  styleSeg();
}
function styleSeg() {
  const apply = () => modal.querySelectorAll('.segb').forEach(s => { const on = s.previousElementSibling.checked; s.style.cssText = `display:block;text-align:center;padding:8px;border-radius:99px;cursor:pointer;color:${on ? 'var(--ink)' : 'var(--mute)'};background:${on ? 'var(--card)' : 'transparent'};box-shadow:${on ? '0 1px 2px rgba(0,0,0,.12)' : 'none'}`; });
  apply(); modal.querySelectorAll('input[name=type]').forEach(r => r.addEventListener('change', () => { apply(); $('#f-cat').innerHTML = catOptions(r.value, null); $('#f-subgroup').innerHTML = subgroupOptions('', null); }));
  $('#f-cat').addEventListener('change', e => { $('#f-subgroup').innerHTML = subgroupOptions(e.target.value, null); });
}

function addMenu() {
  openModal(`<h3>Add to your budget</h3>
    <button class="btn" data-action="add-normal-tx">Income or expense</button>
    <button class="btn ghost" data-action="add-transfer">Transfer between accounts</button>
    <div class="small mute" style="margin-top:10px">Transfers are recorded on both accounts and excluded from income and spending.</div>
    <button class="btn ghost" data-action="close">Cancel</button>`);
}
function transferForm(id, defaultDate) {
  const t = id ? S.tx.find(x => x.id === id) : null;
  const peer = t && t.link ? S.tx.find(x => x.id === t.link) : null;
  const outgoing = t && peer ? (dirOf(t) === 'out' ? t : peer) : null;
  const incoming = t && peer ? (dirOf(t) === 'in' ? t : peer) : null;
  const accounts = accountNames();
  const date = t ? t.date : defaultDate || iso(today());
  const from = outgoing ? outgoing.acct : accounts[0] || '';
  const to = incoming ? incoming.acct : accounts.find(a => a !== from) || '';
  const opts = selected => accounts.map(a => `<option value="${esc(a)}" ${a === selected ? 'selected' : ''}>${esc(a)}</option>`).join('');
  openModal(`${t ? '<button class="detail-back" type="button" data-action="close">← Back to transactions</button>' : ''}<h3>${t ? 'Edit' : 'Add'} account transfer</h3>
    <form data-form="transfer" data-id="${t ? esc(t.id) : ''}">
      <label for="x-from">From account</label><select id="x-from" name="from" required>${opts(from)}</select>
      <label for="x-to">To account</label><select id="x-to" name="to" required>${opts(to)}</select>
      <label for="x-amt">Amount (R)</label><input id="x-amt" name="amount" type="number" inputmode="decimal" step="0.01" min="0.01" required value="${t ? t.amount : ''}">
      <label for="x-date">Date (dd/mm/yyyy)</label>${dateControl('x-date', 'date', date, true)}
      <label for="x-note">Note (optional)</label><input id="x-note" name="note" maxlength="80" placeholder="e.g. Move money to savings" value="">
      <div class="small mute" style="margin-top:8px">Choose the source and destination accounts. Add or rename accounts in Settings. Both sides are linked automatically.</div>
      <button class="btn" type="submit">${t ? 'Save transfer' : 'Record transfer'}</button>
      ${t ? `<button class="btn danger" type="button" data-action="del-tx" data-id="${esc(t.id)}">Delete transfer pair</button>` : ''}
      <button class="btn ghost" type="button" data-action="close">Cancel</button>
    </form>`);
}

/* ============ Actions ============ */
const actions = {
  back() { if (history.state && history.state.budgetApp && Number(history.state.appDepth) > 0) history.back(); else navigateTab('budget'); },
  'available-breakdown'() { availableBreakdown(); },
  'available-account'(el) { closeModal(); ui.selectedAccount = el.dataset.account; navigateTab('accounts', { q: '', resetScroll: true }); },
  prev() { shiftPeriod(-1); render(); }, next() { shiftPeriod(1); render(); }, now() { resetPeriod(); render(); },
  'show-date-picker'(el) {
    const picker = document.getElementById(`${el.dataset.target}-picker`);
    if (!picker) return;
    try { if (picker.showPicker) picker.showPicker(); else picker.click(); } catch (e) { picker.click(); }
  },
  'custom-date'() {
    const p = period(ui.off), start = ui.dateRange?.start || p.s, end = ui.dateRange?.end || p.e;
    openModal(`<h3>Choose date range</h3><form data-form="date-range"><label for="range-start">From (dd/mm/yyyy)</label>${dateControl('range-start', 'start', start, true)}<label for="range-end">To (dd/mm/yyyy)</label>${dateControl('range-end', 'end', end, true)}<div class="small mute">The selected range filters budget totals, transactions and reports. Previous/next shifts both dates by a month.</div><button class="btn" type="submit">Show date range</button><button class="btn ghost" type="button" data-action="close">Cancel</button></form>`);
  },
  'calendar-add'(el) { openCalendarActions(el.dataset.date); },
  'calendar-add-tx'(el) { const date = el.dataset.date; closeModal(); txForm(null, date); },
  'calendar-add-transfer'(el) { const date = el.dataset.date; closeModal(); transferForm(null, date); },
  'calendar-add-debit-order'(el) { const date = el.dataset.date; closeModal(); debitOrderForm(null, date); },
  'calendar-prev'() { const m = parseIso(ui.calendarMonth); ui.calendarMonth = iso(new Date(m.getFullYear(), m.getMonth() - 1, 1)); render(); },
  'calendar-next'() { const m = parseIso(ui.calendarMonth); ui.calendarMonth = iso(new Date(m.getFullYear(), m.getMonth() + 1, 1)); render(); },
  'calendar-today'() { const t = today(); ui.calendarMonth = iso(new Date(t.getFullYear(), t.getMonth(), 1)); render(); },
  close: closeModal,
  range(el) { ui.range = +el.dataset.n; render(); },
  toggle(el) { const id = el.dataset.id; ui.open.has(id) ? ui.open.delete(id) : ui.open.add(id); el.closest('.group').classList.toggle('open'); },
  'toggle-subgroups'(el) {
    const id = el.dataset.id, list = el.nextElementSibling, expanded = !ui.openSubgroups.has(id);
    if (expanded) ui.openSubgroups.add(id); else ui.openSubgroups.delete(id);
    el.setAttribute('aria-expanded', String(expanded)); el.classList.toggle('expanded', expanded);
    if (list) list.classList.toggle('expanded', expanded);
  },
  'add-tx'() { addMenu(); },
  'undo-amount'() { undoAmountChange(); },
  'add-normal-tx'() { txForm(); },
  'add-transfer'() { transferForm(); },
  'add-account'() { const name = prompt('New account name'); if (!name || !name.trim()) return; const n = name.trim().slice(0, 60); if (S.accounts.some(a => a.toLowerCase() === n.toLowerCase())) return alert('That account already exists.'); S.accounts.push(n); save(); render(); },
  'move-account'(el) { const i = Number(el.dataset.index), j = i + (el.dataset.direction === 'up' ? -1 : 1); if (i < 0 || j < 0 || i >= S.accounts.length || j >= S.accounts.length) return; [S.accounts[i], S.accounts[j]] = [S.accounts[j], S.accounts[i]]; save(); render(); },
  'configure-account'(el) { const i = +el.dataset.index, name = el.dataset.account || S.accounts[i]; if (!name) return; const cfg = S.accountSettings[name] || {}; openModal(`<h3>Configure account</h3><form data-form="account" data-name="${esc(name)}">
    <label for="account-name">Account name</label><input id="account-name" name="name" maxlength="60" required value="${esc(name)}">
    <label style="display:flex;gap:10px;align-items:center;color:var(--ink);font-size:14px"><input type="checkbox" name="isDebt" style="width:auto" ${cfg.isDebt ? 'checked' : ''}> Track this as a debt account</label>
    <label for="opening-balance">${cfg.asOf ? 'Current balance' : 'Opening balance'} (negative for debt)</label><input id="opening-balance" name="openingBalance" type="number" step="0.01" value="${Number(cfg.openingBalance) || 0}" placeholder="e.g. -25000">
    <label for="opening-date">Balance is as at end of (dd/mm/yyyy)</label>${dateControl('opening-date', 'asOf', cfg.asOf || iso(today()))}
    <label for="allowed-debt">Allowed debt limit (R)</label><input id="allowed-debt" name="allowedDebt" type="number" min="0" step="0.01" value="${cfg.isDebt ? (Number.isFinite(Number(cfg.allowedDebt)) ? Number(cfg.allowedDebt) : 0) : ''}" placeholder="e.g. 50000">
    <div class="small mute">This is the closing balance for the selected date. Transactions dated after it update the balance; transactions on that date are already included in this amount. For debt accounts, keep the balance negative; the allowed debt limit is separate.</div>
    <button class="btn" type="submit">Save account</button><button class="btn ghost" type="button" data-action="close">Cancel</button></form>`); },
  'view-account'(el) { ui.selectedAccount = el.dataset.account; navigateTab('accounts', { q: '', resetScroll: true }); },
  'add-debit-order'() { debitOrderForm(); },
  'edit-debit-order'(el) { debitOrderForm(el.dataset.id); },
  'delete-debit-order'(el) { const o = S.debitOrders.find(x => x.id === el.dataset.id); if (o && confirm(`Delete debit order “${o.name}”?`)) { S.debitOrders = S.debitOrders.filter(x => x.id !== o.id); save(); render(); } },
  'sync-now'() { checkCloud(); },
  'sync-signout'() { if (cloudClient) cloudClient.auth.signOut(); },
  'use-cloud-copy'() { if (cloudConflict) applyCloudRow(cloudConflict); else if (pendingInitialCloud) applyCloudRow(pendingInitialCloud); },
  'replace-cloud-copy'() { const row = cloudConflict || pendingInitialCloud; if (!row) return; cloudVersion = Number(row.revision); cloudConflict = pendingInitialCloud = null; cloudDirty = true; cloudMessage = 'Saving this device to the cloud…'; uploadCloud(); render(); },
  'edit-tx'(el) { const t = S.tx.find(x => x.id === el.dataset.id); if (t && t.link && S.tx.some(x => x.id === t.link)) transferForm(t.id); else txForm(el.dataset.id); },
  'create-order-from-tx'(el) {
    const t = S.tx.find(x => x.id === el.dataset.id);
    if (!t || typeOf(t.cat) !== 'expense' || dirOf(t) !== 'out') return toast('Only outgoing expense transactions can become debit orders.');
    const existing = S.debitOrders.find(o => o.sourceTransactionId === t.id);
    if (existing) debitOrderForm(existing.id);
    else debitOrderForm(null, t.date, t);
  },
  'del-tx'(el) { const t = S.tx.find(x => x.id === el.dataset.id), linked = t && t.link; if (confirm(linked ? 'Delete both sides of this linked transfer?' : 'Delete this transaction?')) { S.tx = S.tx.filter(x => x.id !== el.dataset.id && (!linked || x.id !== linked)); save(); closeModal(); render(); } },
  'cat-tx'(el) { navigateTab('tx', { fcat: el.dataset.id, q: '', resetScroll: true }); },
  'clear-fcat'() { ui.fcat = null; render(); },
  'clear-account-filter'() { ui.accountFilter = null; render(); },
  'cancel-import-review'() { pendingImportReview = null; closeModal(); },
  'edit-budget'(el) {
    const c = cat(el.dataset.id);
    const p = period(ui.off);
    const editPeriod = ui.dateRange ? budgetCycleRange(parseIso(p.s)) : p;
    const editAmount = Math.max(budgetFor(c, editPeriod), scheduledBudget(c, editPeriod));
    openModal(`<h3>${esc(c.name)}</h3><form data-form="budget" data-id="${c.id}" data-period-start="${editPeriod.s}"><label for="f-b">Budget per period (R)</label>
      <input id="f-b" name="budget" type="number" inputmode="decimal" step="0.01" min="0" value="${editAmount || ''}" placeholder="0.00">
      <div class="small mute" style="margin-top:6px">${ui.dateRange ? `Budget cycle ${dLong(parseIso(editPeriod.s))}–${dLong(parseIso(editPeriod.e))}; the display is prorated across your selected dates.` : `Selected period: ${esc(p.label)}.`}${scheduledBudget(c, editPeriod) ? ' Includes scheduled debit orders.' : ''}</div>
      <fieldset class="budget-scope"><legend>Apply this budget to</legend>
        <label><input type="radio" name="scope" value="past"> Previous periods too (retrospective)</label>
        <label><input type="radio" name="scope" value="period" checked> Only this period</label>
        <label><input type="radio" name="scope" value="future"> This period and coming periods</label>
        <label><input type="radio" name="scope" value="all"> All periods</label>
      </fieldset>
      <div class="small mute" style="margin-top:6px">Use “Only this period” for a one-off change, such as a double debit.</div>
      <button class="btn" type="submit">Save</button><button class="btn ghost" type="button" data-action="close">Cancel</button></form>`);
  },
  'edit-subgroup-budget'(el) {
    const s = S.subgroups.find(x => x.id === el.dataset.id); if (!s) return;
    const c = cat(s.catId), p = period(ui.off);
    const editPeriod = ui.dateRange ? budgetCycleRange(parseIso(p.s)) : p;
    const editAmount = Math.max(budgetFor(s, editPeriod), scheduledBudget(s, editPeriod));
    openModal(`<h3>${esc(s.name)} budget</h3><div class="small mute">Subcategory of ${esc(c ? c.name : 'category')}. Actual spending also counts towards the parent category.</div>
      <form data-form="subgroup-budget" data-id="${esc(s.id)}" data-period-start="${editPeriod.s}"><label for="f-sub-b">Budget per period (R)</label>
      <input id="f-sub-b" name="budget" type="number" inputmode="decimal" step="0.01" min="0" value="${editAmount || ''}" placeholder="0.00">
      <div class="small mute" style="margin-top:6px">${ui.dateRange ? `Budget cycle ${dLong(parseIso(editPeriod.s))}–${dLong(parseIso(editPeriod.e))}; the display is prorated across your selected dates.` : `Selected period: ${esc(p.label)}.`}${scheduledBudget(s, editPeriod) ? ' Includes scheduled debit orders.' : ''}</div>
      <fieldset class="budget-scope"><legend>Apply this budget to</legend>
        <label><input type="radio" name="scope" value="past"> Previous periods too (retrospective)</label>
        <label><input type="radio" name="scope" value="period" checked> Only this period</label>
        <label><input type="radio" name="scope" value="future"> This period and coming periods</label>
        <label><input type="radio" name="scope" value="all"> All periods</label>
      </fieldset>
      <button class="btn" type="submit">Save</button><button class="btn ghost" type="button" data-action="close">Cancel</button></form>`);
  },
  'add-group'() {
    openModal(`<h3>Add group</h3><form data-form="group" data-id=""><label for="g-n">Name</label><input id="g-n" name="name" required maxlength="40">
      <label for="g-t">Type</label><select id="g-t" name="type"><option value="expense">Spending</option><option value="income">Income</option><option value="savings">Savings &amp; investments</option></select>
      <button class="btn" type="submit">Add</button><button class="btn ghost" type="button" data-action="close">Cancel</button></form>`);
  },
  'edit-group'(el) {
    const g = grp(el.dataset.id);
    const cats = groupCats(g).map(c => `<div class="list-btn category-manage-row"><b>${esc(c.name)}</b><span><button class="small" data-action="manage-subgroups" data-id="${c.id}" style="color:var(--green-d)">Subgroups (${catSubgroups(c.id).length})</button> &nbsp; <button class="small" data-action="rename-cat" data-id="${c.id}" style="color:var(--green-d)">Rename</button> &nbsp; <button class="small neg" data-action="del-cat" data-id="${c.id}">Delete</button></span></div>`).join('');
    openModal(`<h3>${esc(g.name)}</h3><form data-form="group" data-id="${g.id}"><label for="g-n">Group name</label><input id="g-n" name="name" required maxlength="40" value="${esc(g.name)}"><button class="btn" type="submit">Save name</button></form>
      <h2 style="font-size:16px">Categories</h2>${cats}
      <form data-form="newcat" data-id="${g.id}" class="row" style="margin-top:12px"><input name="name" placeholder="New category" required maxlength="40"><button class="btn sm" type="submit">Add</button></form>
      <button class="btn danger" data-action="del-group" data-id="${g.id}">Delete group</button><button class="btn ghost" data-action="close">Close</button>`);
  },
  'manage-subgroups'(el) {
    const c = cat(el.dataset.id); if (!c) return;
    const rows = catSubgroups(c.id).map(s => `<div class="list-btn"><span>${esc(s.name)}</span><span><button class="small" data-action="rename-subgroup" data-id="${esc(s.id)}" style="color:var(--green-d)">Rename</button> &nbsp; <button class="small neg" data-action="delete-subgroup" data-id="${esc(s.id)}">Delete</button></span></div>`).join('');
    openModal(`<h3>${esc(c.name)} subgroups</h3><div class="small mute">Subgroups organise transactions under this category; their spending counts towards the parent category budget.</div>${rows || '<div class="small mute" style="margin-top:12px">No subgroups yet.</div>'}<form data-form="newsubgroup" data-id="${esc(c.id)}" class="row" style="margin-top:12px"><input name="name" placeholder="New subgroup" required maxlength="40"><button class="btn sm" type="submit">Add</button></form><button class="btn ghost" data-action="close">Done</button>`);
  },
  'rename-subgroup'(el) { const s = S.subgroups.find(x => x.id === el.dataset.id), n = s && prompt('Rename subgroup', s.name); if (s && n && n.trim()) { s.name = n.trim().slice(0, 40); save(); actions['manage-subgroups']({ dataset: { id: s.catId } }); } },
  'delete-subgroup'(el) { const s = S.subgroups.find(x => x.id === el.dataset.id); if (s && confirm(`Delete subgroup “${s.name}”? Transactions and debit orders will remain in the parent category.`)) { S.tx.forEach(t => { if (t.subgroupId === s.id) delete t.subgroupId; }); S.debitOrders.forEach(o => { if (o.subgroupId === s.id) delete o.subgroupId; }); S.subgroups = S.subgroups.filter(x => x.id !== s.id); save(); actions['manage-subgroups']({ dataset: { id: s.catId } }); } },
  'rename-cat'(el) { const c = cat(el.dataset.id), n = prompt('Rename category', c.name); if (n && n.trim()) { c.name = n.trim(); save(); actions['edit-group']({ dataset: { id: c.groupId } }); render(); } },
  'del-cat'(el) {
    const c = cat(el.dataset.id), used = S.tx.filter(t => t.cat === c.id).length, linkedOrders = S.debitOrders.filter(o => o.cat === c.id).length;
    if (used || linkedOrders) {
      const u = typeOf(c.id) === 'income' ? 'c_other_income' : 'c_uncategorised';
      if (u === c.id || !cat(u)) return alert('This category holds transactions and is the fallback category, so it cannot be deleted.');
      if (!confirm(`${used} transaction(s) and ${linkedOrders} debit order(s) use "${c.name}". They will move to ${cat(u).name}. Continue?`)) return;
      S.tx.forEach(t => { if (t.cat === c.id) { t.cat = u; delete t.subgroupId; } });
      S.debitOrders.forEach(o => { if (o.cat === c.id) { o.cat = u; delete o.subgroupId; } });
    } else if (!confirm(`Delete "${c.name}"?`)) return;
    S.subgroups = S.subgroups.filter(s => s.catId !== c.id);
    S.cats = S.cats.filter(x => x.id !== c.id); for (const k in S.rules) if (S.rules[k] === c.id) delete S.rules[k];
    save(); actions['edit-group']({ dataset: { id: c.groupId } }); render();
  },
  'del-group'(el) {
    const g = grp(el.dataset.id);
    if (S.cats.some(c => c.groupId === g.id && S.tx.some(t => t.cat === c.id))) return alert('This group has transactions. Move or delete them first, or delete its categories one by one.');
    if (S.cats.some(c => c.groupId === g.id && S.debitOrders.some(o => o.cat === c.id))) return alert('This group has debit orders linked to it. Move or delete those debit orders first.');
    if (!confirm(`Delete group "${g.name}" and its categories?`)) return;
    const catIds = new Set(S.cats.filter(c => c.groupId === g.id).map(c => c.id));
    S.subgroups = S.subgroups.filter(s => !catIds.has(s.catId));
    S.cats = S.cats.filter(c => c.groupId !== g.id); S.groups = S.groups.filter(x => x.id !== g.id); save(); closeModal(); render();
  },
  demo() { if (S.tx.length && !confirm('Add sample transactions to your existing data?')) return; demoData(); save(); ui.tab = 'budget'; resetPeriod(); closeModal(); render(); },
  'clear-transactions'() { if (!S.tx.length) return toast('There are no transactions to clear'); if (confirm('Clear all transactions and transaction totals? A JSON safety backup will download first. Account balances, opening amounts, debt limits and budgets will be kept.')) { download(`budget-safety-before-clear-${iso(today())}.json`, JSON.stringify(S, null, 2), 'application/json'); S.tx = []; save(); resetPeriod(); ui.q = ''; ui.fcat = null; ui.accountFilter = null; render(); toast('Safety backup downloaded; transactions cleared'); } },
  wipe() { if (confirm('Delete ALL data in this browser? A JSON safety backup will download first.') && confirm('Really delete everything?')) { download(`budget-safety-before-delete-${iso(today())}.json`, JSON.stringify(S, null, 2), 'application/json'); S = defaults(); save(); resetPeriod(); render(); } },
  'export-json'() { download(`budget-backup-${iso(today())}.json`, JSON.stringify(S, null, 2), 'application/json'); },
  'export-csv'() {
    const rows = [['Date', 'Type', 'Group', 'Category', 'Subgroup', 'Description', 'Amount']].concat(S.tx.slice().sort((a, b) => a.date.localeCompare(b.date)).map(t => { const c = cat(t.cat), g = c && grp(c.groupId), s = S.subgroups.find(x => x.id === t.subgroupId && x.catId === t.cat); return [t.date, g ? g.type : '', g ? g.name : '', c ? c.name : '', s ? s.name : '', t.note || '', t.amount.toFixed(2)]; }));
    download(`transactions-${iso(today())}.csv`, rows.map(r => r.map(csvCell).join(',')).join('\r\n'), 'text/csv');
  },
  'import-json'() { pickFile('.json', txt => { try { const d = JSON.parse(txt); if (!BudgetCore.validBackup(d)) throw 0; if (!confirm('Replace ALL current data with this backup? A JSON safety backup of the current data will download first.')) return; download(`budget-safety-before-restore-${iso(today())}.json`, JSON.stringify(S, null, 2), 'application/json'); S = ensureAppCollections(d); S.rules = S.rules || {}; ensureAccounts(S); if (!S.seeded) S.seeded = GROUP_DEFS.flatMap(g => g[4]).map(slug).filter(id => !ADDED.includes(id)); seedMissing(S); save(); render(); } catch (e) { alert('That file is not a valid backup. It must contain valid transactions, categories and groups.'); } }); },
  'import-csv'() { pickFiles('.csv,text/csv', importFiles); },
};

function csvCell(v) { v = String(v); if (/^[=+\-@]/.test(v)) v = "'" + v; return /[",\r\n]/.test(v) ? '"' + v.replace(/"/g, '""') + '"' : v; }
function download(name, text, type) { const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([text], { type })); a.download = name; document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 1000); }
function pickFile(accept, cb) { const f = $('#file'); f.accept = accept; f.multiple = false; f.value = ''; f.onchange = () => { const file = f.files[0]; if (!file) return; const r = new FileReader(); r.onload = () => cb(String(r.result)); r.readAsText(file); }; f.click(); }
function pickFiles(accept, cb) {
  const f = $('#file'); f.accept = accept; f.multiple = true; f.value = '';
  f.onchange = () => { const files = [...f.files]; if (!files.length) return;
    Promise.all(files.map(file => new Promise(res => { const r = new FileReader(); r.onload = () => res({ name: file.name, text: String(r.result) }); r.onerror = () => res({ name: file.name, text: '' }); r.readAsText(file); }))).then(cb); };
  f.click();
}

/* ---- bank CSV import ---- */
function parseCsv(text) {
  const rows = []; let row = [], cur = '', q = false;
  text = text.replace(/^﻿/, '');
  const delim = (text.split('\n')[0].match(/;/g) || []).length > (text.split('\n')[0].match(/,/g) || []).length ? ';' : ',';
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (q) { if (ch === '"') { if (text[i + 1] === '"') { cur += '"'; i++; } else q = false; } else cur += ch; }
    else if (ch === '"') q = true;
    else if (ch === delim) { row.push(cur); cur = ''; }
    else if (ch === '\n' || ch === '\r') { if (ch === '\r' && text[i + 1] === '\n') i++; row.push(cur); cur = ''; if (row.some(c => c.trim())) rows.push(row); row = []; }
    else cur += ch;
  }
  row.push(cur); if (row.some(c => c.trim())) rows.push(row);
  return rows;
}
const parseAmt = s => { s = String(s || '').replace(/[R\s ]/gi, ''); if (!s) return NaN; if (/,\d{1,2}$/.test(s) && !/\./.test(s)) s = s.replace(',', '.'); else s = s.replace(/,/g, ''); if (/^\(.*\)$/.test(s)) s = '-' + s.slice(1, -1); return parseFloat(s); };
function parseDate(s) {
  s = String(s || '').trim(); let m;
  if ((m = s.match(/^(\d{4})[-\/](\d{1,2})[-\/](\d{1,2})/))) return `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}`;
  if ((m = s.match(/^(\d{1,2})[-\/](\d{1,2})[-\/](\d{4})/))) return `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`;
  if (/^\d{8}$/.test(s)) return `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6)}`;
  if ((m = s.match(/^(\d{1,2})[-\s]?([A-Za-z]{3})[a-z]*[-\s]?(\d{4})$/))) { const mi = MON.findIndex(x => x.toLowerCase() === m[2].toLowerCase()); if (mi >= 0) return `${m[3]}-${String(mi + 1).padStart(2, '0')}-${m[1].padStart(2, '0')}`; }
  return null;
}
const norm = s => String(s || '').toLowerCase().replace(/[0-9]+/g, '').replace(/[^a-z ]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 40);
// Remove card / account / phone numbers so they are never stored in the app.
const cleanNote = s => String(s || '').replace(/\+?\d[\d*]{5,}/g, ' ').replace(/\s+/g, ' ').replace(/[-+\s]+$/, '').trim().slice(0, 120);
const cleanAccount = s => String(s || '').trim().replace(/\d{5,}/g, n => `••${n.slice(-4)}`).replace(/\s+/g, ' ').slice(0, 60);

/* Built-in keyword rules (South African banking descriptions). First match wins; your own corrections
 * (learned rules) always take priority. Optional 3rd item limits a rule to money 'in' or 'out'. */
const KEYWORD_RULES = [
  [/payment - thank you|debicheck|internet banking trans|^g3 /i, 'Transfers', 'in'],
  [/unp\s*$|unpaid|declined|no funds alert|instant payment fee|payment fee|withdrawal fee|ssd withdrawal|sms notification|vat on fee|cross border|card fee|bank fee|authentication fee|approval fee|limit exceeded fee|^pi\b/i, 'Transaction fees'],
  [/facility fee|maintenance fee|monthly (account )?fee|service fee/i, 'Monthly account fees'],
  [/^interest\b|interest \d{2}\/\d{2}|overdraft interest|finance charge/i, 'Finance charges'],
  [/salary|wages|payroll|innate tech/i, 'Salaries & Wages'],
  [/loan repay|loan instal|lening terug|terugbetaling lening/i, 'Loan repayments', 'out'],
  [/loan|lening|finchoice/i, 'Loan proceeds', 'in'],
  [/wesbank|vehicle finance|mfc|mercedes-benz fin|toyota fin/i, 'Vehicle finance'],
  [/nedcard|a p o payment|credit card|^cc$|discbank|^g3 |capitec card|absa card/i, 'Credit card', 'out'],
  [/pay just now|stitch bnpl|payflex|mobicred|zero pay|bnpl|store acc/i, 'Store accounts'],
  [/outsurance|santam|miway|king price|dotsure|hollard|1st for women/i, 'Vehicle insurance'],
  [/disc prem|discovery (health|life|prem)|bonitas|momentum health|medihelp|bestmed|gems|fedhealth/i, 'Medical aid'],
  [/mutual fed|old mutual|sanlam|liberty|nedic|insurance|assurance|funeral|policy/i, 'Other insurance'],
  [/\bmtn\b|vodacom|telkom mobile|cell c|\brain\b|esim/i, 'Cellphone'],
  [/fibre|afrihost|webafrica|vumatel|openserve|rsaweb|telkom adsl|cool ideas/i, 'Internet & fibre'],
  [/\brent\b|bond payment|home loan|levy/i, 'Rent / Bond'],
  [/prepaid elec|eskom|city power|municipal|water & elec|prepaid water/i, 'Electricity & water'],
  [/icloud|app store|apple\.com|netflix|disney|showmax|spotify|dstv|youtube|google (one|storage)|microsoft|adobe|openai|chatgpt|paddle\.net|subscription/i, 'Subscriptions'],
  [/parking|admyt|e-?toll|gautrain|\buber\b|\bbolt\b/i, 'Transport & e-hailing'],
  [/mcdonald|kfc|nando|steers|wimpy|restaurant|cafe|coffee|koffie|starbucks|seattle|milky lane|aroma|\bvida\b|\bmr ?d\b|uber ?eats|pizza|burger|food cour/i, 'Eating out & takeaways'],
  [/oculus|steam\b|playstation|xbox|nintendo|casino|cinema|ster-kinekor|nu metro|computicket|quicket/i, 'Entertainment'],
  [/checkers|pnp|pick n pay|woolworths food|spar\b|shoprite|food lover|ok foods|makro foods|boxer/i, 'Groceries'],
  [/\bpets?\b|\bvet\b|veterinar|furry|animal/i, 'Pets'],
  [/dischem|clicks|pharm|apteek|\bdr\b|doctor|dentist|optom|specsavers|medical|hospital|pathcare|lancet|surgery/i, 'Health & pharmacy'],
  [/engen|\bshell\b|\bbp\b|sasol|total ?energies|caltex|fuel|petrol/i, 'Fuel'],
  [/car ?wash|rtmc|dltc|licen[cs]e|tyre|midas|autozone/i, 'Vehicle running costs'],
  [/\bhair|salon|barber|beauty|\bnails\b|\bspa\b/i, 'Personal care'],
  [/takealot|amazon|temu|shein|builders|game stores|hirsch|mrph|mrpriceh|mr price home|onedayonly|qnap/i, 'Shopping'],
  [/edgars|truworths|foschini|mr price|h&m|zara|cotton on|pep\b|ackermans|woolworths/i, 'Clothing'],
  [/school|creche|tuition|varsity|university|college/i, 'School fees & education'],
  [/atm cash|cash withdrawal|atm withdrawal|\batm\b/i, 'Cash withdrawals'],
  [/nedbank - |own account|transfer (to|from)/i, 'Transfers'],
];
function suggestCat(desc, inbound) {
  // Card settlement entries are account transfers, not a second spending event.
  // Apply before learned rules so old "Credit card" corrections do not misclassify them again.
  if (/\bnedcard\b|\ba p o payment\b|\bdiscbank\s*-\s*\d+\b|\b(?:credit|card) payment\b/i.test(desc))
    return inbound ? 'c_transfers_in' : 'c_transfers_out';
  const okDir = id => {
    const k = cat(id), g = k && grp(k.groupId); if (!g) return false;
    if (g.type === 'transfer') return k.dir === (inbound ? 'in' : 'out');
    if (inbound) return g.type === 'income' || (g.type === 'expense' && !['g_debt', 'g_unc'].includes(g.id)); // expense + inbound = refund
    return g.type !== 'income';
  };
  const learned = S.rules[norm(cleanNote(desc))]; if (learned && okDir(learned)) return learned;
  for (const [re, name, only] of KEYWORD_RULES) {
    if (only && only !== (inbound ? 'in' : 'out')) continue;
    if (!re.test(desc)) continue;
    const id = name === 'Transfers' ? (inbound ? 'c_transfers_in' : 'c_transfers_out') : slug(name);
    if (okDir(id)) return id;
  }
  return inbound ? 'c_other_income' : 'c_uncategorised';
}

/* ---- statement parsing ---- */
const SKIP_ROW = /^(carried|brought) forward$|provisional statement|debit rate increased/i;
function parseStatement(text) {
  const rows = parseCsv(text); if (rows.length < 2) return { err: 'No rows found.' };
  // Nedbank exports start with "Account Number" / "Account Description" lines; keep only the last 4 digits.
  let acct = '', sourceKey = '';
  const numRow = rows.slice(0, 6).find(r => /account number/i.test(r[0])), dscRow = rows.slice(0, 6).find(r => /account description/i.test(r[0]));
  if (numRow) { sourceKey = String(numRow[1] || '').replace(/\D/g, '').slice(-4); acct = `${String(dscRow && dscRow[1] || 'Account').trim()} ••${sourceKey}`; }
  const items = []; let bad = 0, skipped = 0;
  const push = (date, raw, a, matchDates = null) => {
    if (SKIP_ROW.test(raw.trim())) { skipped++; return; }
    if (!BudgetCore.validIsoDate(date) || !isFinite(a) || a === 0) { bad++; return; }
    items.push({ date, raw: raw.trim(), amount: Math.abs(r2(a)), dir: a > 0 ? 'in' : 'out', ...(matchDates ? { matchDates } : {}) });
  };
  const h = rows[0].map(x => x.trim().toLowerCase()), find = (...k) => h.findIndex(x => k.some(y => x.includes(y)));
  // Capitec exports use signed Money In / Money Out values. Fee is a separate
  // balance movement, so import it as its own transaction. Keep the account
  // number masked and use Posting Date to match the bank statement ledger.
  const iMoneyIn = h.indexOf('money in'), iMoneyOut = h.indexOf('money out');
  if (iMoneyIn >= 0 && iMoneyOut >= 0) {
    const iPosting = h.indexOf('posting date'), iTransaction = h.indexOf('transaction date');
    const iDate = iPosting >= 0 ? iPosting : (iTransaction >= 0 ? iTransaction : find('date'));
    const iDesc = h.indexOf('description');
    const iFee = h.indexOf('fee');
    const iAccount = h.indexOf('account');
    if (iAccount >= 0) {
      sourceKey = String(rows.slice(1).find(r => r[iAccount])?.[iAccount] || '').replace(/\D/g, '').slice(-4);
      if (sourceKey) acct = `Capitec ••${sourceKey}`;
    }
    for (const r of rows.slice(1)) {
      const incoming = parseAmt(r[iMoneyIn]), outgoing = parseAmt(r[iMoneyOut]);
      const date = parseDate(r[iDate]), description = iDesc >= 0 ? r[iDesc] || '' : '';
      const matchDates = [...new Set([date, iTransaction >= 0 ? parseDate(r[iTransaction]) : null].filter(d => BudgetCore.validIsoDate(d)))];
      const hasIncoming = Number.isFinite(incoming) && incoming !== 0;
      const hasOutgoing = Number.isFinite(outgoing) && outgoing !== 0;
      let movementCount = 0;
      if (hasIncoming) { push(date, description, incoming, matchDates); movementCount++; }
      if (hasOutgoing) { push(date, description, -Math.abs(outgoing), matchDates); movementCount++; }
      const fee = iFee >= 0 ? parseAmt(r[iFee]) : NaN;
      const hasFee = Number.isFinite(fee) && fee !== 0;
      if (hasFee) {
        // Keep the original description for fee-only rows so a previously
        // captured fee with the same date, amount and note is recognised as a duplicate.
        const feeNote = /\bfee\b/i.test(description) ? description : `Bank fee: ${description || 'Capitec charge'}`;
        push(date, feeNote, fee, matchDates);
        movementCount++;
      }
      if (!movementCount) push(date, description, NaN);
    }
    return { acct, sourceKey, items, bad, skipped, kind: 'capitec' };
  }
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
  if (!kind) return { err: `Could not find Date and Amount columns. Expected headers like Date, Description, Amount, or a Nedbank statement export. First row: ${rows[0].map(x => x.trim()).join(' | ').slice(0, 240)}` };
  return { acct, sourceKey, items, bad, skipped, kind };
}

/* Link the two sides of a transfer between your own accounts (e.g. cheque debit "A P O PAYMENT" <-> card credit
 * "A P O PAYMENT - THANK YOU"): same amount, different accounts, within 4 days. Linked pairs are excluded from totals. */
const TRANSFERISH = /payment - thank you|a p o payment|nedcard|debicheck|internet banking trans|^g3 |^cc$|^cheque$|discbank|nedbank - |own account|transfer (to|from)/i;
function proposeTransferPairs(fresh) {
  const freshIds = new Set(fresh.map(t => t.id));
  const cand = [...S.tx, ...fresh].filter(t => !t.link && t.acct && TRANSFERISH.test(t.note || ''));
  const outs = cand.filter(t => dirOf(t) === 'out'), ins = cand.filter(t => dirOf(t) === 'in'), pairs = [];
  for (const o of outs) for (const i of ins) {
    if (o.acct === i.acct || o.amount !== i.amount) continue;
    const dd = Math.abs(parseIso(o.date) - parseIso(i.date)) / 864e5; if (dd <= 4) pairs.push([dd, o, i]);
  }
  pairs.sort((a, b) => a[0] - b[0]);
  const used = new Set(), proposals = [];
  for (const [, o, i] of pairs) {
    if (used.has(o.id) || used.has(i.id) || (!freshIds.has(o.id) && !freshIds.has(i.id))) continue;
    used.add(o.id); used.add(i.id); proposals.push({ outId: o.id, inId: i.id, dateGap: Math.abs(parseIso(o.date) - parseIso(i.date)) / 864e5 });
  }
  return proposals;
}
function pairTransfers(proposals) {
  let n = 0;
  for (const pair of proposals) {
    const o = S.tx.find(t => t.id === pair.outId), i = S.tx.find(t => t.id === pair.inId);
    if (!o || !i || o.link || i.link || o.acct === i.acct || o.amount !== i.amount || dirOf(o) !== 'out' || dirOf(i) !== 'in') continue;
    o.link = i.id; i.link = o.id; o.cat = 'c_transfers_out'; i.cat = 'c_transfers_in'; o.dir = 'out'; i.dir = 'in'; n++;
  }
  return n;
}

let pendingImports = [];
let pendingImportReview = null;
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
  const key = (acct, date, amount, dir, note) => `${acct}|${date}|${amount}|${dir}|${String(note).toLowerCase()}`;
  const amountKey = (acct, date, amount, dir) => `${acct}|${date}|${amount}|${dir}`;
  const seen = new Map(); for (const t of S.tx) { const k = key(t.acct || '', t.date, t.amount, dirOf(t), t.note || ''); seen.set(k, (seen.get(k) || 0) + 1); }
  const manualAmounts = new Map(), matchedManualAmounts = new Map();
  for (const t of S.tx) if (!t.sourceKey && t.acct) {
    const k = amountKey(t.acct, t.date, t.amount, dirOf(t)); manualAmounts.set(k, (manualAmounts.get(k) || 0) + 1);
  }
  const fresh = [], lines = []; let dup = 0, skipped = 0;
  for (const { name, st, account } of entries) {
    let n = 0; skipped += st.skipped + st.bad; const fileCounts = new Map();
    for (const it of st.items) {
      const note = cleanNote(it.raw), k = key(account, it.date, it.amount, it.dir, note), occurrence = (fileCounts.get(k) || 0) + 1;
      fileCounts.set(k, occurrence);
      if (occurrence <= (seen.get(k) || 0)) { dup++; continue; }
      const matchedManualDate = st.kind === 'capitec' && (it.matchDates || [it.date]).find(date => {
        const candidate = amountKey(account, date, it.amount, it.dir);
        return (matchedManualAmounts.get(candidate) || 0) < (manualAmounts.get(candidate) || 0);
      });
      if (matchedManualDate) {
        const candidate = amountKey(account, matchedManualDate, it.amount, it.dir);
        matchedManualAmounts.set(candidate, (matchedManualAmounts.get(candidate) || 0) + 1);
        dup++; continue;
      }
      fresh.push({ id: uid(), date: it.date, amount: it.amount, dir: it.dir, acct: account, ...(st.sourceKey ? { sourceKey: st.sourceKey } : {}), cat: suggestCat(it.raw, it.dir === 'in'), note }); n++;
    }
    for (const [k, count] of fileCounts) seen.set(k, Math.max(seen.get(k) || 0, count));
    lines.push(`${account} (${name.replace(/\d{5,}/g, n => `••${n.slice(-4)}`)}): ${n} new`);
  }
  if (!fresh.length) return alert(`Nothing to import.\n${lines.join('\n')}\n${dup} already imported.`);
  const proposals = proposeTransferPairs(fresh);
  pendingImportReview = { entries, fresh, lines, dup, skipped, proposals };
  const catChoices = S.groups.map(g => `<optgroup label="${esc(g.name)}">${groupCats(g).map(c => `<option value="${esc(c.id)}">${esc(c.name)}</option>`).join('')}</optgroup>`).join('');
  const rows = fresh.map((t, i) => `<div class="import-review-row"><div><b>${esc(t.date)} · ${money(t.amount)}</b><div class="small mute">${esc(t.acct)} · ${esc(t.note || 'No description')}</div></div><select name="category_${i}" aria-label="Category for ${esc(t.note || t.date)}">${catChoices.replace(`value="${esc(t.cat)}"`, `value="${esc(t.cat)}" selected`)}</select></div>`).join('');
  const links = proposals.length ? `<h3>Possible transfers</h3><div class="small mute">Review the proposed matches. Only selected pairs will be linked and excluded from income and spending.</div>${proposals.map((p, i) => { const o = [...S.tx, ...fresh].find(t => t.id === p.outId), inc = [...S.tx, ...fresh].find(t => t.id === p.inId); return `<label class="import-link-row"><input type="checkbox" name="link_${i}" checked><span><b>${money(o.amount)}</b> · ${esc(o.acct)} → ${esc(inc.acct)}<span class="small mute">${esc(o.date)} / ${esc(inc.date)} · ${esc(o.note || '')} / ${esc(inc.note || '')}</span></span></label>`; }).join('')}` : '<div class="small mute">No likely transfer pairs found.</div>';
  openModal(`<h3>Review statement import</h3><div class="small mute">${fresh.length} new · ${dup} duplicates · ${skipped} non-transaction rows skipped. Check the categories and transfer suggestions before importing.</div><form data-form="import-review"><div class="import-review-list">${rows}</div>${links}<button class="btn" type="submit">Import ${fresh.length} transactions</button><button class="btn ghost" type="button" data-action="cancel-import-review">Cancel</button></form>`);
}
function finishImport(review, categories, approved) {
  const fresh = review.fresh.map((t, i) => ({ ...t, cat: categories[`category_${i}`] }));
  if (fresh.some(t => !cat(t.cat))) return alert('Choose a valid category for every transaction.');
  for (const entry of review.entries) if (entry.st.sourceKey) {
    S.accountAliases[entry.st.sourceKey] = entry.account;
    for (const t of S.tx) { const m = String(t.acct || '').match(/(\d{4})$/); if (m && m[1] === entry.st.sourceKey) t.acct = entry.account; }
  }
  S.tx.push(...fresh);
  const linked = pairTransfers(approved);
  save(); ui.tab = 'budget'; resetPeriod(); ui.fcat = null; render();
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
  S = ensureAppCollections(ensureAccounts(seedMissing(row.payload)));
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
  return S.tx.length > 0 || S.cats.some(c => c.budget > 0 || Object.keys(c.budgetPeriods || {}).length > 0 || (c.budgetSchedule || []).length > 0) || S.settings.startDay !== 1 ||
    S.groups.length !== GROUP_DEFS.length || S.cats.length !== expectedCats || Object.keys(S.rules || {}).length > 0 ||
    Object.values(S.accountSettings || {}).some(a => a && (a.isDebt || Number(a.openingBalance) || Number(a.allowedDebt) || a.asOf)) || S.debitOrders.length > 0 || S.subgroups.length > 0 ||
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
document.addEventListener('dblclick', e => {
  if (ui.tab !== 'calendar' || e.target.closest('button')) return;
  const day = e.target.closest('.calendar-day[data-calendar-date]'); if (day) openCalendarActions(day.dataset.calendarDate);
});
document.addEventListener('click', e => {
  if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
  const el = e.target.closest('[data-action]'); if (el) { const f = actions[el.dataset.action]; if (f) { e.preventDefault(); f(el); } return; }
  const tab = e.target.closest('[data-tab]'); if (tab) { e.preventDefault(); navigateTab(tab.dataset.tab); }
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
  if (e.target.id === 'q') { ui.q = e.target.value; const p = period(ui.off), q = ui.q.trim().toLowerCase(); let l = S.tx.filter(t => t.date >= p.s && t.date <= p.e); if (ui.tab === 'accounts') l = l.filter(t => t.acct === ui.selectedAccount); if (ui.accountFilter) l = l.filter(t => t.acct === ui.accountFilter); if (ui.fcat) l = l.filter(t => t.cat === ui.fcat); if (q) l = l.filter(t => ((t.note || '') + ' ' + ((cat(t.cat) || {}).name || '') + ' ' + (t.acct || '')).toLowerCase().includes(q) || String(t.amount).includes(q)); l.sort((a, b) => b.date.localeCompare(a.date)); $('#txlist').innerHTML = txList(l); }
});
document.addEventListener('change', e => {
  if (e.target.matches('[data-date-target]')) {
    const input = document.getElementById(e.target.dataset.dateTarget);
    if (input) input.value = dateForInput(e.target.value);
  }
  else if (e.target.id === 'startDay') { S.settings.startDay = +e.target.value; resetPeriod(); save(); render(); }
  else if (e.target.id === 'account-select') { ui.selectedAccount = e.target.value; ui.q = ''; if (history.state && history.state.budgetApp) history.replaceState(navigationState(), ''); render(); }
});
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
  if (f.dataset.form === 'date-range') {
    d.start = isoFromDateInput(d.start); d.end = isoFromDateInput(d.end);
    if (!BudgetCore.validIsoDate(d.start) || !BudgetCore.validIsoDate(d.end)) return alert('Enter both dates as dd/mm/yyyy.');
    if (d.end < d.start) return alert('The end date must be on or after the start date.');
    ui.dateRange = { start: d.start, end: d.end }; ui.off = 0; closeModal(); if (history.state?.budgetApp) history.replaceState(navigationState(), ''); render(); return;
  }
  if (f.dataset.form === 'import-map') {
    if (!pendingImports.length) return alert('Choose the statement files again.');
    const entries = pendingImports.map((entry, i) => ({ ...entry, account: d[`account_${i}`] }));
    if (entries.some(x => !x.account)) return alert('Choose an account for every statement.');
    pendingImports = []; closeModal(); importMapped(entries); return;
  }
  if (f.dataset.form === 'import-review') {
    if (!pendingImportReview) return alert('Please choose the statement files again.');
    const review = pendingImportReview, categories = Object.fromEntries(new FormData(f));
    const approved = review.proposals.filter((_, i) => f.elements[`link_${i}`].checked);
    pendingImportReview = null; finishImport(review, categories, approved); closeModal(); return;
  }
  if (f.dataset.form === 'account') {
    const oldName = f.dataset.name, name = cleanAccount(d.name); let index = S.accounts.indexOf(oldName);
    if (!name) return alert('Enter an account name.');
    if (index < 0) { S.accounts.push(oldName); index = S.accounts.length - 1; }
    if (S.accounts.some((a, i) => i !== index && a.toLowerCase() === name.toLowerCase())) return alert('That account name already exists.');
    const isDebt = d.isDebt === 'on', openingBalance = d.openingBalance === '' ? 0 : r2(Number(d.openingBalance)), allowedDebt = d.allowedDebt === '' ? 0 : r2(Number(d.allowedDebt));
    d.asOf = isoFromDateInput(d.asOf);
    if (!BudgetCore.validIsoDate(d.asOf)) return alert('Enter the balance date as dd/mm/yyyy.');
    if (isDebt && openingBalance > 0) return alert('Enter debt as a negative opening balance, for example -25000.');
    if (allowedDebt < 0 || !Number.isFinite(openingBalance) || !Number.isFinite(allowedDebt)) return alert('Enter valid amounts.');
    S.accounts[index] = name;
    if (oldName !== name) {
      S.tx.forEach(t => { if (t.acct === oldName) t.acct = name; });
      S.debitOrders.forEach(o => { if (o.acct === oldName) o.acct = name; });
      for (const k in S.accountAliases) if (S.accountAliases[k] === oldName) S.accountAliases[k] = name;
      delete S.accountSettings[oldName];
    }
    S.accountSettings[name] = { isDebt, openingBalance, asOf: d.asOf, allowedDebt: isDebt ? allowedDebt : 0 };
    save(); closeModal(); render(); return;
  }
  if (f.dataset.form === 'transfer') {
    d.date = isoFromDateInput(d.date);
    const amount = r2(parseFloat(d.amount)), from = cleanAccount(d.from), to = cleanAccount(d.to);
    if (!d.date) return alert('Enter the transaction date as dd/mm/yyyy.');
    if (!(amount > 0) || !from || !to) return;
    if (from.toLowerCase() === to.toLowerCase()) return alert('Choose two different accounts.');
    const note = String(d.note || '').trim().slice(0, 80), oid = uid(), iid = uid();
    const outgoing = { id: oid, date: d.date, amount, cat: 'c_transfers_out', dir: 'out', acct: from, note: `Transfer to ${to}${note ? ' · ' + note : ''}`, link: iid };
    const incoming = { id: iid, date: d.date, amount, cat: 'c_transfers_in', dir: 'in', acct: to, note: `Transfer from ${from}${note ? ' · ' + note : ''}`, link: oid };
    if (id) {
      const old = S.tx.find(x => x.id === id), linked = old && old.link;
      if (!old || !linked || !S.tx.some(x => x.id === linked)) return alert('This transfer pair is incomplete. Please restore a backup or record it again.');
      S.tx = S.tx.filter(x => x.id !== old.id && x.id !== linked);
    }
    S.tx.push(outgoing, incoming); save(); closeModal(); ui.tab = 'tx'; resetPeriod(); ui.fcat = null; render();
    toast(id ? 'Transfer pair updated' : 'Transfer recorded on both accounts'); return;
  }
  if (f.dataset.form === 'tx') {
    d.date = isoFromDateInput(d.date);
    const amount = r2(parseFloat(d.amount)); if (!d.date) return alert('Enter the transaction date as dd/mm/yyyy.'); if (!(amount > 0) || !d.cat) return;
    const note = (d.note || '').trim();
    const kc = cat(d.cat), dir = typeOf(d.cat) === 'income' ? 'in' : kc && kc.dir ? kc.dir : d.refund ? 'in' : 'out';
    const subgroup = S.subgroups.find(s => s.id === d.subgroupId && s.catId === d.cat);
    if (id) {
      const orig = S.tx.find(t => t.id === id), sim = d.applyall ? similarTx(orig) : [];   // find matches before the note/category change
      Object.assign(orig, { amount, date: d.date, cat: d.cat, note, dir, acct: d.acct || '' });
      if (subgroup) orig.subgroupId = subgroup.id; else delete orig.subgroupId;
      sim.forEach(x => { x.cat = d.cat; x.dir = dir; if (subgroup) x.subgroupId = subgroup.id; else delete x.subgroupId; });
      if (sim.length) setTimeout(() => toast(`Also updated ${sim.length} similar transaction${sim.length === 1 ? '' : 's'}`), 0);
    } else S.tx.push({ id: uid(), amount, date: d.date, cat: d.cat, note, dir, ...(d.acct ? { acct: d.acct } : {}), ...(subgroup ? { subgroupId: subgroup.id } : {}) });
    if (note) S.rules[norm(note)] = d.cat;
  } else if (f.dataset.form === 'debit-order') {
    d.startDate = isoFromDateInput(d.startDate); d.endDate = d.endDate ? isoFromDateInput(d.endDate) : '';
    const name = String(d.name || '').trim().slice(0, 60), amount = r2(Number(d.amount)), day = Number(d.day), c = cat(d.cat);
    if (!name || !BudgetCore.validIsoDate(d.startDate) || (d.endDate && !BudgetCore.validIsoDate(d.endDate)) || (d.endDate && d.endDate < d.startDate)) return alert('Enter a valid name and date range.');
    if (!Number.isInteger(day) || day < 1 || day > 31 || !(amount > 0) || !d.acct || !accountNames().includes(d.acct) || !c || typeOf(c.id) !== 'expense') return alert('Choose a valid monthly day, amount, account and spending category.');
    const sub = S.subgroups.find(s => s.id === d.subgroupId && s.catId === c.id);
    const sourceTransactionId = String(d.sourceTransactionId || (id && S.debitOrders.find(x => x.id === id)?.sourceTransactionId) || '');
    if (!id && sourceTransactionId) {
      const source = S.tx.find(t => t.id === sourceTransactionId);
      if (!source || typeOf(source.cat) !== 'expense' || dirOf(source) !== 'out') return alert('The source transaction is no longer an outgoing expense.');
      if (S.debitOrders.some(x => x.sourceTransactionId === sourceTransactionId)) return alert('This transaction already has a scheduled order.');
    }
    const order = { id: id || uid(), name, day, amount, acct: d.acct, cat: c.id, startDate: d.startDate, ...(d.endDate ? { endDate: d.endDate } : {}), ...(sub ? { subgroupId: sub.id } : {}), ...(sourceTransactionId ? { sourceTransactionId } : {}) };
    if (id) { const i = S.debitOrders.findIndex(x => x.id === id); if (i >= 0) S.debitOrders[i] = order; else S.debitOrders.push(order); }
    else S.debitOrders.push(order);
  } else if (f.dataset.form === 'newsubgroup') {
    const name = String(d.name || '').trim().slice(0, 40), c = cat(id);
    if (!name || !c) return;
    if (catSubgroups(c.id).some(s => s.name.toLowerCase() === name.toLowerCase())) return alert('That subgroup already exists in this category.');
    S.subgroups.push({ id: 'sg_' + uid(), catId: c.id, name, budget: 0 }); save(); actions['manage-subgroups']({ dataset: { id: c.id } }); return;
  } else if (f.dataset.form === 'subgroup-budget') {
    const amount = d.budget === '' ? 0 : Number(d.budget), s = S.subgroups.find(x => x.id === id);
    if (!s) return alert('This subcategory no longer exists.');
    if (!Number.isFinite(amount) || amount < 0) return alert('Enter a valid budget amount.');
    setBudget(s, r2(amount), { ...period(ui.off), s: f.dataset.periodStart || period(ui.off).s }, d.scope || 'period');
  } else if (f.dataset.form === 'budget') {
    const amount = d.budget === '' ? 0 : Number(d.budget);
    if (!Number.isFinite(amount) || amount < 0) return alert('Enter a valid budget amount.');
    setBudget(cat(id), r2(amount), { ...period(ui.off), s: f.dataset.periodStart || period(ui.off).s }, d.scope || 'period');
  }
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
const startupTransaction = startupRoute.get('transaction');
if (startupTransaction && ui.tab === 'tx') {
  const transaction = S.tx.find(t => t.id === startupTransaction);
  if (transaction) txForm(transaction.id);
}
initCloud();
})();

