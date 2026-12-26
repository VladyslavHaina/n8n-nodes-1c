import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { test } from 'node:test';
import type { IDataObject, INodeProperties } from 'n8n-workflow';
import type { CommonContextOptions } from '../helpers/fake-context.cjs';
import { createExecuteContext } from '../helpers/fake-context.cjs';
import { oneCV2, oneCV3 } from '../helpers/one-c.cjs';
import { CREDIT_DAYS, EMAIL } from '../mock/extension-describe.cjs';
import type { ExtensionSettings, MockExtension } from '../mock/extension-server.cjs';
import { startMockExtension } from '../mock/extension-server.cjs';
import { IDS, TRADE_BASE } from '../mock/odata-server.cjs';

const T = { timeout: 60_000 };
const ITEMS = 'Catalog_Номенклатура';
const CLIENTS = 'Catalog_Контрагенты';
const ORDERS = 'Document_ЗаказКлиента';
const RATES = 'InformationRegister_КурсыВалют';
const PRICES = 'InformationRegister_ЦеныНоменклатуры';

async function start(t: TestContext, settings: ExtensionSettings = {}): Promise<MockExtension> {
	const mock = await startMockExtension({ version: '1.2.0', safeMode: false, ...settings });
	t.after(() => mock.close());
	return mock;
}

type Call = Pick<CommonContextOptions, 'typeVersion'> & { timeZone?: string };

async function run(mock: MockExtension, parameters: IDataObject, call: Call = {}) {
	const { typeVersion = 3, timeZone = '' } = call;
	const baseUrl = `${mock.url}${TRADE_BASE}`;
	const login = { username: 'n8n', password: 'secret', access: 'readWrite' };
	const fn = createExecuteContext({
		parameters,
		typeVersion,
		credentials: { oneCODataApi: { baseUrl, timeZone, ...login } },
	});
	const [items] = await (typeVersion === 3 ? oneCV3 : oneCV2).execute.call(fn);
	return items[0].json;
}

const form = (value: IDataObject, matchingColumns: string[] = [], data: unknown = '') => ({
	columns: { mappingMode: 'defineBelow', value, matchingColumns, schema: [] } as IDataObject,
	options: { data } as IDataObject,
});
const record = (operation: string, object: string, more: IDataObject): IDataObject => ({
	resource: 'record',
	operation,
	object,
	...more,
});
const saveRow = (register: string, value: IDataObject): IDataObject => ({
	resource: 'register',
	operation: 'saveRow',
	register,
	rowColumns: { value },
});
const together = (...records: IDataObject[]) => record('saveTogether', '', { records });
/** The same data as version 2 takes it. */
const old = (entitySet: string, idempotencyKey: string, data: IDataObject) => ({
	resource: 'record',
	operation: 'create',
	entitySet,
	idempotencyKey,
	dataMode: 'json',
	data,
});

const written = (mock: MockExtension) =>
	mock.odata.log.filter(({ method }) => method !== 'GET').length +
	mock.log.filter(({ action }) => action === 'batch').length;
const lastBatch = (mock: MockExtension) => {
	const [last] = mock.log.filter(({ action }) => action === 'batch').slice(-1);
	return (JSON.parse(last.body.toString('utf8')) as { items: IDataObject[] }).items;
};
const inOneC = (mock: MockExtension, set: string, key: unknown) =>
	mock.odata.state.rows.get(set)?.find((row) => row.Ref_Key === key) as IDataObject;

// ---- Tables ----

