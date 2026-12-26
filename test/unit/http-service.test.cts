import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { test } from 'node:test';
import type { IDataObject } from 'n8n-workflow';
import { runHttpService } from '../../nodes/OneC/actions/httpService';
import { MESSAGES, OneCError } from '../../nodes/shared/odata/errors';
import type { ActionContext } from '../../nodes/shared/types';
import { createActionContext } from '../helpers/action-context.cjs';
import type { MockOData } from '../mock/odata-server.cjs';
import { PDF, startMockOData, TRADE_BASE } from '../mock/odata-server.cjs';

const T = { timeout: 15_000 };

const CALL = {
	method: 'GET',
	path: 'test/echo',
	queryParameters: {},
	body: '',
	responseFormat: 'auto',
	binaryPropertyName: 'data',
};

async function start(t: TestContext): Promise<MockOData> {
	const mock = await startMockOData();
	t.after(() => mock.close());
	return mock;
}

function context(mock: MockOData, parameters: IDataObject = {}): ActionContext {
	const oneCODataApi = { baseUrl: `${mock.url}${TRADE_BASE}`, username: 'n8n', password: 'secret' };
	return createActionContext({
		parameters: { ...CALL, ...parameters },
		credentials: { oneCODataApi },
	}).ctx;
}

function failsWith(code: string, message: RegExp) {
	return (error: unknown) => {
		assert.ok(error instanceof OneCError, `expected a OneCError, got ${String(error)}`);
		assert.equal(error.code, code);
		assert.match(error.message, message);
		return true;
	};
}

test('a JSON answer is parsed, after sending the method, query and JSON body', T, async (t) => {
	const ctx = context(await start(t), {
		method: 'POST',
		queryParameters: {
			parameters: [
				{ name: 'page', value: 2 },
				{ name: 'q', value: 'чай & кофе' },
			],
		},
		body: '{"Номер":"A-1","n":2}',
	});
	assert.deepEqual(await runHttpService(ctx, 'call'), [
		{
			json: {
				method: 'POST',
				path: '/trade/hs/test/echo',
				query: { page: '2', q: 'чай & кофе' },
				body: { Номер: 'A-1', n: 2 },
			},
		},
	]);
});

test(
	'JSON from the service keeps every key and value but __proto__, constructor and prototype',
	T,
	async (t) => {
		const mock = await start(t);
		const sent = {
			balances: { 'ion@shop.md': 120.5, 'ana@shop.md': 80 },
			order: { id: '00000000-0000-0000-0000-000000000000', shippedAt: '0001-01-01T00:00:00' },
			'odata.count': 2,
		};
		const ctx = context(mock, { method: 'POST', body: JSON.stringify(sent) });
		const [echo] = await runHttpService(ctx, 'call');
		assert.deepEqual(echo.json.body, sent);

		const body = '{"__proto__":{"polluted":true},"rows":[{"constructor":1,"a@b":2}],"prototype":3}';
		mock.set({ failNext: { status: 200, body, headers: { 'Content-Type': 'application/json' } } });
		assert.deepEqual(await runHttpService(context(mock), 'call'), [
			{ json: { rows: [{ 'a@b': 2 }] } },
		]);
		assert.equal(({} as Record<string, unknown>).polluted, undefined);
	},
);

test('the Text format and a text/plain answer give the text as data', T, async (t) => {
	const mock = await start(t);
	const [asText] = await runHttpService(context(mock, { responseFormat: 'text' }), 'call');
	assert.equal(JSON.parse(String(asText.json.data)).method, 'GET');
	mock.set({ failNext: { status: 200, body: 'Готово' } });
	assert.deepEqual(await runHttpService(context(mock), 'call'), [{ json: { data: 'Готово' } }]);
});

test('the JSON and File formats override the content type', T, async (t) => {
	const mock = await start(t);
	mock.set({ failNext: { status: 200, body: '[1,2]' } });
	const asJson = await runHttpService(context(mock, { responseFormat: 'json' }), 'call');
	assert.deepEqual(asJson, [{ json: { data: [1, 2] } }]);
	const [asFile] = await runHttpService(context(mock, { responseFormat: 'binary' }), 'call');
	assert.equal(asFile.binary?.data.fileName, 'response.json');
	assert.equal(asFile.binary?.data.mimeType, 'application/json');
});

test('a PDF answer becomes a file in the chosen binary field', T, async (t) => {
	const ctx = context(await start(t), { path: 'test/invoice.pdf', binaryPropertyName: 'invoice' });
	const [item, ...rest] = await runHttpService(ctx, 'call');
	assert.deepEqual(rest, []);
	assert.deepEqual(item.json, {});
	const file = item.binary?.invoice;
	assert.equal(file?.fileName, 'invoice.pdf');
	assert.equal(file?.mimeType, 'application/pdf');
	assert.ok(
		PDF.some((byte) => byte > 0x7f),
		'the mock PDF is not plain text',
	);
	assert.ok(Buffer.from(file?.data ?? '', 'base64').equals(PDF), 'the bytes arrive unchanged');
});

