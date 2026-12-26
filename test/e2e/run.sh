#!/usr/bin/env bash
# End-to-end test of the package in n8n in Docker (design section 15): 3.7.6, or the image in N8N_IMAGE.
# Needs that image locally (never pulled), Node.js, openssl, curl and the host ports 15678,
# 18445 and 18444. Creates only containers named n8n-1c-e2e*. Temp files go under $TMPDIR and are deleted.
set -uo pipefail
umask 077

ROOT=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
IMAGE=${N8N_IMAGE:-n8nio/n8n:3.7.6}
NAME=n8n-1c-e2e
BASE=http://localhost:15678
CTL=http://127.0.0.1:18444/_e2e
MOCK_HOST=https://host.docker.internal:18445
LLM_HOST=http://host.docker.internal:18444
RUN=$(mktemp -d "${TMPDIR:-/tmp}/n8n-1c-e2e.XXXXXX")
HOME_DIR=$RUN/home
MOCKS_PID=""
ONE_C_PID=""
# A Linux runner's files belong to another uid than the image's node user, and a Linux container reaches the
# mocks over the Docker bridge, not the host's loopback. Docker Desktop needs neither.
RUN_AS=()
HOST_GATEWAY=()
if [ "$(uname -s)" = Linux ]; then
	RUN_AS=(--user root -e HOME=/home/node)
	HOST_GATEWAY=(--add-host=host.docker.internal:host-gateway)
fi

STEP_NAMES=()
STEP_STATES=()
STEP_EVIDENCE=()
CUR=""
CUR_OK=1
CUR_EV=""

begin() {
	CUR=$1
	CUR_START=$SECONDS
	CUR_OK=1
	CUR_EV=""
	printf '\n== %s\n' "$1"
}
ok() {
	printf '  ok   %s\n' "$1"
	CUR_EV="$CUR_EV$1; "
}
bad() {
	printf '  FAIL %s\n' "$1"
	CUR_OK=0
	CUR_EV="${CUR_EV}FAIL $1; "
}
end() {
	STEP_NAMES+=("$CUR")
	if [ "$CUR_OK" = 1 ]; then STEP_STATES+=(PASS); else STEP_STATES+=(FAIL); fi
	STEP_EVIDENCE+=("$((SECONDS - CUR_START)) s; $CUR_EV")
}

