import {
	MAX_LITERAL_LENGTH,
	MAX_OR_VALUES,
	MAX_RAW_FILTER_LENGTH,
	TOOL_MAX_LITERAL_LENGTH,
} from '../constants';
import type { FilterRow, FilterTarget } from '../types';
import { invalid, oneCError, PUBLISH_HINT } from './errors';
import {
	assertCleanText,
	guidLiteral,
	literalFor,
	localTime,
	periodTime,
	stringLiteral,
} from './literals';
import { setKind } from './metadata';
import { assertName, likePattern, PATH_STYLE_HINT } from './url';

interface FilterOptions {
	toolMode: boolean;
	/** Turns a date with a zone into 1C's local time. */
	timeZone?: string;
	style?: 'query' | 'path' | 'pathDoubled';
	virtualTable?: boolean;
}

const COMPARISONS = new Set(['eq', 'ne', 'gt', 'ge', 'lt', 'le']);
const ORDERINGS = new Set(['gt', 'ge', 'lt', 'le']);
// Names, slashes and casts, so that a path can never add a condition of its own.
const PATH = /^(?:[\p{L}\p{N}_/]|cast\(|,'[\p{L}\p{N}_]+'\))+$/u;
/** The pattern of a text that is not empty. */
export const NOT_EMPTY = '%[^ ]%';

function resolveField(field: unknown, target: FilterTarget): string {
	assertName(field);
	if (target.fields.has(field)) return field;
	// A reference X is published as the Guid field X_Key (and as navigation X on entity types).
	if (target.fields.has(`${field}_Key`)) return `${field}_Key`;
	throw oneCError('NAME_NOT_FOUND', {
		message: `The field ${field} in a filter or condition row is not in the 1C metadata of this object. ${PUBLISH_HINT}`,
	});
}

/**
 * A day without a time, also the first moment of a day such as {{ $today }}, means that whole day: documents have a
 * time. Less Than and Greater Than or Equal are right as they are.
 */
export function wholeDay(row: FilterRow, timeZone: string): FilterRow {
	if (row.type !== 'Edm.DateTime') return row;
	const value = periodTime(row.value, timeZone);
	if (typeof value !== 'string' || !/^\s*\d{4}-\d{2}-\d{2}\s*$/.test(value))
		return { ...row, value };
	const until = `${value.trim()}T23:59:59`;
	if (row.operator === 'le' || row.operator === 'gt') return { ...row, value: until };
	return { ...row, value, ...(row.operator === 'eq' || row.operator === 'ne' ? { until } : {}) };
}

function textOf(value: unknown): string {
	return (typeof value === 'number' && Number.isFinite(value) ? String(value) : value) as string;
}

/** A list of values, or a link of several kinds, whose type fieldPath gives as Enum_X or as the kind of the record. */
function kindCondition(field: string, { operator, value }: FilterRow, type: string): string {
	assertName(type);
	if (operator !== 'eq' && operator !== 'ne') {
		throw invalid(`${field} can only be compared with Equals and Not Equals.`);
	}
	if (type.startsWith('Enum_')) {
		const values: unknown[] = Array.isArray(value) ? value : [value];
		return values
			.map((one) => {
				assertName(one);
				return `${field} ${operator} '${one}'`;
			})
			.join(operator === 'eq' ? ' or ' : ' and ');
	}
	return `${field} ${operator} cast(${guidLiteral(value as string)},'${type}')`;
}

function condition(row: FilterRow, target: FilterTarget, opts: FilterOptions): string {
	const own = comparison(row, target, opts);
	return row.gone ? [own, ...row.gone].map((one) => `(${one})`).join(' or ') : own;
}

