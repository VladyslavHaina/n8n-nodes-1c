# @polidataverse/n8n-nodes-1c

n8n nodes for 1C:Enterprise 8.3. Read catalogs, documents and registers. Answer "is this item in stock, and at what
price?" from an AI chat bot. Create and post documents. Start a workflow when something changes in 1C. Receive the
catalog, prices and stock that 1C sends to a website.

One node, two levels. With 1C's own OData interface alone it reads and writes records and registers. With a small
free extension installed in 1C, the same node also runs queries and reports, makes PDF and Excel files of invoices,
handles attached files, saves several records in one transaction, and reacts to every change.

Version 0.3.0: see `CHANGELOG.md`. MIT licence. Tested against a simulated 1C, in n8n 2.48.4,
and 3.8.2, and against one real 1C: the free Training version of platform 8.3.27. See How it was tested for what that covers
and what it does not.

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

Tested on n8n 2.48.4 with Node.js 22. n8n 2.48.3 and later hold every published n8n security fix. Keep the Execute
Command node excluded: one advisory on it has no fix. For an n8n that can be reached from the internet, our security
research recommends the newest 2.48 patch (2.48.8 on 24 November 2026) or stable 2.49.5. The package was also
tested on 3.8.2. Run the end-to-end test (see Development) on another version before you move a client to it.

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

1. **Publish the base for n8n only.** In Designer: Administration, then Publish to web server, with the OData
   interface ticked. Use a separate publication that nothing else uses. Its `default.vrd` must hold:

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
3. **Create an integration user.** Use a Latin login. Give it a role that allows only what n8n needs. Its role is
   the real limit on what n8n and any AI agent can read. Balances, turnovers and slices take no record-level
   filtering, so the user needs plain read rights on the registers it reads. Check four things:
   - The Read right on an object is enough to read it over OData. The role needs no right to start a 1C client.
   - No password expiry and no forced password change. By 1C's guide, a user who must change the password and may
     not is refused at sign-in. Clear Show in list for the user.
   - The role of a write user holds no right to delete. See "Nothing is deleted" under Creating records safely.
   - 1C lists every published object to every user. So the credential test passes, and the node's object and field
     lists fill, also for a user who may read none of the data.
4. **Serve it over HTTPS.** Put a TLS reverse proxy in front of IIS or Apache, or use Cloudflare Tunnel. Plain `http`
   works only for `localhost`. A self-signed certificate: start n8n with `NODE_EXTRA_CA_CERTS=/path/to/ca.pem`. No
   setting skips the certificate check.
5. **On IIS, raise the query limit.** IIS refuses query strings over 2048 bytes by default. A product search of four
   words over the default search fields (Description, Артикул, Code) takes about 900 to 2,800 bytes. Each a, i, s
   and t costs most, because the search also matches the letter with its diacritic: four short words fit, four long
   Romanian words do not. Raise `requestLimits maxQueryString` in the publication's `web.config`, for example to
   8192. Until then a longer search fails with REQUEST_TOO_LARGE, and an AI agent is told "The search is too long.
   Search again with fewer words." Apache takes a request line of up to 8,190 bytes (`LimitRequestLine`) and answers
   a longer one with 414: the same error, and the same words to an agent. Only a search of very long words gets
   that far.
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
  failed logins. A test against a server that never answers can take up to 5 minutes: that is n8n's own limit for
  credential tests.
- Objects newly published in 1C appear after up to an hour, or after an n8n restart: the node keeps the base's
  description for an hour.
- At most 2 requests per credential run at once in each n8n process.

A first read, once Test passes:

1. Add the **1C:Enterprise** node to a workflow and pick the credential.
2. Keep Resource on Record and choose the operation Get Many.
3. Pick a catalog in the object list; its name starts with `Catalog_`. The list comes from 1C.
4. Run the node. It returns up to 50 records of that catalog.

Traps on the 1C side:

