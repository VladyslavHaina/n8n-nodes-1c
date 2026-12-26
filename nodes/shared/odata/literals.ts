import { MAX_LITERAL_LENGTH } from '../constants';
import type { EdmType } from '../types';
import { invalid } from './errors';

export const EMPTY_GUID = '00000000-0000-0000-0000-000000000000';
export const EMPTY_DATE = '0001-01-01T00:00:00';
const MAX_ABS_NUMBER = 1e15;
// A double keeps every number of up to 15 significant digits exactly, and may round longer ones.
const MAX_SIGNIFICANT_DIGITS = 15;
const GUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,9})?)?)?$/;
const ZONED = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})$/i;
const NUMBER_PATTERN = /^-?\d+(?:\.\d+)?$/;
const LONE_SURROGATE = /[\uD800-\uDFFF]/u;
export const NUMERIC_TYPES = new Set([
	'Edm.Int16',
	'Edm.Int32',
	'Edm.Int64',
	'Edm.Double',
	'Edm.Decimal',
	'Edm.Byte',
	'Edm.SByte',
	'Edm.Single',
]);
const DATE_MESSAGE =
	'Dates must look like 2026-11-24, 2026-11-24T10:15 or 2026-11-24T10:15:30, with a year from 0001 to 3999 and no time zone (1C times have none).';
const NUMBER_MESSAGE =
	'Numbers must be written with digits and an optional decimal point, like 10 or -10.5, with no exponent, at most 15 significant digits and at most 1000000000000000 in size.';

export function assertCleanText(value: string, maxLength: number): void {
	if (typeof value !== 'string') throw invalid('Expected a text value.');
	for (let i = 0; i < value.length; i++) {
		const code = value.charCodeAt(i);
		if (code < 0x20 || code === 0x7f) {
			throw invalid('Text values cannot contain control characters such as line breaks or tabs.');
		}
	}
	if (LONE_SURROGATE.test(value)) {
		throw invalid('A text value contains a broken Unicode character.');
	}
	if (value.length > maxLength) {
		throw invalid(`Text values can have at most ${maxLength} characters.`);
	}
}

export function stringLiteral(value: string, maxLength: number = MAX_LITERAL_LENGTH): string {
	assertCleanText(value, maxLength);
	return `'${value.replace(/'/g, "''")}'`;
}

export function isGuid(value: string): boolean {
	return GUID_PATTERN.test(value.trim());
}

export function guidLiteral(value: string): string {
	const text = typeof value === 'string' ? value.trim() : '';
	if (!GUID_PATTERN.test(text)) {
		throw invalid(
			'Not a valid GUID. A GUID has 32 hexadecimal digits in the form 8d04ce3c-1c4a-11e6-80c4-00155d0a0b00.',
		);
	}
	return `guid'${text.toLowerCase()}'`;
}

function daysInMonth(year: number, month: number): number {
	if (month === 2) return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0 ? 29 : 28;
	return [4, 6, 9, 11].includes(month) ? 30 : 31;
}

function parseDate(value: string): { year: number; month: number; day: number; time?: string } {
	const match = typeof value === 'string' ? DATE_PATTERN.exec(value.trim()) : null;
	if (match) {
		const [, y, m, d, hours, minutes, seconds = '00'] = match;
		const year = Number(y);
		const month = Number(m);
		const day = Number(d);
		const timeValid =
			hours === undefined ||
			(Number(hours) <= 23 && Number(minutes) <= 59 && Number(seconds) <= 59);
		if (
			year >= 1 &&
			year <= 3999 &&
			month >= 1 &&
			month <= 12 &&
			day >= 1 &&
			day <= daysInMonth(year, month) &&
			timeValid
		) {
			return {
				year,
				month,
				day,
				time: hours === undefined ? undefined : `${hours}:${minutes}:${seconds}`,
			};
		}
	}
	throw invalid(DATE_MESSAGE);
}

function formatDate(year: number, month: number, day: number, time: string): string {
	const pad = (n: number, width: number) => String(n).padStart(width, '0');
	return `${pad(year, 4)}-${pad(month, 2)}-${pad(day, 2)}T${time}`;
}

export function normalizeDateTime(value: string): string {
	const { year, month, day, time } = parseDate(value);
	return formatDate(year, month, day, time ?? '00:00:00');
}

export function dateTimeLiteral(value: string): string {
	return `datetime'${normalizeDateTime(value)}'`;
}

/** The current time in `timeZone` as a naive 1C date-time, YYYY-MM-DDTHH:MM:SS. */
export function nowLocal(timeZone: string, now: Date = new Date()): string {
	const parts = new Intl.DateTimeFormat('en-US', {
		timeZone,
		hourCycle: 'h23',
		year: 'numeric',
		month: '2-digit',
		day: '2-digit',
		hour: '2-digit',
		minute: '2-digit',
		second: '2-digit',
	}).formatToParts(now);
	const part = (type: string) => parts.find((p) => p.type === type)?.value;
	return `${part('year')}-${part('month')}-${part('day')}T${part('hour')}:${part('minute')}:${part('second')}`;
}

/** What n8n hands over for a date, as text; any other value as it is. */
function dateText(value: unknown): unknown {
	const luxon = isLuxon(value);
	// A date that n8n could not parse must not pass for an empty one.
	if (value instanceof Date ? Number.isNaN(value.getTime()) : luxon && !value.toISO()) {
		throw invalid(DATE_MESSAGE);
	}
	return value instanceof Date ? value.toISOString() : luxon ? value.toISO() : value;
}

