# Changelog

## 0.5.1

Only version 3 of the node changes. The extension stays 1.2.0.

- **Update with Post Document and Expected Data Version** compares the version and posts in one step, with the extension.
  0.5.0 compared it when it saved and posted a moment later, so a change that a colleague made in between was posted too.
  Use it where somebody has approved a document. If 1C refuses to post it, nothing is saved. Without the extension the
  version is compared again just before the posting, which leaves a very short gap.
- **An expression in Expected Data Version that gives nothing** stops the node. Before, nothing was compared.

## 0.5.0

A new form for people who do not know 1C, a 1C without a public address, and a trigger that finds out by itself how to
watch 1C. Comes with version 1.2.0 of the 1C extension.

**What to do:**

1. Update the package in n8n, in queue mode on every process. Workflows go on as they are: nodes that you have keep
   version 1 or 2, triggers version 1, with their fields and their results.
2. Update the extension in 1C. **Everybody leaves 1C once for this,** because 1.2.0 adds a register and a scheduled
   job, which is off. Load the new file over the old one; waiting events, Safe mode and the role stay. The README says
   how. The node also works with 1.1.0: what needs 1.2.0 says so.
3. Move a workflow to version 3 only if you want something new from it. The README has a table from old to new.

New in the node, version 3:

- **Lists with 1C's own titles,** which can be searched. A record is named by its key, number, code, exact name or a
  link copied in 1C. Filters also take columns of tables and fields of linked records. A day in Filters is the whole
  day, and an empty value stops the node: Is Empty finds the records without one.
- **One form for all fields,** with the rows of tables: drag the first row of your input onto the columns. Contacts and
  fields that your firm has added are in it too.
- **Create or Update** finds a record by the fields you choose, without the spaces around their values, and two runs at
  the same moment make one record. **Create** can start from another record, as Create Based On in 1C, or from a copy.
  **Change State** posts, unposts, marks, starts a process or completes a task. **Update** changes a posted document and
  posts it again in one step.
- **What the input lacks stops the save,** and the error names it: a part of a Source ID or of a value to match on, a
  field that 1C requires, a number in a row, a price or a rate in Save Row, the rows of a new document, a column that
  the rows in 1C have and the new ones do not. An empty list never deletes rows. A Source ID of a record that is marked
  for deletion stops too.
- **Map Automatically** takes input fields by their name in 1C or by the title in the form. It stops where the input of
  a new record has no field that 1C requires, and at a column of a table that 1C does not know. The column Код or Номер
  of a sheet does not replace the code or number of 1C.
- **`_warnings` says what was not saved:** other input fields that 1C does not know, and values of a Source ID that
  already has a record with other ones. It also says when an update leaves fewer rows than 1C had, and when Map
  Automatically saves a document without rows.
- **Product: Get Many** finds by itself where your 1C keeps stock, prices, price types and companies, and asks where two
  answers fit. It can return the whole price list.
- **Register: Get Rows** reads balances, turnovers, latest values, rows and accounting entries with one form and one
  period.
- **Print** in another language and with signature and stamp. **Reports** with settings saved in 1C, also reports that a
  partner added.
- **System:** publish objects for OData without a programmer, run a partner's command, read the event log, describe any
  object.
- **An AI agent** sees only the six operations it may use, and fills only the record, the search text, the limit, the
  period and the values of filters and parameters.
- The node is also found in n8n by 1С with the Cyrillic letter, Бухгалтерия, Contabilitate, invoice, order, stock and
  price.

New around it:

- **1C without a public address:** the new 1C:Enterprise Connector Trigger lets 1C call n8n. The credential has a new
  field Connection; existing credentials stay Direct.
- **1C:Enterprise Trigger, version 2:** choose the objects and what starts the workflow. It uses the extension where it
  is installed, else the dates of documents, else it compares records. An order that is created and posted at once gives
  one item with `_events: ["created", "posted"]`; version 1 gives two.