- **A 1C that allows one session.** The Training version allows one session per base. 1C's Community License allows
  one session through a web server; whether OData counts toward it is not tested. On such a base write
  `reuseSessions="dontuse"` in the `<standardOdata>` line: with `autouse` the idle session keeps the only place, and
  the next request is refused. Of two requests at the same moment, 1C usually makes one wait and sometimes refuses
  it. On the Training version it refused fewer than 1 in 100 reads on kept connections. On a new connection each, as
  n8n's requests come, it refused about 1 in 10 with two callers, 1 in 5 to 1 in 3 with three to five, and about 4
  in 5 with 33. The node shows a refusal as BUSY, with 1C's text in the description. It repeats a read on BUSY up to
  three times, after 0.1 to 0.2, then 1 to 2 and 3 to 6 seconds (as an AI tool, twice). A write is not repeated:
  turn on Retry On Fail for it. A create is safe to repeat, because of its Idempotency Key. For an HTTP Service
  call, turn it on only if the handler is safe to run twice.
- **A file base serves one request at a time,** by 1C's administrator guide, and wants one web-server process for
  each publication: on Linux, Apache's worker module with `ServerLimit 1`. One slow register read holds up every
  other caller, so narrow register reads with Conditions.
- **Before 1C is updated or restored, stop the workflows and restart the web server.** 1C needs the base to itself.
  On a test base an update failed with "Ошибка исключительной блокировки информационной базы" a minute after the
  last request, and went through only after Apache was restarted.
- **After a restore, restart the web server again.** Apache went on answering from a base that had been deleted
  and created again. Reads sent through such a rebuild were answered from the old base, and then failed to sign in
  or found nothing. Check OData's object list afterwards.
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

**What it needs.** 1C:Enterprise 8.3.14 or later, any configuration. It changes none of the configuration's own
objects. Print Form and File need the Standard Subsystems Library (BSP), in its Russian or international edition.
A Basic licence allows no extensions.

**Install it** (a 1C administrator, about ten minutes, first on a copy of the base):

1. Make a backup.
2. In 1C: All functions > Standard > Configuration extensions management (in many configurations also
   Administration > Print forms, reports and data processors > Extensions). Add `n8n_Polidataverse.cfe`, then
   restart 1C.
3. Give the 1C user of n8n the role **Access to the n8n service** (`n8n_Доступ`). In a configuration with the
   library, add the role to the user's access profile, or the library takes it away again. Do not give n8n a user
   with full rights: the extension shows each user only what the user's other roles allow.
4. Let the web publication serve extensions. In `default.vrd`:

   ```xml
   <httpServices publishByDefault="true" publishExtensionsByDefault="true"/>
   ```

   To open this service only, write
   `<httpServices publishByDefault="false"><service name="n8n_API" rootUrl="n8n-polidataverse" enable="true"/></httpServices>`.
   Then restart the web server. Publishing again from Designer rewrites the file.
5. In n8n, run **Metadata > Check Connection**. It lists what works in this base, and why something does not.

**Safe mode.** 1C runs a new extension in Safe mode.

| | Safe mode on | Safe mode off |
|---|---|---|
| Queries, reports, print forms, Save Several Together, reading files | Yes | Yes |
| Attaching files | Only when the 1C user has every right that the library needs for it | Yes |
| The trigger by events | No | Yes |

An administrator turns it off in the list of extensions. Do that only for the trigger or for attaching files.

**How the trigger by events works.** 1C writes each change to a queue in the same transaction as the change, so none
is lost, and n8n fetches and confirms them. After seven days in which nobody asks for a queue, 1C stops writing to it.
The next poll of any trigger, or Metadata > Check Connection, then deletes it, so run that once after you switch the
last trigger off. A trigger that comes back later says in the log of n8n that it missed changes. One base serves at
most 100 triggers. On the test base the queue added less than one millisecond to a save.

