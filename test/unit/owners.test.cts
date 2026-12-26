import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { test } from 'node:test';
import type { IDataObject } from 'n8n-workflow';
import { createExecuteContext } from '../helpers/fake-context.cjs';
import { oneCV2, oneCV3 } from '../helpers/one-c.cjs';
import type { ExtensionSettings, MockExtension } from '../mock/extension-server.cjs';
import { startMockExtension } from '../mock/extension-server.cjs';
import type { MockProperty } from '../mock/odata-model.cjs';
import { MODEL } from '../mock/odata-model.cjs';
import { IDS, TRADE_BASE } from '../mock/odata-server.cjs';

// Records that belong to another one: the contracts of a client, the sizes of a product, and the bank accounts of a
// client or a firm. The simulator gets them here only.

const T = { timeout: 60_000 };
const ITEMS = 'Catalog_Номенклатура';
const CLIENTS = 'Catalog_Контрагенты';
const FIRMS = 'Catalog_Организации';
const CONTRACTS = 'Catalog_ДоговорыКонтрагентов';
const ACCOUNTS = 'Catalog_БанковскиеСчета';
const SIZES = 'Catalog_ХарактеристикиНоменклатуры';
const CATEGORIES = 'Catalog_Категории';
const VARIANTS = 'Catalog_Варианты';
const ORDERS = 'Document_ЗаказКлиента';
const PRICES = 'InformationRegister_Скидки';

const link = (name: string, target: string): MockProperty => ({
	name: `${name}_Key`,
	type: 'Edm.Guid',
	nullable: true,
	target,
});
const text = (name: string): MockProperty => ({ name, type: 'Edm.String', nullable: true });
const fieldsOf = (type: string) => MODEL.types.get(type)?.properties as MockProperty[];

function addCatalog(name: string, ...fields: MockProperty[]) {
	const plain = MODEL.types.get('Catalog_Склады');
	assert.ok(plain);
	MODEL.types.set(name, { ...plain, name, properties: [...plain.properties, ...fields] });
	MODEL.sets.set(name, { name, kind: 'catalog' });
}

addCatalog(FIRMS);
addCatalog(CONTRACTS, link('Owner', CLIENTS));
addCatalog(ACCOUNTS, text('Owner'), text('Owner_Type'));
addCatalog(CATEGORIES);
addCatalog(VARIANTS, text('Owner'), text('Owner_Type'));
fieldsOf(SIZES).push(link('Owner', ITEMS));
fieldsOf(CLIENTS).push(link('ОсновнойДоговор', CONTRACTS));
fieldsOf(ORDERS).push(
	link('Договор', CONTRACTS),
	link('Организация', FIRMS),
	link('Счет', ACCOUNTS),
	link('Грузополучатель', CLIENTS),
);
for (const suffix of ['', '_RowType']) {
	fieldsOf(`${ORDERS}_Товары${suffix}`).push(
		link('Характеристика', SIZES),
		link('Договор', CONTRACTS),
		link('Вариант', VARIANTS),
		link('Клиент', CLIENTS),
	);
}
const discounts = [link('Контрагент', CLIENTS), link('Договор', CONTRACTS)];
MODEL.types.set(PRICES, {
	name: PRICES,
	keys: ['Контрагент_Key', 'Договор_Key'],
	properties: [...discounts, { name: 'Процент', type: 'Edm.Double', nullable: true }],
	openType: false,
	complex: false,
});
MODEL.sets.set(PRICES, { name: PRICES, kind: 'records', register: PRICES });
MODEL.registers.set(PRICES, {
	set: PRICES,
	kind: 'information',
	records: PRICES,
	dimensions: discounts.map(({ name }) => name),
	resources: ['Процент'],
});

const ALFA = IDS.alfaTrade;
const POPESCU = IDS.popescu;

