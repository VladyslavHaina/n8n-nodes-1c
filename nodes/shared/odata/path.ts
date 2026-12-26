import type { DescribedField } from '../describe';
import { describeObject, recordKinds } from '../describe';
import type { ActionContext, FilterOperator, FilterRow, ODataModel } from '../types';
import { invalid, isRow, oneCError } from './errors';
import { linkedRecord, linkKey, publishLinked, recordKey } from './links';
import { EMPTY_DATE, EMPTY_GUID, guidLiteral, NUMERIC_TYPES } from './literals';
import { fieldTypes, navigationTargetSet, OBJECT_KINDS, setKind } from './metadata';
import { assertName } from './url';

type Row = Record<string, unknown>;

/** A field given with dots, such as Контрагент.ИНН. */
export interface FieldPath {
	/** As OData names it, such as Контрагент/ИНН; for a table, inside its row. */
	odata: string;
	type: string;
	/** The entity set that has the field; of a table that of its rows. */
	set: string;
	field: string;
	/** What a link points to, if it is published. */
	to?: string;
	/** A link of several kinds. */
	mixed: boolean;
	/** The table of the object that the field is in. */
	table?: string;
	/** For each link on the way: the condition that it leads to no such record. */
	gone: string[];
}

/** Nobody chooses by these. */
export const NO_CHOICE = new Set(['Ref_Key', 'DataVersion', 'Predefined', 'PredefinedDataName']);
const MAX_NAMES = 30;

function namesIn(fields: Map<string, string>): string {
	return [...fields.keys()]
		.filter((name) => !NO_CHOICE.has(name) && !name.endsWith('_Type'))
		.map((name) => name.replace(/_Key$/, ''))
		.slice(0, MAX_NAMES)
		.join(', ');
}

/** What the extension says about a field of `set`; `root` is the object the path starts from. */
async function described(
	ctx: ActionContext,
	model: ODataModel,
	root: string,
	{ set, field, table }: Pick<FieldPath, 'set' | 'field' | 'table'>,
): Promise<DescribedField | undefined> {
	const inTable = set === `${root}_${table}`;
	const object = await describeObject(ctx.client, model, inTable ? root : set);
	const fields = inTable
		? object?.tables?.find(({ name }) => name === table)?.fields
		: object?.fields;
	return fields?.find(({ name }) => name === field.replace(/_Key$/, ''));
}

/** `types` are the fields allowed as the first step: those of the object, or of a virtual table of the register `set`. */
export async function fieldPath(
	ctx: ActionContext,
	model: ODataModel,
	set: string,
	types: Map<string, string>,
	name: string,
	label: string,
): Promise<FieldPath> {
	const steps = name.split('.');
	let at = set;
	let fields = types;
	let odata = '';
	let table: string | undefined;
	const gone: string[] = [];
	for (let i = 0; ; i++) {
		const step = steps[i];
		assertName(step);
		const last = i === steps.length - 1;
		if (fields.get(step)?.startsWith('Collection(')) {
			if (last) throw invalid(`${label}: ${step} is a table. Add one of its columns after a dot.`);
			if (i > 0)
				throw invalid(`${label}: only the tables of ${set} itself can be used, not ${step}.`);
			table = step;
			at = `${set}_${step}`;
			fields = fieldTypes(model, at);
			continue;
		}
		const link = step.replace(/_Key$/, '');
		// A total has one Currency, and the rows of its register a CurrencyDr and a CurrencyCr.
		const to =
			navigationTargetSet(model, at, link) ??
			navigationTargetSet(model, at, `${link.replace(/Balanced$/, '')}Dr`);
		const field = [step, `${link}_Key`, link].find((one) => fields.has(one));
		if (field === undefined) {
			throw oneCError('NAME_NOT_FOUND', {
				message: `${label}: ${at} has no field ${step}.${ctx.toolMode ? '' : ` It has ${namesIn(fields)}.`}`,
			});
		}
		const type = fields.get(field) as string;
		const mixed = type === 'Edm.String' && fields.has(`${field}_Type`);
		if (last) {
			const target = field === 'Ref_Key' ? (table && at === `${set}_${table}` ? set : at) : to;
			return {
				odata: odata + field,
				type,
				set: at,
				field,
				...(target === undefined ? {} : { to: target }),
				mixed,
				...(table === undefined ? {} : { table }),
				gone,
			};
		}
		if (mixed) {
			let kind = steps[i + 1];
			if (OBJECT_KINDS.has(setKind(kind))) i++;
			else {
				const about = await described(ctx, model, set, { set: at, field: link, table });
				const kinds = recordKinds(about?.types) ?? [];
				if (kinds.length !== 1) {
					const example = [
						...steps.slice(0, i + 1),
						kinds[0] ?? 'Catalog_Name',
						...steps.slice(i + 1),
					];
					throw invalid(
						`${label}: ${link} can link to several kinds of records. Say which, such as ${example.join('.')}.${kinds.length > 0 ? ` It takes ${kinds.join(', ')}.` : ''}`,
					);
				}
				[kind] = kinds;
			}
			if (i === steps.length - 1) {
				throw invalid(`${label}: add a field of ${kind}, such as ${name}.Description.`);
			}
			gone.push(`${odata}${link}_Type ne 'StandardODATA.${kind}'`);
			odata = `cast(${odata}${link},'${kind}')/`;
			at = kind;
		} else if (to !== undefined) {
			gone.push(`${odata}${link}_Key eq ${guidLiteral(EMPTY_GUID)}`);
			odata += `${link}/`;
			at = to;
		} else {
			throw oneCError('NAME_NOT_FOUND', {
				message: field.endsWith('_Key')
					? `${label}: ${link} links to records that are not published for OData. ${publishLinked(ctx)}`
					: `${label}: ${link} of ${at} is not a link, so no field can follow it.`,
			});
		}
		fields = fieldTypes(model, at);
	}
}

