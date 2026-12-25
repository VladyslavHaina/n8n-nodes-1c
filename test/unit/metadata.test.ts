import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import {
	MAX_BYTES_METADATA,
	MAX_BYTES_TOOL,
	METADATA_CACHE_ENTRIES,
	METADATA_TTL_MS,
	TIMEOUT_METADATA_MS,
} from '../../nodes/shared/constants';
import { normalizeCredentials } from '../../nodes/shared/credentials';
import { OneCError } from '../../nodes/shared/odata/errors';
import {
	compositeFields,
	entityTypeOf,
	findFunction,
	functionFields,
	functionsOf,
	getModel,
	isRecordTypeSet,
	isTabularSection,
	navigationTargetSet,
	parseMetadata,
	registerDimensions,
	registerRecordSet,
	setKind,
	tabularSections,
} from '../../nodes/shared/odata/metadata';
import type { ClientContext, EdmFunction, ODataModel } from '../../nodes/shared/types';
import { createExecuteContext } from '../helpers/fake-context';
import { edmx } from '../mock/odata-edmx';
import { EMPTY_MODEL, MODEL } from '../mock/odata-model';
import type { MockOData, MockODataOptions } from '../mock/odata-server';
import { startMockOData, TRADE_BASE } from '../mock/odata-server';

const FIXTURE_DIR = join(__dirname, '../../../test/fixtures/edmx');
const T = { timeout: 15_000 };

function fixture(name: string): ODataModel {
	return parseMetadata(readFileSync(join(FIXTURE_DIR, name), 'utf8'));
}

function names(fields: Array<{ name: string }>): string[] {
	return fields.map((field) => field.name);
}

function found(model: ODataModel, set: string, name: string): { set: string; fn: EdmFunction } {
	const result = findFunction(model, set, name);
	assert.ok(result, `${name} on ${set}`);
	return result;
}

function failsWith(code: string, message?: RegExp) {
	return (error: unknown) => {
		assert.ok(error instanceof OneCError, `expected a OneCError, got ${String(error)}`);
		assert.equal(error.code, code);
		if (message) assert.match(error.message, message);
		return true;
	};
}

async function start(t: TestContext, options: MockODataOptions = {}): Promise<MockOData> {
	const mock = await startMockOData(options);
	t.after(() => mock.close());
	return mock;
}

// A distinct cache key per test keeps the module-level cache from leaking between tests.
function clientFor(mock: MockOData, cacheKey: string, toolMode = false) {
	const raw = { baseUrl: `${mock.url}${TRADE_BASE}`, username: 'n8n', password: 'secret' };
	const fn = createExecuteContext({ credentials: { oneCODataApi: raw } });
	const ctx: ClientContext = { fn, creds: { ...normalizeCredentials(raw), cacheKey }, toolMode };
	return { fn, ctx };
}

function metadataRequests(mock: MockOData): number {
	return mock.log.filter((entry) => entry.path.endsWith('/$metadata')).length;
}