1C calls the event handlers where the object is saved: on the server, in a COM connection or in the ordinary
application. The extension is built for all three, and 1C's syntax check passes for each, but only saves on the server
have been tested. If other programs write to your base over COM, try the extension on a copy first.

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
  (`ФизическиеЛица`, Individuals, People), surname, patronymic, cost, purchase, margin, markup, supplier, vendor.
  Two words written as one, such as `Lastname` or `CODFISCAL`, are refused too. The check goes by name only, so a
  field with another name passes. For such data, call a sub-workflow with a 1C node (Call n8n Workflow Tool): there
  the node runs in normal mode, and you decide what the agent gets.
- **A query as a tool:** the model can fill only the parameters. When the query has ПОДОБНО (LIKE), the node refuses
  `%`, `_` and `[` in a parameter given by an expression, because a lone `%` would match every row, and wants at least
  3 characters for a parameter of such a pattern. Put the wildcards in the query: `ПОДОБНО "%" + &Name + "%"`.
- **Treat 1C text as untrusted.** The node removes HTML markup, links and invisible characters from what the model
  sees. Links are any `scheme://`; `mailto:`, `tg:`, `tel:`, `sms:`, `viber:`, `whatsapp:` and `javascript:`; `data:`
  URIs; `www.`; a host with a path, also with a port, such as `t.me:443/bot`; Telegram @names, an @ and five or more
  Latin letters, digits or `_`, the first a letter; and e-mail addresses, from the @ on. An ideographic full stop
  (`。`) counts as a dot, and a link glued to a Latin word goes with that word. One of these schemes without `//`,
  such as `tg:`, stays when a Latin letter (a to z) comes right before it, so that names like `Hotel:Ritz` are kept.
  An @name stays when a Latin letter, a digit or `_` comes right before the @, as Telegram does: `Tricou@Adidas` is
  kept, and so is `Telegram@evil_shop_bot`. Some links still pass: a bare domain or `evil.md?pay=1` with no path, an
  IP address with a path, a host with letters outside a to z, such as `магазин.md/pay` or `𝐭.𝐦𝐞/pay` (a browser
  opens it as t.me/pay), a four-letter @name, a phone number, and other schemes without `//`, such as `skype:`. Some
  text that is not a link goes too: `Art.Nr/12` and `Fact.nr:12/2026` become `[link]`, and a space after the dot or
  the colon keeps them. A spec with dotted words right after an @, such as `5V@2.4A.QC3` or `i7@3.0GHz.Tray`, goes
  from the @ on, and a space after the @ keeps it. `Футболка@Adidas` becomes `Футболка[link]` and `@Chisinău` becomes
  `[link]`, although Telegram shows no @name there: a Romanian or Russian letter right before the @ or right after
  the Latin letters does not keep it. Text in angle brackets that starts with a Latin letter, such as
  `<Nu folositi>`, is removed too. The node reads only the first 65,536 characters of each text, and the model gets
  at most 200 characters of it (120 for a product name). Tell the agent to quote prices and stock only from the tool,
  and never to repeat links, @names, e-mail addresses or phone numbers.
- **What the model sees is trimmed:** at most 50 rows (10 products) and at most 16,000 characters. When more rows
  match, the last row has `truncated: true` (the product check says `more: true`), so the model knows the list is not
  whole. If one record alone is larger, the tool returns RESPONSE_TOO_LARGE: choose fewer fields. Errors reach the
  model with their code and the node's own message, never 1C's text. Set-up errors (sign-in, Cloudflare Access, the
  SSRF block, TLS, the publication, a web page instead of OData, a redirect, an unreachable server) reach it only as
  "1C is unavailable right now. Try again shortly."; the full message stays in the execution.
