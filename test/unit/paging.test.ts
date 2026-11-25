import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PAGE_SIZE } from '../../nodes/shared/constants';
import { OneCError } from '../../nodes/shared/odata/errors';
import { fetchRows } from '../../nodes/shared/odata/paging';
import { entityPath } from '../../nodes/shared/odata/url';
import { createActionContext } from '../helpers/action-context';
import { startMockOData, TRADE_BASE } from '../mock/odata-server';

const SET = 'Catalog_Контрагенты';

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
			['$top', String(PAGE_SIZE)],
			['$skip', String(PAGE_SIZE)],
		],
	]);

	mock.log.length = 0;
	const capped = await fetchRows(ctx.client, entityPath(SET), query, PAGE_SIZE + 1);
	assert.equal(capped.length, PAGE_SIZE + 1);
	assert.deepEqual(pages(), [
		[
			['$top', String(PAGE_SIZE)],
			['$skip', '0'],
		],
		[
			['$top', '1'],
			['$skip', String(PAGE_SIZE)],
		],
	]);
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