test('the mock $metadata parses into the model it was generated from', () => {
	const model = parseMetadata(edmx(MODEL));
	assert.equal(model.namespace, 'StandardODATA');
	assert.deepEqual([...model.entitySets.keys()], [...MODEL.sets.keys()]);
	for (const [name, set] of MODEL.sets) {
		const type = MODEL.types.get(name);
		assert.ok(type);
		const parsed = entityTypeOf(model, name);
		assert.deepEqual(parsed.keys, type.keys, name);
		assert.deepEqual(names(parsed.properties), names(type.properties), name);
		assert.equal(isTabularSection(model, name), set.kind === 'tabular', name);
	}
	for (const f of MODEL.functions) {
		// Looked up from the register set, so functions bound to `_RecordType` are found there too.
		const register = f.binding.replace(/_RecordType$/, '');
		// 1C declares the slices on every information register, and has them only where the records have a Period.
		const periodic = MODEL.types.get(f.binding)?.properties.some((p) => p.name === 'Period');
		if (f.name.startsWith('Slice') && !periodic) {
			assert.equal(findFunction(model, register, f.name), undefined, f.binding);
			continue;
		}
		const { set, fn } = found(model, register, f.name);
		assert.equal(set, f.binding);
		assert.equal(fn.sideEffecting, f.sideEffecting);
		assert.deepEqual(fn.params, f.params);
		assert.equal(fn.returnType, f.returnType && `Collection(${f.returnType})`);
	}
	for (const register of MODEL.registers.values()) {
		assert.equal(registerRecordSet(model, register.set), register.records, register.set);
		const dimensions = register.dimensions.map((d) => d.replace(/_Key$/, ''));
		for (const name of ['Balance', 'Turnovers', 'BalanceAndTurnovers']) {
			const result = findFunction(model, register.set, name);
			if (result) assert.deepEqual(registerDimensions(model, register.set, result.fn), dimensions);
		}
	}

	const order = entityTypeOf(model, 'Document_ЗаказКлиента');
	assert.deepEqual([...compositeFields(order)], ['ДокументОснование']);
	assert.equal(
		navigationTargetSet(model, 'Document_ЗаказКлиента', 'Контрагент'),
		'Catalog_Контрагенты',
	);
	const prices = registerRecordSet(model, 'InformationRegister_ЦеныНоменклатуры');
	assert.equal(navigationTargetSet(model, prices, 'ВидЦены'), 'Catalog_ВидыЦен');
	const [lines, ...others] = tabularSections(model, 'Document_ЗаказКлиента');
	assert.deepEqual(others, []);
	assert.equal(lines.name, 'Товары');
	assert.equal(lines.rowType, 'Document_ЗаказКлиента_Товары_RowType');
	assert.deepEqual(
		names(lines.fields),
		names(entityTypeOf(model, 'Document_ЗаказКлиента_Товары').properties),
	);
});

test('tabular sections are found by their parent property, whatever the underscores', () => {
	const model = fixture('edge-cases.xml');
	assert.equal(isTabularSection(model, 'Catalog_Товары_2024_Доп_Реквизиты'), true);
	assert.equal(isTabularSection(model, 'Catalog_Товары_2024_Ячейки_Размеры'), true);
	// A catalog of its own: the property Ячейки of Catalog_Товары_2024 is plain text, not a collection.
	assert.equal(isTabularSection(model, 'Catalog_Товары_2024_Ячейки'), false);
	assert.equal(isTabularSection(model, 'Catalog_Товары_2024'), false);
	assert.equal(isTabularSection(model, 'ExchangePlan_Обмен_11_0_Розница_1_0'), false);
	assert.equal(isTabularSection(model, 'InformationRegister_пр_Очередь_11_0'), false);
	// Not a published set, although the parent has the collection.
	assert.equal(isTabularSection(model, 'Catalog_Товары_2024_Архив'), false);
	assert.equal(
		entityTypeOf(model, 'Catalog_Товары_2024_Доп_Реквизиты').keys.join(),
		'Ref_Key,LineNumber',
	);

	assert.deepEqual(
		tabularSections(model, 'Catalog_Товары_2024').map(({ name, rowType, fields }) => ({
			name,
			rowType,
			fields: names(fields),
		})),
		[
			{
				name: 'Доп_Реквизиты',
				rowType: 'Catalog_Товары_2024_Доп_Реквизиты_RowType',
				fields: ['Ref_Key', 'LineNumber', 'Значение'],
			},
			// Its row type is missing from the document: no fields, so no row key passes validation.
			{ name: 'Архив', rowType: 'Catalog_Товары_2024_Архив_RowType', fields: [] },
		],
	);
	assert.deepEqual(tabularSections(model, 'Catalog_Нет'), []);
});

