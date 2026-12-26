import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { test } from 'node:test';
import type { IExecuteFunctions, IHttpRequestOptions } from 'n8n-workflow';
import { MAX_LIMIT, MAX_PAGE_SIZE, MAX_TOTAL_ROWS, PAGE_SIZE } from '../../nodes/shared/constants';
import { OneCError } from '../../nodes/shared/odata/errors';
import { fetchList, fetchRows } from '../../nodes/shared/odata/paging';
import { entityPath } from '../../nodes/shared/odata/url';
import { createActionContext } from '../helpers/action-context.cjs';
import type { MockOData } from '../mock/odata-server.cjs';
import { startMockOData, TRADE_BASE } from '../mock/odata-server.cjs';

const SET = 'Catalog_Контрагенты';
const BY_NAME: Array<[string, string]> = [
	['$select', 'Ref_Key,Description'],
	['$orderby', 'Description asc,Ref_Key asc'],
];

function clientOf(url: string) {
	const { ctx, fn } = createActionContext({
		credentials: {
			oneCODataApi: { baseUrl: `${url}${TRADE_BASE}`, username: 'n8n', password: 'secret' },
		},
	});
	return { client: ctx.client, fn };
}

/** A client whose requests go through `answer`, which may call `send` to pass them on to the mock. */
function client(
	url: string,
	answer: (query: URLSearchParams, path: string, send: () => Promise<unknown>) => unknown,
) {
	const { client, fn } = clientOf(url);
	const send = fn.helpers.httpRequestWithAuthentication;
	fn.helpers.httpRequestWithAuthentication = async function (
		this: IExecuteFunctions,
		name: string,
		options: IHttpRequestOptions,
	) {
		const { searchParams, pathname } = new URL(options.url);
		const pass = async () => (await send.call(this, name, options)) as unknown;
		const given = await answer(searchParams, pathname, pass);
		if (typeof given !== 'string') return given;
		const headers = { 'content-type': given.startsWith('{') ? 'application/json' : 'text/plain' };
		return { statusCode: 200, headers, body: Buffer.from(given) };
	} as typeof send;
	return client;
}

const rowsOf = (count: number, from = 0, more: object = {}) =>
	JSON.stringify({
		value: Array.from({ length: count }, (_, i) => ({ Ref_Key: `key ${from + i}`, ...more })),
	});

const fails = (code: string, text: RegExp) => (error: unknown) => {
	assert.ok(error instanceof OneCError, String(error));
	assert.equal(error.code, code, error.message);
	assert.match(error.message, text);
	return true;
};

const isKeys = (query: URLSearchParams) => query.get('$select') === 'Ref_Key';

/** 700 more clients, C 1000 to C 1699, so that a list takes two pages. */
async function manyClients(t: TestContext) {
	const mock = await startMockOData();
	t.after(() => mock.close());
	mock.state.rows.set(SET, []);
	for (let i = 1000; i < 1700; i++) mock.addRow(SET, { Description: `C ${i}` });
	return mock;
}

function rename(mock: MockOData, from: string, to: string): void {
	const row = mock.state.rows.get(SET)?.find(({ Description }) => Description === from);
	assert.ok(row, from);
	row.Description = to;
}