- **Five ready workflows** in `examples/`: a website order with its customer, stock and price for a chat, an invoice as
  PDF, a message on a new order, a daily sales report.

**What gave wrong data in 0.4.0, without a word.** It is corrected in all versions of the node. Look at the workflows
that use it:

- **Get Latest Values and Get First Values** with a condition on a price, a rate, a currency or another field that is no
  dimension of the register returned an older row that met the condition as the latest one. Now 1C finds the latest rows
  first. Check Availability had the same fault where the price type is no dimension. A condition on the date was right
  and works as before.
- **Dimensions on an accounting register** did not group: the totals stayed split by every analytic. Now each row has
  the account, the chosen dimensions and the amounts, and no analytics that were not chosen. With chosen fields it also
  has `Account_Key`.
- **Contains and Starts With** dropped `[`, `]`, `^`, double spaces, spaces at the ends and non-breaking spaces from the
  text, and so found other records or none. Now every sign counts, and a line break is refused.
- **Rows of a table** could come in another order than in the document, on a 1C server. Now they come by their line
  number, also from the trigger, and the false warnings "1C stored a different value" that this caused are gone.
- **Numbers with more than 15 digits** from Run Query and reports were rounded without a word. With extension 1.2.0 they
  come as text.
- **A contract, a bank account or a characteristic by name or code** is looked for first at the owner in the same data
  or in the record, such as the client of the order. If only another client, firm or item has it, version 2 stops.
  Before, it saved the document with the contract of another client.
- **Numbers and dates as text** are taken by extension 1.2.0 only as 12.5 and 2026-01-02, with spaces or line breaks
  around them. `5,5`, `1 200`, `30 zile` and `2026-1-2T10:00:00` are now refused in the settings and filters of a
  report, in query parameters and in added fields. Before, 1C cut the numbers to 5, 1 and 30 without a word.
- **The trigger** handed over the same records twice when n8n was killed during a poll and repeated it after the start.

What else changes for the workflows you have, without any change of their fields:

- **Reports run as jobs of 1C** with extension 1.2.0, so a slow one no longer stops after three minutes. In a file base
  behind a web server with several processes three minutes stay the limit.
- **Calculated numbers** lose the noise of the calculation, so 10.1 + 20.2 is 30.3, also in filters. The refusal "cannot
  store … without changing it" and the false warning "1C stored a different value" are gone for them. A long number,
  such as 123456789012.34567, goes to 1C as it is, and `_warnings` says so when 1C itself rounds it.
- **The period of a report** with extension 1.2.0 also works where the report has a begin and an end date of its own, so
  such a report can give other rows than before. A report that takes no period says so.
- **`null` in JSON data** empties a text, a number or a yes/no field. Before, it was an error.
- **A link in Data** also takes a link copied in 1C, a numeric code, dotted field names and, with extension 1.2.0, what
  1C itself searches by. `{{ $today }}` in the date of such a link means the whole day.
- **Errors say more:** a record that is not found by name comes with the names that are close, also of records marked
  for deletion, and with all matches when there are several; for two of one owner the error proposes the code. Contains
  on a field with a list of values says to use Equals. An error about a value names the value and, in a table, the row,
  and says what to write for a date such as 26.12.2026. Every error of Save Several Together about one record begins
  with its number, and Records that is not valid JSON says how to write a text with quotes.
- **A condition on a total** of a balance or of turnovers stops with advice, in place of 1C's own query error.
- **Call HTTP Service** with POST, PUT, PATCH or DELETE that gets no answer now says "It is not known whether 1C did
  this. Check in 1C before you run it again."
