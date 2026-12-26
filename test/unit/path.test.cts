import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import type { TestContext } from 'node:test';
import { test } from 'node:test';
import { OneCError } from '../../nodes/shared/odata/errors';
import { buildFilter } from '../../nodes/shared/odata/filter';
import {
	entityTypeOf,
	findFunction,
	functionFields,
	parseMetadata,
} from '../../nodes/shared/odata/metadata';
import { fieldPath, resolveFilters } from '../../nodes/shared/odata/path';
import type { FilterRow, ODataModel } from '../../nodes/shared/types';
import { createActionContext } from '../helpers/action-context.cjs';
import type { ExtensionSettings } from '../mock/extension-server.cjs';
import { startMockExtension } from '../mock/extension-server.cjs';
import { IDS, TRADE_BASE } from '../mock/odata-server.cjs';

const T = { timeout: 15_000 };
const ORDER = 'Document_ЗаказКлиента';
const CLIENT = 'Catalog_Контрагенты';
const ITEMS = 'Catalog_Номенклатура';
const STOCK = 'AccumulationRegister_ТоварыНаСкладах';
const LEDGER = 'AccountingRegister_Хозрасчетный';
const BASIS = `cast(ДокументОснование,'${ORDER}')`;

interface Setup {
	settings?: ExtensionSettings;
	toolMode?: boolean;
	set?: string;
	/** A virtual table of `set`, whose fields then are the first steps. */
	table?: string;
}

type Filter = [field: unknown, operator: string, value?: unknown, fixed?: boolean];

const fieldsOf = (model: ODataModel, set: string, table?: string) => {
	const found = table === undefined ? undefined : findFunction(model, set, table);
	const fields = found ? functionFields(model, found.fn) : entityTypeOf(model, set).properties;
	return new Map(fields.map(({ name, type }) => [name, type]));
};

async function setup(t: TestContext, { settings, toolMode, set = ORDER, table }: Setup = {}) {
	const mock = await startMockExtension({ version: '1.2.0', safeMode: false, ...settings });
	t.after(() => mock.close());
	const { ctx } = createActionContext({
		credentials: {
			oneCODataApi: { baseUrl: `${mock.url}${TRADE_BASE}`, username: 'n8n', password: 'secret' },
		},
		toolMode,
	});
	const model = await ctx.model();
	const types = fieldsOf(model, set, table);
	const path = async (name: string) => await fieldPath(ctx, model, set, types, name, name);
	const resolve = async (...rows: Filter[]) =>
		await resolveFilters(
			ctx,
			model,
			set,
			types,
			rows.map(([field, operator, value, fixed]) => ({ field, operator, value, fixed })),
		);
	const build = (rows: FilterRow[]) =>
		buildFilter(rows, { fields: types }, 'and', {
			toolMode: ctx.toolMode,
			timeZone: 'Europe/Chisinau',
			virtualTable: table !== undefined,
		});
	const filter = async (...rows: Filter[]) => {
		const { rows: resolved, onTables } = await resolve(...rows);
		assert.equal(onTables, false);
		return build(resolved);
	};
	return { mock, ctx, model, path, resolve, filter };
}

const fails = (code: string, message: RegExp) => (error: unknown) => {
	assert.ok(error instanceof OneCError, String(error));
	assert.equal(error.code, code);
	assert.match(error.message, message);
	return true;
};

test('a dotted name goes over links, a link of several kinds and one table', T, async (t) => {
	const { path } = await setup(t);
	const cases: Array<[string, string, string, string?, string?]> = [
		['Number', 'Number', ORDER],
		['Контрагент', 'Контрагент_Key', ORDER, CLIENT],
		['Контрагент_Key', 'Контрагент_Key', ORDER, CLIENT],
		['Ref_Key', 'Ref_Key', ORDER, ORDER],
		['Контрагент.КодФискальный', 'Контрагент/КодФискальный', CLIENT],
		['Контрагент_Key.Code', 'Контрагент/Code', CLIENT],
		['Товары.Количество', 'Количество', `${ORDER}_Товары`, undefined, 'Товары'],
		['Товары.Номенклатура', 'Номенклатура_Key', `${ORDER}_Товары`, ITEMS, 'Товары'],
		['Товары.Номенклатура.Parent.Code', 'Номенклатура/Parent/Code', ITEMS, undefined, 'Товары'],
		[`ДокументОснование.${ORDER}.Number`, `${BASIS}/Number`, ORDER],
		// The extension says that this link takes only orders.
		['ДокументОснование.Number', `${BASIS}/Number`, ORDER],
		['ДокументОснование.Контрагент.Code', `${BASIS}/Контрагент/Code`, CLIENT],
		[
			'ДокументОснование.ДокументОснование.Number',
			`cast(${BASIS}/ДокументОснование,'${ORDER}')/Number`,
			ORDER,
		],
	];
	for (const [name, odata, set, to, table] of cases) {
		const found = await path(name);
		assert.deepEqual(
			[found.odata, found.set, found.to, found.table],
			[odata, set, to, table],
			name,
		);
	}
	assert.equal((await path('ДокументОснование')).mixed, true);
	assert.equal((await path('Контрагент.КодФискальный')).type, 'Edm.String');
});

