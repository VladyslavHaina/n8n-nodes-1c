import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
	MAX_OR_VALUES,
	MAX_RAW_FILTER_LENGTH,
	TOOL_MAX_LITERAL_LENGTH,
} from '../../nodes/shared/constants';
import { OneCError } from '../../nodes/shared/odata/errors';
import { andAll, buildFilter, checkRawFilter } from '../../nodes/shared/odata/filter';
import type { FilterRow, FilterTarget } from '../../nodes/shared/types';

const GUID = '8d04ce3c-1c4a-11e6-80c4-00155d0a0b00';

const hasCode = (code: string) => (err: unknown) => err instanceof OneCError && err.code === code;
const invalidInput = hasCode('INVALID_INPUT');

// Shaped like Document_ЗаказКлиента: a reference, a composite and a tabular section.
const ORDER: FilterTarget = {
	fields: new Map([
		['Ref_Key', 'Edm.Guid'],
		['Number', 'Edm.String'],
		['Date', 'Edm.DateTime'],
		['Posted', 'Edm.Boolean'],
		['Контрагент_Key', 'Edm.Guid'],
		['СуммаДокумента', 'Edm.Double'],
		['КоличествоПозиций', 'Edm.Int64'],
		['Комментарий', 'Edm.String'],
		['ДокументОснование', 'Edm.String'],
		['ДокументОснование_Type', 'Edm.String'],
		['Товары', 'Collection(StandardODATA.Document_ЗаказКлиента_Товары_RowType)'],
	]),
};

// Shaped like the result of AccumulationRegister_ТоварыНаСкладах/Balance: no navigation properties.
const BALANCE: FilterTarget = {
	fields: new Map([
		['Номенклатура_Key', 'Edm.Guid'],
		['Склад_Key', 'Edm.Guid'],
		['ВНаличииBalance', 'Edm.Double'],
		['ВидЗапаса', 'Edm.String'],
	]),
};

const normal = { toolMode: false };
const row = (field: string, operator: FilterRow['operator'], value: unknown): FilterRow => ({
	field,
	operator,
	value,
});

test('buildFilter writes the golden condition for each type and operator', () => {
	const cases: Array<[FilterRow, string]> = [
		[row('Комментарий', 'eq', "O'Neill"), "(Комментарий eq 'O''Neill')"],
		[row('Number', 'ne', 'ЗК-0001'), "(Number ne 'ЗК-0001')"],
		[row('Number', 'gt', 1001), "(Number gt '1001')"],
		[row('Контрагент_Key', 'eq', GUID.toUpperCase()), `(Контрагент_Key eq guid'${GUID}')`],
		[
			row('Контрагент_Key', 'eq', ''),
			"(Контрагент_Key eq guid'00000000-0000-0000-0000-000000000000')",
		],
		[row('Date', 'ge', '2026-11-01'), "(Date ge datetime'2026-11-01T00:00:00')"],
		[row('Date', 'lt', '2026-11-24T10:15'), "(Date lt datetime'2026-11-24T10:15:00')"],
		[row('Posted', 'eq', true), '(Posted eq true)'],
		[row('Posted', 'ne', 'false'), '(Posted ne false)'],
		[row('СуммаДокумента', 'gt', '100.5'), '(СуммаДокумента gt 100.5)'],
		[row('СуммаДокумента', 'le', 1e-7), '(СуммаДокумента le 0.0000001)'],
		[row('КоличествоПозиций', 'ge', 3), '(КоличествоПозиций ge 3)'],
		[row('Комментарий', 'contains', 'срочно'), "(like(Комментарий, '%срочно%'))"],
		[row('Number', 'startsWith', 'ЗК-'), "(like(Number, 'ЗК-%'))"],
		[row('Комментарий', 'contains', "50% O'Neill"), "(like(Комментарий, '%50[%] O''Neill%'))"],
		[row('Комментарий', 'contains', 'Болт [М8]  '), "(like(Комментарий, '%Болт [[]М8]  %'))"],
	];
	for (const [filterRow, expected] of cases) {
		assert.equal(buildFilter([filterRow], ORDER, 'and', normal), expected);
	}
	assert.equal(buildFilter([], ORDER, 'and', normal), undefined);
});