- **On Error set to continue keeps 1C's reason.** The failed item has `error`, the node's own message, and
  `details`, 1C's code and text when 1C gave a reason. With "Continue (using error output)" the item goes to the
  error output. There n8n 2.48 puts the input item's fields beside them, so an input field named `details` shows
  there when 1C gave no reason. As a tool the node never returns 1C's text. In a normal workflow, treat `details` as
  untrusted text before you show it to a customer or pass it to a model. n8n's Retry On Fail repeats such a node on
  any error, also on one that cannot pass, such as an empty key.
- **Limit the bot.** Turn on authentication for the MCP Server Trigger (its default is none). Rate-limit by chat ID
  before the agent, and keep the agent's Max Iterations low. Each tool read has 30 seconds in all, retries
  included: a read still waiting for one of its credential's 2 request slots then gets BUSY, and one still waiting
  for 1C gets TIMEOUT. Loading 1C's object list, once an hour per credential, is not inside those 30 seconds, so the
  first tool call in an hour can take longer.
- **File > Upload stores what it is given.** It refuses the file types that the 1C base forbids in its own settings,
  if that setting is on. Check files that come from customers before you attach them.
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
  static data, for up to 20,000 records with Comparing Records. The
  Exchange Trigger keeps uploaded files in memory and drops them when the exchange ends, after 30 minutes without a
  request, or when the workflow is deactivated.
- **The Exchange Trigger takes catalogs only.** It refuses orders from 1C, so no customer orders pass through it. To
  stop password guessing it keeps client IP addresses with a hash of the login name, in memory only: failed logins
  for 15 minutes, and the last 64 successful logins until the workflow is deactivated or n8n restarts.
- **Logs hold no personal data.** The nodes log two warnings: about the set-up of an exchange, and about a trigger
  whose queue 1C had dropped.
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

## Reading records

- **Table rows:** choose them under Tabular Sections on Get, Get Many or Search. Each row has the `Ref_Key` of its
  record. A tabular section cannot be read as an object of its own, and an AI tool gets no rows. The editor ends
  the label of such a list with "Names or IDs": Tabular Section Names or IDs, Field Names or IDs.
- **A reference comes as its key,** such as `Контрагент_Key`, and in version 2 also with its name. In version 1 and
  as an AI tool, choose `Контрагент_Name` under Fields to get the name.
- **A long list in parts:** the option Skip leaves out the first results. Return All stops at 100,000.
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
  or deleted: web servers refuse it in an address.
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
  `truncated: true`. 1C computes the whole table before the node cuts it, so narrow it with Conditions.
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
- **A new document needs a Date** (version 1) in Data, such as `2026-11-24T10:15:00`: the 1C server's time, with no time zone.
  1C does not date a document itself, and the node refuses one without a date before it sends anything.
- 1C may cut long text or round a number without an error. The node compares what 1C stored with what it sent, in
  the record and in each table row, and lists every difference in `_warnings`. A field name that 1C does not know
  is refused before sending, also in a table row: 1C itself would drop it without a word.
- **1C runs no fill checks over OData.** Its access rights and its handlers do run. On the test bases a reference
  to a record that does not exist and a negative quantity were stored as sent, with no warning. Check required
  fields and references in the workflow.
- **Table rows:** in Data, a tabular section is a list of rows and replaces all rows of that section. The node
  numbers the rows itself.
- **Posted documents:** Update refuses a posted document. In version 2 the option Post Again unposts it, changes it
  and posts it again; if a step fails, the node posts it as it was or says that it is unposted, so do not combine it
  with Retry On Fail. Without the option run Unpost, Update, then Post. 1C itself would change the document and leave its register movements as they were. Posted and
  DeletionMark cannot be set in Data; use Post, Unpost and Set Deletion Mark. 1C would take `Posted: true` and
  mark the document as posted without posting it.
- **A refused posting often has no reason.** Post fails with "1C refused the operation.", and the document stays
  saved and unposted. The description holds what 1C sent. With the usual 1C code for a refusal that is only "Не
  удалось провести" and the document's name. The reason arrives only when the 1C code raises an exception, after the
  handler's name and line. Whether posting checks stock at all is up to the configuration: on a test base a sale
  dated in the past was posted and left a negative balance.
