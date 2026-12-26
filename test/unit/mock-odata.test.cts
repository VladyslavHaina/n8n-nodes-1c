import assert from 'node:assert/strict';
import http from 'node:http';
import type { TestContext } from 'node:test';
import { test } from 'node:test';
import { compileFilter, FilterError, parseLiteral } from '../mock/odata-filter.cjs';
import type { Row } from '../mock/odata-model.cjs';
import type { MockOData, MockODataOptions } from '../mock/odata-server.cjs';
import { EMPTY_BASE, IDS, startMockOData, TRADE_BASE } from '../mock/odata-server.cjs';

// Parsed JSON answers are read field by field in the assertions.
type Json = any;

const T = { timeout: 15_000 };
const ODATA = `${TRADE_BASE}/odata/standard.odata/`;
const STOCK = 'AccumulationRegister_ТоварыНаСкладах';
const PRICES = 'InformationRegister_ЦеныНоменклатуры_RecordType';
const SAMSUNG = `Номенклатура_Key eq guid'${IDS.samsung}'`;
const NEW_KEY = '0b2d7a5e-1c4a-41ef-80c4-00155d0a0b99';

function basic(user: string, password: string, encoding: BufferEncoding = 'utf8'): string {
	return `Basic ${Buffer.from(`${user}:${password}`, encoding).toString('base64')}`;
}

async function start(t: TestContext, options: MockODataOptions = {}): Promise<MockOData> {
	const mock = await startMockOData(options);
	t.after(() => mock.close());
	return mock;
}

/** Path and query as our client sends them: WHATWG pathname plus search, values through encodeURIComponent. */
function target(path: string, query: Array<[string, string]> = []): string {
	const url = new URL(`http://mock${path}`);
	url.search = query.map(([name, value]) => `${name}=${encodeURIComponent(value)}`).join('&');
	return url.pathname + url.search;
}

interface Reply {
	status: number;
	headers: http.IncomingHttpHeaders;
	body: Buffer;
	text: string;
}

interface RequestOptions {
	body?: unknown;
	headers?: Record<string, string>;
	/** The Authorization value; null sends none. Default: n8n / secret. */
	auth?: string | null;
}

function request(
	mock: MockOData,
	method: string,
	path: string,
	options: RequestOptions = {},
): Promise<Reply> {
	const { hostname, port } = new URL(mock.url);
	const headers: Record<string, string> = { ...options.headers };
	const auth = options.auth === undefined ? basic('n8n', 'secret') : options.auth;
	if (auth !== null) headers.Authorization = auth;
	let payload: Buffer | undefined;
	if (options.body !== undefined) {
		payload = Buffer.from(
			typeof options.body === 'string' ? options.body : JSON.stringify(options.body),
			'utf8',
		);
		headers['Content-Type'] = headers['Content-Type'] ?? 'application/json; charset=utf-8';
	}
	return new Promise((resolve, reject) => {
		const req = http.request({ hostname, port, method, path, headers, agent: false }, (res) => {
			const chunks: Buffer[] = [];
			res.on('data', (chunk: Buffer) => chunks.push(chunk));
			res.on('error', reject);
			res.on('end', () => {
				const body = Buffer.concat(chunks);
				resolve({
					status: res.statusCode ?? 0,
					headers: res.headers,
					body,
					text: body.toString('utf8'),
				});
			});
		});
		req.on('error', reject);
		req.end(payload);
	});
}

/** An OData request on /trade with `$format=json` appended, as the client does. */
async function odata(
	mock: MockOData,
	method: string,
	path: string,
	query: Array<[string, string]> = [],
	options: RequestOptions = {},
) {
	const reply = await request(
		mock,
		method,
		target(ODATA + path, [...query, ['$format', 'json']]),
		options,
	);
	const json: Json = reply.text === '' ? undefined : JSON.parse(reply.text);
	return { status: reply.status, headers: reply.headers, json };
}

function errorCode(json: Json): string {
	return json['odata.error'].code;
}

interface XmlNode {
	name: string;
	attrs: Record<string, string>;
	children: XmlNode[];
	text: string;
}