/** The field of a row; n8n hands over a picker as an object. */
function nameOf(field: unknown): string {
	const name = isRow(field) ? field.value : field;
	if (typeof name !== 'string' || name.trim() === '') {
		throw invalid('Choose a field in each filter.');
	}
	return name.trim();
}

/** What a field without a value holds. */
function emptyValue(
	{ field, odata, type, mixed }: FieldPath,
	about: DescribedField | undefined,
	operator: 'eq' | 'ne',
): Partial<FilterRow> {
	if (mixed) return { path: `${odata}_Type`, value: 'StandardODATA.Undefined' };
	// OData finds no empty value of a list, and says that it is not equal to any.
	if (about?.values) {
		return {
			type: about.types?.[0],
			operator: operator === 'eq' ? 'ne' : 'eq',
			value: about.values.map(({ value }) => value),
		};
	}
	if (type === 'Edm.Guid') return { value: EMPTY_GUID };
	if (type === 'Edm.DateTime') return { value: EMPTY_DATE };
	if (NUMERIC_TYPES.has(type)) return { value: 0 };
	if (type === 'Edm.String') return { value: '' };
	throw invalid(`${field} is never empty. Compare it with true or false.`);
}

async function resolveRow(
	ctx: ActionContext,
	model: ODataModel,
	path: FieldPath,
	about: DescribedField | undefined,
	row: Row,
	name: string,
): Promise<FilterRow> {
	const { operator: chosen, value } = row;
	const compares = chosen === 'eq' || chosen === 'ne';
	const missing = compares && [undefined, null, '', EMPTY_GUID].includes(value as string);
	const operator = { empty: 'eq', notEmpty: 'ne' }[String(chosen)] ?? chosen;
	const resolved: FilterRow = {
		field: name,
		operator: operator as FilterOperator,
		value,
		...(row.fixed === true ? { fixed: true } : {}),
		path: path.odata,
		type: path.type,
	};
	if (missing || operator !== chosen) {
		return {
			...resolved,
			fixed: true,
			...emptyValue(path, about, operator as 'eq' | 'ne'),
			// 1C has no value at all for a field of a record that is not there.
			...(chosen === 'empty' && path.gone.length > 0 ? { gone: path.gone } : {}),
		};
	}
	if (path.mixed || (path.type === 'Edm.Guid' && path.field.endsWith('_Key'))) {
		if (!compares) {
			throw invalid(
				`${name} is a link to another record. Use Equals or Not Equals, or choose a field of that record.`,
			);
		}
		const { set, field, to } = path;
		if (path.mixed) {
			const record = await linkedRecord(ctx, recordKinds(about?.types), value, name);
			return { ...resolved, type: record?.set, value: record?.key };
		}
		const key =
			field === 'Ref_Key' && to !== undefined
				? await recordKey(ctx, to, value, name)
				: await linkKey(ctx, model, set, field.replace(/_Key$/, ''), value, name);
		return { ...resolved, value: key };
	}
	if (about?.values) {
		const text = String(value).trim().toLowerCase();
		const match = about.values.find((one) =>
			[one.value, one.title].some((known) => known.toLowerCase() === text),
		);
		if (!compares || match === undefined) {
			const list = about.values.map(({ title }) => title).join(', ');
			throw invalid(
				`${name} takes one value of a list. Use Equals or Not Equals with one of them${ctx.toolMode ? '' : `: ${list}`}.`,
			);
		}
		return { ...resolved, type: about.types?.[0], value: match.value };
	}
	return resolved;
}

const STANDARD_TEXTS = new Set(['Description', 'Code', 'Number']);

/**
 * Whether OData can test the row. Through a link of several kinds it compares numbers, dates and whole texts; with
 * a link or a value of a list it gives wrong answers without an error, so what may be one goes to the query.
 */
function fitsOData(path: FieldPath, about: DescribedField | undefined, row: FilterRow): boolean {
	if (path.table !== undefined || row.gone?.some((one) => one.startsWith('cast('))) return false;
	if (!path.odata.startsWith('cast(') || NUMERIC_TYPES.has(path.type)) return true;
	if (path.type === 'Edm.DateTime' || path.type === 'Edm.Boolean') return true;
	const isText = about?.types?.join() === 'text' || STANDARD_TEXTS.has(path.field);
	return isText && row.value !== '' && row.operator !== 'contains' && row.operator !== 'startsWith';
}

/**
 * Fields checked, names of linked records turned into keys, empty and notEmpty into eq and ne with 1C's empty value.
 * `onTables`: some condition is on the rows of a table, or one that OData cannot test, and needs keysByRows.
 */
export async function resolveFilters(
	ctx: ActionContext,
	model: ODataModel,
	set: string,
	types: Map<string, string>,
	rows: Row[],
): Promise<{ rows: FilterRow[]; onTables: boolean }> {
	const resolved: FilterRow[] = [];
	let onTables = false;
	for (const row of rows) {
		const name = nameOf(row.field);
		const path = await fieldPath(ctx, model, set, types, name, name);
		const about = path.type === 'Edm.String' ? await described(ctx, model, set, path) : undefined;
		const filter = await resolveRow(ctx, model, path, about, row, name);
		if (!fitsOData(path, about, filter)) {
			if (!OBJECT_KINDS.has(setKind(set))) {
				throw invalid(
					`${name}: OData cannot test this through a link of several kinds. Compare the name or code of the record, or use Run Query.`,
				);
			}
			onTables = true;
		}
		resolved.push(filter);
	}
	return { rows: resolved, onTables };
}