test('buildFilter joins rows with and or or, each in parentheses', () => {
	const rows = [row('Date', 'ge', '2026-11-01'), row('Date', 'lt', '2026-12-01')];
	assert.equal(
		buildFilter(rows, ORDER, 'and', normal),
		"(Date ge datetime'2026-11-01T00:00:00') and (Date lt datetime'2026-12-01T00:00:00')",
	);
	assert.equal(
		buildFilter([row('Posted', 'eq', true), row('Number', 'eq', 'x')], ORDER, 'or', normal),
		"(Posted eq true) or (Number eq 'x')",
	);
	assert.throws(() => buildFilter(rows, ORDER, 'xor' as 'and', normal), invalidInput);
});

test('buildFilter rewrites a reference X to its X_Key field', () => {
	assert.equal(
		buildFilter([row('Контрагент', 'eq', GUID)], ORDER, 'and', normal),
		`(Контрагент_Key eq guid'${GUID}')`,
	);
	assert.equal(
		buildFilter([row('Номенклатура', 'eq', GUID)], BALANCE, 'and', {
			toolMode: true,
			virtualTable: true,
		}),
		`(Номенклатура_Key eq guid'${GUID}')`,
	);
});

test('buildFilter refuses fields that are unknown, badly named, composite or not comparable', () => {
	assert.throws(
		() => buildFilter([row('Склад', 'eq', GUID)], ORDER, 'and', normal),
		(err: unknown) =>
			err instanceof OneCError &&
			err.code === 'NAME_NOT_FOUND' &&
			err.message.includes('Склад') &&
			err.message.includes('ask your 1C partner'),
	);
	assert.throws(
		() => buildFilter([row('Контрагент/ИНН', 'eq', 'x')], ORDER, 'and', normal),
		invalidInput,
	);
	assert.throws(
		() => buildFilter([row('__proto__', 'eq', 'x')], ORDER, 'and', normal),
		hasCode('NAME_NOT_FOUND'),
	);
	assert.throws(
		() => buildFilter([row('ДокументОснование', 'eq', GUID)], ORDER, 'and', normal),
		(err: unknown) => invalidInput(err) && (err as OneCError).message.includes('cast()'),
	);
	assert.throws(() => buildFilter([row('Товары', 'eq', 'x')], ORDER, 'and', normal), invalidInput);
});

test('buildFilter allows each operator only on the types it fits', () => {
	const refused: FilterRow[] = [
		row('Контрагент_Key', 'contains', 'ab'),
		row('СуммаДокумента', 'startsWith', '10'),
		row('Date', 'contains', '2026'),
		row('Контрагент_Key', 'gt', GUID),
		row('Posted', 'lt', true),
		row('Posted', 'ge', true),
		row('Number', 'like' as FilterRow['operator'], 'x'),
	];
	for (const filterRow of refused) {
		assert.throws(
			() => buildFilter([filterRow], ORDER, 'and', normal),
			invalidInput,
			filterRow.operator,
		);
	}
});

test('buildFilter types every value by the field, refusing values of the wrong kind', () => {
	const refused: FilterRow[] = [
		row('Контрагент_Key', 'eq', "x') or (Ref_Key ne guid'"),
		row('Date', 'ge', '2026-11-24T10:15:00Z'),
		row('СуммаДокумента', 'gt', '1e3'),
		row('Posted', 'eq', 'yes'),
		row('Комментарий', 'eq', 'line\nbreak'),
		row('Комментарий', 'eq', null),
		row('Комментарий', 'contains', 'a'),
		row('Комментарий', 'contains', 'two\nlines'),
	];
	for (const filterRow of refused) {
		assert.throws(
			() => buildFilter([filterRow], ORDER, 'and', normal),
			invalidInput,
			String(filterRow.value),
		);
	}
});

test('buildFilter applies the tool cap to text values in tool mode', () => {
	const long = 'x'.repeat(TOOL_MAX_LITERAL_LENGTH + 1);
	assert.equal(
		buildFilter([row('Комментарий', 'eq', long)], ORDER, 'and', normal),
		`(Комментарий eq '${long}')`,
	);
	assert.throws(
		() => buildFilter([row('Комментарий', 'eq', long)], ORDER, 'and', { toolMode: true }),
		invalidInput,
	);
	assert.equal(
		buildFilter([row('Комментарий', 'eq', 'abc')], ORDER, 'and', { toolMode: true }),
		"(Комментарий eq 'abc')",
	);
});