test('a virtual table has the links of the rows of its register', T, async (t) => {
	const stock = await setup(t, { set: STOCK, table: 'Balance' });
	const { odata, set, to } = await stock.path('Номенклатура.Parent');
	assert.deepEqual([odata, set, to], ['Номенклатура/Parent_Key', ITEMS, ITEMS]);
	await assert.rejects(stock.path('Recorder'), fails('NAME_NOT_FOUND', /has no field Recorder/));
	const ledger = await setup(t, { set: LEDGER, table: 'Balance' });
	assert.equal((await ledger.path('Account')).to, 'ChartOfAccounts_Хозрасчетный');
	assert.equal(
		(await ledger.path(`ExtDimension1.${ITEMS}.Code`)).odata,
		`cast(ExtDimension1,'${ITEMS}')/Code`,
	);
});

test('a dotted name that leads nowhere says at which step', T, async (t) => {
	const { path } = await setup(t);
	const cases: Array<[string, string, RegExp]> = [
		[
			'Контрагент.НетПоля',
			'NAME_NOT_FOUND',
			/^Контрагент\.НетПоля: Catalog_Контрагенты has no field НетПоля\. It has .*Code, Description, .*КодФискальный\.$/,
		],
		['Нет.Code', 'NAME_NOT_FOUND', /^Нет\.Code: Document_ЗаказКлиента has no field Нет\. It has/],
		['Комментарий.Code', 'NAME_NOT_FOUND', /Комментарий of Document_ЗаказКлиента is not a link/],
		['Товары', 'INVALID_INPUT', /Товары is a table\. Add one of its columns after a dot\.$/],
		[`ДокументОснование.${ORDER}`, 'INVALID_INPUT', /add a field of Document_ЗаказКлиента/],
		[`ДокументОснование.${ORDER}.Товары.Цена`, 'INVALID_INPUT', /only the tables of .* itself/],
		['Контрагент.', 'INVALID_INPUT', /not a valid 1C name/],
		["Number eq '1' or Number", 'INVALID_INPUT', /not a valid 1C name/],
	];
	for (const [name, code, message] of cases) await assert.rejects(path(name), fails(code, message));

	const plain = await setup(t, { settings: { service: 'missing' } });
	await assert.rejects(
		plain.path('ДокументОснование.Number'),
		fails(
			'INVALID_INPUT',
			/can link to several kinds of records\. Say which, such as ДокументОснование\.Catalog_Name\.Number\.$/,
		),
	);
	const agent = await setup(t, { toolMode: true });
	await assert.rejects(
		agent.path('Контрагент.НетПоля'),
		fails('NAME_NOT_FOUND', /has no field НетПоля\.$/),
	);
});

test('filters take dotted names, names of linked records and titles of values', T, async (t) => {
	const { filter } = await setup(t);
	const cases: Array<[Filter, string]> = [
		[['Number', 'eq', 'ЗК-1'], "(Number eq 'ЗК-1')"],
		// The picker of the form hands over an object.
		[[{ __rl: true, mode: 'list', value: 'Number' }, 'eq', 'ЗК-1'], "(Number eq 'ЗК-1')"],
		[['Контрагент', 'eq', 'Alfa-Trade SRL'], `(Контрагент_Key eq guid'${IDS.alfaTrade}')`],
		[['Контрагент', 'ne', '{"Code":"000000002"}'], `(Контрагент_Key ne guid'${IDS.popescu}')`],
		[['Ref_Key', 'eq', 'ЗК00-000001'], `(Ref_Key eq guid'${IDS.orderDraft}')`],
		[
			['Контрагент.КодФискальный', 'startsWith', '1003'],
			"(like(Контрагент/КодФискальный, '1003%'))",
		],
		[
			['ДокументОснование', 'eq', 'ЗК00-000001'],
			`(ДокументОснование eq cast(guid'${IDS.orderDraft}','${ORDER}'))`,
		],
		[[`ДокументОснование.${ORDER}.Number`, 'eq', 'x'], `(${BASIS}/Number eq 'x')`],
		[
			[`ДокументОснование.${ORDER}.Date`, 'ge', '2026-11-01'],
			`(${BASIS}/Date ge datetime'2026-11-01T00:00:00')`,
		],
	];
	for (const [row, expected] of cases) assert.equal(await filter(row), expected);

	const items = await setup(t, { set: ITEMS });
	// A folder is found only where a folder belongs.
	assert.equal(
		await items.filter(['Parent', 'eq', 'Телефоны'], ['ВидНоменклатуры', 'ne', 'услуга']),
		`(Parent_Key eq guid'${IDS.folderPhones}') and (ВидНоменклатуры ne 'Услуга')`,
	);
	await assert.rejects(
		items.filter(['ВидНоменклатуры', 'eq', 'Подарок']),
		fails('INVALID_INPUT', /Use Equals or Not Equals with one of them: Товар, Услуга, Работа\.$/),
	);
	await assert.rejects(
		filter(['Контрагент', 'contains', 'Alfa']),
		fails('INVALID_INPUT', /^Контрагент is a link to another record\. Use Equals/),
	);
	await assert.rejects(filter(['', 'eq', 'x']), fails('INVALID_INPUT', /Choose a field/));
});