/** Alfa and Popescu have a contract "Principal" each, Alfa alone has "Doar Alfa", and nobody owns "Comun". */
async function start(t: TestContext, settings: ExtensionSettings = {}) {
	const mock = await startMockExtension({ version: '1.2.0', safeMode: false, ...settings });
	t.after(() => mock.close());
	const add = (set: string, Description: string, fields: IDataObject = {}) =>
		String(mock.odata.addRow(set, { Description, ...fields }).Ref_Key);
	const firm = add(FIRMS, 'Firma');
	const account = (name: string, kind: string, key: string) =>
		add(ACCOUNTS, name, { Owner: key, Owner_Type: `StandardODATA.${kind}` });
	const keys = {
		firm,
		alfa: add(CONTRACTS, 'Principal', { Owner_Key: ALFA }),
		popescu: add(CONTRACTS, 'Principal', { Owner_Key: POPESCU }),
		only: add(CONTRACTS, 'Doar Alfa', { Owner_Key: ALFA }),
		common: add(CONTRACTS, 'Comun'),
		phoneSize: add(SIZES, 'XL', { Owner_Key: IDS.samsung }),
		shirtSize: add(SIZES, 'XL', { Owner_Key: IDS.tshirt }),
		accountOfFirm: account('MDL', FIRMS, firm),
		accountOfAlfa: account('MDL', CLIENTS, ALFA),
		accountOfPopescu: account('EUR', CLIENTS, POPESCU),
	};
	return { mock, keys };
}

let ids = 0;

async function run(mock: MockExtension, parameters: IDataObject, typeVersion = 3) {
	const baseUrl = `${mock.url}${TRADE_BASE}`;
	const oneCODataApi = { baseUrl, username: 'n8n', password: 'secret', access: 'readWrite' };
	const fn = createExecuteContext({ parameters, typeVersion, credentials: { oneCODataApi } });
	const [items] = await (typeVersion === 3 ? oneCV3 : oneCV2).execute.call(fn);
	return items[0].json;
}

const form = (value: IDataObject, matchingColumns: string[] = []) => ({
	columns: { mappingMode: 'defineBelow', value, matchingColumns, schema: [] } as IDataObject,
});
const create = async (mock: MockExtension, data: IDataObject, object = ORDERS) =>
	await run(mock, {
		resource: 'record',
		operation: 'create',
		object,
		sourceId: `owner-${++ids}`,
		...form(data),
	});
const change = async (mock: MockExtension, record: string, data: IDataObject, object = ORDERS) =>
	await run(mock, { resource: 'record', operation: 'update', object, record, ...form(data) });

const refused = (message: RegExp) => (error: unknown) => {
	assert.ok(error instanceof Error);
	assert.match(error.message, message);
	return true;
};

test(
	'a contract by name is the one of the client beside it, in any order of the fields',
	T,
	async (t) => {
		const { mock, keys } = await start(t);
		const both = [
			await create(mock, { Контрагент: 'ÎI Popescu Ion', Договор: 'Principal' }),
			await create(mock, { Договор: 'Principal', Контрагент: 'Alfa-Trade SRL' }),
			await create(mock, { Договор: { Description: 'Principal' }, Контрагент: ALFA }),
		];
		assert.deepEqual(
			both.map((order) => order.Договор_Key),
			[keys.popescu, keys.alfa, keys.alfa],
		);
		// Several links to clients: the contract of any of them fits.
		const order = await create(mock, {
			Контрагент: 'ÎI Popescu Ion',
			Грузополучатель: 'Alfa-Trade SRL',
			Договор: 'Doar Alfa',
		});
		assert.equal(order.Договор_Key, keys.only);
	},
);