test('fetchRows pages with $top and $skip, stops at max and on a short page', async (t) => {
	const mock = await startMockOData();
	t.after(() => mock.close());
	const seeded = mock.state.rows.get(SET)?.length ?? 0;
	for (let i = 0; i < PAGE_SIZE + 20 - seeded; i++)
		mock.addRow(SET, { Description: `Client ${i}` });
	const { ctx } = createActionContext({
		credentials: {
			oneCODataApi: { baseUrl: `${mock.url}${TRADE_BASE}`, username: 'n8n', password: 'secret' },
		},
	});
	const query: Array<[string, string]> = [
		['$orderby', 'Ref_Key asc'],
		['$select', 'Ref_Key'],
	];
	const pages = () =>
		mock.log
			.filter((r) => r.path.endsWith(SET))
			.map((r) => r.params.filter(([k]) => k === '$top' || k === '$skip'));

	const all = await fetchRows(ctx.client, entityPath(SET), query, 10_000);
	assert.equal(all.length, PAGE_SIZE + 20);
	assert.equal(new Set(all.map((r) => r.Ref_Key)).size, all.length);
	assert.deepEqual(pages(), [
		[
			['$top', String(PAGE_SIZE)],
			['$skip', '0'],
		],
		[
			['$top', String(MAX_PAGE_SIZE)],
			['$skip', String(PAGE_SIZE)],
		],
	]);

	// What a Limit can ask for comes in one answer, which no change in 1C can disturb.
	mock.log.length = 0;
	const capped = await fetchRows(ctx.client, entityPath(SET), query, PAGE_SIZE + 1);
	assert.equal(capped.length, PAGE_SIZE + 1);
	assert.deepEqual(pages(), [
		[
			['$top', String(PAGE_SIZE + 1)],
			['$skip', '0'],
		],
	]);
});

test('an answer over the size limit is asked for again in halves', async () => {
	const tops: string[] = [];
	const small = client('http://127.0.0.1:1', (query) => {
		const top = Number(query.get('$top'));
		tops.push(`${top}@${query.get('$skip')}`);
		if (top > 200) throw Object.assign(new Error('too large'), { code: 'ERR_RESPONSE_TOO_LARGE' });
		const skip = Number(query.get('$skip'));
		return rowsOf(Math.min(top, 300 - skip), skip);
	});
	const rows = await fetchRows(small, 'Catalog_X', [], 400);
	assert.equal(new Set(rows.map((row) => row.Ref_Key)).size, 300);
	assert.deepEqual(tops.slice(0, 3), ['400@0', '200@0', '200@200']);

	const never = client('http://127.0.0.1:1', () => {
		throw Object.assign(new Error('too large'), { code: 'ERR_RESPONSE_TOO_LARGE' });
	});
	await assert.rejects(fetchRows(never, 'X', [], 4), fails('RESPONSE_TOO_LARGE', /larger than/));
});

test('a list over 200 MB stops with advice before it fills the memory of n8n', async () => {
	const text = 'x'.repeat(200_000);
	const pages = client('http://127.0.0.1:1', (query) => {
		const top = Number(query.get('$top'));
		if (top > 80) throw Object.assign(new Error('too large'), { code: 'ERR_RESPONSE_TOO_LARGE' });
		return rowsOf(top, Number(query.get('$skip')), { text });
	});
	await assert.rejects(
		fetchRows(pages, 'Catalog_X', [], 5000),
		fails('RESPONSE_TOO_LARGE', /larger than 200 MB.*Choose only the fields you need/),
	);
});

test('a record that is renamed between two pages is neither lost nor given twice', async (t) => {
	const mock = await manyClients(t);
	let keysRead = 0;
	const busy = client(mock.url, async (query, _path, send) => {
		const answer = await send();
		if (isKeys(query)) {
			keysRead++;
			// Once the places are known, the last client comes first, one that was read goes last, and one is new.
			if (keysRead === 1) {
				rename(mock, 'C 1699', 'A');
				rename(mock, 'C 1003', 'Z');
				mock.addRow(SET, { Description: 'B' });
			}
		}
		return answer;
	});
	const rows = await fetchList(busy, entityPath(SET), BY_NAME, ['Ref_Key'], MAX_TOTAL_ROWS + 1);
	const keys = rows.map((row) => row.Ref_Key);
	const stored = mock.state.rows.get(SET) ?? [];
	assert.equal(new Set(keys).size, keys.length);
	assert.deepEqual(new Set(keys), new Set(stored.map((row) => row.Ref_Key)));
	assert.equal(rows[0].Description, 'A');
	assert.equal(keysRead, 2);
});

test('a list that nobody changes takes one request more than its pages', async (t) => {
	const mock = await manyClients(t);
	const { client } = clientOf(mock.url);
	const rows = await fetchList(client, entityPath(SET), BY_NAME, ['Ref_Key'], MAX_TOTAL_ROWS + 1);
	assert.equal(new Set(rows.map((row) => row.Ref_Key)).size, 700);
	assert.equal(mock.log.length, 3);

	mock.log.length = 0;
	const limited = await fetchList(client, entityPath(SET), BY_NAME, ['Ref_Key'], MAX_LIMIT);
	assert.equal(limited.length, 700);
	assert.equal(mock.log.length, 1);
});

