import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { test } from 'node:test';
import type { IDataObject, INodePropertyOptions } from 'n8n-workflow';
import { NodeApiError } from 'n8n-workflow';
import { loadOptions } from '../../nodes/OneC/loadOptions';
import { MESSAGES } from '../../nodes/shared/odata/errors';
import { createLoadOptionsContext } from '../helpers/fake-context.cjs';
import type { MockOData } from '../mock/odata-server.cjs';
import { IDS, startMockOData, TRADE_BASE } from '../mock/odata-server.cjs';

const T = { timeout: 15_000 };

const STOCK = 'AccumulationRegister_ТоварыНаСкладах';
const PRICES = 'InformationRegister_ЦеныНоменклатуры';

async function start(t: TestContext): Promise<MockOData> {
	const mock = await startMockOData();
	t.after(() => mock.close());
	return mock;
}

async function list(
	mock: MockOData,
	method: keyof typeof loadOptions,
	rawParameters: IDataObject = {},
): Promise<INodePropertyOptions[]> {
	const fn = createLoadOptionsContext({
		rawParameters,
		credentials: {
			oneCODataApi: { baseUrl: `${mock.url}${TRADE_BASE}`, username: 'n8n', password: 'secret' },
		},
	});
	return await loadOptions[method].call(fn);
}

function names(options: INodePropertyOptions[]): string[] {
	return options.map((option) => option.name);
}

function sorted(list: string[]): string[] {
	return [...list].sort((a, b) => a.localeCompare(b));
}

test(
	'getObjectSets lists objects, the default first, without tabular sections or registers',
	T,
	async (t) => {
		const options = await list(await start(t), 'getObjectSets');
		const [, second, ...rest] = names(options);
		assert.deepEqual(options[0], {
			name: 'Catalog_Номенклатура',
			value: 'Catalog_Номенклатура',
			description: 'catalog',
		});
		assert.equal(second, 'ChartOfAccounts_Хозрасчетный');
		assert.deepEqual(rest, sorted(rest));
		assert.ok(rest.includes('Document_ЗаказКлиента'));
		assert.ok(!rest.includes('Document_ЗаказКлиента_Товары'));
		assert.ok(rest.every((name) => !name.includes('Register_')));
	},
);

test('getDocumentSets lists documents only', T, async (t) => {
	const documents = names(await list(await start(t), 'getDocumentSets'));
	assert.ok(documents.includes('Document_ЗаказКлиента'));
	assert.ok(documents.every((name) => name.startsWith('Document_') && !name.endsWith('_Товары')));
});

test(
	'getRegisterSets lists registers, the defaults first, without _RecordType sets',
	T,
	async (t) => {
		const registers = names(await list(await start(t), 'getRegisterSets'));
		assert.deepEqual(registers.slice(0, 3), [STOCK, PRICES, 'AccountingRegister_Хозрасчетный']);
		assert.deepEqual(registers.slice(3), sorted(registers.slice(3)));
		assert.ok(registers.includes('AccumulationRegister_Продажи'));
		assert.ok(registers.includes('InformationRegister_КурсыВалют'));
		assert.ok(registers.every((name) => !name.endsWith('_RecordType')));
	},
);

test('getRegisterSets offers only registers that the chosen operation can use', T, async (t) => {
	const mock = await start(t);
	const offered = async (operation: string) =>
		names(await list(mock, 'getRegisterSets', { operation }));
	const sales = 'AccumulationRegister_Продажи';
	assert.deepEqual(await offered('balance'), [STOCK, 'AccountingRegister_Хозрасчетный']);
	assert.ok((await offered('turnovers')).includes(sales));
	assert.deepEqual(await offered('sliceLast'), [PRICES, 'InformationRegister_КурсыВалют']);
	assert.deepEqual(await offered('saveRow'), [
		'InformationRegister_КурсыВалют',
		'InformationRegister_пр_Очередь_11_0',
		'InformationRegister_Штрихкоды',
	]);
	assert.ok((await offered('getRecords')).length > 6);
});

test(
	'getEntitySets lists every set, tabular sections and _RecordType sets included',
	T,
	async (t) => {
		const options = await list(await start(t), 'getEntitySets');
		assert.equal(options[0].name, 'Catalog_Номенклатура');
		assert.deepEqual(
			options.find((option) => option.name === 'Document_ЗаказКлиента_Товары'),
			{
				name: 'Document_ЗаказКлиента_Товары',
				value: 'Document_ЗаказКлиента_Товары',
				description: 'document tabular section',
			},
		);
		assert.ok(names(options).includes(`${STOCK}_RecordType`));
	},
);

