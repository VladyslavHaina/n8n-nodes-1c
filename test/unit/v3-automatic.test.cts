import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { test } from 'node:test';
import type { IDataObject } from 'n8n-workflow';
import { resourceMapping } from '../../nodes/OneC/v3/lists';
import { createExecuteContext, createLoadOptionsContext } from '../helpers/fake-context.cjs';
import { oneCV3 } from '../helpers/one-c.cjs';
import type { MockExtension } from '../mock/extension-server.cjs';
import { startMockExtension } from '../mock/extension-server.cjs';
import { MODEL } from '../mock/odata-model.cjs';
import { IDS, TRADE_BASE } from '../mock/odata-server.cjs';

// Map Automatically saves by the same rules as expressions. The simulator gets an invoice with required fields and
// columns, here only: the described Document_Накладная is an order under another name.

const T = { timeout: 60_000 };
const CLIENTS = 'Catalog_Контрагенты';
const ITEMS = 'Catalog_Номенклатура';
const ORDERS = 'Document_ЗаказКлиента';
const INVOICES = 'Document_Накладная';
const RATES = 'InformationRegister_КурсыВалют';

const renamed = (text: string) => text.replace(ORDERS, INVOICES);
for (const [name, type] of [...MODEL.types]) {
	if (name !== ORDERS && !name.startsWith(`${ORDERS}_`)) continue;
	const properties = type.properties.map((one) => ({ ...one, type: renamed(one.type) }));
	MODEL.types.set(renamed(name), { ...type, name: renamed(name), properties });
}
for (const [name, set] of [...MODEL.sets]) {
	if (name !== ORDERS && !name.startsWith(`${ORDERS}_`)) continue;
	const parent = set.parent === undefined ? {} : { parent: INVOICES };
	MODEL.sets.set(renamed(name), { ...set, name: renamed(name), ...parent });
}

for (const suffix of ['', '_RowType']) {
	const note = { name: 'Примечание', type: 'Edm.String', nullable: true };
	MODEL.types.get(`${INVOICES}_Товары${suffix}`)?.properties.push(note);
}

async function start(t: TestContext): Promise<MockExtension> {
	const mock = await startMockExtension({ version: '1.2.0', safeMode: false });
	t.after(() => mock.close());
	return mock;
}

const credentialsOf = (mock: MockExtension) => ({
	oneCODataApi: {
		baseUrl: `${mock.url}${TRADE_BASE}`,
		username: 'n8n',
		password: 'secret',
		access: 'readWrite',
	},
});

/** Runs version 3 for one item. A text that begins with = is an expression. */
async function run(mock: MockExtension, typed: IDataObject, json: IDataObject = {}) {
	const credentials = credentialsOf(mock);
	const items = [{ json }];
	const { evaluateExpression } = createExecuteContext({ items, parameters: typed, credentials });
	const evaluated = (value: unknown): unknown => {
		if (Array.isArray(value)) return value.map(evaluated);
		if (value !== null && typeof value === 'object') {
			return Object.fromEntries(Object.entries(value).map(([name, one]) => [name, evaluated(one)]));
		}
		const isExpression = typeof value === 'string' && value.startsWith('=');
		return isExpression ? evaluateExpression(value.slice(1), 0) : value;
	};
	const parameters = evaluated(typed) as IDataObject;
	const more = { rawParameters: typed, typeVersion: 3, credentials };
	const [out] = await oneCV3.execute.call(createExecuteContext({ items, parameters, ...more }));
	return out[0].json;
}

/** The node with Map Automatically, and the fields that its own form shows. */
async function automatic(
	mock: MockExtension,
	operation: string,
	object: string,
	more: IDataObject = {},
	matchingColumns: string[] = [],
): Promise<IDataObject> {
	const isRow = operation === 'saveRow';
	const at = isRow ? { resource: 'register', register: object } : { resource: 'record', object };
	const typed = { ...at, operation, ...more };
	const fn = createLoadOptionsContext({
		typeVersion: 3,
		rawParameters: typed,
		credentials: credentialsOf(mock),
	});
	const { getRecordColumns, getRowColumns } = resourceMapping;
	const { fields: schema } = await (isRow ? getRowColumns : getRecordColumns).call(fn);
	const form = { mappingMode: 'autoMapInputData', value: null, matchingColumns, schema };
	return { ...typed, [isRow ? 'rowColumns' : 'columns']: form } as unknown as IDataObject;
}