test('keys too large for one answer come in parts, and none is lost between two', async (t) => {
	// So many records leave the list between the first part and the second.
	for (const [gone, expected] of [
		[20, ['1200@0', '600@0', '600@500']],
		[150, ['1200@0', '600@0', '600@500', '600@0']],
	] as const) {
		const mock = await manyClients(t);
		const rowsNow = () => mock.state.rows.get(SET) ?? [];
		const parts: string[] = [];
		const heavy = client(mock.url, async (query, _path, send) => {
			if (isKeys(query)) {
				parts.push(`${query.get('$top')}@${query.get('$skip')}`);
				if (Number(query.get('$top')) > 600)
					throw Object.assign(new Error('too large'), { code: 'ERR_RESPONSE_TOO_LARGE' });
				if (parts.length === 3) rowsNow().splice(10, gone);
			}
			return await send();
		});
		const rows = await fetchList(heavy, entityPath(SET), BY_NAME, ['Ref_Key'], 1200);
		assert.deepEqual(parts, expected);
		const keys = rows.map((row) => row.Ref_Key);
		assert.equal(new Set(keys).size, keys.length);
		assert.ok(rowsNow().every((row) => keys.includes(row.Ref_Key)));
	}
});

test('a record that no page can catch is an error, not a shorter list', async (t) => {
	const mock = await manyClients(t);
	let name = 'C 1699';
	const restless = client(mock.url, async (query, _path, send) => {
		if (query.get('$skip') !== '0' || isKeys(query)) {
			const next = isKeys(query) ? 'Z' : 'A';
			rename(mock, name, next);
			name = next;
		}
		return await send();
	});
	await assert.rejects(
		fetchList(restless, entityPath(SET), BY_NAME, ['Ref_Key'], MAX_TOTAL_ROWS + 1),
		fails('CONFLICT', /kept changing in 1C.*Run the node again/),
	);
});

test('too many rows are refused at once, with their number', async () => {
	const asked: string[] = [];
	const large = client('http://127.0.0.1:1', (query, path) => {
		asked.push(path.split('/').pop() ?? '');
		if (path.endsWith('/$count')) return '\uFEFF106425';
		return rowsOf(Number(query.get('$top')));
	});
	const query: Array<[string, string]> = [['$filter', 'Posted eq true']];
	await assert.rejects(
		fetchList(large, 'Document_X', query, ['Ref_Key'], MAX_TOTAL_ROWS + 1),
		fails('INVALID_INPUT', /^106425 rows match, more than the 100000 .*Add a filter/),
	);
	assert.deepEqual(asked, ['Document_X', 'Document_X', '$count']);
});

test('fetchRows refuses an answer without a value array and stops when cancelled', async (t) => {
	const mock = await startMockOData();
	t.after(() => mock.close());
	const credentials = {
		oneCODataApi: { baseUrl: `${mock.url}${TRADE_BASE}`, username: 'n8n', password: 'secret' },
	};
	const { ctx } = createActionContext({ credentials });
	mock.set({ failNext: { status: 200, body: { value: 'no rows' } } });
	await assert.rejects(
		fetchRows(ctx.client, entityPath(SET), [['$orderby', 'Ref_Key asc']], 10),
		(err: unknown) => err instanceof OneCError && err.code === 'BAD_RESPONSE',
	);

	const controller = new AbortController();
	controller.abort();
	const cancelled = createActionContext({ credentials, abortSignal: controller.signal });
	mock.log.length = 0;
	await assert.rejects(
		fetchRows(cancelled.ctx.client, entityPath(SET), [['$orderby', 'Ref_Key asc']], 10),
		(err: unknown) => err instanceof OneCError && err.code === 'CANCELLED',
	);
	assert.equal(mock.log.length, 0);
});
