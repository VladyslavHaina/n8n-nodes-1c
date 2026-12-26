import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import {
	clientAddress,
	ExchangeState,
	handle,
	transportCheck,
} from '../../nodes/shared/commerceml/protocol';
import type { ExchangeResult } from '../../nodes/shared/commerceml/protocol';
import { runCatalogExchange, runSaleQuery } from '../mock/exchange-client.cjs';
import type { UploadFile } from '../mock/exchange-client.cjs';

const cfg = { user: 'site', password: 'long-secret-of-20-chars' };
const TIMEOUT = { timeout: 10000 };

const importXml = Buffer.concat([
	Buffer.from([0xef, 0xbb, 0xbf]),
	Buffer.from(
		'<?xml version="1.0" encoding="UTF-8"?>\n' +
			'<КоммерческаяИнформация xmlns="urn:1C.ru:commerceml_2" ВерсияСхемы="2.07" ДатаФормирования="2026-11-24T09:30:00">' +
			'<Каталог СодержитТолькоИзменения="false"><Ид>cat-1</Ид><Товары><Товар><Ид>p-1#v-1</Ид>' +
			'<Наименование>Mașină de spălat</Наименование></Товар></Товары></Каталог></КоммерческаяИнформация>',
		'utf8',
	),
]);
const offersXml = Buffer.from(
	'<?xml version="1.0" encoding="UTF-8"?>\n' +
		'<КоммерческаяИнформация ВерсияСхемы="2.07"><ПакетПредложений><Предложения><Предложение>' +
		'<Ид>p-1#v-1</Ид><Количество>3</Количество></Предложение></Предложения></ПакетПредложений></КоммерческаяИнформация>',
	'utf8',
);
const catalogFiles: UploadFile[] = [{ name: 'import0_1.xml', content: importXml }];

/** A tiny site that stands in for the trigger: the transport check, then handle(), then the answer bytes. */
async function startSite(t: TestContext) {
	const state = new ExchangeState();
	const results: ExchangeResult[] = [];
	const queries: Array<Record<string, string>> = [];
	const uploadTypes: Array<string | undefined> = [];
	const server = http.createServer((req, res) => {
		const chunks: Buffer[] = [];
		req.on('data', (chunk: Buffer) => chunks.push(chunk));
		req.on('end', () => {
			const query = Object.fromEntries(new URL(req.url ?? '/', 'http://127.0.0.1').searchParams);
			queries.push(query);
			if (query.mode === 'file') uploadTypes.push(req.headers['content-type']);
			const ip = clientAddress(req.socket.remoteAddress ?? '');
			// As n8n with N8N_PROXY_HOPS=1: the scheme comes from X-Forwarded-Proto.
			const refused = transportCheck(
				String(req.headers['x-forwarded-proto'] ?? 'http'),
				ip,
				req.headers,
			);
			const result: ExchangeResult = refused
				? { response: refused }
				: handle(
						state,
						cfg,
						{
							method: req.method === 'POST' ? 'POST' : 'GET',
							query,
							authorization: req.headers.authorization,
							cookie: req.headers.cookie,
							ip,
							body: Buffer.concat(chunks),
							now: Date.now(),
						},
						randomBytes,
					);
			results.push(result);
			const { status, body, contentType, headers } = result.response;
			res.writeHead(status, { ...headers, 'Content-Type': contentType });
			res.end(Buffer.from(body, 'utf8'));
		});
	});
	await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
	t.after(() => {
		server.closeAllConnections();
		server.close();
	});
	const { port } = server.address() as AddressInfo;
	return {
		connection: {
			url: `http://127.0.0.1:${port}/webhook/hook-id/exchange`,
			...cfg,
			forwardedProto: 'https',
		},
		state,
		queries,
		uploadTypes,
		imported: () => results.flatMap((result) => (result.imported ? [result.imported] : [])),
		warnings: () => results.flatMap((result) => result.warnings ?? []),
	};
}

test(
	'a UT/ERP catalog exchange sends each portion in its own session and every file arrives whole',
	TIMEOUT,
	async (t) => {
		const site = await startSite(t);
		const pictures = [
			{ name: 'import_files/ab/cd.bmp', content: Buffer.from('BM fake picture') },
			{ name: 'import_files/ab/spec.pdf', content: Buffer.from('%PDF-1.4 fake') },
		];
		const catalog = await runCatalogExchange({
			...site.connection,
			files: catalogFiles,
			extraFiles: pictures,
			partSize: 7,
			strictInit: true,
		});
		const offers = await runCatalogExchange({
			...site.connection,
			files: [{ name: 'offers0_1.xml', content: offersXml }],
			strictInit: true,
		});

		assert.equal(catalog.ok, true);
		assert.equal(offers.ok, true);
		assert.deepEqual(catalog.transcript[1], {
			step: 'init',
			status: 200,
			body: 'zip=no\nfile_limit=8388608',
		});
		const parts = catalog.transcript.filter((step) => step.step === 'file import0_1.xml');
		assert.equal(parts.length, Math.ceil(importXml.length / 7));
		const extra = catalog.transcript.filter((step) => step.step.startsWith('file import_files/'));
		assert.deepEqual(
			[...new Set(extra.map((step) => `${step.step} ${step.body}`))],
			['file import_files/ab/cd.bmp success', 'file import_files/ab/spec.pdf success'],
		);
		assert.deepEqual(site.imported(), [
			{ fileName: 'import0_1.xml', xml: importXml },
			{ fileName: 'offers0_1.xml', xml: offersXml },
		]);
		assert.deepEqual(site.warnings(), []);
		assert.equal(site.state.sessions.size, 0);
	},
);

