# @polidataverse/n8n-nodes-1c

n8n nodes for 1C:Enterprise 8.3. Read catalogs, documents and registers. Answer "is this item in stock, and at what
price?" from an AI chat bot. Create and post documents. Start a workflow when a new document appears. Receive the
catalog, prices and stock that 1C sends to a website.

Version 0.1.0. A private package: it is not published on npm. Tested against mock 1C servers and in n8n 2.48.4, not
yet against a live 1C base.

## Which path fits your base

| Your 1C base | Use |
|---|---|
| Has a web publication with OData (any configuration) | The **1C:Enterprise** node with the **1C:Enterprise OData API** credential |
| Trade Management, Small Business (UNF) or Retail, with no publication | The **1C:Enterprise Exchange Trigger**. 1C's built-in exchange with a website sends the catalog, prices and stock to n8n; keep them in an n8n Data Table |
| Accounting only, with no publication | Ask your 1C partner to publish OData. Accounting configurations usually have no exchange with a website |

## What is in the package

| Node | What it does |
|---|---|
| 1C:Enterprise | **Record:** get, get many, search, create, update, set deletion mark, post, unpost. **Register:** get records, get latest values, get first values, get balance, get turnovers, get balance and turnovers. **Product:** check availability (stock and price). **Metadata:** list objects, describe an object. **HTTP Service:** call a custom `/hs/` service of the same publication. It also works as an AI agent tool, for reads only |
| 1C:Enterprise Trigger | Polls one document type for new documents, or new and changed ones |
| 1C:Enterprise Exchange Trigger | Receives CommerceML 2.x files from 1C's exchange with a website |

| Credential | Holds |
|---|---|
| 1C:Enterprise OData API | Publication URL, 1C user and password, access (read only, or read and write), the virtual-table parameter style, an optional Cloudflare Access service token |
| 1C Exchange API | The user and password set in 1C's exchange settings |

The nodes are listed under Finance & Accounting and Sales in n8n's node panel. As an AI agent's tool, the node is
under Other Tools.

## Install

Tested on n8n 2.48.4 with Node.js 22. n8n 2.48.3 and later hold every published n8n security fix. Keep the Execute
Command node excluded: one advisory on it has no fix. For an n8n that can be reached from the internet, our security
research recommends the newest 2.48 patch (2.48.8 on 24 November 2026) or stable 2.49.5. Versions after 2.48.4 are
untested with this package, so run the end-to-end test (see Development) on a new version before you move a client
to it.

The package comes as a file, `polidataverse-n8n-nodes-1c-0.1.0.tgz`. n8n's community-nodes screen installs only from
an npm registry, so install the file from the command line:

```bash
mkdir -p ~/.n8n/nodes && cd ~/.n8n/nodes && npm install --omit=peer --legacy-peer-deps /path/to/polidataverse-n8n-nodes-1c-0.1.0.tgz
```

Then restart n8n. Never install it with a plain `npm install`: npm would add a second copy of `n8n-workflow`, and
n8n's own errors would then show as "Internal error in the 1C node".

In Docker (the official `n8nio/n8n` image, with `/home/node/.n8n` on a volume):

```bash
docker cp polidataverse-n8n-nodes-1c-0.1.0.tgz <container>:/tmp/
```

