import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { test } from 'node:test';
import type {
	IDataObject,
	INodeParameters,
	INodeProperties,
	INodePropertyOptions,
} from 'n8n-workflow';
import { NodeApiError, NodeHelpers, NodeOperationError } from 'n8n-workflow';
import { loadOptions } from '../../nodes/OneC/loadOptions';
import { MESSAGES } from '../../nodes/shared/odata/errors';
import { createLoadOptionsContext } from '../helpers/fake-context.cjs';
import { oneCV2 } from '../helpers/one-c.cjs';
import type { ExtensionSettings, MockExtension } from '../mock/extension-server.cjs';
import { SERVICE, startMockExtension } from '../mock/extension-server.cjs';
import { TRADE_BASE } from '../mock/odata-server.cjs';

const T = { timeout: 15_000 };

const REPORT = 'ОстаткиТоваров';
const ORDERS = 'Document_ЗаказКлиента';
const OF_REPORT = ['getReportVariants', 'getReportParameters', 'getReportFilterFields'] as const;

async function start(t: TestContext, settings?: ExtensionSettings): Promise<MockExtension> {
	const mock = await startMockExtension(settings);
	t.after(() => mock.close());
	return mock;
}

async function list(
	mock: MockExtension,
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

// ---- The lists the extension gives ----

test('getReports lists the reports by title, with the 1C name as value', T, async (t) => {
	const mock = await start(t);
	assert.deepEqual(await list(mock, 'getReports'), [
		{
			name: 'Balanță de verificare',
			value: 'ОборотнаяВедомость',
			description: 'ОборотнаяВедомость',
		},
		{ name: 'Depozite', value: 'СписокСкладов', description: 'СписокСкладов' },
		{ name: 'Stocuri: «Остатки товаров»', value: REPORT, description: REPORT },
	]);
	assert.deepEqual(
		mock.log.map(({ method, url }) => `${method} ${url}`),
		[`GET ${SERVICE}reports`],
	);
	assert.equal(mock.odata.log.length, 0);
});

test('the lists of a report keep the order of 1C; an empty title gives the name', T, async (t) => {
	const mock = await start(t);
	assert.deepEqual(await list(mock, 'getReportVariants', { report: REPORT }), [
		{ name: 'Standard', value: '', description: 'As 1C opens the report' },
		{ name: 'Остатки', value: 'Основной', description: 'Основной' },
		{ name: 'ПоСкладам', value: 'ПоСкладам', description: 'ПоСкладам' },
	]);
	assert.deepEqual(await list(mock, 'getReportParameters', { report: REPORT }), [
		{ name: 'Период', value: 'Период', description: 'Период' },
		{ name: 'Valuta', value: 'Валюта', description: 'Валюта' },
	]);
	assert.deepEqual(await list(mock, 'getReportFilterFields', { report: REPORT }), [
		{ name: 'Depozit', value: 'Склад', description: 'Склад' },
		{ name: 'Артикул', value: 'Номенклатура.Артикул', description: 'Номенклатура.Артикул' },
		{ name: 'Дата', value: 'Дата', description: 'Дата' },
		{ name: 'Дата оплаты', value: 'ДатаОплаты', description: 'ДатаОплаты' },
	]);
	for (const { method, url } of mock.log) {
		assert.equal(`${method} ${url}`, `GET ${SERVICE}report?name=${encodeURIComponent(REPORT)}`);
	}
	for (const method of OF_REPORT) {
		const names = await list(mock, method, { report: 'ОборотнаяВедомость' });
		assert.equal(names.length, method === 'getReportVariants' ? 1 : 0, method);
	}
});

test('getPrintForms lists the forms of the chosen object', T, async (t) => {
	const mock = await start(t);
	assert.deepEqual(await list(mock, 'getPrintForms', { entitySet: ORDERS }), [
		{
			name: 'Счёт на оплату / Cont de plată',
			value: 'СчетНаОплату',
			description: 'СчетНаОплату',
		},
		{ name: 'Factură în limba română', value: 'СчетНаОплату#2', description: 'СчетНаОплату#2' },
		{ name: 'Договор', value: 'Договор', description: 'Договор' },
	]);
	assert.equal(mock.log[0].url, `${SERVICE}printforms?type=${encodeURIComponent(ORDERS)}`);
	assert.deepEqual(await list(mock, 'getPrintForms', { entitySet: 'Catalog_Склады' }), []);
});

test(
	'without a report or an object chosen, or with an expression, nothing is asked',
	T,
	async (t) => {
		const mock = await start(t);
		for (const value of [undefined, '', '={{ $json.name }}']) {
			for (const method of OF_REPORT) {
				assert.deepEqual(await list(mock, method, { report: value }), []);
			}
			assert.deepEqual(await list(mock, 'getPrintForms', { entitySet: value }), []);
		}
		assert.equal(mock.log.length, 0);
	},
);

test('a name with a plus, spaces, quotes and any letters arrives whole', T, async (t) => {
	const mock = await start(t);
	const name = 'Отчёт + «Șapte» "x" & y=1#';
	await assert.rejects(list(mock, 'getReportVariants', { report: name }), {
		message: `1C has no report ${name}.`,
	});
	assert.deepEqual(mock.log[0].query, { name });
	assert.match(mock.log[0].url, /%20%2B%20.*%20%26%20y%3D1%23$/);
});

test('a list that fails says why, and shows neither the password nor the request', T, async (t) => {
	const mock = await start(t);
	const cases: Array<[ExtensionSettings, RegExp]> = [
		[{ service: 'missing' }, /^This needs the Polidataverse extension in 1C/],
		[{ service: 'noRole' }, /^The 1C user may not use the extension\. .*n8n_Доступ/],
		[{ service: 'ready', knows: ['GET info'] }, /^The extension has no action "GET /],
		[{ knows: undefined, failNext: { status: 200, body: '<html>' } }, /could not read\.$/],
		[{ failNext: { status: 200, body: { reports: 'x', printForms: {} } } }, /could not read\.$/],
		[{ failNext: { status: 503 } }, /^1C is unavailable right now/],
	];
	for (const [settings, message] of cases) {
		for (const method of ['getReports', 'getPrintForms'] as const) {
			mock.set(settings);
			await assert.rejects(list(mock, method, { entitySet: ORDERS }), (error: unknown) => {
				assert.ok(error instanceof NodeApiError || error instanceof NodeOperationError);
				assert.match(error.message, message);
				const shown = JSON.stringify(error);
				assert.ok(!shown.includes('Basic ') && !shown.includes('secret'), shown);
				return true;
			});
		}
	}
	mock.set({ noLibrary: true });
	await assert.rejects(list(mock, 'getPrintForms', { entitySet: ORDERS }), {
		message: 'This 1C configuration has no standard print subsystem.',
	});
	mock.set({ failNext: { status: 200, body: { variants: null } } });
	await assert.rejects(list(mock, 'getReportVariants', { report: REPORT }), {
		message: MESSAGES.BAD_RESPONSE,
	});
});

// ---- The form of version 1 and of version 2 ----

type Version = 1 | 2;
type Values = Record<string, unknown>;

const { description } = oneCV2;
const { properties } = description;

/** `[resource, operation]` for every operation of the node. */
const OPERATIONS = properties
	.filter(({ name }) => name === 'operation')
	.flatMap(({ displayOptions, options = [] }) =>
		(options as INodePropertyOptions[]).map(({ value }): [string, string] => [
			String(displayOptions?.show?.resource?.[0]),
			String(value),
		]),
	);

/** The fields of an operation, whatever other fields they depend on. */
function form(version: Version, resource: string, operation: string): INodeProperties[] {
	const given: Values = { resource, operation, '@version': version };
	return properties.filter(({ name, displayOptions }) => {
		if (name === 'resource' || name === 'operation') return false;
		const show = (displayOptions?.show ?? {}) as Record<string, unknown[]>;
		return Object.entries(given).every(([key, value]) => show[key]?.includes(value) ?? true);
	});
}

function optionsOf(resource: string, operation: string): INodeProperties[] {
	const lists = form(2, resource, operation).filter(({ name }) => name === 'options');
	assert.ok(lists.length <= 1, `${resource}.${operation} has ${lists.length} Options lists`);
	return (lists[0]?.options ?? []) as INodeProperties[];
}

const names = (list: INodeProperties[]) => [...new Set(list.map(({ name }) => name))].sort();

/** What n8n gives the node at run time: hidden values are gone, defaults are filled in. */
function atRunTime(version: Version, values: Values): INodeParameters {
	const node = { typeVersion: version };
	const filled = NodeHelpers.getNodeParameters(
		properties,
		values as INodeParameters,
		true,
		false,
		node,
		description,
	);
	assert.ok(filled);
	return filled;
}

test('version 2 has every field of version 1, on the form or under Options', () => {
	assert.ok(OPERATIONS.length > 25, String(OPERATIONS.length));
	for (const [resource, operation] of OPERATIONS) {
		const second = names([...form(2, resource, operation), ...optionsOf(resource, operation)]);
		const lost = names(form(1, resource, operation)).filter((name) => !second.includes(name));
		assert.deepEqual(lost, [], `${resource}.${operation}`);
	}
});

test('only these fields are new in version 2, and version 1 shows none of them', () => {
	const added: Record<string, string[]> = {};
	for (const [resource, operation] of OPERATIONS) {
		const first = names(form(1, resource, operation));
		assert.ok(!first.includes('options'), `${resource}.${operation}`);
		const second = names([...form(2, resource, operation), ...optionsOf(resource, operation)]);
		const extra = second.filter((name) => name !== 'options' && !first.includes(name));
		if (extra.length > 0) added[`${resource}.${operation}`] = extra;
	}
	const lists = ['allowedOnly', 'includeTables', 'names', 'skip'];
	assert.deepEqual(added, {
		'record.create': ['columns', 'dataMode', 'postDocument'],
		'record.get': ['includeTables', 'names'],
		'record.getMany': lists,
		'record.saveTogether': ['checkRequired'],
		'record.search': lists,
		'record.update': ['columns', 'dataMode', 'repost'],
		'register.balance': ['allowedOnly', 'names'],
		'register.balanceAndTurnovers': ['allowedOnly', 'names'],
		'register.getRecords': ['allowedOnly', 'names', 'skip'],
		'register.sliceFirst': ['allowedOnly', 'names'],
		'register.sliceLast': ['allowedOnly', 'names'],
		'register.turnovers': ['allowedOnly', 'names'],
	});
});

test('an option is listed once, by title, not on the form too, with its default of version 1', () => {
	for (const [resource, operation] of OPERATIONS) {
		const place = `${resource}.${operation}`;
		const options = optionsOf(resource, operation);
		const own = options.map(({ name }) => name);
		assert.equal(new Set(own).size, own.length, place);
		const titles = options.map(({ displayName }) => displayName);
		assert.deepEqual(
			titles,
			[...titles].sort((a, b) => a.localeCompare(b)),
			place,
		);
		const onForm = names(form(2, resource, operation));
		assert.deepEqual(
			own.filter((name) => onForm.includes(name)),
			[],
			place,
		);
		for (const option of options) {
			const before = form(1, resource, operation).find(({ name }) => name === option.name);
			if (before) assert.deepEqual(option.default, before.default, `${place}: ${option.name}`);
		}
	}
});

test('with the same choices both versions keep the same values at run time', () => {
	const choices: Values[] = ['accumulation', 'accounting', 'none'].flatMap((stockSource) =>
		['sliceLast', 'none'].flatMap((priceSource) =>
			['yesNo', 'exact', 'bands'].map((stockDisplay) => ({
				stockSource,
				priceSource,
				stockDisplay,
			})),
		),
	);
	const isNew = new Set([
		...['options', 'names', 'allowedOnly', 'skip', 'includeTables', 'postDocument', 'repost'],
		...['checkRequired', 'dataMode', 'columns'],
	]);
	let compared = 0;
	for (const [resource, operation] of OPERATIONS) {
		const options = optionsOf(resource, operation);
		const given = resource === 'product' ? choices : [{ dataMode: 'json' }];
		for (const choice of given) {
			const values: Values = { resource, operation, ...choice };
			const chosen = Object.fromEntries(
				options.map((option) => [option.name, values[option.name] ?? option.default]),
			);
			const first = atRunTime(1, values);
			const second = atRunTime(2, { ...values, options: chosen });
			const flat = { ...second, ...(second.options as INodeParameters | undefined) };
			const kept = Object.fromEntries(Object.entries(flat).filter(([name]) => !isNew.has(name)));
			assert.deepEqual(kept, first, JSON.stringify(values));
			compared += Object.keys(first).length;
		}
	}
	assert.ok(compared > 300, String(compared));
});

test('Low Stock Threshold counts only with the bands of Stock Display', () => {
	const check = { resource: 'product', operation: 'checkAvailability' };
	const threshold = (values: Values, options: Values) =>
		(atRunTime(2, { ...check, ...values, options }).options as Values).lowStockThreshold;
	const bands = { stockDisplay: 'bands', lowStockThreshold: 3 };
	assert.equal(threshold({}, bands), 3);
	assert.equal(threshold({ stockSource: 'accounting' }, bands), 3);
	assert.equal(threshold({ stockSource: 'none' }, bands), undefined);
	assert.equal(threshold({}, { ...bands, stockDisplay: 'exact' }), undefined);
	assert.equal(threshold({}, { lowStockThreshold: 3 }), undefined);
	const first = (stockDisplay: string) =>
		atRunTime(1, { ...check, stockDisplay, lowStockThreshold: 3 }).lowStockThreshold;
	assert.equal(first('bands'), 3);
	assert.equal(first('exact'), undefined);
});

test('every condition of an option names a field that version 2 has at that place', () => {
	let conditions = 0;
	for (const [resource, operation] of OPERATIONS) {
		const options = optionsOf(resource, operation);
		const [onForm, inList] = [names(form(2, resource, operation)), names(options)];
		for (const { name, displayOptions } of options) {
			for (const key of Object.keys(displayOptions?.show ?? {})) {
				const found = key.startsWith('/') ? onForm.includes(key.slice(1)) : inList.includes(key);
				assert.ok(found, `${resource}.${operation}: ${name} depends on ${key}`);
				conditions++;
			}
		}
	}
	assert.ok(conditions > 15, String(conditions));
});

test('the form shows only what fits the chosen format and type', () => {
	const shown = (values: Values) => Object.keys(atRunTime(2, values));
	const report = { resource: 'report', operation: 'run' };
	const print = { resource: 'printForm', operation: 'print' };
	for (const [values, limit, field] of [
		[{ ...report, reportFormat: 'rows' }, true, false],
		[{ ...report, reportFormat: 'cells' }, true, false],
		[{ ...report, reportFormat: 'pdf' }, false, true],
		[{ ...report, reportFormat: 'xlsx' }, false, true],
		[{ ...print, printFormat: 'cells' }, false, false],
		[{ ...print, printFormat: 'pdf' }, false, true],
	] as Array<[Values, boolean, boolean]>) {
		const list = shown(values);
		assert.equal(list.includes('limit'), limit, JSON.stringify(values));
		assert.equal(list.includes('binaryPropertyName'), field, JSON.stringify(values));
	}
	const rows = ['record', 'text'].map((type) => ({ name: 'P', type, object: 'Catalog_X' }));
	const { queryParameters } = atRunTime(2, {
		resource: 'query',
		operation: 'run',
		queryParameters: { parameters: rows },
	});
	assert.deepEqual(queryParameters, {
		parameters: [
			{ name: 'P', type: 'record', object: 'Catalog_X', value: '' },
			{ name: 'P', type: 'text', value: '' },
		],
	});
});

test('each form that needs the extension says so, and no other', () => {
	const needing = ['query', 'report', 'printForm', 'file'];
	for (const version of [1, 2] as const) {
		for (const [resource, operation] of OPERATIONS) {
			const notice = names(form(version, resource, operation)).includes('extensionNotice');
			const expected = needing.includes(resource) || operation === 'saveTogether';
			assert.equal(notice, expected, `${resource}.${operation}`);
		}
	}
});