# Reads a file as JSON (or the JSON block in CLI output, or plain text) into d, evaluates an assertion
# written in this script (a JavaScript expression returning [passed, seen]) and prints "1|0<TAB>seen".
PRELUDE='
const fs = require("fs");
const text = fs.readFileSync(process.argv[1], "utf8");
const parse = (t) => { try { return JSON.parse(t); } catch { return undefined; } };
let d = parse(text);
if (d === undefined) {
	const a = text.search(/^\{/m), b = text.lastIndexOf("\n}");
	d = a >= 0 && b > a ? parse(text.slice(a, b + 2)) : undefined;
}
if (d === undefined) d = text;
const out = (node) => ((((d || {}).data || {}).resultData || {}).runData || {})[node]?.[0]?.data?.main?.[0]?.map((i) => i.json) ?? [];
const outBinary = (node) => ((((d || {}).data || {}).resultData || {}).runData || {})[node]?.[0]?.data?.main?.[0]?.[0]?.binary ?? {};
const rpc = (id) => {
	const direct = parse(text);
	if (direct && direct.id === id) return direct;
	for (const line of text.split("\n")) {
		if (line.startsWith("data:")) { const m = parse(line.slice(5).trim()); if (m && m.id === id) return m; }
	}
	return undefined;
};
let r;
try { r = eval(process.argv[2]); } catch (e) { r = [false, "assertion error: " + e.message]; }
const seen = typeof r[1] === "string" ? r[1] : JSON.stringify(r[1]);
process.stdout.write((r[0] === true ? "1" : "0") + "\t" + String(seen).replace(/\s+/g, " ").slice(0, 300));
'
assert_js() {
	local result
	result=$(node -e "$PRELUDE" "$2" "$3" 2>&1)
	if [ "${result%%	*}" = 1 ]; then ok "$1 (seen: ${result#*	})"; else bad "$1 (seen: ${result#*	})"; fi
}

rand() { node -e 'process.stdout.write(require("crypto").randomBytes(Number(process.argv[1])).toString("hex"))' "$1"; }
uuid() { node -e 'process.stdout.write(require("crypto").randomUUID())'; }
ctl() { curl -s "$CTL/$1" -o "$RUN/$2"; }
reset_mocks() { curl -s -X POST "$CTL/reset" -o /dev/null; }

# Runs an n8n CLI command in a one-off container on the temp home, with no network.
cli() {
	docker run --rm --name "$NAME-cli" --network none ${RUN_AS[@]+"${RUN_AS[@]}"} -v "$HOME_DIR:/home/node" --env-file "$RUN/n8n.env" \
		--entrypoint n8n "$IMAGE" "$@"
}

# Runs a Manual Trigger workflow in the running container; a second n8n process needs its own runner port.
execute() {
	docker exec -e N8N_RUNNERS_BROKER_PORT=5680 "$NAME" n8n execute --id="$1" --rawOutput >"$RUN/$2" 2>&1
}

wait_for() { # wait_for <seconds> <command...>
	local limit=$1
	shift
	local i=0
	until "$@" >/dev/null 2>&1; do
		i=$((i + 1))
		[ "$i" -ge "$limit" ] && return 1
		sleep 1
	done
}

summary() {
	printf '\n%-34s %-5s %s\n' STEP RESULT EVIDENCE
	local i failed=0
	for i in "${!STEP_NAMES[@]}"; do
		printf '%-34s %-5s %s\n' "${STEP_NAMES[$i]}" "${STEP_STATES[$i]}" "${STEP_EVIDENCE[$i]:0:400}"
		[ "${STEP_STATES[$i]}" = PASS ] || failed=1
	done
	printf 'Took %s s\n' "$SECONDS"
	return $failed
}

cleanup() {
	docker rm -f "$NAME" "$NAME-cli" >/dev/null 2>&1
	[ -n "$ONE_C_PID" ] && kill "$ONE_C_PID" 2>/dev/null && wait "$ONE_C_PID" 2>/dev/null
	[ -n "$MOCKS_PID" ] && kill "$MOCKS_PID" 2>/dev/null && wait "$MOCKS_PID" 2>/dev/null
	rm -rf "$RUN"
}
trap cleanup EXIT

abort_unless_ok() {
	if [ "$CUR_OK" != 1 ]; then
		summary
		exit 1
	fi
}

if ! docker image inspect "$IMAGE" >/dev/null 2>&1; then
	echo "The image $IMAGE is not on this machine. This script never pulls images."
	exit 1
fi
docker rm -f "$NAME" "$NAME-cli" >/dev/null 2>&1

# ---------------------------------------------------------------------------------------------------------
begin "1. Build and pack"
if (cd "$ROOT" && umask 022 && npm run build) >"$RUN/build.log" 2>&1; then ok "npm run build exit 0"; else bad "npm run build failed"; tail -20 "$RUN/build.log"; fi
mkdir -p "$HOME_DIR/pkg" "$HOME_DIR/.n8n/nodes" "$HOME_DIR/e2e/workflows"
TGZ=$(cd "$ROOT" && npm pack --silent --pack-destination "$HOME_DIR/pkg" 2>>"$RUN/build.log" | tail -1)
if [ -n "$TGZ" ] && [ -f "$HOME_DIR/pkg/$TGZ" ]; then ok "npm pack made $TGZ"; else bad "npm pack made no tarball"; fi
if (cd "$ROOT" && npx tsc -p tsconfig.test.json) >>"$RUN/build.log" 2>&1; then ok "mocks compiled with tsconfig.test.json"; else bad "tsc -p tsconfig.test.json failed"; tail -20 "$RUN/build.log"; fi
end
abort_unless_ok

# ---------------------------------------------------------------------------------------------------------
begin "2. Throwaway CA and certificate"
mkdir -p "$RUN/certs"
(
	cd "$RUN/certs" &&
		openssl req -x509 -new -nodes -newkey rsa:2048 -days 2 -subj "/CN=n8n-1c-e2e test CA" \
			-addext "basicConstraints=critical,CA:TRUE" -addext "keyUsage=critical,keyCertSign,cRLSign" \
			-keyout ca-key.pem -out ca.pem &&
		openssl req -new -nodes -newkey rsa:2048 -subj "/CN=host.docker.internal" -keyout server-key.pem -out server.csr &&
		printf 'subjectAltName=DNS:host.docker.internal,DNS:localhost,IP:127.0.0.1\nbasicConstraints=CA:FALSE\nextendedKeyUsage=serverAuth\n' >ext.cnf &&
		openssl x509 -req -in server.csr -CA ca.pem -CAkey ca-key.pem -CAcreateserial -days 2 -sha256 -extfile ext.cnf -out server.pem
) >"$RUN/certs.log" 2>&1
chmod 644 "$RUN/certs/ca.pem"
if openssl verify -CAfile "$RUN/certs/ca.pem" "$RUN/certs/server.pem" 2>&1 | grep -q ': OK'; then
	ok "server certificate for host.docker.internal verifies against the CA"
else
	bad "certificate setup failed"
	cat "$RUN/certs.log"
fi
end
abort_unless_ok

# ---------------------------------------------------------------------------------------------------------
begin "3. Mock 1C OData (HTTPS 18445) and LLM mock (18444)"
node "$ROOT/.test-dist/test/e2e/mocks.cjs" "$RUN/certs" >"$RUN/mocks.log" 2>&1 &
MOCKS_PID=$!
if wait_for 20 curl -sf "$CTL/sink"; then ok "mocks started"; else bad "mocks did not start"; cat "$RUN/mocks.log"; fi
curl -s --cacert "$RUN/certs/ca.pem" -u n8n:secret "https://localhost:18445/trade/odata/standard.odata/?\$format=json" -o "$RUN/service.json"
assert_js "OData service document over HTTPS lists the sets" "$RUN/service.json" '[d.value.length > 10, d.value.length + " sets"]'
curl -s -H 'Content-Type: application/json' -d '{"model":"m","messages":[{"role":"user","content":"hi"}],"tools":[{"type":"function","function":{"name":"t","parameters":{"type":"object","properties":{"q":{"type":"string"}}}}}]}' \
	http://127.0.0.1:18444/v1/chat/completions -o "$RUN/llm-self.json"
assert_js "LLM mock answers with one tool call" "$RUN/llm-self.json" '[d.choices[0].message.tool_calls[0].function.arguments === "{\"q\":\"hi\"}", d.choices[0].message.tool_calls]'
reset_mocks
end
abort_unless_ok

# ---------------------------------------------------------------------------------------------------------
begin "4. Install the tarball in a temp n8n home"
# --omit=peer alone still fetches the n8n-workflow peer from the registry; n8n's own installer drops peers too.
if docker run --rm --name "$NAME-cli" --network none ${RUN_AS[@]+"${RUN_AS[@]}"} -v "$HOME_DIR:/home/node" -w /home/node/.n8n/nodes \
	--entrypoint npm "$IMAGE" install --omit=peer --legacy-peer-deps --no-audit --no-fund --offline "/home/node/pkg/$TGZ" >"$RUN/install.log" 2>&1; then
	ok "npm install --omit=peer --legacy-peer-deps --offline in the image (its Node and npm, no network)"
else
	bad "npm install failed"
	tail -20 "$RUN/install.log"
fi
PKG_DIR=$HOME_DIR/.n8n/nodes/node_modules/@polidataverse/n8n-nodes-1c
if [ -f "$PKG_DIR/dist/nodes/OneC/OneC.node.js" ] && [ ! -d "$PKG_DIR/node_modules/n8n-workflow" ]; then
	ok "package in .n8n/nodes/node_modules, no peer copy of n8n-workflow"
else
	bad "package not installed as expected"
fi
end
abort_unless_ok

# ---------------------------------------------------------------------------------------------------------
begin "5. Import credentials and workflows, publish seven"
ENC_KEY=$(rand 24)
MCP_KEY=$(rand 24)
EXCHANGE_PASSWORD=$(rand 24)
CONNECTOR_KEY=$(rand 32)
MCP_PATH=e2e-mcp-$(rand 6)
AGENT_PATH=e2e-agent-$(rand 6)
AGENT2_PATH=e2e-agent-json-$(rand 6)
AGENT3_PATH=e2e-agent-v3-$(rand 6)
EXCHANGE_WEBHOOK_ID=$(uuid)
CONNECTOR_WEBHOOK_ID=$(uuid)
ORDER_KEY=e2e-order-$(rand 6)
printf 'N8N_ENCRYPTION_KEY=%s\nN8N_DIAGNOSTICS_ENABLED=false\nN8N_PERSONALIZATION_ENABLED=false\nGENERIC_TIMEZONE=Europe/Chisinau\n' "$ENC_KEY" >"$RUN/n8n.env"
render() {
	sed -e "s|__ODATA__|$MOCK_HOST|g" -e "s|__LLM__|$LLM_HOST|g" -e "s|__MCP_KEY__|$MCP_KEY|g" \
		-e "s|__EXCHANGE_PASSWORD__|$EXCHANGE_PASSWORD|g" -e "s|__MCP_PATH__|$MCP_PATH|g" \
		-e "s|__MCP_WEBHOOK_ID__|$(uuid)|g" -e "s|__AGENT_PATH__|$AGENT_PATH|g" -e "s|__AGENT2_PATH__|$AGENT2_PATH|g" \
		-e "s|__AGENT_WEBHOOK_ID__|$(uuid)|g" -e "s|__AGENT2_WEBHOOK_ID__|$(uuid)|g" \
		-e "s|__AGENT3_PATH__|$AGENT3_PATH|g" -e "s|__AGENT3_WEBHOOK_ID__|$(uuid)|g" \
		-e "s|__CONNECTOR_KEY__|$CONNECTOR_KEY|g" -e "s|__CONNECTOR_WEBHOOK_ID__|$CONNECTOR_WEBHOOK_ID|g" \
		-e "s|__EXCHANGE_WEBHOOK_ID__|$EXCHANGE_WEBHOOK_ID|g" -e "s|__ORDER_KEY__|$ORDER_KEY|g" "$1" >"$2"
}
render "$ROOT/test/e2e/workflows/credentials.json" "$HOME_DIR/e2e/credentials.json"
WF_COUNT=0
for file in "$ROOT"/test/e2e/workflows/*.json; do
	[ "$(basename "$file")" = credentials.json ] && continue
	render "$file" "$HOME_DIR/e2e/workflows/$(basename "$file")"
	WF_COUNT=$((WF_COUNT + 1))
done
# Two of the shipped examples, with only what their README recipes have the user set: the credentials and the price type.
node -e '
const fs = require("fs");
const [, from, to] = process.argv;
const telegram = { telegramApi: { id: "e2eTelegramBot01", name: "Telegram mock" } };
const credentials = {
	"n8n-nodes-base.telegramTrigger": telegram,
	"n8n-nodes-base.telegram": telegram,
	"n8n-nodes-base.webhook": { httpHeaderAuth: { id: "e2eMcpHeader0001", name: "MCP key" } },
	"@n8n/n8n-nodes-langchain.lmChatAnthropic": { anthropicApi: { id: "e2eAnthropic0001", name: "Anthropic mock" } },
	"@polidataverse/n8n-nodes-1c.oneC": { oneCODataApi: { id: "e2eODataRW000001", name: "1C trade read-write" } },
	"@polidataverse/n8n-nodes-1c.oneCTool": { oneCODataApi: { id: "e2eODataRO000001", name: "1C trade read-only" } },
};
for (const file of ["telegram-stock-bot.json", "website-order.json"]) {
	const wf = JSON.parse(fs.readFileSync(from + "/" + file, "utf8"));
	for (const node of wf.nodes) {
		if (credentials[node.type]) node.credentials = credentials[node.type];
		if (node.type === "@polidataverse/n8n-nodes-1c.oneCTool") node.parameters.priceType = "00000601-1c4a-11ef-80c4-00155d0a0b00";
	}
	if (file === "website-order.json") wf.id = "e2e1cShopOrder01";
	fs.writeFileSync(to + "/" + file, JSON.stringify(wf));
}
' "$ROOT/examples" "$HOME_DIR/e2e/workflows"
WF_COUNT=$((WF_COUNT + 2))
# From version 3 on, n8n imports credentials only into a database that n8n itself has set up at a first start.
docker run -d --name "$NAME-first" --network none ${RUN_AS[@]+"${RUN_AS[@]}"} \
	-v "$HOME_DIR:/home/node" --env-file "$RUN/n8n.env" "$IMAGE" >/dev/null
for _ in $(seq 60); do
	docker logs "$NAME-first" 2>&1 | grep -q 'Editor is now accessible' && break
	sleep 1
done
docker rm -f "$NAME-first" >/dev/null
cli import:credentials --input=/home/node/e2e/credentials.json >"$RUN/import-credentials.log" 2>&1
assert_js "import:credentials" "$RUN/import-credentials.log" '[/Successfully imported 11 credentials/.test(text), (text.match(/Successfully imported[^\n]*/) || [text.slice(-200)])[0]]'
cli import:workflow --separate --input=/home/node/e2e/workflows >"$RUN/import-workflows.log" 2>&1
assert_js "import:workflow" "$RUN/import-workflows.log" "[/Successfully imported $WF_COUNT workflows/.test(text), (text.match(/Successfully imported[^\\n]*/) || [text.slice(-300)])[0]]"
# An n8n older than six weeks says "Error tracking disabled" on every start; that is not a failure.
for id in e2e1cMcpServer01 e2e1cAgent000001 e2e1cAgentJson01 e2e1cAgentV30001 e2e1cExchange001 e2e1cConnector01 e2e1cShopOrder01; do
	cli publish:workflow --id="$id" >"$RUN/publish-$id.log" 2>&1
	assert_js "publish:workflow --id=$id" "$RUN/publish-$id.log" '[/applies the change when it starts|Restart n8n to apply/.test(text) && !/rror(?! tracking disabled)/.test(text), (text.match(/(Publishing|Error|error)[^\n]*/g) || [text.slice(-200)]).join(" | ")]'
