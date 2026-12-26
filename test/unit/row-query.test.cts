import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { test } from 'node:test';
import { OneCError } from '../../nodes/shared/odata/errors';
import { entityTypeOf } from '../../nodes/shared/odata/metadata';
import { fieldPath, resolveFilters } from '../../nodes/shared/odata/path';
import type { RowQuery } from '../../nodes/shared/rowQuery';
import { keysByRows } from '../../nodes/shared/rowQuery';
import { createActionContext } from '../helpers/action-context.cjs';
import type { ExtensionSettings } from '../mock/extension-server.cjs';
import { startMockExtension } from '../mock/extension-server.cjs';
import { IDS, TRADE_BASE } from '../mock/odata-server.cjs';

const T = { timeout: 15_000 };
const ORDER = 'Document_ЗаказКлиента';
const ITEMS = 'Catalog_Номенклатура';
const FROM = 'SELECT T.Ref AS Ref FROM Document.ЗаказКлиента AS T WHERE ';
const ROWS = 'SELECT R.Ref FROM Document.ЗаказКлиента.Товары AS R WHERE ';

type Filter = [field: string, operator: string, value?: unknown];
type Sort = Array<[name: string, direction: 'asc' | 'desc']>;

async function setup(t: TestContext, settings: ExtensionSettings = {}, toolMode = false) {
	const table = { columns: ['Ref_Key', 'Ref_Name'], rows: [[IDS.orderDraft, 'Заказ 1']] };
	const mock = await startMockExtension({ version: '1.2.0', safeMode: false, table, ...settings });
	t.after(() => mock.close());
	const { ctx } = createActionContext({
		credentials: {
			oneCODataApi: { baseUrl: `${mock.url}${TRADE_BASE}`, username: 'n8n', password: 'secret' },
		},
		toolMode,
		timezone: 'Europe/Chisinau',
	});
	const model = await ctx.model();
	const run = async (
		filters: Filter[],
		{
			sort = [],
			set = ORDER,
			...more
		}: Partial<Omit<RowQuery, 'sort'>> & { sort?: Sort; set?: string } = {},
	) => {
		const types = new Map(entityTypeOf(model, set).properties.map((p) => [p.name, p.type]));
		const given = filters.map(([field, operator, value]) => ({ field, operator, value }));
		const { rows, onTables } = await resolveFilters(ctx, model, set, types, given);
		assert.equal(onTables, true);
		const paths = sort.map(async ([name, direction]) => ({
			path: await fieldPath(ctx, model, set, types, name, 'Sort'),
			direction,
		}));
		return await keysByRows(ctx, model, set, rows, {
			combine: 'and',
			sort: await Promise.all(paths),
			includeDeleted: true,
			includeFolders: true,
			limit: 50,
			skip: 0,
			...more,
		});
	};
	const queries = () =>
		mock.log
			.filter(({ action }) => action === 'query')
			.map(
				({ body }) =>
					JSON.parse(body.toString()) as { text: string; parameters: object[]; limit: number },
			);
	return { mock, run, queries };
}

const fails = (code: string, message: RegExp) => (error: unknown) => {
	assert.ok(error instanceof OneCError, String(error));
	assert.equal(error.code, code);
	assert.match(error.message, message);
	return true;
};

test('conditions on one table mean the same row, and values go in as parameters', T, async (t) => {
	const { run, queries } = await setup(t);
	const found = await run(
		[
			['Товары.Номенклатура', 'eq', 'Смартфон Samsung Galaxy A15'],
			['Date', 'ge', '2026-11-01T10:00:00Z'],
			['Товары.Количество', 'gt', '1.5'],
		],
		{
			sort: [
				['Date', 'desc'],
				['Контрагент.Description', 'asc'],
			],
			includeDeleted: false,
		},
	);
	assert.deepEqual(found, { keys: [IDS.orderDraft], more: false });
	assert.deepEqual(queries(), [
		{
			text: `${FROM}(T.Date >= &P1 AND T.Ref IN (${ROWS}R.Номенклатура = &P0 AND R.Количество > &P2)) AND T.DeletionMark = FALSE ORDER BY T.Date DESC, T.Контрагент.Description ASC, T.Ref`,
			parameters: [
				{ name: 'P0', type: ITEMS, value: IDS.samsung },
				{ name: 'P1', type: 'date', value: '2026-11-01T12:00:00' },
				{ name: 'P2', type: 'number', value: 1.5 },
			],
			limit: 50,
		},
	]);
});

test(
	'with Any Filter each condition stands alone, and the marks and the search do not',
	T,
	async (t) => {
		const { run, queries } = await setup(t);
		await run(
			[
				['Товары.Номенклатура.Артикул', 'contains', "50%  [x' OR"],
				['Товары.Цена', 'eq', 0],
				['Posted', 'eq', 'true'],
			],
			{ combine: 'or', includeDeleted: false, search: { text: 'ЗК 0001', fields: ['Number'] } },
		);
		const [{ text, parameters }] = queries();
		assert.equal(
			text,
			`${FROM}(T.Ref IN (${ROWS}R.Номенклатура.Артикул LIKE &P0) OR T.Ref IN (${ROWS}R.Цена = &P1) OR T.Posted = &P2) AND (T.Number LIKE &P3) AND (T.Number LIKE &P4) AND T.DeletionMark = FALSE ORDER BY T.Ref`,
		);
		assert.deepEqual(
			parameters.map((parameter) => Object.values(parameter).slice(1)),
			[
				['text', "%50[%]  [[]x' OR%"],
				['number', 0],
				['boolean', true],
				['text', '%ЗК%'],
				['text', '%0001%'],
			],
		);
	},
);