test(
	'columns that would take the items out of the rows are refused, full rows are saved',
	T,
	async (t) => {
		const mock = await start(t);
		const rows = () => JSON.stringify(inOneC(mock, ORDERS, IDS.orderPosted).Товары);
		const before = rows();
		const update = (value: IDataObject, data: unknown = '') =>
			record('update', ORDERS, { record: IDS.orderPosted, ...form(value, [], data) });
		const message = `Товары has 1 row in 1C, and the new rows would replace them all without Номенклатура, Количество, Сумма. Nothing was saved. Fill in these columns too. For one that must be empty write 0 if it is a number, else null in JSON, such as {"Товары":[{"Номенклатура":null}]}.`;
		const { Number: number } = inOneC(mock, ORDERS, IDS.orderPosted);
		const row = { Цена: 12 };
		await assert.rejects(run(mock, update({ 'Товары.Цена': 12 })), { message });
		await assert.rejects(run(mock, update({}, { Товары: [row, row] })), { message });
		const upsert = { Number: number, 'Товары.Цена': 12 };
		await assert.rejects(run(mock, record('createOrUpdate', ORDERS, form(upsert, ['Number']))), {
			message,
		});
		await assert.rejects(
			run(mock, together({ object: ORDERS, record: IDS.orderPosted, data: { Товары: [row] } })),
			{ message: `Record 1: ${message}` },
		);
		assert.deepEqual([written(mock), rows()], [0, before]);

		const full = {
			'Товары.Номенклатура': ['SM-A155F', 'TS-100'],
			'Товары.Количество': [1, 2],
			'Товары.Цена': [12, 13],
			'Товары.Сумма': [12, 26],
		};
		assert.deepEqual((await run(mock, update(full)))._rows, { Товары: 2 });
		assert.deepEqual(
			(inOneC(mock, ORDERS, IDS.orderPosted).Товары as IDataObject[]).map((one) => one.Цена),
			[12, 13],
		);
		// Empty on purpose, and a change that leaves the table alone.
		const empty = { Номенклатура: null, Количество: null, Сумма: 0 };
		await run(mock, update({}, { Товары: [{ ...empty, Цена: 1 }] }));
		await run(mock, update({ Комментарий: 'x' }));
		assert.equal((inOneC(mock, ORDERS, IDS.orderPosted).Товары as IDataObject[]).length, 1);
	},
);

test('the form of a change says that table columns replace all rows', () => {
	const forms = oneCV3.description.properties.filter(({ name }) => name === 'columns');
	const says = forms.map(({ displayOptions, description }: INodeProperties) => [
		displayOptions?.show?.operation?.[0],
		/Table columns replace all rows of that table in 1C\./.test(String(description)),
	]);
	assert.deepEqual(says, [
		['create', false],
		['createOrUpdate', true],
		['update', true],
	]);
});

// ---- Values ----

test('a calculated number is saved as 1C keeps it, without a warning', T, async (t) => {
	const mock = await start(t);
	const sum = 10.1 + 20.2;
	assert.equal(String(sum), '30.299999999999997');
	const rows = [{ Номенклатура: 'SM-A155F', Количество: 0.1 * 3, Цена: 1.1, Сумма: 3 * 1.1 }];
	const data = { СуммаДокумента: sum, Товары: rows, Комментарий: sum };
	const made = [
		await run(mock, record('create', ORDERS, { sourceId: 'sum', ...form({}, [], data) })),
		await run(mock, old(ORDERS, 'sum-2', { Date: '2026-12-01', ...data }), { typeVersion: 2 }),
	];
	for (const order of made) {
		const [row] = order.Товары as IDataObject[];
		assert.deepEqual(
			[order.СуммаДокумента, order.Комментарий, order._warnings],
			[30.3, '30.3', undefined],
		);
		assert.deepEqual([row.Количество, row.Сумма], [0.3, 3.3]);
	}
	const added = { 'Credit days': 0.1 + 0.2 };
	await run(mock, together({ object: CLIENTS, sourceId: 'c', data: { Description: 'C' }, added }));
	assert.deepEqual(lastBatch(mock)[0].added, { [CREDIT_DAYS]: 0.3 });
	// The long number of another system is no calculation.
	const long = record('create', ORDERS, {
		sourceId: 'long',
		...form({ Комментарий: 1234567890123457 }),
	});
	assert.equal((await run(mock, long)).Комментарий, '1234567890123457');
	// What 1C really cuts off still gets a warning.
	const third = form({ СуммаДокумента: 10 / 3 });
	const cut = await run(mock, record('create', ORDERS, { sourceId: 'cut', ...third }));
	assert.match(String(cut._warnings), /^Field СуммаДокумента: 1C stored a different value/);
	// It also finds the record by such a number again.
	const upsert = record(
		'createOrUpdate',
		ORDERS,
		form({ СуммаДокумента: 77.1 + 0.2 }, ['СуммаДокумента']),
	);
	assert.equal((await run(mock, upsert))._created, true);
	assert.equal(
		mock.odata.log.some(({ params }) => /77\.3\d/.test(JSON.stringify(params))),
		false,
	);
});