/** A date and time with a zone, such as {{ $now }}, as 1C's local time; any other value as it is. */
export function localTime(value: unknown, timeZone: string): unknown {
	const text = dateText(value);
	if (typeof text !== 'string' || !ZONED.test(text.trim())) return text;
	const at = new Date(text.trim());
	return Number.isNaN(at.getTime()) ? text : nowLocal(timeZone, at);
}

// The first and the last moment of a day, as {{ $today }} and Luxon's endOf('month') give them.
const DAY_START = /^(\d{4}-\d{2}-\d{2})T00:00(?::00(?:\.0+)?)?(?:Z|[+-]\d{2}:?\d{2})$/;
const DAY_END = /^(\d{4}-\d{2}-\d{2}T23:59:59)\.999(?:Z|[+-]\d{2}:?\d{2})$/;

/**
 * One bound of a period as 1C's local time. The first or last moment of a day is one in the zone of the workflow,
 * which can differ from 1C's, and means that day. A first moment stays without a time, as a typed date, or a period
 * that ends on {{ $today }} would leave today out.
 */
export function periodTime(value: unknown, timeZone: string): unknown {
	const text = dateText(value);
	const local = localTime(text, timeZone);
	if (typeof text !== 'string' || typeof local !== 'string' || local === text) return local;
	const own = DAY_START.exec(text.trim()) ?? DAY_END.exec(text.trim());
	if (own) return own[1];
	return new Date(text.trim()).getTime() % 1000 === 0 ? local.replace(/T00:00:00$/, '') : local;
}

function isLuxon(value: unknown): value is { toISO(): string | null } {
	return typeof (value as { toISO?: unknown } | null)?.toISO === 'function';
}

/** One bound of a period as 1C writes it: a day without a time starts or ends it. */
export function periodMoment(value: string, bound: 'start' | 'end' | 'balanceAt'): string {
	const { year, month, day, time } = parseDate(value);
	if (time !== undefined) return formatDate(year, month, day, time);
	if (bound === 'start') return formatDate(year, month, day, '00:00:00');
	if (bound === 'end') return formatDate(year, month, day, '23:59:59');
	// A balance at a moment excludes movements at that moment, so a day ends at the next midnight.
	if (day < daysInMonth(year, month)) {
		return normalizeDateTime(formatDate(year, month, day + 1, '00:00:00'));
	}
	if (month < 12) return normalizeDateTime(formatDate(year, month + 1, 1, '00:00:00'));
	return normalizeDateTime(formatDate(year + 1, 1, 1, '00:00:00'));
}

export function periodArg(value: string, bound: 'start' | 'end' | 'balanceAt'): string {
	return `datetime'${periodMoment(value, bound)}'`;
}

function plainDecimal(n: number): string {
	const text = String(n);
	// String() writes numbers below 1e-6 with an exponent, which the literal must not have.
	const match = /^(-?)(\d)(?:\.(\d+))?e-(\d+)$/.exec(text);
	if (!match) return text;
	const [, sign, digit, fraction = '', exponent] = match;
	return `${sign}0.${'0'.repeat(Number(exponent) - 1)}${digit}${fraction}`;
}

/**
 * Without the noise of a calculation, such as 10.1 + 20.2 = 30.299999999999997. Only noise makes a number three digits
 * longer than it is when rounded: 123456789012.34567 is meant as it is.
 */
export function exact(value: number): number {
	const rounded = Number(value.toPrecision(MAX_SIGNIFICANT_DIGITS));
	const digits = (n: number) => String(n).replace(/e.*|\D/g, '').length;
	return digits(value) - digits(rounded) >= 3 ? rounded : value;
}

export function numberLiteral(value: number | string): string {
	let n = NaN;
	if (typeof value === 'number') n = exact(value);
	else if (typeof value === 'string' && NUMBER_PATTERN.test(value.trim())) {
		const digits = value.trim().replace(/[-.]/g, '').replace(/^0+/, '').replace(/0+$/, '');
		if (digits.length <= MAX_SIGNIFICANT_DIGITS) n = Number(value);
	}
	if (!Number.isFinite(n) || Math.abs(n) > MAX_ABS_NUMBER) throw invalid(NUMBER_MESSAGE);
	return plainDecimal(n);
}

export function booleanLiteral(value: boolean | string): string {
	const v = typeof value === 'string' ? value.trim() : value;
	if (v === true || v === 'true') return 'true';
	if (v === false || v === 'false') return 'false';
	throw invalid('Expected true or false.');
}

export function literalFor(type: EdmType, value: unknown): string {
	if (type === 'Edm.Guid') {
		return value === null || value === '' ? `guid'${EMPTY_GUID}'` : guidLiteral(value as string);
	}
	if (type === 'Edm.DateTime') {
		return value === null || value === ''
			? `datetime'${EMPTY_DATE}'`
			: dateTimeLiteral(value as string);
	}
	if (type === 'Edm.Boolean') return booleanLiteral(value as boolean | string);
	if (NUMERIC_TYPES.has(type)) return numberLiteral(value as number | string);
	throw invalid(`Values of type ${type} cannot be written as an OData literal.`);
}