done
end
abort_unless_ok

# ---------------------------------------------------------------------------------------------------------
begin "6. Start n8n-1c-e2e"
docker run -d --name "$NAME" -p 127.0.0.1:15678:5678 ${RUN_AS[@]+"${RUN_AS[@]}"} ${HOST_GATEWAY[@]+"${HOST_GATEWAY[@]}"} \
	-v "$HOME_DIR:/home/node" -v "$RUN/certs/ca.pem:/certs/ca.pem:ro" \
	--env-file "$RUN/n8n.env" -e NODE_EXTRA_CA_CERTS=/certs/ca.pem -e WEBHOOK_URL=http://localhost:15678/ \
	-e N8N_PROXY_HOPS=1 "$IMAGE" >/dev/null
if wait_for 120 curl -sf "$BASE/healthz"; then ok "/healthz answers"; else bad "/healthz did not answer"; fi
if wait_for 120 sh -c "docker logs $NAME 2>&1 | grep -q 'Editor is now accessible'"; then ok "n8n finished starting"; else bad "n8n did not finish starting"; fi
# Some webhooks come later than that line; until then n8n says that the address is not registered.
registered() { curl -s "$BASE/$1" | grep -v '^$' | grep -qv 'The requested webhook'; }
for path in "mcp/$MCP_PATH" "webhook/$AGENT_PATH" "webhook/$AGENT2_PATH" "webhook/$AGENT3_PATH" \
	"webhook/$EXCHANGE_WEBHOOK_ID/exchange" "webhook/$CONNECTOR_WEBHOOK_ID/1c-connector" "webhook/shop-order"; do
	if wait_for 60 registered "$path"; then ok "${path#*/} registered"; else bad "webhook $path is not registered"; fi
done
docker logs "$NAME" >"$RUN/start.log" 2>&1
assert_js "no package load error and no failed activation in the log" "$RUN/start.log" '[!/Failed to load|There was a problem activating|Problem with workflow|could not be activated/i.test(text), (text.match(/[^\n]*(Failed to load|problem activating|Problem with|could not be activated|Activated|active workflows)[^\n]*/gi) || ["clean"]).slice(0, 8).join(" | ")]'
end
abort_unless_ok

# ---------------------------------------------------------------------------------------------------------
begin "7. Credential tests over the public API"
BROWSER_ID=$(rand 16)
OWNER_PASSWORD="Aa1$(rand 16)"
printf '{"email":"e2e-owner@example.test","firstName":"E2E","lastName":"Owner","password":"%s"}' "$OWNER_PASSWORD" >"$RUN/owner.json"
curl -s -c "$RUN/cookies.txt" -H 'Content-Type: application/json' -H "browser-id: $BROWSER_ID" \
	--data-binary @"$RUN/owner.json" "$BASE/rest/owner/setup" -o "$RUN/owner-setup.json"
assert_js "POST /rest/owner/setup" "$RUN/owner-setup.json" '[d.data && d.data.email === "e2e-owner@example.test", d.data ? "owner " + d.data.email : d]'
curl -s -b "$RUN/cookies.txt" -H "browser-id: $BROWSER_ID" "$BASE/rest/api-keys/scopes" -o "$RUN/scopes.json"
node -e 'const s=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).data;process.stdout.write(JSON.stringify({label:"e2e",scopes:s,expiresAt:null}))' "$RUN/scopes.json" >"$RUN/api-key-request.json" 2>/dev/null
curl -s -b "$RUN/cookies.txt" -H "browser-id: $BROWSER_ID" -H 'Content-Type: application/json' \
	--data-binary @"$RUN/api-key-request.json" "$BASE/rest/api-keys" -o "$RUN/api-key.json"
API_KEY=$(node -e 'process.stdout.write(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).data.rawApiKey||"")' "$RUN/api-key.json" 2>/dev/null)
rm -f "$RUN/api-key.json"
if [ -n "$API_KEY" ]; then ok "POST /rest/api-keys gave a key"; else bad "no API key"; fi
printf 'X-N8N-API-KEY: %s\n' "$API_KEY" >"$RUN/api.hdr"
api_post() { curl -s -X POST -H @"$RUN/api.hdr" "$BASE/api/v1/$1" -o "$RUN/$2"; }
api_get() { curl -s -H @"$RUN/api.hdr" "$BASE/api/v1/$1" -o "$RUN/$2"; }
api_get "workflows?active=true" active.json
assert_js "seven workflows active" "$RUN/active.json" '[Array.isArray(d.data) && d.data.length === 7, (d.data || []).map((w) => w.id).sort().join(",") || d]'
api_post credentials/e2eODataRW000001/test cred-rw.json
assert_js "OData credential (HTTPS, /trade, NODE_EXTRA_CA_CERTS) tests OK" "$RUN/cred-rw.json" '[d.status === "OK", d]'
api_post credentials/e2eODataEmpty001/test cred-empty.json
assert_js "credential on /empty says 1C shows no objects" "$RUN/cred-empty.json" '[d.status === "Error" && /shows no objects yet/.test(d.message), d]'
api_post credentials/e2eODataNoUser01/test cred-no-user.json
assert_js "credential with a user 1C does not know says so, not only Unauthorized" "$RUN/cred-no-user.json" '[d.status === "Error" && /^1C rejected the user name or password\./.test(d.message), d]'
api_post credentials/e2eExchange00001/test cred-exchange.json
assert_js "exchange credential tests OK" "$RUN/cred-exchange.json" '[d.status === "OK", d]'
end