test('{{ $today }} is that day in 1C, whatever zone 1C is in', T, async (t) => {
	const mock = await start(t);
	const today = '2026-12-26T00:00:00.000+02:00';
	const utc = { timeZone: 'UTC' };
	const order = async (Date: string, sourceId: string) =>
		(await run(mock, record('create', ORDERS, { sourceId, ...form({ Date }) }), utc)).Date;
	assert.equal(await order(today, 'day'), '2026-12-26T00:00:00');
	assert.equal(await order('2026-12-26T00:00:01.000+02:00', 'second'), '2026-12-25T22:00:01');
	assert.equal(await order('2026-12-26', 'typed'), '2026-12-26T00:00:00');
	const rate = { Period: today, Валюта: 'EUR', Курс: 19.5, Кратность: 1 };
	assert.equal((await run(mock, saveRow(RATES, rate), utc)).Period, '2026-12-26T00:00:00');
	const added = { 'Credit days': today };
	await run(
		mock,
		together({ object: CLIENTS, sourceId: 'c', data: { Description: 'C' }, added }),
		utc,
	);
	assert.deepEqual(lastBatch(mock)[0].added, { [CREDIT_DAYS]: '2026-12-26T00:00:00' });
	// The same day finds the record again.
	const upsert = record('createOrUpdate', CLIENTS, form({ Description: 'x' }, ['Description']));
	assert.equal((await run(mock, upsert, utc))._created, true);
	const byDate = record('createOrUpdate', ORDERS, form({ Date: today }, ['Date']));
	await assert.rejects(run(mock, byDate, utc), /2 records of .* have Date 2026-12-26T00:00:00/);
	// Version 2 keeps what it did.
	const before = await run(mock, old(ORDERS, 'day-2', { Date: today }), { ...utc, typeVersion: 2 });
	assert.equal(before.Date, '2026-12-25T22:00:00');
});

test('a new rate without its multiplier says that 1C now holds 0', T, async (t) => {
	const mock = await start(t);
	const rate = { Period: '2026-12-26', Валюта: 'EUR', Курс: 19.5 };
	const made = await run(mock, saveRow(RATES, rate));
	assert.deepEqual(made._warnings, [
		'This row is new, and 1C now holds 0 in Кратность: no value was given.',
	]);
	// The row is there now, and 1C keeps what is not given.
	assert.equal((await run(mock, saveRow(RATES, { ...rate, Курс: 19.6 })))._warnings, undefined);
	const all = { ...rate, Period: '2026-12-27', Кратность: 0 };
	assert.equal((await run(mock, saveRow(RATES, all)))._warnings, undefined);
	const row = { ...rate, Period: '2026-12-28' };
	const before = { resource: 'register', operation: 'saveRow', register: RATES, row };
	assert.equal((await run(mock, before, { typeVersion: 2 }))._warnings, undefined);
});

test('Save Several Together checks a register row as Save Row does', T, async (t) => {
	const mock = await start(t);
	const good = { Period: '2026-12-26', Валюта: 'EUR', Курс: 19.5 };
	const { Валюта: _currency, ...bad } = good;
	await assert.rejects(
		run(mock, together({ object: RATES, data: good }, { object: RATES, data: bad })),
		{ message: `Record 2 needs a value for each key field of ${RATES}: Валюта_Key.` },
	);
	await assert.rejects(run(mock, together({ object: PRICES, data: { Period: '2026-12-26' } })), {
		message: `Record 1: ${PRICES} gets its rows from documents. Only an information register without a recorder can be written directly. Create, change or unpost the document that fills it.`,
	});
	assert.equal(written(mock), 0);
	assert.equal((await run(mock, together({ object: RATES, data: good }))).result, 'saved');
});