- **Other texts,** for workflows that compare them: "Unknown operation." for an operation that the version does not
  have; "Key is empty." in place of "No OData service at this address"; "1C shows no objects yet" for an OData without
  objects. A refused posting says when an earlier run had saved the document, and that the data of this run was not
  used. A record that is not found comes with an example of naming it by a field. New texts also for posting and marking
  through Data, for unknown field names, for links whose objects are not published, for a link of several kinds, for an
  empty link, for a register that documents fill, for a search text that is too short, for an upload to an object that
  keeps no files, for a wrong address and for one without https. When 1C refuses a request in plain words with HTTP 500,
  the error has these words in its description.
- **The form of Create and Update** no longer says "This object has no fields that can be written." where it has some.
- **Check Connection** has the new key `connection` and, with extension 1.2.0, new entries in `capabilities`. When only
  the extension answers, it no longer fails: `problems` says why OData does not work. With an extension older than 1.2.0
  `problems` asks for the update.
- **Report: Describe** with extension 1.2.0 also gives the types, the length and the values of each filter field and
  parameter.
- **Plain http works inside your own network,** such as `http://192.168.1.10/trade` or `http://server/trade`. The
  password then travels unencrypted. Outside addresses still need https. The Exchange Trigger accepts http straight from
  the own network too, but not through a proxy, under a public name, or when `WEBHOOK_URL` is public or https.
- **The Test button** of the credential says more about 403, 404 and 503.
- **Every write needs Access: Read and write,** now checked once more just before anything is sent.

New in the extension 1.2.0:

- It describes the base for the lists: titles, required fields, lists of values, contacts and added fields.
- Documents based on another record or as a copy, never posted by themselves. Contacts, added fields and rows of
  independent registers in one transaction with other records.
- Publishing objects for OData, with a preview; nothing is ever removed. Partners' reports and commands, the event log
  with the newest entry first, languages, signature and stamp of print forms. A record may be given by its number, code
  or name.
- Connection to n8n, a form for administrators. An administrator needs the role Access to the n8n service to open it. 1C
  proves that the web address it is given opens this very base and not a copy, and until then it sends no request of
  n8n there. The form says that a copy of the base holds the key too.
- Limits of its own: 200 records in one save, 100 in one print, 200 for a command, 100 MB for a file, 1,000 lines of the
  event log, 10,000 events in one poll, 5,000 objects in one trigger.

## 0.4.0

Repairs after tests on the full 1C platform, with large bases, several users at once, broken connections and 1C servers
that speak Russian, English and Romanian. Workflows keep working as they are, except where this list
names a change. Comes with version 1.1.0 of the 1C extension.

**After the update of the extension from 1.0.0** every 1C user of n8n needs the role `n8n_Доступ`, also one with full
rights. If the configuration has a list Users, add the user to it before the update: for a user made in Designer, Save
Several Together can no longer save some documents. Free a file base as for the installation, then load the new file over
the old one; waiting events, Safe mode and the role stay.

Reading:

- **Return All loses and doubles no record** while people add, rename or mark records in 1C. Before, a list of more
  than 500 records could miss some and give others twice, without a word.
- **Long lists are faster:** pages grow up to 5,000 rows, and shrink when an answer is too large, so documents with many
  rows can be read too. A list over 200 MB stops with advice before it fills the memory of n8n. More than 100,000
  matching records are refused at once, with their number.
- **Latest values, first values, balances and turnovers** ask 1C only for the rows of the Limit, and the values only for
  the chosen fields, so a price list of 50,000 items can be read.
- **New option Only Records the User May Read** for lists, for a 1C user whose role shows only some records. The error
  of a refused list names it.
- **Registers:** the list offers only registers that the chosen operation can use, and only real dimensions. Account
  codes may have Cyrillic letters. A key with `?` on a 1C server is explained.
- **Product check:** a price that is no longer in force is not offered. The new field `priceLabels` says that the
  currency and the VAT label are settings of the node.
- **Reports:** options that people saved in 1C can be chosen, and reports that ask for the name of their variant work.
- **Print forms** keep their key when forms are added or hidden; saved keys go on working. A broken partner form no
  longer stops a built-in set, and forms that need the user's computer are not listed.