test('Is Empty means what 1C stores for each kind of field', T, async (t) => {
	const { filter } = await setup(t);
	const key = "guid'00000000-0000-0000-0000-000000000000'";
	const cases: Array<[string, string, string]> = [
		['Контрагент', `Контрагент_Key eq ${key}`, `Контрагент_Key ne ${key}`],
		['Date', "Date eq datetime'0001-01-01T00:00:00'", "Date ne datetime'0001-01-01T00:00:00'"],
		['СуммаДокумента', 'СуммаДокумента eq 0', 'СуммаДокумента ne 0'],
		// 1C cannot compare a text of unlimited length with an empty one.
		['Комментарий', "not like(Комментарий, '%[^ ]%')", "like(Комментарий, '%[^ ]%')"],
		[
			'ДокументОснование',
			"ДокументОснование_Type eq 'StandardODATA.Undefined'",
			"ДокументОснование_Type ne 'StandardODATA.Undefined'",
		],
	];
	for (const [name, empty, filled] of cases) {
		assert.equal(await filter([name, 'empty']), `(${empty})`);
		assert.equal(await filter([name, 'eq', '']), `(${empty})`);
		assert.equal(await filter([name, 'notEmpty']), `(${filled})`);
	}
	await assert.rejects(filter(['Posted', 'empty']), fails('INVALID_INPUT', /never empty/));
	// OData finds no empty value of a list with eq '', and no error either.
	const items = await setup(t, { set: ITEMS });
	const every = (operator: string, join: string) =>
		`(${['Товар', 'Услуга', 'Работа'].map((one) => `ВидНоменклатуры ${operator} '${one}'`).join(join)})`;
	assert.equal(await items.filter(['ВидНоменклатуры', 'empty']), every('ne', ' and '));
	assert.equal(await items.filter(['ВидНоменклатуры', 'notEmpty']), every('eq', ' or '));
});

test('a field of a linked record is empty too when there is no such record', T, async (t) => {
	const { filter, resolve } = await setup(t);
	const none = "eq guid'00000000-0000-0000-0000-000000000000'";
	const code = 'Контрагент/КодФискальный';
	assert.equal(
		await filter(['Контрагент.КодФискальный', 'empty']),
		`((not like(${code}, '%[^ ]%')) or (Контрагент_Key ${none}))`,
	);
	assert.equal(await filter(['Контрагент.КодФискальный', 'notEmpty']), `(like(${code}, '%[^ ]%'))`);
	assert.equal(
		await filter([`ДокументОснование.${ORDER}.СуммаДокумента`, 'empty']),
		`((${BASIS}/СуммаДокумента eq 0) or (ДокументОснование_Type ne 'StandardODATA.${ORDER}'))`,
	);
	// A sum of 0 is a sum.
	assert.equal(
		await filter([`ДокументОснование.${ORDER}.СуммаДокумента`, 'eq', 0]),
		`(${BASIS}/СуммаДокумента eq 0)`,
	);
	const items = await setup(t, { set: ITEMS });
	assert.equal(
		await items.filter(['Parent.Parent.Артикул', 'empty']),
		`((not like(Parent/Parent/Артикул, '%[^ ]%')) or (Parent_Key ${none}) or (Parent/Parent_Key ${none}))`,
	);
	// 1C cannot compare a link that stands behind one of several kinds.
	const client = await resolve([`ДокументОснование.${ORDER}.Контрагент.КодФискальный`, 'empty']);
	assert.equal(client.onTables, true);
});