const written = (mock: MockExtension) =>
	mock.odata.log.filter(({ method }) => method !== 'GET').length +
	mock.log.filter(({ action }) => action === 'batch').length;
const stored = (mock: MockExtension, set: string, key: unknown) =>
	mock.odata.state.rows.get(set)?.find((row) => row.Ref_Key === key) as IDataObject;

let ids = 0;
const sourceId = () => `automatic-${++ids}`;

test('a new record needs in the input what 1C requires, an update does not', T, async (t) => {
	const mock = await start(t);
	const upsert = await automatic(mock, 'createOrUpdate', ITEMS, {}, ['Артикул']);
	const absent = (label: string, names: string) =>
		`${label} is not in the input, and 1C requires it. Name the input field ${names}, or choose Map Each Column Manually.`;
	const Артикул = 'NEW-1';
	const unit = 'Единица измерения or ЕдиницаИзмерения';
	for (const [json, message] of [
		[{ Артикул, Denumire: 'Bec' }, absent('Наименование', 'Наименование or Description')],
		[{ Артикул, Наименование: 'Bec' }, absent('Единица измерения', unit)],
		[
			{ Артикул, Наименование: '', 'Единица измерения': 'шт' },
			'Наименование got nothing, and 1C requires it. Check that the input has this value.',
		],
	] as Array<[IDataObject, string]>) {
		await assert.rejects(run(mock, upsert, json), { message });
	}
	assert.equal(written(mock), 0);
	const sheet = { Артикул, наименование: 'Bec LED', 'Единица измерения': 'шт', Preț: 12 };
	const made = await run(mock, upsert, { row_number: 2, ...sheet });
	assert.deepEqual(
		[made._created, made.Description, made._warnings],
		[true, 'Bec LED', ['Not used, because 1C has no such field here: Preț.']],
	);
	// It is there now, so the input may have only what changes.
	const again = await run(mock, upsert, { Артикул, 'Вид номенклатуры': 'Услуга' });
	assert.deepEqual(
		[again.Ref_Key, again._created, again._warnings],
		[made.Ref_Key, false, undefined],
	);
	assert.equal(stored(mock, ITEMS, made.Ref_Key).Description, 'Bec LED');
	const update = await automatic(mock, 'update', ITEMS, { record: '={{ $json.id }}' });
	const changed = await run(mock, update, { id: made.Ref_Key, Наименование: 'Bec LED 10W' });
	assert.deepEqual([changed.Description, changed._warnings], ['Bec LED 10W', undefined]);

	const create = async (more: IDataObject = {}) =>
		await automatic(mock, 'create', ITEMS, { startFrom: 'empty', sourceId: sourceId(), ...more });
	const json = { ЕдиницаИзмерения: 'шт' };
	const filled = await run(mock, await create({ options: { data: json } }), { Description: 'Lac' });
	assert.equal(filled.Description, 'Lac');
	const folder = await create({ options: { data: { IsFolder: true } } });
	assert.equal((await run(mock, folder, { Description: 'Vopsele' })).Description, 'Vopsele');
	const from = { startFrom: 'copy', sourceRecord: IDS.alfaTrade, sourceId: sourceId() };
	const copy = await automatic(mock, 'create', CLIENTS, from);
	await run(mock, copy, { 'Фискальный код': '7' });
	// The node itself dates a document.
	const order = await automatic(mock, 'create', ORDERS, { startFrom: 'empty', sourceId: 'dated' });
	await assert.rejects(run(mock, order, { Комментарий: 'x' }), {
		message: absent('Клиент', 'Клиент or Контрагент'),
	});
	const dated = await run(mock, order, { Клиент: 'Alfa-Trade SRL', products: [{ sku: 'TS-100' }] });
	assert.match(String(dated.Date), /^20/);
	assert.deepEqual(dated._warnings, [
		'Not used, because 1C has no such field here: products.',
		'Saved without rows.',
	]);
});

