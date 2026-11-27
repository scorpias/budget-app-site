# Budget app — hosted copy

This repository contains only the static app files used by the hosted version. The original source of truth and history remain in the private `scorpias/Budget` repository.

Accounts include Cheque Account, Discovery CC, and Nedbank R110, R100, R66 and R45. Each imported statement asks you to assign it to an account. Interaccount transfers ask for source and destination accounts, create linked entries on both, and stay out of income and spending totals. The app also supports optional account-based sync between devices through a Supabase project; setup instructions and SQL are in the repository.

The app stores transactions in the browser's local storage. Data entered on one device or browser is not synchronised to another device and is not uploaded to this repository.

Hosted site: https://scorpias.github.io/budget-app-site/
