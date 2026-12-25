import { invalid } from '../../shared/odata/errors';
import { linkKey } from '../../shared/odata/links';
import {
	booleanLiteral,
	EMPTY_DATE,
	EMPTY_GUID,
	guidLiteral,
	localTime,
	normalizeDateTime,
	numberLiteral,
	NUMERIC_TYPES,
} from '../../shared/odata/literals';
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

function valueFor(type: string, value: unknown): unknown {
	if (type === 'Edm.String') {
		if (typeof value === 'string') return value;
		if (typeof value === 'number' && Number.isFinite(value)) return String(value);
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

export function coerce(label: string, type: string, value: unknown): unknown {
	try {
		return valueFor(type, value);
	} catch (error) {
		throw invalid(`${label}: ${(error as Error).message}`);
	}
}

/**
 * A value as 1C takes it. A link may also be the exact code or name of its record, or an object with its fields.
 * `owner` is the entity set the field belongs to.
 */
export async function valueOf(
	ctx: ActionContext,
	owner: string,
	field: string,
	type: string,
	value: unknown,
	label: string,
): Promise<unknown> {
	if (type === 'Edm.Guid' && field.endsWith('_Key')) {
		const link = field.slice(0, -'_Key'.length);
		return await linkKey(ctx, await ctx.model(), owner, link, value, label);
	}
	return coerce(label, type, type === 'Edm.DateTime' ? localTime(value, ctx.timeZone) : value);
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