test(
	'getFields lists the fields of the set, or of documentType, without collections',
	T,
	async (t) => {
		const mock = await start(t);
		const catalog = await list(mock, 'getFields', { entitySet: 'Catalog_Номенклатура' });
		assert.deepEqual(names(catalog).slice(0, 4), ['Ref_Key', 'Description', 'Code', 'Артикул']);
		assert.deepEqual(catalog[0], { name: 'Ref_Key', value: 'Ref_Key', description: 'Edm.Guid' });
		const order = names(await list(mock, 'getFields', { documentType: 'Document_ЗаказКлиента' }));
		assert.deepEqual(order.slice(0, 4), ['Ref_Key', 'Number', 'Date', 'Posted']);
		assert.ok(order.includes('ДокументОснование_Type'));
		assert.ok(!order.includes('Товары'));
	},
);

test(
	'getStringFields lists text fields of the set, or of the items catalog for Product',
	T,
	async (t) => {
		const mock = await start(t);
		const record = await list(mock, 'getStringFields', { entitySet: 'Catalog_Номенклатура' });
		assert.deepEqual(names(record).slice(0, 3), ['Description', 'Code', 'Артикул']);
		assert.ok(record.every((option) => option.description === 'Edm.String'));
		const product = await list(mock, 'getStringFields', {
			resource: 'product',
			entitySet: 'Catalog_Склады',
			itemsCatalog: 'Catalog_Номенклатура',
		});
		assert.deepEqual(product, record);
	},
);

test('getTabularSections lists the sections with their field count', T, async (t) => {
	const options = await list(await start(t), 'getTabularSections', {
		entitySet: 'Document_ЗаказКлиента',
	});
	assert.deepEqual(options, [{ name: 'Товары', value: 'Товары', description: '6 fields' }]);
});

test(
	'getRegisterFields lists the fields of the operation table or of the records',
	T,
	async (t) => {
		const mock = await start(t);
		const balance = await list(mock, 'getRegisterFields', {
			register: STOCK,
			operation: 'balance',
		});
		assert.deepEqual(balance, [
			{ name: 'ВНаличииBalance', value: 'ВНаличииBalance', description: 'Edm.Double' },
			{ name: 'Номенклатура_Key', value: 'Номенклатура_Key', description: 'Edm.Guid' },
			{ name: 'Склад_Key', value: 'Склад_Key', description: 'Edm.Guid' },
		]);
		const records = names(
			await list(mock, 'getRegisterFields', { register: STOCK, operation: 'getRecords' }),
		);
		assert.ok(records.includes('ВНаличии') && records.includes('Recorder'));
	},
);

test('getRegisterFields refuses an operation the register has no table for', T, async (t) => {
	const parameters = { register: 'AccumulationRegister_Продажи', operation: 'balance' };
	await assert.rejects(list(await start(t), 'getRegisterFields', parameters), (error: unknown) => {
		assert.ok(error instanceof NodeApiError);
		assert.equal(error.message, 'This register has no Balance table.');
		return true;
	});
});

test('getDimensions lists the dimensions with their types', T, async (t) => {
	const options = await list(await start(t), 'getDimensions', {
		register: STOCK,
		operation: 'balance',
	});
	assert.deepEqual(options, [
		{ name: 'Номенклатура', value: 'Номенклатура', description: 'Edm.Guid' },
		{ name: 'Склад', value: 'Склад', description: 'Edm.Guid' },
	]);
});

test('getDimensions lists none for accounting turnovers', T, async (t) => {
	// The turnover table names the account, the corresponding account and their analytics; none is a dimension.
	const parameters = { register: 'AccountingRegister_Хозрасчетный', operation: 'turnovers' };
	assert.deepEqual(await list(await start(t), 'getDimensions', parameters), []);
});

test(
	'getBalanceFields and getAccountingBalanceFields list the Balance table fields',
	T,
	async (t) => {
		const mock = await start(t);
		const stock = names(await list(mock, 'getBalanceFields', { stockRegister: STOCK }));
		assert.equal(stock[0], 'ВНаличииBalance');
		const accounting = names(
			await list(mock, 'getAccountingBalanceFields', {
				accountingRegister: 'AccountingRegister_Хозрасчетный',
			}),
		);
		assert.equal(accounting[0], 'КоличествоBalanceDr');
		assert.ok(accounting.includes('СуммаBalance') && accounting.includes('Account_Key'));
	},
);

