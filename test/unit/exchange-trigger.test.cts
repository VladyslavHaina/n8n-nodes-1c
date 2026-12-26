import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import http from 'node:http';
import type { IncomingHttpHeaders, IncomingMessage, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { parse as parseQuery } from 'node:querystring';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import type {
	ICredentialTestFunctions,
	IHookFunctions,
	INodeExecutionData,
	IWebhookResponseData,
} from 'n8n-workflow';
import { OneCExchangeTrigger } from '../../nodes/OneCExchangeTrigger/OneCExchangeTrigger.node';
import { parseCommerceMl } from '../../nodes/shared/commerceml/parse';
import { LOGIN_FAILURES_MAX } from '../../nodes/shared/constants';
import { decodeXmlBuffer } from '../../nodes/shared/xml/decode';
import { createWebhookContext } from '../helpers/fake-context.cjs';
import type { LoggedCall } from '../helpers/fake-context.cjs';
import { runCatalogExchange, runSaleQuery } from '../mock/exchange-client.cjs';
import type { UploadFile } from '../mock/exchange-client.cjs';

const TIMEOUT = { timeout: 10000 };
const LOGIN = { user: 'site', password: 'long-secret-of-20-chars' };
// 1C behind a TLS proxy that sends X-Forwarded-Proto, which the sites trust as N8N_PROXY_HOPS=1 does.
const CLIENT = { ...LOGIN, forwardedProto: 'https' };
const BASIC = `Basic ${Buffer.from('site:long-secret-of-20-chars', 'utf8').toString('base64')}`;
const TEXT = 'text/plain; charset=utf-8';
const HTTPS_REQUIRED =
	'failure\nHTTPS is required (behind a TLS proxy, send X-Forwarded-Proto and set N8N_PROXY_HOPS)';
const SESSION_EXPIRED = 'failure\nSession expired; start the exchange again';
const FIXTURE_DIR = join(__dirname, '../../../test/fixtures/commerceml');
const trigger = new OneCExchangeTrigger();

function fixture(name: string): UploadFile {
	return { name, content: readFileSync(join(FIXTURE_DIR, name)) };
}

/** What the trigger must emit for a file: one item per CommerceML item, as the parser reads them. */
function itemsFor(file: UploadFile): INodeExecutionData[] {
	const parsed = parseCommerceMl(decodeXmlBuffer(file.content), file.name);
	return parsed.items.map((item) => ({ json: { ...item, fileKind: parsed.kind } }));
}

// Test-only windows-1251 encoder for ASCII and Russian letters (section 13).
function cp1251(text: string): Buffer {
	return Buffer.from(
		Array.from(text, (char) => {
			const code = char.charCodeAt(0);
			if (code < 0x80) return code;
			if (code >= 0x410 && code <= 0x44f) return code - 0x350;
			if (char === 'Ё') return 0xa8;
			if (char === 'ё') return 0xb8;
			throw new Error(`No windows-1251 byte for ${char}`);
		}),
	);
}

async function readAll(stream: AsyncIterable<unknown>): Promise<Buffer> {
	const chunks: Buffer[] = [];
	for await (const chunk of stream) chunks.push(chunk as Buffer);
	return Buffer.concat(chunks);
}

interface SiteOptions {
	/** N8N_PROXY_HOPS as Express applies it to req.ip and req.protocol (default 1). */
	proxyHops?: 0 | 1;
	/** The peer address Express sees, in place of the real loopback socket address. */
	peerAddress?: string;
	/** n8n's readRawBody (default), a rawBody read beforehand, the bare stream, or a reader that fails. */
	body?: 'readRawBody' | 'rawBody' | 'stream' | 'failing';
	credentials?: { user: string; password: string };
	workflowId?: string;
	nodeId?: string;
	webhookUrl?: string;
}

// What Express 5 sets with 'trust proxy' = N8N_PROXY_HOPS (n8n sets it only above 0).
function setExpressFields(req: IncomingMessage, opts: SiteOptions): void {
	const peer = opts.peerAddress ?? req.socket.remoteAddress ?? '';
	const trusted = (opts.proxyHops ?? 1) > 0;
	const forwardedFor = String(req.headers['x-forwarded-for'] ?? '')
		.split(',')
		.map((part) => part.trim())
		.filter((part) => part !== '');
	const forwardedProto = String(req.headers['x-forwarded-proto'] ?? '')
		.split(',')[0]
		.trim();
	Object.assign(req, {
		ip: trusted && forwardedFor.length > 0 ? forwardedFor[forwardedFor.length - 1] : peer,
		protocol: trusted && forwardedProto !== '' ? forwardedProto : 'http',
		query: parseQuery((req.url ?? '').split('?')[1] ?? ''),
	});
}

async function setBodyReader(
	req: IncomingMessage,
	body: SiteOptions['body'],
	onRead: () => void,
): Promise<void> {
	if (body === 'rawBody') {
		req.rawBody = await readAll(req);
	} else if (body === 'failing') {
		req.readRawBody = async () => {
			throw new Error('request entity too large');
		};
	} else if (body !== 'stream') {
		// As n8n's rawBodyReader middleware: read the stream on the first call, keep it in rawBody.
		req.readRawBody = async () => {
			onRead();
			if (!req.rawBody) req.rawBody = await readAll(req);
		};
	}
}

let siteCount = 0;

/** A local server that hands each request, as Express would shape it, to the trigger's webhook(). */
async function startSite(t: TestContext, opts: SiteOptions = {}) {
	const results: IWebhookResponseData[] = [];
	// For each request: whether readRawBody buffered it, and whether its body was read to the end.
	const bodies: Array<{ buffered: boolean; complete: boolean }> = [];
	const logs: LoggedCall[] = [];
	const errors: unknown[] = [];
	// Each site has its own trigger state unless a test names the workflow on purpose.
	const workflowId = opts.workflowId ?? `site-${++siteCount}`;

	async function serve(req: IncomingMessage, res: ServerResponse): Promise<void> {
		setExpressFields(req, opts);
		let buffered = false;
		await setBodyReader(req, opts.body, () => (buffered = true));
		const ctx = createWebhookContext({
			req,
			res,
			credentials: { oneCExchangeApi: opts.credentials ?? LOGIN },
			workflow: { id: workflowId, name: 'Exchange', active: true },
			webhookUrl: opts.webhookUrl,
		});
		const node = ctx.getNode();
		const fn = { ...ctx, getNode: () => ({ ...node, id: opts.nodeId ?? node.id }) };
		results.push(await trigger.webhook.call(fn));
		bodies.push({ buffered, complete: req.complete });
		logs.push(...ctx.logs);
	}

	const server = http.createServer((req, res) => {
		serve(req, res).catch((error: unknown) => {
			errors.push(error);
			if (!res.headersSent) {
				res.statusCode = 500;
				res.end(`webhook() threw: ${String(error)}`);
			}
		});
	});
	await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
	t.after(() => {
		server.closeAllConnections();
		server.close();
		assert.deepEqual(errors, []);
	});
	const { port } = server.address() as AddressInfo;
	return {
		url: `http://127.0.0.1:${port}/webhook/hook-id/exchange`,
		results,
		bodies,
		logs,
		executions: () =>
			results.flatMap((result) => (result.workflowData ? [result.workflowData] : [])),
	};
}

interface Answer {
	status: number;
	headers: IncomingHttpHeaders;
	text: string;
	bytes: Buffer;
}

/** A request from 1C through the TLS proxy, so with X-Forwarded-Proto: https. */
function send(
	url: string,
	opts: { method?: 'GET' | 'POST'; headers?: Record<string, string>; body?: Buffer } = {},
): Promise<Answer> {
	return new Promise((resolve, reject) => {
		const headers = { 'x-forwarded-proto': 'https', ...opts.headers };
		const req = http.request(
			url,
			{ method: opts.method ?? 'GET', headers, agent: false },
			(res) => {
				readAll(res).then(
					(bytes) =>
						resolve({
							status: res.statusCode ?? 0,
							headers: res.headers,
							text: bytes.toString('utf8'),
							bytes,
						}),
					reject,
				);
			},
		);
		req.on('error', reject);
		req.end(opts.body);
	});
}

/** checkauth with the right login; returns the cookie for the later steps. */
async function login(url: string, type: 'catalog' | 'sale' = 'catalog'): Promise<string> {
	const answer = await send(`${url}?type=${type}&mode=checkauth`, {
		headers: { authorization: BASIC },
	});
	const [first, name, value] = answer.text.split('\n');
	assert.equal(first, 'success');
	return `${name}=${value}`;
}

test('the exchange credential check needs both user and password and makes no request', async () => {
	const check = new OneCExchangeTrigger().methods.credentialTest.oneCExchangeCredentialCheck;
	const run = async (data: { user: string; password: string }) =>
		await check.call({} as ICredentialTestFunctions, {
			id: '1',
			name: '1C exchange',
			type: 'oneCExchangeApi',
			data,
		});

	assert.equal((await run({ user: 'site', password: '' })).status, 'Error');
	assert.equal((await run({ user: '', password: 'long-secret-of-20-chars' })).status, 'Error');
	assert.deepEqual(await run({ user: 'site', password: 'x'.repeat(19) }), {
		status: 'Error',
		message: 'The password needs at least 20 characters',
	});
	assert.deepEqual(await run({ user: 'site', password: 'long-secret-of-20-chars' }), {
		status: 'OK',
		message: 'Saved. 1C checks this login when it connects.',
	});
});

test('the exchange credential check refuses a user name with a colon', async () => {
	const check = new OneCExchangeTrigger().methods.credentialTest.oneCExchangeCredentialCheck;
	const result = await check.call({} as ICredentialTestFunctions, {
		id: '1',
		name: '1C exchange',
		type: 'oneCExchangeApi',
		data: { user: 'shop:md', password: 'long-secret-of-20-chars' },
	});
	assert.deepEqual(result, {
		status: 'Error',
		message: 'The user name cannot contain a colon (:)',
	});
});

test(
	'a catalog exchange starts one execution per XML file, with one item per CommerceML item',
	TIMEOUT,
	async (t) => {
		const site = await startSite(t);
		const files = [fixture('import0_1.xml'), fixture('offers0_1.xml')];
		const run = await runCatalogExchange({
			url: site.url,
			...CLIENT,
			files,
			partSize: 1000,
			strictInit: true,
		});

		assert.equal(run.ok, true);
		assert.ok(run.transcript.filter((step) => step.step === 'file import0_1.xml').length > 1);
		assert.deepEqual(
			site.executions(),
			files.map((file) => [itemsFor(file)]),
		);
		const kinds = new Set(
			site.executions().flatMap(([items]) => items.map((item) => item.json.kind)),
		);
		assert.ok(kinds.has('product') && kinds.has('offer'));
		assert.ok(site.results.every((result) => result.noWebhookResponse === true));
	},
);

test(
	'each item names the kind of its file, so a change packet is told from a full package',
	TIMEOUT,
	async (t) => {
		const site = await startSite(t);
		// UT and ERP name change packets offers<k>_<n>.xml, as they name full offer packages.
		for (const source of ['offers0_1.xml', 'offers_changes.xml']) {
			const content = fixture(source).content;
			const run = await runCatalogExchange({
				url: site.url,
				...CLIENT,
				files: [{ name: 'offers0_1.xml', content }],
			});
			assert.equal(run.ok, true, source);
		}
		assert.deepEqual(
			site.executions().map(([items]) => [...new Set(items.map((item) => item.json.fileKind))]),
			[['offers'], ['offerChanges']],
		);
	},
);

test('the upload arrives whole with each Content-Type 1C may send', TIMEOUT, async (t) => {
	const site = await startSite(t);
	const file = fixture('import0_1.xml');
	const contentTypes = [
		undefined,
		'application/x-www-form-urlencoded',
		'text/xml',
		'application/octet-stream',
	] as const;
	for (const contentType of contentTypes) {
		const run = await runCatalogExchange({
			url: site.url,
			...CLIENT,
			files: [file],
			contentType,
			partSize: 2000,
		});
		assert.equal(run.ok, true, contentType);
	}
	assert.deepEqual(
		site.executions(),
		contentTypes.map(() => [itemsFor(file)]),
	);
});

test('pictures and other attachments get success and start no execution', TIMEOUT, async (t) => {
	const site = await startSite(t);
	const file = fixture('import0_1.xml');
	const run = await runCatalogExchange({
		url: site.url,
		...CLIENT,
		files: [file],
		extraFiles: [
			{ name: 'import_files/ab/cd.bmp', content: Buffer.from('BM fake picture') },
			{ name: 'import_files/ab/spec.pdf', content: Buffer.from('%PDF-1.4 fake') },
		],
	});

	assert.equal(run.ok, true);
	assert.deepEqual(
		run.transcript
			.filter((step) => step.step.startsWith('file import_files/'))
			.map((step) => `${step.step} ${step.body}`),
		['file import_files/ab/cd.bmp success', 'file import_files/ab/spec.pdf success'],
	);
	assert.deepEqual(site.executions(), [[itemsFor(file)]]);
});

test('a windows-1251 file is decoded before it is parsed', TIMEOUT, async (t) => {
	const site = await startSite(t);
	const original = fixture('import_nons.xml');
	const text = original.content.toString('utf8');
	const declared = text.replace('encoding="UTF-8"', 'encoding="windows-1251"');
	assert.notEqual(declared, text);
	const run = await runCatalogExchange({
		url: site.url,
		...CLIENT,
		files: [{ name: 'import_nons.xml', content: cp1251(declared) }],
	});

	assert.equal(run.ok, true);
	assert.deepEqual(site.executions(), [[itemsFor(original)]]);
});

test(
	'a file that cannot be parsed answers "Could not read <name>" and starts no execution',
	TIMEOUT,
	async (t) => {
		const site = await startSite(t);
		const unreadable: UploadFile[] = [
			{ name: 'broken.xml', content: Buffer.from('<КоммерческаяИнформация><Каталог>') },
			{ name: 'other.xml', content: Buffer.from('<?xml version="1.0"?><root/>') },
			{
				name: 'doctype.xml',
				content: Buffer.from('<!DOCTYPE x [<!ENTITY a "b">]><КоммерческаяИнформация/>'),
			},
		];
		for (const file of unreadable) {
			const run = await runCatalogExchange({ url: site.url, ...CLIENT, files: [file] });
			assert.equal(run.ok, false);
			assert.deepEqual(run.transcript[run.transcript.length - 1], {
				step: `import ${file.name}`,
				status: 200,
				body: `failure\nCould not read ${file.name}`,
			});
		}
		assert.deepEqual(site.executions(), []);
	},
);

test('an orders file gives one item with its document count', TIMEOUT, async (t) => {
	const site = await startSite(t);
	const orders = Buffer.from(
		'<?xml version="1.0" encoding="UTF-8"?>\n<КоммерческаяИнформация ВерсияСхемы="2.08">' +
			'<Документ><Ид>order-1</Ид></Документ><Документ><Ид>order-2</Ид></Документ>' +
			'</КоммерческаяИнформация>',
	);
	const run = await runCatalogExchange({
		url: site.url,
		...CLIENT,
		files: [{ name: 'orders.xml', content: orders }],
	});

	assert.equal(run.ok, true);
	assert.deepEqual(site.executions(), [
		[
			[
				{
					json: {
						kind: 'documents',
						fileName: 'orders.xml',
						fileKind: 'documents',
						documentCount: 2,
					},
				},
			],
		],
	]);
});

test('plain http works only straight from the own network', TIMEOUT, async (t) => {
	for (const proxyHops of [0, 1] as const) {
		for (const peerAddress of [undefined, '::1', '192.168.1.20']) {
			const site = await startSite(t, { peerAddress, proxyHops });
			const run = await runCatalogExchange({ url: site.url, ...LOGIN, files: [] });
			assert.equal(run.ok, true, JSON.stringify({ peerAddress, proxyHops }));
		}
		const outside = await startSite(t, { peerAddress: '192.0.2.10', proxyHops });
		const run = await runCatalogExchange({ url: outside.url, ...LOGIN, files: [] });
		assert.deepEqual(run.transcript, [{ step: 'checkauth', status: 403, body: HTTPS_REQUIRED }]);
	}
});

test(
	'plain http is refused when n8n itself is public, and the answer names its address',
	TIMEOUT,
	async (t) => {
		// What nginx sends on by default: its own address as the caller and as Host, and no header of a proxy.
		const ask = async (webhookUrl: string) => {
			const site = await startSite(t, { peerAddress: '172.18.0.2', webhookUrl });
			const run = await runCatalogExchange({ url: site.url, ...LOGIN, files: [] });
			return run.transcript[0];
		};
		const address = 'https://n8n.example.md/webhook/hook-id/exchange';
		assert.deepEqual(await ask(address), {
			step: 'checkauth',
			status: 403,
			body: HTTPS_REQUIRED.replace('required', `required: use ${address}`),
		});
		const refused = { step: 'checkauth', status: 403, body: HTTPS_REQUIRED };
		assert.deepEqual(await ask('http://n8n.example.md/webhook/hook-id/exchange'), refused);
		assert.equal((await ask('http://localhost:5678/webhook/hook-id/exchange')).status, 200);
	},
);

test('a client address that is not an IP is refused before the login', TIMEOUT, async (t) => {
	// A proxy that passes the client's own X-Forwarded-For through lets the client choose req.ip.
	const site = await startSite(t);
	const answer = await send(`${site.url}?type=catalog&mode=checkauth`, {
		headers: { authorization: BASIC, 'x-forwarded-for': 'tok-A' },
	});
	assert.deepEqual(
		[answer.status, answer.headers['content-type'], answer.text],
		[
			403,
			TEXT,
			'failure\nThe client address is not an IP address (check N8N_PROXY_HOPS and the X-Forwarded-For header the proxy sends)',
		],
	);
});

test('every answer carries Cache-Control: no-store', TIMEOUT, async (t) => {
	const site = await startSite(t);
	const wrong = `Basic ${Buffer.from('site:wrong', 'utf8').toString('base64')}`;
	const ok = await send(`${site.url}?type=catalog&mode=checkauth`, {
		headers: { authorization: BASIC },
	});
	const refused = await send(`${site.url}?type=catalog&mode=checkauth`, {
		headers: { authorization: wrong },
	});
	assert.deepEqual([ok.status, ok.headers['cache-control']], [200, 'no-store']);
	assert.deepEqual([refused.status, refused.headers['cache-control']], [401, 'no-store']);
});

test('X-Forwarded-Proto: https is trusted only when N8N_PROXY_HOPS is 1', TIMEOUT, async (t) => {
	const file = fixture('import0_1.xml');
	const direct = await startSite(t, { proxyHops: 0 });
	const refused = await runCatalogExchange({
		url: direct.url,
		...LOGIN,
		files: [file],
		forwardedProto: 'https',
	});
	assert.deepEqual(refused.transcript, [{ step: 'checkauth', status: 403, body: HTTPS_REQUIRED }]);

	// A TLS proxy on another host in front of n8n: Express takes the scheme from the header.
	const proxied = await startSite(t, { proxyHops: 1, peerAddress: '192.0.2.10' });
	const run = await runCatalogExchange({
		url: proxied.url,
		...LOGIN,
		files: [file],
		forwardedProto: 'https',
	});
	assert.equal(run.ok, true);
	assert.deepEqual(proxied.executions(), [[itemsFor(file)]]);

	const plain = await runCatalogExchange({
		url: proxied.url,
		...LOGIN,
		files: [file],
		forwardedProto: 'http',
	});
	assert.deepEqual(plain.transcript, [{ step: 'checkauth', status: 403, body: HTTPS_REQUIRED }]);
});

test(
	'a wrong password gets 401, and after the 10th failure the address gets 429',
	TIMEOUT,
	async (t) => {
		const site = await startSite(t);
		const wrong = `Basic ${Buffer.from('site:wrong', 'utf8').toString('base64')}`;
		const first = await send(`${site.url}?type=catalog&mode=checkauth`, {
			headers: { authorization: wrong },
		});
		assert.deepEqual(
			[first.status, first.headers['www-authenticate'], first.text],
			[401, 'Basic realm="1C exchange"', 'failure\nWrong login or password'],
		);
		for (let attempt = 2; attempt <= LOGIN_FAILURES_MAX; attempt++) {
			const run = await runCatalogExchange({
				url: site.url,
				...CLIENT,
				password: 'wrong',
				files: [],
			});
			assert.equal(run.transcript[0].status, 401, `attempt ${attempt}`);
		}

		const locked = await runCatalogExchange({ url: site.url, ...CLIENT, files: [] });
		assert.deepEqual(locked.transcript, [
			{ step: 'checkauth', status: 429, body: 'failure\nToo many failed logins' },
		]);
	},
);

test(
	'an empty user or password in the credential refuses every login with 503',
	TIMEOUT,
	async (t) => {
		for (const credentials of [
			{ user: 'site', password: '' },
			{ user: '', password: 'long-secret-of-20-chars' },
		]) {
			const site = await startSite(t, { credentials });
			const run = await runCatalogExchange({
				url: site.url,
				...credentials,
				forwardedProto: 'https',
				files: [],
			});
			assert.deepEqual(run.transcript, [
				{ step: 'checkauth', status: 503, body: 'failure\nThe exchange is not configured in n8n' },
			]);
		}
	},
);

test('deactivating the workflow drops the open sessions of its trigger', TIMEOUT, async (t) => {
	const site = await startSite(t, { workflowId: 'deactivated', nodeId: 'node-1' });
	const cookie = await login(site.url);
	const hook = {
		getWorkflow: () => ({ id: 'deactivated' }),
		getNode: () => ({ id: 'node-1' }),
	} as unknown as IHookFunctions;
	assert.equal(await trigger.webhookMethods.default.delete.call(hook), true);
	const init = await send(`${site.url}?type=catalog&mode=init`, { headers: { cookie } });
	assert.equal(init.text, SESSION_EXPIRED);
});

test(
	'skipImport logs the never-imported warning with a count only and starts no execution',
	TIMEOUT,
	async (t) => {
		const site = await startSite(t);
		const run = await runCatalogExchange({
			url: site.url,
			...CLIENT,
			files: [fixture('import0_1.xml'), fixture('offers0_1.xml')],
			skipImport: true,
		});

		assert.equal(run.ok, true);
		assert.deepEqual(site.executions(), []);
		assert.deepEqual(site.logs, [
			{
				level: 'warn',
				message:
					"1C uploaded 2 file(s) but never asked to import them. In the 1C exchange node settings, turn off 'export files without waiting for import confirmation' (ВыгружатьФайлыБезОжиданияПодтвержденияИмпортаСервером).",
				meta: undefined,
			},
		]);
	},
);

test(
	'the order query answers an empty orders document as XML and starts no execution',
	TIMEOUT,
	async (t) => {
		const site = await startSite(t);
		const run = await runSaleQuery({ url: site.url, ...CLIENT });
		assert.equal(run.ok, true);
		assert.deepEqual(
			run.transcript.map((step) => step.step),
			['checkauth', 'query', 'success'],
		);

		const cookie = await login(site.url, 'sale');
		const query = await send(`${site.url}?type=sale&mode=query`, { headers: { cookie } });
		assert.equal(query.status, 200);
		assert.equal(query.headers['content-type'], 'application/xml; charset=utf-8');
		assert.equal(query.bytes.subarray(0, 5).toString('latin1'), '<?xml');
		assert.match(
			query.text,
			/\n<КоммерческаяИнформация ВерсияСхемы="2\.05" ДатаФормирования="[0-9T:-]{19}"><\/КоммерческаяИнформация>$/,
		);
		assert.deepEqual(site.executions(), []);
	},
);

test('each workflow and node keeps its own exchange sessions', TIMEOUT, async (t) => {
	const first = await startSite(t, { workflowId: 'shared-a', nodeId: 'node-1' });
	const sameTrigger = await startSite(t, { workflowId: 'shared-a', nodeId: 'node-1' });
	const otherWorkflow = await startSite(t, { workflowId: 'shared-b', nodeId: 'node-1' });
	const otherNode = await startSite(t, { workflowId: 'shared-a', nodeId: 'node-2' });
	const cookie = await login(first.url);
	const init = async (url: string) =>
		(await send(`${url}?type=catalog&mode=init`, { headers: { cookie } })).text;

	assert.equal(await init(sameTrigger.url), 'zip=no\nfile_limit=8388608');
	assert.equal(await init(otherWorkflow.url), SESSION_EXPIRED);
	assert.equal(await init(otherNode.url), SESSION_EXPIRED);
});

test('a query value that is not a single string counts as missing', TIMEOUT, async (t) => {
	const site = await startSite(t);
	const repeated = await send(`${site.url}?type=catalog&type=catalog&mode=checkauth`, {
		headers: { authorization: BASIC },
	});
	const single = await send(`${site.url}?type=catalog&mode=checkauth`, {
		headers: { authorization: BASIC },
	});
	assert.equal(repeated.text, 'failure\nUnsupported request');
	assert.match(single.text, /^success\n/);
});

test(
	'the upload is also read from a ready rawBody and from the bare stream',
	TIMEOUT,
	async (t) => {
		const file = fixture('import0_1.xml');
		for (const body of ['rawBody', 'stream'] as const) {
			const site = await startSite(t, { body });
			const run = await runCatalogExchange({
				url: site.url,
				...CLIENT,
				files: [file],
				partSize: 3000,
			});
			assert.equal(run.ok, true, body);
			assert.deepEqual(site.executions(), [[itemsFor(file)]], body);
		}
	},
);

/** A chunked upload that never ends on its own; settles once the server answers or drops it. */
function endlessUpload(url: string, cookie: string): Promise<void> {
	return new Promise((resolve) => {
		const chunk = Buffer.alloc(64 * 1024, 0x20);
		let settled = false;
		const settle = (): void => {
			if (settled) return;
			settled = true;
			req.destroy();
			resolve();
		};
		const headers = { cookie, 'x-forwarded-proto': 'https' };
		const req = http.request(url, { method: 'POST', headers, agent: false }, settle);
		req.on('error', settle);
		const pump = (): void => {
			while (!settled && req.write(chunk));
			if (!settled) req.once('drain', pump);
		};
		pump();
	});
}

test(
	'on the bare stream reading stops at the cap and the part is not stored',
	TIMEOUT,
	async (t) => {
		const site = await startSite(t, { body: 'stream' });
		const cookie = await login(site.url);
		const calls = site.results.length;
		// Without the cap webhook() would read this upload until the test times out.
		await endlessUpload(`${site.url}?type=catalog&mode=file&filename=big.xml`, cookie);
		assert.equal(site.results.length, calls + 1);

		const imported = await send(`${site.url}?type=catalog&mode=import&filename=big.xml`, {
			headers: { cookie },
		});
		assert.equal(imported.text, 'failure\nUnknown file');
	},
);

test(
	'an upload is buffered only once it would be accepted, and a refused one still gets its answer',
	TIMEOUT,
	async (t) => {
		const site = await startSite(t);
		const cookie = await login(site.url);
		const wrong = `Basic ${Buffer.from('site:wrong', 'utf8').toString('base64')}`;
		const post = (filename: string, headers: Record<string, string>, body: Buffer) =>
			send(`${site.url}?type=catalog&mode=file&filename=${filename}`, {
				method: 'POST',
				headers,
				body,
			});
		const big = Buffer.alloc(2 * 1024 * 1024, 0x20);
		const before = site.bodies.length;
		// send() closes the connection after the answer, which an unread body can reset first.
		const refused = [
			await post('import0_1.xml', {}, big),
			await post('import0_1.xml', { cookie, authorization: wrong }, big),
			await post('../x.xml', { cookie }, big),
			await post('import_files/ab/cd.jpg', { cookie }, big),
		];
		assert.deepEqual(
			refused.map((answer) => [answer.status, answer.text]),
			[
				[200, SESSION_EXPIRED],
				[401, 'failure\nWrong login or password'],
				[200, 'failure\nInvalid file name'],
				[200, 'success'],
			],
		);
		const accepted = await post('import0_1.xml', { cookie }, fixture('import0_1.xml').content);
		assert.equal(accepted.text, 'success');
		assert.deepEqual(site.bodies.slice(before), [
			...refused.map(() => ({ buffered: false, complete: true })),
			{ buffered: true, complete: true },
		]);
	},
);

test('an upload that cannot be read answers failure and stores nothing', TIMEOUT, async (t) => {
	const site = await startSite(t, { body: 'failing' });
	const cookie = await login(site.url);
	const upload = await send(`${site.url}?type=catalog&mode=file&filename=import0_1.xml`, {
		method: 'POST',
		headers: { cookie },
		body: fixture('import0_1.xml').content,
	});
	assert.deepEqual([upload.status, upload.text], [200, 'failure\nCould not read the upload']);

	const imported = await send(`${site.url}?type=catalog&mode=import&filename=import0_1.xml`, {
		headers: { cookie },
	});
	assert.equal(imported.text, 'failure\nUnknown file');
	assert.deepEqual(site.executions(), []);
});

test('a refused upload is read only up to the body cap', TIMEOUT, async (t) => {
	const site = await startSite(t);
	const url = `${site.url}?type=catalog&mode=file&filename=import0_1.xml`;
	const body = Buffer.alloc(9 * 1024 * 1024, 0x20);
	// Once the server stops reading, the connection may be reset before the answer arrives.
	await send(url, { method: 'POST', body }).catch(() => undefined);
	while (site.bodies.length === 0) await new Promise((resolve) => setTimeout(resolve, 10));
	assert.deepEqual(site.bodies, [{ buffered: false, complete: false }]);
});
