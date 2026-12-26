import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
	MAX_OR_VALUES,
	MAX_PATH_SEGMENT_CHARS,
	MAX_SEARCH_LENGTH,
} from '../../nodes/shared/constants';
import { OneCError } from '../../nodes/shared/odata/errors';
import { periodArg, stringLiteral } from '../../nodes/shared/odata/literals';
import {
	actionPath,
	assertName,
	entityPath,
	functionCall,
	keyPath,
	likePattern,
	searchFilter,
	searchPatterns,
	selectList,
} from '../../nodes/shared/odata/url';

const GUID = '8d04ce3c-1c4a-11e6-80c4-00155d0a0b00';
const A = '[aăâAĂÂ]';
const I = '[iîIÎ]';
const S = '[sșşSȘŞ]';
const T = '[tțţTȚŢ]';

const hasCode = (code: string) => (err: unknown) => err instanceof OneCError && err.code === code;
const invalidInput = hasCode('INVALID_INPUT');

test('names follow the identifier pattern and paths are percent-encoded', () => {
	assert.equal(
		entityPath('Catalog_Номенклатура'),
		'Catalog_%D0%9D%D0%BE%D0%BC%D0%B5%D0%BD%D0%BA%D0%BB%D0%B0%D1%82%D1%83%D1%80%D0%B0',
	);
	assert.equal(
		entityPath('InformationRegister_пр_Очередь_11_0'),
		encodeURIComponent('InformationRegister_пр_Очередь_11_0'),
	);
	assertName('_x1');
	assertName('x'.repeat(256));
	for (const bad of [
		'',
		'1abc',
		'a b',
		'a/b',
		"a'b",
		'a(b)',
		'a-b',
		'a.b',
		'a?b',
		'x'.repeat(257),
		'a\u0000',
	]) {
		assert.throws(() => entityPath(bad), invalidInput, JSON.stringify(bad));
	}
	assert.throws(() => assertName(undefined), invalidInput);
	assert.throws(
		() => entityPath('Catalog Items'),
		(err: unknown) => err instanceof OneCError && err.message.includes('"Catalog Items"'),
	);
});

test('keyPath and actionPath address one object by a lower-case GUID', () => {
	assert.equal(keyPath('Catalog_Items', GUID.toUpperCase()), `Catalog_Items(guid'${GUID}')`);
	assert.equal(
		keyPath('Document_Заказ', GUID),
		`${encodeURIComponent('Document_Заказ')}(guid'${GUID}')`,
	);
	assert.equal(actionPath('Document_Order', GUID, 'Post'), `Document_Order(guid'${GUID}')/Post`);
	assert.equal(
		actionPath('Document_Order', GUID, 'Unpost'),
		`Document_Order(guid'${GUID}')/Unpost`,
	);
	assert.throws(() => keyPath('Catalog_Items', `${GUID}')/Post?x=(guid'${GUID}`), invalidInput);
	assert.throws(() => keyPath('Catalog Items', GUID), invalidInput);
});

test('selectList joins checked names once each and refuses paths', () => {
	assert.equal(
		selectList(['Ref_Key', 'Description', 'Артикул', 'Ref_Key']),
		'Ref_Key,Description,Артикул',
	);
	assert.throws(() => selectList(['Ref_Key', 'Контрагент/Description']), invalidInput);
	assert.throws(() => selectList(['Ref_Key', '*']), invalidInput);
});

test('likePattern takes the text with every sign and space, and wraps it per mode', () => {
	assert.equal(likePattern('Samsung', { mode: 'contains', ignoreDiacritics: false }), '%Samsung%');
	assert.equal(likePattern('Samsung', { mode: 'startsWith', ignoreDiacritics: false }), 'Samsung%');
	assert.equal(
		likePattern(' 50%_[x]^  1\u00a0200 ', { mode: 'contains', ignoreDiacritics: false }),
		// 1C reads ] and ^ as they are, and fails on [^].
		'% 50[%][_][[]x]^  1\u00a0200 %',
	);
	assert.equal(likePattern("O'Neill", { mode: 'contains', ignoreDiacritics: false }), "%O'Neill%");
});