- **Post, Unpost and Set Deletion Mark can be repeated.** A record already in the wanted state comes back with
  `_changed: false`, and nothing is written.
- **Expected Data Version is checked by the node,** just before it writes. 1C 8.3.27 ignores the `If-Match` header
  the node also sends, so two writers at the same moment can still overwrite each other.
- **No record is deleted.** The node sends DELETE only for a row of an information register, in Delete Row. 1C itself
  accepts it for records too, from a user who has the right, and removes a record at once, posted or not. Keep the
  right to delete out of the integration user's role.
- Numbers given as text, in filters or in Data, may have at most 15 significant digits. Longer ones are refused
  instead of rounded.
- Operational posting needs a document dated now and a configuration that allows it. 1C refuses it for a document
  dated days ago. Keep it off unless you need it.
- **Save Several Together** (needs the extension) saves all its records or none, up to 200. Each record has `object`,
  `data` and either `sourceId`, the same as the Idempotency Key, or `Ref_Key`. `post: true` posts a document, also one
  that an earlier run saved unposted; nothing else in an existing record changes when it has a `sourceId`. Check
  Only lets 1C do all its checks and then takes everything back. 1C also checks the fields it marks as required,
  which it does not do over OData.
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
  the item. Turn on n8n's Retry On Fail only for handlers that are safe to run twice.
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
  | Limit | See below | 20,000 records; each poll reads all their keys | 100 changes with their records in one poll, 500 without |
  | Good for | Orders of a busy base | Clients, products | Everything else |

  None of them watches a register, such as prices or stock. Watch the document that sets the prices, or read the
  register on a schedule.
- **The first look only remembers what exists,** whatever Watch By says. n8n 2 takes it when the workflow is activated.
  n8n 3 counts from the first scheduled poll, so what is saved between the activation and that poll is not reported: up to a minute
  with Every Minute, up to a day with Every Day.
- When a poll is still running at the time of the next one, the next one does nothing.

- **1C Extension:** each event comes once, with `_event`, `_isNew`, `_object`, `_time` and `_user`. A new order that is
  posted at once is one event `posted` with `_isNew: true`; Created matches it too. The record is read when the event
  arrives, so it shows the record as it is now. Events reach n8n at least once: if n8n stops in the middle of a poll,
  they come again. By default changes made with the 1C user of the credential are left out, so that a workflow does
  not start itself. The trigger shows only records that this 1C user may read; of a deleted record it always shows
  the key, the time and the user who deleted it.
- **Comparing Records:** the first poll remembers what exists. A poll hands over at most 100 records, and the
  next one the rest. Poll often enough that fewer than 100 records change in between: records that keep changing can
  otherwise hold up the others.

The rest of this section is about **Document Dates**.

- Set 1C Time Zone in the credential, usually Europe/Chisinau, or the workflow time zone. n8n's default is
  America/New_York.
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
- Mass re-posting in 1C (month-end closing) changes every re-posted document, so New or Changed emits them all.
- When the window holds more than 10,000 documents, after a pause, an outage or a burst or on a busy base, the
  trigger reads it in batches of 10,000 per poll, oldest first, and then starts again from the window's start. A
  new document can wait about one poll for every 10,000 documents in the window: in a window of 25,000, usually 3
  polls. Each batch, and each new query after a shift (below), reads its first second again, and those documents
  count toward the 10,000, so a pass can take more polls when many documents share each second. The window's start
  moves up with each batch, so a document posted or changed while the batches run is emitted only if its date is
  still inside the window when a later batch reads it.