test('functions are indexed by binding type, and slices are found on _RecordType', () => {
	const model = fixture('edge-cases.xml');
	const slice = found(model, 'InformationRegister_Цены_2', 'SliceLast');
	assert.equal(slice.set, 'InformationRegister_Цены_2_RecordType');
	assert.deepEqual(slice.fn, {
		name: 'SliceLast',
		bindingType: 'InformationRegister_Цены_2_RecordType',
		sideEffecting: false,
		params: [
			{ name: 'Condition', type: 'Edm.String' },
			{ name: 'Period', type: 'Edm.DateTime' },
		],
		returnType: 'Collection(InformationRegister_Цены_2_RecordType)',
	});
	assert.equal(found(model, 'InformationRegister_Цены_2', 'SliceFirst').set, slice.set);
	// The same name on another register, bound to the set itself.
	assert.equal(
		found(model, 'InformationRegister_Курсы_1', 'SliceLast').set,
		'InformationRegister_Курсы_1',
	);
	assert.equal(findFunction(model, 'InformationRegister_пр_Очередь_11_0', 'SliceLast'), undefined);
	assert.equal(findFunction(model, 'Catalog_Нет', 'SliceLast'), undefined);
	assert.deepEqual(functionsOf(model, 'InformationRegister_Цены_2'), []);

	const actions = functionsOf(model, 'Document_Заказ_1');
	assert.deepEqual(
		actions.map((fn) => [fn.name, fn.sideEffecting, fn.returnType]),
		[
			['Post', true, undefined],
			// No IsSideEffecting attribute: the EDM default, true.
			['Пересчитать', true, undefined],
		],
	);
	assert.deepEqual(actions[0].params, [{ name: 'PostingModeOperational', type: 'Edm.Boolean' }]);
	// Ping has no bindingParameter, so it is not indexed at all.
	const indexed = [...model.functionsByBinding.values()].flat().map((fn) => fn.name);
	assert.ok(!indexed.includes('Ping'));
});

test('navigation targets follow the association end named by ToRole', () => {
	const model = fixture('edge-cases.xml');
	assert.equal(navigationTargetSet(model, 'Catalog_Товары_2024', 'Parent'), 'Catalog_Товары_2024');
	// The target end is listed first and its role is not "End".
	assert.equal(navigationTargetSet(model, 'Catalog_Товары_2024', 'Склад'), 'Catalog_Склады_3');
	const records = registerRecordSet(model, 'InformationRegister_Цены_2');
	assert.equal(navigationTargetSet(model, records, 'Товар'), 'Catalog_Товары_2024');
	// Registers keep navigation on the record type only.
	assert.equal(navigationTargetSet(model, 'InformationRegister_Цены_2', 'Товар'), undefined);
	assert.equal(navigationTargetSet(model, 'Catalog_Товары_2024', 'Поставщик'), undefined);
	assert.equal(navigationTargetSet(model, 'Catalog_Товары_2024', 'Нет'), undefined);
	assert.equal(navigationTargetSet(model, 'Catalog_Нет', 'Parent'), undefined);
	const type = entityTypeOf(model, 'Catalog_Товары_2024');
	assert.deepEqual(type.navigation[1], {
		name: 'Склад',
		relationship: 'Catalog_Товары_2024_Склад',
		toRole: 'Owner',
	});
});

test('parsing is lenient: unknown elements are skipped', () => {
	const model = fixture('edge-cases.xml');
	assert.equal(model.namespace, 'StandardODATA');
	const props = entityTypeOf(model, 'Catalog_Товары_2024').properties;
	// Unknown children (Documentation) leave no trace; a missing Nullable means true.
	assert.deepEqual(props.slice(0, 2), [
		{ name: 'Ref_Key', type: 'Edm.Guid', nullable: false },
		{ name: 'Description', type: 'Edm.String', nullable: true },
	]);
	assert.equal(
		props.find((p) => p.name === 'Доп_Реквизиты')?.type,
		'Collection(Catalog_Товары_2024_Доп_Реквизиты_RowType)',
	);
	assert.deepEqual(
		[...model.associationEnds.keys()],
		[
			'Catalog_Товары_2024_Parent',
			'Catalog_Товары_2024_Склад',
			'InformationRegister_Цены_2_RecordType_Товар',
		],
	);
	assert.equal(model.entitySets.size, 16);
	assert.equal(model.complexTypes.size, 6);
});