test('likePattern with ignoreDiacritics folds a i s t, so masina finds Mașină and Maşină', () => {
	const pattern = likePattern('masina', { mode: 'contains', ignoreDiacritics: true });
	assert.equal(pattern, `%m${A}${S}${I}n${A}%`);
	assert.equal(likePattern('mașină', { mode: 'contains', ignoreDiacritics: true }), pattern);
	assert.equal(likePattern('maşină', { mode: 'contains', ignoreDiacritics: true }), pattern);
	assert.equal(
		likePattern('ȚAȘT', { mode: 'startsWith', ignoreDiacritics: true }),
		`${T}${A}${S}${T}%`,
	);
	const like = new RegExp(`^${pattern.replace(/%/g, '.*')}$`, 'u');
	for (const name of ['Smart mașină', 'maşină', 'masina', 'mâşina']) {
		assert.match(name, like, name);
	}
	// Cyrillic а, é and ü are other letters and stay as they are.
	assert.equal(likePattern('ааéü', { mode: 'contains', ignoreDiacritics: true }), '%ааéü%');
});

test('searchFilter with ignoreDiacritics folds Russian е and ё, so мед finds Мёд', () => {
	const E = '[её]';
	const opts = { ignoreDiacritics: true, toolMode: true };
	assert.equal(searchFilter('мед', ['Description'], opts), `(like(Description, '%м${E}д%'))`);
	assert.equal(searchFilter('МЁД', ['Description'], opts), "(like(Description, '%М[ЕЁ]Д%'))");
	const like = new RegExp(`^.*м${E}д.*$`, 'iu');
	for (const name of ['Мёд липовый', 'мед', 'МЕД']) assert.match(name, like, name);
	assert.equal(
		searchFilter('мед', ['Description'], { ignoreDiacritics: false, toolMode: true }),
		"(like(Description, '%мед%'))",
	);
});

test('likePattern enforces the minimum and maximum length, stricter in tool mode', () => {
	assert.throws(
		() => likePattern('a', { mode: 'contains', ignoreDiacritics: false }),
		invalidInput,
	);
	assert.throws(() => searchPatterns(' x[^] ', { ignoreDiacritics: false, toolMode: false }), {
		message: 'Enter at least 2 characters to search (the characters [ ] ^ do not count).',
	});
	assert.equal(likePattern('ab', { mode: 'contains', ignoreDiacritics: false }), '%ab%');
	assert.throws(
		() => likePattern('ab', { mode: 'contains', ignoreDiacritics: false, toolMode: true }),
		invalidInput,
	);
	assert.equal(
		likePattern('abc', { mode: 'contains', ignoreDiacritics: false, toolMode: true }),
		'%abc%',
	);
	assert.equal(
		likePattern('x'.repeat(MAX_SEARCH_LENGTH), { mode: 'startsWith', ignoreDiacritics: false })
			.length,
		MAX_SEARCH_LENGTH + 1,
	);
	assert.throws(
		() =>
			likePattern('x'.repeat(MAX_SEARCH_LENGTH + 1), { mode: 'contains', ignoreDiacritics: false }),
		invalidInput,
	);
	assert.throws(
		() => likePattern(5 as unknown as string, { mode: 'contains', ignoreDiacritics: false }),
		invalidInput,
	);
});

test('a search for words still leaves out the signs and spaces between them', () => {
	assert.deepEqual(
		searchPatterns('  Болт [М8]\u00a0^x\n off', { ignoreDiacritics: false, toolMode: false }),
		['%Болт%', '%М8%', '%off%'],
	);
});

test('searchFilter needs every word in some field, in any word order', () => {
	const fields = ['Description', 'Артикул'];
	const opts = { ignoreDiacritics: false, toolMode: false };
	const filter = searchFilter('samsung a15', fields, opts);
	assert.equal(
		filter,
		"(like(Description, '%samsung%') or like(Артикул, '%samsung%')) and (like(Description, '%a15%') or like(Артикул, '%a15%'))",
	);
	const reversed = searchFilter('  A15   samsung ', fields, opts);
	assert.deepEqual(
		reversed.toLowerCase().split(' and ').sort(),
		filter.toLowerCase().split(' and ').sort(),
	);
	assert.equal(
		searchFilter('masina roșie', ['Description'], { ignoreDiacritics: true, toolMode: false }),
		`(like(Description, '%m${A}${S}${I}n${A}%')) and (like(Description, '%ro${S}${I}e%'))`,
	);
	assert.equal(searchFilter("O'Neill", ['Description'], opts), "(like(Description, '%O''Neill%'))");
});