- 1C answers each page of a poll as a new query. When a document enters or leaves the part a poll has already read
  before it reads the next page, for example because it is marked for deletion, dated earlier or later, or posted
  or unposted with Only Posted, the poll reads on with a new query from the second of the last document it read.
  Nothing is skipped. That costs one request more, or a few when hundreds of documents share that second. A
  document read twice in one poll is emitted once, with what was read last. Only when 500 or more documents share
  that second does the poll stop there, and the next poll reads on. While 1C keeps doing this to such documents in
  bulk, as when it posts an import dated to one second with Only Posted, later documents wait until that work ends.
  During the first poll, such a change can instead make a document that already existed be emitted later, as new.
- If the window holds more than 20,000 documents dated up to the newest date that has passed, its start moves up to
  keep about the newest 20,000 of them. Documents dated in the future do not count, and neither do those that a pass
  in batches has still to read: until that pass ends, the state can hold up to about 40,000 documents, or about 3 MB
  of static data, plus about 80 bytes for each document dated in the future. A document dated before that start
  which is posted, changed or saved late is not emitted.
- The first poll must read its whole window. "More than 10000 documents are dated … or later" means it cannot:
  reduce Look Back. Documents dated after now count too, so if most of them are, check the workflow time zone and
  the dates of those documents in 1C instead.
- "10000 or more documents are dated …" means at least 10,000 documents share one second. The trigger cannot read
  past them and stays stopped, even after that second has passed. If those documents are a mistake, mark them for
  deletion in 1C or give them different times, and keep the node: its next poll goes on and emits what was created
  meanwhile. Otherwise delete the node and add a new trigger node with another name and Look Back 1. Activate it once
  that second is more than an hour in the past; until then it fails too. It does not emit the documents
  created before its first poll. Raise Look Back afterwards if you need to. Never give a node the old name again:
  n8n keeps the stopped state under that name.
- The trigger's state belongs to one publication address. Pointing the credential at another base, or at a new
  address of the same base, starts a new baseline: documents already there are not emitted, and neither are those
  created between the last poll and the switch. A new user or password keeps the state.
- On a busy base, poll every 5 to 15 minutes with a Look Back that holds fewer than 10,000 documents, so each poll
  usually reads the whole window at once.
- With `N8N_SCHEDULER_POLL_TRIGGERS_ENABLED=true`, also set `N8N_POLLER_DURABLE_CURSORS_ENABLED=true`. This mode is
  untested.

## Known limits

- **Query, and Report as rows or cells,** return 50 rows unless you change the Limit, at most 1,000. The last row has
  `truncated: true` when there are more. Return All gives up to 100,000 rows, and an answer of up to 32 MB.
- Not in 0.3.0: orders from n8n to 1C over CommerceML, zip exchange, pictures, EnterpriseData, e-Factura, physical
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
- **Some of 1C's reasons are known by their Russian wording:** a missing right on a write or on a read by key, a
  key that already exists, the session limit, the Training version's refusal of a password, a field 1C cannot
  compare or sort by. A 1C that words them differently has not been seen. There a write would show as "1C refused
  the operation." and a read as "1C could not run this query.", with 1C's text in the description. A create that
  loses a race for its key still returns the record: after a refusal the node reads the key back. The session
  limit and the refused password would show as "1C is unavailable right now.", and a read would be repeated.
- The Fields list of Get Turnovers also offers Period, Recorder, LineNumber and the fields that end in Period. 1C
  returns none of them in a turnover row, so a chosen one is simply missing from the result.

## How it was tested

- **Unit tests:** 881 tests with Node's test runner against a simulated 1C OData server, a mock of the extension and
  a mock exchange server. The simulator was built from 1C's documentation, then corrected where the real 1C answered
  differently and the node depends on the answer. Every fixed bug has a test that fails without the fix. CI runs them
  on every push.
