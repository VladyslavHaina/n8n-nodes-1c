import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MAX_LITERAL_LENGTH, TOOL_MAX_LITERAL_LENGTH } from '../../nodes/shared/constants';
import { OneCError } from '../../nodes/shared/odata/errors';
import {
	assertCleanText,
	booleanLiteral,
	dateTimeLiteral,
	exact,
	guidLiteral,
	literalFor,
	normalizeDateTime,
	periodTime,
	numberLiteral,
	periodArg,
	stringLiteral,
} from '../../nodes/shared/odata/literals';

const GUID = '8d04ce3c-1c4a-11e6-80c4-00155d0a0b00';

const invalidInput = (err: unknown) => err instanceof OneCError && err.code === 'INVALID_INPUT';

test('stringLiteral quotes text and doubles every quote', () => {
	assert.equal(stringLiteral("O'Henry"), "'O''Henry'");
	assert.equal(stringLiteral("''"), "''''''");
	assert.equal(stringLiteral('Mașină Смартфон 😀'), "'Mașină Смартфон 😀'");
	assert.equal(stringLiteral(''), "''");
});

test('stringLiteral refuses control characters, DEL and lone surrogates', () => {
	for (const bad of [
		'a\u0000b',
		'a\tb',
		'a\nb',
		'a\rb',
		'a\u001fb',
		'a\u007fb',
		'\uD800',
		'a\uDC00b',
		'\uDE00\uD83D',
	]) {
		assert.throws(() => stringLiteral(bad), invalidInput, JSON.stringify(bad));
	}
	assert.throws(() => stringLiteral(42 as unknown as string), invalidInput);
});

test('stringLiteral caps the length, with the tool cap when asked', () => {
	assert.equal(stringLiteral('x'.repeat(MAX_LITERAL_LENGTH)).length, MAX_LITERAL_LENGTH + 2);
	assert.throws(() => stringLiteral('x'.repeat(MAX_LITERAL_LENGTH + 1)), invalidInput);
	assert.equal(
		stringLiteral('x'.repeat(TOOL_MAX_LITERAL_LENGTH), TOOL_MAX_LITERAL_LENGTH).length,
		TOOL_MAX_LITERAL_LENGTH + 2,
	);
	assert.throws(
		() => stringLiteral('x'.repeat(TOOL_MAX_LITERAL_LENGTH + 1), TOOL_MAX_LITERAL_LENGTH),
		invalidInput,
	);
	assertCleanText('ok', 2);
	assert.throws(() => assertCleanText('too long', 3), invalidInput);
});

test('guidLiteral writes lower case and refuses bad GUIDs', () => {
	assert.equal(guidLiteral(GUID.toUpperCase()), `guid'${GUID}'`);
	assert.equal(guidLiteral(` ${GUID} `), `guid'${GUID}'`);
	for (const bad of [
		'',
		'abc',
		GUID.replace(/-/g, ''),
		`{${GUID}}`,
		`${GUID}0`,
		GUID.replace('8', 'g'),
		`${GUID}') or (1 eq 1`,
	]) {
		assert.throws(() => guidLiteral(bad), invalidInput, bad);
	}
});

test('dateTimeLiteral accepts the three forms and drops fractions', () => {
	assert.equal(dateTimeLiteral('2026-11-24'), "datetime'2026-11-24T00:00:00'");
	assert.equal(dateTimeLiteral('2026-11-24T10:15'), "datetime'2026-11-24T10:15:00'");
	assert.equal(dateTimeLiteral('2026-11-24T10:15:30'), "datetime'2026-11-24T10:15:30'");
	assert.equal(dateTimeLiteral('2026-11-24T10:15:30.123'), "datetime'2026-11-24T10:15:30'");
	assert.equal(normalizeDateTime('0001-01-01'), '0001-01-01T00:00:00');
	assert.equal(normalizeDateTime('3999-12-31T23:59:59'), '3999-12-31T23:59:59');
	assert.equal(normalizeDateTime('2024-02-29'), '2024-02-29T00:00:00');
	assert.equal(normalizeDateTime('2000-02-29'), '2000-02-29T00:00:00');
});

test('dateTimeLiteral refuses time zones and invalid dates', () => {
	for (const bad of [
		'2026-11-24T10:15:00Z',
		'2026-11-24T10:15:00+02:00',
		'2026-11-24T10:15:00-05:00',
		'2026-11-24T10:15:00.000+0200',
		'2026-11-24Z',
		'2026-13-01',
		'2026-00-10',
		'2026-11-31',
		'2026-02-29',
		'1900-02-29',
		'0000-01-01',
		'4000-01-01',
		'2026-11-24T24:00',
		'2026-11-24T10:60',
		'2026-11-24T10:15:60',
		'2026-11-24T10:15.123',
		'2026-11-24 10:15',
		'24.11.2026',
		'2026-1-5',
		'',
	]) {
		assert.throws(() => dateTimeLiteral(bad), invalidInput, bad);
	}
	assert.throws(() => normalizeDateTime(new Date() as unknown as string), invalidInput);
});