```bash
docker exec -u node <container> sh -c 'mkdir -p ~/.n8n/nodes && cd ~/.n8n/nodes && npm install --omit=peer --legacy-peer-deps /tmp/polidataverse-n8n-nodes-1c-0.1.0.tgz'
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

   Never put a user and password into the publication's connection string (`Usr=...;Pwd=...`): every caller would
   then get in as that user.
2. **Choose what OData shows.** Since compatibility mode 8.3.5 the list starts empty. In configurations built on the
   standard library: Administration, Data synchronization, Standard OData interface settings (Настройки стандартного
   интерфейса OData). The credential test tells you when nothing is published. Check the list again after a
   configuration update.
3. **Create an integration user.** Use a Latin login. Give it a role that allows only what n8n needs. Its role is
   the real limit on what n8n and any AI agent can read. Balances, turnovers and slices take no record-level
   filtering, so the user needs plain read rights on the registers it reads.
4. **Serve it over HTTPS.** Put a TLS reverse proxy in front of IIS or Apache, or use Cloudflare Tunnel. Plain `http`
   works only for `localhost`. A self-signed certificate: start n8n with `NODE_EXTRA_CA_CERTS=/path/to/ca.pem`. No
   setting skips the certificate check.
5. **On IIS, raise the query limit.** IIS refuses query strings over 2048 bytes by default. A product search of four
   Romanian words over the default search fields (Description, Артикул, Code) is already longer. Raise
   `requestLimits maxQueryString` in the publication's `web.config`, for example to 8192. Until then such a search
   fails with REQUEST_TOO_LARGE, and an AI agent is told "The search is too long. Search again with fewer words."
   Apache takes a request line of up to 8,190 bytes (`LimitRequestLine`) and answers a longer one with 414: the same
   error, and the same words to an agent. A four-word search is usually about 2,200 bytes; only very long words go
   over.
6. **Cloudflare Access (optional).** Create a service token and fill both Cloudflare Access fields of the credential.
7. **n8n's SSRF protection.** It is off by default. With `N8N_SSRF_PROTECTION_ENABLED=true` and 1C on a private
   network, add the 1C address to `N8N_SSRF_ALLOWED_IP_RANGES`, or its name to `N8N_SSRF_ALLOWED_HOSTNAMES`.
8. **Patch 1C.** Run platform 8.3.27.1644 or later.

The credential:

- **Publication URL** is the address of the publication, such as `https://1c.example.md/trade`, without
  `/odata/standard.odata` and without `?` or `#`. A publication may itself be named `odata`.
- **Virtual-table parameters:** keep Query string. 1C's guide shows this style in only one example, so check it on
  every new base: compare one item's stock and price from the node with a 1C report. When 1C ignores the parameters,
  the product check, Get Latest Values and Get First Values stop with CONFIGURATION and name the other two styles to
  try. A path style reads one item per call. IIS allows 260 characters in one URL segment, so long register
  conditions fail in a path style. For accounting stock in a path style the node reads every account of the item and
  keeps the stock accounts itself.
- **Username** takes no colon (`:`): the sign-in would cut the name there and send the rest as the password.
- **Test** checks the address, the login and that OData publishes at least one object, and says which one failed:
  1C rejected the user name or password, the address has no OData service (a 404), or OData publishes no objects.
  A base that has no users yet rejects every user name. The Training version of 1C answers 400 to a password that
  is not empty and to a request that meets another one; the test names both causes. A wrong password counts as two
  failed logins in 1C, because n8n sends it twice. A test against a server that never answers can take up to
  5 minutes: that is n8n's own limit for credential tests.
- Objects newly published in 1C appear after up to an hour, or after an n8n restart: the node keeps the base's
  description for an hour.
- At most 2 requests per credential run at once in each n8n process.
- A 1C that allows one session, such as the Training version, refuses a request that meets another one. The node
  shows that as BUSY, with 1C's text in the description. It repeats a read up to twice, after 1 to 2 and then 3 to 6
  seconds (as an AI tool, once). A write is not repeated: turn on Retry On Fail for it. A create is safe to repeat,
  because of its Idempotency Key.

## Security checklist

- **Bots get a read-only credential.** Creating, changing, marking, posting and unposting records, and every HTTP
  Service call, need Access set to Read and write. Writes go through a second credential whose 1C user may change
  only the objects n8n should change.
- **Attach the 1C node itself to the AI Agent or the MCP Server Trigger.** The AI rules below apply only then. A 1C
  node inside a sub-workflow that another tool calls (Call n8n Workflow Tool, an MCP `execute_workflow`) runs in
  normal mode, without them. Never build its Raw Filter from the model's input.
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
  The check goes by name only, so a field with another name passes. For such data, call a sub-workflow with a 1C
  node (Call n8n Workflow Tool): there the node runs in normal mode, and you decide what the agent gets.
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
  `description`, 1C's code and text when 1C gave a reason. As a tool the node never returns 1C's text. In a normal
  workflow, treat `description` as untrusted text before you show it to a customer or pass it to a model.