test('composite fields are text fields with a _Type sibling', () => {
	const model = fixture('edge-cases.xml');
	// Вес_Type has no Вес, so it is no companion.
	assert.deepEqual([...compositeFields(entityTypeOf(model, 'Catalog_Товары_2024'))], ['Основание']);
	const records = entityTypeOf(model, 'AccumulationRegister_Остатки_2_RecordType');
	assert.deepEqual([...compositeFields(records)], ['Recorder', 'Партия']);
});

test('names that are special on plain objects stay plain data (I12)', () => {
	const model = fixture('edge-cases.xml');
	assert.deepEqual(names(entityTypeOf(model, '__proto__').properties), [
		'constructor',
		'prototype',
	]);
	assert.deepEqual(entityTypeOf(model, '__proto__').keys, ['constructor']);
	assert.equal(setKind('__proto__'), 'unknown');
	assert.equal(Object.getPrototypeOf({}), Object.prototype);
	assert.equal(({} as Record<string, unknown>).constructor, Object);
});

test('register dimensions drop resources, _Type companions and platform fields', () => {
	const model = fixture('edge-cases.xml');
	const balance = found(model, 'AccumulationRegister_Остатки_2', 'Balance').fn;
	assert.deepEqual(names(functionFields(model, balance)), [
		'Товар_Key',
		'Партия',
		'КоличествоBalance',
		'Партия_Type',
	]);
	assert.deepEqual(registerDimensions(model, 'AccumulationRegister_Остатки_2', balance), [
		'Товар',
		'Партия',
	]);
	// Without a function: the record set's type, where resources are not marked.
	assert.deepEqual(registerDimensions(model, 'AccumulationRegister_Остатки_2'), [
		'Товар',
		'Партия',
		'Количество',
	]);
	assert.deepEqual(registerDimensions(model, 'InformationRegister_пр_Очередь_11_0'), [
		'Идентификатор',
		'Состояние',
	]);
	// With a single recorder type the platform publishes Recorder_Key, not Recorder and Recorder_Type.
	const output = 'AccumulationRegister_Выпуск_1';
	const outputTurnovers = found(model, output, 'Turnovers').fn;
	assert.deepEqual(registerDimensions(model, output, outputTurnovers), ['Изделие']);
	assert.deepEqual(registerDimensions(model, output), ['Изделие', 'Количество']);
	const turnovers = found(model, 'AccumulationRegister_Остатки_2', 'Turnovers').fn;
	assert.throws(() => functionFields(model, turnovers), failsWith('NAME_NOT_FOUND', /Turnovers/));
	const post = found(model, 'Document_Заказ_1', 'Post').fn;
	assert.throws(() => functionFields(model, post), failsWith('NAME_NOT_FOUND'));
});

test('entityTypeOf names a missing set, and refuses what is not a 1C name', () => {
	const model = fixture('edge-cases.xml');
	assert.throws(
		() => entityTypeOf(model, 'Catalog_Нет'),
		failsWith('NAME_NOT_FOUND', /Catalog_Нет .*ask your 1C partner to add it/),
	);
	assert.throws(() => entityTypeOf(model, 'Catalog_A(guid)'), failsWith('INVALID_INPUT'));
	assert.throws(() => entityTypeOf(model, ''), failsWith('INVALID_INPUT'));
	assert.equal(
		registerRecordSet(model, 'InformationRegister_пр_Очередь_11_0'),
		'InformationRegister_пр_Очередь_11_0',
	);
	assert.equal(
		registerRecordSet(model, 'InformationRegister_Цены_2'),
		'InformationRegister_Цены_2_RecordType',
	);
});