- **A real 1C:** 166 tests run the nodes against 1C:Enterprise 8.3.27.1688, the free Training version, on Linux in
  Docker: file bases behind Apache 2.4, with Russian messages. They use the fake n8n context of the unit tests,
  not n8n itself. There are two bases. `trade` is a twin of the simulator's base with Russian names: catalogs
  with folders, orders and sales that post, stock, prices, an accounting register, HTTP services, five users, one of
  them with record-level limits, and the extension with Safe mode on and off. `sales` is 1C's own English example
  "Sales Invoice Document", with a price register, an enumeration and a constant added.
- **PDF and Excel on a real 1C:** print forms and a report were saved as both, with Safe mode on and off, on the full
  platform 8.3.27.2342 with 1C's free developer licence, and opened. This was done by hand.
- **The extension with 1C's Standard Subsystems Library** 3.1.12 (international edition, demo configuration): its own
  print forms and reports as cells and rows, and attached files, were run by hand. The names of the Russian edition
  were compared with its published source, not run.
- **n8n against the real 1C:** version 2 of the node ran in n8n 3.8.2 against both bases, in the editor and in
  published workflows. Ten workflows built with version 1 (chat assistants, an MCP server, forms, the trigger with a
  mail and an approval, reports) ran in n8n 2.48.4 and 3.8.2 against `trade`. Those runs were done by hand.
- **What the Training version cannot show:** it has no passwords (every user's is empty, and any other gets HTTP
  400), one session per base, at most 2,000 records in a catalog or a document type and 1,000 rows in a table, and
  no client/server mode.
- **Tested only without a real 1C:** a wrong password (401); a pool of sessions and its 406; Return All above 2,000
  records; the trigger's batches of 10,000 and its limit of 20,000 documents; IIS and its limits; TLS, Cloudflare
  Access, proxies and n8n's SSRF block; the 30-second limit of a tool read; and the whole Exchange Trigger, because
  neither base has an exchange with a website.
- **Mutation tests:** faults put into the code on purpose, one at a time. The tests catch every one in the last
  round, which covered the tool time limit, the exchange login lock, the upload read and the personal-data check.
- **End-to-end:** in n8n 2.48.4 and 3.8.2 in Docker, against the simulator. The test installs the packed file, imports
  credentials and workflows, tests the credentials over n8n's API, runs reads and a create, a refused read that
  must leave through the error output, the MCP Server Trigger, an AI Agent on a mock model, a CommerceML exchange,
  the polling trigger, a 1C that sends its answer a byte at a time (the tool read stops with TIMEOUT after 30
  seconds), and the Telegram example against mock Telegram, model and 1C servers, also when the model returns
  nothing or fails.
- **Not yet tested:** a bought licence, a client/server base, saves over COM or in the ordinary application, a Moldovan configuration, 1C's lock
  after failed logins, 1C messages in a language other than Russian, a repeatable test of n8n against a real 1C, a real
  exchange from 1C, the Telegram example with a real bot and model, and n8n versions other than 2.48.4 and 3.8.2.

## Development

```bash
npm run build
```

```bash
npm run lint
```

```bash
npm test
```

```bash
npm run test:e2e
```

The end-to-end test needs Docker, the local image `n8nio/n8n:2.48.4`, or another one named in `N8N_IMAGE`, and the
free host ports 15678, 18445 and 18444. GitHub Actions runs all four on each pull request, with n8n's own package scan, and `npm audit` daily.

To release, set the new version in `package.json` and `CHANGELOG.md`, merge, then push a tag with the version alone,
such as `0.2.0`. The Publish workflow publishes it to npm with provenance; its header holds the one-time npm set-up.

### The 1C extension

`extension/src` is the extension as XML and 1C code, as Designer writes it. `extension/build.sh` makes the `.cfe` with
1C's `ibcmd`, which comes with the server part of the full platform. `test/real-1c/trade/extension.sh safe` or
`unsafe` checks the syntax with 1C and loads the source into the test base, with Safe mode on or off. After a change
raise the version in `Configuration.xml` and in `n8n_Сервис`, and build the `.cfe` again.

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