# ---------------------------------------------------------------------------------------------------------
begin "8. Manual workflows with n8n execute"
reset_mocks
execute e2e1cReads000001 reads.out
ctl odata-log reads-log.json
assert_js "reads workflow succeeded" "$RUN/reads.out" '[d.data && !d.data.resultData.error && Object.keys(d.data.resultData.runData).length === 8, d.data ? Object.keys(d.data.resultData.runData) : String(d).slice(-300)]'
assert_js "get many: Cyrillic set name, %20 and no +" "$RUN/reads-log.json" '{ const e = d.find((x) => x.method === "GET" && x.path.endsWith("/Catalog_Номенклатура") && /filter/.test(x.query) && /Samsung Galaxy/.test(x.query)); [!!e && e.url.includes("%20") && !e.url.includes("+") && e.url.includes("%D0%9D%D0%BE%D0%BC"), e ? e.url : d.map((x) => x.url)] }'
assert_js "get many returned the Samsung item" "$RUN/reads.out" '[out("Get many").length === 1 && /Samsung Galaxy A15/.test(out("Get many")[0].Description), out("Get many")]'
assert_js "search masina finds both diacritic forms" "$RUN/reads.out" '{ const n = out("Search").map((i) => i.Description); [n.includes("Mașină de spălat Bosch Serie 4") && n.includes("Maşină de cusut Singer Tradition"), n] }'
assert_js "product check, accumulation stock and price" "$RUN/reads.out" '{ const p = out("Product accumulation")[0] || {}; const i = (p.items || [])[0] || {}; [p.found >= 1 && /Samsung/.test(i.name) && i.quantity === 15 && i.price === 2999 && i.available === true, p] }'
assert_js "product check, accounting stock" "$RUN/reads.out" '{ const p = out("Product accounting")[0] || {}; const i = (p.items || [])[0] || {}; [p.found >= 1 && /Samsung/.test(i.name) && i.quantity === 15 && i.price === 2999, p] }'
assert_js "accounting path asked the chart of accounts and Balance" "$RUN/reads-log.json" '[d.some((x) => x.path.includes("ChartOfAccounts_Хозрасчетный")) && d.some((x) => x.path.includes("AccountingRegister_Хозрасчетный") && x.path.includes("Balance")), d.filter((x) => /Хозрасчетный/.test(x.path)).map((x) => x.path)]'
assert_js "register balance per warehouse" "$RUN/reads.out" '{ const rows = out("Balance"); const q = rows.map((r) => r.ВНаличииBalance).sort((a, b) => a - b); [rows.length === 2 && q[0] === 3 && q[1] === 12, rows] }'
assert_js "register slice last prices" "$RUN/reads.out" '{ const p = out("Slice last").map((r) => r.Цена).sort((a, b) => a - b); [p.length === 2 && p[0] === 2700 && p[1] === 2999, out("Slice last")] }'
assert_js "HTTP Service PDF arrives as binary with its 199 bytes" "$RUN/reads.out" '{ const b = outBinary("Invoice PDF").data || {}; [b.mimeType === "application/pdf" && b.fileSize === "199 B", { mimeType: b.mimeType, fileName: b.fileName, fileSize: b.fileSize }] }'

reset_mocks
execute e2e1cCreate00001 create-1.out
execute e2e1cCreate00001 create-2.out
ctl odata-log create-log.json
curl -s "$CTL/rows?set=$(node -p 'encodeURIComponent("Document_ЗаказКлиента")')" -o "$RUN/orders.json"
ORDER_REF=$(node -e "$PRELUDE" "$RUN/create-1.out" '[true, (out("Create order")[0] || {}).Ref_Key || ""]' | cut -f2)
assert_js "first run created the order and posted it" "$RUN/create-1.out" '{ const c = out("Create order")[0] || {}; const p = out("Post order")[0] || {}; [!!c.Ref_Key && c._replayed !== true && p.Posted === true, { create: { Ref_Key: c.Ref_Key, Number: c.Number, _replayed: c._replayed }, post: { Posted: p.Posted, _changed: p._changed } }] }'
assert_js "second run replayed the same order" "$RUN/create-2.out" "{ const c = out(\"Create order\")[0] || {}; const p = out(\"Post order\")[0] || {}; [c.Ref_Key === \"$ORDER_REF\" && c._replayed === true && p._changed === false, { Ref_Key: c.Ref_Key, _replayed: c._replayed, post_changed: p._changed }] }"
assert_js "one POST to the set, one stored record" "$RUN/create-log.json" '{ const posts = d.filter((x) => x.method === "POST" && x.path.endsWith("/Document_ЗаказКлиента")); [posts.length === 1, posts.length + " POST(s): " + posts.map((x) => x.status).join(",")] }'
assert_js "the record exists once" "$RUN/orders.json" "[d.filter((r) => r.Ref_Key === \"$ORDER_REF\").length === 1, d.filter((r) => r.Ref_Key === \"$ORDER_REF\").length + \" row(s) with Ref_Key $ORDER_REF\"]"
assert_js "post called the Post action" "$RUN/create-log.json" '[d.filter((x) => x.method === "POST" && x.path.endsWith("/Post")).length === 1, d.filter((x) => x.path.endsWith("/Post")).map((x) => x.method + " " + x.path)]'

reset_mocks
execute e2e1cVersions001 versions.out
ctl odata-log versions-log.json
assert_js "an order of version 1 is found by versions 2 and 3 under the same key" "$RUN/versions.out" '{ const o = [1, 2, 3].map((v) => out("Order, version " + v)[0] || {}); [!!o[0].Ref_Key && o.every((x) => x.Ref_Key === o[0].Ref_Key) && !o[0]._replayed && o[1]._replayed === true && o[2]._replayed === true, o.map((x) => ({ Ref_Key: x.Ref_Key, _replayed: x._replayed }))] }'
assert_js "version 3 makes a table row of every row of the website order" "$RUN/versions.out" '{ const o = out("Rows, version 3")[0] || {}; const t = o.Товары || []; [o._rows?.Товары === 2 && t.map((x) => x.Количество).join() === "2,1" && new Set(t.map((x) => x.Номенклатура_Key)).size === 2, { _rows: o._rows, Товары: t }] }'
assert_js "two orders were saved, not four" "$RUN/versions-log.json" '{ const posts = d.filter((x) => x.method === "POST" && x.path.endsWith("/Document_ЗаказКлиента")); [posts.length === 2, posts.map((x) => x.status)] }'
assert_js "the three versions give the same stock and price" "$RUN/versions.out" '{ const [a, b] = [1, 2].map((v) => ((out("Product, version " + v)[0] || {}).items || [])[0] || {}); const p = [a, b, out("Product, version 3")[0] || {}].map((x) => [x.name, x.quantity, x.price]); [p.every((x) => /Samsung/.test(x[0]) && x[1] === 15 && x[2] === 2999), p] }'

reset_mocks
execute e2e1cReadOnly001 read-only.out
ctl odata-log read-only-log.json
assert_js "write with the read-only credential fails with READ_ONLY" "$RUN/read-only.out" '[/This credential is read-only/.test(text), (text.match(/[^\n]*read-only[^\n]*/) || [text.slice(-300)])[0]]'
assert_js "no write reached the mock" "$RUN/read-only-log.json" '[!d.some((x) => x.method !== "GET"), d.map((x) => x.method + " " + x.path)]'

reset_mocks
execute e2e1cHttpNode001 http-node.out
ctl odata-log http-node-log.json
assert_js "HTTP Request node with the 1C credential is refused" "$RUN/http-node.out" '[/restricted to specific nodes/.test(text), (text.match(/[^\n]*restricted[^\n]*/) || [text.slice(-300)])[0]]'
# The published poller may read the mock meanwhile; only the node's own marked request counts.
assert_js "the mock saw no request from the node" "$RUN/http-node-log.json" '[!d.some((x) => /marker=http-node/.test(x.url)), d.map((x) => x.method + " " + x.url)]'

execute e2e1cErrorOut001 error-output.out
assert_js "a read 1C refuses leaves through the error output, with 1C's reason in details" "$RUN/error-output.out" '{ const m = d.data.resultData.runData["Refused read"][0].data.main; [m[0].length === 0 && /^1C cannot compare/.test(m[1][0].json.error) && /Нельзя сравнивать/.test(m[1][0].json.details), m] }'
end

# ---------------------------------------------------------------------------------------------------------
begin "9. MCP Server Trigger"
reset_mocks
MCP_URL=$BASE/mcp/$MCP_PATH
printf 'X-MCP-Key: %s\nContent-Type: application/json\nAccept: application/json, text/event-stream\n' "$MCP_KEY" >"$RUN/mcp.hdr"
curl -s -D "$RUN/mcp-init.headers" -H @"$RUN/mcp.hdr" -o "$RUN/mcp-init.txt" "$MCP_URL" \
	-d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"e2e","version":"1.0.0"}}}'
SESSION=$(grep -i '^mcp-session-id:' "$RUN/mcp-init.headers" | head -1 | cut -d: -f2 | tr -d ' \r')
assert_js "initialize answered with a session" "$RUN/mcp-init.txt" "[!!rpc(1) && !!rpc(1).result && \"$SESSION\" !== \"\", rpc(1) ? rpc(1).result.serverInfo : text.slice(0, 200)]"
printf 'mcp-session-id: %s\n' "$SESSION" >>"$RUN/mcp.hdr"
curl -s -H @"$RUN/mcp.hdr" -o /dev/null "$MCP_URL" -d '{"jsonrpc":"2.0","method":"notifications/initialized"}'
curl -s -H @"$RUN/mcp.hdr" -o "$RUN/mcp-list.txt" "$MCP_URL" -d '{"jsonrpc":"2.0","id":2,"method":"tools/list"}'
assert_js "tools/list names both tools" "$RUN/mcp-list.txt" '{ const t = ((rpc(2) || {}).result || {}).tools || []; const names = t.map((x) => x.name); [names.includes("search_items") && names.includes("search_any_object"), t.map((x) => ({ name: x.name, args: Object.keys((x.inputSchema || {}).properties || {}) }))] }'
curl -s -H @"$RUN/mcp.hdr" -o "$RUN/mcp-call.txt" "$MCP_URL" \
	-d '{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"search_items","arguments":{"searchText":"samsung","limit":500}}}'