test('setKind and isRecordTypeSet read the set name prefix', () => {
	const kinds: Array<[string, string]> = [
		['Catalog_Номенклатура', 'catalog'],
		['Document_ЗаказКлиента', 'document'],
		['Document_ЗаказКлиента_Товары', 'document'],
		['DocumentJournal_Взаимодействия', 'documentJournal'],
		['Constant_ОсновнаяВалюта', 'constant'],
		['ExchangePlan_Обмен_11_0_Розница_1_0', 'exchangePlan'],
		['ChartOfCharacteristicTypes_ВидыСубконто', 'chartOfCharacteristicTypes'],
		['ChartOfAccounts_Хозрасчетный', 'chartOfAccounts'],
		['ChartOfCalculationTypes_Начисления', 'chartOfCalculationTypes'],
		['InformationRegister_ЦеныНоменклатуры_RecordType', 'informationRegister'],
		['AccumulationRegister_ТоварыНаСкладах', 'accumulationRegister'],
		['AccountingRegister_Хозрасчетный', 'accountingRegister'],
		['CalculationRegister_Начисления', 'calculationRegister'],
		['BusinessProcess_Согласование', 'businessProcess'],
		['Task_ЗадачаИсполнителя', 'task'],
		['catalog_Номенклатура', 'unknown'],
		['Номенклатура', 'unknown'],
	];
	assert.deepEqual(
		kinds.map(([set]) => [set, setKind(set)]),
		kinds,
	);
	assert.equal(isRecordTypeSet('InformationRegister_ЦеныНоменклатуры_RecordType'), true);
	assert.equal(isRecordTypeSet('InformationRegister_ЦеныНоменклатуры'), false);
});

test('the real-shaped Trade Management fixture resolves its register shapes', () => {
	const model = fixture('ut-shape.xml');
	const stock = 'AccumulationRegister_ТоварыНаСкладах';
	const prices = 'InformationRegister_ЦеныНоменклатуры';
	const rates = 'InformationRegister_КурсыВалют';
	const ledger = 'AccountingRegister_Хозрасчетный';

	for (const register of [stock, prices, ledger]) {
		assert.equal(registerRecordSet(model, register), `${register}_RecordType`);
		assert.deepEqual(names(entityTypeOf(model, register).properties), [
			'Recorder',
			'RecordSet',
			'Recorder_Type',
		]);
	}
	assert.equal(registerRecordSet(model, rates), rates);

	const balance = found(model, stock, 'Balance');
	assert.equal(balance.set, stock);
	assert.deepEqual(names(functionFields(model, balance.fn)), [
		'Номенклатура_Key',
		'Характеристика_Key',
		'Склад_Key',
		'ВНаличииBalance',
		'ВРезервеСоСкладаBalance',
	]);
	const dimensions = ['Номенклатура', 'Характеристика', 'Склад'];
	assert.deepEqual(registerDimensions(model, stock, balance.fn), dimensions);
	for (const name of ['Turnovers', 'BalanceAndTurnovers']) {
		const fn = found(model, stock, name);
		assert.equal(fn.set, stock);
		assert.deepEqual(registerDimensions(model, stock, fn.fn), dimensions, name);
	}

	const slice = found(model, prices, 'SliceLast');
	assert.equal(slice.set, `${prices}_RecordType`);
	assert.deepEqual(
		slice.fn.params.map((p) => p.name),
		['Condition', 'Period'],
	);
	assert.ok(names(functionFields(model, slice.fn)).includes('Цена'));
	assert.equal(found(model, prices, 'SliceFirst').set, `${prices}_RecordType`);
	assert.equal(found(model, rates, 'SliceLast').set, rates);
	assert.equal(findFunction(model, stock, 'SliceLast'), undefined);
	assert.equal(findFunction(model, prices, 'Balance'), undefined);

	const ledgerBalance = found(model, ledger, 'Balance');
	assert.deepEqual(
		ledgerBalance.fn.params.map((p) => p.name),
		['AccountCondition', 'Condition', 'Dimensions', 'ExtraDimensions', 'Period'],
	);
	assert.deepEqual(registerDimensions(model, ledger, ledgerBalance.fn), ['Организация', 'Валюта']);
	const ledgerFields = names(functionFields(model, ledgerBalance.fn));
	assert.ok(ledgerFields.includes('ExtDimension1') && ledgerFields.includes('КоличествоBalanceDr'));

	const priceRecords = registerRecordSet(model, prices);
	assert.equal(navigationTargetSet(model, priceRecords, 'ВидЦены'), 'Catalog_ВидыЦен');
	assert.equal(
		navigationTargetSet(model, registerRecordSet(model, stock), 'Склад'),
		'Catalog_Склады',
	);
	assert.equal(
		navigationTargetSet(model, registerRecordSet(model, ledger), 'AccountDr'),
		'ChartOfAccounts_Хозрасчетный',
	);
	assert.equal(navigationTargetSet(model, stock, 'Склад'), undefined);

	assert.equal(isTabularSection(model, 'Document_ЗаказКлиента_Товары'), true);
	assert.equal(isTabularSection(model, 'ChartOfAccounts_Хозрасчетный_ExtDimensionTypes'), true);
	assert.equal(isTabularSection(model, `${stock}_RecordType`), false);
	assert.deepEqual(names(tabularSections(model, 'Document_ЗаказКлиента')), ['Товары']);
	assert.deepEqual(
		functionsOf(model, 'Document_ЗаказКлиента').map((fn) => [fn.name, fn.sideEffecting]),
		[
			['Post', true],
			['Unpost', true],
		],
	);
});

