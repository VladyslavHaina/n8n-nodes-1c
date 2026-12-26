import { extensionRequest } from './extension';
import { invalid, OneCError } from './odata/errors';
import {
	entityTypeOf,
	navigationTargetSet,
	OBJECT_KINDS,
	registerRecordSet,
	setKind,
	tabularSections,
} from './odata/metadata';
import { isPrivate } from './toolMode';
import type { ClientContext, EdmProperty, ODataModel, OneCErrorCode } from './types';

// What the extension's action describe sends.
export interface DescribedField {
	name: string;
	title: string;
	types?: string[];
	typesTotal?: number;
	/** 0 is a text without a limit. */
	length?: number;
	values?: Array<{ value: string; title: string }>;
	required?: true;
	off?: true;
	hint?: string;
	role?: 'dimension' | 'resource' | 'column';
}

export interface AddedField {
	key: string;
	title: string;
	in: string;
	by: string;
	value: string;
	contact?: true;
	types?: string[];
}

interface DescribedObject {
	name: string;
	title: string;
	fields: DescribedField[];
	tables?: Array<{
		name: string;
		title: string;
		required?: true;
		off?: true;
		fields: DescribedField[];
	}>;
	search?: string[];
	basedOn?: string[];
	added?: AddedField[];
	create?: true;
	update?: true;
	post?: true;
}

export interface ListedObject {
	name: string;
	title: string;
	create?: true;
	update?: true;
	technical?: true;
	off?: true;
}

export interface FieldInfo {
	/** Without _Key. */
	name: string;
	/** As in OData. */
	field: string;
	type: string;
	label: string;
	/** The objects a link may point to; undefined for any other field, and when 1C does not say or allows more. */
	kinds?: string[];
	/** A link of several kinds: a text field with its kind in <field>_Type. */
	mixed: boolean;
	values?: Array<{ value: string; title: string }>;
	required: boolean;
	/** Switched off in 1C, or not described by the extension: last in the lists. */
	off: boolean;
	length?: number;
	role?: string;
}

/** An object as the lists and forms show it: $metadata, with titles and rules from the extension if it is there. */
export interface ObjectInfo {
	set: string;
	title: string;
	fields: FieldInfo[];
	tables: Array<{ name: string; label: string; off: boolean; fields: FieldInfo[] }>;
	/** The fields to search by. For an AI agent without those that hold personal data. */
	search: string[];
	basedOn: string[];
	added: AddedField[];
	create: boolean;
	update: boolean;
	described: boolean;
}

interface Known {
	/** 1C has no such action now, so it is not asked again before this time. */
	missingUntil: number;
	answers: Map<string, Promise<Record<string, unknown> | undefined>>;
}

const BINARY = new Set(['Edm.Binary', 'Edm.Stream']);

/** Here 1C's library keeps contacts and added fields. */
export const ADDED_TABLES = new Set([
	'КонтактнаяИнформация',
	'ДополнительныеРеквизиты',
	'ContactInformation',
	'AdditionalAttributes',
]);

// Contacts and added fields have entries of their own in the form, and 1C itself keeps the translations.
export const LIBRARY_TABLES = new Set([...ADDED_TABLES, 'Представления', 'Presentations']);

/**
 * An update replaces all rows of a table, and the library drops rows that lack a part. A new record may get its
 * contacts as rows only where the extension does not offer them as fields.
 */
export function refuseAddedTables(
	{ added }: ObjectInfo,
	data: Record<string, unknown>,
	isNew: boolean,
	place = '',
): void {
	const table = Object.keys(data).find(
		(name) => ADDED_TABLES.has(name) && (!isNew || added.some((one) => one.in === name)),
	);
	if (table === undefined) return;
	throw invalid(
		`${place}${table} cannot be written as a table: 1C would lose the contacts or added fields that it holds. Use the fields that begin with Contact: and Added:, or in JSON {"contacts": {"Email": "info@example.com"}} and {"added": {"Credit days": 45}}. They need the 1C extension.`,
	);
}

const REMEMBER_MISSING_MS = 5 * 60_000;
// No extension, an old one, or a user without its role.
const MISSING = new Set<OneCErrorCode | undefined>([
	'CONFIGURATION',
	'NOT_PUBLISHED',
	'NOT_SUPPORTED',
	'ACCESS_DENIED',
]);

// Lives as long as the cached $metadata, which is the key.
const descriptions = new WeakMap<object, Known>();

async function describe(
	ctx: ClientContext,
	owner: object,
	name?: string,
): Promise<Record<string, unknown> | undefined> {
	const known = descriptions.get(owner) ?? { missingUntil: 0, answers: new Map() };
	descriptions.set(owner, known);
	if (known.missingUntil > Date.now()) return undefined;
	const id = name ?? '';
	const answer =
		known.answers.get(id) ??
		extensionRequest(ctx, 'GET', 'describe', name ? { query: [['name', name]] } : {}).catch(
			(error: unknown) => {
				const code = error instanceof OneCError ? error.code : undefined;
				// 1C has no such object for this user, and that stays so.
				if (code === 'NAME_NOT_FOUND') return undefined;
				known.answers.delete(id);
				if (MISSING.has(code)) known.missingUntil = Date.now() + REMEMBER_MISSING_MS;
				return undefined;
			},
		);
	known.answers.set(id, answer);
	return await answer;
}

