# @polidataverse/n8n-nodes-1c

n8n nodes for 1C:Enterprise 8.3. Read catalogs, documents and registers. Answer "is this item in stock, and at what
price?" from an AI chat bot. Create and post documents. Start a workflow when something changes in 1C. Receive the
catalog, prices and stock that 1C sends to a website.

One node, two levels. With 1C's own OData interface alone it reads and writes records and registers. With a small
free extension installed in 1C, the same node also runs queries and reports, makes PDF and Excel files of invoices,
handles attached files, saves several records in one transaction, and reacts to every change.

Version 0.4.0: see `CHANGELOG.md`. MIT licence. Tested in n8n 3 against a simulated 1C, and against real 1C bases on
platform 8.3.27. See How it was tested for what that covers and what it does not.

## Start here

Two people set it up, first on a copy of the base. **Metadata > Check Connection** of the node checks each step: its list
`problems` says what is still wrong and what to do, and is empty at the end. The n8n user does his steps 1 to 3 as soon
as the publication exists. In 1C's words a *catalog* is a list such as goods or clients, a *register* a table of stock,
prices or movements, and to *post* a document means to write its movements.

| | The 1C administrator | Check Connection then shows |
|---|---|---|
| 1 | Publish the base for n8n in Designer. Tick OData and "Publish extensions' HTTP services by default" | An answer in place of an error |
| 2 | [Choose the objects](#set-up-1c-for-odata) that OData shows | Their number by kind in `publishedObjects` |
| 3 | Create a 1C user for n8n, in 1C's list Users if there is one, with a role for what n8n needs | No 401; with the extension, `extension.objects` counts what the user may read and change |
| 4 | Serve the publication over HTTPS | The same from the server of n8n |
| 5 | With nobody in the base and the web server stopped, [add the extension](#the-1c-extension). Then start the web server | `extension.installed: true` and its `version` |
| 6 | Give the user of n8n the role **Access to the n8n service** | No "The 1C user may not use the extension" |
| 7 | For posting, printing, files or the trigger by events, clear Safe mode of the extension. Users then open 1C again | `extension.safeMode: false` |
| 8 | In a distributed base, tick "Use in distributed infobase" for the extension | No sentence about a distributed base |

Without the extension, leave out steps 5 to 8; `problems` then keeps one sentence about it.

| | The n8n user | Check Connection then shows |
|---|---|---|
| 1 | [Install](#install) the package | `nodeVersion` |
| 2 | Create the credential **1C:Enterprise OData API**: address, user, password, access, 1C Time Zone. Press Test | `access`, and no sentence about the clock |
| 3 | Add the node **1C:Enterprise**, choose Metadata and Check Connection, and run it | `problems: []`, or what to pass on to the 1C administrator |
| 4 | Read some records: Record, Get Many, an object such as `Catalog_…`. Compare one stock and price with a report in 1C | Nothing new: this checks the figures |

## Which path fits your base

| Your 1C base | Use |
|---|---|
| Has a web publication with OData (any configuration) | The **1C:Enterprise** node with the **1C:Enterprise OData API** credential |
| Trade Management, Small Business (UNF) or Retail, with no publication | The **1C:Enterprise Exchange Trigger**. 1C's built-in exchange with a website sends the catalog, prices and stock to n8n; keep them in an n8n Data Table |
| Accounting only, with no publication | Ask your 1C partner to publish OData. Accounting configurations usually have no exchange with a website |
| A basic version (1C's Basic licence) | Only the **1C:Enterprise Exchange Trigger**, where the configuration has an exchange with a website. By 1C's administrator guide the Basic licence allows no Internet services, which OData and HTTP services are, and no extensions |

## What is in the package

| Node | What it does |
|---|---|
| 1C:Enterprise | **Record:** get, get many, search, create, update, set deletion mark, post, unpost. **Register:** get records, latest values, first values, balance, turnovers, balance and turnovers; save or delete a row of a register that no document writes to. **Product:** check availability (stock and price). **Metadata:** check the connection, list objects, describe an object. **HTTP Service:** call a custom `/hs/` service of the same publication. It also works as an AI agent tool, for reads only |
| 1C:Enterprise, with the 1C extension | **Query:** run. **Report:** get many, describe, run. **Print Form:** get many, print. **File:** get many, download, upload. **Record:** save several together |
| 1C:Enterprise Trigger | Starts a workflow for new documents by their date; for new, changed and deleted records of one object; or, with the 1C extension, for every save, posting and deletion of many objects |
| 1C:Enterprise Exchange Trigger | Receives CommerceML 2.x files from 1C's exchange with a website |

| Credential | Holds |
|---|---|
| 1C:Enterprise OData API | Publication URL, 1C user and password, access (read only, or read and write), the time zone of the 1C server, the virtual-table parameter style, an optional Cloudflare Access service token |
| 1C Exchange API | The user and password set in 1C's exchange settings |

The nodes are listed under Finance & Accounting and Sales in n8n's node panel. As an AI agent's tool, the node is
under Other Tools.

## Install

Made for n8n 3 and tested on 3.7.6 and 3.8.2. It also ran on n8n 2.48.4 until 0.3.0; new versions
are not tested on n8n 2. Keep n8n's Execute Command node excluded: one security advisory on it has no fix. Run the
end-to-end test (see Development) on another version of n8n before you move a client to it.

From version 3 on, n8n loads a package that it has not verified only with `N8N_UNVERIFIED_PACKAGES_ENABLED=true`.

In n8n, open **Settings > Community Nodes**, choose **Install** and enter `@polidataverse/n8n-nodes-1c`. Once n8n has
verified the package, it can also be added from the nodes panel, on n8n Cloud too. From the command line:

```bash
mkdir -p ~/.n8n/nodes && cd ~/.n8n/nodes && npm install --omit=peer --legacy-peer-deps @polidataverse/n8n-nodes-1c
```

Then restart n8n. Never install it with a plain `npm install`: npm would add a second copy of `n8n-workflow`, and
n8n's own errors would then show as "Internal error in the 1C node".

In Docker (the official `n8nio/n8n` image, with `/home/node/.n8n` on a volume):

```bash
docker exec -u node <container> sh -c 'mkdir -p ~/.n8n/nodes && cd ~/.n8n/nodes && npm install --omit=peer --legacy-peer-deps @polidataverse/n8n-nodes-1c'
```

```bash
docker restart <container>
```

In queue mode, install the same version on the main process, every worker and every webhook process.

## Set up 1C for OData

1. **Publish the base for n8n only.** In Designer: Administration > Publish to web server. Tick "Publish the standard
   OData interface" and, for the extension, "Publish extensions' HTTP services by default" on the tab HTTP services.
   Use a separate publication that nothing else uses. Its `default.vrd` must hold:

   ```xml
   <standardOdata enable="true" reuseSessions="autouse" sessionMaxAge="20" poolSize="10" poolTimeout="5"/>
   ```

   On a 1C that allows one session, such as the Training version, write `reuseSessions="dontuse"`: see Traps on the
   1C side. A publication made from the command line with `webinst` gets this line with `enable="false"`: OData
   stays off until you change it and restart the web server. Never put a user and password into the publication's
   connection string (`Usr=...;Pwd=...`): every caller would then get in as that user.
2. **Choose what OData shows.** Since compatibility mode 8.3.5 the list starts empty: a newly published base shows
   no objects until 1C code calls `SetStandardODataInterfaceContent()` with the list of objects. Configurations
   built on the standard library have a ready tool for it: Administration, Data synchronization, Standard OData
   interface settings (Настройки стандартного интерфейса OData); the library's English edition calls it the data
   processor `SetUpStandardODataInterface`. In any other configuration your 1C partner calls the function from an
   external data processor or from the configuration's own code, as the test base of this package does:

   ```bsl
   Content = New Array;
   For Each MetadataObject In Metadata.Catalogs Do
       Content.Add(MetadataObject);
   EndDo;
   SetStandardODataInterfaceContent(Content);
   ```

   The credential test tells you when nothing is published. Check the list again after a configuration update.
3. **Create an integration user.** In a configuration with 1C's Standard Subsystems Library create the user in 1C's own
   list Users, not in Designer, or printing, files and some saves fail. Use a Latin login. Give it a role that allows
   only what n8n needs: the role is the real limit on what n8n and any AI agent can read. If a role limits the user to
   some records, 1C refuses a whole list. Add the option Only Records the User May Read, and 1C leaves out the others.
   An AI tool always reads records that way, but balances, turnovers and slices only with the option. Check five things:
   - The Read right on an object is enough to read it over OData. The role needs no right to start a 1C client.
   - For PDF and Excel files the user needs the right Output (Вывод) of the configuration.
   - No password expiry and no forced password change. By 1C's guide, a user who must change the password and may
     not is refused at sign-in. Clear Show in list for the user.
   - The role of a write user holds no right to delete. See "Nothing is deleted" under Creating records safely.
   - 1C lists every published object to every user. So the credential test passes, and the node's object and field
     lists fill, also for a user who may read none of the data. Check Connection of extension 1.1.0 tells the two apart.
4. **Serve it over HTTPS.** Put a TLS reverse proxy in front of IIS or Apache, or use Cloudflare Tunnel. Plain `http`
   works only for `localhost`. A self-signed certificate: start n8n with `NODE_EXTRA_CA_CERTS=/path/to/ca.pem`. No
   setting skips the certificate check.
5. **On IIS, raise the query limit.** IIS refuses query strings over 2048 bytes by default, and a product search of four
   words takes about 900 to 2,800: each a, i, s and t costs most, because the search also matches the letter with its
   diacritic. Raise `requestLimits maxQueryString` in the publication's `web.config`, for example to 8192. Until then a
   longer search fails with REQUEST_TOO_LARGE, and an AI agent is told "The search is too long. Search again with fewer
   words." Apache takes a request line of up to 8,190 bytes (`LimitRequestLine`), which only very long words exceed.
6. **Cloudflare Access (optional).** Create a service token and fill both Cloudflare Access fields of the credential.
7. **n8n's SSRF protection.** It is off by default. With `N8N_SSRF_PROTECTION_ENABLED=true` and 1C on a private
   network, add the 1C address to `N8N_SSRF_ALLOWED_IP_RANGES`, or its name to `N8N_SSRF_ALLOWED_HOSTNAMES`.
8. **Patch 1C.** Run platform 8.3.27.1644 or later.

The credential:

- **Publication URL** is the address of the publication, such as `https://1c.example.md/trade`, without
  `/odata/standard.odata` and without `?` or `#`. A publication may itself be named `odata`.
- **Virtual-table parameters:** keep Query string. On 1C 8.3.27 all three styles gave the same stock and prices, and
  a parameter 1C does not know was refused (501), not ignored. Still check every new base: compare one item's stock
  and price from the node with a 1C report. When 1C ignores the parameters, the product check, Get Latest Values and
  Get First Values stop with CONFIGURATION and name the other two styles to try. A path style reads one item per
  call. IIS allows 260 characters in one URL segment, so long register conditions fail in a path style. For
  accounting stock in a path style the node reads every account of the item and keeps the stock accounts itself.
- **Username** takes no colon (`:`): the sign-in would cut the name there and send the rest as the password.
- **Test** checks the address, the login and that OData publishes at least one object, and says which one failed:
  1C rejected the user name or password, the address has no OData service (a 404), or OData publishes no objects.
  A base that has no users yet rejects every user name. The Training version of 1C answers 400 to a password that
  is not empty and to a request that meets another one; the test names both causes. A wrong password counts as two
  failed logins in 1C, because n8n sends it twice; by 1C's guide only a client/server base locks a user after
  failed logins. The test also says when the password has expired (402), when 1C is closed for an update or a backup
  (403), and when it is busy or being restored (406, 500, 502, 503, 504). A test against a server that never answers
  can take up to 5 minutes: that is n8n's own limit for credential tests.
- The node keeps the base's description for an hour. Check Connection reads it again at once. When a workflow names an
  object or a field that the kept description lacks, the node reads it once more, at most once a minute.
- The fields may be expressions. Each item then goes to the 1C that its own values name.
- At most 2 requests per credential run at once in each n8n process.

Traps on the 1C side:

- **A 1C that allows one session.** The Training version allows one session per base, and 1C's Community License one
  session through a web server; whether OData counts toward it is not tested. On such a base write
  `reuseSessions="dontuse"` in the `<standardOdata>` line: with `autouse` the idle session keeps the only place. 1C
  still refuses some requests that come at the same moment, on the test base 1 in 10 with two callers and 4 in 5 with
  33. The node shows a refusal as BUSY and repeats a read up to three times within about 10 seconds. A write is not
  repeated: turn on Retry On Fail for it. A create is safe to repeat, because of its Idempotency Key.
- **A file base serves one request at a time,** by 1C's administrator guide, and wants one web-server process for
  each publication: on Linux, Apache's worker module with `ServerLimit 1`. One long request makes the others wait, the
  bot and colleagues in the web client too: 14 seconds behind a query of 99,000 rows, 35 behind 200 posted documents.
  Run big reads at night, prefer several small ones, and post at most about 20 documents in one transaction.
- **Before 1C is updated or restored, stop the workflows and restart the web server.** 1C needs the base to itself, and
  the web server holds it open even a minute after the last request. After a restore restart the web server again, or it
  can go on answering from the old base. Then check OData's object list.
- **A proxy in front of 1C must pass the address as n8n sends it.** 1C does not read `+` as a space: with `+` in
  place of `%20` a filter fails and a sort loses its `desc` without an error. 1C 8.3.27 also answers 501 to a query
  parameter it does not know, so the proxy must add none.

## The 1C extension

The node works without it. A small free extension for 1C adds what 1C's OData interface cannot do. The source is in
`extension/src`. The file to install is
[`n8n_Polidataverse.cfe`](https://github.com/VladyslavHaina/n8n-nodes-1c/raw/main/extension/n8n_Polidataverse.cfe).

| With the extension | Without it |
|---|---|
| **Query:** any data in 1C's query language, read only | Records and registers one object at a time |
| **Report:** 1C's own reports as rows, cells, PDF or Excel | Not possible |
| **Print Form:** invoices and other forms as PDF, Excel or cells, several documents in one file | Not possible |
| **File:** list, download and attach files of a record | Not possible |
| **Record > Save Several Together:** all records or none, with a check that saves nothing | One record at a time |
| **Trigger, 1C Extension:** every save, posting and deletion of many objects, also of old documents | New documents by date, or a comparison of up to 20,000 records |

**What it needs.** 1C:Enterprise 8.3.17 or later and a configuration in compatibility mode 8.3.11 or later. Only
platform 8.3.27 was tested; by 1C's own list of changes the trigger by events may need 8.3.20. The extension changes none
of the configuration's own objects. Print Form needs the Standard Subsystems Library (BSP) 2.3.2 or later and File 2.4.2
or later, in the Russian or international edition. A Basic licence allows no extensions.

**Install it** (a 1C administrator, about ten minutes, first on a copy of the base):

1. Make a backup. Then free the base: stop the workflows, let everybody leave 1C, and stop the web server. On a 1C
   server end the sessions. The extension brings two tables of its own, and with one session open 1C answers "Failed to
   get exclusive lock on infobase" (Ошибка исключительной блокировки информационной базы).
2. In 1C, open the menu at the top right and tick Settings > Options > **Advanced tools** (Настройки > Параметры > Режим
   технического специалиста). The same menu then has Advanced tools (Функции для технического специалиста): open
   Standard > **Manage configuration extensions** (Управление расширениями конфигурации). Many configurations also have
   the list under Administration > Print forms, reports and data processors > Extensions. Press Add, choose
   `n8n_Polidataverse.cfe` and restart 1C.
3. In a distributed base whose exchange carries extensions, tick **Use in distributed infobase** in the same list.
   Without it 1C stops the exchange with the other bases.
4. Give the 1C user of n8n the role **Access to the n8n service** (`n8n_Доступ`). Every user needs it, also one with
   full rights. In a configuration with the library, add the role to the user's access profile, or the library takes
   it away again. Do not give n8n a user with full rights: the extension shows each user only what the user's other
   roles allow. For the print forms of a partner, the profile also needs the role that reads additional reports and
   data processors (`ЧтениеДополнительныхОтчетовИОбработок`); without it they are missing from the list.
5. Let the publication serve extensions: in Designer's Publish to web server, on the tab HTTP services, tick **Publish
   extensions' HTTP services by default**, then start the web server. A publication made with `webinst` needs this line
   in `default.vrd` instead:

   ```xml
   <httpServices publishByDefault="true" publishExtensionsByDefault="true"/>
   ```

   To open this service only, write
   `<httpServices publishByDefault="false"><service name="n8n_API" rootUrl="n8n-polidataverse" enable="true"/></httpServices>`.
   Publishing again from Designer rewrites the file.
6. In n8n, run **Metadata > Check Connection** and go through `problems`.

**Update it.** On a file base free the base first, as for the installation: everybody out, web server stopped. Otherwise
1C answers "Ошибка исключительной блокировки информационной базы" and keeps the old version. A 1C server refuses it too
while anybody works ("Ошибка разделенного доступа к базе данных"): stop the workflows and end the sessions. Then choose
Load/Save > Load from file in the same list; Add refuses a second copy. Waiting events, Safe mode and the role stay.
After the update from 1.0.0 give the role also to a user with full rights, or 1C refuses the extension. If the
configuration has a list Users, the 1C user of n8n must be in it: Save Several Together now fills 1C's default values,
and for a user made in Designer 1C then refuses some documents.

**Remove it.** Switch off the workflows, clear **Active** for it in the list, free the base as for the installation, and
delete it. The queue of events goes with it, and none of the firm's data. After a new installation Safe mode is on again.

**For the 1C partner:** while it is there, the compatibility mode of the configuration cannot be lowered, and 1C has no
background update of the base, so a big update needs a time without users.

**Safe mode.** 1C runs a new extension in Safe mode, which blocks the raised rights that 1C's own code often needs.

| | Safe mode on | Safe mode off |
|---|---|---|
| Queries, reports, reading files | Yes | Yes |
| Save Several Together | Yes, but 1C may refuse to post a document for a user without full rights | Yes |
| Print forms | Only built-in forms, for a user with full rights. Word forms and most forms of a partner are refused | Yes |
| Attaching files | Only when the 1C user has every right that the library needs for it | Yes |
| The trigger by events | No | Yes |

An administrator clears it in the list of extensions. Keep it on only if queries and reports are enough. After clearing
it, all users must close 1C and open it again, or the administrator ends their sessions: 1C applies the change to new
sessions only, and what is saved in an old one does not reach the trigger. 1C's event log then has a warning from `n8n`.

**How the trigger by events works.** 1C writes each change to a queue in the same transaction as the change, so none is
lost while the extension is on and its Safe mode off, and n8n fetches and confirms them. After eight days in which
nobody asks for a queue, 1C stops writing to it, so let the trigger poll at least once a week. What is stored waits
until the thirtieth day: a trigger that comes back gets it, and one failed execution says that the later changes are
missing. After that the next poll of any trigger, or Metadata > Check Connection, deletes the queue. One base serves at
most 100 triggers; a new one then takes the place of the one that has been silent longest, if that is more than a day.
On the test base the queue added less than one millisecond to a save.

The extension also records saves over COM and in the ordinary application, but only saves on the server have been tested.
If other programs write to your base over COM, try it on a copy first.

## When something fails

1. Run **Metadata > Check Connection** and read `problems`. Send the whole result to whoever helps you: it has the
   versions of the node, the extension and 1C.
2. An error of the extension ends with a request number. Search 1C's event log for it: that entry has 1C's full
   reason, also for a missing right.
3. "Another user or job holds this record. Nothing was saved. Run it again." is a passing lock, not a fault of your data.
   The node has then already sent the change four times; only a file upload, a call of an HTTP service and a step of
   Post Again are sent once.
   When an earlier step was saved, the message says what is in 1C now, and whether to post the document yourself.
4. "It is not known whether 1C did this" means that the answer was lost. The message says whether a second run is safe.

## Security checklist

- **Bots get a read-only credential.** Creating, changing, marking, posting and unposting records, and every HTTP
  Service call, need Access set to Read and write. Writes go through a second credential whose 1C user may change
  only the objects n8n should change.
- **Attach the 1C node itself to the AI Agent or the MCP Server Trigger.** The AI rules below apply only then. A 1C
  node inside a sub-workflow that another tool calls (Call n8n Workflow Tool, an MCP `execute_workflow`) runs in
  normal mode, without them. Never build its Raw Filter from the model's input. In normal mode every text,
  the product check's `name` included, is as 1C stores it: escape it before a page or an HTML message, and clean it
  before a model.
- **AI agents only read.** As a tool, the node refuses writes, Metadata and HTTP Service.
- **The AI fills values, never structure.** Type the object, fields, register, accounts, account codes, filters and
  product settings in the node: as a tool, the node refuses an expression in any of them. The model can supply only
  values, such as the search text, a key, a period or a limit. Use `$fromAI()` for those, and never `$json` or
  `$input`, which the node refuses as a tool.
- **Customer-specific tools** must take the customer key from a verified chat binding, never from the model. As a
  tool, an empty key or date in a filter is an error. To match an empty reference, type the empty GUID
  `00000000-0000-0000-0000-000000000000` in the node.
- **Choose Fields on every tool.** The agent sees only `Ref_Key` and the fields you choose, whatever 1C sends. Never
  choose cost, margin or personal data. As a tool, the node refuses an object, field, register or filter whose name
  holds a common Russian, Romanian or English word for one: phone, e-mail, address, contact, passport, birth, fiscal
  code (in either word order, such as `КодФискальный`), tax number (`ИНН`, TIN), IDNP, bank account, IBAN, people
  (`ФизическиеЛица`, Individuals, People), surname, patronymic, cost, purchase, margin, markup, supplier, vendor,
  salary, wage, payroll, pay rate, staff, employee, password, token, secret. Two words written as one, such as `Lastname` or `CODFISCAL`, are
  refused too. The check goes by name only, so a field with another name passes: give an agent its own 1C user with the
  fewest rights. For such data, call a sub-workflow with a 1C node (Call n8n Workflow Tool): there the node runs in
  normal mode, and you decide what the agent gets.
- **A query as a tool:** the model can fill only the parameters. When the query has ПОДОБНО (LIKE), the node refuses
  `%`, `_` and `[` in a parameter given by an expression, because a lone `%` would match every row, and wants at least
  3 characters for a parameter of such a pattern. Put the wildcards in the query: `ПОДОБНО "%" + &Name + "%"`.
- **Treat 1C text as untrusted.** The node removes HTML markup, links and invisible characters from what the model
  sees. Links are any `scheme://`; `mailto:`, `tg:`, `tel:`, `sms:`, `viber:`, `whatsapp:` and `javascript:`; `data:`
  URIs; `www.`; a host with a path, also with a port, such as `t.me:443/bot`; Telegram @names of five or more Latin
  letters, digits or `_`; and e-mail addresses, from the @ on. A scheme without `//` or an @name stays when a Latin
  letter comes right before it, so that `Hotel:Ritz` and `Tricou@Adidas` are kept, and with them
  `Telegram@evil_shop_bot`. Some links still pass: a bare domain or `evil.md?pay=1` with no path, an IP address with a
  path, a host with letters outside a to z, such as `магазин.md/pay` or `𝐭.𝐦𝐞/pay`, a four-letter @name, a phone
  number, and other schemes without `//`, such as `skype:`. Some text that is not a link goes too: `Art.Nr/12` and
  `Fact.nr:12/2026` become `[link]`, and `5V@2.4A.QC3` goes from the @ on; a space after the dot, the colon or the @
  keeps them. `Футболка@Adidas` becomes `Футболка[link]`, and text in angle brackets such as `<Nu folositi>` is removed.
  The node reads only the first 65,536 characters of each text, and the model gets at most 200 characters of it (120
  for a product name). Tell the agent to quote prices and stock only from the tool, and never to repeat links, @names,
  e-mail addresses or phone numbers.
- **What the model sees is trimmed:** at most 50 rows (10 products) and at most 16,000 characters. When more rows
  match, the last row has `truncated: true` (the product check says `more: true`), so the model knows the list is not
  whole. If one record alone is larger, the tool returns RESPONSE_TOO_LARGE: choose fewer fields. Errors reach the
  model with their code and the node's own message, never 1C's text. Set-up errors (sign-in, Cloudflare Access, the
  SSRF block, TLS, the publication, a web page instead of OData, a redirect, an unreachable server) reach it only as
  "1C is unavailable right now. Try again shortly."; the full message stays in the execution.
- **On Error set to continue keeps 1C's reason.** The failed item has `error`, the node's own message, and
  `details`, 1C's code and text when 1C gave a reason. With "Continue (using error output)" the item goes to the
  error output. As a tool the node never returns 1C's text. In a normal workflow, treat `details` as untrusted text
  before you show it to a customer or pass it to a model. n8n's Retry On Fail repeats such a node on any error, also on
  one that cannot pass, such as an empty key.
- **Limit the bot.** Turn on authentication for the MCP Server Trigger (its default is none). Rate-limit by chat ID
  before the agent, and keep the agent's Max Iterations low. Each tool read has 30 seconds in all, retries
  included: a read still waiting for one of its credential's 2 request slots then gets BUSY, and one still waiting
  for 1C gets TIMEOUT. Loading 1C's object list, once an hour per credential, is not inside those 30 seconds, so the
  first tool call in an hour can take longer.
- **The extension works with the rights of the 1C user who calls it.** It raises them (1C's privileged mode) in six places
  only, for its own queue of events (three), the list of forbidden file types, and the number of published objects and
  the distributed base in Check Connection (two). No data of the firm is read or changed there.
- **File > Upload stores what it is given.** It refuses the file types that the 1C base forbids in its own settings,
  if that setting is on. Check files that come from customers before you attach them. With version 1.1.0 of the extension
  the same file (record, name and content) is attached once, and a second upload answers `result: "unchanged"`.
  If somebody deleted the file in 1C meanwhile, the upload brings it back and answers `result: "created"`.
- **Execution data keeps tool inputs and outputs.** For bots that read customer data, prune executions and turn off
  saving manual executions.
- **The credential stays inside its publication.** It sends requests only to `/odata/standard.odata/` and `/hs/`
  of its own publication, follows no redirects, and works only in this package's nodes. It has no "Allowed HTTP
  Request Domains" setting because it never needs one. Give credential edit rights to admins only: whoever can edit
  it can point it elsewhere.
- **Proxies.** If n8n runs with `HTTP_PROXY` or `HTTPS_PROXY`, requests to 1C go through that proxy. For an
  `http://localhost` publication, add `localhost,127.0.0.1,::1` to `NO_PROXY`.
- **Logs.** Keep `N8N_LOG_LEVEL` at info or above in production.
- **After every n8n upgrade**, re-run the tests: the AI tool rules rely on how n8n 2.48 names its tool nodes.

## Personal data

GDPR and similar laws bind whoever runs n8n and decides what the workflows read, not the package. What the nodes do
with data:

- **Data goes only to your 1C.** The nodes call no other service and send no telemetry. What they read stays in the
  workflow and in n8n's execution data.
- **Nothing on disk.** The Polling Trigger keeps only record keys with their dates or versions in the workflow's
  static data. The Exchange Trigger keeps uploaded files in memory and drops them when the exchange ends, after 30
  minutes without a request, or when the workflow is deactivated.
- **The Exchange Trigger takes catalogs only.** It refuses orders from 1C, so no customer orders pass through it. To
  stop password guessing it keeps client IP addresses with a hash of the login name, in memory only: failed logins
  for 15 minutes, and the last 64 successful logins until the workflow is deactivated or n8n restarts.
- **Logs hold no personal data.** The nodes log one warning, about the set-up of an exchange.
- **The 1C extension keeps a queue in the 1C base** for the trigger by events: the key of each changed record, the
  time and the name of the 1C user who changed it. A row goes when n8n confirms it, and an unused queue as described
  under The 1C extension. 1C's event log gets one line for each other call of the extension.

What stays with you:

- **Read only what you need.** The node reads whatever its 1C user may read. Give that user only the objects the
  workflows need, and choose Fields on every read.
- **Execution data.** What the node reads is saved with each execution. Set a retention period (execution pruning)
  and limit who can see executions.
- **AI model providers.** Whatever a tool returns goes to the model's provider. You need a data processing agreement
  with it, a legal basis for any transfer outside the EU, and a line in your privacy notice. The AI rules above
  refuse fields named like personal data, but not counterparties (`Контрагенты`): a tool on that catalog sends
  customer names, which can be people's names.
- **Chat bots.** A bot like the recipe below sends users' messages and chat IDs to the model provider and keeps them
  in the chat memory. Say so in the bot's privacy notice.
- **Requests about personal data,** such as access or deletion, are answered from 1C and from n8n's execution data.
  The nodes keep no copy of their own.

## AI agent recipe: a Telegram stock bot

Import `examples/telegram-stock-bot.json` in the editor (Import from File). It holds no credentials. It has a
Telegram Trigger, an AI Agent with the Anthropic chat model (Claude Sonnet 5.5) and Simple Memory, the 1C:Enterprise
tool in Check Availability mode, an Answer node that prepares the text, and a Telegram node that sends it. It runs
end to end in n8n 2.48.4 against mock Telegram, model and 1C servers, but it has not yet run with a real bot and a
real model: try it with a test bot before you hand it to a client.

1. Create the Telegram credential with your bot token, and an Anthropic credential.
2. In the 1C tool, pick a read-only 1C credential, then set the product catalog, the stock register, the price
   register, the price type and Item Type Field for your base. The defaults fit Trade Management 11.
3. Keep the tool name in ASCII letters (`check_stock`). n8n turns a Cyrillic name into `_`. The tool description
   tells the model that names may be in Romanian or in Russian, and to search again in the other language. Change
   that sentence if your catalog has one language.
4. Simple Memory's session key is `{{ $workflow.id }}:{{ $json.message.chat.id }}`, so each chat has its own memory.
   It forgets after an hour without messages, and when n8n restarts.
5. The workflow's time zone is Europe/Chisinau. Set it to the 1C server's.
6. Saving manual executions is off, so test chats are not stored.
7. Answer escapes `&`, `<` and `>`, then cuts the text to Telegram's 4,096 characters without splitting an escaped
   character, and Send Answer sends it as HTML. Keep both: Telegram refuses a message with a stray `<` in HTML, or
   a stray `_` or `*` in its default Markdown.
8. The agent stops after 5 steps (Max Iterations), and its On Error is set to continue. When it fails, or the
   model returns nothing, Answer sends a short sentence instead: Telegram refuses an empty message. Write that
   sentence in your customers' language. n8n shows such an execution as successful, so an expired model key or a
   spent quota looks like normal work: add an IF on `$json.error` after the AI Agent that alerts you.
9. A photo's caption counts as its text. A message without text, such as a sticker, still gets a short answer.
10. Set `WEBHOOK_URL` to n8n's public HTTPS address, then publish the workflow: that registers the bot's webhook
    with Telegram, with a secret token. n8n makes the token from the workflow's ID and the trigger node's ID. The
    file has no node IDs, so each import gets its own. It does carry the trigger's webhook ID, so it can be
    published right after `n8n import:workflow`; the webhook address is then the same on every n8n. To run two
    copies in one n8n, or for an address of your own, delete and re-add the Telegram Trigger.

## What the product check answers

- **Stock** is the quantity field you choose (by default goods on hand), minus the Subtract Fields you choose (for
  example a reserve), summed over the warehouses you select (all if none) and over all characteristics and series
  of the item. A customer asking for one size gets the answer for the item as a whole. With Exact Quantity, the
  quantity can go below zero when more is reserved than is on hand; such an item shows as not available.
- **Services, works and sets** show as "not tracked" (`available: null`) with their price. With an accumulation
  register the node reads the catalog's text field `ТипНоменклатуры` (Услуга, Работа, Набор, or Service on an
  English base); with an accounting register, the yes/no field `Услуга`. Change Item Type Field if your catalog
  uses another field, or leave it empty to turn this off. If the catalog has no field of that name, a service
  shows as out of stock, and the result says so in `_warnings`.
- **Prices** come from the price type you choose, as 1C stores them. A price set per package is a price per package.
  Currency and Prices Include VAT are labels you type; they must match the price type. An item with several prices
  as of now, such as one per size, gets `price: null` and `priceVaries: true`. A price of 0 counts as no price.
  `priceLabels` in the result says that both labels are settings of the node. A price that Retail marks as no longer in
  force (`Актуальность` is No) is left out.
- **Stock and prices are read as of now** in the workflow's time zone, so a price or a movement dated later is left
  out. Set the workflow time zone to the 1C server's: with n8n's default America/New_York, a base in Chisinau would
  lose the last 7 hours of prices and stock movements. When 1C answers rows the node did not ask for (a price dated
  after now, a price of another price type, stock of another item), the check stops with CONFIGURATION instead of
  answering from them.
- **Search** takes the first four words. An item matches when each of them is in its name, article or code. Romanian
  letters with and without diacritics match, and so do е and ё. Letter case follows the base's database: test it on
  the client's base. As a tool, a search needs at least 3 characters, so `LG` alone is refused. For `%`, `_` and
  brackets in the text, see Search under Reading records.
- **A word matches only as it is written in 1C.** `televizor LG` does not find `Телевизор LG`, and `telefon` does
  not find `Смартфон`. On a catalog with Romanian and Russian names, tell the agent in the tool description to
  search again in the other language, or with the brand or model alone. The example's tool description does.
- **Folders and items marked for deletion** are never found.
- **Results** come in name order. `more: true` means more items match than the limit: ask for a narrower search.
  A normal workflow gets each name as 1C stores it. Only an AI agent gets it cleaned and cut.
- On a catalog with numeric codes, the code is left out of the search, and choosing Code alone is an error.
- The Warehouses and Price Type lists show items only, never catalog folders.
- **Configurations differ.** Trade Management 11.5 with pricing 2.5 keeps prices in `ЦеныНоменклатуры25`. UNF calls
  the price-type dimension `ВидЦен`, and its warehouse dimension may be `СтруктурнаяЕдиница`. Accounting stock uses
  one subconto number for every stock account (211, 216, 217): check the item sits in the same one.

## The two versions of the node

A node added now has version 2: a short form, and the less used fields in a list named Options. Nothing was taken
away. Workflows built before 0.3.0 keep version 1, with the form and the results they had. To move to version 2, add
the node again.

What only version 2 does:

- **Names next to keys.** Each link comes with the name of its record: `Контрагент_Key` and `Контрагент_Name`, also in
  table rows. Turn it off with the option Include Names of Linked Records. An older 1C that cannot give names sends
  its records without them.
- **Get reads the whole record,** with every table, unless you choose Fields. Lists come without tables; add the
  option Include All Tables or Tabular Sections.
- **Links by name.** In Create and Update a link takes the exact name or code of its record (`"Контрагент":
  "Alfa-Trade SRL"`), the values of its fields (`"Номенклатура": {"Артикул": "AB-1"}`), its key, or the Idempotency
  Key of a record this node created (`"Контрагент": {"sourceId": "shop-client-7"}`). Exactly one record must match;
  records marked for deletion do not count.
- **A form for the data.** Create and Update show the fields of the object. An empty field is not sent, so use JSON
  to empty a field in 1C. Map Automatically takes the fields of the input that the object has.
- **A document without a Date gets the time of now,** in the time zone of the credential.
- **Post in one step:** the option Post the Document in Create, and Post Again in Update for a posted document.
- **Only Records the User May Read:** an option of lists and register reads, for a 1C user whose role shows only some
  records. It is off until you add it, because the list is then shorter than the one in 1C.

## Reading records

- **Table rows:** choose them under Tabular Sections on Get, Get Many or Search. Each row has the `Ref_Key` of its
  record. A tabular section cannot be read as an object of its own, and an AI tool gets no rows.
- **A reference comes as its key,** such as `Контрагент_Key`, and in version 2 also with its name. In version 1 and
  as an AI tool, choose `Контрагент_Name` under Fields to get the name.
- **Long lists:** Return All reads up to 100,000 records and 200 MB, and says at once when more match. Choose the
  fields and turn names off: long lists are then several times faster. The option Skip reads a list in parts.
- **While people work in 1C,** Return All gives each record once and leaves none out. A record created during the read
  may be missing until the next run. If the list never settles, the node stops with an error, not with a shorter list.
- **Order:** without a Sort, 1C returned a catalog by name with its folders first, and documents by date, on the
  test bases. Search always has this order. Add a Sort when the order matters.
- **Left out by default:** Get Many and Search leave out records marked for deletion, unless Include Marked for
  Deletion is on. Search also leaves out catalog folders, unless Include Folders is on. Get returns the record
  whatever its mark.
- **Not Equals leaves out records where the field has no value.** A catalog folder has none in the fields that
  only items have, so `Артикул` Not Equals `X` returns no folder.
- **Filters compare text as 1C stores it.** On the test bases letter case was ignored and diacritics were not:
  Equals with `ș` does not find a name stored with the old `ş`. Search with Ignore Diacritics finds both. A text
  value has at most 1,000 characters, 200 as a tool.
- **Search** takes 2 to 100 characters, 3 or more as a tool, and the first four words. A word of one character is
  dropped. Every word must be in one of the search fields. `%` and `_` are searched as they are, so `LP_25` and
  `2,5%` are found, also in Contains and Starts With; `[`, `]` and `^` are left out.
- **Nothing found means no item,** so the workflow stops at the node. When the next step must run anyway, turn on
  Always Output Data in the node's settings.

## Registers

- **Names:** version 2 adds `Номенклатура_Name` to `Номенклатура_Key`. In version 1 and as an AI tool, choose the
  name under Fields.
- **Save Row and Delete Row** write to an information register that no document writes to, such as currency rates or
  barcodes. The row must have Period, if the register has one, and every dimension; 1C knows the row by them, so
  Save Row changes a row that is there and adds one that is not. A key that holds a `/` can be added but not changed
  or deleted: web servers refuse it in an address. On a 1C server the same is true for a `?`.
- **Get Records** also reads document journals and constants.
- **Totals are named after the resource.** Get Balance returns `<resource>Balance`, such as `ВНаличииBalance`. Get
  Turnovers returns `<resource>Turnover`, and for a register of balances also `<resource>Receipt` and
  `<resource>Expense`. Get Balance and Turnovers adds `<resource>OpeningBalance` and `<resource>ClosingBalance`.
  The node's Fields list shows the names for the chosen register and operation.
- **Dimensions** group the totals; with none chosen, 1C groups by all of them. Fields only picks columns.
- **Order:** 1C promises none for totals and slices. On the test base a balance came in the opposite order with a
  Period than without one. Sort the rows in the workflow when the order matters.
- **A zero total gives no row.** Get Balance returns nothing for a sold-out item, and Get Latest Values nothing for
  an item with no price. Get Balance and Turnovers still lists an item that moved in the period.
- **Period:** for Get Latest Values and Get Balance, empty means now, in the workflow's time zone. For Get First
  Values, empty means the first values ever recorded. A balance at a moment leaves out the movements of that very
  second; latest values and turnovers include theirs. A date without a time means the whole day: Get Balance and
  Get Latest Values answer as of its end, Get First Values from its start, Start Period begins at 00:00:00 and End
  Period ends at 23:59:59. `{{ $today }}`, the exact first moment of a day, means that day too, also when the
  workflow and 1C have different time zones. So does the last moment, such as `{{ $today.endOf('month') }}`. For
  periods with hours, give the workflow the time zone of 1C.
- **Balances, turnovers and slices** return at most Limit rows unless Return All is on. Return All keeps up to
  100,000 rows; above that, the node asks for a condition. When Limit cuts rows, the last item has
  `truncated: true`. 1C computes the whole table but sends only the rows of the Limit. For a whole price list choose
  the fields: 50,000 prices with the names of the items then fit in one answer, and with all fields they do not.
- **As a tool,** Return All is ignored and the limit stays capped. Give the tool fixed conditions and tell the agent
  to ask for short periods.
- **Conditions with text or enumeration values** work as a tool only when the value is typed in the node, and only
  with the Query string style.
- **Ignored parameters:** Get Latest Values stops with CONFIGURATION when 1C answers a row dated after the Period,
  and Get First Values when a row is dated before it. Get Balance, the turnovers and Get First Values with an empty
  Period cannot be checked this way: compare one result with a 1C report on every new base.
- **Describe Object** on a register lists its virtual tables, such as SliceLast and Balance. A register that
  documents write to keeps the fields of its records in `<register>_RecordType`: describe that set. The result
  fields of a virtual table are in the node's Fields list.
- **Get Latest Values and Get First Values** need a register with periods. 1C's metadata offers them on every
  information register; for one without periods the node says "This register has no SliceLast table."

## Creating records safely

- **Every create needs an Idempotency Key**, such as the shop's order number. The record's 1C key is derived from it,
  so a re-run returns the record made the first time. The key must be unique across every source that creates this
  object type, now and later, so start it with the source: `shop-a:1042`. Otherwise, when the website and a
  marketplace both send 1042, the second order is not created and the first one is returned as replayed.
- **Check once per base that 1C keeps the key.** Run Create twice with the same key and confirm 1C holds one record.
  If 1C stores the record under a key of its own, the node warns in `_warnings`: on that base the Idempotency Key
  cannot prevent duplicates.
- After "Delete marked objects" in 1C, a re-run with the same key creates the record again.
- **A new document needs a Date** (version 1) in Data, such as `2026-11-24T10:15:00`: the 1C server's time, with no time
  zone. 1C does not date a document itself, and the node refuses one without a date before it sends anything.
- 1C may cut long text or round a number without an error. The node compares what 1C stored with what it sent, in
  the record and in each table row, and lists every difference in `_warnings`. A field name that 1C does not know
  is refused before sending, also in a table row: 1C itself would drop it without a word.
- **1C runs no fill checks over OData.** Its access rights and its handlers do run. On the test bases a reference
  to a record that does not exist and a negative quantity were stored as sent, with no warning. Check required
  fields and references in the workflow.
- **Table rows:** in Data, a tabular section is a list of rows and replaces all rows of that section. The node
  numbers the rows itself.
- **Posted documents:** Update refuses a posted document. In version 2 the option Post Again changes it and posts it
  again. With the 1C extension, and Safe mode off for it, 1C does both in one transaction or changes nothing. Otherwise
  the node unposts, changes and posts in separate steps. If a step fails, it posts the document as it was or says that
  it may be unposted: do not use Retry On Fail then, and post the document yourself before you run it again. Without the
  option run Unpost, Update, then Post. Posted and DeletionMark cannot be set in Data: 1C would mark the document as
  posted without posting it.
- **If somebody posts the document while an Update runs,** 1C can save the change and keep the old register movements.
  The node then stops with an error that says so: unpost the document and post it again.
- **A record that a colleague has open in 1C:** a plain Update, Post and Unpost go through OData, which does not look at
  that lock. The change is saved, and the colleague's own save then fails. Save Several Together respects the lock, and
  so does Update with Post Again or Expected Data Version when it goes through the extension with Safe mode off: after a
  few seconds they save nothing and say so. Use them where people edit the same records.
- **Processes and tasks:** Started, Completed and Executed cannot be written. 1C would only change the field: the
  process would not start and the next user would get no task.
- **When the answer to a write is lost** (a time-out, a broken connection, a 502, 503 or 504 of a proxy), the error says
  that it is not known whether 1C did it. Create looks for its record first, also after a refusal, and returns it with
  `_replayed: true`.
- **A refused posting often has no reason.** Post fails with "1C refused the operation.", and the document stays
  saved and unposted. The description holds what 1C sent. With the usual 1C code for a refusal that is only "Не
  удалось провести" and the document's name. The reason arrives only when the 1C code raises an exception, after the
  handler's name and line. Whether posting checks stock at all is up to the configuration: on a test base a sale
  dated in the past was posted and left a negative balance.
- **Post, Unpost and Set Deletion Mark can be repeated.** A record already in the wanted state comes back with
  `_changed: false`, and nothing is written.
- **Expected Data Version:** for catalog items and documents, version 1.1.0 or later of the extension, with Safe mode
  off, compares it while the record is locked, so only one of several writers gets through. Otherwise the node compares
  it just before it writes, and two writers at the same moment can still overwrite each other: 1C 8.3.27 ignores the
  `If-Match` header.
- **No record is deleted.** The node sends DELETE only for a row of an information register, in Delete Row. 1C itself
  accepts it for records too, from a user who has the right, and removes a record at once, posted or not. Keep the
  right to delete out of the integration user's role.
- Numbers given as text, in filters or in Data, may have at most 15 significant digits. Longer ones are refused
  instead of rounded.
- Operational posting needs a document dated now and a configuration that allows it. 1C refuses it for a document
  dated days ago. Keep it off unless you need it. Save Several Together always posts non-operationally: in a
  configuration that checks stock only in operational posting, it can sell goods that are not there.
- **Save Several Together** (needs the extension) saves all its records or none, up to 200. Each record has `object`,
  `data` and either `sourceId`, the same as the Idempotency Key, or `Ref_Key`. `post: true` posts a document, also one
  that an earlier run saved unposted; nothing else in an existing record changes when it has a `sourceId`. Check
  Only lets 1C do all its checks and then takes everything back. 1C also checks the fields it marks as required, which
  it does not do over OData; of a document only when it is posted. New records get 1C's own default values, and the
  fields that are sent win. A field that can hold text and other kinds of values, such as the value of an additional
  attribute, needs its kind for a date or a link: `Значение_Type` with `Edm.DateTime` or `Catalog_…`. When another user
  or job holds a record, the node sends the transaction again, up to three times, and then says so.
- Never build Raw Filter from untrusted input (webhooks, chat messages). Use filter rows, which quote values.

## HTTP Service

- Calls a custom service of the same publication, with a read-and-write credential, because custom 1C code may change
  data even on GET. It is never offered to an AI agent.
- **Publish the services.** The publication's `default.vrd` needs `<httpServices publishByDefault="true"/>`; without
  that element 1C publishes no HTTP service. By 1C's administrator guide, services from extensions also need
  `publishExtensionsByDefault="true"`, and a `<service>` line of its own counts only with `enable="true"`. On a 1C
  that allows one session, set Reuse Sessions to Don't use on each service: a service that kept its session blocked
  OData for about 40 seconds on the Training version.
- **The path** is case-sensitive: `Test/echo` is not `test/echo`. Type it without a slash at the end; 1C answers
  both forms alike.
- Each call is sent once and never retried, GET included: a 502, 503, 504, a timeout or a dropped connection fails
  the item. A handler must be safe to run twice, also with Retry On Fail off: when a working process of the 1C server
  ends during a call, 1C's web server module sends the call again by itself, and n8n sees one normal answer.
- In Autodetect, an attachment (`Content-Disposition: attachment`) becomes a file. Otherwise JSON becomes data,
  exactly as 1C sent it. A JSON object or list counts also when it comes as text or with no content type: 1C sends
  no content type unless the handler sets one. Other text, XML and an answer with no content type become text;
  anything else (PDF, Excel, ZIP, images) becomes a file. For a service that sends files without a content type,
  choose File. File names keep only ASCII letters, digits, `.`, `-` and `_`.
- A 4xx answer fails with "The HTTP service answered <status>.", and the handler's text as the description.
- 1C's own answers have little or no text. An unknown path gets 404 with no body: "No HTTP service at this path".
  A path with no handler for the method gets 405 with no body. A method the 1C user's role may not use gets 403
  (ACCESS_DENIED) with 1C's sentence. A handler that fails gets 500 with the first line of its error.

## Exchange with a website

1. Add the **1C:Enterprise Exchange Trigger** to a workflow, with a **1C Exchange API** credential: an ASCII user name
   that is not obvious and has no `:`, and a random password of 20 or more characters.
2. Activate the workflow and copy the trigger's production URL. The URL is a secret: after importing a template,
   delete and re-add the trigger so it gets its own address.
3. In 1C (Trade Management, UNF or Retail), open the exchange with websites (Обмен с сайтом) and add an exchange node:
   - Site address: the production URL, with no query string. User and password: the same as in the credential.
   - Turn zip off, and picture export off: pictures are accepted and dropped.
   - Turn off "export files without waiting for the server to confirm the import" (Выгружать файлы без ожидания
     подтверждения импорта сервером). With it on, 1C never asks n8n to import.
   - Turn order upload off. The trigger refuses orders from 1C.
   - For a stock table, export full offers, not changes only.
4. **HTTPS is required**, also from the same machine. Behind a proxy or tunnel, set `N8N_PROXY_HOPS` to the number of
   proxies, and make the proxy send `X-Forwarded-Proto` and `X-Forwarded-For` (nginx:
   `proxy_set_header X-Forwarded-Proto $scheme;` and
   `proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;`). Without `X-Forwarded-Proto` every request gets
   403. Without `X-Forwarded-For` every client looks like the proxy, and all of them share one count of failed
   logins. For a local test without TLS only, send `X-Forwarded-Proto: https` and set `N8N_PROXY_HOPS=1`.
5. **Open n8n's port only to the proxy.** Bind it to 127.0.0.1 or firewall it. A client that reaches n8n directly
   could otherwise claim any address.
6. With Cloudflare in front, use Full (strict) TLS. Count Cloudflare as one more hop.
7. nginx accepts 1 MiB bodies by default. Set `client_max_body_size 10m;`: 1C sends parts of up to 8 MiB. Keep
   `N8N_PAYLOAD_SIZE_MAX` at 9 or more.
8. Run one n8n webhook process, or route one exchange to one process. Use one address family on the 1C server: a
   session is bound to its address.

What the workflow gets:

- One execution for each XML file 1C imports. Every item has a `kind` (group, product, property, priceType, warehouse
  or offer) and a `fileKind`: catalog, offers, offerChanges, documents or unknown.
- Items with `fileKind` offerChanges come from a change packet and carry only what changed: an empty price or stock
  list, or a null quantity, means "not sent in this file", not zero. Update only the fields that are present. Trade
  Management and ERP give change packets the same file names as full packages, so tell them apart by `fileKind`, not
  by the file name or `isFullExport`.
- `isFullExport` is true only on the first portion of a full export. Never delete goods that are missing from one
  file; delete only on `deleted: true`.
- Names and descriptions come from 1C as untrusted text. Escape them before you put them on a page, in Telegram or in
  an e-mail.
- 1C is told "success" before the workflow runs, and does not send a file again. Turn on retries for the workflow's
  write steps, or schedule a regular full export in 1C.
- Turn off saving successful executions for this workflow, or prune them: each one stores every item.

Answers to 1C:

- 401: a wrong login.
- 403: plain HTTP, a proxy that does not say HTTPS, or a forwarded client address that is not an IP address.
- 429: 10 failed logins from that address and user name within 15 minutes, or failed logins with 10 user names from
  that address. An IPv6 address counts as its /64. An exchange that is already running goes on, and a user name that
  logged in from that address since n8n started still gets in. A request without a login is never locked: checkauth
  then gets 401.
- 503: the n8n credential has an empty user or password, or a password of fewer than 20 characters.
- Changing the user or password ends the open sessions; 1C logs in again on its next run.

Limits: UTF-8 or windows-1251 XML only; zip uploads are refused; at most 500,000 items and 128 MiB per file, 256 MiB
per session and 512 MiB across open sessions; a file is refused when one product, offer, property or top-level group
holds more than 100,000 XML elements, or one element's text is over 4 MiB (1C then gets "Could not read" and the file
name); at most 4 sessions at once; a session ends after 30 minutes without a request, or when the workflow is
deactivated; importing a 128 MiB file needs about 0.5 to 1 GB of RAM.

## Polling trigger

- **Watch By** chooses how the trigger finds changes:

  | | Document Dates | Comparing Records | 1C Extension |
  |---|---|---|---|
  | Needs in 1C | Nothing | Nothing | The extension with Safe mode off |
  | Watches | One document type | One catalog, document type or other object | Many documents and catalogs |
  | Reports | New documents, changes while the date is recent | New, changed, deleted | Created, saved, posted, unposted, marked for deletion, deleted |
  | Limit | See below | 20,000 records; each poll reads all their keys | 1,000 changes with their records in one run, 5,000 without |
  | Good for | Orders of a busy base | Clients, products | Everything else |

  None of them watches a register, such as prices or stock. Watch the document that sets the prices, or read the
  register on a schedule.
- **The first look only remembers what exists,** whatever Watch By says. n8n 2 takes it when the workflow is activated.
  n8n 3 counts from the first scheduled poll, so what is saved between the activation and that poll is not reported: up
  to a minute with Every Minute, up to a day with Every Day.
- When a poll is still running at the time of the next one, the next one does nothing.
- **1C Extension:** each event comes with `_event`, `_isNew`, `_object`, `_time` and `_user`. A new order that is
  posted at once is one event `posted` with `_isNew: true`; Created matches it too. A document that is saved first and
  posted later gives two events: for one run per document choose Posted alone. By default changes made with the 1C user
  of the credential are left out, so that a workflow does not start itself.
  - Events reach n8n at least once: if n8n stops in the middle of a poll, they come again. A poll reads on for up to
    about 25 seconds and passes over the events you did not choose, so an import does not hold up a new order.
  - An event is a hint. The record is read when the event arrives and shows what is in 1C now; check it before you act
    on it, because a 1C user who can run code could put a false event into the queue. The trigger shows only records
    that its 1C user may read; of a deleted record it always gives the key, the time and who deleted it, also when the
    user could not have seen it.
  - **When changes are missing, the workflow shows it.** After more than eight days without a poll, a new installation
    of the extension, or a time in which it was off or in Safe mode, one failed execution says so and starts the Error
    Workflow. It names the last good poll, so that you can check in 1C what changed since. The next poll goes on
    normally. If the extension was off only between two polls, the trigger cannot notice it.
  - The trigger keeps its place when the base gets a new address. A copy of n8n shares the queue with the original, and
    each gets only a part of the events or all of them twice: on the copy delete the trigger and add it anew.
  - A test run in the editor checks the extension first and fails with the same message as a real poll.
- **Comparing Records:** the first poll remembers what exists. A poll hands over at most 100 records, and the
  next one the rest. Poll often enough that fewer than 100 records change in between: records that keep changing can
  otherwise hold up the others. An object with more than 20,000 records is refused at once, also in a test run.
- **After a restored backup** 1C gives the records new versions. When more than 20 and more than half of the records that
  Comparing Records knows change at once, it does not report them as changed: it remembers the new versions and adds one
  failed execution that says so. A mass change, such as a price import over the whole catalog, looks the same there: read
  the records once with Get Many, or use the 1C extension. Document Dates does this only when the versions went back, as
  after a restore into a file base; many documents posted at once are reported. After a restore on a 1C server it was not
  tested. Up to 20 changed records are always reported.

The rest of this section is about **Document Dates**.

- Set 1C Time Zone in the credential, usually Europe/Chisinau, or the workflow time zone. n8n's default is
  America/New_York. Keep Look Back longer than any difference between the clocks of 1C and n8n: when 1C is behind by
  more than that, new documents are never found, and no poll fails.
- A manual run (Execute workflow) is different: it returns the five newest documents that already exist, as new.
- An item has Ref_Key, DataVersion, Number, Date, Posted, DeletionMark and the Fields you choose, not the whole
  document, and `_event`: new or changed. Read the rows of a document with Record > Get and Tabular Sections. To
  get rows from the trigger itself, set Fields by an expression that names the tabular section, such as
  `{{ ['Товары'] }}`: the list offers header fields only.
- The trigger finds documents by their Date. It looks back Look Back hours from the newest document date it has seen
  that has already passed, or from its first poll while it has seen none. So after n8n has been stopped, even for
  longer than Look Back, the next poll emits the documents created meanwhile. It never emits a document whose date is
  already older than the window when it appears, such as an order entered today and dated last week. Look Back is 24
  hours unless you change it, and at most 168. Raising it on a trigger that has already polled does not move the
  start of the window back: the window grows to the new length as time passes.
- The trigger hands each document over once. When a later node of that run fails, the document is not handed over
  again. Turn on Retry On Fail on the nodes after the trigger and set an Error Workflow in the workflow settings;
  n8n 2.48 runs it only when it is published. Once 1C or the mail server answers again, press Retry on the failed
  execution: it goes on with the same document.
- A poll that 1C refuses, for example with BUSY after the repeats, is saved as a failed execution and starts the
  Error Workflow. Nothing is lost: the next poll emits what that one missed.
- A document dated in the future, for example with a mistyped year, is emitted once when it appears and does not move
  the window. If the 1C clock or time zone is ahead of n8n, new documents are still emitted at once. The trigger
  keeps such a document in its memory, about 80 bytes of static data, until the window's start passes its date, even
  after it is deleted in 1C. While it is in 1C and not marked for deletion, each pass reads it again, so each 10,000
  such documents make a pass over the window one poll longer.
- The window never moves back. After a change to or from summer time, a change of the workflow time zone or a larger
  Look Back, it keeps its last start, so nothing is emitted twice. A larger Look Back reaches its full width only as
  time passes.
- New or Changed emits a change only while the document's date is inside the window. With Only Posted, a document
  posted after its date left the window is never emitted. Raise Look Back if documents are edited or posted late,
  but keep the window under 20,000 documents. A document whose date moves forward after its old date has left the
  window, as with operational posting, is emitted again, as new.
- When the window holds more than 10,000 documents, the trigger reads it in batches of 10,000 per poll, oldest first,
  and then starts again from the window's start. A new document can wait about one poll for every 10,000 documents in
  the window: in a window of 25,000, usually 3 polls. The window's start moves up with each batch, so a document posted
  or changed while the batches run is emitted only if its date is still inside the window when a later batch reads it.
- 1C answers each page of a poll as a new query. When a document enters or leaves the part already read, the poll reads
  on from the second of the last document it read, so nothing is skipped, and a document read twice is emitted once.
  Only when 500 or more documents share that second does the poll stop there, and the next poll reads on. During the
  first poll, such a change can make a document that already existed be emitted later, as new.
- If the window holds more than 20,000 documents dated up to the newest date that has passed, its start moves up to
  keep about the newest 20,000 of them. Documents dated in the future do not count, and neither do those that a pass
  in batches has still to read: until that pass ends, the state can hold up to about 40,000 documents, or about 3 MB
  of static data, plus about 80 bytes for each document dated in the future. A document dated before that start
  which is posted, changed or saved late is not emitted.
- The first poll must read its whole window. "More than 10000 documents are dated … or later" means it cannot:
  reduce Look Back. Documents dated after now count too, so if most of them are, check the workflow time zone and
  the dates of those documents in 1C instead.
- "10000 or more documents are dated …" means at least 10,000 documents share one second. The trigger cannot read past
  them and stays stopped. If those documents are a mistake, mark them for deletion in 1C or give them different times:
  the next poll goes on and emits what was created meanwhile. Otherwise delete the node and add a new trigger node with
  another name and Look Back 1, once that second is more than an hour in the past. Never give a node the old name again:
  n8n keeps the stopped state under that name.
- The state of Document Dates and Comparing Records belongs to one publication address. Another base, or a new address
  of the same base, starts a new baseline: documents already there are not emitted, and neither are those created
  between the last poll and the switch. A new user or password keeps the state.
- On a busy base, poll every 5 to 15 minutes with a Look Back that holds fewer than 10,000 documents, so each poll
  usually reads the whole window at once.
- With `N8N_SCHEDULER_POLL_TRIGGERS_ENABLED=true`, also set `N8N_POLLER_DURABLE_CURSORS_ENABLED=true`. This mode is
  untested.

## Known limits

- **Query, and Report as rows or cells,** return 50 rows unless you change the Limit, at most 1,000. The last row has
  `truncated: true` when there are more. Return All gives up to 100,000 rows, and an answer of up to 32 MB.
- **Columns of a query:** give each a name with КАК (AS). Without one, the name follows the language of the
  configuration, `Ссылка_Key` or `Ref_Key`, and a workflow built on another base finds no field.
- **Reports:** the variants that people saved in 1C for everybody are listed when the configuration has the library.
- Not in 0.4.0: orders from n8n to 1C over CommerceML, zip exchange, pictures, EnterpriseData, e-Factura, physical
  deletion of records, writes to registers that documents write to, writes to constants, a stand-alone MCP server.
  n8n's MCP Server Trigger can expose the 1C tool.
- **PDF and Excel files** use the fonts of the 1C server. On Linux install the fonts of your forms there, or 1C takes
  others and the lines can break elsewhere. The free Training version of 1C refuses to save such files.
- **Report rows** come from the data schema of the report. The report's own code does not run, so compare the figures
  with Cells once. A report that prepares its data in code, or limits its groups, says so and gives only cells and
  files. A field that can link to several kinds of records takes `Catalog_Name/key` in a filter.
- **Print forms made as Word files** come as `.docx`, one record at a time.
- **On a file base** 1C locks whole tables. While a user's long posting of a watched document runs, another save of a
  watched object waits for it. A client-server base has no such wait.
- Stock per characteristic (size, colour) is not available: the answer covers the item as a whole.
- Equals, Not Equals, the greater and less comparisons and Sort do not work on a text of unlimited length, such as
  the comment of a document in many configurations. 1C answers with an error, and the node then says so. Contains
  and Starts With work. 1C's metadata does not show which texts are of unlimited length.
- A request's timeout limits each wait for the next part of 1C's answer, not the total time; the size caps bound the
  rest. Only an AI tool's reads have a limit in all, 30 seconds, and its hourly load of 1C's object list does not.
- **Set-up errors on the 1C side reach the agent in full.** CONFIGURATION, for example ignored virtual-table
  parameters, reaches an AI agent with its message, which names a credential setting. The agent may repeat it to the
  chat user. The product check's `_warnings` about a missing Item Type Field reaches it too, with the catalog and
  field names.
- **Ignored parameters are not always seen.** Get Balance and the turnovers cannot tell when 1C ignores their
  parameters. Neither can the product check when the search matches every item that has stock; its stock may then
  include movements dated after now.
- **Large crafted answers.** A 4 MiB answer made of many long crafted texts keeps n8n busy for about 0.6 seconds on
  a fast desktop CPU (Apple M4), and longer on a small server, while the node cleans it for an AI agent.
- **Exchange uploads.** The Exchange Trigger keeps an upload only after the login and session checks pass. It reads
  and drops up to 8 MiB of a refused one, so a stranger can still make n8n read that much per request.
- **Login floods.** Wrong logins are limited per address, not in total, so a flood from many addresses, such as a
  whole IPv6 /48, is stopped by the password alone: the trigger refuses one of fewer than 20 characters. Someone
  behind the same NAT address who knows the exchange URL can lock out a 1C's first login after n8n restarts, for 15
  minutes, until that 1C has logged in once.
- **Some of 1C's reasons are known by their words,** in Russian, English and Romanian: a missing right, a key that
  already exists, a lock, the session limit, an expired password, a closed base, a session that an administrator ended.
  1C uses the language of its server, not that of the 1C user. On a server in another language a write would show as "1C
  refused the operation." and a read as "1C could not run this query.", with 1C's text in the description. On a 1C
  server some of these texts are the database's own, in English, such as "division by zero". Build no logic on them.
- The Fields list of Get Turnovers also offers Period, Recorder, LineNumber and the fields that end in Period. 1C
  returns none of them in a turnover row, so a chosen one is simply missing from the result.

## How it was tested

- **Unit tests:** 948 tests with Node's test runner against a simulated 1C OData server, a mock of the extension and
  a mock exchange server. The simulator was built from 1C's documentation, then corrected where the real 1C answered
  differently and the node depends on the answer. CI runs them on every push.
- **A real 1C:** 170 tests run the nodes against 1C:Enterprise on Linux in Docker: file bases behind Apache 2.4. They use
  the fake n8n context of the unit tests, not n8n itself. `trade` is a twin of the simulator's base with Russian names:
  catalogs with folders, documents that post, stock, prices, an accounting register, HTTP services, five users, one of
  them with record-level limits, and the extension with Safe mode on and off. `sales` is 1C's own English example "Sales
  Invoice Document" with a few additions. For 0.4.0 they ran on the full platform 8.3.27.2342, where the few that expect
  a limit of the free Training version do not apply. On the Training version 8.3.27.1688, for which the scripts of this
  repository are made, they last ran for 0.3.0.
- **By hand on that full platform, for 0.4.0:** a base of 50,000 items and 106,000 documents, also while people
  change it; locks, races and lost answers; backup and restore; messages of the 1C server in Russian, English and
  Romanian; the extension in compatibility mode 8.3.11 and with automatic locks.
- **A client/server base** on PostgreSQL: with 0.3.0 reads, writes, the trigger and a working process that dies during a
  call; with 0.4.0 up to ten saves at once of the same and of different records, transactions in crossed order, the same
  record created eight times at once, expected versions and the event queue, with managed and with automatic locks.
- **The extension with 1C's Standard Subsystems Library** 3.1.12 (international edition, demo configuration): its print
  forms and reports as cells, rows, PDF and Excel, and attached files, were run by hand. The Russian edition and older
  versions were compared with their published source, not run.
- **n8n against the real 1C,** by hand: version 2 of the node ran in n8n 3.8.2 against both bases, and ten workflows
  built with version 1 ran in 2.48.4 and 3.8.2 against `trade`, all with 0.3.0. The trigger of 0.4.0 ran in 3.7.6
  against the simulator.
- **End-to-end:** in n8n 3.7.6 in Docker, against the simulator. The test installs the packed file, imports credentials
  and workflows, tests the credentials over n8n's API, runs reads and a create, a refused read that must leave through
  the error output, the MCP Server Trigger, an AI Agent on a mock model, a CommerceML exchange, the polling trigger, a
  1C that sends its answer a byte at a time, and the Telegram example against mock servers.
- **Tested only without a real 1C:** a pool of sessions and its 406; the trigger's batches of 10,000 and its limit of
  20,000 documents; IIS and its limits; TLS, Cloudflare Access, proxies and n8n's SSRF block; the 30-second limit of a
  tool read; and the whole Exchange Trigger, because neither base has an exchange with a website.
- **Not yet tested:** a bought licence, a platform older than 8.3.27, Microsoft SQL Server, saves over COM or in the
  ordinary application, a colleague's real window that holds a record (the lock was made by 1C code), a Moldovan
  configuration, 1C's lock after failed logins, a real exchange from 1C, the Telegram example with a real bot and model,
  and other versions of n8n.

## Development

```bash
npm run build && npm run lint && npm test && npm run test:e2e
```

The end-to-end test needs Docker, the local image `n8nio/n8n:3.7.6`, or another one named in `N8N_IMAGE`, and the
free host ports 15678, 18445 and 18444. GitHub Actions runs all four on each pull request, with n8n's own package scan,
and `npm audit` daily.

To release, set the new version in `package.json` and `CHANGELOG.md`, merge, then push a tag with the version alone,
such as `0.2.0`. The Publish workflow publishes it to npm with provenance; its header holds the one-time npm set-up.

### The 1C extension

`extension/src` is the extension as XML and 1C code, as Designer writes it. `extension/build.sh` makes the `.cfe` with
1C's `ibcmd`, which comes with the server part of the full platform. `test/real-1c/trade/extension.sh safe` or
`unsafe` checks the syntax with 1C and loads the source into the test base, with Safe mode on or off. After a change
raise the version in `Configuration.xml`, in `n8n_Сервис` and in `nodes/OneC/actions/metadata.ts`, and build the `.cfe`
again.

### The tests against a real 1C

```bash
npm run test:real
```

It runs the files in `test/real/` one after another, because the Training version serves one request at a
time. Each file rebuilds its base before and after, so the whole run takes about 4 minutes. It needs Docker, curl,
python3 and the container `onec-real`. Nothing else may call the two bases meanwhile. A run that is interrupted,
or whose rebuild fails, leaves a base changed or half built: run its `build.sh` again. To set the container up:

1. Get the installer of the Training version, `setup-training-8.3.27.1688-x86_64.run`, from 1c-dn.com with your own
   account, and from the same site 1C's example "Sales Invoice Document", a `.dt` file. Keep both, and the image,
   out of this repository: 1C's licence does not allow passing the platform on.
2. Build the image. It is x86_64 only:

   ```bash
   docker build --platform linux/amd64 --build-context installer=/folder/with/the/installer -t onec-training:8.3.27.1688 test/real-1c
   ```

3. Put the helper and the example where the container finds them. `.real-1c/` is ignored by git:

   ```bash
   mkdir -p .real-1c/data/bin .real-1c/data/examples && cp test/real-1c/onec.sh .real-1c/data/bin/ && cp /path/to/the/example.dt .real-1c/data/examples/sales-invoice.dt
   ```

4. Start the container. Keep the port on 127.0.0.1: this 1C has no passwords.

   ```bash
   docker run -d --name onec-real --platform linux/amd64 -p 127.0.0.1:18080:80 -v onec-bases:/bases -v "$PWD/.real-1c/data:/data" --entrypoint bash onec-training:8.3.27.1688 -c "grep -q '^ServerName' /etc/apache2/apache2.conf || echo 'ServerName localhost' >> /etc/apache2/apache2.conf; apache2ctl start; exec sleep infinity"
   ```

5. Build the two bases, 13 and 20 seconds, then run the tests:

   ```bash
   test/real-1c/trade/build.sh && test/real-1c/sales/build.sh
   ```

With the full platform in place of the Training version, the program names and paths in `Dockerfile` and
`onec.sh` differ (`1cv8`, `webinst`, `/opt/1cv8`) and 1C needs a licence. That set-up has not been tried.

## License

MIT, see `LICENSE`.