test('a DOCTYPE or a document that is not EDMX is BAD_RESPONSE', () => {
	const doctype =
		'<?xml version="1.0"?><!DOCTYPE edmx:Edmx [<!ENTITY x "y">]>' +
		'<edmx:Edmx xmlns:edmx="http://schemas.microsoft.com/ado/2007/06/edmx"/>';
	assert.throws(
		() => parseMetadata(doctype),
		failsWith('BAD_RESPONSE', /DOCTYPE and ENTITY declarations are not allowed/),
	);
	const service =
		'<?xml version="1.0"?><service xmlns="http://www.w3.org/2007/app"><workspace/></service>';
	assert.throws(() => parseMetadata(service), failsWith('BAD_RESPONSE', /not an EDMX document/));
	assert.throws(() => parseMetadata(''), failsWith('BAD_RESPONSE'));
});

test('getModel loads $metadata as XML once and serves the cache after', T, async (t) => {
	const mock = await start(t);
	const { ctx } = clientFor(mock, 'load');
	const model = await getModel(ctx);
	assert.ok(model.entitySets.has('Catalog_Номенклатура'));
	assert.equal(await getModel(ctx), model);

	const requests = mock.log.filter((entry) => entry.path.endsWith('/$metadata'));
	assert.equal(requests.length, 1);
	assert.equal(requests[0].method, 'GET');
	assert.equal(requests[0].path, `${TRADE_BASE}/odata/standard.odata/$metadata`);
	assert.equal(requests[0].headers.accept, 'application/xml');
	assert.deepEqual(requests[0].params, []);
});

test('in tool mode a cold cache still loads a $metadata over 4 MiB', T, async (t) => {
	const mock = await start(t, { oversizeBytes: MAX_BYTES_TOOL + 1024 * 1024 });
	const { fn, ctx } = clientFor(mock, 'tool-cold', true);
	const model = await getModel(ctx);
	assert.ok(model.entitySets.has('AccumulationRegister_ТоварыНаСкладах'));
	assert.ok(model.complexTypes.has('Padding_1'));
	assert.equal(fn.requests.length, 1);
	assert.equal(fn.requests[0].options.timeout, TIMEOUT_METADATA_MS);
	assert.equal(fn.requests[0].options.maxResponseBodyBytes, MAX_BYTES_METADATA);
});

test('a cached model expires after METADATA_TTL_MS', T, async (t) => {
	t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
	const mock = await start(t);
	const { ctx } = clientFor(mock, 'ttl');
	const first = await getModel(ctx);
	t.mock.timers.tick(METADATA_TTL_MS - 1);
	assert.equal(await getModel(ctx), first);
	assert.equal(metadataRequests(mock), 1);
	t.mock.timers.tick(1);
	assert.notEqual(await getModel(ctx), first);
	assert.equal(metadataRequests(mock), 2);
});