test('periodArg extends a date-only value per bound and keeps a given time', () => {
	assert.equal(periodArg('2026-11-24', 'start'), "datetime'2026-11-24T00:00:00'");
	assert.equal(periodArg('2026-11-24', 'end'), "datetime'2026-11-24T23:59:59'");
	assert.equal(periodArg('2026-11-24', 'balanceAt'), "datetime'2026-11-25T00:00:00'");
	assert.equal(periodArg('2026-11-30', 'balanceAt'), "datetime'2026-12-01T00:00:00'");
	assert.equal(periodArg('2026-12-31', 'balanceAt'), "datetime'2027-01-01T00:00:00'");
	assert.equal(periodArg('2026-02-28', 'balanceAt'), "datetime'2026-03-01T00:00:00'");
	assert.equal(periodArg('2024-02-28', 'balanceAt'), "datetime'2024-02-29T00:00:00'");
	assert.equal(periodArg('2024-02-29', 'balanceAt'), "datetime'2024-03-01T00:00:00'");
	for (const bound of ['start', 'end', 'balanceAt'] as const) {
		assert.equal(periodArg('2026-11-24T10:15', bound), "datetime'2026-11-24T10:15:00'");
		assert.equal(periodArg('2026-11-24T00:00:00', bound), "datetime'2026-11-24T00:00:00'");
	}
	assert.throws(() => periodArg('3999-12-31', 'balanceAt'), invalidInput);
	assert.throws(() => periodArg('2026-11-24T10:15:00Z', 'end'), invalidInput);
	assert.throws(() => periodArg('', 'start'), invalidInput);
});

test('numberLiteral writes plain decimals without an exponent', () => {
	assert.equal(numberLiteral(10), '10');
	assert.equal(numberLiteral(-10.5), '-10.5');
	assert.equal(numberLiteral(-0), '0');
	assert.equal(numberLiteral('150.25'), '150.25');
	assert.equal(numberLiteral(' 7 '), '7');
	assert.equal(numberLiteral('007'), '7');
	assert.equal(numberLiteral(0.1), '0.1');
	assert.equal(numberLiteral(10.1 + 20.2), '30.3');
	assert.equal(numberLiteral(123456789012345), '123456789012345');
	assert.equal(numberLiteral(1e-7), '0.0000001');
	assert.equal(numberLiteral(-1.5e-7), '-0.00000015');
	assert.equal(numberLiteral(1.2345e-10), '0.00000000012345');
	assert.equal(numberLiteral('0.0000001'), '0.0000001');
	assert.equal(numberLiteral(1e15), '1000000000000000');
	assert.equal(numberLiteral(-1e15), '-1000000000000000');
});

test('numberLiteral refuses exponents, non-finite and too large values', () => {
	for (const bad of [
		'1e5',
		'1E5',
		'+5',
		'10,5',
		'0x10',
		'.5',
		'5.',
		'',
		'1 0',
		NaN,
		Infinity,
		-Infinity,
		1e15 + 1,
		'1000000000000001',
		1e21,
	]) {
		assert.throws(() => numberLiteral(bad), invalidInput, String(bad));
	}
	assert.throws(() => numberLiteral(true as unknown as number), invalidInput);
});

test('numberLiteral refuses text with more than 15 significant digits instead of rounding it', () => {
	const tooPrecise = (err: unknown) =>
		invalidInput(err) && /15 significant digits/.test((err as Error).message);
	for (const bad of ['999999999999999.99', '0.1234567890123456789', '12345678901234.56789']) {
		assert.throws(() => numberLiteral(bad), tooPrecise, bad);
	}
	for (const exact of [
		'9999999999999.99',
		'123456789012.345',
		'-0.000000123',
		'0.00000000000000012345',
	]) {
		assert.equal(numberLiteral(exact), exact);
	}
	assert.equal(numberLiteral('0001.50000000000000000000'), '1.5');
});

test('numberLiteral refuses 16 significant digits, which a double may round', () => {
	assert.throws(
		() => numberLiteral('9007199254740.993'),
		(err: unknown) => invalidInput(err) && /15 significant digits/.test((err as Error).message),
	);
});

test('booleanLiteral accepts booleans and their two strings only', () => {
	assert.equal(booleanLiteral(true), 'true');
	assert.equal(booleanLiteral(false), 'false');
	assert.equal(booleanLiteral('true'), 'true');
	assert.equal(booleanLiteral('false'), 'false');
	for (const bad of ['True', 'yes', '1', '', 1, null]) {
		assert.throws(() => booleanLiteral(bad as string), invalidInput, String(bad));
	}
});

