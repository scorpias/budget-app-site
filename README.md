# Budget

A personal budgeting app (ZAR) for tracking income, expenses and budgets. No build step, no server, no accounts.

## Run it

Open `index.html` in a browser, or serve the folder:

```bash
python3 -m http.server 8765
```

then visit http://localhost:8765. On a phone, open the served address and use "Add to Home Screen".

## What it does

- **Budget**: period picker, spent vs budget ring, pace status, left per day, days left, comparison with last period, 6/12-month spending trend, income and spending groups with per-category budgets.
- **Transactions**: add, edit, delete, search; tap a category on the Budget screen to see its transactions. Record an interaccount transfer once to create linked entries on both accounts. Manage account names in Settings; statement import asks you to assign each file to an account.
- **Reports**: income statement, budget vs actual by group, savings rate, spend-to-income and debt-to-income ratios, 12-period history.
- **Settings**: budget period start day (e.g. pay day), manage groups and categories, JSON backup/restore, CSV export, bank-statement CSV import (learns your categorisations), sample data.

## Notes

- Data lives in the browser's localStorage only. Use Settings → Backup regularly.
- A category's budget is a fixed amount applied to every budget period.
- Savings and investments are tracked separately from expenses, so "surplus" is income minus expenses, and "unallocated cash" is what remains after savings.
- CSV import accepts several files at once and reads Nedbank cheque and credit card statements (no header row) as well as generic CSVs with `Date`, `Description`, `Amount` (or `Debit`/`Credit`) headers.
- Payments between your own accounts (e.g. cheque account paying a credit card) are matched by amount, date (within 4 days) and account, linked, and excluded from income and spending so nothing is counted twice. Refunds reduce spending in their category.


## Sync between iPhone and Mac

Cross-device sync uses a Supabase project you control. It stores one JSON budget copy for your signed-in account. Row-level security restricts access to the owner of that row; the app does not use a service-role key. Data is not end-to-end encrypted.

1. Create a Supabase project and run [`supabase-setup.sql`](supabase-setup.sql) once in its SQL Editor.
2. In the app, open Settings → Sync between devices. Enter the project URL and its publishable key on each device. Never use a secret/service-role key.
3. Create an account in the app and confirm the email if prompted. Sign in with the same account on both devices.
4. If both browsers already have data, choose which copy to keep during first sync. Back up first; choosing a copy replaces data on the other side.

Changes sync when online, with the other open browser checking about every 15 seconds. If both devices edit while disconnected, the app asks which copy to keep before replacing either one.