/** A small well-formedness check: tags balance, attributes are quoted, text has no bare '&', one root. */
function parseXml(xml: string): XmlNode {
	const document: XmlNode = { name: '', attrs: {}, children: [], text: '' };
	const stack = [document];
	const token =
		/<\?[^?]*\?>|<!--[\s\S]*?-->|<\/([^\s>]+)\s*>|<([^\s/>!?]+)((?:\s+[^\s=/>]+="[^"<]*")*)\s*(\/?)>|([^<]+)/y;
	while (token.lastIndex < xml.length) {
		const at = token.lastIndex;
		const match = token.exec(xml);
		if (!match) throw new Error(`Malformed XML at ${at}: ${xml.slice(at, at + 60)}`);
		const [, close, open, attrs, selfClosing, text] = match;
		const top = stack[stack.length - 1];
		if (close !== undefined) {
			if (close !== top.name) throw new Error(`</${close}> closes <${top.name}>`);
			stack.pop();
		} else if (open !== undefined) {
			const node: XmlNode = { name: open, attrs: {}, children: [], text: '' };
			for (const [, name, value] of attrs.matchAll(/([^\s=]+)="([^"]*)"/g))
				node.attrs[name] = value;
			top.children.push(node);
			if (selfClosing === '') stack.push(node);
		} else if (text !== undefined) {
			if (/&(?!(?:lt|gt|amp|quot|apos|#\d+|#x[0-9a-fA-F]+);)/.test(text))
				throw new Error(`Bare & in ${text.slice(0, 60)}`);
			top.text += text;
		}
	}
	if (stack.length !== 1 || document.children.length !== 1 || document.text.trim() !== '') {
		throw new Error('The document is not one closed root element');
	}
	return document.children[0];
}

function all(node: XmlNode, name: string): XmlNode[] {
	return node.children.flatMap((child) =>
		child.name === name ? [child, ...all(child, name)] : all(child, name),
	);
}

function named(node: XmlNode, element: string, name: string): XmlNode {
	const found = all(node, element).find((n) => n.attrs.Name === name);
	assert.ok(found, `${element} ${name} is missing`);
	return found;
}

async function metadataXml(mock: MockOData, base = TRADE_BASE): Promise<Reply> {
	return request(mock, 'GET', target(`${base}/odata/standard.odata/$metadata`), {
		headers: { Accept: 'application/xml' },
	});
}

function orAlternatives(field: string, count: number): string {
	return Array.from(
		{ length: count },
		(_, i) => `${field} eq guid'00000000-0000-0000-0000-${String(i).padStart(12, '0')}'`,
	).join(' or ');
}

// --- $metadata ---

test('$metadata is well-formed XML with the real register shape', T, async (t) => {
	const mock = await start(t);
	const reply = await metadataXml(mock);
	assert.equal(reply.status, 200);
	assert.match(String(reply.headers['content-type']), /^application\/xml/);
	const root = parseXml(reply.text);
	assert.equal(root.name, 'edmx:Edmx');
	assert.equal(all(root, 'Schema')[0].attrs.Namespace, 'StandardODATA');
	const container = named(root, 'EntityContainer', 'EnterpriseV8');
	assert.equal(container.attrs['m:IsDefaultEntityContainer'], 'true');

	const properties = (type: string) =>
		all(named(root, 'EntityType', type), 'Property').map((p) => p.attrs.Name);
	const registerSet = named(root, 'EntityType', STOCK);
	assert.deepEqual(properties(STOCK), ['Recorder', 'RecordSet', 'Recorder_Type']);
	assert.equal(registerSet.attrs.OpenType, 'true');
	assert.equal(
		all(registerSet, 'Property')[1].attrs.Type,
		`Collection(StandardODATA.${STOCK}_RowType)`,
	);
	for (const field of [
		'Recorder',
		'Period',
		'RecordType',
		'Номенклатура_Key',
		'Склад_Key',
		'ВНаличии',
	]) {
		assert.ok(properties(`${STOCK}_RecordType`).includes(field), field);
	}
	const recordNavigation = all(
		named(root, 'EntityType', `${STOCK}_RecordType`),
		'NavigationProperty',
	).map((n) => n.attrs.Name);
	assert.deepEqual(recordNavigation, ['Номенклатура', 'Склад']);
	assert.equal(all(registerSet, 'NavigationProperty').length, 0);
	for (const suffix of ['RowType', 'Balance', 'Turnover', 'BalanceAndTurnover'])
		named(root, 'ComplexType', `${STOCK}_${suffix}`);
	assert.deepEqual(properties('InformationRegister_КурсыВалют'), [
		'Period',
		'Валюта_Key',
		'Курс',
		'Кратность',
	]);

	const functions = all(container, 'FunctionImport');
	const parameters = (fn: XmlNode) => all(fn, 'Parameter').map((p) => p.attrs.Name);
	const bound = (name: string, set: string) =>
		functions.find(
			(f) => f.attrs.Name === name && all(f, 'Parameter')[0].attrs.Type === `StandardODATA.${set}`,
		);
	assert.deepEqual(parameters(bound('Balance', STOCK) as XmlNode), [
		'bindingParameter',
		'Condition',
		'Dimensions',
		'Period',
	]);
	assert.equal(bound('Balance', STOCK)?.attrs.IsSideEffecting, 'false');
	assert.equal(bound('SliceLast', PRICES)?.attrs.ReturnType, `Collection(StandardODATA.${PRICES})`);
	assert.equal(bound('SliceLast', 'InformationRegister_ЦеныНоменклатуры'), undefined);
	assert.ok(bound('SliceFirst', 'InformationRegister_КурсыВалют'));
	assert.equal(bound('Balance', 'AccumulationRegister_Продажи'), undefined);
	assert.equal(bound('Post', 'Document_ЗаказКлиента')?.attrs.IsSideEffecting, 'true');
	const accounting = bound('Balance', 'AccountingRegister_Хозрасчетный') as XmlNode;
	assert.deepEqual(parameters(accounting), [
		'bindingParameter',
		'AccountCondition',
		'Condition',
		'Dimensions',
		'ExtraDimensions',
		'Period',
	]);
	const result = all(
		named(root, 'ComplexType', 'AccountingRegister_Хозрасчетный_Balance'),
		'Property',
	).map((p) => p.attrs.Name);
	for (const field of [
		'Account_Key',
		'ExtDimension1',
		'ExtDimension1_Type',
		'ExtDimension2_Type',
		'КоличествоBalanceDr',
		'СуммаBalanceDr',
	]) {
		assert.ok(result.includes(field), field);
	}
});

test(
	'$metadata has the edge cases: tabular sections, composite fields, navigation, odd names, duplicate enum',
	T,
	async (t) => {
		const mock = await start(t);
		const root = parseXml((await metadataXml(mock)).text);
		const sets = all(root, 'EntitySet').map((s) => s.attrs.Name);
		for (const set of [
			'Document_ЗаказКлиента_Товары',
			'InformationRegister_пр_Очередь_11_0',
			`${STOCK}_RecordType`,
		]) {
			assert.ok(sets.includes(set), set);
		}
		const order = named(root, 'EntityType', 'Document_ЗаказКлиента');
		const fields = all(order, 'Property');
		assert.equal(fields[fields.length - 1].attrs.Name, 'ДокументОснование_Type');
		assert.equal(
			fields.find((p) => p.attrs.Name === 'Товары')?.attrs.Type,
			'Collection(StandardODATA.Document_ЗаказКлиента_Товары_RowType)',
		);
		assert.deepEqual(
			all(named(root, 'EntityType', 'Document_ЗаказКлиента_Товары'), 'PropertyRef').map(
				(k) => k.attrs.Name,
			),
			['Ref_Key', 'LineNumber'],
		);
		const navigation = all(order, 'NavigationProperty').find((n) => n.attrs.Name === 'Контрагент');
		assert.deepEqual(navigation?.attrs, {
			Name: 'Контрагент',
			Relationship: 'StandardODATA.Document_ЗаказКлиента_Контрагент',
			FromRole: 'Begin',
			ToRole: 'End',
		});
		const ends = all(named(root, 'Association', 'Document_ЗаказКлиента_Контрагент'), 'End').map(
			(e) => e.attrs,
		);
		assert.deepEqual(ends, [
			{ Role: 'Begin', Type: 'StandardODATA.Document_ЗаказКлиента', Multiplicity: '*' },
			{ Role: 'End', Type: 'StandardODATA.Catalog_Контрагенты', Multiplicity: '0..1' },
		]);
		const enums = all(root, 'EnumType');
		assert.equal(enums.filter((e) => e.attrs.Name === 'AllowedLength').length, 2);
		assert.equal(named(root, 'EnumType', 'ТипыНоменклатуры').attrs.UnderlyingType, 'Edm.Int32');
	},
);

test('oversizeBytes pads $metadata with filler types, never one long text node', T, async (t) => {
	const size = 5 * 1024 * 1024;
	const mock = await start(t, { oversizeBytes: size });
	const reply = await metadataXml(mock);
	assert.ok(reply.body.length >= size);
	parseXml(reply.text);
	const longestText = reply.text
		.split(/<[^>]*>/)
		.reduce((longest, part) => Math.max(longest, part.length), 0);
	assert.ok(longestText < 1000, `longest text node ${longestText}`);
});

// --- filter evaluator ---

const FIELDS = new Map([
	['Code', 'Edm.String'],
	['Description', 'Edm.String'],
	['Ref_Key', 'Edm.Guid'],
	['Date', 'Edm.DateTime'],
	['Цена', 'Edm.Double'],
	['IsFolder', 'Edm.Boolean'],
	['Основание', 'Edm.String'],
	['Основание_Type', 'Edm.String'],
	['Товары', 'Collection(StandardODATA.Document_ЗаказКлиента_Товары_RowType)'],
]);
const ROWS: Row[] = [
	{
		Code: '1',
		Description: 'Mașină de spălat Bosch',
		Ref_Key: IDS.bosch,
		Date: '2026-11-01T00:00:00',
		Цена: 7499,
		IsFolder: false,
		Основание: IDS.orderDraft,
		Основание_Type: 'StandardODATA.Document_ЗаказКлиента',
	},
	{
		Code: '2',
		Description: 'Maşină de cusut Singer',
		Ref_Key: IDS.singer,
		Date: '2026-11-20T10:00:00',
		Цена: 3299,
		IsFolder: false,
		Основание: '',
		Основание_Type: 'StandardODATA.Undefined',
	},
	{
		Code: '3',
		Description: "Geacă O'Neill Hybrid",
		Ref_Key: IDS.oneill,
		Date: '2026-10-15T00:00:00',
		Цена: 2499,
		IsFolder: false,
	},
	{
		Code: '4',
		Description: 'Телефоны',
		Ref_Key: IDS.folderPhones,
		Date: '0001-01-01T00:00:00',
		Цена: 0,
		IsFolder: true,
	},
];

function codes(text: string): string[] {
	const filter = compileFilter(text, FIELDS);
	return ROWS.filter((row) => filter.test(row)).map((row) => String(row.Code));
}

function filterErrorCode(text: string): string {
	try {
		compileFilter(text, FIELDS);
	} catch (error) {
		assert.ok(error instanceof FilterError, String(error));
		return error.code;
	}
	return 'none';
}

test('filter: literals, comparisons, precedence and null', () => {
	assert.deepEqual(codes("Description eq 'geacă o''neill hybrid'"), ['3']);
	assert.deepEqual(codes(`Ref_Key eq guid'${IDS.bosch.toUpperCase()}'`), ['1']);
	assert.deepEqual(codes("Date ge datetime'2026-11-01T00:00:00' and Цена lt 5000"), ['2']);
	assert.deepEqual(codes('Цена gt 3000 or IsFolder eq true and Цена eq 0'), ['1', '2', '4']);
	assert.deepEqual(codes('not (IsFolder or Цена ge 3000.5)'), ['3']);
	assert.deepEqual(codes("Code ne '1' and Цена le -0.5"), []);
	assert.deepEqual(codes('Основание eq null'), ['2', '3', '4']);
	assert.deepEqual(codes(`Основание eq cast(guid'${IDS.orderDraft}', 'Document_ЗаказКлиента')`), [
		'1',
	]);
	assert.deepEqual(
		codes(`Основание eq cast(guid'${IDS.orderDraft}', 'StandardODATA.Document_ЗаказКлиента')`),
		['1'],
	);
	assert.deepEqual(codes(`Основание eq guid'${IDS.orderDraft}'`), []);
	assert.equal(parseLiteral("datetime'2028-02-29T00:00:00'").value, '2028-02-29T00:00:00');
});

test('filter: like with % _ and classes, substringof, startswith, endswith', () => {
	assert.deepEqual(codes("like(Description, '%M[aăâAĂÂ][sșşSȘŞ][iîIÎ]n[aăâAĂÂ]%')"), ['1', '2']);
	assert.deepEqual(codes("like(Description, 'ma_in%')"), ['1', '2']);
	assert.deepEqual(codes("like(Code, '[^1-2]')"), ['3', '4']);
	assert.deepEqual(codes("like(Description, '%o''neill%')"), ['3']);
	assert.deepEqual(codes("substringof('BOSCH', Description)"), ['1']);
	assert.deepEqual(codes("startswith(Description, 'maşină')"), ['2']);
	assert.deepEqual(codes("endswith(Description, 'hybrid')"), ['3']);
});

test('filter: syntax errors are code 14, unknown names 6, unsupported functions 21', () => {
	for (const text of [
		"Description eq 'open",
		'Цена gt 1e5',
		'Цена gt 5d',
		"Ref_Key eq guid'123'",
		"Date gt datetime'2026-11-01T00:00:00Z'",
		"Date gt datetime'2026-02-29T00:00:00'",
		"Цена eq 'x'",
		`Ref_Key gt guid'${IDS.bosch}'`,
		'Description',
		"Description eq 'a' and",
		"like(Description, '[]')",
		'Товары eq null',
	]) {
		assert.equal(filterErrorCode(text), '14', text);
	}
	assert.equal(filterErrorCode('НетПоля eq 1'), '6');
	for (const text of [
		"tolower(Description) eq 'x'",
		'startswith(Description) eq true',
		"like(Цена, '1%')",
		"cast(Code, 'Catalog_Склады') eq null",
	]) {
		assert.equal(filterErrorCode(text), '21', text);
	}
});

test('filter: the longest OR chain is counted through parentheses', () => {
	assert.equal(
		compileFilter("Code eq '1' or (Code eq '2' or Code eq '3') or Code eq '4'", FIELDS).longestOr,
		4,
	);
	assert.equal(
		compileFilter("(Code eq '1' or Code eq '2') and (Цена eq 1 or Цена eq 2 or Цена eq 3)", FIELDS)
			.longestOr,
		3,
	);
	assert.equal(compileFilter("Code eq '1'", FIELDS).longestOr, 1);
});

// --- reads ---

test('answers in Atom XML unless $format=json or Accept asks for JSON', T, async (t) => {
	const mock = await start(t);
	const atom = await request(mock, 'GET', target(`${ODATA}Catalog_Склады`));
	assert.match(String(atom.headers['content-type']), /^application\/atom\+xml/);
	const feed = parseXml(atom.text);
	assert.equal(feed.name, 'feed');
	assert.deepEqual(
		all(feed, 'd:Description').map((d) => d.text),
		['Depozitul central Chișinău', 'Magazinul Bălți'],
	);
	const viaAccept = await request(mock, 'GET', target(`${ODATA}Catalog_Склады`), {
		headers: { Accept: 'application/json' },
	});
	assert.equal(JSON.parse(viaAccept.text).value.length, 2);
	const error = await request(mock, 'GET', target(`${ODATA}Catalog_Склады(guid'${NEW_KEY}')`));
	assert.equal(all(parseXml(error.text), 'm:code')[0].text, '9');
});

test('a + anywhere in the query gives 500 code -1', T, async (t) => {
	const mock = await start(t);
	const reply = await request(
		mock,
		'GET',
		`${target(`${ODATA}Catalog_Склады`)}?$filter=Code+eq+'000000001'&$format=json`,
	);
	assert.equal(reply.status, 500);
	assert.equal(errorCode(JSON.parse(reply.text)), '-1');
});

test(
	'allowedOnly is accepted; an unknown parameter gives 501 code 0, with or without $',
	T,
	async (t) => {
		const mock = await start(t);
		assert.equal(
			(await odata(mock, 'GET', 'Catalog_Склады', [['allowedOnly', 'true']])).status,
			200,
		);
		const calls: Array<[string, string]> = [
			['Catalog_Склады', '$allowedOnly'],
			['Catalog_Склады', '$nope'],
			['Catalog_Склады', 'nope'],
			[`Catalog_Склады(guid'${IDS.warehouseBalti}')`, 'nope'],
			[`${STOCK}/Balance`, 'Conditon'],
			[`Document_ЗаказКлиента(guid'${IDS.orderDraft}')/Post`, 'nope'],
		];
		for (const [path, name] of calls) {
			const reply = await odata(mock, path.endsWith('/Post') ? 'POST' : 'GET', path, [
				[name, 'true'],
			]);
			assert.equal(reply.status, 501, `${path} ${name}`);
			assert.equal(errorCode(reply.json), '0');
			assert.equal(reply.json['odata.error'].message.value, `Параметр ${name} не поддерживается`);
		}
		assert.equal(
			(await odata(mock, 'GET', `Document_ЗаказКлиента(guid'${IDS.orderDraft}')`)).json.Posted,
			false,
		);
	},
);

test('of an option given twice the first is used', T, async (t) => {
	const mock = await start(t);
	const path = `${target(`${ODATA}Catalog_Склады`)}?$format=json&$top=1&$top=2`;
	assert.equal(JSON.parse((await request(mock, 'GET', path)).text).value.length, 1);
});

test(
	'$select of an unknown field gives 400 code 6; a $filter syntax error 400 code 14',
	T,
	async (t) => {
		const mock = await start(t);
		const select = await odata(mock, 'GET', 'Catalog_Склады', [['$select', 'Ref_Key,НетПоля']]);
		assert.equal(select.status, 400);
		assert.equal(errorCode(select.json), '6');
		const filter = await odata(mock, 'GET', 'Catalog_Склады', [
			['$filter', "Description eq 'open"],
		]);
		assert.equal(filter.status, 400);
		assert.equal(errorCode(filter.json), '14');
	},
);

test('$filter with diacritics, $orderby, $skip and $top', T, async (t) => {
	const mock = await start(t);
	const pattern = '%M[aăâAĂÂ][sșşSȘŞ][iîIÎ]n[aăâAĂÂ]%';
	const found = await odata(mock, 'GET', 'Catalog_Номенклатура', [
		['$filter', `like(Description, '${pattern}') and IsFolder eq false`],
		['$orderby', 'Code desc'],
		['$select', 'Code,Description'],
	]);
	assert.deepEqual(found.json.value, [
		{ Code: '000000014', Description: 'Maşină de cusut Singer Tradition' },
		{ Code: '000000013', Description: 'Mașină de spălat Bosch Serie 4' },
	]);
	const page = await odata(mock, 'GET', 'Catalog_Склады', [
		['$orderby', 'Code desc'],
		['$skip', '1'],
		['$top', '1'],
	]);
	assert.deepEqual(
		page.json.value.map((r: Json) => r.Code),
		['000000001'],
	);
});

test('$inlinecount gives odata.count as a string, and $top and $skip still apply', T, async (t) => {
	const mock = await start(t);
	const reply = await odata(mock, 'GET', 'Catalog_Склады', [
		['$inlinecount', 'allpages'],
		['$top', '1'],
		['$skip', '1'],
	]);
	assert.equal(reply.json['odata.count'], '2');
	assert.equal(reply.json.value.length, 1);
});

test('Int64 values are strings in JSON', T, async (t) => {
	const mock = await start(t);
	const lines = await odata(mock, 'GET', 'Document_ЗаказКлиента_Товары', [
		['$filter', `Ref_Key eq guid'${IDS.orderDraft}'`],
	]);
	assert.deepEqual(lines.json.value[0], {
		Ref_Key: IDS.orderDraft,
		LineNumber: '1',
		Номенклатура_Key: IDS.samsung,
		Количество: 2,
		Цена: 2999,
		Сумма: 5998,
	});
	const queue = await odata(mock, 'GET', 'InformationRegister_пр_Очередь_11_0', [
		['$filter', "Идентификатор eq 'job-2'"],
	]);
	assert.deepEqual(queue.json.value, [
		{ Идентификатор: 'job-2', Состояние: 'Ошибка', Попытки: '3' },
	]);
});

test(
	'register sets: the set groups records by recorder, _RecordType holds the flat rows',
	T,
	async (t) => {
		const mock = await start(t);
		const sets = await odata(mock, 'GET', STOCK);
		assert.deepEqual(
			sets.json.value.map((s: Json) => [s.Recorder, s.Recorder_Type, s.RecordSet.length]),
			[
				[IDS.receiptDoc, 'StandardODATA.Document_ПриобретениеТоваровУслуг', 10],
				[IDS.saleDoc, 'StandardODATA.Document_РеализацияТоваровУслуг', 2],
			],
		);
		// In a list the rows do not repeat the recorder of their set.
		assert.equal('Recorder' in sets.json.value[0].RecordSet[0], false);
		assert.equal(sets.json.value[0].RecordSet[0].Period, '2026-10-01T09:00:00');
		const records = await odata(mock, 'GET', `${STOCK}_RecordType`, [
			['$filter', `Recorder eq cast(guid'${IDS.saleDoc}', 'Document_РеализацияТоваровУслуг')`],
		]);
		assert.deepEqual(
			records.json.value.map((r: Json) => [r.LineNumber, r.RecordType, r.ВНаличии]),
			[
				['1', 'Expense', 3],
				['2', 'Expense', 5],
			],
		);
	},
);

test(
	'a missing key gives 404 code 9, an action on it a bare 404; $expand on one entity gives 501',
	T,
	async (t) => {
		const mock = await start(t);
		const missing = await odata(mock, 'GET', `Catalog_Склады(guid'${NEW_KEY}')`);
		assert.equal(missing.status, 404);
		assert.equal(errorCode(missing.json), '9');
		const action = target(`${ODATA}Document_ЗаказКлиента(guid'${NEW_KEY}')/Post`, [
			['$format', 'json'],
		]);
		const post = await request(mock, 'POST', action);
		assert.deepEqual([post.status, post.text, post.headers['content-type']], [404, '', undefined]);
		const expand = await odata(mock, 'GET', `Document_ЗаказКлиента(guid'${IDS.orderDraft}')`, [
			['$expand', 'Контрагент'],
		]);
		assert.equal(expand.status, 501);
		const byNamedKey = await odata(
			mock,
			'GET',
			`Catalog_Склады(Ref_Key=guid'${IDS.warehouseBalti}')`,
		);
		assert.equal(byNamedKey.json.Description, 'Magazinul Bălți');
	},
);

test(
	'unknown publication paths give 404 without an odata.error; IIS rules apply to the path',
	T,
	async (t) => {
		const mock = await start(t);
		for (const path of ['/other/odata/standard.odata/', `${TRADE_BASE}/odata/`, '/']) {
			const reply = await request(mock, 'GET', `${path}?$format=json`);
			assert.equal(reply.status, 404, path);
			assert.ok(!reply.text.includes('odata.error'), path);
		}
		for (const segment of ['Catalog_A+B', 'Catalog_A%2BB', 'Catalog_A%3FB', 'Catalog_A%5CB']) {
			const reply = await request(mock, 'GET', `${ODATA}${segment}?$format=json`);
			assert.equal(reply.status, 404, segment);
			assert.ok(!reply.text.includes('odata.error'), segment);
		}
		const long = await request(mock, 'GET', `${ODATA}${'A'.repeat(261)}?$format=json`);
		assert.equal(long.status, 400);
		const unknownSet = await odata(mock, 'GET', 'Catalog_Нет');
		assert.equal(unknownSet.status, 404);
		assert.equal(errorCode(unknownSet.json), '8');
	},
);

test(
	'table rows carry the Ref_Key of their object in a list, not when read or written by key',
	T,
	async (t) => {
		const mock = await start(t);
		const path = `Document_ЗаказКлиента(guid'${IDS.orderDraft}')`;
		const listed = await odata(mock, 'GET', 'Document_ЗаказКлиента', [['$top', '1']]);
		assert.equal(listed.json.value[0].Товары[0].Ref_Key, listed.json.value[0].Ref_Key);
		const single = await odata(mock, 'GET', path);
		assert.deepEqual(Object.keys(single.json.Товары[0])[0], 'LineNumber');
		const patched = await odata(mock, 'PATCH', path, [], { body: { Товары: single.json.Товары } });
		assert.equal('Ref_Key' in patched.json.Товары[0], false);
		assert.equal(
			(await odata(mock, 'GET', 'Document_ЗаказКлиента_Товары')).json.value[0].Ref_Key,
			IDS.orderDraft,
		);
	},
);

test('a folder has null in the attributes of items, and ne leaves such a row out', T, async (t) => {
	const mock = await start(t);
	const folder = await odata(mock, 'GET', `Catalog_Номенклатура(guid'${IDS.folderPhones}')`);
	const { Артикул, ЕдиницаИзмерения_Key, ВидНоменклатуры, Комментарий, Parent_Key } = folder.json;
	assert.deepEqual(
		[Артикул, ЕдиницаИзмерения_Key, ВидНоменклатуры, Комментарий, Parent_Key],
		[null, null, null, null, '00000000-0000-0000-0000-000000000000'],
	);
	const count = async (filter: string) =>
		(await odata(mock, 'GET', 'Catalog_Номенклатура', [['$filter', filter]])).json.value.length;
	// 14 rows: 11 items, one of them the Samsung phone, and 3 folders.
	assert.equal(await count("Артикул ne 'SM-A155F'"), 10);
	assert.equal(await count("like(Артикул, '%')"), 11);
});

test(
	'a text of unlimited length works with like; eq, ne and $orderby on it give 500 code -1',
	T,
	async (t) => {
		const mock = await start(t);
		const read = (option: string, value: string) =>
			odata(mock, 'GET', 'Document_ЗаказКлиента', [
				['$select', 'Number'],
				[option, value],
			]);
		const found = await read('$filter', "like(Комментарий, '%site%')");
		assert.deepEqual(found.json.value, [{ Number: 'ЗК00-000001' }]);
		for (const filter of ["Комментарий eq 'x'", "Number eq 'x' or not (Комментарий ne 'x')"]) {
			const reply = await read('$filter', filter);
			assert.deepEqual([reply.status, errorCode(reply.json)], [500, '-1'], filter);
			assert.match(
				reply.json['odata.error'].message.value,
				/Нельзя сравнивать поля\n неограниченной длины/,
			);
		}
		const sorted = await read('$orderby', 'Комментарий asc');
		assert.deepEqual([sorted.status, errorCode(sorted.json)], [500, '-1']);
		assert.match(
			sorted.json['odata.error'].message.value,
			/Недопустимое поле для упорядочивания "Комментарий"/,
		);
		// The comment of a catalog item has a length, so 1C compares it.
		const items = await odata(mock, 'GET', 'Catalog_Номенклатура', [
			['$filter', "Комментарий eq 'x'"],
		]);
		assert.equal(items.status, 200);
	},
);

test('a method that does not fit the address gives 405 code 19', T, async (t) => {
	const mock = await start(t);
	const calls: Array<[string, string]> = [
		['PATCH', 'Catalog_Склады'],
		['POST', `Catalog_Склады(guid'${IDS.warehouseBalti}')`],
		['POST', `${STOCK}/Balance`],
	];
	for (const [method, path] of calls) {
		const reply = await odata(mock, method, path, [], { body: { Description: 'x' } });
		assert.deepEqual([reply.status, errorCode(reply.json)], [405, '19'], `${method} ${path}`);
	}
});

// --- writes ---

test(
	'POST creates: 201 with Location, codes assigned, unknown fields ignored on POST and PATCH',
	T,
	async (t) => {
		const mock = await start(t);
		const body = {
			Description: 'Fierbător electric',
			Parent_Key: IDS.folderAppliances,
			НетТакогоПоля: 1,
		};
		const created = await odata(mock, 'POST', 'Catalog_Номенклатура', [], { body });
		assert.equal(created.status, 201);
		assert.equal(created.json.Code, '000000022');
		assert.equal(created.json.Parent_Key, IDS.folderAppliances);
		assert.equal('НетТакогоПоля' in created.json, false);
		const key = created.json.Ref_Key;
		assert.equal(
			created.headers.location,
			`${mock.url}${ODATA}${encodeURIComponent('Catalog_Номенклатура')}(guid'${key}')`,
		);
		const patched = await odata(mock, 'PATCH', `Catalog_Номенклатура(guid'${key}')`, [], {
			body: { Комментарий: 'nou', НетТакогоПоля: 2 },
		});
		assert.equal(patched.status, 200);
		assert.equal(patched.json.Комментарий, 'nou');
		assert.equal('НетТакогоПоля' in patched.json, false);
	},
);

test('Description is cut at 100 characters without an error', T, async (t) => {
	const mock = await start(t);
	const description = 'Încălțăminte '.repeat(12);
	const created = await odata(mock, 'POST', 'Catalog_Номенклатура', [], {
		body: { Description: description },
	});
	assert.equal(created.status, 201);
	assert.equal(created.json.Description, Array.from(description).slice(0, 100).join(''));
});

test('a client-set Ref_Key is kept; the same key again gives 500 code -1', T, async (t) => {
	const mock = await start(t);
	const first = await odata(mock, 'POST', 'Catalog_Склады', [], {
		body: { Ref_Key: NEW_KEY, Description: 'Depozit nou' },
	});
	assert.equal(first.status, 201);
	assert.equal(first.json.Ref_Key, NEW_KEY);
	const again = await odata(mock, 'POST', 'Catalog_Склады', [], {
		body: { Ref_Key: NEW_KEY, Description: 'Depozit nou' },
	});
	assert.equal(again.status, 500);
	assert.equal(errorCode(again.json), '-1');
	assert.match(again.json['odata.error'].message.value, /неуникальным значением ссылки/);
});

test('write values are checked by Edm type', T, async (t) => {
	const mock = await start(t);
	const path = `Document_ЗаказКлиента(guid'${IDS.orderDraft}')`;
	for (const body of [
		{ Склад_Key: 'central' },
		{ Date: '2026-11-24T10:00:00Z' },
		{ DeletionMark: 'yes' },
	]) {
		const reply = await odata(mock, 'PATCH', path, [], { body });
		assert.equal(reply.status, 400, JSON.stringify(body));
		assert.equal(errorCode(reply.json), '1');
	}
	const numbers = await odata(mock, 'PATCH', path, [], {
		body: { СуммаДокумента: 'abc', Комментарий: 5 },
	});
	assert.equal(numbers.json.СуммаДокумента, 0);
	assert.equal(numbers.json.Комментарий, '5');
	// A number is rounded to the decimal places of its field: two for an amount, three for a quantity.
	const row = { LineNumber: 1, Номенклатура_Key: IDS.adidas, Количество: 2.5556, Сумма: '12.5' };
	const rounded = await odata(mock, 'PATCH', path, [], {
		body: { СуммаДокумента: 1.239, Товары: [row] },
	});
	const cells = rounded.json.Товары[0];
	assert.deepEqual(
		[rounded.json.СуммаДокумента, cells.Количество, cells.Сумма],
		[1.24, 2.556, 12.5],
	);
	const structure = await odata(mock, 'PATCH', path, [], { body: { Комментарий: { a: 1 } } });
	assert.equal(errorCode(structure.json), '-1');
	const text = await odata(mock, 'PATCH', path, [], {
		body: '{"Комментарий": "x"',
		headers: { 'Content-Type': 'application/json' },
	});
	assert.equal(text.status, 500);
});

test('a number too large for its field is stored as the largest the field holds', T, async (t) => {
	const mock = await start(t);
	// As the real 1C does with its 15 digits: a bar code typed as a quantity is saved, with HTTP 200.
	const row = { LineNumber: 1, Номенклатура_Key: IDS.adidas, Количество: -4840000000017 };
	const cut = await odata(mock, 'PATCH', `Document_ЗаказКлиента(guid'${IDS.orderDraft}')`, [], {
		body: { СуммаДокумента: 242000000000850, Товары: [row] },
	});
	assert.equal(cut.status, 200);
	assert.deepEqual(
		[cut.json.СуммаДокумента, cut.json.Товары[0].Количество],
		[9999999999999.99, -999999999999.999],
	);
});

test(
	'table rows numbered from 2 give 400, without LineNumber 500 code -1; POST to a tabular set 400 code 13',
	T,
	async (t) => {
		const mock = await start(t);
		const line = { Номенклатура_Key: IDS.adidas, Количество: 1, Цена: 1299, Сумма: 1299 };
		const post = (Товары: Row[]) =>
			odata(mock, 'POST', 'Document_ЗаказКлиента', [], {
				body: { Склад_Key: IDS.warehouseCentral, Товары },
			});
		assert.equal((await post([{ LineNumber: 2, ...line }])).status, 400);
		const unnumbered = await post([line]);
		assert.equal(unnumbered.status, 500);
		assert.equal(errorCode(unnumbered.json), '-1');
		const table = await odata(mock, 'POST', 'Document_ЗаказКлиента_Товары', [], {
			body: { Ref_Key: IDS.orderDraft, LineNumber: 2, ...line },
		});
		assert.equal(table.status, 400);
		assert.equal(errorCode(table.json), '13');
	},
);

test(
	'a document needs a Date; DataVersion changes on every write; POST /Post posts with an empty 200',
	T,
	async (t) => {
		const mock = await start(t);
		const line = {
			LineNumber: 1,
			Номенклатура_Key: IDS.adidas,
			Количество: 1,
			Цена: 1299,
			Сумма: 1299,
		};
		const body = { Контрагент_Key: IDS.alfaTrade, Склад_Key: IDS.warehouseCentral, Товары: [line] };
		const undated = await odata(mock, 'POST', 'Document_ЗаказКлиента', [], { body });
		assert.equal(undated.status, 500);
		assert.equal(
			undated.json['odata.error'].message.value,
			'Значение поля "Дата" не может быть пустой датой',
		);
		const dated = { Date: '2026-11-25T10:00:00', ...body };
		const created = await odata(mock, 'POST', 'Document_ЗаказКлиента', [], { body: dated });
		assert.equal(created.json.Number, 'ЗК00-000004');
		assert.equal(created.json.Date, dated.Date);
		const path = `Document_ЗаказКлиента(guid'${created.json.Ref_Key}')`;
		const patched = await odata(mock, 'PATCH', path, [], { body: { Комментарий: 'urgent' } });
		assert.notEqual(patched.json.DataVersion, created.json.DataVersion);
		const posted = await odata(mock, 'POST', `${path}/Post`, [['PostingModeOperational', 'false']]);
		assert.equal(posted.status, 200);
		assert.equal(posted.json, undefined);
		const read = await odata(mock, 'GET', path);
		assert.equal(read.json.Posted, true);
		assert.notEqual(read.json.DataVersion, patched.json.DataVersion);
	},
);

test('GET on /Post also posts', T, async (t) => {
	const mock = await start(t);
	const path = `Document_ЗаказКлиента(guid'${IDS.orderDraft}')`;
	assert.equal((await odata(mock, 'GET', `${path}/Post()`)).status, 200);
	assert.equal((await odata(mock, 'GET', path)).json.Posted, true);
	assert.equal((await odata(mock, 'POST', `${path}/Unpost`)).status, 200);
	assert.equal((await odata(mock, 'GET', path)).json.Posted, false);
});

test(
	'a posted document is changed by PATCH and stays posted; marking it or posting a marked one give 500 code -1',
	T,
	async (t) => {
		const mock = await start(t);
		const posted = `Document_ЗаказКлиента(guid'${IDS.orderPosted}')`;
		const changed = await odata(mock, 'PATCH', posted, [], { body: { СуммаДокумента: 1 } });
		assert.deepEqual(
			[changed.status, changed.json.СуммаДокумента, changed.json.Posted],
			[200, 1, true],
		);
		const mark = await odata(mock, 'PATCH', posted, [], { body: { DeletionMark: true } });
		assert.equal(mark.status, 500);
		assert.equal(errorCode(mark.json), '-1');
		const marked = await odata(
			mock,
			'POST',
			`Document_ЗаказКлиента(guid'${IDS.orderMarked}')/Post`,
		);
		assert.equal(marked.status, 500);
		assert.equal(errorCode(marked.json), '-1');
		assert.equal(
			(await odata(mock, 'GET', `Document_ЗаказКлиента(guid'${IDS.orderMarked}')`)).json.Posted,
			false,
		);
	},
);

test('posting more than the warehouse holds gives 500 code -1', T, async (t) => {
	const mock = await start(t);
	const line = {
		LineNumber: 1,
		Номенклатура_Key: IDS.xiaomi,
		Количество: 1,
		Цена: 1899,
		Сумма: 1899,
	};
	const created = await odata(mock, 'POST', 'Document_ЗаказКлиента', [], {
		body: { Date: '2026-11-25T10:00:00', Склад_Key: IDS.warehouseCentral, Товары: [line] },
	});
	const reply = await odata(
		mock,
		'POST',
		`Document_ЗаказКлиента(guid'${created.json.Ref_Key}')/Post`,
	);
	assert.equal(reply.status, 500);
	assert.equal(errorCode(reply.json), '-1');
	assert.match(
		reply.json['odata.error'].message.value,
		/^Ошибка при выполнении обработчика .*: Не хватает товара "Смартфон Xiaomi Redmi 13C" на складе: в наличии 0, нужно 1$/s,
	);
});

test(
	'If-Match is ignored by default; ifMatch enforce gives 412 on a stale version',
	T,
	async (t) => {
		const mock = await start(t);
		const path = `Document_ЗаказКлиента(guid'${IDS.orderDraft}')`;
		const ignored = await odata(mock, 'PATCH', path, [], {
			body: { Комментарий: 'a' },
			headers: { 'If-Match': 'stale' },
		});
		assert.equal(ignored.status, 200);
		mock.set({ ifMatch: 'enforce' });
		const stale = await odata(mock, 'PATCH', path, [], {
			body: { Комментарий: 'b' },
			headers: { 'If-Match': 'stale' },
		});
		assert.equal(stale.status, 412);
		const current = await odata(mock, 'PATCH', path, [], {
			body: { Комментарий: 'c' },
			headers: { 'If-Match': ignored.json.DataVersion },
		});
		assert.equal(current.status, 200);
	},
);

test('addRow stores rows without a request', T, async (t) => {
	const mock = await start(t);
	const warehouse = mock.addRow('Catalog_Склады', { Description: 'Depozitul Cahul' });
	assert.equal(warehouse.Code, '000000003');
	assert.equal(
		(await odata(mock, 'GET', `Catalog_Склады(guid'${warehouse.Ref_Key}')`)).json.Description,
		'Depozitul Cahul',
	);
	mock.addRow(`${STOCK}_RecordType`, {
		Recorder: NEW_KEY,
		Recorder_Type: 'StandardODATA.Document_ПриобретениеТоваровУслуг',
		Period: '2026-11-23T10:00:00',
		LineNumber: 1,
		RecordType: 'Receipt',
		Номенклатура_Key: IDS.xiaomi,
		Склад_Key: warehouse.Ref_Key,
		ВНаличии: 4,
	});
	const balance = await odata(mock, 'GET', `${STOCK}/Balance`, [
		['Condition', `Номенклатура_Key eq guid'${IDS.xiaomi}'`],
	]);
	assert.deepEqual(balance.json.value, [
		{ Номенклатура_Key: IDS.xiaomi, Склад_Key: warehouse.Ref_Key, ВНаличииBalance: 4 },
	]);
	assert.throws(() => mock.addRow('Document_ЗаказКлиента_Товары', {}));
});

// --- virtual tables ---

test(
	'Balance: receipts minus expenses before Period, by the requested dimensions',
	T,
	async (t) => {
		const mock = await start(t);
		const byWarehouse = await odata(mock, 'GET', `${STOCK}/Balance`, [['Condition', SAMSUNG]]);
		assert.deepEqual(byWarehouse.json.value, [
			{ Номенклатура_Key: IDS.samsung, Склад_Key: IDS.warehouseCentral, ВНаличииBalance: 12 },
			{ Номенклатура_Key: IDS.samsung, Склад_Key: IDS.warehouseBalti, ВНаличииBalance: 3 },
		]);
		const total = await odata(mock, 'GET', `${STOCK}/Balance`, [
			['Condition', SAMSUNG],
			['Dimensions', 'Номенклатура'],
		]);
		assert.deepEqual(total.json.value, [{ Номенклатура_Key: IDS.samsung, ВНаличииBalance: 15 }]);
		const before = await odata(mock, 'GET', `${STOCK}/Balance`, [
			['Condition', SAMSUNG],
			['Dimensions', 'Номенклатура'],
			['Period', "datetime'2026-11-10T12:00:00'"],
		]);
		assert.equal(before.json.value[0].ВНаличииBalance, 18);
		const soldOut = await odata(mock, 'GET', `${STOCK}/Balance`, [
			['Condition', `Номенклатура_Key eq guid'${IDS.xiaomi}'`],
		]);
		assert.deepEqual(soldOut.json.value, []);
		const badDimension = await odata(mock, 'GET', `${STOCK}/Balance`, [
			['Dimensions', 'Номенклатура,Цвет'],
		]);
		assert.equal(errorCode(badDimension.json), '10');
	},
);

test(
	'Turnovers and BalanceAndTurnovers over a period; Balance on a turnover register gives 400 code 6',
	T,
	async (t) => {
		const mock = await start(t);
		const period: Array<[string, string]> = [
			['StartPeriod', "datetime'2026-11-01T00:00:00'"],
			['EndPeriod', "datetime'2026-11-30T23:59:59'"],
		];
		const args: Array<[string, string]> = [
			['Condition', SAMSUNG],
			['Dimensions', 'Номенклатура'],
			...period,
		];
		const turnovers = await odata(mock, 'GET', `${STOCK}/Turnovers`, args);
		assert.deepEqual(turnovers.json.value, [
			{
				Номенклатура_Key: IDS.samsung,
				ВНаличииTurnover: -3,
				ВНаличииReceipt: 0,
				ВНаличииExpense: 3,
			},
		]);
		const both = await odata(mock, 'GET', `${STOCK}/BalanceAndTurnovers`, args);
		assert.deepEqual(both.json.value, [
			{
				Номенклатура_Key: IDS.samsung,
				ВНаличииOpeningBalance: 18,
				ВНаличииTurnover: -3,
				ВНаличииReceipt: 0,
				ВНаличииExpense: 3,
				ВНаличииClosingBalance: 15,
			},
		]);
		const sales = await odata(mock, 'GET', 'AccumulationRegister_Продажи/Turnovers', [
			['Dimensions', 'Номенклатура'],
			...period,
		]);
		assert.deepEqual(sales.json.value, [
			{ Номенклатура_Key: IDS.samsung, КоличествоTurnover: 3, СуммаTurnover: 8997 },
			{ Номенклатура_Key: IDS.xiaomi, КоличествоTurnover: 5, СуммаTurnover: 9495 },
		]);
		const balance = await odata(mock, 'GET', 'AccumulationRegister_Продажи/Balance');
		assert.equal(balance.status, 400);
		assert.equal(errorCode(balance.json), '6');
	},
);

test(
	'SliceLast and SliceFirst on _RecordType of a subordinate register and on an independent one',
	T,
	async (t) => {
		const mock = await start(t);
		const retail = `${SAMSUNG} and ВидЦены_Key eq guid'${IDS.priceRetail}'`;
		const price = async (fn: string, args: Array<[string, string]>) =>
			(await odata(mock, 'GET', `${PRICES}/${fn}`, args)).json.value.map((r: Json) => r.Цена);
		assert.deepEqual(await price('SliceLast', [['Condition', retail]]), [2999]);
		assert.deepEqual(
			await price('SliceLast', [
				['Condition', retail],
				['Period', "datetime'2026-10-01T00:00:00'"],
			]),
			[3199],
		);
		assert.deepEqual(await price('SliceFirst', [['Condition', retail]]), [3199]);
		assert.deepEqual(
			await price('SliceFirst', [
				['Condition', retail],
				['Period', "datetime'2026-10-01T00:00:00'"],
			]),
			[2999],
		);
		assert.deepEqual(
			await price('SliceLast', [['Condition', `Номенклатура_Key eq guid'${IDS.tshirt}'`]]),
			[149, 169],
		);
		const onSet = await odata(mock, 'GET', 'InformationRegister_ЦеныНоменклатуры/SliceLast');
		assert.equal(errorCode(onSet.json), '6');
		const rates = await odata(mock, 'GET', 'InformationRegister_КурсыВалют/SliceLast', [
			['Condition', `Валюта_Key eq guid'${IDS.eur}'`],
		]);
		assert.deepEqual(rates.json.value, [
			{ Period: '2026-11-20T00:00:00', Валюта_Key: IDS.eur, Курс: 19.4, Кратность: '1' },
		]);
		// A register without periods declares the slices too, and fails when one is called.
		const barcodes = 'InformationRegister_Штрихкоды';
		const metadata = parseXml((await metadataXml(mock)).text);
		const declared = all(metadata, 'FunctionImport').filter(
			(f) => f.children[0].attrs.Type === `StandardODATA.${barcodes}`,
		);
		assert.deepEqual(
			declared.map((f) => f.attrs.Name),
			['SliceLast', 'SliceFirst'],
		);
		const none = await odata(mock, 'GET', `${barcodes}/SliceLast`);
		assert.deepEqual([none.status, errorCode(none.json)], [500, '-1']);
		assert.match(
			none.json['odata.error'].message.value,
			/^\{\(1, 30\)\}: Таблица не найдена "InformationRegister\.Штрихкоды\.SliceLast"/,
		);
	},
);

test(
	'accounting Balance: AccountCondition, Condition with cast(), Dr and Cr parts',
	T,
	async (t) => {
		const mock = await start(t);
		const accounts = ['216', '2171']
			.map((code) => `Account_Key eq guid'${IDS.accounts[code]}'`)
			.join(' or ');
		const reply = await odata(mock, 'GET', 'AccountingRegister_Хозрасчетный/Balance', [
			['AccountCondition', accounts],
			['Condition', `ExtDimension1 eq cast(guid'${IDS.samsung}', 'Catalog_Номенклатура')`],
		]);
		const rows = reply.json.value;
		assert.deepEqual(
			rows.map((r: Json) => [
				r.Account_Key,
				r.КоличествоBalanceDr,
				r.КоличествоBalanceCr,
				r.СуммаBalance,
			]),
			[
				[IDS.accounts['216'], 12, 0, 30000],
				[IDS.accounts['2171'], 3, 0, 7500],
			],
		);
		assert.equal(rows[0].ExtDimension1_Type, 'StandardODATA.Catalog_Номенклатура');
		assert.equal(rows[0].ExtDimension2, IDS.warehouseCentral);
	},
);

test('accounting Turnovers: both sides of a period, and no corresponding account', T, async (t) => {
	const mock = await start(t);
	const turnovers = async (start: string) => {
		const reply = await odata(mock, 'GET', 'AccountingRegister_Хозрасчетный/Turnovers', [
			['StartPeriod', `datetime'${start}'`],
			['EndPeriod', "datetime'2026-12-31T23:59:59'"],
			['AccountCondition', `Account_Key eq guid'${IDS.accounts['216']}'`],
			['Condition', `ExtDimension1 eq cast(guid'${IDS.samsung}', 'Catalog_Номенклатура')`],
		]);
		return reply.json.value as Json[];
	};
	// The numbers of the real base: 15 phones came in and 3 went to the other warehouse.
	const [row, ...others] = await turnovers('2026-01-01T00:00:00');
	assert.deepEqual(others, []);
	assert.deepEqual(
		[row.СуммаTurnover, row.СуммаTurnoverDr, row.СуммаTurnoverCr],
		[30000, 37500, 7500],
	);
	assert.deepEqual(
		[row.КоличествоTurnover, row.КоличествоTurnoverDr, row.КоличествоTurnoverCr],
		[12, 15, 3],
	);
	assert.equal(row.BalancedAccount_Key, '00000000-0000-0000-0000-000000000000');
	assert.deepEqual(await turnovers('2026-12-01T00:00:00'), []);
});

test(
	'an OR chain over 10 in $filter, Condition or AccountCondition gives 500 code -1',
	T,
	async (t) => {
		const mock = await start(t);
		assert.equal(
			(await odata(mock, 'GET', 'Catalog_Склады', [['$filter', orAlternatives('Ref_Key', 10)]]))
				.status,
			200,
		);
		const calls: Array<[string, Array<[string, string]>]> = [
			['Catalog_Склады', [['$filter', orAlternatives('Ref_Key', 11)]]],
			[`${STOCK}/Balance`, [['Condition', orAlternatives('Номенклатура_Key', 11)]]],
			[
				'AccountingRegister_Хозрасчетный/Balance',
				[['AccountCondition', orAlternatives('Account_Key', 11)]],
			],
		];
		for (const [path, query] of calls) {
			const reply = await odata(mock, 'GET', path, query);
			assert.equal(reply.status, 500, path);
			assert.equal(errorCode(reply.json), '-1', path);
		}
	},
);

test('$select on a virtual table groups the totals by the dimensions it names', T, async (t) => {
	const mock = await start(t);
	const total = await odata(mock, 'GET', `${STOCK}/Balance`, [['$select', 'ВНаличииBalance']]);
	assert.deepEqual(total.json.value, [{ ВНаличииBalance: 71 }]);
	const perWarehouse = await odata(mock, 'GET', `${STOCK}/Balance`, [
		['$select', 'Склад_Key,ВНаличииBalance'],
	]);
	assert.deepEqual(perWarehouse.json.value, [
		{ Склад_Key: IDS.warehouseCentral, ВНаличииBalance: 60 },
		{ Склад_Key: IDS.warehouseBalti, ВНаличииBalance: 11 },
	]);
	const byDimensions = await odata(mock, 'GET', `${STOCK}/Balance`, [
		['$select', 'ВНаличииBalance'],
		['Dimensions', 'Склад'],
	]);
	assert.deepEqual(byDimensions.json.value, [{ ВНаличииBalance: 60 }, { ВНаличииBalance: 11 }]);
});

// --- condition styles ---

const SAMSUNG_TOTAL = [{ Номенклатура_Key: IDS.samsung, ВНаличииBalance: 15 }];

function queryStyle(mock: MockOData) {
	return odata(mock, 'GET', `${STOCK}/Balance`, [
		['Condition', SAMSUNG],
		['Dimensions', 'Номенклатура'],
	]);
}

function pathStyle(mock: MockOData, doubled: boolean) {
	const condition = doubled ? SAMSUNG.replace(/'/g, "''") : SAMSUNG;
	return odata(
		mock,
		'GET',
		`${STOCK}/Balance(${encodeURIComponent(`Condition='${condition}',Dimensions='Номенклатура'`)})`,
	);
}

test('conditionStyle query (default) takes parameters only from the query string', T, async (t) => {
	const mock = await start(t);
	assert.deepEqual((await queryStyle(mock)).json.value, SAMSUNG_TOTAL);
	for (const doubled of [false, true]) {
		const reply = await pathStyle(mock, doubled);
		assert.equal(reply.status, 400);
		assert.equal(errorCode(reply.json), '14');
	}
});

test(
	'conditionStyle path takes quoted parameters in the path with inner quotes not doubled',
	T,
	async (t) => {
		const mock = await start(t, { conditionStyle: 'path' });
		assert.deepEqual((await pathStyle(mock, false)).json.value, SAMSUNG_TOTAL);
		for (const reply of [await pathStyle(mock, true), await queryStyle(mock)]) {
			assert.equal(reply.status, 400);
			assert.equal(errorCode(reply.json), '14');
		}
		const period = encodeURIComponent(
			`Condition='${SAMSUNG}',Dimensions='Номенклатура',Period=datetime'2026-11-10T12:00:00'`,
		);
		assert.equal(
			(await odata(mock, 'GET', `${STOCK}/Balance(${period})`)).json.value[0].ВНаличииBalance,
			18,
		);
	},
);

test(
	'conditionStyle pathDoubled needs doubled inner quotes; any accepts all three forms',
	T,
	async (t) => {
		const mock = await start(t, { conditionStyle: 'pathDoubled' });
		assert.deepEqual((await pathStyle(mock, true)).json.value, SAMSUNG_TOTAL);
		for (const reply of [await pathStyle(mock, false), await queryStyle(mock)]) {
			assert.equal(reply.status, 400);
			assert.equal(errorCode(reply.json), '14');
		}
		mock.set({ conditionStyle: 'any' });
		for (const reply of [
			await pathStyle(mock, true),
			await pathStyle(mock, false),
			await queryStyle(mock),
		]) {
			assert.deepEqual(reply.json.value, SAMSUNG_TOTAL);
		}
	},
);

test(
	'ignoreParameters takes the virtual-table parameters and applies none of them',
	T,
	async (t) => {
		const mock = await start(t, { ignoreParameters: true });
		const ignored = await odata(mock, 'GET', `${STOCK}/Balance`, [
			['Condition', SAMSUNG],
			['Dimensions', 'Номенклатура'],
			['Period', "datetime'2026-11-10T12:00:00'"],
		]);
		mock.set({ ignoreParameters: false });
		const none = await odata(mock, 'GET', `${STOCK}/Balance`);
		assert.deepEqual(ignored.json.value, none.json.value);
	},
);

// --- users ---

test(
	'Basic auth is read as UTF-8; a failure gives 401 with the 1C realm and no body',
	T,
	async (t) => {
		const mock = await start(t);
		assert.equal(
			(await odata(mock, 'GET', 'Catalog_Склады', [], { auth: basic('Интеграция', 'пароль') }))
				.status,
			200,
		);
		for (const auth of [basic('Интеграция', 'пароль', 'latin1'), basic('n8n', 'wrong'), null]) {
			const reply = await request(
				mock,
				'GET',
				target(`${ODATA}Catalog_Склады`, [['$format', 'json']]),
				{ auth },
			);
			assert.equal(reply.status, 401);
			assert.equal(reply.headers['www-authenticate'], 'Basic realm="1C:Enterprise 8.3"');
			assert.equal(reply.text, '');
		}
		assert.equal(mock.log[mock.log.length - 1].hasAuth, false);
	},
);

test(
	'the read-only user gets 500 code -1 for POST, PATCH and any call of an action',
	T,
	async (t) => {
		const mock = await start(t);
		const auth = basic('reader', 'secret');
		assert.equal((await odata(mock, 'GET', 'Catalog_Склады', [], { auth })).status, 200);
		const writes: Array<[string, string]> = [
			['POST', 'Catalog_Склады'],
			['PATCH', `Catalog_Склады(guid'${IDS.warehouseBalti}')`],
			['GET', `Document_ЗаказКлиента(guid'${IDS.orderDraft}')/Post`],
		];
		for (const [method, path] of writes) {
			const reply = await odata(mock, method, path, [], {
				auth,
				body: method === 'GET' ? undefined : { Description: 'x' },
			});
			assert.equal(reply.status, 500, `${method} ${path}`);
			assert.equal(errorCode(reply.json), '-1');
			assert.equal(reply.json['odata.error'].message.value, 'Нарушение прав доступа!');
		}
		assert.equal(
			(await odata(mock, 'GET', `Document_ЗаказКлиента(guid'${IDS.orderDraft}')`)).json.Posted,
			false,
		);
	},
);

test('the empty publication has an empty service document and container', T, async (t) => {
	const mock = await start(t);
	const empty = await request(
		mock,
		'GET',
		target(`${EMPTY_BASE}/odata/standard.odata/`, [['$format', 'json']]),
	);
	assert.deepEqual(JSON.parse(empty.text).value, []);
	const metadata = parseXml((await metadataXml(mock, EMPTY_BASE)).text);
	assert.equal(all(metadata, 'EntityContainer').length, 1);
	assert.equal(all(metadata, 'EntitySet').length, 0);
	const trade = await odata(mock, 'GET', '');
	assert.ok(
		trade.json.value.some(
			(s: Json) => s.name === 'Catalog_Номенклатура' && s.url === 'Catalog_Номенклатура',
		),
	);
});

test(
	'the request log keeps method, decoded path and query, headers without Authorization, status',
	T,
	async (t) => {
		const mock = await start(t);
		const filter = "Description eq 'Geacă O''Neill Hybrid'";
		const reply = await odata(mock, 'GET', 'Catalog_Номенклатура', [['$filter', filter]], {
			headers: { 'X-Trace': 'abc' },
		});
		assert.equal(reply.json.value.length, 1);
		const [entry] = mock.log;
		assert.equal(entry.method, 'GET');
		assert.equal(entry.path, `${ODATA}Catalog_Номенклатура`);
		assert.equal(entry.query, `$filter=${filter}&$format=json`);
		assert.deepEqual(entry.params, [
			['$filter', filter],
			['$format', 'json'],
		]);
		assert.match(entry.url, /%27/);
		assert.equal(entry.headers['x-trace'], 'abc');
		assert.equal(entry.headers.authorization, undefined);
		assert.equal(entry.hasAuth, true);
		assert.equal(entry.status, 200);
	},
);

// --- fault switches ---

test('failNext answers the next requests with the given status, body and headers', T, async (t) => {
	const mock = await start(t, {
		failNext: {
			status: 503,
			body: 'Service Unavailable',
			times: 2,
			headers: { 'Retry-After': '1' },
		},
	});
	const path = target(`${ODATA}Catalog_Склады`, [['$format', 'json']]);
	for (let i = 0; i < 2; i += 1) {
		const reply = await request(mock, 'GET', path);
		assert.equal(reply.status, 503);
		assert.equal(reply.headers['retry-after'], '1');
		assert.equal(reply.text, 'Service Unavailable');
	}
	assert.equal((await request(mock, 'GET', path)).status, 200);
	mock.set({ failNext: { status: 500, body: { 'odata.error': { code: '-1' } } } });
	const json = await request(mock, 'GET', path);
	assert.match(String(json.headers['content-type']), /json/);
	assert.equal(errorCode(JSON.parse(json.text)), '-1');
});

test('slowMs delays every answer', T, async (t) => {
	const mock = await start(t, { slowMs: 150 });
	const started = Date.now();
	assert.equal((await odata(mock, 'GET', 'Catalog_Склады')).status, 200);
	assert.ok(Date.now() - started >= 140);
});

test('dripMs sends an answer a byte at a time; $metadata comes at once', T, async (t) => {
	const mock = await start(t, { dripMs: 5 });
	const started = Date.now();
	const reply = await odata(mock, 'GET', 'Catalog_Склады', [['$top', '0']]);
	const bytes = Buffer.byteLength(JSON.stringify(reply.json));
	assert.equal(reply.status, 200);
	assert.deepEqual(reply.json.value, []);
	const elapsed = Date.now() - started;
	assert.ok(elapsed >= (bytes * 5) / 2, `${bytes} bytes in ${elapsed} ms`);

	const metadataStarted = Date.now();
	assert.equal((await metadataXml(mock)).status, 200);
	assert.ok(Date.now() - metadataStarted < 2000);
});

test(
	'poolSize: a request beyond it gets 400 with the exception body of the platform; maxInFlight is recorded',
	T,
	async (t) => {
		const mock = await start(t, { poolSize: 1, slowMs: 200 });
		const path = target(`${ODATA}Catalog_Склады`, [['$format', 'json']]);
		const replies = await Promise.all([request(mock, 'GET', path), request(mock, 'GET', path)]);
		assert.deepEqual(replies.map((r) => r.status).sort(), [200, 400]);
		const refused = replies.find((r) => r.status === 400);
		assert.equal(refused?.headers['content-type'], 'application/json; charset=utf-8');
		// 1C starts this body with a byte order mark.
		assert.deepEqual([...(refused?.body.subarray(0, 3) ?? [])], [0xef, 0xbb, 0xbf]);
		const body = JSON.parse(String(refused?.text).slice(1));
		assert.equal(body['#exception'], '{http://v8.1c.ru/8.1/data/core}Exception');
		assert.match(body.exception.descr, /\nДостигнуто предельное количество подключений к ИБ$/);
		assert.equal(mock.state.maxInFlight, 2);
	},
);

test('redirect, cfAccessRedirect and htmlOk', T, async (t) => {
	const other = await start(t);
	const mock = await start(t, { redirect: { to: other.url } });
	const path = target(`${ODATA}Catalog_Склады`, [['$format', 'json']]);
	const redirected = await request(mock, 'GET', path);
	assert.equal(redirected.status, 302);
	assert.equal(redirected.headers.location, `${other.url}${path}`);
	mock.set({ redirect: null, cfAccessRedirect: true });
	const access = await request(mock, 'GET', path);
	assert.equal(access.status, 302);
	assert.ok(
		String(access.headers.location).startsWith(
			'https://team.cloudflareaccess.com/cdn-cgi/access/login/',
		),
	);
	mock.set({ cfAccessRedirect: false, htmlOk: true });
	const html = await request(mock, 'GET', path);
	assert.equal(html.status, 200);
	assert.match(String(html.headers['content-type']), /^text\/html/);
	assert.ok(html.text.startsWith('<!DOCTYPE html>'));
	assert.equal(other.log.length, 0);
});

test('commitThenDrop applies the write and destroys the socket before the answer', T, async (t) => {
	const mock = await start(t, { commitThenDrop: true });
	await assert.rejects(
		odata(mock, 'POST', 'Catalog_Склады', [], {
			body: { Ref_Key: NEW_KEY, Description: 'Depozit nou' },
		}),
	);
	assert.equal(mock.log[0].status, 0);
	const read = await odata(mock, 'GET', `Catalog_Склады(guid'${NEW_KEY}')`);
	assert.equal(read.status, 200);
	assert.equal(read.json.Description, 'Depozit nou');
});

test(
	'oversizeBytes, bomJson, charsetHeader and pollutionKeys shape the JSON answer',
	T,
	async (t) => {
		const mock = await start(t, { oversizeBytes: 100_000 });
		const path = target(`${ODATA}Catalog_Склады`, [['$format', 'json']]);
		const big = await request(mock, 'GET', path);
		assert.ok(big.body.length >= 100_000);
		assert.equal(JSON.parse(big.text).value.length, 2);
		mock.set({
			oversizeBytes: 0,
			bomJson: true,
			charsetHeader: 'windows-1251',
			pollutionKeys: true,
		});
		const reply = await request(mock, 'GET', path);
		assert.deepEqual([...reply.body.subarray(0, 3)], [0xef, 0xbb, 0xbf]);
		assert.match(String(reply.headers['content-type']), /charset=windows-1251/);
		assert.ok(reply.text.includes('Magazinul Bălți'));
		assert.ok(reply.text.includes('"__proto__":{"polluted":true}'));
		const parsed = JSON.parse(reply.text.slice(1));
		assert.ok(Object.prototype.hasOwnProperty.call(parsed.value[0], '__proto__'));
	},
);

// --- HTTP services and the sink ---

test(
	'HTTP services: echo, invoice.pdf, a 33 MiB answer and the bare answers of 1C itself',
	T,
	async (t) => {
		const mock = await start(t);
		const echo = await request(mock, 'POST', `${TRADE_BASE}/hs/test/echo?x=1`, {
			body: { a: 'ă' },
		});
		assert.deepEqual(JSON.parse(echo.text), {
			method: 'POST',
			path: `${TRADE_BASE}/hs/test/echo`,
			query: { x: '1' },
			body: { a: 'ă' },
		});
		const pdf = await request(mock, 'GET', `${TRADE_BASE}/hs/test/invoice.pdf`);
		assert.equal(pdf.headers['content-type'], 'application/pdf');
		assert.match(String(pdf.headers['content-disposition']), /filename="invoice\.pdf"/);
		assert.equal(pdf.body.subarray(0, 5).toString('latin1'), '%PDF-');
		const big = await request(mock, 'GET', `${TRADE_BASE}/hs/test/big`);
		assert.ok(big.body.length > 32 * 1024 * 1024);
		// A handler that sets only the body: no Content-Type and no byte order mark, as real 1C sends it.
		const plain = await request(mock, 'GET', `${TRADE_BASE}/hs/test/plain`);
		assert.deepEqual(
			[plain.status, plain.headers['content-type'], plain.text],
			[200, undefined, '{"ok": true, "name": "Șurub «пример»"}'],
		);
		const none = await request(mock, 'GET', `${TRADE_BASE}/hs/test/none`);
		const noHandler = await request(mock, 'DELETE', `${TRADE_BASE}/hs/test/invoice.pdf`);
		for (const [reply, status] of [[none, 404] as const, [noHandler, 405] as const]) {
			assert.deepEqual(
				[reply.status, reply.text, reply.headers['content-type']],
				[status, '', undefined],
			);
		}
		// A handler that fails, and a method the user has no right to: plain text after a byte order mark.
		const failed = await request(mock, 'POST', `${TRADE_BASE}/hs/setup/run`);
		assert.equal(failed.status, 500);
		assert.match(failed.text, /^\uFEFF\{ОбщийМодуль\.НастройкаБазы\.Модуль\(35\)\}: Ошибка/);
		const auth = basic('reader', 'secret');
		const denied = await request(mock, 'POST', `${TRADE_BASE}/hs/test/echo`, { auth, body: {} });
		assert.deepEqual(
			[denied.status, denied.headers['content-type'], denied.text],
			[
				403,
				'text/plain; charset=UTF-8',
				'\uFEFFНедостаточно прав для использования ресурса с данным HTTP методом',
			],
		);
	},
);

test('the sink stores POSTed JSON without auth and lists it on GET', T, async (t) => {
	const mock = await start(t);
	const posted = await request(mock, 'POST', '/sink/products', {
		body: { products: [{ id: 1 }] },
		auth: null,
	});
	assert.equal(posted.status, 200);
	const bad = await request(mock, 'POST', '/sink', { body: '{oops', auth: null });
	assert.equal(bad.status, 400);
	const list = await request(mock, 'GET', '/sink', { auth: null });
	assert.deepEqual(JSON.parse(list.text), [
		{ path: '/sink/products', body: { products: [{ id: 1 }] } },
	]);
	assert.deepEqual(mock.state.sink, [{ path: '/sink/products', body: { products: [{ id: 1 }] } }]);
	assert.equal(mock.log.length, 0);
});