test('a contract that only another client has is refused, and nothing is written', T, async (t) => {
	const { mock, keys } = await start(t);
	const data = { Контрагент: 'ÎI Popescu Ion', Договор: 'Doar Alfa' };
	const message =
		/Договор: "Doar Alfa" in Catalog_ДоговорыКонтрагентов belongs to Alfa-Trade SRL, code 000000001 \([^)]*\), not to ÎI Popescu Ion, code 000000002 \([^)]*\)\. Create it for the right owner first, or give its key to take it all the same\.$/;
	await assert.rejects(create(mock, data), refused(message));
	const old = { resource: 'record', operation: 'create', entitySet: ORDERS, idempotencyKey: 'v2' };
	await assert.rejects(run(mock, { ...old, dataMode: 'json', data }, 2), refused(message));
	const together = {
		resource: 'record',
		operation: 'saveTogether',
		records: [{ object: ORDERS, sourceId: 'together', data }],
	};
	await assert.rejects(run(mock, together), refused(message));
	assert.equal(mock.odata.log.filter(({ method }) => method !== 'GET').length, 0);
	assert.equal(mock.log.filter(({ action }) => action === 'batch').length, 0);
	// A key, or the owner by name, says which one is meant.
	const byKey = await create(mock, { ...data, Договор: keys.only });
	const byOwner = { Description: 'Doar Alfa', Owner: 'Alfa-Trade SRL' };
	const named = await create(mock, { ...data, Договор: byOwner });
	assert.deepEqual([byKey.Договор_Key, named.Договор_Key], [keys.only, keys.only]);
});

test(
	'two contracts of one client with the same name are told apart by their code',
	T,
	async (t) => {
		const { mock } = await start(t);
		mock.odata.addRow(CONTRACTS, { Description: 'Doar Alfa', Owner_Key: ALFA });
		for (const client of [{ Контрагент: 'Alfa-Trade SRL' }, {}]) {
			await assert.rejects(
				create(mock, { ...client, Договор: 'Doar Alfa' }),
				refused(/more than one record .* that only one has, such as \{"Code": "\.\.\."\}\.$/),
			);
		}
		const contracts = mock.odata.state.rows.get(CONTRACTS) ?? [];
		for (const { Ref_Key: key, Code } of contracts.filter(
			(one) => one.Description === 'Doar Alfa',
		)) {
			const order = await create(mock, {
				Контрагент: 'Alfa-Trade SRL',
				Договор: { Code } as IDataObject,
			});
			assert.equal(order.Договор_Key, key);
		}
	},
);

test(
	'a contract is looked up as before when no client is known, or when it has none',
	T,
	async (t) => {
		const { mock, keys } = await start(t);
		assert.equal((await create(mock, { Договор: 'Doar Alfa' })).Договор_Key, keys.only);
		await assert.rejects(
			create(mock, { Договор: 'Principal' }),
			refused(/more than one record .* such as \{"Owner": "\.\.\.", "Description": "\.\.\."\}\.$/),
		);
		const order = await create(mock, { Контрагент: 'Alfa-Trade SRL', Договор: 'Comun' });
		assert.equal(order.Договор_Key, keys.common);
	},
);

test('an update takes the client of the record in 1C when it is given none', T, async (t) => {
	const { mock, keys } = await start(t, { service: 'missing' });
	const { Ref_Key } = await create(mock, { Контрагент: 'ÎI Popescu Ion' });
	const key = String(Ref_Key);
	assert.equal((await change(mock, key, { Договор: 'Principal' })).Договор_Key, keys.popescu);
	await assert.rejects(change(mock, key, { Договор: 'Doar Alfa' }), refused(/belongs to Alfa/));
	const other = { Контрагент: 'Alfa-Trade SRL', Договор: 'Principal' };
	assert.equal((await change(mock, key, other)).Договор_Key, keys.alfa);
	// The client itself is the owner of its main contract.
	const client = await change(mock, ALFA, { ОсновнойДоговор: 'Principal' }, CLIENTS);
	assert.equal(client.ОсновнойДоговор_Key, keys.alfa);
	await assert.rejects(
		change(mock, POPESCU, { ОсновнойДоговор: 'Doar Alfa' }, CLIENTS),
		refused(/belongs to Alfa-Trade SRL.* not to ÎI Popescu Ion/),
	);
});