test('in tool mode an empty reference or date is an input error, not a match on empty values', () => {
	const tool = { toolMode: true };
	const emptyGuid = '00000000-0000-0000-0000-000000000000';
	for (const value of ['', null]) {
		for (const field of ['Контрагент', 'Контрагент_Key', 'Date']) {
			assert.throws(
				() => buildFilter([row(field, 'eq', value)], ORDER, 'and', tool),
				invalidInput,
				`${field} ${String(value)}`,
			);
		}
		assert.throws(
			() =>
				buildFilter([row('Номенклатура', 'eq', value)], BALANCE, 'and', {
					toolMode: true,
					virtualTable: true,
				}),
			invalidInput,
		);
	}
	assert.equal(
		buildFilter([row('Контрагент', 'eq', emptyGuid)], ORDER, 'and', tool),
		`(Контрагент_Key eq guid'${emptyGuid}')`,
	);
	assert.equal(
		buildFilter([row('Контрагент', 'eq', '')], ORDER, 'and', normal),
		`(Контрагент_Key eq guid'${emptyGuid}')`,
	);
	assert.equal(
		buildFilter([row('Date', 'eq', null)], ORDER, 'and', normal),
		"(Date eq datetime'0001-01-01T00:00:00')",
	);
});

test('buildFilter never builds an OR chain over MAX_OR_VALUES', () => {
	const rows = Array.from({ length: MAX_OR_VALUES }, () => row('Номенклатура', 'eq', GUID));
	assert.equal(buildFilter(rows, BALANCE, 'or', normal)?.split(' or ').length, MAX_OR_VALUES);
	assert.throws(
		() => buildFilter([...rows, row('Склад', 'eq', GUID)], BALANCE, 'or', normal),
		invalidInput,
	);
	assert.equal(
		buildFilter([...rows, row('Склад', 'eq', GUID)], BALANCE, 'and', normal)?.split(' and ').length,
		MAX_OR_VALUES + 1,
	);
});

test('buildFilter refuses text in a virtual-table condition from an AI agent', () => {
	const textRow = row('ВидЗапаса', 'eq', 'Собственный');
	assert.throws(
		() => buildFilter([textRow], BALANCE, 'and', { toolMode: true, virtualTable: true }),
		hasCode('TOOL_REFUSED'),
	);
	assert.throws(
		() =>
			buildFilter([row('ВидЗапаса', 'contains', 'Соб')], BALANCE, 'and', {
				toolMode: true,
				virtualTable: true,
				style: 'query',
			}),
		hasCode('TOOL_REFUSED'),
	);
	assert.equal(
		buildFilter([textRow], BALANCE, 'and', { toolMode: false, virtualTable: true, style: 'query' }),
		"(ВидЗапаса eq 'Собственный')",
	);
	assert.equal(
		buildFilter([textRow], BALANCE, 'and', { toolMode: true }),
		"(ВидЗапаса eq 'Собственный')",
	);
	assert.equal(
		buildFilter([row('Склад_Key', 'eq', GUID), row('ВНаличииBalance', 'gt', 0)], BALANCE, 'and', {
			toolMode: true,
			virtualTable: true,
		}),
		`(Склад_Key eq guid'${GUID}') and (ВНаличииBalance gt 0)`,
	);
});

test('buildFilter refuses any text value in the path styles, so quote, comma and parentheses cannot end an argument', () => {
	for (const style of ['path', 'pathDoubled'] as const) {
		for (const value of [
			"x'",
			"x',Period=datetime'2000-01-01T00:00:00",
			'a,b',
			'(x)',
			'x)',
			'plain',
		]) {
			assert.throws(
				() =>
					buildFilter([row('ВидЗапаса', 'eq', value)], BALANCE, 'and', {
						toolMode: false,
						virtualTable: true,
						style,
					}),
				(err: unknown) => invalidInput(err) && (err as OneCError).message.includes('Query string'),
				`${style} ${value}`,
			);
		}
		assert.equal(
			buildFilter([row('Номенклатура', 'eq', GUID)], BALANCE, 'and', {
				toolMode: false,
				virtualTable: true,
				style,
			}),
			`(Номенклатура_Key eq guid'${GUID}')`,
		);
	}
});