// ---- Which record ----

test('the deletion mark is cleared by number, code or name', T, async (t) => {
	const mock = await start(t);
	const state = async (object: string, name: string, to: string) =>
		await run(mock, record('changeState', object, { record: name, state: to }));
	const kettle = 'Чайник электрический Tefal';
	for (const name of [kettle, '000000019']) {
		assert.equal((await state(ITEMS, name, 'unmarked')).DeletionMark, false);
		assert.equal((await state(ITEMS, name, 'unmarked'))._changed, false);
		assert.equal((await state(ITEMS, name, 'marked')).DeletionMark, true);
	}
	// A twin without a mark needs nothing, so the marked one is meant.
	const { Ref_Key: twin } = mock.odata.addRow(ITEMS, { Description: kettle });
	assert.equal((await state(ITEMS, kettle, 'unmarked')).Ref_Key, IDS.kettle);
	await assert.rejects(state(ITEMS, kettle, 'marked'), /more than one record/);
	assert.equal(inOneC(mock, ITEMS, twin).DeletionMark, false);
	// Everywhere else a marked record is not taken, and the error says so.
	inOneC(mock, CLIENTS, IDS.popescu).DeletionMark = true;
	const get = record('get', CLIENTS, { record: 'ÎI Popescu Ion' });
	const only = /Record: the only match in Catalog_Контрагенты for "ÎI Popescu Ion" is marked for/;
	await assert.rejects(run(mock, get), only);
	await assert.rejects(state(CLIENTS, 'ÎI Popescu Ion', 'marked'), only);
	await assert.rejects(state(CLIENTS, 'Nimeni', 'unmarked'), /1C has no record in/);
});

test('a text that is the code of one record and the name of another names both', T, async (t) => {
	const mock = await start(t);
	const code = '1003600012345';
	const { Ref_Key: twin } = mock.odata.addRow(CLIENTS, { Description: code });
	const both = new RegExp(
		`more than one record in ${CLIENTS} matches "${code}": .*Alfa-Trade SRL.*${code}, code|more than one record in ${CLIENTS} matches "${code}": ${code}, code.*Alfa-Trade SRL`,
	);
	await assert.rejects(run(mock, record('get', CLIENTS, { record: code })), both);
	const order = form({ Контрагент: code });
	await assert.rejects(run(mock, record('create', ORDERS, { sourceId: 'x', ...order })), both);
	// Several links are looked up together, and the same is said there.
	const list = [code, 'Alfa-Trade SRL', 'ÎI Popescu Ion'].map((name, i) => ({
		object: ORDERS,
		sourceId: `t${i}`,
		data: { Контрагент: name },
	}));
	await assert.rejects(run(mock, together(...list)), both);
	assert.equal(written(mock), 0);
	// Version 2 takes the name first, as before.
	const before = old(ORDERS, 'x', { Date: '2026-12-01', Контрагент: code });
	assert.equal((await run(mock, before, { typeVersion: 2 })).Контрагент_Key, twin);
});

test('runs at once with md123 and MD123 make one client', T, async (t) => {
	const mock = await start(t);
	const upsert = (КодФискальный: string) =>
		record('createOrUpdate', CLIENTS, form({ Description: 'N', КодФискальный }, ['КодФискальный']));
	const made = await Promise.all(
		['MD123', 'md123', 'MD123 ', 'md123', 'MD123', 'Md123  '].map(
			async (code) => await run(mock, upsert(code)),
		),
	);
	assert.equal(new Set(made.map(({ Ref_Key }) => Ref_Key)).size, 1);
	assert.equal(made.filter(({ _created }) => _created).length, 1);
	await assert.rejects(run(mock, upsert('   ')), {
		message: 'The field to match on, КодФискальный, is empty.',
	});
});