ctl odata-log mcp-log.json
assert_js "tools/call returns compact 1C rows" "$RUN/mcp-call.txt" '{ const res = (rpc(3) || {}).result || {}; const body = parse(((res.content || [])[0] || {}).text || ""); const rows = [].concat(body || []); [!res.isError && rows.some((r) => /Samsung Galaxy A15/.test(r.Description || "")) && rows.every((r) => !("DataVersion" in r) && !("Артикул" in r)), res.content || res] }'
# The tool reads one row more than its limit, to see whether the list was cut.
assert_js "limit 500 from the AI is capped at 50" "$RUN/mcp-log.json" '{ const e = d.find((x) => x.method === "GET" && x.path.endsWith("/Catalog_Номенклатура")); [!!e && e.params.some(([k, v]) => k === "$top" && v === "51"), e ? e.query : d.map((x) => x.path)] }'
reset_mocks
curl -s -H @"$RUN/mcp.hdr" -o "$RUN/mcp-refused.txt" "$MCP_URL" \
	-d '{"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"search_any_object","arguments":{"entitySet":"Catalog_Контрагенты","searchText":"alfa"}}}'
ctl odata-log mcp-refused-log.json
assert_js "a tool with \$fromAI in entitySet is refused" "$RUN/mcp-refused.txt" '{ const res = (rpc(4) || {}).result || {}; const t = ((res.content || [])[0] || {}).text || ""; [/TOOL_REFUSED/.test(t) && /entitySet/.test(t), t || res] }'
assert_js "the refused tool sent nothing to 1C" "$RUN/mcp-refused-log.json" '[!d.some((x) => x.path.includes("Catalog_Контрагенты")), d.map((x) => x.path)]'
# One byte a second never trips the idle timeout; only the tool's 30-second deadline ends the call.
reset_mocks
curl -s -X POST "$CTL/drip?ms=1000" -o /dev/null
DRIP_START=$(date +%s)
curl -s -m 90 -H @"$RUN/mcp.hdr" -o "$RUN/mcp-drip.txt" "$MCP_URL" \
	-d '{"jsonrpc":"2.0","id":5,"method":"tools/call","params":{"name":"search_items","arguments":{"searchText":"samsung","limit":5}}}'
DRIP_SECS=$(($(date +%s) - DRIP_START))
curl -s -X POST "$CTL/drip?ms=0" -o /dev/null
ctl odata-log mcp-drip-log.json
assert_js "a dripping 1C answer gives the tool TIMEOUT after about 30 s" "$RUN/mcp-drip.txt" "{ const t = ((((rpc(5) || {}).result || {}).content || [])[0] || {}).text || \"\"; [/TIMEOUT/.test(t) && $DRIP_SECS >= 28 && $DRIP_SECS <= 45, \"$DRIP_SECS s: \" + (t || text.slice(0, 200))] }"
assert_js "the dripping read reached 1C once" "$RUN/mcp-drip-log.json" '{ const g = d.filter((x) => x.method === "GET" && x.path.endsWith("/Catalog_Номенклатура")); [g.length === 1, g.length + " GET(s)"] }'
end

# ---------------------------------------------------------------------------------------------------------
begin "10. AI Agent with the OpenAI model on the LLM mock"
reset_mocks
curl -s -H 'Content-Type: application/json' -d '{"question":"samsung"}' "$BASE/webhook/$AGENT_PATH" -o "$RUN/agent.json"
ctl llm-log agent-llm.json
ctl odata-log agent-odata.json
assert_js "the model was offered check_stock and called it" "$RUN/agent-llm.json" '{ const c = d.filter((x) => x.path.endsWith("/chat/completions")); [c.length >= 2 && (c[0].body.tools || []).some((t) => t.function.name === "check_stock"), c.map((x) => ({ path: x.path, tools: (x.body.tools || []).map((t) => t.function.name), roles: (x.body.messages || []).map((m) => m.role) }))] }'
assert_js "the follow-up carried the cleaned, compact tool result" "$RUN/agent-llm.json" '{ const m = d.flatMap((x) => x.body.messages || []).filter((x) => x.role === "tool"); const t = m.map((x) => typeof x.content === "string" ? x.content : JSON.stringify(x.content)).join(""); const j = parse(t); const p = [].concat(j || [])[0] || {}; const i = (p.items || [])[0] || {}; const allowed = ["id", "name", "code", "article", "available", "stock", "price", "priceVaries", "currency", "pricesIncludeVat"]; [/Samsung/.test(i.name || "") && i.stock === "in stock" && i.price === 2999 && Object.keys(i).every((k) => allowed.includes(k)) && !/odata|DataVersion|Ref_Key/.test(t), t] }'
assert_js "the webhook answer quotes 1C" "$RUN/agent.json" '{ const s = JSON.stringify(d); [/1C answered/.test(s) && /Samsung/.test(s), s] }'
assert_js "the tool ran in tool mode (allowedOnly on the item search)" "$RUN/agent-odata.json" '{ const e = d.find((x) => x.path.endsWith("/Catalog_Номенклатура")); [!!e && /allowedOnly=true/.test(e.query), e ? e.query : d.map((x) => x.path)] }'
reset_mocks
curl -s -H 'Content-Type: application/json' -d '{"question":"samsung"}' "$BASE/webhook/$AGENT2_PATH" -o "$RUN/agent2.json"
ctl llm-log agent2-llm.json
ctl odata-log agent2-odata.json
assert_js "a tool reading \$json gets TOOL_REFUSED" "$RUN/agent2-llm.json" '{ const t = d.flatMap((x) => x.body.messages || []).filter((x) => x.role === "tool").map((x) => typeof x.content === "string" ? x.content : JSON.stringify(x.content)).join(""); [/TOOL_REFUSED/.test(t), t || d.length + " LLM request(s)"] }'
assert_js "the refused tool sent nothing to 1C" "$RUN/agent2-odata.json" '[d.length === 0, d.map((x) => x.path)]'
reset_mocks
curl -s -H 'Content-Type: application/json' -d '{"question":"samsung"}' "$BASE/webhook/$AGENT3_PATH" -o "$RUN/agent3.json"
ctl llm-log agent3-llm.json
assert_js "a version 3 tool asks the model only for the search text" "$RUN/agent3-llm.json" '{ const t = ((d[0] || {}).body?.tools || []).map((x) => [x.function.name, Object.keys(x.function.parameters?.properties || {})]); [t.length === 1 && t[0][0] === "check_stock" && t[0][1].join() === "searchText", t] }'
assert_js "and gives it the stock and the price, without the quantity" "$RUN/agent3-llm.json" '{ const t = d.flatMap((x) => x.body.messages || []).filter((x) => x.role === "tool").map((x) => typeof x.content === "string" ? x.content : JSON.stringify(x.content)).join(""); const p = [].concat(parse(t) || [])[0] || {}; const i = (p.items || [])[0] || {}; [p.found === 1 && /Samsung/.test(i.name || "") && i.available === true && i.price === 2999 && !("quantity" in i) && !/odata|DataVersion|Ref_Key/.test(t), t || d.length + " LLM request(s)"] }'
end

# ---------------------------------------------------------------------------------------------------------
begin "11. CommerceML exchange"
EX_URL=$BASE/webhook/$EXCHANGE_WEBHOOK_ID/exchange
exchange() { E2E_EXCHANGE_PASSWORD=$EXCHANGE_PASSWORD node "$ROOT/.test-dist/test/e2e/exchange.cjs" "$1" >"$RUN/$2" 2>&1; }
sink_has() { curl -s "$CTL/sink" | node -e 'const s=JSON.parse(require("fs").readFileSync(0,"utf8")).filter((e)=>e.path==="/sink/exchange");process.exit(s.some((e)=>e.body.kind==="product")&&s.some((e)=>e.body.kind==="offer")?0:1)'; }
for ct in none application/x-www-form-urlencoded text/xml application/octet-stream; do
	reset_mocks
	if [ "$ct" = none ]; then ct_json=""; else ct_json=",\"contentType\":\"$ct\""; fi
	exchange "{\"url\":\"$EX_URL\",\"user\":\"site\",\"files\":[\"import0_1.xml\",\"offers0_1.xml\"],\"strictInit\":true,\"extraFiles\":true,\"forwardedProto\":\"https\"$ct_json}" "exchange-$(basename "$ct").json"
	assert_js "exchange with content type $ct completes" "$RUN/exchange-$(basename "$ct").json" '[d.ok === true, d.transcript ? d.transcript.map((s) => s.step + "=" + s.status + ":" + s.body.split("\n")[0]).join(" ") : text]'
	wait_for 30 sink_has
	ctl sink "sink-$(basename "$ct").json"
	assert_js "sink got products and offers ($ct)" "$RUN/sink-$(basename "$ct").json" '{ const s = d.filter((e) => e.path === "/sink/exchange"); const k = {}; for (const e of s) k[e.body.kind] = (k[e.body.kind] || 0) + 1; [k.product > 0 && k.offer > 0, k] }'
