# Changelog

## 0.3.0

One node, with or without our new 1C extension, and a much shorter form. Workflows built before keep working: they
stay on version 1 of the node, with the same fields and results.

- **The 1C extension** (`extension/`, free, MIT) adds to the same node: queries in 1C's language, reports as rows, cells, PDF or Excel,
  print forms, attached files, several records in one transaction, and a trigger for every save, posting and
  deletion. One file for any configuration on 8.3.14 or later, Russian or international.
- **Version 2 of the node:** the fields each operation needs, the rest under Options. The names of linked records next
  to their keys, also in table rows. Links by name, code or field values. A form with the fields of the object. Post
  a document in the same step; change a posted one and post it again.
- **Registers:** save or delete a row of an information register, such as a currency rate. Document journals and
  constants can be read.
- **Trigger:** Watch By chooses between document dates, comparing all records of one object, and the extension. A poll
  that starts while a slow one still runs no longer hands over the same documents twice.
- **Check Connection** says what works with this 1C, and why something does not.
- **1C Time Zone** in the credential. A date with a zone, such as `{{ $now }}`, is turned into 1C's local time. A
  period that ends on `{{ $today }}` has the whole day in it.
- Tested on n8n 3. This is the last version that was also tested on n8n 2.
- Fields and lists that were written twice in the code are now one.

## 0.2.1

- **Contact.** The author email is now contacts@polidataverse.com, an address that receives mail, so n8n can
  confirm the package owner. Published from GitHub Actions through npm trusted publishing. The nodes are unchanged.

## 0.2.0, the first version on npm

Ready for n8n's verification, so that the package can be installed on n8n Cloud and from the nodes panel.

- **Licence and publishing.** The package is MIT and public on npm. A GitHub Actions workflow publishes each version
  tag with npm provenance. CI runs lint, build, the unit tests, the end-to-end test and n8n's package scan on each
  pull request, and `npm audit` daily.
- **Product check.** The Limit field is now **Max Products** (`maxProducts`), still 1 to 10 with a default of 5.
  A workflow saved with `limit` on this operation must set it again.
- **Record search.** Limit defaults to 50, as in Get Many and other n8n nodes, instead of 10.
- **No Node.js modules but `crypto`.** The node uses the built-in `TextDecoder`, and the Exchange Trigger checks a
  client address without `node:net`. Both behave as before.
- **Credentials** link to their set-up section of the README.
- **Exchange Trigger.** The credential test and the trigger refuse a password of fewer than 20 characters; 1C gets
  503. A flood of wrong logins from many addresses no longer locks out a 1C that has not logged in since n8n started:
  a full table of failed logins drops its oldest entry. Deactivating the workflow frees the trigger's open sessions
  and uploaded files.

Fixes after the first runs against a real 1C: platform 8.3.27.1688, the Training version, file bases behind Apache.

- **1C's own refusals are read.** The node understands the platform's exception body, as JSON and as XML. A
  request that finds no free session is BUSY, with 1C's text in the description, and a read is repeated after a
  wait that has a random part. On BUSY the first repeat comes after 0.1 to 0.2 seconds and is one repeat more:
  three in all, two as an AI tool. In n8n against the real 1C, 10 of 32 tool calls sent four at a time took 1.2 to
  2.1 seconds before this, and at most 2 of 32 after, in five runs. A password that the Training version refuses
  is a sign-in error that says so. Any other refusal of this kind is UNAVAILABLE. A 401, 403, 404 or 405 that 1C
  words this way keeps its meaning, so a wrong address is still "No OData service at this address".
- **HTTP 500 with 1C's code -1** is no longer always "1C refused the operation." A missing right is ACCESS_DENIED.
  A key that already exists is ALREADY_EXISTS. Both are known by 1C's Russian wording. After any refusal of a
  create the node reads the key back, so a create that loses a race for its key returns the stored record. On a
  read the error is BAD_QUERY, with an explanation when 1C cannot compare or sort by the field.
- **Other errors.** An empty 404 from Post or Unpost is NOT_FOUND. An error page under 400, 403 or 500 is reported
  as a web page, not as data. Apache's 414 tells an AI agent to search with fewer words. With On Error set
  to continue, the item has `details`, 1C's code and text, beside `error`. The name matters: n8n 2.48 sends an
  item to the error output of "Continue (using error output)" only when its keys are error, message or details.
- **Records.** Table rows carry their record's `Ref_Key` also from Get, Create and Update. Create refuses a
  document without a Date. `_warnings` covers each cell of each table row. Search sorts by the key alone, so it
  works on a text of unlimited length. `%` and `_` are searched as they are, in a search text and in Contains and
  Starts With.
- **Registers.** Get Latest Values and Get First Values say at once that a register without periods has no such
  table. The Dimensions list of accounting turnovers no longer offers the corresponding account and its
  analytics.
- **Product check.** `Service` counts as an item type that keeps no stock. An Item Type Field that the catalog
  lacks is reported in `_warnings`. A normal workflow gets product names as 1C stores them; only an AI agent gets
  them cleaned and cut.
- **AI tool.** Record > Get Many, Record > Search and Register > Get Records set `truncated: true` on the last row
  when more rows match than the limit. The refused names now include the fiscal code in the other word order, and
  English words for tax numbers, people, surnames and vendors. Two words written as one, such as `Lastname`, are
  refused too.
- **Polling trigger.** A tabular section named in Fields comes with the numbers of its rows as numbers.
- **HTTP Service.** In Autodetect, a JSON object or list becomes data also when 1C sends it as text or with no
  content type.
- **Credential.** A user name with a colon is refused. Test says what a 400, a 401 and a 404 mean.
- **Example.** The Telegram bot answers also when the model returns nothing or the agent fails. It stops after 5
  steps, escapes the answer before it cuts it, tells the model that names may be in Romanian or in Russian, and
  can be published right after an import.
- **Tests.** 579 unit tests. The simulated 1C was corrected where the real one answered differently and the node
  depends on the answer; it now also cuts a number that is too large to the 15 digits of its field. New: 107 tests
  against the real 1C, run with `npm run test:real`. The README says how to set that 1C up, and what those tests
  do not cover. The ten demo workflows were also run in n8n 2.48.4 against the real 1C.
- **README.** New: the traps on the 1C side, what 1C does on a write, what the reads return. How often a
  one-session 1C refuses a second request, that the trigger hands a document over once and what to set up for a
  failed run, and that totals come in no promised order.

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