test('a copy, or a record based on another, takes the client of its source', T, async (t) => {
	const { mock, keys } = await start(t);
	const source = mock.odata.state.rows
		.get(ORDERS)
		?.find(({ Ref_Key }) => Ref_Key === IDS.orderPosted);
	assert.ok(source);
	source.Контрагент_Key = POPESCU;
	const sent = () => {
		const [last] = mock.log.filter(({ action }) => action === 'batch').slice(-1);
		const { items } = JSON.parse(last.body.toString('utf8')) as { items: IDataObject[] };
		return (items[0].data as IDataObject).Договор_Key;
	};
	for (const startFrom of ['copy', 'record']) {
		const from = { startFrom, sourceObject: ORDERS, sourceRecord: IDS.orderPosted };
		const made = async (Договор: string) =>
			await run(mock, {
				resource: 'record',
				operation: 'create',
				object: ORDERS,
				sourceId: `from-${startFrom}`,
				...from,
				...form({ Договор }),
			});
		await assert.rejects(made('Doar Alfa'), refused(/belongs to Alfa-Trade SRL/));
		await made('Principal');
		assert.equal(sent(), keys.popescu, startFrom);
	}
	const basedOn = { object: ORDERS, record: IDS.orderPosted };
	const data = { Договор: 'Principal' };
	const records = [{ object: ORDERS, basedOn, data }];
	await run(mock, { resource: 'record', operation: 'saveTogether', records });
	assert.equal(sent(), keys.popescu);
});

test('a row of a table names the owner before its document does', T, async (t) => {
	const { mock, keys } = await start(t);
	const rows = {
		'Товары.Характеристика': ['XL', 'XL'],
		'Товары.Номенклатура': ['Tricou din bumbac', 'Смартфон Samsung Galaxy A15'],
	};
	const sizes = (await create(mock, rows)).Товары as IDataObject[];
	assert.deepEqual(
		sizes.map((row) => row.Характеристика_Key),
		[keys.shirtSize, keys.phoneSize],
	);
	// The rows need not give the same columns in the same order.
	const uneven = [
		{ Характеристика: 'XL', Номенклатура: 'Tricou din bumbac' },
		{ Количество: 1, Номенклатура: 'Смартфон Samsung Galaxy A15', Характеристика: 'XL' },
	];
	const { Товары: mixed } = await create(mock, { Товары: uneven });
	assert.deepEqual(
		(mixed as IDataObject[]).map((row) => row.Характеристика_Key),
		[keys.shirtSize, keys.phoneSize],
	);
	// The owner of a contract stands in the document, not in the row.
	const order = { Контрагент: 'ÎI Popescu Ion', 'Товары.Договор': 'Principal' };
	const [row] = (await create(mock, order)).Товары as IDataObject[];
	assert.equal(row.Договор_Key, keys.popescu);
	await assert.rejects(
		create(mock, { ...rows, 'Товары.Номенклатура': 'Чайник электрический' }),
		refused(/^Товары\.Номенклатура, row 1: /),
	);
	await assert.rejects(
		create(mock, { ...rows, 'Товары.Номенклатура': 'Livrare la domiciliu' }),
		refused(/^Товары\.Характеристика, row 1: "XL" in .* belongs to .*; .*, not to Livrare/),
	);
});

test('an owner may be of several kinds, with and without the extension', T, async (t) => {
	for (const service of ['ready', 'missing'] as const) {
		const { mock, keys } = await start(t, { service });
		const order = await create(mock, { Счет: 'MDL', Организация: 'Firma' });
		assert.equal(order.Счет_Key, keys.accountOfFirm, service);
		const client = await create(mock, { Контрагент: 'Alfa-Trade SRL', Счет: 'MDL' });
		assert.equal(client.Счет_Key, keys.accountOfAlfa, service);
		await assert.rejects(
			create(mock, { Контрагент: 'Alfa-Trade SRL', Счет: 'EUR' }),
			refused(/"EUR" in Catalog_БанковскиеСчета belongs to ÎI Popescu Ion/),
		);
		// The firm has one of that name and so does the client: only the builder can tell which is meant.
		await assert.rejects(
			create(mock, { Контрагент: 'Alfa-Trade SRL', Организация: 'Firma', Счет: 'MDL' }),
			refused(/more than one record/),
		);
	}
});