test(
	'links of several kinds, lists of values and empty fields in the words of the query',
	T,
	async (t) => {
		const { run, queries } = await setup(t);
		const cases: Array<[Filter, string]> = [
			[
				['ДокументОснование.Контрагент', 'eq', 'Alfa-Trade SRL'],
				'CAST(T.ДокументОснование AS Document.ЗаказКлиента).Контрагент = &P0',
			],
			[
				['ДокументОснование.ДокументОснование', 'empty'],
				'(CAST(T.ДокументОснование AS Document.ЗаказКлиента).ДокументОснование = UNDEFINED OR CAST(T.ДокументОснование AS Document.ЗаказКлиента).ДокументОснование IS NULL)',
			],
			[
				['ДокументОснование.ДокументОснование', 'eq', 'ЗК00-000001'],
				'CAST(T.ДокументОснование AS Document.ЗаказКлиента).ДокументОснование = &P0',
			],
			[
				['Товары.Номенклатура.ВидНоменклатуры', 'eq', 'услуга'],
				`T.Ref IN (${ROWS}R.Номенклатура.ВидНоменклатуры IN (VALUE(Enum.ТипыНоменклатуры.Услуга)))`,
			],
			[
				['Товары.Номенклатура.ВидНоменклатуры', 'empty'],
				`T.Ref IN (${ROWS}(R.Номенклатура.ВидНоменклатуры NOT IN (VALUE(Enum.ТипыНоменклатуры.Товар), VALUE(Enum.ТипыНоменклатуры.Услуга), VALUE(Enum.ТипыНоменклатуры.Работа)) OR R.Номенклатура.ВидНоменклатуры IS NULL))`,
			],
			[
				['Товары.Номенклатура.Артикул', 'empty'],
				`T.Ref IN (${ROWS}(NOT R.Номенклатура.Артикул LIKE &P0 OR R.Номенклатура.Артикул IS NULL))`,
			],
			[['Товары.Количество', 'empty'], `T.Ref IN (${ROWS}R.Количество = &P0)`],
			[['Товары.Номенклатура', 'notEmpty'], `T.Ref IN (${ROWS}R.Номенклатура <> &P0)`],
		];
		for (const [row, condition] of cases) {
			await run([row]);
			assert.equal(queries().slice(-1)[0].text, `${FROM}(${condition}) ORDER BY T.Ref`);
		}
		assert.deepEqual(queries()[2].parameters, [{ name: 'P0', type: ORDER, value: IDS.orderDraft }]);
	},
);

test('keys keep their order, start after Skip and end at 1000', T, async (t) => {
	const keys = Array.from({ length: 1001 }, (_, i) => `key-${i}`);
	const table = { columns: ['Ref_Key', 'Ref_Name'], rows: keys.map((key) => [key, '']) };
	const { run, queries } = await setup(t, { table });
	const row: Filter = ['Товары.Количество', 'gt', 0];
	assert.deepEqual(await run([row], { limit: 2, skip: 3 }), {
		keys: ['key-3', 'key-4'],
		more: true,
	});
	assert.equal(queries()[0].limit, 5);
	const { keys: most, more } = await run([row], { limit: 1000 });
	assert.deepEqual([most.length, more], [1000, true]);
	// Return All must not leave any out without saying so.
	await assert.rejects(
		run([row], { limit: 100_000 }),
		fails('INVALID_INPUT', /^More than 1000 records match\. .* Run Query\.$/),
	);
	await assert.rejects(
		run([row], { sort: [['Товары.Цена', 'asc']] }),
		fails('INVALID_INPUT', /cannot be sorted by a column of Товары/),
	);
});

test('a user with only some of the records gets those, and an agent never more', T, async (t) => {
	const { mock, run, queries } = await setup(t);
	const row: Filter = ['Товары.Количество', 'gt', 0];
	mock.refuseNext(403, 'access_denied', 'The 1C user has no right to this data.');
	assert.deepEqual(await run([row]), { keys: [IDS.orderDraft], more: false, partly: true });
	assert.deepEqual(
		queries().map(({ text }) => text.startsWith('SELECT ALLOWED T.Ref')),
		[false, true],
	);
	const agent = await setup(t, {}, true);
	assert.deepEqual(await agent.run([row]), { keys: [IDS.orderDraft], more: false });
	assert.ok(agent.queries()[0].text.startsWith('SELECT ALLOWED T.Ref'));
});

test('without the extension the error says what needs it', T, async (t) => {
	const { run } = await setup(t, { service: 'missing' });
	await assert.rejects(
		run([['Товары.Количество', 'gt', 0]]),
		fails('CONFIGURATION', /^A condition on the rows of a table needs the 1C extension\. https:/),
	);
	await assert.rejects(
		run([[`ДокументОснование.${ORDER}.Контрагент`, 'eq', IDS.alfaTrade]]),
		fails('CONFIGURATION', /^This condition needs the 1C extension\. https:/),
	);
});