done
assert_js "init answered exactly two lines" "$RUN/exchange-none.json" '{ const i = d.transcript.find((s) => s.step === "init"); [i.body.split("\n").length === 2, i.body] }'
reset_mocks
exchange "{\"url\":\"$EX_URL\",\"user\":\"site\",\"files\":[\"import0_1.xml\"],\"forwardedProto\":\"https\",\"wrongPassword\":true}" exchange-wrong.json
assert_js "wrong password: 401" "$RUN/exchange-wrong.json" '[d.transcript[0].status === 401, d.transcript[0]]'
exchange "{\"url\":\"$EX_URL\",\"user\":\"site\",\"files\":[\"import0_1.xml\"],\"forwardedProto\":\"https\",\"skipImport\":true}" exchange-skip.json
sleep 5
ctl sink sink-skip.json
docker logs "$NAME" >"$RUN/exchange-container.log" 2>&1
assert_js "skipImport run completes" "$RUN/exchange-skip.json" '[d.ok === true, d.transcript.map((s) => s.step + "=" + s.status).join(" ")]'
assert_js "skipImport produces nothing at /sink" "$RUN/sink-skip.json" '[d.filter((e) => e.path === "/sink/exchange").length === 0, d.length + " sink entries"]'
assert_js "the never-imported warning is in the container log" "$RUN/exchange-container.log" '[/never asked to import them/.test(text), (text.match(/[^\n]*never asked to import[^\n]*/) || ["not found"])[0]]'
exchange "{\"url\":\"$EX_URL\",\"user\":\"site\",\"files\":[\"import0_1.xml\"]}" exchange-http.json
assert_js "plain http straight from the own network works" "$RUN/exchange-http.json" '[d.ok === true, d.transcript.map((s) => s.step + "=" + s.status).join(" ")]'
for caller in 203.0.113.7 10.0.0.5; do
	curl -s -w ' %{http_code}' -H "X-Forwarded-For: $caller" "$EX_URL?type=catalog&mode=checkauth" -o "$RUN/exchange-proxy.txt" >"$RUN/exchange-proxy-status.txt"
	assert_js "plain http through a proxy for $caller: 403" "$RUN/exchange-proxy-status.txt" '[text.trim() === "403" && /HTTPS is required/.test(fs.readFileSync(process.argv[1].replace("-status", ""), "utf8")), text]'
done
end

# ---------------------------------------------------------------------------------------------------------
begin "12. Polling trigger"
reset_mocks
# Published only now: the orders of the steps before would be new to a trigger that has already looked.
curl -s -X POST -H @"$RUN/api.hdr" -H 'Content-Type: application/json' -d '{}' "$BASE/api/v1/workflows/e2e1cPoll0000001/publish" -o "$RUN/poll-publish.json"
assert_js "the workflow with both versions of the trigger publishes" "$RUN/poll-publish.json" '[d.active === true, { id: d.id, active: d.active, message: d.message }]'
# n8n polls once while it publishes and forgets what it saw. Each version of the trigger takes its first look up to a
# minute later, and a document created before it counts as old.
polled() { curl -s "$CTL/odata-log" | node -e 'process.exit(JSON.parse(require("fs").readFileSync(0,"utf8")).filter((x)=>x.method==="GET"&&x.path.endsWith("/Document_ЗаказКлиента")).length>=2?0:1)'; }
wait_for 90 polled
reset_mocks
if wait_for 90 polled; then ok "both versions of the trigger have looked at 1C"; else bad "not both versions of the trigger looked at 1C within 90 s"; fi
api_get "executions?workflowId=e2e1cPoll0000001" poll-executions-before.json
assert_js "the first look emitted nothing" "$RUN/poll-executions-before.json" '[Array.isArray(d.data) && d.data.length === 0, (d.data || []).length + " execution(s)"]'
NOW_LOCAL=$(TZ=Europe/Chisinau date +%Y-%m-%dT%H:%M:%S)
ORDERS=$(node -p 'encodeURIComponent("Document_ЗаказКлиента")')
printf '{"Date":"%s","Контрагент_Key":"00000802-1c4a-11ef-80c4-00155d0a0b00","Склад_Key":"00000501-1c4a-11ef-80c4-00155d0a0b00","СуммаДокумента":1299,"Комментарий":"Comanda e2e poll"}' "$NOW_LOCAL" >"$RUN/new-order.json"
curl -s --cacert "$RUN/certs/ca.pem" -u n8n:secret -H 'Content-Type: application/json' -H 'Accept: application/json' \
	--data-binary @"$RUN/new-order.json" "https://localhost:18445/trade/odata/standard.odata/$ORDERS?\$format=json" -o "$RUN/new-order-answer.json"
NEW_REF=$(node -e 'process.stdout.write(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).Ref_Key||"")' "$RUN/new-order-answer.json" 2>/dev/null)
if [ -n "$NEW_REF" ]; then ok "created $NEW_REF dated $NOW_LOCAL through the mock's OData POST"; else bad "the mock did not create the document"; fi
poll_sink() { curl -s "$CTL/sink" | node -e 'process.exit(JSON.parse(require("fs").readFileSync(0,"utf8")).filter((e)=>e.path==="/sink/poll").length>=2?0:1)'; }
wait_for 90 poll_sink
ctl sink poll-sink.json
ctl odata-log poll-log.json
POLL_GETS=$(node -e "$PRELUDE" "$RUN/poll-log.json" '[true, d.filter((x) => x.method === "GET" && x.path.endsWith("/Document_ЗаказКлиента")).length]' | cut -f2)
assert_js "after the next poll /sink holds exactly that document, once from each version of the trigger" "$RUN/poll-sink.json" "{ const s = d.filter((e) => e.path === \"/sink/poll\"); [s.length === 2 && s.every((e) => e.body.Ref_Key === \"$NEW_REF\") && s.filter((e) => String(e.body._events) === \"created\" && e.body._object === \"Document_ЗаказКлиента\").length === 1, s.map((e) => ({ Ref_Key: e.body.Ref_Key, Number: e.body.Number, Date: e.body.Date, _events: e.body._events }))] }"
sleep 65
ctl sink poll-sink-later.json
ctl odata-log poll-log-later.json
assert_js "the poll after that emits it no second time" "$RUN/poll-sink-later.json" '[d.filter((e) => e.path === "/sink/poll").length === 2, d.filter((e) => e.path === "/sink/poll").length + " entr(ies)"]'
assert_js "a later poll read the orders again" "$RUN/poll-log-later.json" "{ const n = d.filter((x) => x.method === \"GET\" && x.path.endsWith(\"/Document_ЗаказКлиента\")).length; [n > $POLL_GETS, n + \" GET(s), $POLL_GETS at the first emission\"] }"
api_get "executions?workflowId=e2e1cPoll0000001&status=error" poll-errors.json
assert_js "no poll of the workflow ended in an error" "$RUN/poll-errors.json" '[Array.isArray(d.data) && d.data.length === 0, (d.data || []).length + " error execution(s)"]'
end