test('searchFilter keeps the first four words of two or more characters', () => {
	const opts = { ignoreDiacritics: false, toolMode: false };
	assert.equal(
		searchFilter('a bb c dd ee ff gg', ['Description'], opts),
		"(like(Description, '%bb%')) and (like(Description, '%dd%')) and (like(Description, '%ee%')) and (like(Description, '%ff%'))",
	);
	assert.throws(() => searchFilter('a b c', ['Description'], opts), invalidInput);
	assert.throws(
		() => searchFilter('ab', ['Description'], { ignoreDiacritics: false, toolMode: true }),
		invalidInput,
	);
	assert.equal(
		searchFilter('ab c', ['Description'], { ignoreDiacritics: false, toolMode: true }),
		"(like(Description, '%ab%'))",
	);
});

test('searchFilter keeps each OR chain within MAX_OR_VALUES fields', () => {
	const opts = { ignoreDiacritics: false, toolMode: false };
	const fields = Array.from({ length: MAX_OR_VALUES }, (_, i) => `F${i}`);
	assert.equal(searchFilter('ab', fields, opts).split(' or ').length, MAX_OR_VALUES);
	assert.throws(() => searchFilter('ab', [...fields, 'Extra'], opts), invalidInput);
	assert.throws(() => searchFilter('ab', [], opts), invalidInput);
	assert.throws(() => searchFilter('ab', ['Bad name'], opts), invalidInput);
});

test('functionCall in query style sends arguments as query pairs', () => {
	const condition = `(Номенклатура_Key eq guid'${GUID}')`;
	assert.deepEqual(
		functionCall(
			'InformationRegister_ЦеныНоменклатуры_RecordType',
			'SliceLast',
			[
				{ name: 'Period', literal: periodArg('2026-11-24', 'end') },
				{ name: 'Condition', literal: condition },
			],
			'query',
		),
		{
			path: `${encodeURIComponent('InformationRegister_ЦеныНоменклатуры_RecordType')}/SliceLast`,
			query: [
				['Period', "datetime'2026-11-24T23:59:59'"],
				['Condition', condition],
			],
		},
	);
	assert.deepEqual(
		functionCall(
			'AccountingRegister_Main',
			'Balance',
			[
				{ name: 'AccountCondition', literal: `(Account_Key eq guid'${GUID}')` },
				{ name: 'Dimensions', literal: stringLiteral('Номенклатура,Склад') },
				{ name: 'Top', literal: '10' },
			],
			'query',
		).query,
		[
			['AccountCondition', `(Account_Key eq guid'${GUID}')`],
			['Dimensions', 'Номенклатура,Склад'],
			['Top', '10'],
		],
	);
	assert.deepEqual(functionCall('AccumulationRegister_Stock', 'Balance', [], 'query'), {
		path: 'AccumulationRegister_Stock/Balance',
		query: [],
	});
});

test('functionCall in path style puts quoted conditions in the segment, inner quotes kept', () => {
	const args = [
		{ name: 'Period', literal: periodArg('2026-11-24', 'balanceAt') },
		{ name: 'Dimensions', literal: stringLiteral('Item,Warehouse') },
		{ name: 'Condition', literal: `(Item_Key eq guid'${GUID}')` },
	];
	const call = functionCall('AccumulationRegister_Stock', 'Balance', args, 'path');
	assert.equal(
		call.path,
		`AccumulationRegister_Stock/Balance(Period%3Ddatetime'2026-11-25T00%3A00%3A00'%2CDimensions%3D'Item%2CWarehouse'%2CCondition%3D'(Item_Key%20eq%20guid'${GUID}')')`,
	);
	assert.deepEqual(call.query, []);
	const accounting = functionCall(
		'AccountingRegister_Хозрасчетный',
		'Balance',
		[
			{ name: 'AccountCondition', literal: `(Account_Key eq guid'${GUID}')` },
			{
				name: 'Condition',
				literal: `(ExtDimension1 eq cast(guid'${GUID}','Catalog_Номенклатура'))`,
			},
		],
		'path',
	);
	assert.equal(
		decodeURIComponent(accounting.path),
		`AccountingRegister_Хозрасчетный/Balance(AccountCondition='(Account_Key eq guid'${GUID}')',Condition='(ExtDimension1 eq cast(guid'${GUID}','Catalog_Номенклатура'))')`,
	);
	assert.deepEqual(functionCall('AccumulationRegister_Stock', 'Balance', [], 'path'), {
		path: 'AccumulationRegister_Stock/Balance',
		query: [],
	});
});