Writing:

- **Post Again** changes and posts a document in one 1C transaction when the extension is installed and Safe mode is off
  for it. Without that, the node notices when somebody posted the document in between and posts it once more. An Update
  without Post Again that meets such a posting is now an error, not a silent difference between document and registers.
- **Expected Data Version** is compared under a lock by the new extension, for catalog items and documents.
- **A record that a colleague has open in 1C** is no longer overwritten by Post Again or Expected Data Version when they
  go through the extension: they save nothing and say so. 0.3.0 saved over it.
- **Save Several Together** locks a record before it reads it, fills 1C's default values in new records, and saves
  drafts without required fields.
- **Two changes at the same moment:** a save that 1C took back because of a lock or a deadlock is sent again, up to three
  times, and so is an Update without Expected Data Version that another save overtook. Before, one of them failed.
  A file upload, a call of an HTTP service and a step of Post Again are still sent once.
- **A field that also holds text** no longer stores a date or a list value as text without a word: give its kind in
  `_Type`.
- **A lost answer** to a write of Record, Register or File says that it is not known whether 1C saved it, instead of
  asking you to check the address. Create also finds its record after a 502, 503 or 504.
- **File > Upload** attaches the same file once with the new extension, also when it is sent twice. A file
  that was deleted in 1C meanwhile is brought back.
- **Started, Completed and Executed** of processes and tasks are refused in Data: writing them moved no process on.
- **Links by code or name** are looked up in groups, with about five to ten times fewer requests. The error for a wrong
  field name lists the names that can be used, and the form shows the columns of a table.

Trigger:

- **1C Extension:** one poll reads on until 1C has no more, up to 1,000 changes with their records or 5,000 without,
  instead of 100 and 500. Changes you did not choose no longer hold up the others. The trigger keeps its place when the
  address of the base changes, and a test run in the editor checks the extension.
- **Missing changes are shown:** when 1C did not record every change (more than eight days without a poll, the extension
  installed again, off or in Safe mode), one failed execution says so and starts the Error Workflow. Changes that 1C had
  stored are kept for 30 days and still handed over.
- **After a restored 1C backup** Comparing Records, and on a file base Document Dates, no longer report the records as
  changed; one failed execution says so. In Comparing Records another change of most records at once looks the same.
- **Comparing Records** reads all versions in one answer and refuses more than 20,000 records at once, with their number.

Security:

- **An AI agent** can no longer read fields and objects named after salaries, staff, passwords, tokens or secrets.
- **Raw Filter** refuses a text with unbalanced parentheses or quotes, which could switch off the other conditions.
- **The Exchange Trigger** writes one warning to n8n's log when an address reaches ten wrong logins.
- **A file name from 1C** loses slashes, control characters and leading dots.

Set-up and errors:

- **Check Connection** gives one list, `problems`, with a sentence for everything that does not work: nothing published,
  a user without rights or missing from the list Users, Safe mode, an old extension, a wrong clock or time zone, a
  distributed base. It also gives the version of the node, how many objects the 1C user may read and change, and the
  compatibility mode.
- **Newly published objects** are found without waiting an hour or restarting n8n.
- **Clearer reasons,** on a Russian, an English and a Romanian 1C server: a base that is closed for an update, a session
  that an administrator ended, an expired password, a lock by another user, a base that was moved, and OData that is
  switched off each have a message of their own. The credential test explains 402, 403, 406, 500, 502, 503 and 504. A read
  that breaks in the middle of the answer is repeated.
- **Expressions in the credential** are read for each item. Before, every item went to the 1C of the first one.
- **The 1C extension 1.1.0** can be added to configurations in compatibility mode 8.3.11 or later. It needs platform
  8.3.17 or later, not 8.3.14 as 0.3.0 said.
- **README:** a short path at the top, the real menu names of 1C 8.3.27, what works with Safe mode on, how to update and
  remove the extension.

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