# ---------------------------------------------------------------------------------------------------------
begin "13. Telegram example on the Telegram and Anthropic mocks"
reset_mocks
api_get "workflows?name=$(node -p 'encodeURIComponent("Telegram stock bot (1C)")')" telegram-workflow.json
TG_ID=$(node -e "$PRELUDE" "$RUN/telegram-workflow.json" '[true, ((d.data || [])[0] || {}).id || ""]' | cut -f2)
curl -s -X POST -H @"$RUN/api.hdr" -H 'Content-Type: application/json' -d '{}' "$BASE/api/v1/workflows/$TG_ID/publish" -o "$RUN/telegram-publish.json"
assert_js "the imported example publishes" "$RUN/telegram-publish.json" '[d.active === true, { id: d.id, active: d.active, message: d.message }]'
tg_called() { curl -s "$CTL/telegram-log" | node -e 'process.exit(JSON.parse(require("fs").readFileSync(0,"utf8")).some((e)=>e.method===process.argv[1])?0:1)' "$1"; }
# The publish call can answer before n8n has registered the trigger's webhook.
wait_for 30 tg_called setWebhook
ctl telegram-log telegram-hook.json
assert_js "publishing called setWebhook with a secret token" "$RUN/telegram-hook.json" '{ const b = (d.find((x) => x.method === "setWebhook") || {}).body || {}; [/\/webhook$/.test(b.url || "") && /^[A-Za-z0-9_-]{16,}$/.test(b.secret_token || ""), d.map((x) => x.method + " " + (x.body.url || ""))] }'
TG_URL=$(node -e "$PRELUDE" "$RUN/telegram-hook.json" '[true, ((d.find((x) => x.method === "setWebhook") || {}).body || {}).url || ""]' | cut -f2)
node -e "$PRELUDE" "$RUN/telegram-hook.json" '[true, "X-Telegram-Bot-Api-Secret-Token: " + (((d.find((x) => x.method === "setWebhook") || {}).body || {}).secret_token || "")]' | cut -f2 >"$RUN/telegram.hdr"
printf '{"update_id":1001,"message":{"message_id":7,"date":%s,"from":{"id":4242,"is_bot":false,"first_name":"E2E"},"chat":{"id":4242,"type":"private","first_name":"E2E"},"text":"samsung"}}' "$(date +%s)" >"$RUN/telegram-update.json"
tg_post() { curl -s -o "$RUN/$1" -w '%{http_code}' -H 'Content-Type: application/json' "${@:2}" --data-binary @"$RUN/telegram-update.json" "$TG_URL"; }
TG_NONE=$(tg_post telegram-none.json)
TG_WRONG=$(tg_post telegram-wrong.json -H 'X-Telegram-Bot-Api-Secret-Token: wrong-secret')
sleep 3
ctl llm-log telegram-refused-llm.json
api_get "executions?workflowId=$TG_ID" telegram-refused-executions.json
if [ "$TG_NONE" = 403 ] && [ "$TG_WRONG" = 403 ]; then ok "updates with no secret and a wrong secret get 403"; else bad "updates without the right secret got $TG_NONE and $TG_WRONG"; fi
assert_js "they started no execution" "$RUN/telegram-refused-executions.json" '[Array.isArray(d.data) && d.data.length === 0, (d.data || []).length + " execution(s)"]'
assert_js "and reached no model" "$RUN/telegram-refused-llm.json" '[d.length === 0, d.length + " LLM request(s)"]'
TG_GOOD=$(tg_post telegram-good.json -H @"$RUN/telegram.hdr")
if [ "$TG_GOOD" = 200 ]; then ok "the update with the secret from setWebhook gets 200"; else bad "the update with the secret got $TG_GOOD"; fi
tg_done() {
	api_get "executions?workflowId=$TG_ID" telegram-executions.json
	node -e 'process.exit((JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).data||[]).some((e)=>e.finished||e.stoppedAt)?0:1)' "$RUN/telegram-executions.json"
}
wait_for 60 tg_done
ctl telegram-log telegram-sent.json
ctl llm-log telegram-llm.json
assert_js "one execution, and it succeeded" "$RUN/telegram-executions.json" '[Array.isArray(d.data) && d.data.length === 1 && d.data[0].status === "success", (d.data || []).map((e) => e.status)]'
assert_js "Claude Sonnet 5.5 got the system message, was offered check_stock, called it and got its result" "$RUN/telegram-llm.json" '{ const c = d.filter((x) => x.path.endsWith("/v1/messages")); const r = c.flatMap((x) => x.body.messages || []).flatMap((m) => (Array.isArray(m.content) ? m.content : [])).filter((b) => b.type === "tool_result"); [c.length === 2 && c[0].body.model === "claude-sonnet-5-5" && (c[0].body.tools || []).some((t) => t.name === "check_stock") && r.length === 1 && JSON.stringify(c[0].body.system || "").includes("never guess stock or prices"), c.map((x) => ({ model: x.body.model, tools: (x.body.tools || []).map((t) => t.name), roles: (x.body.messages || []).map((m) => m.role) }))] }'
assert_js "sendMessage to chat 4242 with parse_mode HTML" "$RUN/telegram-sent.json" '{ const s = d.filter((x) => x.method === "sendMessage"); const b = (s[0] || {}).body || {}; [s.length === 1 && String(b.chat_id) === "4242" && b.parse_mode === "HTML", { sent: s.length, chat_id: b.chat_id, parse_mode: b.parse_mode }] }'
assert_js "the answer is escaped: &, < and > as entities, nothing else is markup" "$RUN/telegram-sent.json" '{ const t = ((d.find((x) => x.method === "sendMessage") || {}).body || {}).text || ""; [t.includes("ART_12 &lt;b&gt;A&amp;B&lt;/b&gt;") && !/[<>]/.test(t) && !/&(?!amp;|lt;|gt;)/.test(t), t] }'
assert_js "the answer carries the stock and the price from 1C" "$RUN/telegram-sent.json" '{ const t = ((d.find((x) => x.method === "sendMessage") || {}).body || {}).text || ""; [/Samsung Galaxy A15/.test(t) && t.includes(`"stock":"in stock"`) && /"price":2999\b/.test(t), t.slice(t.indexOf(": ") + 2)] }'
# A sticker from another chat: no text, and a memory of its own.
printf '{"update_id":1002,"message":{"message_id":8,"date":%s,"from":{"id":4343,"is_bot":false,"first_name":"E2E"},"chat":{"id":4343,"type":"private","first_name":"E2E"},"sticker":{"file_id":"e2e","file_unique_id":"e2e","type":"regular","width":512,"height":512,"is_animated":false,"is_video":false,"emoji":"x"}}}' "$(date +%s)" >"$RUN/telegram-update.json"
TG_STICKER=$(tg_post telegram-sticker.json -H @"$RUN/telegram.hdr")
tg_two() {
	api_get "executions?workflowId=$TG_ID" telegram-executions.json
	node -e 'process.exit((JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).data||[]).filter((e)=>e.finished||e.stoppedAt).length>=2?0:1)' "$RUN/telegram-executions.json"
}
wait_for 60 tg_two
ctl telegram-log telegram-sent.json
ctl llm-log telegram-llm.json
assert_js "a sticker with no text gets an answer too" "$RUN/telegram-sent.json" '{ const s = d.filter((x) => x.method === "sendMessage"); ['"$TG_STICKER"' === 200 && s.length === 2 && String(s[1].body.chat_id) === "4343", s.map((x) => x.body.chat_id)] }'
assert_js "both executions succeeded" "$RUN/telegram-executions.json" '[(d.data || []).length === 2 && d.data.every((e) => e.status === "success"), (d.data || []).map((e) => e.status)]'
assert_js "the other chat starts with an empty memory" "$RUN/telegram-llm.json" '{ const c = d.filter((x) => x.path.endsWith("/v1/messages")); const m = (c[2] || {}).body?.messages || []; [m.length === 1 && JSON.stringify(m).includes("without text"), m.map((x) => x.role)] }'
# A model that answers with no text, then a model call that fails: the customer still gets an answer.
tg_finished() {
	api_get "executions?workflowId=$TG_ID" telegram-executions.json
	node -e 'process.exit((JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).data||[]).filter((e)=>e.finished||e.stoppedAt).length>=Number(process.argv[2])?0:1)' "$RUN/telegram-executions.json" "$1"
}
TG_SEEN=2
for question in "e2e empty answer" "e2e model error"; do
	TG_SEEN=$((TG_SEEN + 1))
	printf '{"update_id":%s,"message":{"message_id":9,"date":%s,"from":{"id":%s,"is_bot":false,"first_name":"E2E"},"chat":{"id":%s,"type":"private","first_name":"E2E"},"text":"%s"}}' "$((1000 + TG_SEEN))" "$(date +%s)" "$((4343 + TG_SEEN))" "$((4343 + TG_SEEN))" "$question" >"$RUN/telegram-update.json"
	tg_post telegram-fallback.json -H @"$RUN/telegram.hdr" >/dev/null
	wait_for 60 tg_finished "$TG_SEEN"
