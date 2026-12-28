# @polidataverse/n8n-nodes-1c

Connects n8n to 1C:Enterprise 8.3, any configuration.

- **Reads** customers, orders, items, stock, debts, prices, sales totals, reports and print forms.
- **Writes** orders, invoices, customers and currency rates, without doubles when a workflow runs twice.
- **Starts a workflow** when something is created, changed, posted or deleted in 1C.
- **Finds things by itself:** where your 1C keeps stock and prices, how to watch it, which reports and print forms it
  has. You choose from lists with 1C's own names. You need to know nothing of 1C's language.
- **Works without a public address,** because 1C can call n8n. An AI agent can use it too, for reading only.

It needs n8n 3 and a 1C whose licence allows web access. Most of it also needs a small free [extension in
1C](#the-1c-extension), which one administrator installs once. Free, MIT licence. Version 0.5.0, see `CHANGELOG.md`.

| Node | What it is for |
|---|---|
| 1C:Enterprise | Everything you do in 1C: records, registers, products, reports, files. Also as a tool of an AI agent |
| 1C:Enterprise Trigger | Starts a workflow when records change in 1C |
| 1C:Enterprise Connector Trigger | Lets 1C call n8n, when n8n cannot reach 1C |
| 1C:Enterprise Exchange Trigger | Receives the catalog, prices and stock that 1C sends to a website |

**Contents:** [Choose your way](#choose-your-way) · [First five workflows](#your-first-five-workflows) · [Operations by
task](#operations-by-task) · [The 1C extension](#the-1c-extension) · [AI agent](#ai-agent) · [Security
checklist](#security-checklist) · [Limits](#limits) · [When something fails](#when-something-fails) · [Exchange with a
website](#exchange-with-a-website) · [From versions 1 and 2 to 3](#from-versions-1-and-2-to-version-3) · [Tested or
not](#tested-expected-not-possible) · [Development](#development)

**1C's words:** a *catalog* is a list, such as items or customers. A *register* is a table of stock, prices or
movements. To *post* a document is to make it count: it then moves stock and money. *Designer* is 1C's Конфигуратор. In
the lists customers are Контрагенты (Counterparties), items Номенклатура (Products), an order Заказ клиента (Sales
order), and a warehouse Склад (Warehouse).

## Choose your way

| Your 1C | Your way | What works |
|---|---|---|
| n8n can open an address of 1C: in the same network, or over https | [Set up 1C for OData](#set-up-1c-for-odata) | Everything |
| 1C has a web server inside the firm, but n8n is outside | [1C without a public address](#1c-without-a-public-address) | Everything |
| There is no web server at all | [1C without a public address](#1c-without-a-public-address) | Reports, print forms, files, queries, events. No records, registers or products |
| Nobody may add an extension to 1C | [Without the extension](#without-the-extension) | Records, registers, products, a simpler trigger |
| A Basic licence, or no web access, but an exchange with a website | [Exchange with a website](#exchange-with-a-website) | 1C sends catalog, prices and stock |

By 1C's administrator guide a Basic licence allows no web services and no extensions.

### Install the package in n8n

1. n8n 3 loads a package that it has not verified only when it is started with `N8N_UNVERIFIED_PACKAGES_ENABLED=true`.
2. Open **Settings > Community nodes**, press **Install a community node** and enter `@polidataverse/n8n-nodes-1c`.
3. In a workflow press **+** and type `1c`. You see 1C:Enterprise and its triggers.

From the command line, for the official Docker image with `/home/node/.n8n` on a volume:

```bash
docker exec -u node <container> sh -c 'mkdir -p ~/.n8n/nodes && cd ~/.n8n/nodes && npm install --omit=peer --legacy-peer-deps @polidataverse/n8n-nodes-1c'
docker restart <container>
```

Never use a plain `npm install`: it adds a second `n8n-workflow`, and n8n's own errors then show as "Internal error in
the 1C node". In queue mode install the same version on the main process, every worker and every webhook process.

### Set up 1C for OData

The direct way: n8n opens the address of 1C. OData is 1C's own web interface for data.

**The 1C administrator:**
1. In Designer open **Администрирование > Публикация на веб-сервере** (Administration > Publish to web server). Tick
   **Публиковать стандартный интерфейс OData** (Publish the standard OData interface). On the tab **HTTP сервисы** (HTTP
   services) tick **Публиковать HTTP сервисы расширений по умолчанию** (Publish extensions' HTTP services by default).
   Press **Опубликовать** (Publish). *You see* 1C at the new address in a browser.
2. [Install the extension](#the-1c-extension) and clear its Safe mode. *You see* it in the list of extensions.
3. Create a 1C user for n8n, with a Latin name and a password that never expires. Give it a role for what n8n needs and
   the role **Доступ к сервису n8n** (Access to the n8n service). In a configuration with a list Users (Пользователи)
   create the user there, not in Designer: else printing, files and some saves fail.
4. Give n8n an https address: a proxy with a certificate in front of the web server, or a tunnel. Plain `http` works
   only inside your own network, and the password then travels unencrypted.
5. Hand over the address, the user, the password and the time zone of the 1C server.

**The n8n user:**
1. Create the credential **1C:Enterprise OData API**. Connection: Direct. Publication URL: the address, such as
   `https://1c.example.md/trade`. Fill in Username, Password and 1C Time Zone, such as `Europe/Chisinau`. Access: Read
   only, or Read and write if n8n shall change something. *You see* "Connection tested successfully", or that 1C "shows
   no objects yet". Then step 3 helps.
2. Add the node **1C:Enterprise**, choose **System > Check Connection** and press **Execute step**. *You see* a list
   `problems`. Each line says what is wrong and what to do. An empty list means that all is well.
3. A new 1C shows no objects to OData. Choose **System > Publish Objects**, then All Catalogs, All Documents and All
   Registers. Run it with **Preview Only** on, read the list, turn Preview Only off and run it again. Use the login of a
   1C administrator for this step only, with Access: Read and write. *You see* `saved: true`, and soon the objects.
4. Choose **Record > Get Many** and an object, such as customers. *You see* your own data. Compare one stock figure and
   one price with a report in 1C before you rely on them.

**The fine print, for the administrator:**
- The publication's `default.vrd` must hold these lines. `webinst` writes the first one with `enable="false"`: change
  that and restart the web server. On a 1C that allows one session write `reuseSessions="dontuse"`.

  ```xml
  <standardOdata enable="true" reuseSessions="autouse" sessionMaxAge="20" poolSize="10" poolTimeout="5"/>
  <httpServices publishByDefault="false" publishExtensionsByDefault="true"/>
  ```

- Use a publication of its own for n8n, and platform 8.3.27.1644 or later. Never write a user and password into its
  connection string (`Usr=…;Pwd=…`): every caller would then get in as that user.
- The role of the user is the real limit on what n8n and an AI agent can read. The right to read is enough. PDF and
  Excel files need the right Вывод (Output). Leave out the right to delete.
- 1C lists every published object to every user, also to one who may read no data. Check Connection tells the two apart.
  After an update of the configuration look at the list of published objects again.
- IIS refuses addresses with more than 2,048 bytes of parameters, and a search of four words can need 2,800. Set
  `requestLimits maxQueryString` in the publication's `web.config` to 8192.
- A proxy must pass the address as it is: 1C does not read `+` as a space, and refuses unknown parameters (501).
- A self-signed certificate: start n8n with `NODE_EXTRA_CA_CERTS=/path/to/ca.pem`. Nothing skips the check. With
  `N8N_SSRF_PROTECTION_ENABLED=true` add 1C to `N8N_SSRF_ALLOWED_IP_RANGES` or `N8N_SSRF_ALLOWED_HOSTNAMES`. For
  Cloudflare Access fill both Cloudflare fields of the credential with a service token.
- Keep the virtual-table parameters on Query string, unless an error names the other styles. Balances and turnovers
  cannot notice that 1C ignores them: that is why step 4 compares figures.

### 1C without a public address

1C calls n8n, so the firm opens no port. It needs the extension with Safe mode off. Each base has its own connector.

**The 1C administrator, first half:**
1. [Install the extension](#the-1c-extension) and clear its Safe mode. Give the role **Доступ к сервису n8n** (Access to
   the n8n service) to yourself and to the 1C user of n8n. Close 1C and open it again.
2. Press Shift+F11, enter `e1cib/app/Обработка.n8n_Соединитель` and press **Перейти** (Go). *You see* the form **Связь с
   n8n** (Connection to n8n). It is also under Функции для технического специалиста (Advanced tools) > Обработки (Data
   processors). Without the role 1C does not show it.
3. Press **Создать ключ** (Create a key). *You see* a key of 64 characters. 1C shows it once. Pass it on in a safe way.

**The n8n user:**
1. In an empty workflow add **1C:Enterprise Connector Trigger**. Create its credential **1C Connector API** and paste
   the key. Press **Publish**. The workflow needs no other nodes.
2. Open the node, open **Webhook URLs** and copy the **Production URL**. Give it to the administrator.

**The 1C administrator, second half:**
1. In the same form paste the address into **Адрес из узла 1C Connector** (Address from the 1C Connector node).
2. Choose the user in **Пользователь 1С для n8n** (1C user for n8n). Whoever has the key can act as this user, so take
   one with only the rights that n8n needs.
3. Fill in **Адрес этой базы на веб-сервере, если он есть** (Address of this base on the web server, if there is one),
   such as `http://localhost/trade`. Publish it as in [Set up 1C for OData](#set-up-1c-for-odata), steps 1 and 3.
   Without a web server leave it empty.
4. Press **Сохранить и включить** (Save and switch on). *You see* a green line: "Включено, n8n отвечает…" (On, n8n
   answers…). If a check fails, nothing is switched on, and a red line says why.

**The n8n user, at the end:** create the credential **1C:Enterprise OData API**. Connection: Through the 1C Connector.
Connector URL and Connection Key: the same address and key. Username and Password: those of the chosen 1C user. *You
see* "Connection tested successfully", at the latest after two minutes. Go on with steps 2 to 4 of the direct way.

**Good to know:**
- Without a web server everything runs as the user chosen in 1C, and another Username is refused. Records, registers and
  products answer "This 1C has no web server…", and the trigger gives only the keys of the records. To end the access
  press Switch off or change the user: the role does not count there. With a web server every user needs the role.
- On a 1C server nobody has to be logged in. A file base needs 1C open on one of the computers; a request there can wait
  about 3 seconds, and a long report holds up the other background jobs of that window.
- **Before an update of 1C** press **Выключить** (Switch off) or block new sessions: else 1C refuses exclusive mode.
- A copy or a moved base switches the connector off by itself, and the form asks whether this is the working base. In a
  file base this also happens once for each computer that opens the base by another path.
- **n8n needs https,** and 1C checks its certificate against the list of its operating system. Plain `http` works only
  straight from your own network, when 1C calls n8n by a private name or address and n8n's own webhook address
  (`WEBHOOK_URL`) is a private `http` one too. A proxy must send `X-Forwarded-Proto` and `X-Forwarded-For`, with
  `N8N_PROXY_HOPS` set in n8n: else, if it also serves `http`, a call from outside can look like one from your network.
- Switch off and new settings count from 1C's next call to n8n; a request for which 1C already waited can still run, up
  to 25 seconds later. A request during which 1C is cut off ends after up to three minutes, with "not known".
- n8n must have one process for webhooks. The connector starts no executions.

### Without the extension

Records, registers, products and calls of HTTP services work with OData alone.

**The 1C administrator:** steps 1, 3, 4 and 5 of [Set up 1C for OData](#set-up-1c-for-odata), without the role for n8n.
Then choose the objects that OData shows. With 1C's Standard Subsystems Library: Администрирование (Administration) >
Синхронизация данных (Data synchronization) > the settings of the standard OData interface. In any other configuration
your 1C partner calls `УстановитьСоставСтандартногоИнтерфейсаOData` once, with a list of objects.

**The n8n user:** steps 1, 2 and 4 of the direct way. *You see* one line in `problems`, about the missing extension.

What else is different: lists show technical names split into words, not 1C's titles. A posted document cannot be
changed in one step. The trigger finds documents by their date or compares records.

## Your first five workflows

Each one is ready in [`examples/`](examples). Download the file, open an empty workflow and choose **⋯ > Import JSON**.
If n8n asks about an AI tool, press Skip. Open **⋯ > Settings** and set the time zone: the import does not take it from
the file. Then in each 1C node:

1. Choose your credential. **Then look at Object and at the fields of the filters: n8n may empty them** at each change.
2. Choose your own objects. The files use names that many trade configurations have, such as `Document_ЗаказКлиента`.
3. Press the round arrow beside **Values to Send,** or choose Refresh Setting List in the menu ⋯ of Found in This 1C.
   Fill in what is empty. If a list shows an error, close the node and open it again. It may then show all fields: those
   that you leave empty are not sent.

### 1. Website order with customer

File: [`website-order.json`](examples/website-order.json). Access: Read and write. The website sends one order:

```json
{ "order_number": "1042", "customer": { "name": "Beta Test SRL", "fiscal_code": "1000000000001" },
  "items": [{ "sku": "SM-A155F", "quantity": 2, "price": 3999 }] }
```

1. **Webhook:** name the node `Order from the Website`, for the expressions below. Method POST. Authentication: Header
   Auth, else anybody could send you orders.
2. **If** `{{ (String($json.body.customer.fiscal_code ?? '').replace(/\D/g, '').match(/^\d{13}$/) ?? [''])[0] }}` is
   empty, go to step 5. Only a whole code counts: 13 digits, as in Moldova. So `MD 1003 600 012345` finds its customer,
   and `0` or two codes in one field are no code. For another country change 13 in every place.
3. **1C: Record > Get Many.** Object: customers. Filters: the fiscal code Equals the same expression. In the node's
   Settings turn on Always Output Data.
4. **If** `{{ $json.Ref_Key }}` is not empty, go to step 6. Else:
5. **1C: Record > Create** the customer. Fields: the name and the digits of the code. Source ID, ready to copy:

   ```
   {{ (String($('Order from the Website').item.json.body.customer.fiscal_code ?? '')
       .replace(/\D/g, '').match(/^\d{13}$/) ?? [''])[0]
     ? 'shop-customer-code-' + (String($('Order from the Website').item.json.body.customer.fiscal_code ?? '')
       .replace(/\D/g, '').match(/^\d{13}$/) ?? [''])[0]
     : $('Order from the Website').item.json.body.order_number
       ? 'shop-customer-order-' + $('Order from the Website').item.json.body.order_number : '' }}
   ```

6. **1C: Record > Create** the order.
   - Source ID: `shop-order-{{ $('Order from the Website').item.json.body.order_number }}`.
   - Drag `Ref_Key` of the customer onto the field Клиент (Customer).
   - Drag the fields of the *first* row of `items` onto the columns of the table: `quantity` and `price`. n8n writes
     `items[0].price`. In a table column `[0]` stands for every row.
   - Name the item by its article, with the name of that field in your 1C:
     `{{ { Артикул: String(… .items[0].sku ?? '').trim() } }}`. The sku alone is enough only with the extension, and where 1C itself searches items by their article.
   - Post Document: off. The order is then a draft that a person can check.
7. **Respond to Webhook** with the number of the order.

*You see* the order in 1C with all its rows, and their number in `_rows`. An order without its number, items, a quantity
or a price stops, and the website gets status 500. So does one whose fiscal code two customers in 1C have, and with the
extension a new customer without a name. Then send the order again: a customer that was already saved is not doubled,
and an order that 1C has stays as it is, also when the new rows are others. The answer then says `repeated: true`.

- **The node counts no sums, no VAT and no total,** as 1C's own window often does. The example gives the sum of each row
  and the total by expressions. Add what else you need, and compare the first order with one made by hand.
- **Do not use Create or Update here:** anybody can type the fiscal code of a firm and would so rename it in your 1C.
  The example keeps the typed name and code as a comment of the order.

### 2. Stock and price for a chat

File: [`stock-and-price-chat.json`](examples/stock-and-price-chat.json). Access: Read only.

1. **Chat Trigger.** In its options Response Mode is "When Last Node Finishes".
2. **1C: Product > Get Many.** Search Text: `{{ $json.chatInput }}`. Limit: 5. The field **Found in This 1C** fills
   itself. A red field is a question: choose the price type, and type the currency, such as MDL. Option Stock Display:
   In Stock or Out of Stock, so that customers do not see quantities. In Settings turn on Always Output Data.
3. **Edit Fields** makes one text of all products and returns it as `output`. Take this node from the file: its
   expression is long, and Execute Once is on in its Settings.

*You see*, after **Open chat** and `samsung a15`: "Смартфон Samsung Galaxy A15, in stock, 2999 MDL". It understands a
name, an article or a code, not a sentence. For sentences put an [AI agent](#ai-agent) between.

### 3. Send an invoice as PDF

File: [`invoice-pdf.json`](examples/invoice-pdf.json). Access: Read only. Needs the extension with Safe mode off.

1. **n8n Form Trigger** with two fields, `number` and `email`. Authentication: n8n User Auth, so that only people with a
   login to your n8n can open it. Keep it so: the form sends any invoice to any address.
2. **1C: Record > Print.** Object: the document. Record: By Key, Number or Name, `{{ $json.number }}`. Print Form Name:
   choose from the list, which has the forms of the Print menu in 1C. Format: PDF.
3. **Send Email** to `{{ … .email }}`, with the option Attachments: `data`.

*You see* the form at its Production URL after you publish the workflow. n8n asks once: press Allow access.

### 4. Message on a new posted order

File: [`new-order-message.json`](examples/new-order-message.json). Access: Read only.

1. **1C:Enterprise Trigger.** Object Names: orders. Trigger On: Posted. Poll Times: Every Minute. Press **Fetch Test
   Event**: *you see* up to five orders that exist, whole, with `_watch`, the way the trigger watches 1C.
2. **Remove Duplicates:** Remove Items Processed in Previous Executions, by `{{ $json.Ref_Key }}`. An order that
   somebody corrects and posts again comes again; this lets each order through once.
3. **Telegram: Send Message.** Text: number, customer and total. Parse Mode: HTML; replace `&`, `<` and `>` in names.

*You see* the message within about a minute after an order is posted. The first poll reports nothing old. Post the order
as another 1C user than the one in the credential: the trigger leaves out what that user does.

### 5. Daily sales report

File: [`daily-sales-report.json`](examples/daily-sales-report.json). Access: Read only. Needs the extension.

1. In 1C open your sales report, set it up as you like it and save the settings under a name, for all users.
2. **Schedule Trigger:** every day at 8:00.
3. **1C: Report > Run.** Report: choose it. Settings: the ones you saved. Period: Yesterday. Format: PDF.
4. **Send Email** with the option Attachments: `data`.

*You see* the report in your mailbox after you press **Execute**. A report that takes long runs as a job in 1C, up to
one hour; [a file base](#limits) can allow less. Format: Rows gives data for a table or a chat instead of a file.

## Operations by task

| You want to | Resource > Operation | Extension | Changes 1C |
|---|---|---|---|
| Read one record with its tables | Record > Get | | |
| Find records by words or filters | Record > Get Many | for rows of tables | |
| Create an order, an invoice, a customer | Record > Create | | yes |
| Make an invoice from an order, or a copy | Record > Create, Start From | yes | yes |
| Update a record, or create it if it is new | Record > Create or Update | | yes |
| Change some fields | Record > Update | for a posted document | yes |
| Post, unpost, mark for deletion, start a process, complete a task | Record > Change State | | yes |
| Save an order with its customer, all or nothing | Record > Save Several Together | yes | yes |
| Get an invoice as PDF, Excel or text | Record > Print | yes | |
| Stock and price of products | Product > Get Many | | |
| Stock, debts, sales totals, prices, rates, accounting entries | Register > Get Rows | | |
| Write a currency rate or a barcode, or delete one | Register > Save Row, Delete Row | | yes |
| Set prices | Record > Create the document that sets them, with Post Document on; or Register > Save Row, where the prices are in its list | | yes |
| A report as rows, cells, PDF or Excel | Report > Run | yes | |
| Files attached to a record | File > Get Many, Download, Upload | yes | Upload |
| See what works and what is missing | System > Check Connection | | |
| See which objects, fields, reports and print forms there are | System > Describe | for reports, forms, titles | |
| Let n8n see more objects | System > Publish Objects | yes | yes |
| Any data, by a query in 1C's language | System > Run Query | yes | |
| Run a command that your 1C partner added | System > Run Command | yes | maybe |
| Who changed what, and what went wrong | System > Get Event Log | yes | |
| Call a service that your 1C partner made | System > Call HTTP Service | | maybe |

Everything that may change 1C needs a credential with Access: Read and write.

### Naming a record

A field Record, a link in a form, a filter or a parameter takes any of these. If not exactly one matches, the node
stops, and the error names up to five.

- Its key, `Ref_Key` in the output of other 1C nodes, or a link copied in 1C (`e1cib/data/…`).
- Its number, its code or its exact name. With the extension also what 1C itself searches by, such as an article:
  version 3 at once, version 2 only when nothing has this number, name or code.
- Its fields: `{"Артикул": "SM-A155F"}` where 1C does not search by the article,
  `{"Number": "ЗК00-000002", "Date": "2026-11-21"}`, or `{"sourceId": "shop-order-1042"}`.

A contract, a bank account or a characteristic is taken from the client, firm or item in the same data. The node stops
if only another one has it. If several have that name, add the owner, `{"Description": "…", "Owner": "…"}`, or the code.

### Reading

- **Filters** also take fields of linked records and columns of tables. Type them with dots under By Name:
  `Контрагент.ИНН`, or for a link that can hold several kinds `ДокументОснование.Document_ЗаказКлиента.Number`.
  `Товары.Количество` is a condition on the rows of a table; it finds at most 1,000 records.
- **A day without a time is the whole day:** Less Than or Equal `2026-12-31` includes that day. `{{ $today }}` means the
  day too. Dates of other time zones are turned into 1C's time. A report cannot leave out one day with Not Equals.
- **An empty value stops the node.** To find records without a value choose Is Empty; for a field of a linked record it
  also gives those without the link. Not Equals leaves them out. A long comment may allow only Contains.
- **Search Text** takes the first four words, with or without diacritics. `televizor LG` does not find `Телевизор LG`.
  Contains and Starts With compare every sign and space.
- **Order:** documents come newest first. Folders and records marked for deletion come only with their option.
- **Simplify** (on) puts names beside the keys and leaves out empty fields. Contacts come as `Contacts: {"Email": "…"}`,
  added fields as `AddedFields`. Zero and No stay.
- **Nothing found means no item,** so the workflow stops there. Always Output Data in the node's Settings lets it go on.
- If a 1C role shows the user only some records or products, those come, and the first one has `_warnings`.

### Writing

- **Source ID** is the number a record has where it comes from. The key in 1C is made from it, so a second run returns
  the first record with `_replayed: true` and saves nothing. If it gave other values, `_warnings` names the fields, but
  no contacts or added fields. Put the name of the place before the number: a shop and a marketplace may both send
  `1042`. For something that comes again, such as a weekly price list, put the date into it:
  `price-list-{{ $today.toISODate() }}`. A record marked for deletion in 1C stops; one deleted for good is made again.
- **A `{{ }}` that gives nothing in a Source ID or a value to match on stops the node:** it would mean another record.
  If a part may be missing, write all as one `{{ }}`, like `{{ [$json.name, $json.form].filter(Boolean).join(' ') }}`.
- **One order is one input item.** Two items with the same Source ID and different data stop the run before anything is
  saved. Do not use Split Out; join items with the Aggregate node.
- **What the input lacks:** a new record stops when the expression of a field with a star gives nothing, and a new
  document when its tables get no rows. A number that one row lacks stops too, also in Save Several Together: write
  `|| 0`, or 0 in JSON, only where 0 is right. A number column that you leave out altogether is 0 in 1C.
- **Map Automatically** takes input fields by their name in 1C or in the form. A new record stops without a field that
  has a star, and a table at a column that 1C does not know. A document without rows is saved. `_warnings` says so, and
  names other unknown fields. A column Код or Номер is used only to match on, because 1C gives its own code. If you mean
  that one, or the catalog gives none, name the column `Code` or `Number`.
- **Rows of a table:** `[0]` stands for each row; for one value in every row write `.first()`. An update replaces all
  rows in 1C, so the node stops when a column that has a value there is missing in yours. Give 0 for a number to empty,
  or that 1C itself fills in again, and `null` in JSON for any other column. `_warnings` says when 1C had more rows than
  you gave. An empty list deletes nothing; only `{"Товары": []}` in More Fields (JSON) or Save Several Together does.
- **Create or Update** looks for a record with the same Fields to Match On and overwrites the fields you give, or
  creates one. Spaces around the values in the input do not count. If several match, the node stops.
- **Update** changes a posted document and posts it again in one step, with the extension and its Safe mode off.
- **A field left empty is not sent.** To empty it in 1C write `null` in More Fields (JSON). No date means now.
- **Dates** look like `2026-12-26`. For `26.12.2026` write
  `{{ DateTime.fromFormat($json.Date, 'd.M.yyyy').toISODate() }}`. A date cell of Excel may come as a number:
  `{{ DateTime.fromISO('1899-12-30').plus({ days: $json.Date }).toISODate() }}`.
- **Contacts and added fields** need the extension. Use the fields that begin with Contact: and Added:, never the rows
  of their tables. In JSON: `{"contacts": {"Email": null}, "added": {"Credit days": 45}}`.
- **1C checks no required fields over OData.** With the extension a star in the form shows them. `_warnings` lists what
  1C cut and what the input lacked, but for empty texts. A document that 1C refuses to post stays saved as a draft.
- **A record that a colleague has open:** without the extension the change is saved, and the colleague's own save then
  fails. With it nothing is saved. Expected Data Version stops an update of a record that somebody has changed since. With
  Post Document and the extension 1C compares the version and posts in one step, for example after an approval.
- **Operational Posting** works only for a document dated now. Save Several Together never posts that way, so in some
  configurations it can sell goods that are not there.
- **No record is deleted,** only marked. Only Register > Delete Row deletes, one row of a register.

**Save Several Together** takes a list and saves all of it or nothing, up to 200 entries:

```json
[
  { "object": "Catalog_Контрагенты", "sourceId": "shop-client-7", "data": { "Description": "Beta Test SRL" },
    "contacts": { "Email": "info@example.com" } },
  { "object": "Document_ЗаказКлиента", "sourceId": "shop-order-1042", "post": true,
    "data": { "Контрагент": { "sourceId": "shop-client-7" },
      "Товары": [{ "Номенклатура": { "Артикул": "SM-A155F" }, "Количество": 2 }] } }
]
```

Each entry has `object` and `data`, and one of `sourceId` (create once), `match` (a list of fields: create or update) or
`record` (the one to change). More keys: `post`, `basedOn: {"object", "record"}`, `copyOf`, `contacts`,
`added: {"Credit days": 45}`. A row of an information register takes only `object` and `data`. The option Check Only
tries it and saves nothing.

### Registers

- **View: Automatic** reads the balance where there is one, else the turnovers, the latest values or all rows. The list
  says what it means here. Entries shows accounting entries with their analytics.
- **Period:** a balance and the latest values are those at its end. A balance leaves out what is dated this very second.
- **Totals are named after the resource,** such as `ВНаличииBalance` or `СуммаTurnover`. A zero balance gives no row.
- **Group By** says what is counted, such as the customer. When it is empty, the fields in Field Names do, and an amount
  alone gives one total. Accounting totals always come with their account. 1C promises no order: add a Sort. It cannot
  filter a total, such as debts above 1,000: put a Filter node after this one.
- **Save Row and Delete Row** work only for registers that people fill in by hand; else create the document that fills
  it. The same key replaces the row. A number that gets nothing stops Save Row: write `|| 0` only where 0 is right.
- **In a currency rate** fill in Кратность (Multiplier): 1, or the nominal of the bank. With 0 in it 1C cannot count.

### Products

- **Stock** is "in stock minus to ship" where the register has both; the entry without the subtraction is next in the
  list. It is summed over all warehouses, or those you choose, and over sizes and series: a customer who asks for one
  size gets the answer for the item as a whole.
- **Prices** are those of the price type you choose, as of now. Several different prices give `price: null` and
  `priceVaries: true`. A service has `available: null`. A price for a pack comes with `unit`.
- `_source` in the first product says which register, warehouses, company and price type were used.
- **A register is missing in the list?** Publish it with System > Publish Objects, then choose Refresh Setting List in
  the menu ⋯ of Found in This 1C. Do the same after you choose another credential or Do Not Show Prices.

### The trigger

Choose Object Names and Trigger On. The node finds out how to watch; the option Watch By fixes it.

| Way | When | It sees | Limit |
|---|---|---|---|
| 1C Extension | The extension is there, Safe mode off | Every change of documents and catalogs | 1,000 records in one run; then the next poll goes on |
| Document Dates | No extension, only Created or only Posted | New documents by their date | A document dated more than Look Back (24 hours, at most 168) before the newest one is never found |
| Comparing Records | Everything else, and tasks and processes always | Created, Changed, Deleted | 20,000 records of each object; 100 changes in one poll |

- **One record is one item for each poll,** whole and as it is in 1C now, with `_object` and `_events`, such as
  `["created", "posted"]`. With the extension also `_time` and `_user`. Of a deleted record only the key comes.
- **The first poll only remembers what exists.** Changes that n8n made with the same 1C user are left out, so a workflow
  cannot start itself; an option includes them.
- **When 1C did not record everything** (over eight days without a poll, the extension off or installed again), one
  failed execution says so and names the last good poll.
- **The way that was found stays** until you change the objects, the events, the address or Watch By. If you install the
  extension later, add the option Watch By: 1C Extension.
- **Each record is handed over once,** also when an n8n with one main process is killed. If a later node fails, press
  Retry in the failed execution; an Error Workflow tells you of it. On a copy of n8n add the trigger anew: else both
  share one queue.
- No way watches a register, such as prices. Watch the document that sets the prices, or read it on a schedule.
- With `N8N_SCHEDULER_POLL_TRIGGERS_ENABLED=true` also set `N8N_POLLER_DURABLE_CURSORS_ENABLED=true`. This is untested.

For **Document Dates** set the time zone of 1C in the credential, and keep fewer than 10,000 documents inside Look Back:
more are read in parts, one for each poll, and above 20,000 the oldest are dropped. **Comparing Records** does not
report a restored backup, nor a change of more than half of the records (and more than 20) at once: one execution fails.

### Queries, reports, files and services

- **Run Query:** write values as `&Name` and give them under Parameters, never in the text. Name each column with КАК
  (AS). A number of more than 15 digits comes as text, also in reports; Get Many rounds one that has decimals.
- **Report > Run:** Rows come from the report's data, without the code and subtotals of the report. Compare them once
  with Cells. A report that builds its table in code gives only cells and files.
- **Print:** forms made as Word files come as `.docx`, one record at a time. PDF and Excel use the fonts of the 1C
  server: on Linux install the fonts of your forms there. The free Training version cannot save such files. A stamp
  appears only on forms that have a place for it.
- **Upload** stores what it is given, up to 100 MB, except types that 1C forbids. The same file is attached once.
- **Call HTTP Service:** the path is case-sensitive and without a slash at the end. A call is sent once and never
  repeated by the node, but 1C's own web server may send it twice, so the service must bear that.

## The 1C extension

A small free extension of 1C. It changes none of the configuration's own objects. The file is
[`n8n_Polidataverse.cfe`](https://github.com/VladyslavHaina/n8n-nodes-1c/raw/main/extension/n8n_Polidataverse.cfe),
version 1.2.0; its source is in `extension/src`.

**It needs** 1C 8.3.17 or later and a configuration in compatibility mode 8.3.11 or later. Some parts use 1C's Standard
Subsystems Library (БСП), which most configurations have: commands of a partner 2.1.6, print forms 2.3.2, a partner's
reports 2.3.3, files, contacts and added fields 2.4.2, signature and stamp 3.0.2, forms in other languages 3.1.5.

### Install it

A 1C administrator, about ten minutes, first on a copy of the base:

1. Make a backup. Everybody leaves 1C. Stop the workflows and the web server; on a 1C server end the sessions. Otherwise
   1C answers "Ошибка исключительной блокировки информационной базы" (Failed to get exclusive lock on infobase).
2. Open the menu at the top right, **Настройки > Параметры** (Settings > Options), and tick **Режим технического
   специалиста** (Advanced tools). *You see* **Функции для технического специалиста** (Advanced tools) in that menu.
3. Open there **Стандартные > Управление расширениями конфигурации** (Standard > Manage configuration extensions). Press
   **Добавить** (Add), choose the file and restart 1C. *You see* `n8n_Polidataverse` with a tick under Активно (Active).
4. Clear its tick under **Безопасный режим** (Safe mode), and restart 1C.
5. In a distributed base whose exchange carries extensions tick **Используется в распределенной ИБ** (Use in distributed
   infobase). Without it 1C stops the exchange with the other bases.
6. Give the 1C user of n8n the role **Доступ к сервису n8n** (Access to the n8n service). Every user needs it, also one
   with full rights, and the administrator who opens Связь с n8n. In a configuration with the library add the role to
   the user's access profile: the library takes away a role that is in no profile.
7. Start the web server. In n8n run **System > Check Connection**. *You see* `version: "1.2.0"`.

Do not give n8n a user with full rights: the extension shows each user only what his other roles allow. For print forms
of a partner the user also needs the right to read additional reports and data processors.

### Safe mode

1C runs a new extension in Safe mode, which blocks the raised rights that 1C's own code often needs.

| | Safe mode on | Safe mode off |
|---|---|---|
| Queries, reports, reading files, describe, publish, event log | Yes | Yes |
| Saving and posting in one step | 1C may refuse to post for a user without full rights | Yes |
| Print forms | Only built-in forms, for a user with full rights | Yes |
| Attaching files | Only with every right that the library needs | Yes |
| Added fields, partners' reports and commands | May be refused | Yes |
| The trigger by the extension, the connection without a public address | No | Yes |

After you clear it everybody must close 1C and open it again. What is saved in an old window does not reach the trigger.

### Update it

**For 1.2.0 everybody leaves 1C once,** because it adds a register and a scheduled job, which is off. Free the base as
for the installation. Then choose **Загрузка/сохранение > Загрузить** (Load/Save > Load) in the same list; Add refuses a
second copy. Waiting events, Safe mode and the role stay. Check afterwards that the user of n8n still has the role. From
1.0.0 give the role also to users with full rights, and put the user of n8n into the list Users, if there is one.

### Remove it

Switch off the workflows and, in Связь с n8n, the connector. Clear Активно (Active), free the base, and press
**Удалить** (Delete). The queue of events goes with it, and none of the firm's data.

**For the 1C partner:** while the extension is there, the compatibility mode of the configuration cannot be lowered, and
1C has no background update of the base, so a big update needs a time without users. 1C writes each change to a queue in
the same transaction, so none is lost, and n8n confirms what it got. When nobody asks for eight days, 1C stops writing;
what is stored waits until the thirtieth day. One base serves up to 100 triggers. On a file base a save of a watched
object can wait while a user's long posting runs.

## AI agent

Attach the 1C node to an AI Agent or an MCP Server Trigger as a tool. It then shows only six operations: Product Get
Many, Record Get and Get Many, Register Get Rows, Report Run (rows) and System Run Query. All of them only read.

1. Give the agent a 1C user of its own with the fewest rights, and a credential with Access: Read only.
2. Open the node once. **Product** stores there which registers to use; an agent never searches for them.
3. Type the object, the fields, the filters' fields and all options in the node. The model may fill only: Record, Search
   Text, Limit, Period, Start, End, and the values of Filters and Parameters. Write
   `{{ $fromAI('text', 'what the customer asks for') }}` there. The node refuses anything else, and `$json` too.
4. Choose **Field Names** on Record and Register tools. The agent sees only the key and these fields, never tables.
   Totals of a register are counted for them too, so leave Group By empty.
5. Say in the tool's description which languages the names in 1C have, so that the model tries both.

**What protects you, and what does not:**
- The node refuses names that look like personal data or cost: phone, e-mail, address, contact, passport, birth, fiscal
  code, bank account, people, cost, margin, purchase, supplier, pay, staff, password, token, secret, in Russian,
  Romanian and English. **This list is a net, not a lock.** Another name passes. The lock is the role of the 1C user.
- For such data call a sub-workflow with a 1C node. There these rules do not apply, and you decide what the agent gets.
- A tool for one customer must take the customer from a verified chat, never from the model.
- The model gets at most 50 rows (10 products), 200 characters of each text and 16,000 in all. `truncated: true` or
  `more: true` says that there is more. One call has 30 seconds.
- Links, HTML and invisible characters are taken out of 1C's texts. Some pass: a bare domain, a phone number, a link
  with letters of another alphabet. Tell the agent to treat 1C's texts as data and to repeat no links or addresses.
- The model gets no error text of 1C. Set-up faults read "1C is unavailable right now"; the execution has the full text.
- Turn on authentication for the MCP Server Trigger; its default is none. Limit the messages of each chat and the
  agent's Max Iterations.

**Example: a Telegram bot for stock and prices,** in [`telegram-stock-bot.json`](examples/telegram-stock-bot.json). Its
tool is version 1 of the node, whose form asks for the registers: choose a read-only 1C credential, the catalog, the
stock register, the price register and the price type. Create a Telegram and an Anthropic credential. In ⋯ > Settings
set the time zone of 1C, and do not save manual executions, so that test chats are not kept. Set `WEBHOOK_URL` to the
https address of n8n, then publish. When the model fails, the bot sends an excuse and the execution counts as
successful: check `$json.error` with an IF.

## Security checklist

- **Read-only credentials for reading.** Only workflows that write get Access: Read and write, with a 1C user who may
  change only what n8n should. Publish Objects needs an administrator's login once: delete that credential afterwards.
- **Whoever may edit a credential may point it elsewhere.** Give that right to administrators only. A credential sends
  requests only to its own publication, follows no redirects, and works only in the nodes of this package.
- **Outside values go into Parameters, Filters and fields,** never into the text of a query or into Raw Filter.
- **Outside data never overwrites a customer, a product or a price.** Look the record up; create it only if missing.
- **Treat texts from 1C as untrusted.** In a normal workflow they come as 1C stores them, also in `details` of a failed
  item. Escape them before a page, a Telegram message or a model gets them.
- **An event is a hint.** Read the record before you act: whoever can run code in 1C can fake an event.
- **Webhooks and forms need Authentication.** Check files from customers before you attach them in 1C.
- **The connection key is as strong as a password.** 1C keeps only its own half, so a copy of the base cannot act as
  n8n. It can act as 1C and so get the password of n8n's 1C user: after a copy left trusted hands create a new key. With
  a web server 1C still checks user and password for every request. Without one the key alone opens what this user may.
- **A trial run (Check Only) runs 1C's own posting code** and takes everything back, but not what it sends elsewhere.
- **Raised rights.** The extension works with the rights of the 1C user who calls it. It raises them in twelve places,
  none of which touches data of the firm: its queue of events (three), the list of forbidden file types (one), the
  numbers for Check Connection (two), and the connector's settings, jobs, blocked sessions, switch and address (six).
- **n8n:** keep `N8N_LOG_LEVEL` at info or above, exclude the Execute Command node, prune execution data, and with
  `HTTP_PROXY` add local 1C hosts to `NO_PROXY`. Test the agent's rules again after an upgrade of n8n.

**Personal data.** The nodes send data only to your 1C and send no telemetry. What they read stays in n8n's execution
data: set how long it is kept and who may see it. The trigger keeps only keys with dates or versions. The queue in 1C
holds keys, times and names of 1C users. Whatever a tool returns goes to the provider of the model: you need an
agreement with it and a line in your privacy notice. The agent's rules do not stop names of customers.

## Limits

- **The extension:** 200 records in one save, 100 in one print, 200 for a command, 100 MB for a file, 1,000 log lines,
  5,000 objects in one trigger.
- **The node:** 1,000 rows with Limit, 100,000 and 200 MB with Return All (choose Field Names for long lists), 32 MB for
  one answer, 2 requests at a time for each credential. The last row of a cut report or total has `truncated: true`.
- **The connector:** 50 waiting requests, 5 minutes for one request, four at a time on a 1C server, one in a file base.
- **A file base serves one request at a time.** One long request makes everybody wait, also colleagues in the browser.
  Run big reads at night and post at most about 20 documents in one save. Behind a web server with several processes, as
  Apache on Linux has by default, a report must be ready in 3 minutes. For a longer one use one process or a 1C server.
- **A 1C that allows one session** (Training version, some free licences) refuses requests that come together. The node
  repeats a read. For a write turn on Retry On Fail; with a Source ID that is safe.
- **Before 1C is updated or restored,** stop the workflows and restart the web server, also after a restore.

## When something fails

1. Run **System > Check Connection** and read `problems`. Send the whole result to whoever helps you.
2. An error of the extension ends with a request number. Search 1C's event log (Журнал регистрации) for it: that entry
   has 1C's full reason, also for a missing right.
3. With On Error set to continue, a failed item has `error`, the node's text, and `details`, 1C's reason.
4. **ECONNREFUSED or EHOSTUNREACH:** n8n reaches no server at this address. Check host and port. If n8n runs in Docker,
   `localhost` is n8n itself: use the IP address or the name of the computer.
5. **1C rejected the user name or password,** although both are right: a base without users rejects every name, so
   create the user first. After some wrong passwords 1C may refuse the user for a few minutes.

## Exchange with a website

Trade Management, Small Business (УНФ) and Retail can send the catalog, prices and stock to a website in the format
CommerceML 2. The **1C:Enterprise Exchange Trigger** takes the place of the website.

1. Add the trigger to a workflow. In its credential **1C Exchange API** enter a user name that is hard to guess, without
   `:`, and a random password of at least 20 characters. Publish the workflow and copy the secret Production URL.
2. In 1C open **Обмен с сайтом** (Exchange with websites) and add an exchange. Enter that URL and the login.
3. Turn off zip, pictures, orders, and "Выгружать файлы без ожидания подтверждения импорта сервером" (Export files
   without waiting for the server to confirm the import): with it on, 1C never asks n8n to import. Export full offers.
4. *You see* one execution for each file that 1C sends.

- **https is required.** Plain `http` works only as for [the connector](#1c-without-a-public-address): straight from
  your own network, with a private `WEBHOOK_URL`. A proxy must send `X-Forwarded-Proto` and `X-Forwarded-For`; set
  `N8N_PROXY_HOPS` to the number of proxies, and open n8n's port only to the proxy. In nginx set
  `client_max_body_size 10m;`. Run one webhook process.
- Each item has `kind` (group, product, property, priceType, warehouse, offer) and `fileKind`. In `offerChanges` an
  empty price list or a missing quantity means "not sent", not zero. Delete goods only on `deleted: true`.
- 1C is told "success" before the workflow runs and does not send a file again. So turn on Retry On Fail.
- 1C gets 401 for a wrong login, 403 for plain http from outside, 429 after 10 wrong logins from one address in 15
  minutes, and 503 when the password in n8n is too short.
- At most 500,000 items and 128 MB for each file, 4 sessions at once, UTF-8 or windows-1251. A file of 128 MB needs up
  to 1 GB of memory. Do not save successful executions of this workflow: each one holds every item.

## From versions 1 and 2 to version 3

A node that you add now is version 3. Nodes in your workflows stay as they are, with their form and their results, and
all versions run side by side. Nobody has to move. To move a step, add the node anew and set it by this table.

| Versions 1 and 2 | Version 3 | What is new in the fields |
|---|---|---|
| Record: Get | Record: Get | Key → Record. Include Names → Simplify. Include All Tables, Tabular Sections → Table Names; without it all tables come |
| Record: Get Many, Search | Record: Get Many | Combine Filters → Must Match. Search and filters together. Diacritics are always ignored. Documents come newest first |
| Record: Create | Record: Create | Idempotency Key → Source ID. Data → More Fields (JSON). Post the Document → Post Document |
| Record: Update | Record: Update | Key → Record. Post Again is always on and needs the extension |
| Record: Post, Unpost, Set Deletion Mark | Record: Change State | New State: Posted, Unposted, Marked, Not Marked; new: Started, Completed |
| Record: Save Several Together | the same | Check Required Fields is gone: a document is checked when it is posted. New keys in the entries |
| Register: Get Balance, Turnovers, Balance and Turnovers, Latest and First Values, Get Records | Register: Get Rows | View. Conditions → Filters. Dimensions → Group By. Start and End Period → Period |
| Register: Save Row, Delete Row | the same | Row (JSON) → a form |
| Product: Check Availability | Product: Get Many | 21 settings → Found in This 1C. Max Products → Limit. One item for each product |
| Query: Run | System: Run Query | Parameters need no type |
| Report: Run | Report: Run | Variant → Settings. Result → Format. Report Filters and Parameters → Filters |
| Report: Get Many, Describe; Print Form: Get Many; Metadata: List Objects, Describe Object | System: Describe | Object empty = the list of everything |
| Print Form: Print | Record: Print | Keys → Record, and the option More Records |
| File: Get Many, Download, Upload | the same | File Object and File Key → File |
| Metadata: Check Connection; HTTP Service: Call | System: Check Connection, Call HTTP Service | |

- **No doubles:** a record that version 2 made with an Idempotency Key is found by version 3 with the same Source ID.
- **In Filters** a day is the whole day in version 3, and an empty value stops the node. In versions 1 and 2 a day means
  midnight, and an empty value finds the records without one.
- **Stock** in version 3 takes off what is reserved to ship, where 1C has it. Before, you chose that yourself.
- **The trigger:** a new one is version 2. Version 1 gives two items for an order that is saved and posted at once,
  version 2 one. A new trigger starts from now: publish it before you switch off the old one.

## Tested, expected, not possible

**Tested for 0.5.0**
- More than 1,200 unit tests against a simulated 1C, on every push, and n8n's strict lint.
- Real 1C 8.3.27 on Linux with Apache 2.4: 195 automatic tests. By hand also prints, files, reports, contacts, commands
  and saves, in file bases and on a 1C server with PostgreSQL, with Safe mode on and off, and the library 3.1.12.
- Real n8n 3.7.6 with real 1C: orders with customers, products, the tools of an agent, the trigger while n8n was killed
  and 1C was slow, and the connection without a public address, with and without a web server.
- 50,010 products with stock and prices in 1.4 to 6 seconds. 106,000 orders.
- The five examples: imported in the editor of n8n 3.7.6, set up as their steps say, and run against real 1C.

**Expected to work, not tried**
- 1C 8.3.17 to 8.3.26, Windows with IIS, Microsoft SQL Server, a bought licence.
- The Russian edition of 1C's library: its names were compared with the published source. Contacts, added fields,
  commands, partners' reports, language and stamp are the largest part that nobody ran there.
- The product finder and the forms in Trade Management, Retail, Accounting and the configurations for Moldova.

**Not possible**
- Deleting records, writing to constants or to registers that documents fill, stock by size or colour, orders to 1C and
  pictures over CommerceML, running code in 1C, managing 1C users.

**Not tested**
- n8n in queue mode, n8n Cloud, n8n 2 since 0.3.0. The connector with several webhook processes does not work.
- A real exchange of 1C with the Exchange Trigger, a real bot with a real model, saves in 1C over COM or in the ordinary
  application, 1C 8.5, rented 1C.

## Development

```bash
npm ci && npm run build && npm run lint && npm test && npm run test:e2e
```

The end-to-end test needs Docker, the local image `n8nio/n8n:3.7.6` and the free ports 15678, 18445 and 18444. CI runs
all of this on each pull request, with n8n's own package scan. The tests are `.cts` files and import each other as
`.cjs`, because n8n's strict lint takes every `.ts` file for a node; so keep no `.ts` files in `.real-1c` either.

To release, set the version in `package.json` and `CHANGELOG.md`, merge, and push a tag with the version alone, such as
`0.5.0`. GitHub Actions publishes it to npm with provenance.

**The extension.** `extension/src` is XML and 1C code, as Designer writes it. `extension/build.sh` makes the `.cfe` with
1C's `ibcmd`. `test/real-1c/trade/extension.sh safe` or `unsafe` checks it with 1C and loads it into the test base. To
change it raise the version in `Configuration.xml`, `n8n_Сервис` and `nodes/OneC/actions/metadata.ts`, and build it.

**Tests against a real 1C:** `npm run test:real`. It needs Docker, curl, python3 and the container `onec-real`, and it
rebuilds the test bases there. To set the container up:

1. Get `setup-training-8.3.27.1688-x86_64.run` and the example "Sales Invoice Document" (`.dt`) from 1c-dn.com with your
   own account. Keep both, and the image, out of this repository: 1C's licence does not allow passing the platform on.
2. Build the image, put the files in place and start the container. It has no passwords: keep its port on 127.0.0.1.

   ```bash
   docker build --platform linux/amd64 --build-context installer=/folder/with/the/installer -t onec-training:8.3.27.1688 test/real-1c
   mkdir -p .real-1c/data/bin .real-1c/data/examples && cp test/real-1c/onec.sh .real-1c/data/bin/ && cp /path/to/the/example.dt .real-1c/data/examples/sales-invoice.dt
   docker run -d --name onec-real --platform linux/amd64 -p 127.0.0.1:18080:80 -v onec-bases:/bases -v "$PWD/.real-1c/data:/data" --entrypoint bash onec-training:8.3.27.1688 -c "grep -q '^ServerName' /etc/apache2/apache2.conf || echo 'ServerName localhost' >> /etc/apache2/apache2.conf; apache2ctl start; exec sleep infinity"
   test/real-1c/trade/build.sh && test/real-1c/sales/build.sh
   ```

3. A run that breaks off leaves a base half built: run its `build.sh` again.

`connector.test.cts` runs only with `ONEC_CONNECTOR_URL`, `_KEY`, `_USER` and `_PASSWORD` of a base that is connected to
a real n8n. `ONEC_CONNECTOR_CODE` adds the tests that need a service which runs 1C code. Never add such a service here.

## License

MIT, see `LICENSE`.