test(
	'a variant can belong to the item or to its category, and never to another item',
	T,
	async (t) => {
		for (const service of ['ready', 'missing'] as const) {
			const { mock } = await start(t, { service });
			const add = (Description: string, kind: string, Owner: string) =>
				mock.odata.addRow(VARIANTS, { Description, Owner, Owner_Type: `StandardODATA.${kind}` })
					.Ref_Key;
			const category = String(mock.odata.addRow(CATEGORIES, { Description: 'Shirts' }).Ref_Key);
			const ofCategory = add('Red, XL', CATEGORIES, category);
			const ofItem = add('One off', ITEMS, IDS.tshirt);
			add('Of the phone', ITEMS, IDS.samsung);
			// More items than a lookup reads have a variant of the same name, and one belongs to the category.
			for (let i = 0; i < 9; i++) {
				add('M', ITEMS, String(mock.odata.addRow(ITEMS, { Description: `Item ${i}` }).Ref_Key));
			}
			const shared = add('M', CATEGORIES, category);
			const rows = (Вариант: string) => [{ Номенклатура: 'Tricou din bumbac', Вариант }];
			const ways: Array<[number, (variant: string) => Promise<unknown>]> = [
				[3, async (variant) => (await create(mock, { Товары: rows(variant) })).Товары],
				[
					2,
					async (variant) =>
						(
							await run(
								mock,
								{
									resource: 'record',
									operation: 'create',
									entitySet: ORDERS,
									idempotencyKey: `variant-${++ids}`,
									dataMode: 'json',
									data: { Date: '2026-12-26', Товары: rows(variant) },
								},
								2,
							)
						).Товары,
				],
			];
			for (const [version, save] of ways) {
				const saved = async (variant: string) =>
					((await save(variant)) as IDataObject[])[0].Вариант_Key;
				assert.equal(await saved('Red, XL'), ofCategory, `${service} ${version}`);
				assert.equal(await saved('One off'), ofItem);
				assert.equal(await saved('M'), shared);
				await assert.rejects(
					save('Of the phone'),
					refused(/"Of the phone" in .* belongs to .*Samsung.*, not to Tricou din bumbac/),
				);
			}
			if (service === 'missing') continue;
			const data = { Товары: rows('Red, XL') };
			const records = [{ object: ORDERS, sourceId: 'variant', data }];
			const together = { resource: 'record', operation: 'saveTogether', records };
			assert.equal((await run(mock, together)).saved, true);
		}
	},
);