test('the rows in the input are saved whole or not at all', T, async (t) => {
	const mock = await start(t);
	const create = async () =>
		await automatic(mock, 'create', INVOICES, { startFrom: 'empty', sourceId: sourceId() });
	const invoice = (rows: unknown) =>
		({ Склад: 'Magazinul Bălți', Товары: rows }) as unknown as IDataObject;
	const row = { Номенклатура: 'SM-A155F', Количество: 2, Цена: 10 };
	const { Номенклатура, Количество, Цена } = row;
	const zero = 'Write 0 if it may be missing.';
	for (const [rows, message] of [
		[[row, { Номенклатура, Количество }], `Товары.Цена got nothing in row 2. ${zero}`],
		[[row, { ...row, Цена: '' }], `Товары.Цена got nothing in row 2. ${zero}`],
		[[{ ...row, Цена: null }], `Товары.Цена got nothing in row 1. ${zero}`],
		[
			[row, { ...row, Номенклатура: '' }],
			'Товары.Номенклатура got nothing in row 2. 1C requires it. Check that each row of the input has it.',
		],
		[
			[{ Количество, Цена }],
			'Товары.Номенклатура is not in the input, and 1C requires it. Name the input field Номенклатура, or choose Map Each Column Manually.',
		],
		[
			[row, { Номенклатура, Количество, Pret: 10 }],
			/^NodeOperationError: Товары has no column Pret in 1C\. The nearest are /,
		],
		[row, /Товары is a tabular section: give it as a list of row objects\.$/],
		[JSON.stringify([row]), /Товары is a tabular section: give it as a list of row objects\.$/],
	] as Array<[unknown, string | RegExp]>) {
		const refusal = typeof message === 'string' ? { message } : message;
		await assert.rejects(run(mock, await create(), invoice(rows)), refusal);
	}
	assert.equal(written(mock), 0);

	const made = await run(mock, await create(), invoice([row, { ...row, Цена: 0 }]));
	assert.deepEqual([made._rows, made._warnings], [{ Товары: 2 }, undefined]);
	const noted = [{ ...row, Примечание: 'web' }, row];
	assert.deepEqual((await run(mock, await create(), invoice(noted)))._warnings, [
		'Товары.Примечание got nothing in row 2.',
	]);
	for (const none of [[], null]) {
		assert.deepEqual((await run(mock, await create(), invoice(none)))._warnings, [
			'Saved without rows.',
		]);
	}
	const from = { startFrom: 'copy', sourceRecord: IDS.orderPosted };
	for (const [json, warnings] of [
		[{ Комментарий: 'copy' }, []],
		[{ Товары: [] }, ['Saved without rows.']],
	] as Array<[IDataObject, string[]]>) {
		const copy = await automatic(mock, 'create', ORDERS, { ...from, sourceId: sourceId() });
		const answer = (await run(mock, copy, json))._warnings as string[] | undefined;
		// The simulator does not keep a copy, and the node says so.
		assert.deepEqual(
			(answer ?? []).filter((one) => !/did not send back/.test(one)),
			warnings,
		);
	}
	// JSON says itself what it leaves out.
	const json = { options: { data: { Товары: [{ Номенклатура }] } } };
	const given = await run(mock, { ...(await create()), ...json }, { Склад: 'Magazinul Bălți' });
	assert.deepEqual([given._rows, given._warnings], [{ Товары: 1 }, undefined]);

	const update = await automatic(mock, 'update', ORDERS, { record: IDS.orderPosted });
	const header = await run(mock, update, { Комментарий: 'only this' });
	assert.deepEqual([header._rows, header._warnings], [undefined, undefined]);
	await assert.rejects(run(mock, update, { Товары: [row, { Номенклатура, Количество }] }), {
		message: `Товары.Цена got nothing in row 2. ${zero}`,
	});
	assert.equal((stored(mock, ORDERS, IDS.orderPosted).Товары as unknown[]).length, 1);
});