test('literalFor gives the golden literal for every Edm type', () => {
	const cases: Array<[string, unknown, string]> = [
		['Edm.Guid', GUID.toUpperCase(), `guid'${GUID}'`],
		['Edm.Guid', '', "guid'00000000-0000-0000-0000-000000000000'"],
		['Edm.Guid', null, "guid'00000000-0000-0000-0000-000000000000'"],
		['Edm.DateTime', '2026-11-24T10:15', "datetime'2026-11-24T10:15:00'"],
		['Edm.DateTime', '', "datetime'0001-01-01T00:00:00'"],
		['Edm.DateTime', null, "datetime'0001-01-01T00:00:00'"],
		['Edm.Boolean', 'true', 'true'],
		['Edm.Boolean', false, 'false'],
		['Edm.Int16', '5', '5'],
		['Edm.Int32', -12, '-12'],
		['Edm.Int64', '123456789012', '123456789012'],
		['Edm.Double', 150.25, '150.25'],
		['Edm.Decimal', '0.10', '0.1'],
		['Edm.Byte', 255, '255'],
		['Edm.SByte', -5, '-5'],
		['Edm.Single', 1.5, '1.5'],
	];
	for (const [type, value, expected] of cases) {
		assert.equal(literalFor(type, value), expected, `${type} ${String(value)}`);
	}
});

test('literalFor refuses unknown types and values of the wrong kind', () => {
	for (const type of [
		'Edm.Binary',
		'Edm.Time',
		'Edm.DateTimeOffset',
		'Collection(StandardODATA.Document_X_Товары_RowType)',
		'StandardODATA.ВидыНоменклатуры',
	]) {
		assert.throws(() => literalFor(type, 'x'), invalidInput, type);
	}
	const wrong: Array<[string, unknown]> = [
		['Edm.Guid', undefined],
		['Edm.Guid', 'x'],
		['Edm.DateTime', undefined],
		['Edm.DateTime', '2026-11-24T10:15:00+02:00'],
		['Edm.Int32', null],
		['Edm.Double', ''],
		['Edm.Boolean', null],
	];
	for (const [type, value] of wrong) {
		assert.throws(() => literalFor(type, value), invalidInput, `${type} ${String(value)}`);
	}
});

test('a bound of a period given as the first moment of a day means that day', () => {
	const zone = 'Europe/Chisinau';
	const at = (value: unknown) => periodTime(value, zone);
	const luxon = (iso: string | null) => ({ toISO: () => iso });
	assert.equal(at(luxon('2026-12-24T00:00:00.000+02:00')), '2026-12-24');
	assert.equal(at(new Date('2026-07-01T00:00:00+03:00')), '2026-07-01');
	assert.equal(at('2026-12-23T22:00:00Z'), '2026-12-24');
	assert.equal(at(luxon('2026-12-24T00:00:01.000+02:00')), '2026-12-24T00:00:01');
	// {{ $today }} of a workflow whose time zone is not that of 1C.
	assert.equal(at(luxon('2026-12-24T00:00:00.000-05:00')), '2026-12-24');
	assert.equal(at(luxon('2026-12-24T00:00:00.000Z')), '2026-12-24');
	// Months from startOf to endOf fit together there too.
	assert.equal(at(luxon('2026-10-31T23:59:59.999-04:00')), '2026-10-31T23:59:59');
	assert.equal(at(luxon('2026-11-01T00:00:00.000-04:00')), '2026-11-01');
	// {{ $now }} of a workflow that runs at midnight is a moment.
	assert.equal(at(luxon('2026-12-24T00:00:00.412+02:00')), '2026-12-24T00:00:00');
	assert.equal(at(new Date('2026-12-23T22:00:00.412Z')), '2026-12-24T00:00:00');
	// Typed without a zone it is that very moment.
	assert.equal(at('2026-12-24T00:00:00'), '2026-12-24T00:00:00');
	assert.equal(at('2026-12-24'), '2026-12-24');
	assert.equal(at(''), '');
	for (const invalidDate of [luxon(null), new Date(NaN)]) {
		assert.throws(() => at(invalidDate), invalidInput);
	}
});

test('a calculated number loses its noise, and a long one none of its digits', () => {
	for (const [given, wanted] of [
		[10.1 + 20.2, 30.3],
		[0.1 + 0.7, 0.8],
		[4.35 * 100, 435],
		[3 * 1.1, 3.3],
		[-(0.1 + 0.2), -0.3],
		[0.1 * 3 * 1e-7, 3e-8],
		[123456789012.34567, 123456789012.34567],
		[10 / 3, 10 / 3],
		[1234567890123457, 1234567890123457],
		[0.000001234567890123, 0.000001234567890123],
		[1e21, 1e21],
		[0, 0],
	]) {
		assert.equal(exact(given), wanted, String(given));
	}
	// Quantity times price, as an order sends it.
	for (let i = 1; i <= 2000; i++) {
		const [quantity, price] = [(i * 7919) % 100_000, (i * 104_729) % 10_000_000];
		const wanted = Number((BigInt(quantity) * BigInt(price)).toString()) / 100_000;
		assert.equal(exact((quantity / 1000) * (price / 100)), exact(wanted));
	}
});