test('our own bank account is taken beside a client, in versions 2 and 3', T, async (t) => {
	for (const service of ['ready', 'missing'] as const) {
		const { mock, keys } = await start(t, { service });
		const stored = (set: string, key: string) =>
			mock.odata.state.rows.get(set)?.find(({ Ref_Key }) => Ref_Key === key) as IDataObject;
		// Popescu has no account of this name, and neither has the other firm.
		stored(ACCOUNTS, keys.accountOfAlfa).Description = 'MDL of Alfa';
		const otherFirm = String(mock.odata.addRow(FIRMS, { Description: 'Alta firma' }).Ref_Key);
		const data = { Контрагент: 'ÎI Popescu Ion', Счет: 'MDL' };
		stored(ORDERS, IDS.orderPosted).Posted = false;
		const version2 = async (more: IDataObject) =>
			await run(mock, { resource: 'record', entitySet: ORDERS, dataMode: 'json', ...more }, 2);
		const ways = [
			{
				make: async (value: IDataObject) => await create(mock, value),
				alter: async () => await change(mock, IDS.orderPosted, data),
			},
			{
				make: async (value: IDataObject) =>
					await version2({
						operation: 'create',
						idempotencyKey: `own-${++ids}`,
						data: { Date: '2026-12-26', ...value },
					}),
				alter: async () => await version2({ operation: 'update', key: IDS.orderPosted, data }),
			},
		];
		for (const { make, alter } of ways) {
			assert.equal((await make(data)).Счет_Key, keys.accountOfFirm, service);
			// The firm stands only in the record in 1C.
			stored(ORDERS, IDS.orderPosted).Организация_Key = keys.firm;
			assert.equal((await alter()).Счет_Key, keys.accountOfFirm, service);
			stored(ORDERS, IDS.orderPosted).Организация_Key = otherFirm;
			await assert.rejects(alter(), refused(/"MDL" in .* belongs to Firma.*, not to Alta firma/));
			await assert.rejects(
				make({ ...data, Счет: 'MDL of Alfa' }),
				refused(/"MDL of Alfa" in .* belongs to Alfa-Trade SRL.*, not to ÎI Popescu Ion/),
			);
		}
	}
});

test('the client of the row goes before the client of the document', T, async (t) => {
	const { mock, keys } = await start(t);
	const order = (Договор: string) => ({
		Контрагент: 'Alfa-Trade SRL',
		Товары: [{ Клиент: 'ÎI Popescu Ion', Договор }],
	});
	const [row] = (await create(mock, order('Principal'))).Товары as IDataObject[];
	assert.equal(row.Договор_Key, keys.popescu);
	await assert.rejects(
		create(mock, order('Doar Alfa')),
		refused(/"Doar Alfa" in .* belongs to Alfa-Trade SRL.*, not to ÎI Popescu Ion, code 000000002/),
	);
});

test(
	'the nearest place with an owner of the same kind decides, when 1C says which kinds can be one',
	T,
	async (t) => {
		const { mock, keys } = await start(t);
		const order = mock.odata.state.rows
			.get(ORDERS)
			?.find(({ Ref_Key }) => Ref_Key === IDS.orderPosted);
		assert.ok(order);
		order.Организация_Key = keys.firm;
		const account = async (Контрагент: string) =>
			(await change(mock, IDS.orderPosted, { Контрагент, Счет: 'MDL' })).Счет_Key;
		// The firm of the order in 1C has an account of that name too, but the client is given with the link.
		assert.equal(await account('Alfa-Trade SRL'), keys.accountOfAlfa);
		assert.equal(await account('ÎI Popescu Ion'), keys.accountOfFirm);
		const only = await change(mock, IDS.orderPosted, {
			Счет: { Description: 'MDL', Owner: keys.firm },
		});
		assert.equal(only.Счет_Key, keys.accountOfFirm);
	},
);

test('a register row and the fields to match on follow the same rule', T, async (t) => {
	const { mock, keys } = await start(t, { service: 'missing' });
	const save = async (Договор: string) =>
		await run(mock, {
			resource: 'register',
			operation: 'saveRow',
			register: PRICES,
			rowColumns: { value: { Договор, Контрагент: 'ÎI Popescu Ion', Процент: 5 } },
		});
	assert.equal((await save('Principal')).Договор_Key, keys.popescu);
	await assert.rejects(save('Doar Alfa'), refused(/^Row field Договор: .* belongs to Alfa/));
	const upsert = async (Комментарий: string) =>
		await run(mock, {
			resource: 'record',
			operation: 'createOrUpdate',
			object: ORDERS,
			...form({ Договор: 'Principal', Контрагент: 'ÎI Popescu Ion', Комментарий }, ['Договор']),
		});
	const [made, changed] = [await upsert('a'), await upsert('b')];
	assert.deepEqual([made._created, changed._created], [true, false]);
	assert.deepEqual([changed.Ref_Key, changed.Договор_Key], [made.Ref_Key, keys.popescu]);
});