/** undefined without the extension. `owner` is the model, or ctx.fn where there is no OData. */
export async function describeList(
	ctx: ClientContext,
	owner: object,
): Promise<Map<string, ListedObject> | undefined> {
	const objects = (await describe(ctx, owner))?.objects;
	if (!Array.isArray(objects)) return undefined;
	return new Map((objects as ListedObject[]).map((object) => [object.name, object]));
}

export async function describeObject(
	ctx: ClientContext,
	owner: object,
	set: string,
): Promise<DescribedObject | undefined> {
	const answer = await describe(ctx, owner, set.replace(/_RecordType$/, ''));
	return Array.isArray(answer?.fields) ? (answer as unknown as DescribedObject) : undefined;
}

/** The kinds of records among the types of a field; undefined when it takes anything else too, or 1C does not say. */
export function recordKinds(types: string[] | undefined): string[] | undefined {
	return types?.length && types.every((type) => OBJECT_KINDS.has(setKind(type)))
		? types
		: undefined;
}

function fieldInfos(
	model: ODataModel,
	set: string,
	properties: EdmProperty[],
	described: DescribedField[] | undefined,
): FieldInfo[] {
	const names = new Set(properties.map(({ name }) => name));
	const about = new Map(described?.map((field) => [field.name, field]));
	return properties
		.filter(
			({ name, type }) =>
				!type.startsWith('Collection(') &&
				!BINARY.has(type) &&
				!(name.endsWith('_Type') && names.has(name.slice(0, -'_Type'.length))),
		)
		.map(({ name: field, type }) => {
			const name = field.replace(/_Key$/, '');
			const known = about.get(name);
			const target = type === 'Edm.Guid' ? navigationTargetSet(model, set, name) : undefined;
			return {
				name,
				field,
				type,
				label: labelOf(name, known?.title),
				kinds: recordKinds(known?.types) ?? (target === undefined ? undefined : [target]),
				mixed: type === 'Edm.String' && names.has(`${field}_Type`),
				values: known?.values,
				required: known?.required === true,
				// The extension leaves out standard fields and those without the right to view, which OData still reads.
				off: known ? known.off === true : described !== undefined,
				length: known?.length,
				role: known?.role,
			};
		});
}

export async function objectInfo(
	ctx: ClientContext,
	model: ODataModel,
	set: string,
): Promise<ObjectInfo> {
	const rows = registerRecordSet(model, set);
	const { properties } = entityTypeOf(model, rows);
	const about = await describeObject(ctx, model, set);
	const kind = setKind(set);
	const ownRows = kind === 'informationRegister' && rows === set;
	const fields = fieldInfos(model, rows, properties, about?.fields);
	// An AI agent must not learn whose phone or fiscal code it is by searching for it.
	const texts = new Set(
		fields
			.filter(({ name, type }) => type === 'Edm.String' && !(ctx.toolMode && isPrivate(name)))
			.map(({ name }) => name),
	);
	const search = about?.search?.filter((name) => texts.has(name)) ?? [];
	return {
		set,
		title: labelOf(set, about?.title),
		fields,
		tables: tabularSections(model, set).map(({ name, fields: columns }) => {
			const table = about?.tables?.find((one) => one.name === name);
			return {
				name,
				label: labelOf(name, table?.title),
				off: table?.off === true,
				fields: fieldInfos(model, `${set}_${name}`, columns, table?.fields),
			};
		}),
		search:
			search.length > 0
				? search
				: ['Description', 'Code', 'Number'].filter((name) => texts.has(name)),
		basedOn: about?.basedOn ?? [],
		added: about?.added ?? [],
		create: about ? about.create === true : OBJECT_KINDS.has(kind),
		update: about ? about.update === true : OBJECT_KINDS.has(kind) || ownRows,
		described: about !== undefined,
	};
}

/** What people see: 1C's title, or the words of the name when there is none. */
export function labelOf(name: string, title: string | undefined): string {
	return title && title !== name && title !== name.slice(name.indexOf('_') + 1)
		? title
		: titleOf(name);
}

/** 'Catalog_ВидЦены' becomes 'Вид цены': what is shown when 1C gives no title. */
export function titleOf(name: string): string {
	const own = setKind(name) === 'unknown' ? name : name.slice(name.indexOf('_') + 1);
	const words = own
		.replace(/_Key$/, '')
		.split(/_+|(?<=[\p{Ll}\d])(?=\p{Lu})|(?<=\p{Lu})(?=\p{Lu}\p{Ll})/u)
		.filter((word) => word !== '');
	// Words in capitals, such as НДС, stay as they are.
	return words
		.map((word, i) => (i > 0 && !/^\p{Lu}{2}/u.test(word) ? word.toLowerCase() : word))
		.join(' ');
}