- **Limit the bot.** Turn on authentication for the MCP Server Trigger (its default is none). Rate-limit by chat ID
  before the agent, and keep the agent's Max Iterations low. Each tool read has 30 seconds in all, retries
  included: a read still waiting for one of its credential's 2 request slots then gets BUSY, and one still waiting
  for 1C gets TIMEOUT. Loading 1C's object list, once an hour per credential, is not inside those 30 seconds, so the
  first tool call in an hour can take longer.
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
   sentence in your customers' language.
9. A photo's caption counts as its text. A message without text, such as a sticker, still gets a short answer.
10. Set `WEBHOOK_URL` to n8n's public HTTPS address, then publish the workflow: that registers the bot's webhook
    with Telegram, with a secret token. The file carries the trigger's webhook ID, so it can be published right
    after `n8n import:workflow`. To run two copies in one n8n, delete and re-add the Telegram Trigger in the second
    one, so that it gets an ID of its own.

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
  Currency and Prices Include VAT are labels you type; they must match the price type.
- **Stock and prices are read as of now** in the workflow's time zone, so a price or a movement dated later is left
  out. Set the workflow time zone to the 1C server's: with n8n's default America/New_York, a base in Chisinau would
  lose the last 7 hours of prices and stock movements. When 1C answers rows the node did not ask for (a price dated
  after now, a price of another price type, stock of another item), the check stops with CONFIGURATION instead of
  answering from them.
- **Search** takes the first four words. An item matches when each of them is in its name, article or code. Romanian
  letters with and without diacritics match, and so do е and ё. Letter case follows the base's database: test it on
  the client's base. As a tool, a search needs at least 3 characters. `%` and `_` are searched as they are, so
  `LP_25` and `2,5%` are found; `[`, `]` and `^` are left out of the text.
- **Results** come in name order. `more: true` means more items match than the limit: ask for a narrower search.
  A normal workflow gets each name as 1C stores it. Only an AI agent gets it cleaned and cut.
- On a catalog with numeric codes, the code is left out of the search, and choosing Code alone is an error.
- The Warehouses and Price Type lists show items only, never catalog folders.
- **Configurations differ.** Trade Management 11.5 with pricing 2.5 keeps prices in `ЦеныНоменклатуры25`. UNF calls
  the price-type dimension `ВидЦен`, and its warehouse dimension may be `СтруктурнаяЕдиница`. Accounting stock uses
  one subconto number for every stock account (211, 216, 217): check the item sits in the same one.

## Registers

- **Period:** for Get Latest Values and Get Balance, empty means now, in the workflow's time zone. For Get First
  Values, empty means the first values ever recorded.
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
- **A new document needs a Date** in Data, such as `2026-11-24T10:15:00` in the 1C server's time. 1C does not date
  a document itself, and the node refuses one without a date before it sends anything.
- 1C may cut long text or round a number without an error. The node compares what 1C stored with what it sent, in
  the record and in each table row, and lists every difference in `_warnings`. A field name that 1C does not know
  is refused before sending, also in a table row: 1C itself would drop it without a word.
- **Table rows:** read them with Tabular Sections on Get, Get Many or Search. Each row has the `Ref_Key` of its
  record. In Data, a tabular section is a list of rows and replaces all rows of that section.
- **Posted documents:** Update refuses a posted document. Run Unpost, Update, then Post: nothing posts it again
  for you. Posted and DeletionMark cannot be set in Data; use Post, Unpost and Set Deletion Mark.
- **Search** on Record returns a catalog by name and documents by date, 1C's own order. `%` and `_` in the text are
  searched as they are, in Search and in Contains and Starts With.
- Numbers given as text, in filters or in Data, may have at most 15 significant digits. Longer ones are refused
  instead of rounded.
- Operational posting needs a document dated now and a configuration that allows it. 1C refuses it for a document
  dated days ago. Keep it off unless you need it.
- Never build Raw Filter from untrusted input (webhooks, chat messages). Use filter rows, which quote values.