test('andAll wraps each present part in parentheses', () => {
	assert.equal(
		andAll([undefined, 'a eq 1', '', '(b eq 2) or (c eq 3)']),
		'(a eq 1) and ((b eq 2) or (c eq 3))',
	);
	assert.equal(andAll(['a eq 1']), '(a eq 1)');
	assert.equal(andAll([undefined, '']), undefined);
	assert.equal(andAll([]), undefined);
});

test('checkRawFilter passes clean text in normal mode and refuses it in tool mode', () => {
	for (const empty of [undefined, null, '', '   '])
		assert.equal(checkRawFilter(empty, false), undefined);
	assert.equal(
		checkRawFilter("  substringof('x', Description)  ", false),
		"substringof('x', Description)",
	);
	assert.equal(
		checkRawFilter('x'.repeat(MAX_RAW_FILTER_LENGTH), false)?.length,
		MAX_RAW_FILTER_LENGTH,
	);
	assert.throws(() => checkRawFilter('x'.repeat(MAX_RAW_FILTER_LENGTH + 1), false), invalidInput);
	assert.throws(() => checkRawFilter('Code eq 1\nor Code eq 2', false), invalidInput);
	assert.throws(() => checkRawFilter({ toString: () => 'x' }, false), invalidInput);
	for (const broken of ['true) or (true', "Code eq 'a", '(Code eq 1', "Code eq 'a'')"]) {
		assert.throws(() => checkRawFilter(broken, false), invalidInput, broken);
	}
	for (const fine of [
		"Description eq 'a)b'",
		"Description eq 'O''Neil ('",
		"cast(X,'Catalog_Y') ne null",
	]) {
		assert.equal(checkRawFilter(fine, false), fine);
	}
	assert.throws(() => checkRawFilter('Code eq 1', true), hasCode('TOOL_REFUSED'));
	assert.equal(checkRawFilter('', true), undefined);
	assert.equal(
		andAll([
			buildFilter([row('Posted', 'eq', true)], ORDER, 'and', normal),
			checkRawFilter('Code eq 1', false),
		]),
		'((Posted eq true)) and (Code eq 1)',
	);
});

test('a row with a path is written as that path, by its own type', () => {
	const cases: Array<[Partial<FilterRow>, string]> = [
		[{ path: 'Контрагент/ИНН', type: 'Edm.String', value: "O'N" }, "(Контрагент/ИНН eq 'O''N')"],
		[
			{ path: 'Контрагент/ИНН', type: 'Edm.String', value: '' },
			"(not like(Контрагент/ИНН, '%[^ ]%'))",
		],
		[
			{ path: "cast(Основание,'Document_Заказ')/Сумма", type: 'Edm.Double', value: 5 },
			"(cast(Основание,'Document_Заказ')/Сумма eq 5)",
		],
		[
			{ path: 'Основание', type: 'Document_Заказ', value: GUID },
			`(Основание eq cast(guid'${GUID}','Document_Заказ'))`,
		],
		[{ path: 'Статус', type: 'Enum_Статусы', value: 'Закрыт' }, "(Статус eq 'Закрыт')"],
		[
			{ path: 'Статус', type: 'Enum_Статусы', value: ['Закрыт', 'Открыт'], operator: 'ne' },
			"(Статус ne 'Закрыт' and Статус ne 'Открыт')",
		],
	];
	for (const [given, expected] of cases) {
		const filterRow = { ...row('any', 'eq', ''), ...given };
		assert.equal(buildFilter([filterRow], ORDER, 'and', normal), expected);
	}
	assert.throws(
		() =>
			buildFilter(
				[{ ...row('x', 'gt', 'Закрыт'), path: 'x', type: 'Enum_X' }],
				ORDER,
				'and',
				normal,
			),
		invalidInput,
	);
});

test('a path cannot bring a condition of its own', () => {
	for (const path of [
		'1 eq 1) or (Number',
		"Number eq 'x'",
		"like(Number,'%')",
		'A;B',
		'',
		'A,B',
	]) {
		assert.throws(
			() =>
				buildFilter(
					[{ ...row('Number', 'eq', 'x'), path, type: 'Edm.String' }],
					ORDER,
					'and',
					normal,
				),
			invalidInput,
			path,
		);
	}
	assert.throws(
		() =>
			buildFilter(
				[{ ...row('Number', 'eq', GUID), path: 'Number', type: "Document_X') or (1" }],
				ORDER,
				'and',
				normal,
			),
		invalidInput,
	);
});
