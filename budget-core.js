/* Pure budget rules shared by the app and its Node regression checks. */
(function (root, factory) {
  const core = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = core;
  if (root) root.BudgetCore = core;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';
  const round2 = n => Math.round((n + Number.EPSILON) * 100) / 100;

  function accountBalance(transactions, config, directionOf) {
    const since = config.asOf || '0000-00-00';
    const movement = transactions.filter(t => t.date > since)
      .reduce((sum, t) => sum + (directionOf(t) === 'in' ? t.amount : -t.amount), 0);
    return round2((Number(config.openingBalance) || 0) + movement);
  }

  function availableBalance(isDebt, balance, allowedDebt) {
    return round2(isDebt
      ? Math.max(0, (Number(allowedDebt) || 0) - Math.max(0, -balance))
      : balance);
  }

  function validIsoDate(value) {
    if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
    const date = new Date(`${value}T00:00:00Z`);
    return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
  }

  function validBackup(data) {
    return !!data && data.v === 1 && Array.isArray(data.tx) && Array.isArray(data.cats) &&
      Array.isArray(data.groups) && data.tx.every(t => t && typeof t.id === 'string' &&
        validIsoDate(t.date) && Number.isFinite(Number(t.amount)) && Number(t.amount) >= 0 &&
        typeof t.cat === 'string') && data.cats.every(c => c && typeof c.id === 'string' &&
        typeof c.groupId === 'string' && typeof c.name === 'string') &&
      data.groups.every(g => g && typeof g.id === 'string' && typeof g.name === 'string');
  }

  return { accountBalance, availableBalance, validIsoDate, validBackup };
});