## HTTP Service

- Calls a custom service of the same publication, with a read-and-write credential, because custom 1C code may change
  data even on GET. It is never offered to an AI agent.
- **Publish the services.** The publication's `default.vrd` needs `<httpServices publishByDefault="true"/>`; without
  that element 1C publishes no HTTP service. On a 1C that allows one session, set Reuse Sessions to Don't use on
  each service: a service that kept its session blocked OData for about 40 seconds on the Training version.
- **The path** is case-sensitive: `Test/echo` is not `test/echo`. Type it without a slash at the end; 1C answers
  both forms alike.
- Each call is sent once and never retried, GET included: a 502, 503, 504, a timeout or a dropped connection fails
  the item. Turn on n8n's Retry On Fail only for handlers that are safe to run twice.
- In Auto format, an attachment (`Content-Disposition: attachment`) becomes a file. Otherwise JSON becomes data,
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
- 503: the n8n credential has an empty user or password.
- Changing the user or password ends the open sessions; 1C logs in again on its next run.

Limits: UTF-8 or windows-1251 XML only; zip uploads are refused; at most 500,000 items and 128 MiB per file, 256 MiB
per session and 512 MiB across open sessions; a file is refused when one product, offer, property or top-level group
holds more than 100,000 XML elements, or one element's text is over 4 MiB (1C then gets "Could not read" and the file
name); at most 4 sessions at once; a session ends after 30 minutes without a request; importing a 128 MiB file needs
about 0.5 to 1 GB of RAM.

## Polling trigger

- Set the workflow time zone to the 1C server's, usually Europe/Chisinau. n8n's default is America/New_York.
- n8n runs the trigger's first poll when the workflow is activated. That poll records what exists and emits nothing.
- A manual run (Execute workflow) is different: it returns the five newest documents that already exist, as new.
- An item has Ref_Key, DataVersion, Number, Date, Posted, DeletionMark and the Fields you choose, not the whole
  document. Read the rows of a document with Record > Get and Tabular Sections.
- The trigger finds documents by their Date. It looks back Look Back hours from the newest document date it has seen
  that has already passed, or from its first poll while it has seen none. So after n8n has been stopped, even for
  longer than Look Back, the next poll emits the documents created meanwhile. It never emits a document whose date is
  already older than the window when it appears.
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

- Not in 0.1.0: our own 1C extension with an HTTP service, print-form PDFs, orders from n8n to 1C over CommerceML,
  zip exchange, pictures, EnterpriseData, e-Factura, physical deletion, writes to registers, constants (they cannot
  be read either), a stand-alone MCP server. n8n's MCP Server Trigger can expose the 1C tool.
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
- **Login floods.** Failed logins from many addresses, such as a whole IPv6 /48, can lock out a 1C's first login
  after n8n restarts, for 15 minutes. So can someone behind the same NAT address who knows the exchange URL, until
  that 1C has logged in once.
- Tested against mock 1C servers and in n8n 2.48.4, not yet against a live 1C base.

## How it was tested

- **Unit tests:** 535 tests with Node's test runner against mock 1C OData and exchange servers built from
  1C's documentation. Every fixed bug has a test that fails without the fix. CI runs them on every push.
- **Mutation tests:** faults put into the code on purpose, one at a time. The tests catch every one in the last
  round, which covered the tool time limit, the exchange login lock, the upload read and the personal-data check.
- **End-to-end:** in n8n 2.48.4 in Docker. The test installs the packed file, imports credentials and workflows,
  tests the credentials over n8n's API, runs reads and a create, the MCP Server Trigger, an AI Agent on a mock model,
  a CommerceML exchange, the polling trigger, a 1C that sends its answer a byte at a time (the tool read stops with
  TIMEOUT after 30 seconds), and the Telegram example against mock Telegram, model and 1C servers, also when the
  model returns nothing or fails.
- **Not yet tested:** a live 1C base, a real exchange from 1C, the Telegram example with a real bot and model, and
  n8n versions other than 2.48.4.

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

The end-to-end test needs Docker and the local image `n8nio/n8n:2.48.4`.