function comparison(row: FilterRow, target: FilterTarget, opts: FilterOptions): string {
	if (row.path !== undefined && !PATH.test(row.path)) assertName(row.path);
	const field = row.path ?? resolveField(row.field, target);
	const type = (row.path === undefined ? target.fields.get(field) : row.type) as string;
	const operator: string = row.operator;
	if (row.path !== undefined && (type.startsWith('Enum_') || setKind(type) !== 'unknown')) {
		return kindCondition(field, row, type);
	}
	if (type === 'Edm.String') {
		// A model may send only GUID, date, number and boolean values to Condition=; enums are text.
		if (opts.virtualTable && opts.toolMode && !row.fixed) {
			throw oneCError('TOOL_REFUSED', {
				message: 'An AI agent cannot use text values in a virtual-table condition.',
			});
		}
		if (target.fields.has(`${field}_Type`)) {
			throw invalid(
				`The field ${field} can hold values of several types; use a raw filter with cast() for it.`,
			);
		}
		// With undoubled inner quotes a text value could end the argument and add or replace others.
		if (opts.style === 'path' || opts.style === 'pathDoubled') {
			throw invalid(
				`Text values cannot be sent in a virtual-table condition when the credential passes virtual-table parameters in the URL path. ${PATH_STYLE_HINT}`,
			);
		}
		// 1C cannot compare a text of unlimited length with an empty one.
		if (row.path !== undefined && row.value === '' && (operator === 'eq' || operator === 'ne')) {
			return `${operator === 'eq' ? 'not ' : ''}like(${field}, '${NOT_EMPTY}')`;
		}
	}
	const maxLength = opts.toolMode ? TOOL_MAX_LITERAL_LENGTH : MAX_LITERAL_LENGTH;
	if (operator === 'contains' || operator === 'startsWith') {
		if (type !== 'Edm.String') {
			throw invalid(`${operator} works only on text fields, and ${field} is not one.`);
		}
		const pattern = likePattern(textOf(row.value), {
			mode: operator,
			ignoreDiacritics: false,
			toolMode: opts.toolMode,
		});
		return `like(${field}, ${stringLiteral(pattern, maxLength)})`;
	}
	if (!COMPARISONS.has(operator)) {
		throw invalid('Filter operators are eq, ne, gt, ge, lt, le, contains and startsWith.');
	}
	if (ORDERINGS.has(operator) && (type === 'Edm.Guid' || type === 'Edm.Boolean')) {
		throw invalid(
			`${operator} cannot be used on ${field}: references and booleans support only eq and ne.`,
		);
	}
	// A missing key would become the empty literal and match the records that have no reference.
	if (
		opts.toolMode &&
		(type === 'Edm.Guid' || type === 'Edm.DateTime') &&
		(row.value === '' || row.value === null)
	) {
		throw invalid(`A value is required for ${field}.`);
	}
	if (type === 'Edm.String') {
		return `${field} ${operator} ${stringLiteral(textOf(row.value), maxLength)}`;
	}
	const literal = literalFor(
		type,
		type === 'Edm.DateTime' && opts.timeZone ? localTime(row.value, opts.timeZone) : row.value,
	);
	if (row.until !== undefined) {
		const until = literalFor(type, row.until);
		return operator === 'eq'
			? `${field} ge ${literal} and ${field} le ${until}`
			: `${field} lt ${literal} or ${field} gt ${until}`;
	}
	return `${field} ${operator} ${literal}`;
}

export function buildFilter(
	rows: FilterRow[],
	target: FilterTarget,
	combine: 'and' | 'or',
	opts: FilterOptions,
): string | undefined {
	if (combine !== 'and' && combine !== 'or') {
		throw invalid('Combine conditions with and or with or.');
	}
	if (rows.length === 0) return undefined;
	// 1C fails on longer OR chains (a nesting limit); callers split bigger sets.
	if (combine === 'or' && rows.length > MAX_OR_VALUES) {
		throw invalid(`At most ${MAX_OR_VALUES} conditions can be combined with or.`);
	}
	return rows.map((row) => `(${condition(row, target, opts)})`).join(` ${combine} `);
}

export function andAll(parts: Array<string | undefined>): string | undefined {
	const present = parts.filter((part): part is string => Boolean(part));
	return present.length > 0 ? present.map((part) => `(${part})`).join(' and ') : undefined;
}

export function checkRawFilter(value: unknown, toolMode: boolean): string | undefined {
	if (value === undefined || value === null) return undefined;
	if (typeof value !== 'string') throw invalid('The raw filter must be text.');
	const text = value.trim();
	if (text === '') return undefined;
	if (toolMode) {
		throw oneCError('TOOL_REFUSED', { message: 'A raw filter is not available to an AI agent.' });
	}
	assertCleanText(text, MAX_RAW_FILTER_LENGTH);
	// An unbalanced text would close our parentheses and switch off the other conditions.
	let depth = 0;
	for (const c of text.replace(/'(?:[^']|'')*'/g, '')) {
		if (c === '(') depth++;
		else if (c === "'" || (c === ')' && --depth < 0)) depth = NaN;
	}
	if (depth !== 0) throw invalid('The raw filter has unbalanced parentheses or quotes.');
	return text;
}