test('functionCall in pathDoubled style doubles every quote inside conditions only', () => {
	const call = functionCall(
		'AccumulationRegister_Stock',
		'Balance',
		[
			{ name: 'Dimensions', literal: stringLiteral('Item') },
			{ name: 'AccountCondition', literal: `(Account_Key eq guid'${GUID}')` },
			{ name: 'Condition', literal: `(Item_Key eq guid'${GUID}')` },
		],
		'pathDoubled',
	);
	assert.equal(
		decodeURIComponent(call.path),
		`AccumulationRegister_Stock/Balance(Dimensions='Item',AccountCondition='(Account_Key eq guid''${GUID}'')',Condition='(Item_Key eq guid''${GUID}'')')`,
	);
});

test('functionCall refuses ?, + and \\ in the path styles only', () => {
	for (const style of ['path', 'pathDoubled'] as const) {
		for (const bad of ["(A eq 'x?y')", "(A eq 'x+y')", "(A eq 'x\\y')"]) {
			assert.throws(
				() =>
					functionCall(
						'AccumulationRegister_Stock',
						'Balance',
						[{ name: 'Condition', literal: bad }],
						style,
					),
				invalidInput,
				`${style} ${bad}`,
			);
		}
	}
	assert.deepEqual(
		functionCall(
			'AccumulationRegister_Stock',
			'Balance',
			[{ name: 'Condition', literal: "(A eq 'x+y')" }],
			'query',
		).query,
		[['Condition', "(A eq 'x+y')"]],
	);
});

test('functionCall refuses a function segment over MAX_PATH_SEGMENT_CHARS in the path styles', () => {
	// The decoded segment is Balance(Condition='<expr>'), 21 characters plus the expression.
	const expr = (length: number) => `X eq ${'1'.repeat(length - 5)}`;
	const fits = MAX_PATH_SEGMENT_CHARS - 21;
	const call = functionCall(
		'AccumulationRegister_Stock',
		'Balance',
		[{ name: 'Condition', literal: expr(fits) }],
		'path',
	);
	assert.equal(decodeURIComponent(call.path).split('/')[1].length, MAX_PATH_SEGMENT_CHARS);
	assert.throws(
		() =>
			functionCall(
				'AccumulationRegister_Stock',
				'Balance',
				[{ name: 'Condition', literal: expr(fits + 1) }],
				'path',
			),
		hasCode('REQUEST_TOO_LARGE'),
	);
	const keys = Array.from(
		{ length: MAX_OR_VALUES },
		() => `(Номенклатура_Key eq guid'${GUID}')`,
	).join(' or ');
	for (const style of ['path', 'pathDoubled'] as const) {
		assert.throws(
			() =>
				functionCall(
					'AccumulationRegister_ТоварыНаСкладах',
					'Balance',
					[{ name: 'Condition', literal: keys }],
					style,
				),
			(err: unknown) =>
				err instanceof OneCError &&
				err.code === 'REQUEST_TOO_LARGE' &&
				err.message.includes('UrlSegmentMaxLength') &&
				err.message.includes('Query string'),
		);
	}
	assert.equal(
		functionCall(
			'AccumulationRegister_ТоварыНаСкладах',
			'Balance',
			[{ name: 'Condition', literal: keys }],
			'query',
		).query.length,
		1,
	);
});

test('functionCall refuses bad names and arguments that are not literals', () => {
	for (const literal of [
		'Номенклатура,Склад',
		'2026-11-24',
		"datetime'x'",
		"guid'x') or (1 eq 1",
	]) {
		assert.throws(
			() =>
				functionCall(
					'AccumulationRegister_Stock',
					'Balance',
					[{ name: 'Dimensions', literal }],
					'query',
				),
			hasCode('INTERNAL'),
			literal,
		);
	}
	assert.throws(() => functionCall('Bad set', 'Balance', [], 'query'), invalidInput);
	assert.throws(
		() => functionCall('AccumulationRegister_Stock', 'Balance()', [], 'query'),
		invalidInput,
	);
	assert.throws(
		() =>
			functionCall(
				'AccumulationRegister_Stock',
				'Balance',
				[{ name: 'Period=x', literal: '1' }],
				'path',
			),
		invalidInput,
	);
});

test('functionCall leaves the slash of a dotted name as it is, because Apache refuses %2F', () => {
	const literal = `(Номенклатура/Parent_Key eq guid'${GUID}')`;
	const { path } = functionCall(
		'AccumulationRegister_Stock',
		'Balance',
		[{ name: 'Condition', literal }],
		'path',
	);
	assert.doesNotMatch(path, /%2F/i);
	assert.equal(
		decodeURIComponent(path),
		`AccumulationRegister_Stock/Balance(Condition='${literal}')`,
	);
});
