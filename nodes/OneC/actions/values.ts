import type { FieldInfo, ObjectInfo } from '../../shared/describe';
import { invalid, isRow, parseJson } from '../../shared/odata/errors';
import type { Near } from '../../shared/odata/links';
import { fromLink, isForm, linkedRecord, linkKey, ownerDepth } from '../../shared/odata/links';
import {
	booleanLiteral,
	EMPTY_DATE,
	EMPTY_GUID,
	exact,
	guidLiteral,
	localTime,
	normalizeDateTime,
	numberLiteral,
	NUMERIC_TYPES,
	periodTime,
} from '../../shared/odata/literals';
import { navigationTargetSet } from '../../shared/odata/metadata';
import type { ActionContext } from '../../shared/types';
import type { Row } from './common';

const INTEGER_TYPES = new Set(['Edm.Int16', 'Edm.Int32', 'Edm.Int64', 'Edm.Byte', 'Edm.SByte']);

/** A checked GUID in lower case. */
export function guidOf(value: unknown): string {
	return guidLiteral(value as string).slice("guid'".length, -1);
}

/** The field a name in the data means: itself, or X_Key for a link X. */
export function fieldFor(types: Map<string, string>, name: string): string | undefined {
	if (types.has(name)) return name;
	return types.get(`${name}_Key`) === 'Edm.Guid' ? `${name}_Key` : undefined;
}

/** A date as 1C's local time. In version 3 the first moment of a day, such as {{ $today }}, is that day in 1C too. */
function dateOf(ctx: ActionContext, value: unknown): unknown {
	if (!isForm(ctx)) return localTime(value, ctx.timeZone);
	const date = periodTime(value, ctx.timeZone);
	const isDay = date !== value && /^\d{4}-\d{2}-\d{2}$/.test(String(date));
	return isDay ? `${String(date)}T00:00:00` : date;
}

/** A value for the extension, which itself knows the type that it must have. */
export function untyped(ctx: ActionContext, value: unknown): unknown {
	return typeof value === 'number' ? exact(value) : dateOf(ctx, value);
}

function valueFor(type: string, value: unknown): unknown {
	if (value === null) {
		if (type === 'Edm.String') return '';
		if (type === 'Edm.Boolean') return false;
		if (NUMERIC_TYPES.has(type)) return 0;
	}
	if (type === 'Edm.String') {
		if (typeof value === 'string') return value;
		if (typeof value === 'number' && Number.isFinite(value)) return String(exact(value));
		throw invalid('Expected text.');
	}
	if (type === 'Edm.Guid') {
		return value === null || value === '' ? EMPTY_GUID : guidOf(value);
	}
	if (type === 'Edm.DateTime') {
		return value === null || value === '' ? EMPTY_DATE : normalizeDateTime(value as string);
	}
	if (type === 'Edm.Boolean') return booleanLiteral(value as boolean | string) === 'true';
	if (NUMERIC_TYPES.has(type)) {
		const number = Number(numberLiteral(value as number | string));
		if (INTEGER_TYPES.has(type) && !Number.isInteger(number)) {
			throw invalid('Expected a whole number.');
		}
		return number;
	}
	throw invalid(`Values of type ${type} cannot be written by this node.`);
}

const MAX_SHOWN = 120;

/** An AI agent writes nothing, so the error may show the value. */
export function coerce(label: string, type: string, value: unknown): unknown {
	try {
		return valueFor(type, value);
	} catch (error) {
		if (Number.isNaN(value)) {
			throw invalid(
				`${label}: the expression counts with something that is not a number. Check the numbers in the input: they need a point, such as 12.50.`,
			);
		}
		const text = typeof value === 'number' ? String(value) : String(JSON.stringify(value));
		const given = text.slice(0, MAX_SHOWN);
		throw invalid(
			NUMERIC_TYPES.has(type) && Number.isNaN(Number(value))
				? `${label}: ${given} is not a number. Write it with a point, such as 12.50.`
				: `${label}: ${(error as Error).message} The value is ${given}.${type === 'Edm.DateTime' ? dateHint(value) : ''}`,
		);
	}
}

/** What to write for a date as a sheet gives it: 26.12.2026, or the number that Excel keeps. */
function dateHint(value: unknown): string {
	const text = String(value);
	const code = /^\d{1,2}\.\d{1,2}\.\d{4}$/.test(text)
		? "DateTime.fromFormat($json.Date, 'd.M.yyyy').toISODate()"
		: /^\d{5}$/.test(text)
			? "DateTime.fromISO('1899-12-30').plus({ days: $json.Date }).toISODate()"
			: /^\d{5}\.\d+$/.test(text)
				? "DateTime.fromMillis(Math.round(($json.Date - 25569) * 86400) * 1000, { zone: 'utc' }).toISO({ includeOffset: false })"
				: '';
	return code === '' ? '' : ` Write {{ ${code} }}, with your field in place of Date.`;
}

/**
 * A value as 1C takes it. A link may also be the exact code or name of its record, or an object with its fields.
 * `owner` is the entity set the field belongs to, and `near` the values around it.
 */