test(
	'the cache holds METADATA_CACHE_ENTRIES credentials and evicts the least recently used',
	T,
	async (t) => {
		const mock = await start(t);
		const contexts = Array.from({ length: METADATA_CACHE_ENTRIES + 1 }, (_, i) =>
			clientFor(mock, `lru-${i}`),
		);
		for (const { ctx } of contexts.slice(0, METADATA_CACHE_ENTRIES)) await getModel(ctx);
		// A hit makes lru-0 the most recently used, so lru-1 is the one to go.
		await getModel(contexts[0].ctx);
		await getModel(contexts[METADATA_CACHE_ENTRIES].ctx);
		assert.equal(metadataRequests(mock), METADATA_CACHE_ENTRIES + 1);
		await getModel(contexts[0].ctx);
		assert.equal(metadataRequests(mock), METADATA_CACHE_ENTRIES + 1);
		await getModel(contexts[1].ctx);
		assert.equal(metadataRequests(mock), METADATA_CACHE_ENTRIES + 2);
	},
);

test(
	'a description without any object is not kept: somebody is about to publish them',
	T,
	async (t) => {
		const mock = await start(t, { failNext: { status: 200, body: edmx(EMPTY_MODEL) } });
		const { ctx } = clientFor(mock, 'empty');
		assert.equal((await getModel(ctx)).entitySets.size, 0);
		assert.ok((await getModel(ctx)).entitySets.has('Catalog_Номенклатура'));
		await getModel(ctx);
		assert.equal(metadataRequests(mock), 2);
	},
);

test('concurrent loads share one request', T, async (t) => {
	const mock = await start(t, { slowMs: 200 });
	const { ctx } = clientFor(mock, 'shared');
	const [a, b, c] = await Promise.all([getModel(ctx), getModel(ctx), getModel(ctx)]);
	assert.equal(a, b);
	assert.equal(b, c);
	assert.equal(metadataRequests(mock), 1);
});

test('a failed load is shared by its waiters but not cached', T, async (t) => {
	const mock = await start(t, { slowMs: 100, failNext: { status: 500 } });
	const { ctx } = clientFor(mock, 'failure');
	const results = await Promise.allSettled([getModel(ctx), getModel(ctx)]);
	for (const result of results) {
		if (result.status !== 'rejected') assert.fail('the load should fail');
		failsWith('SERVER_ERROR')(result.reason);
	}
	assert.equal(metadataRequests(mock), 1);
	const model = await getModel(ctx);
	assert.ok(model.entitySets.has('Catalog_Номенклатура'));
	assert.equal(metadataRequests(mock), 2);
});

test(
	'stopping the execution that started a shared load fails only that execution',
	T,
	async (t) => {
		const mock = await start(t, { slowMs: 300 });
		const raw = { baseUrl: `${mock.url}${TRADE_BASE}`, username: 'n8n', password: 'secret' };
		const stop = new AbortController();
		const stopped: ClientContext = {
			fn: createExecuteContext({ credentials: { oneCODataApi: raw }, abortSignal: stop.signal }),
			creds: { ...normalizeCredentials(raw), cacheKey: 'stopped' },
			toolMode: false,
		};
		const loads = Promise.allSettled([getModel(stopped), getModel(clientFor(mock, 'stopped').ctx)]);
		await delay(100);
		stop.abort();
		const [first, second] = await loads;
		if (first.status !== 'rejected') assert.fail('the stopped execution should fail');
		failsWith('CANCELLED')(first.reason);
		if (second.status !== 'fulfilled') assert.fail(`the other execution failed: ${second.reason}`);
		assert.ok(second.value.entitySets.has('Catalog_Номенклатура'));
		assert.equal(metadataRequests(mock), 2);
	},
);