test('what Get returns goes into another 1C as it is', T, async (t) => {
	const mock = await start(t);
	for (const [set, record] of [
		[ORDERS, IDS.orderPosted],
		[CLIENTS, IDS.alfaTrade],
	]) {
		for (const simplify of [true, false]) {
			const get = { resource: 'record', operation: 'get', object: set, record, simplify };
			const answer = await run(mock, get);
			const create = await automatic(mock, 'create', set, {
				startFrom: 'empty',
				sourceId: `=${sourceId()}-{{ $json.Ref_Key }}`,
			});
			const copy = await run(mock, create, answer);
			const warnings = (copy._warnings ?? []) as string[];
			// Without Simplify an empty column comes too.
			assert.ok(
				warnings.every((one) => !simplify && / got nothing in /.test(one)),
				`${warnings}`,
			);
			assert.equal(
				copy.Description ?? copy.Контрагент_Key,
				answer.Description ?? answer.Контрагент_Key,
			);
			assert.deepEqual(copy._rows, set === ORDERS ? { Товары: 1 } : undefined);
		}
	}
});

test('Save Row never takes a missing price or rate for 0', T, async (t) => {
	const mock = await start(t);
	const save = (value: IDataObject): IDataObject => ({
		...{ resource: 'register', operation: 'saveRow', register: RATES },
		rowColumns: { mappingMode: 'defineBelow', value, matchingColumns: [], schema: [] },
	});
	const day = { Period: '={{ $json.date }}', Валюта: 'EUR' };
	const rate = { ...day, Курс: '={{ $json.Value }}', Кратность: '={{ $json.Nominal ?? 1 }}' };
	const message = 'Курс got nothing. Write ?? 0 at the end of the expression if it may be missing.';
	for (const json of [{}, { Value: '' }, { Value: null }, { value: 19.5 }] as IDataObject[]) {
		await assert.rejects(run(mock, save(rate), { date: '2026-12-25', ...json }), { message });
	}
	const auto = await automatic(mock, 'saveRow', RATES);
	const row = { period: '2026-12-25', Валюта: 'EUR', Кратность: 1 };
	await assert.rejects(run(mock, auto, { ...row, Курс: '' }), {
		message: 'Курс got nothing. Write 0 if it may be missing.',
	});
	assert.equal(written(mock), 0);

	const made = await run(mock, save(rate), { date: '2026-12-25', Value: 0 });
	assert.deepEqual([made.Курс, made.Кратность, made._warnings], [0, 1, undefined]);
	const zero = 'This row is new, and 1C now holds 0 in Кратность: no value was given.';
	const alone = await run(mock, save({ ...day, Курс: 19.6 }), { date: '2026-12-26' });
	assert.deepEqual(alone._warnings, [zero]);
	const wrong = await run(mock, auto, { ...row, period: '2026-12-27', rate: 19.5 });
	assert.deepEqual(wrong._warnings, [
		zero.replace('Кратность', 'Курс'),
		'Not used, because 1C has no such field here: rate.',
	]);
	const right = await run(mock, auto, { ...row, period: '2026-12-28', Курс: 19.7 });
	assert.deepEqual([right.Курс, right._warnings], [19.7, undefined]);
});

test('a value to match on may lack a part, but not all of them', T, async (t) => {
	const mock = await start(t);
	const upsert = (Description: string): IDataObject => ({
		...{ resource: 'record', operation: 'createOrUpdate', object: CLIENTS },
		columns: {
			...{ mappingMode: 'defineBelow', matchingColumns: ['Description'], schema: [] },
			value: { Description, КодФискальный: '={{ $json.code }}' },
		},
	});
	const full = upsert('={{ $json.form }}{{ $json.name }}');
	const made = await run(mock, full, { name: 'Nord', form: 'SRL ', code: '1' });
	const short = await run(mock, full, { name: 'Nord', form: '', code: '2' });
	assert.deepEqual([made._created, short._created], [true, true]);
	const again = await run(mock, full, { name: 'Nord', code: '3' });
	assert.deepEqual([again._created, again.Ref_Key], [false, short.Ref_Key]);
	const before = written(mock);
	const nothing = (part: string) =>
		`Description: ${part} gave nothing, so the node cannot tell which record is meant. Check that the input has this value.`;
	await assert.rejects(run(mock, full, { form: ' ' }), { message: nothing('{{ $json.form }}') });
	await assert.rejects(run(mock, upsert('=SRL {{ $json.name }}')), {
		message: nothing('{{ $json.name }}'),
	});
	assert.equal(written(mock), before);
});