test('a value that 1C itself holds with a space finds its record', T, async (t) => {
	const mock = await start(t);
	const { Ref_Key: padded } = mock.odata.addRow(CLIENTS, {
		Description: 'Padded',
		КодФискальный: ' MD777',
	});
	const upsert = async (КодФискальный: string) => {
		const value = { Description: 'Padded 2', КодФискальный };
		return await run(mock, record('createOrUpdate', CLIENTS, form(value, ['КодФискальный'])));
	};
	const list = [
		{
			object: CLIENTS,
			match: ['КодФискальный'],
			data: { КодФискальный: ' MD777', НаименованиеПолное: 'x' },
		},
	];
	// The simulator's extension does not hold this record, and names the one that the node meant.
	await assert.rejects(run(mock, together(...list)), new RegExp(String(padded)));
	mock.odata.addRow(CLIENTS, { Description: 'Clean', КодФискальный: 'MD778' });
	mock.odata.addRow(CLIENTS, { Description: 'Spaced', КодФискальный: ' MD778' });
	const before = written(mock);
	await assert.rejects(
		upsert(' MD778'),
		/with the spaces around the value to match on and another/,
	);
	assert.equal(written(mock), before);
	assert.equal((await upsert('MD778 '))._created, false);
	mock.odata.addRow(CLIENTS, { Description: 'Padded', КодФискальный: ' MD779' });
	const one = await upsert(' MD779');
	assert.deepEqual([one._created, one.Description], [false, 'Padded 2']);

	// A duplicate that somebody has marked does not stand in the way of the good record.
	const good = mock.odata.addRow(CLIENTS, { Description: 'Good', КодФискальный: 'MD780' });
	for (let i = 0; i < 2; i++) {
		mock.odata.addRow(CLIENTS, { КодФискальный: ' MD780', DeletionMark: true });
	}
	assert.equal((await upsert(' MD780')).Ref_Key, good.Ref_Key);
	mock.odata.addRow(CLIENTS, { КодФискальный: ' MD781', DeletionMark: true });
	await assert.rejects(upsert(' MD781'), /The only match, .* is marked for deletion/);
	// With a Source ID the second run finds what the first one has made.
	const again = async () => {
		const value = { Description: 'N', КодФискальный: ' MD782', sourceId: 'crm-782' };
		return await run(mock, record('createOrUpdate', CLIENTS, form(value, ['КодФискальный'])));
	};
	assert.deepEqual([(await again())._created, (await again())._created], [true, false]);
});

test(
	'null in More Fields empties a contact and an added field, by key or by title',
	T,
	async (t) => {
		const mock = await start(t);
		const update = async (data: unknown, value: IDataObject = {}) => {
			await run(
				mock,
				record('update', CLIENTS, { record: IDS.alfaTrade, ...form(value, [], data) }),
			);
			const [{ added, data: sent }] = lastBatch(mock);
			return { added, sent };
		};
		const nothing = { [EMAIL]: null, [CREDIT_DAYS]: null };
		assert.deepEqual(await update({ [`added:${EMAIL}`]: null, [`added:${CREDIT_DAYS}`]: null }), {
			added: nothing,
			sent: {},
		});
		assert.deepEqual(
			await update('{"contacts": {"Email": null}, "added": {"Credit days": null}}'),
			{
				added: nothing,
				sent: {},
			},
		);
		// JSON wins over the form, as for any other field.
		const form2 = { [`added:${EMAIL}`]: 'a@example.com', Description: 'Alfa' };
		assert.deepEqual(await update({ contacts: { Email: 'b@example.com' } }, form2), {
			added: { [EMAIL]: 'b@example.com' },
			sent: { Description: 'Alfa' },
		});
		await assert.rejects(update({ contacts: { Fax: null } }), {
			message: `More Fields (JSON): ${CLIENTS} has no contacts "Fax". It has Email (${EMAIL}).`,
		});
	},
);