export async function valueOf(
	ctx: ActionContext,
	owner: string,
	field: string,
	type: string,
	value: unknown,
	label: string,
	near: Near = [],
): Promise<unknown> {
	if (type === 'Edm.Guid' && field.endsWith('_Key')) {
		const link = field.slice(0, -'_Key'.length);
		return await linkKey(ctx, await ctx.model(), owner, link, value, label, near);
	}
	return coerce(label, type, type === 'Edm.DateTime' ? dateOf(ctx, value) : value);
}

/** What 1C says about the fields that need more than a type, by name; the columns of a table as Table.Column. */
export type FieldRules = Map<string, Pick<FieldInfo, 'mixed' | 'kinds' | 'values'>>;

export function fieldRules({ fields, tables }: ObjectInfo): FieldRules {
	const ruled = (place: string, list: FieldInfo[]) =>
		list
			.filter(({ mixed, values }) => mixed || values !== undefined)
			.map((one): [string, FieldInfo] => [place + one.field, one]);
	return new Map([
		...ruled('', fields),
		...tables.flatMap(({ name, fields: columns }) => ruled(`${name}.`, columns)),
	]);
}

/** The fields in the order to resolve them: a contract, or another record with an owner, after what may be that owner. */
export async function ownersFirst(
	ctx: ActionContext,
	set: string,
	rules: FieldRules | null,
	place: string,
	row: Row,
): Promise<Array<[string, unknown]>> {
	const model = await ctx.model();
	const depthOf = ([name, value]: [string, unknown]) => {
		const link = name.replace(/_Key$/, '');
		const kinds = isRow(value) && typeof value.object === 'string' ? [value.object] : undefined;
		const possible = kinds ??
			rules?.get(place + link)?.kinds ?? [navigationTargetSet(model, set, link) ?? ''];
		return Math.max(...possible.map((kind) => ownerDepth(model, kind)));
	};
	const fields = Object.entries(row).map((field) => ({ field, depth: depthOf(field) }));
	return fields.sort((a, b) => a.depth - b.depth).map(({ field }) => field);
}

/**
 * What to write for a link of several kinds, its key and its kind, or for a value of a list given by its title.
 * undefined for any other value, also when neither 1C nor the value says a kind: such a field can hold a plain text.
 */
export async function ruledValue(
	ctx: ActionContext,
	rules: FieldRules | null,
	place: string,
	field: string,
	row: Row,
	value: unknown,
	label: string,
	near: Near = [],
): Promise<Row | undefined> {
	const rule = rules?.get(place + field);
	if (rule === undefined) return undefined;
	const { mixed, kinds, values } = rule;
	if (!mixed) {
		const text = String(value).trim().toLowerCase();
		const known = values?.some((one) => one.value === value);
		const titled = values?.find(({ title }) => title.toLowerCase() === text);
		return known || titled === undefined ? undefined : { [field]: titled.value };
	}
	const type = `${field}_Type`;
	if (type in row) return undefined;
	const given = typeof value === 'string' && /^\s*\{/.test(value) ? parseJson(value) : value;
	const saysKind = isRow(given) ? 'object' in given : fromLink(String(value)) !== undefined;
	if (kinds === undefined && !saysKind) return undefined;
	const record = await linkedRecord(ctx, kinds, value, label, near);
	return { [field]: record?.key ?? '', [type]: `StandardODATA.${record?.set ?? 'Undefined'}` };
}

function sameValue(type: string | undefined, sent: unknown, back: unknown): boolean {
	if (Array.isArray(sent)) return Array.isArray(back) && back.length === sent.length;
	// Int64 values come back as text.
	if (typeof sent === 'number') return Number(back) === sent;
	if (typeof sent !== 'string' || typeof back !== 'string') return back === sent;
	if (type === 'Edm.Guid') return back.toLowerCase() === sent;
	if (type === 'Edm.DateTime') return back.slice(0, 19) === sent;
	return back === sent;
}

/**
 * Whether 1C holds a value that was given, seen loosely: 1C cuts a long text and rounds a number without an error, and
 * then the same data given again is no other value. `back` is as the node reads it: null is an empty date or key, and
 * undefined a field that this user may not see.
 */
export function isHeld({ type, length = 0 }: FieldInfo, sent: unknown, back: unknown): boolean {
	if (back === undefined) return true;
	if (typeof sent === 'number') {
		const digits = Math.max(2, String(back).split('.')[1]?.length ?? 0);
		return Math.abs(sent - Number(back)) < 0.51 / 10 ** digits;
	}
	if (typeof sent !== 'string') return back === sent;
	if (back === null) return ['', EMPTY_DATE, EMPTY_GUID].includes(sent);
	const text = length > 0 ? sent.slice(0, length) : sent;
	return sameValue(type, text.trimEnd(), String(back).trimEnd());
}

/** Real 1C ignores unknown fields, cuts long texts and rounds numbers without an error, so its answer is compared. */
export function differences(
	sent: Row,
	stored: Row,
	types: Map<string, string>,
	place = '',
): string[] {
	return Object.entries(sent)
		.filter(([name, value]) => !sameValue(types.get(name), value, stored[name]))
		.map(
			([name]) =>
				`Field ${place}${name}: 1C stored a different value (possibly truncated or ignored)`,
		);
}