test('the currency of accounting totals leads to the currencies', async () => {
	const model = parseMetadata(readFileSync('test/fixtures/edmx/ut-shape.xml', 'utf8'));
	const { ctx } = createActionContext({
		credentials: { oneCODataApi: { baseUrl: 'http://127.0.0.1/x', username: 'a', password: 'b' } },
	});
	const types = new Map([
		['Валюта_Key', 'Edm.Guid'],
		['ВалютаBalanced_Key', 'Edm.Guid'],
	]);
	for (const name of ['Валюта', 'ВалютаBalanced']) {
		const found = await fieldPath(ctx, model, LEDGER, types, `${name}.Description`, name);
		assert.deepEqual([found.odata, found.set], [`${name}/Description`, 'Catalog_Валюты']);
	}
});

test('what OData cannot test is left to the query, or refused for a register', T, async (t) => {
	const { resolve } = await setup(t);
	const only: Filter[] = [
		['Товары.Количество', 'gt', 1],
		// Behind a link of several kinds 1C gives wrong answers or errors for these.
		[`ДокументОснование.${ORDER}.Контрагент`, 'eq', IDS.alfaTrade],
		[`ДокументОснование.${ORDER}.Number`, 'contains', '001'],
		[`ДокументОснование.${ORDER}.ДокументОснование`, 'empty'],
	];
	for (const row of only) assert.equal((await resolve(row)).onTables, true, String(row[0]));
	assert.equal((await resolve(['Number', 'contains', '001'])).onTables, false);

	const ledger = await setup(t, { set: LEDGER, table: 'Balance' });
	assert.equal(
		await ledger.filter([`ExtDimension1.${ITEMS}.Артикул`, 'eq', 'SM-A155F']),
		`(cast(ExtDimension1,'${ITEMS}')/Артикул eq 'SM-A155F')`,
	);
	const refused = fails('INVALID_INPUT', /OData cannot test this .* use Run Query\.$/);
	await assert.rejects(ledger.filter([`ExtDimension1.${ITEMS}.Parent`, 'eq', 'Телефоны']), refused);
	await assert.rejects(
		ledger.filter([`ExtDimension1.${ITEMS}.ВидНоменклатуры`, 'eq', 'Товар']),
		refused,
	);
	// Without the extension nobody says whether this is a text or a value of a list.
	const plain = await setup(t, { set: LEDGER, table: 'Balance', settings: { service: 'missing' } });
	await assert.rejects(
		plain.filter([`ExtDimension1.${ITEMS}.ВидНоменклатуры`, 'eq', 'x']),
		refused,
	);
	assert.ok(await plain.filter([`ExtDimension1.${ITEMS}.Description`, 'eq', 'x']));
});

test('an AI agent gets records by name, but no names and no objects', T, async (t) => {
	const { filter } = await setup(t, { toolMode: true });
	assert.equal(
		await filter(['Контрагент', 'eq', 'Alfa-Trade SRL']),
		`(Контрагент_Key eq guid'${IDS.alfaTrade}')`,
	);
	const cases: Array<[Filter, string, RegExp]> = [
		[
			['Контрагент', 'eq', 'Alfa'],
			'INVALID_INPUT',
			/^Контрагент: 1C has no record in Catalog_Контрагенты for this value\.$/,
		],
		[['Контрагент', 'eq', { Code: '1' }], 'TOOL_REFUSED', /not an object/],
		[['Контрагент', 'eq', '{"Code":"1"}'], 'TOOL_REFUSED', /not an object/],
	];
	for (const [row, code, message] of cases) {
		await assert.rejects(filter(row), fails(code, message));
	}
	// Is Empty is chosen in the node, so it is no value that the model left out.
	assert.match(String(await filter(['Склад', 'empty'])), /^\(Склад_Key eq guid'0{8}-/);
	const stock = await setup(t, { toolMode: true, set: STOCK, table: 'Balance' });
	assert.equal(
		await stock.filter(['Номенклатура.Артикул', 'notEmpty']),
		"(like(Номенклатура/Артикул, '%[^ ]%'))",
	);
	assert.equal(
		await stock.filter(['Номенклатура.Артикул', 'eq', 'A-1', true]),
		"(Номенклатура/Артикул eq 'A-1')",
	);
	await assert.rejects(
		stock.filter(['Номенклатура.Артикул', 'eq', 'A-1']),
		fails('TOOL_REFUSED', /text values in a virtual-table condition/),
	);
});