done
ctl telegram-log telegram-sent.json
assert_js "an empty model answer and a failed model call both get the fallback text" "$RUN/telegram-sent.json" '{ const s = d.filter((x) => x.method === "sendMessage").slice(2).map((x) => x.body.text); [s.length === 2 && s.every((t) => /^Sorry, I cannot answer this message right now\./.test(t)), s] }'
assert_js "all four executions succeeded" "$RUN/telegram-executions.json" '[(d.data || []).length === 4 && d.data.every((e) => e.status === "success"), (d.data || []).map((e) => e.status)]'
end

# ---------------------------------------------------------------------------------------------------------
begin "14. Website order example"
CLIENTS=$(node -p 'encodeURIComponent("Catalog_Контрагенты")')
printf '{"Description":"Firm None","КодФискальный":"none"}' >"$RUN/firm-none.json"
curl -s --cacert "$RUN/certs/ca.pem" -u n8n:secret -H 'Content-Type: application/json' -H 'Accept: application/json' \
	--data-binary @"$RUN/firm-none.json" "https://localhost:18445/trade/odata/standard.odata/$CLIENTS?\$format=json" -o /dev/null
curl -s "$CTL/rows?set=$CLIENTS" -o "$RUN/shop-before.json"
printf 'X-MCP-Key: %s\nContent-Type: application/json\n' "$MCP_KEY" >"$RUN/shop.hdr"
shop() { # shop <number> <name> <the rest of the customer as JSON> <file>
	printf '{"order_number":"%s","customer":{"name":"%s"%s},"items":[{"sku":"SM-A155F","quantity":2,"price":3999},{"sku":"WAN28263BY","quantity":1,"price":6500}]}' \
		"$1" "$2" "$3" | curl -s -H @"$RUN/shop.hdr" --data-binary @- "$BASE/webhook/shop-order" -o "$RUN/$4"
}
shop 1 "Ion Popa" "" shop-1.json
shop 1 "Ion Popa" "" shop-again.json
shop 2 "Maria Rusu" ',"fiscal_code":""' shop-2.json
shop 3 "Renamed by a stranger" ',"fiscal_code":"1003 600 012345"' shop-3.json
shop 4 "Beta Test SRL" ',"fiscal_code":"1000000000001"' shop-4.json
shop 7 "Gama Test SRL" ',"fiscal_code":"1000000000001 / TVA 0604321"' shop-7.json
shop 5 "Beta Test SRL, again" ',"fiscal_code":"MD1000000000001"' shop-5.json
shop 6 "Ana Rotaru" ',"fiscal_code":"order-1"' shop-6.json
shop "" "Without a number" "" shop-none.json
curl -s "$CTL/rows?set=$CLIENTS" -o "$RUN/shop-clients.json"
curl -s "$CTL/rows?set=$ORDERS" -o "$RUN/shop-orders.json"
SHOP='const read = (name) => parse(fs.readFileSync(process.argv[1].replace("shop-orders", name), "utf8")); const old = read("shop-before"); const clients = read("shop-clients"); const added = clients.slice(old.length).map((c) => c.Description); const order = (n) => d.filter((o) => String(o.Комментарий).startsWith("Website order " + n + ",")); const buyer = (n) => clients.find((c) => c.Ref_Key === order(n)[0]?.Контрагент_Key)?.Description;'
assert_js "the same order twice is one order, and the answer says so" "$RUN/shop-orders.json" "{ $SHOP const [a, b] = [read(\"shop-1\"), read(\"shop-again\")]; [order(1).length === 1 && a.key === b.key && a.repeated === false && b.repeated === true, [a, b]] }"
assert_js "a buyer without a fiscal code is a new customer, not the one whose code is the word none" "$RUN/shop-orders.json" "{ $SHOP [buyer(1) === \"Ion Popa\" && buyer(2) === \"Maria Rusu\", [buyer(1), buyer(2)]] }"
assert_js "a code typed with spaces finds its customer, whose name stays" "$RUN/shop-orders.json" "{ $SHOP [buyer(3) === \"Alfa-Trade SRL\" && /Renamed by a stranger/.test(order(3)[0].Комментарий), [buyer(3), order(3)[0]?.Комментарий]] }"
assert_js "each new buyer is one customer, also with MD before the code or two codes, and nobody else has changed" "$RUN/shop-orders.json" "{ $SHOP [added.join() === \"Ion Popa,Maria Rusu,Beta Test SRL,Gama Test SRL,Ana Rotaru\" && buyer(4) === buyer(5) && JSON.stringify(clients.slice(0, old.length)) === JSON.stringify(old), added] }"
assert_js "a typed code like the number of an order is not the customer of that order" "$RUN/shop-orders.json" "{ $SHOP [buyer(1) === \"Ion Popa\" && buyer(6) === \"Ana Rotaru\", [buyer(1), buyer(6)]] }"
assert_js "an order without a number stops, and 1C gets nothing" "$RUN/shop-orders.json" "{ $SHOP const answer = read(\"shop-none\"); [!answer.key && order(\"\").length === 0 && !added.includes(\"Without a number\"), answer] }"
assert_js "every order has both rows with their sums, and the total" "$RUN/shop-orders.json" "{ $SHOP const all = [1, 2, 3, 4, 5, 6, 7].map((n) => order(n)[0] || {}); [all.every((o) => o.СуммаДокумента === 14498 && o.Товары.map((r) => r.Сумма).join() === \"7998,6500\" && new Set(o.Товары.map((r) => r.Номенклатура_Key)).size === 2), all.map((o) => o.СуммаДокумента)] }"
end

# ---------------------------------------------------------------------------------------------------------
begin "15. 1C Connector with a stand-in for 1C"
CON_URL=$BASE/webhook/$CONNECTOR_WEBHOOK_ID/1c-connector
E2E_CONNECTOR_KEY=$CONNECTOR_KEY node "$ROOT/.test-dist/test/e2e/one-c.cjs" "$CON_URL" >"$RUN/one-c.log" 2>&1 &
ONE_C_PID=$!
api_post credentials/e2eODataConnect1/test cred-connector.json
assert_js "the credential through the connector tests OK" "$RUN/cred-connector.json" '[d.status === "OK", d]'
execute e2e1cThroughCon1 connector.out
assert_js "records are read and written, and a query runs, in a 1C that n8n cannot reach" "$RUN/connector.out" '{ const [i, c, q] = ["Get many", "New client", "Run query"].map((x) => out(x)[0] || {}); [/Samsung/.test(i.Description) && c.Description === "Client nou SRL" && !!c.Ref_Key && q.Всего === 42, [i.Description, c.Description, q]] }'
assert_js "1C got each of them once" "$RUN/one-c.log" '{ const n = (part) => text.split("\n").filter((line) => line.includes(part)).length; const seen = [n("/Catalog_Номенклатура?"), n("POST /odata/standard.odata/Catalog_Контрагенты"), n("POST /hs/n8n-polidataverse/v1/query")]; [seen.join() === "1,1,1", seen.join() + " of " + text.trim().split("\n").length + " requests"] }'
CON_WRONG=$(curl -s -o /dev/null -w '%{http_code}' -X POST -H 'Authorization: Bearer wrong' "$CON_URL")
if [ "$CON_WRONG" = 403 ]; then ok "a call without the key gets 403"; else bad "a call without the key got $CON_WRONG"; fi
api_get "executions?workflowId=e2e1cConnector01" connector-executions.json
assert_js "the workflow of the connector has no executions" "$RUN/connector-executions.json" '[Array.isArray(d.data) && d.data.length === 0, (d.data || []).length + " execution(s)"]'
docker logs "$NAME" >"$RUN/connector-container.log" 2>&1
assert_js "its key is not in the log of n8n" "$RUN/connector-container.log" "[!text.includes(\"$CONNECTOR_KEY\"), text.length + \" characters\"]"
kill "$ONE_C_PID" 2>/dev/null && wait "$ONE_C_PID" 2>/dev/null
ONE_C_PID=""
end

# ---------------------------------------------------------------------------------------------------------
begin "16. Clean up"
docker rm -f "$NAME" >/dev/null 2>&1
if docker ps -a --format '{{.Names}}' | grep -q "^$NAME"; then bad "a $NAME container is still there"; else ok "no $NAME* container left"; fi
kill "$MOCKS_PID" 2>/dev/null && wait "$MOCKS_PID" 2>/dev/null
MOCKS_PID=""
ok "mocks stopped; the temp folder is deleted on exit"
end

summary