test(
	'getWarehouses lists the catalog rows behind the dimension, without deleted ones',
	T,
	async (t) => {
		const mock = await start(t);
		mock.addRow('Catalog_Склады', { Description: 'Закрытый склад', DeletionMark: true });
		const options = await list(mock, 'getWarehouses', {
			stockRegister: STOCK,
			stockWarehouseDimension: 'Склад',
		});
		assert.deepEqual(options, [
			{
				name: 'Depozitul central Chișinău',
				value: IDS.warehouseCentral,
				description: IDS.warehouseCentral,
			},
			{ name: 'Magazinul Bălți', value: IDS.warehouseBalti, description: IDS.warehouseBalti },
		]);
		const rows = mock.log.find((entry) => entry.path.endsWith('/Catalog_Склады'));
		assert.ok(
			rows?.params.some(([name, value]) => name === '$filter' && value === 'DeletionMark eq false'),
		);
	},
);

test('getWarehouses leaves out the folders of a hierarchical catalog', T, async (t) => {
	const mock = await start(t);
	// The mock's warehouse catalog is flat, so the hierarchical items catalog stands in for it.
	const options = await list(mock, 'getWarehouses', {
		stockRegister: STOCK,
		stockWarehouseDimension: 'Номенклатура',
	});
	const values = options.map((option) => option.value);
	assert.ok(values.includes(IDS.samsung));
	for (const folder of [IDS.folderPhones, IDS.folderAppliances, IDS.folderClothes]) {
		assert.ok(!values.includes(folder), folder);
	}
	const rows = mock.log.find((entry) => entry.path.endsWith('/Catalog_Номенклатура'));
	assert.ok(
		rows?.params.some(
			([name, value]) =>
				name === '$filter' && value === 'DeletionMark eq false and IsFolder eq false',
		),
	);
});

test('getPriceTypes lists the price types behind the dimension', T, async (t) => {
	const options = await list(await start(t), 'getPriceTypes', {
		priceRegister: PRICES,
		priceTypeDimension: 'ВидЦены',
	});
	assert.deepEqual(options, [
		{ name: 'Оптовая', value: IDS.priceWholesale, description: IDS.priceWholesale },
		{ name: 'Розничная', value: IDS.priceRetail, description: IDS.priceRetail },
	]);
});

test('a dimension that refers to no catalog is named in the error', T, async (t) => {
	const parameters = {
		stockRegister: 'InformationRegister_Штрихкоды',
		stockWarehouseDimension: 'Штрихкод',
	};
	await assert.rejects(list(await start(t), 'getWarehouses', parameters), {
		message:
			'InformationRegister_Штрихкоды has no dimension Штрихкод that refers to a catalog in the 1C metadata.',
	});
});

test('a missing or expression dependency lists nothing and sends no request', T, async (t) => {
	const mock = await start(t);
	const dependent: Array<keyof typeof loadOptions> = [
		'getFields',
		'getStringFields',
		'getTabularSections',
		'getRegisterFields',
		'getDimensions',
		'getBalanceFields',
		'getAccountingBalanceFields',
		'getWarehouses',
		'getPriceTypes',
	];
	const expression = '={{ $json.name }}';
	const unresolved = {
		entitySet: expression,
		documentType: expression,
		register: expression,
		stockRegister: expression,
		stockWarehouseDimension: 'Склад',
		accountingRegister: expression,
		priceRegister: PRICES,
		priceTypeDimension: expression,
	};
	for (const method of dependent) {
		assert.deepEqual(await list(mock, method), [], method);
		assert.deepEqual(await list(mock, method, unresolved), [], method);
	}
	assert.equal(mock.log.length, 0);
});

test('a 1C failure is one error with our fixed message and no 1C text', T, async (t) => {
	const mock = await start(t);
	await list(mock, 'getObjectSets');
	mock.set({
		failNext: {
			status: 500,
			body: { 'odata.error': { code: '-1', message: { lang: 'ru', value: 'Секретный текст 1С' } } },
		},
	});
	const parameters = { stockRegister: STOCK, stockWarehouseDimension: 'Склад' };
	await assert.rejects(list(mock, 'getWarehouses', parameters), (error: unknown) => {
		assert.ok(error instanceof NodeApiError);
		assert.equal(error.message, MESSAGES.BAD_QUERY);
		assert.ok(!JSON.stringify([error.description, error.messages]).includes('Секретный'));
		return true;
	});
});