test('uploads arrive byte for byte with each Content-Type 1C may send', TIMEOUT, async (t) => {
	const site = await startSite(t);
	const contentTypes = [
		undefined,
		'application/x-www-form-urlencoded',
		'text/xml',
		'application/octet-stream',
	] as const;
	for (const contentType of contentTypes) {
		const run = await runCatalogExchange({
			...site.connection,
			files: catalogFiles,
			contentType,
			partSize: 100,
		});
		assert.equal(run.ok, true, contentType);
	}
	assert.deepEqual([...new Set(site.uploadTypes)], contentTypes);
	assert.deepEqual(
		site.imported().map((file) => file.xml),
		contentTypes.map(() => importXml),
	);
});

test(
	'UNF in Bitrix mode gets four init lines and may send sessid; strict UT/ERP would refuse four lines',
	TIMEOUT,
	async (t) => {
		const site = await startSite(t);
		const unf = await runCatalogExchange({
			...site.connection,
			files: catalogFiles,
			sendVersion: true,
		});
		assert.equal(unf.ok, true);
		const sessidLine = unf.transcript[0].body.split('\n')[3];
		assert.match(sessidLine, /^sessid=[0-9a-f]{32}$/);
		assert.equal(unf.transcript[1].body, `zip=no\nfile_limit=8388608\n${sessidLine}\nversion=2.09`);
		const sessid = sessidLine.slice('sessid='.length);
		assert.ok(
			site.queries
				.filter((query) => query.mode !== 'checkauth')
				.every((query) => query.sessid === sessid),
		);

		const strict = await runCatalogExchange({
			...site.connection,
			files: catalogFiles,
			sendVersion: true,
			strictInit: true,
		});
		assert.equal(strict.ok, false);
		assert.equal(strict.transcript[strict.transcript.length - 1].step, 'init');
	},
);

test(
	'Basic on every request is accepted, and a wrong password stops at checkauth',
	TIMEOUT,
	async (t) => {
		const site = await startSite(t);
		const every = await runCatalogExchange({
			...site.connection,
			files: catalogFiles,
			basicOnEveryRequest: true,
		});
		assert.equal(every.ok, true);
		const wrong = await runCatalogExchange({
			...site.connection,
			password: 'wrong',
			files: catalogFiles,
		});
		assert.deepEqual(wrong, {
			ok: false,
			transcript: [{ step: 'checkauth', status: 401, body: 'failure\nWrong login or password' }],
		});
	},
);

test('without the cookie the next step finds no session', TIMEOUT, async (t) => {
	const site = await startSite(t);
	const run = await runCatalogExchange({
		...site.connection,
		files: catalogFiles,
		useCookie: false,
	});
	assert.equal(run.ok, false);
	assert.deepEqual(run.transcript[1], {
		step: 'init',
		status: 200,
		body: 'failure\nSession expired; start the exchange again',
	});
});

test('plain http that came through a proxy is refused even from loopback', TIMEOUT, async (t) => {
	const site = await startSite(t);
	const run = await runCatalogExchange({
		...site.connection,
		files: catalogFiles,
		forwardedProto: 'http',
	});
	assert.deepEqual(run, {
		ok: false,
		transcript: [
			{
				step: 'checkauth',
				status: 403,
				body: 'failure\nHTTPS is required (behind a TLS proxy, send X-Forwarded-Proto and set N8N_PROXY_HOPS)',
			},
		],
	});
});

test(
	'skipImport uploads without import, and the end of the session warns once',
	TIMEOUT,
	async (t) => {
		const site = await startSite(t);
		const files = [...catalogFiles, { name: 'offers0_1.xml', content: offersXml }];
		const run = await runCatalogExchange({ ...site.connection, files, skipImport: true });
		assert.equal(run.ok, true);
		assert.deepEqual(
			run.transcript.map((step) => step.step),
			['checkauth', 'init', 'file import0_1.xml', 'file offers0_1.xml', 'complete'],
		);
		assert.deepEqual(site.imported(), []);
		assert.deepEqual(site.warnings(), [
			"1C uploaded 2 file(s) but never asked to import them. In the 1C exchange node settings, turn off 'export files without waiting for import confirmation' (ВыгружатьФайлыБезОжиданияПодтвержденияИмпортаСервером).",
		]);
	},
);

test('the order query needs no init and its answer starts with <?xml', TIMEOUT, async (t) => {
	const site = await startSite(t);
	const run = await runSaleQuery(site.connection);
	assert.equal(run.ok, true);
	assert.deepEqual(
		run.transcript.map((step) => step.step),
		['checkauth', 'query', 'success'],
	);
	assert.match(
		run.transcript[1].body,
		/^<\?xml version="1\.0" encoding="UTF-8"\?>\n<КоммерческаяИнформация ВерсияСхемы="2\.05" ДатаФормирования="\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d"><\/КоммерческаяИнформация>$/,
	);
});