test(
	'Autodetect gives a file for an attachment and for any type that is not JSON, text or XML',
	T,
	async (t) => {
		const mock = await start(t);
		const xlsx = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
		const attachment = (name: string) => `attachment; filename="${name}"`;
		const files: Array<[Record<string, string>, string, string]> = [
			[
				{ 'Content-Type': xlsx, 'Content-Disposition': attachment('report.xlsx') },
				'PK',
				'report.xlsx',
			],
			[{ 'Content-Type': 'application/zip' }, 'PK', 'response.zip'],
			[
				{ 'Content-Type': 'text/csv', 'Content-Disposition': attachment('stock.csv') },
				'a;b',
				'stock.csv',
			],
			[
				{ 'Content-Type': 'application/json', 'Content-Disposition': attachment('order.json') },
				'{"a":1}',
				'order.json',
			],
		];
		for (const [headers, body, fileName] of files) {
			mock.set({ failNext: { status: 200, body, headers } });
			const [item] = await runHttpService(context(mock), 'call');
			assert.deepEqual(item.json, {}, fileName);
			assert.equal(item.binary?.data.fileName, fileName);
			assert.equal(item.binary?.data.mimeType, headers['Content-Type']);
		}
		for (const type of ['application/xml', 'application/atom+xml', 'text/html', '']) {
			mock.set({ failNext: { status: 200, body: '<a/>', headers: { 'Content-Type': type } } });
			const answer = await runHttpService(context(mock), 'call');
			assert.deepEqual(answer, [{ json: { data: '<a/>' } }], type);
		}
	},
);

test('Autodetect reads JSON that a handler sent with no content type, or as text', T, async (t) => {
	const mock = await start(t);
	const plain = await runHttpService(context(mock, { path: 'test/plain' }), 'call');
	assert.deepEqual(plain, [{ json: { ok: true, name: 'Șurub «пример»' } }]);
	// 1C's own example sends JSON as text/html; some handlers put a byte order mark first.
	const headers = { 'Content-Type': 'text/html' };
	mock.set({ failNext: { status: 200, body: '\uFEFF[{"n":1}]', headers } });
	assert.deepEqual(await runHttpService(context(mock), 'call'), [{ json: { data: [{ n: 1 }] } }]);
	// Text that only happens to be a JSON value stays text, and so does everything in the Text format.
	for (const body of ['12', '"ok"', 'null', '{broken', '\uFEFFГотово']) {
		mock.set({ failNext: { status: 200, body } });
		const data = body.replace('\uFEFF', '');
		assert.deepEqual(await runHttpService(context(mock), 'call'), [{ json: { data } }]);
	}
	const asText = context(mock, { path: 'test/plain', responseFormat: 'text' });
	const [{ json }] = await runHttpService(asText, 'call');
	assert.equal(json.data, '{"ok": true, "name": "Șurub «пример»"}');
});

test('Autodetect reads the attachment disposition in any letter case', T, async (t) => {
	const mock = await start(t);
	const headers = {
		'Content-Type': 'text/csv',
		'Content-Disposition': 'Attachment; filename=a.csv',
	};
	mock.set({ failNext: { status: 200, body: 'a;b', headers } });
	const [item] = await runHttpService(context(mock), 'call');
	assert.equal(item.binary?.data.fileName, 'a.csv');
});

test(
	'a file name keeps only safe characters of Content-Disposition, or falls back',
	T,
	async (t) => {
		const mock = await start(t);
		const cases: Array<[Record<string, string>, string]> = [
			[{ 'Content-Disposition': 'attachment; filename="../../etc/passwd"' }, 'response.pdf'],
			[
				{ 'Content-Disposition': 'attachment; filename="dir\\sub/report 1.pdf"' },
				'dirsubreport1.pdf',
			],
			[{ 'Content-Type': 'image/svg+xml' }, 'response.svg'],
			[
				{
					'Content-Type': 'application/octet-stream',
					'Content-Disposition': 'inline; filename=.env',
				},
				'response.bin',
			],
		];
		for (const [headers, fileName] of cases) {
			mock.set({
				failNext: {
					status: 200,
					body: '%PDF-1.4',
					headers: { 'Content-Type': 'application/pdf', ...headers },
				},
			});
			const [item] = await runHttpService(context(mock), 'call');
			assert.equal(item.binary?.data.fileName, fileName);
			assert.equal(item.binary?.data.directory, undefined);
		}
	},
);

