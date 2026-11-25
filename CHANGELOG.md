# Changelog

## 0.1.0, 25 November 2026

First version. A private package: it is not published on npm.

- **1C:Enterprise** node. Records: get, get many, search, create, update, set deletion mark, post, unpost.
  Registers: records, latest and first values, balance, turnovers, balance and turnovers. Product: check
  availability (stock and price). Metadata: list and describe objects. HTTP Service: call a custom `/hs/` service.
  As an AI agent tool it only reads, refuses names that look like personal data or cost, and gives each read
  30 seconds in all.
- **1C:Enterprise Trigger.** Polls one document type for new, or new and changed, documents.
- **1C:Enterprise Exchange Trigger.** Receives CommerceML 2.x files from 1C's exchange with a website. It keeps an
  upload only after the login and session checks pass, and locks an address after 10 failed logins.
- Credentials: **1C:Enterprise OData API** and **1C Exchange API**.
- Example: `examples/telegram-stock-bot.json`, a Telegram bot that answers stock and price questions.
- Tested with 535 unit tests against mock 1C servers, which CI runs on every push, and end to end in n8n 2.48.4,
  the Telegram example included. Not yet tested against a live 1C base.