test(
	'a 4xx of the service names its status; only an empty 404 says there is no service',
	T,
	async (t) => {
		const mock = await start(t);
		const answers: Array<[number, string, string]> = [
			[404, 'NOT_PUBLISHED', '{"error":"Order 123 not found"}'],
			[409, 'CONFLICT', 'Order already paid'],
			[422, 'BAD_QUERY', 'Quantity must be positive'],
		];
		for (const [status, code, body] of answers) {
			mock.set({ failNext: { status, body } });
			await assert.rejects(runHttpService(context(mock), 'call'), (error: unknown) => {
				failsWith(code, new RegExp(`^The HTTP service answered ${status}\\.$`))(error);
				assert.equal((error as OneCError).oneCMessage, body);
				return true;
			});
		}
		await assert.rejects(
			runHttpService(context(mock, { path: 'test/missing' }), 'call'),
			failsWith('NOT_PUBLISHED', /^No HTTP service at this path\./),
		);
		mock.set({ failNext: { status: 406, body: 'No free session' } });
		await assert.rejects(runHttpService(context(mock), 'call'), failsWith('BUSY', /^1C is busy/));
	},
);

test(
	"1C's own text for a failed handler and for a missing right comes without the byte order mark",
	T,
	async (t) => {
		const mock = await start(t);
		const failed = runHttpService(context(mock, { method: 'POST', path: 'setup/run' }), 'call');
		await assert.rejects(failed, (error: unknown) => {
			failsWith('SERVER_ERROR', /^1C reported an internal error\.$/)(error);
			const text =
				'{ОбщийМодуль.НастройкаБазы.Модуль(35)}: Ошибка при вызове метода контекста (Записать)';
			assert.equal((error as OneCError).oneCMessage, text);
			return true;
		});
		const oneCODataApi = {
			baseUrl: `${mock.url}${TRADE_BASE}`,
			username: 'reader',
			password: 'secret',
		};
		const reader = createActionContext({
			parameters: { ...CALL, method: 'POST' },
			credentials: { oneCODataApi },
		});
		await assert.rejects(runHttpService(reader.ctx, 'call'), (error: unknown) => {
			failsWith('ACCESS_DENIED', /^The 1C user has no right to this data\.$/)(error);
			const text = 'Недостаточно прав для использования ресурса с данным HTTP методом';
			assert.equal((error as OneCError).oneCMessage, text);
			return true;
		});
	},
);

test('a 401, 403, 429 or 5xx of the service keeps its usual message', T, async (t) => {
	const mock = await start(t);
	const answers: Array<[number, keyof typeof MESSAGES]> = [
		[401, 'AUTH_FAILED'],
		[403, 'ACCESS_DENIED'],
		[429, 'RATE_LIMITED'],
		[500, 'SERVER_ERROR'],
	];
	for (const [status, code] of answers) {
		mock.set({ failNext: { status, body: 'Handler text' } });
		await assert.rejects(runHttpService(context(mock), 'call'), (error: unknown) => {
			assert.ok(error instanceof OneCError);
			assert.equal(error.code, code);
			assert.equal(error.message, MESSAGES[code], String(status));
			return true;
		});
	}
});

test(
	'a path that leaves the service or breaks the segment rule is refused before any request',
	T,
	async (t) => {
		const mock = await start(t);
		const paths = [
			'../x',
			'test/../../x',
			'test/./echo',
			'/test/echo',
			'test//echo',
			'%2e%2e/x',
			'test\\..\\x',
			'test/echo?x=1',
			'test/echo#top',
			'',
		];
		for (const path of paths) {
			await assert.rejects(
				runHttpService(context(mock, { path }), 'call'),
				failsWith('INVALID_INPUT', /^Enter the path after \/hs\//),
				path,
			);
		}
		assert.equal(mock.log.length, 0);
	},
);

test('a write that got no answer may have been done, a read may just be repeated', T, async (t) => {
	const mock = await start(t);
	const unknown = /It is not known whether 1C did this\. Check in 1C before you run it again\.$/;
	for (const method of ['POST', 'GET']) {
		mock.set({ failNext: { status: 504, times: 9 } });
		const error: unknown = await runHttpService(context(mock, { method }), 'call').catch(
			(reason: unknown) => reason,
		);
		assert.equal(unknown.test((error as Error).message), method === 'POST');
	}
});

test('a query parameter name outside the rule is refused before any request', T, async (t) => {
	const mock = await start(t);
	for (const name of ['a b', 'x&y', 'a=b', '', 'n'.repeat(65)]) {
		const queryParameters = { parameters: [{ name, value: '1' }] };
		await assert.rejects(
			runHttpService(context(mock, { queryParameters }), 'call'),
			failsWith('INVALID_INPUT', /query parameter name/),
			name,
		);
	}
	assert.equal(mock.log.length, 0);
});
