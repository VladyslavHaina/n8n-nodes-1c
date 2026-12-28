import type { IDataObject, INodeExecutionData } from 'n8n-workflow';
import { MAX_LIMIT, MAX_OR_VALUES } from '../../shared/constants';
import type { FieldInfo, ObjectInfo } from '../../shared/describe';
import { objectInfo, refuseAddedTables } from '../../shared/describe';
import { batchVersion, requireExtension, saveBatch } from '../../shared/extension';
import { invalid, isRow, OneCError, oneCError } from '../../shared/odata/errors';
import { buildFilter, wholeDay } from '../../shared/odata/filter';
import type { Found } from '../../shared/odata/links';
import { recordKey } from '../../shared/odata/links';
import {
	assertCleanText,
	EMPTY_DATE,
	EMPTY_GUID,
	guidLiteral,
	isGuid,
	nowLocal,
	NUMERIC_TYPES,
} from '../../shared/odata/literals';
import { fieldTypes, setKind } from '../../shared/odata/metadata';
import { linksOf, NAME_SUFFIX } from '../../shared/odata/names';
import { fetchRows } from '../../shared/odata/paging';
import type { FieldPath } from '../../shared/odata/path';
import { fieldPath, resolveFilters } from '../../shared/odata/path';
import { entityPath, selectList } from '../../shared/odata/url';
import { inOrder } from '../../shared/output';
import { keysByRows } from '../../shared/rowQuery';
import type { ActionContext, ODataModel } from '../../shared/types';
import { uuidFromKey } from '../../shared/uuid';
import type { Row } from '../actions/common';
import { chunks, limitsOf, readRows, textOf } from '../actions/common';
import { runPrintForm } from '../actions/file';
import {
	findTogether,
	ofRecord,
	prepare,
	readRecords,
	runRecord,
	sendTogether,
	target,
	yes,
} from '../actions/record';
import { rowValues } from '../actions/register';
import { differences, fieldFor, fieldRules, isHeld, untyped, valueOf } from '../actions/values';
import type { FormData, Operation } from './form';
import {
	field,
	filterForm,
	formData,
	idFor,
	picked,
	refuseGap,
	refuseGapsIn,
	runOld,
	SAME_ID,
	simplify,
	typedField,
} from './form';

/** The kinds that 1C keeps by date, and whose new records it does not date itself. */
const DATED = new Set(['document', 'businessProcess', 'task']);

/** The chosen object, with what 1C says about it. */
interface Chosen {
	set: string;
	model: ODataModel;
	types: Map<string, string>;
	info: ObjectInfo;
}

async function chosen(ctx: ActionContext, set: string): Promise<Chosen> {
	const model = await ctx.model();
	const types = fieldTypes(model, set);
	return { set, model, types, info: await objectInfo(ctx.client, model, set) };
}

export function objectOf(ctx: ActionContext, name = 'object', label = 'object'): string {
	const set = textOf(field(ctx, name));
	if (set === '') throw invalid(`Choose the ${label}.`);
	return set;
}

/** The option Field Names, as OData names them. An AI agent gets the name of a chosen link too, beside its key. */
export function chosenNames(ctx: ActionContext, types: Map<string, string>): unknown {
	const given = field(ctx, 'fields', []);
	if (!Array.isArray(given)) return given;
	const links = new Set(ctx.toolMode ? linksOf(types) : []);
	return given.flatMap((name: unknown) => {
		if (typeof name !== 'string') return [name];
		const link = name.replace(/_Key$/, '');
		const own = fieldFor(types, name) ?? name;
		return links.has(link) ? [own, link + NAME_SUFFIX] : [own];
	});
}

export function isSimplified(ctx: ActionContext): boolean {
	return field(ctx, 'simplify', true) !== false;
}

export function simplified(
	items: INodeExecutionData[],
	info: Pick<ObjectInfo, 'added'>,
): INodeExecutionData[] {
	return items.map((item) => ({ ...item, json: simplify(item.json, info) as IDataObject }));
}

/** What to read of each record. The entry All Tables is a star. */
function reading(ctx: ActionContext, { types }: Chosen, allTables: boolean): Row {
	const fields = chosenNames(ctx, types);
	const tables = field(ctx, 'tables', null);
	const all = Array.isArray(tables) && tables.includes('*');
	return {
		fields,
		// Chosen fields mean that only those are wanted.
		includeTables: tables === null ? allTables && Array.isArray(fields) && !fields.length : all,
		tabularSections: Array.isArray(tables) ? tables.filter((name) => name !== '*') : tables,
		names: isSimplified(ctx),
	};
}

export const get: Operation = async (ctx) => {
	const o = await chosen(ctx, objectOf(ctx));
	const key = await recordKey(ctx, o.set, field(ctx, 'record'), 'Record');
	const items = await runOld(ctx, runRecord, 'get', {
		entitySet: o.set,
		key,
		...reading(ctx, o, true),
	});
	return isSimplified(ctx) ? simplified(items, o.info) : items;
};

const PARTLY = '1C shows this user only some of the records.';

/** 1C refuses the whole list to a user who may read only some of its records; it is then asked for those alone. */
export async function allowedRows(
	ctx: ActionContext,
	read: (allowedOnly: boolean) => Promise<INodeExecutionData[]>,
): Promise<INodeExecutionData[]> {
	return await read(false).catch(async (error: unknown) => {
		const denied = error instanceof OneCError && error.code === 'ACCESS_DENIED';
		// An AI agent always gets only the allowed ones.
		if (!denied || ctx.toolMode) throw error;
		const items = await read(true);
		if (items.length > 0) return partly(items);
		throw oneCError('ACCESS_DENIED', {
			message: 'This 1C user may see none of the matching records.',
		});
	});
}

function partly([first, ...others]: INodeExecutionData[]): INodeExecutionData[] {
	return [{ ...first, json: { ...first.json, _warnings: [PARTLY] } }, ...others];
}

interface SortRule {
	path: FieldPath;
	direction: 'asc' | 'desc';
}

export async function sortForm(
	ctx: ActionContext,
	{ model, set, types }: Omit<Chosen, 'info'>,
): Promise<SortRule[]> {
	const rules: SortRule[] = [];
	for (const row of readRows(ctx, 'sort', 'rules', 'Sort')) {
		const name = textOf(picked(row.field));
		if (name === '') throw invalid('Choose a field in each sort rule.');
		const path = await fieldPath(ctx, model, set, types, name, `Sort ${name}`);
		if (path.table !== undefined) {
			throw invalid(`Sort ${name}: records cannot be sorted by a column of a table.`);
		}
		rules.push({ path, direction: row.direction === 'desc' ? 'desc' : 'asc' });
	}
	return rules;
}

/** The sort rules as the runners take them. */
export function sortRows(rules: SortRule[]): Row[] {
	return rules.map(({ path, direction }) => ({ field: path.odata, direction }));
}

export const getMany: Operation = async (ctx) => {
	const o = await chosen(ctx, objectOf(ctx));
	const { set, model, types, info } = o;
	const { rows: found, onTables } = await resolveFilters(ctx, model, set, types, filterForm(ctx));
	const rows = found.map((row) => wholeDay(row, ctx.timeZone));
	const rules = await sortForm(ctx, o);
	if (rules.length === 0 && DATED.has(setKind(set))) {
		const path = await fieldPath(ctx, model, set, types, 'Date', 'Date');
		rules.push({ path, direction: 'desc' });
	}
	const searchText = textOf(field(ctx, 'searchText'));
	const given = field(ctx, 'searchFields', []);
	const searchFields = (Array.isArray(given) && given.length > 0 ? given : info.search) as string[];
	if (searchText !== '' && searchFields.length === 0) {
		throw invalid(`${set} has no text to search in. Use Filters.`);
	}
	const combine = field(ctx, 'combine', 'and') as 'and' | 'or';
	const rawFilter = field(ctx, 'rawFilter');
	const includeDeleted = field(ctx, 'includeDeleted', false) === true;
	const includeFolders = field(ctx, 'includeFolders', false) === true;
	const values = {
		entitySet: set,
		...reading(ctx, o, false),
		searchText,
		searchFields,
		combine,
		rawFilter,
		includeDeleted,
		includeFolders,
		resolvedFilters: rows,
		resolvedSort: sortRows(rules),
		returnAll: field(ctx, 'returnAll', false),
		limit: field(ctx, 'limit', null),
		skip: field(ctx, 'skip', 0),
	};
	const show = (items: INodeExecutionData[]) =>
		isSimplified(ctx) ? simplified(items, info) : items;
	if (!onTables) {
		const read = async (allowedOnly: boolean) =>
			show(await runOld(ctx, runRecord, 'getMany', { ...values, allowedOnly }));
		return await allowedRows(ctx, read);
	}
	if (textOf(rawFilter) !== '') {
		throw invalid(
			'A Raw Filter does not work together with a condition on the rows of a table. Write it as rows of Filters.',
		);
	}
	const { max, returnAll, skip } = limitsOf(ctx);
	const matches = await keysByRows(ctx, model, set, rows, {
		combine,
		search: searchText === '' ? undefined : { text: searchText, fields: searchFields },
		sort: rules,
		includeDeleted,
		includeFolders,
		limit: returnAll ? MAX_LIMIT + 1 : max,
		skip,
	});
	const read = { ...values, keys: matches.keys, allowedOnly: matches.partly === true };
	const items = show(await runOld(ctx, runRecord, 'getMany', read));
	const last = items.slice(-1)[0] as INodeExecutionData | undefined;
	if (ctx.toolMode && matches.more && last !== undefined) last.json.truncated = true;
	return matches.partly && last !== undefined ? partly(items) : items;
};

/** What JavaScript puts into a text for a missing value. A null modem is a cable. */
const NO_VALUE =
	/(?<![\p{L}\p{N}])(?:undefined|null(?!.?modem)|NaN|\[object Object\])(?![\p{L}\p{N}])/u;

/** The Source ID, as version 2 takes its Idempotency Key: both give a record the same key. */
function sourceIdOf(value: unknown, place = ''): string {
	const id = value === undefined || value === null ? '' : String(value);
	if (id.trim() === '') return '';
	try {
		assertCleanText(id, 200);
	} catch (error) {
		throw invalid(`${place}Source ID: ${(error as Error).message}`);
	}
	const word = NO_VALUE.exec(id)?.[0];
	if (word !== undefined) {
		throw invalid(
			`${place}Source ID: "${id}" has ${word} in place of a value, so ${SAME_ID}. Check that the input has this value.`,
		);
	}
	return id;
}

const keyFor = (set: string, source: string) => uuidFromKey(`${set}\n${source}`);
const keyFrom = (set: string, sourceSet: string, sourceKey: string) =>
	keyFor(set, `from\n${sourceSet}\n${sourceKey}`);

/** Pairs of input items that mean one record and do not agree. */
const twins = new WeakMap<object, Map<string, [number, number]>>();

/**
 * With Split Out each row of an order is an item of its own. Then only the rows of one of them would be saved, in a run
 * without an error. `read` gives the record an item means, and what must be equal. Looked for before anything is saved.
 */
function refuseTwins(ctx: ActionContext, same: string, read: (item: ActionContext) => [Row, Row]) {
	const texts = (itemIndex: number) =>
		read({ ...ctx, itemIndex }).map((one) => JSON.stringify(one)) as [string, string];
	let pairs = twins.get(ctx.root);
	if (pairs === undefined) {
		pairs = new Map();
		twins.set(ctx.root, pairs);
		const seen = new Map<string, { index: number; data: string }>();
		const { length } = ctx.fn.getInputData();
		for (let index = 0; index < length && length > 1; index++) {
			let own: [string, string];
			try {
				own = texts(index);
			} catch {
				// That item says itself what is wrong with it.
				continue;
			}
			const [id, data] = own;
			const first = seen.get(id);
			if (first === undefined) seen.set(id, { index, data });
			else if (first.data !== data && !pairs.has(id)) pairs.set(id, [first.index, index]);
		}
	}
	const pair = pairs.size > 0 ? pairs.get(texts(ctx.itemIndex)[0]) : undefined;
	if (pair !== undefined) {
		throw invalid(
			`Items ${pair[0] + 1} and ${pair[1] + 1} have the same ${same}. One order is one item: drag its rows from the list without Split Out, or join the items with the Aggregate node.`,
		);
	}
}

/** 1C says over OData only that it did not post. A trial run of the extension gives its reason. */
async function withReason<T>(
	ctx: ActionContext,
	set: string,
	key: string,
	run: Promise<T>,
): Promise<T> {
	return await run.catch(async (error: unknown) => {
		if (!(error instanceof OneCError)) throw error;
		// The extension counts the records of a batch, and here there is only one.
		error.message = error.message.replace(`Record 1 (${set}): `, '');
		const refused = error.code === 'REFUSED_BY_1C' && setKind(set) === 'document';
		if (refused && (await batchVersion(ctx.client)) !== undefined) {
			const item = { type: set, mode: 'update', id: key, data: {}, post: true };
			const trial = { dryRun: true, items: [{ ...item, checkRequired: false }] };
			const reason: unknown = await saveBatch(ctx.client, trial).catch((said: unknown) => said);
			if (reason instanceof OneCError && reason.code === 'REFUSED_BY_1C') {
				error.oneCMessage = reason.oneCMessage;
				error.oneCCode = undefined;
			}
		}
		throw error;
	});
}

/** The answer of a save: the record, how many rows each table got, and what the input lacked. */
function saved(
	[item]: INodeExecutionData[],
	info: ObjectInfo,
	{ rows, warnings }: Pick<RecordForm, 'rows' | 'warnings'>,
	more: IDataObject = {},
): INodeExecutionData[] {
	const json = simplify(item.json, info) as IDataObject;
	const known = Array.isArray(json._warnings) ? json._warnings : [];
	const all = [...known, ...warnings] as string[];
	return [
		{
			json: {
				...json,
				...more,
				...(Object.keys(rows).length > 0 ? { _rows: rows } : {}),
				...(all.length > 0 ? { _warnings: all } : {}),
			},
		},
	];
}

function dated(ctx: ActionContext, { set }: Chosen, data: Row): Row {
	const undated = DATED.has(setKind(set)) && !data.Date;
	return undated ? { ...data, Date: nowLocal(ctx.timeZone) } : data;
}

interface RecordForm extends FormData {
	/** What the input lacks, without a reason to stop. */
	warnings: string[];
}

/** The most columns or rows that one message names. */
const MAX_NAMED = 6;

export function firstOf(list: unknown[]): string {
	const more = list.length - MAX_NAMED;
	return `${list.slice(0, MAX_NAMED).join(', ')}${more > 0 ? ` and ${more} more` : ''}`;
}

const nothingIn = (label: string, rows: number[]) =>
	`${label} got nothing in ${rows.length === 1 ? 'row' : 'rows'} ${firstOf(rows)}.`;

const tableIn = ({ tables }: ObjectInfo, name: string) => tables.find((one) => one.name === name);
const labelOf = (info: ObjectInfo, table: string) => tableIn(info, table)?.label ?? table;

/**
 * What is missing in the rows of the form. 1C would take 0 for a missing quantity or price without a word, so a number
 * and a column that 1C requires stop here, and any other column is worth a warning.
 */
function checkCells(info: ObjectInfo, form: FormData): string[] {
	const warnings: string[] = [];
	for (const { name, label, fields } of info.tables) {
		const absent = fields.find((one) => one.required && form.missing.has(`${name}.${one.name}`));
		if (absent !== undefined) throw notInInput(absent, `${label}.`);
	}
	for (const [name, columns] of form.holes) {
		for (const [column, rows] of columns) {
			const about = tableIn(info, name)?.fields.find((one) => one.name === column);
			const label = `${labelOf(info, name)}.${about?.label ?? column}`;
			const said = nothingIn(label, rows);
			if (about !== undefined && NUMERIC_TYPES.has(about.type)) {
				throw invalid(`${said} ${orZero(form)}`);
			}
			if (about?.required) {
				throw invalid(`${said} 1C requires it. Check that each row of the input has it.`);
			}
			warnings.push(said);
		}
	}
	return warnings;
}

export const orZero = ({ automatic }: FormData) =>
	`Check that the input has it. Write ${automatic ? '0' : '|| 0 at the end of the expression'} only where 0 is right.`;

/** Something that 1C requires is not in the input of Map Automatically, or stands there under another name. */
function notInInput({ label, name }: FieldInfo, place = ''): OneCError {
	const names = [...new Set([label, name])].join(' or ');
	const inJson = place === '' ? ' give it in More Fields (JSON),' : '';
	return invalid(
		`${place}${label} is not in the input, or its cell is empty, and 1C requires it. Name the input field ${names},${inJson} or choose Map Each Column Manually.`,
	);
}

/** What Map Automatically does not use of the input. */
export function leftOut({ unused, twice, codes }: FormData): string[] {
	return [
		...(unused.length > 0
			? [`Not used, because 1C has no such field here: ${firstOf(unused)}.`]
			: []),
		...(twice.length > 0
			? [`Not used, because the input also has this field under its inner name: ${firstOf(twice)}.`]
			: []),
		...(codes.length > 0
			? [
					`Not used, because it would replace 1C's own code or number: ${firstOf(codes)}. If you mean that, name the input field Code, or Number in a document.`,
				]
			: []),
	];
}

const FROM_LIST = 'Check that the input has the list that the columns take their rows from.';

/** Warns of tables whose list is not in the input. They keep the rows that they have. */
function keptRows(info: ObjectInfo, { rowless }: FormData): string[] {
	return [...rowless]
		.filter(([, why]) => why === 'lost')
		.map(([name]) => `${labelOf(info, name)} got no rows, so it stays as it is. ${FROM_LIST}`);
}

/**
 * What a new record cannot be without: the required fields that have an expression, all of them with Map Automatically,
 * and a row in one of the tables that have expressions. An order without rows is a mistake, and a client whose list of
 * contacts is empty is not. A record made from another one already has values and rows, and the node itself dates a
 * document.
 */
function checkNew({ set, info }: Chosen, form: FormData, isCopy = false): string[] {
	const { blank, missing, rowless, rows } = form;
	const lacking = info.fields.filter(({ name }) => blank.has(name));
	const isDate = ({ name }: { name: string }) => name === 'Date' && DATED.has(setKind(set));
	const field = lacking.find((one) => one.required && !isDate(one));
	if (field !== undefined && !isCopy) {
		throw invalid(
			`${field.label} got nothing, and 1C requires it. Check that the input has this value.`,
		);
	}
	const absent = info.fields.find((one) => one.required && missing.has(one.name) && !isDate(one));
	// What 1C requires of a product it does not require of a folder.
	if (absent !== undefined && !isCopy && form.data.IsFolder !== true) throw notInInput(absent);
	const hasRows = Object.values(rows).some((count) => count > 0);
	const isDocument = setKind(set) === 'document';
	const undated = lacking
		.filter(isDate)
		.map(({ label }) => `${label} got nothing, so it is the time of this run.`);
	// A text, such as a comment, is often empty.
	const empty = lacking.filter(
		(one) => !one.required && !isDate(one) && (one.type !== 'Edm.String' || one.mixed),
	);
	const warnings = [...undated, ...(isCopy ? keptRows(info, form) : [])];
	if (empty.length > 0 && !isCopy) {
		warnings.push(`Got nothing from the input: ${firstOf(empty.map(({ label }) => label))}.`);
	}
	for (const [name, why] of rowless) {
		if (why === 'mapped' || (why === 'lost' && isCopy)) continue;
		const said = `${labelOf(info, name)} got no rows. ${FROM_LIST}`;
		if (!hasRows && (why === 'lost' || isDocument)) throw invalid(said);
		warnings.push(said);
	}
	// A copy keeps its rows, unless the input has an empty list for them.
	const keepsRows = isCopy && Object.keys(rows).length === 0;
	if (isDocument && !hasRows && !keepsRows && [...rowless.values()].includes('mapped')) {
		warnings.push('Saved without rows.');
	}
	return warnings;
}

/** The Fields form of a record. More Fields takes contacts and added fields as Save Several Together does, or by key. */
function recordForm(ctx: ActionContext, { info }: Chosen): RecordForm {
	const form = formData(ctx, 'columns');
	const { contacts, added: titled, ...given } = form.data;
	const data: Row = {};
	const byKey: Row = { ...form.added };
	for (const [name, value] of Object.entries(given)) {
		if (name.startsWith('added:')) byKey[name.slice('added:'.length)] = value;
		else data[name] = value;
	}
	refuseAddedTables(info, data, true);
	const added = {
		...Object.fromEntries(Object.entries(byKey).map(([key, value]) => [key, untyped(ctx, value)])),
		...addedKeys(ctx, info, contacts, true, 'More Fields (JSON)'),
		...addedKeys(ctx, info, titled, false, 'More Fields (JSON)'),
	};
	return { ...form, data, added, warnings: [...checkCells(info, form), ...leftOut(form)] };
}

function rowsOf(from: Row | undefined, table: string): Row[] {
	const rows = from?.[table];
	return Array.isArray(rows) ? rows.filter(isRow) : [];
}

/** Whether 1C holds more in a cell than its empty value. */
function hasValue(type: string, value: unknown): boolean {
	const text = textOf(value);
	if (text === '' || type === 'StandardODATA.Undefined') return false;
	if (NUMERIC_TYPES.has(type)) return Number(text) !== 0;
	return type === 'Edm.Boolean' ? text === 'true' : text !== EMPTY_DATE && text !== EMPTY_GUID;
}

/**
 * 1C replaces all rows of a table that is written. When the new rows do not say what the old ones do, such as the item
 * or the quantity, the builder meant to change one column, and the others would be lost. `rowless` has the tables that
 * the form gives no rows: only a list written in JSON may empty one. Returns the data without the tables that are in 1C
 * as given: 1C can fill in a column by itself, and a second run of the same data must not stop at it.
 */
async function checkRows(
	ctx: ActionContext,
	{ set, info }: Chosen,
	key: string,
	data: Row,
	{
		place = '',
		rowless,
		warnings,
	}: { place?: string; rowless?: FormData['rowless']; warnings: string[] },
): Promise<Row> {
	const isEmptied = (name: string) => rowless?.has(name) === true && Array.isArray(data[name]);
	const tables = info.tables.filter(({ name }) => Array.isArray(data[name]));
	const result = { ...data };
	if (tables.length === 0) return result;
	const query: Array<[string, string]> = [
		['$select', selectList(['Ref_Key', ...tables.map(({ name }) => name)])],
		['$filter', `Ref_Key eq ${guidLiteral(key)}`],
		['$orderby', 'Ref_Key asc'],
	];
	const [record] = await fetchRows(ctx.client, entityPath(set), query, 1);
	for (const { name, label, fields } of tables) {
		const stored = inOrder(rowsOf(record, name)) as Row[];
		const rowCount = `${stored.length} ${stored.length === 1 ? 'row' : 'rows'}`;
		const has = `${place}${label} has ${rowCount} in 1C, and`;
		if (isEmptied(name) && stored.length > 0) {
			const empty = JSON.stringify({ [name]: [] });
			throw invalid(
				`${has} the input has none for it. Nothing was saved. To delete all rows write ${empty} in More Fields (JSON).`,
			);
		}
		const given = new Set(
			rowsOf(data, name).flatMap((row) => Object.keys(row).map((one) => one.replace(/_Key$/, ''))),
		);
		const count = rowsOf(data, name).length;
		const lost = fields.filter(
			({ name: column, field: own, type, mixed }) =>
				count > 0 &&
				!['Ref_Key', 'LineNumber'].includes(own) &&
				!given.has(column) &&
				stored.some((row) => hasValue(mixed ? textOf(row[`${own}_Type`]) : type, row[own])),
		);
		if (lost.length === 0) {
			if (count < stored.length) {
				const now = yes(field(ctx, 'checkOnly', false)) ? 'would have' : 'now has';
				warnings.push(`${label} had ${rowCount} in 1C and ${now} ${count}.`);
			}
			continue;
		}
		if (await isSame(ctx, set, key, name, data[name], stored, info)) {
			delete result[name];
			continue;
		}
		const [{ name: first, type }] = lost;
		const empty = NUMERIC_TYPES.has(type) ? 0 : null;
		const example = JSON.stringify({ [name]: [{ [first]: empty }] });
		const names = firstOf(lost.map((one) => one.label));
		throw invalid(
			`${has} the new rows would replace them all without ${names}. Nothing was saved. Fill in ${lost.length === 1 ? 'this column' : 'these columns'} too. For one that must be empty write 0 if it is a number, else null in JSON, such as ${example}.`,
		);
	}
	return result;
}

/** Whether the rows of a table in 1C hold what the new ones say. */
async function isSame(
	ctx: ActionContext,
	set: string,
	key: string,
	table: string,
	given: unknown,
	stored: Row[],
	info: ObjectInfo,
): Promise<boolean> {
	const t = await target(ctx, set);
	const at = { key, base: { set, key } };
	const { [table]: rows } = await prepare(ctx, t, { [table]: given }, at, true, fieldRules(info));
	const types = t.sections.get(table) ?? new Map<string, string>();
	const lines = rows as Row[];
	return (
		lines.length === stored.length &&
		lines.every((line, i) => differences(line, stored[i], types).length === 0)
	);
}

/** What a save hands over to the runner. */
function writing(
	{ set, info }: Chosen,
	ctx: ActionContext,
	{ data, added }: FormData,
	more: Row = {},
): Row {
	const extra = Object.keys(added).length > 0 ? { ...more, added } : more;
	return {
		entitySet: set,
		dataMode: 'json',
		data,
		fieldRules: fieldRules(info),
		postDocument: yes(field(ctx, 'post', false)),
		more: Object.keys(extra).length > 0 ? extra : null,
	};
}

export const create: Operation = async (ctx) => {
	const o = await chosen(ctx, objectOf(ctx));
	const form = recordForm(ctx, o);
	const startFrom = textOf(field(ctx, 'startFrom', 'empty'));
	refuseGap(ctx, typedField(ctx, 'sourceId'), 'Source ID', SAME_ID);
	const sourceId = sourceIdOf(field(ctx, 'sourceId'));
	if (sourceId === '' && startFrom !== 'record') {
		throw invalid(
			'Enter a Source ID: the number this record has where it comes from, such as the order number of the shop. With it a second run does not create the record twice.',
		);
	}
	refuseTwins(ctx, 'Source ID and different data', (item) => {
		const [object, sourceObject, id, sourceRecord, post] = [
			'object',
			'sourceObject',
			'sourceId',
			'sourceRecord',
			'post',
		].map((name) => field(item, name));
		const { data, added } = formData(item, 'columns');
		// Without a Source ID the source record says which record is meant.
		const own = String(id) === '' ? { sourceObject, sourceRecord } : { id };
		return [
			{ object, ...own },
			{ data, added, post, sourceObject, sourceRecord },
		];
	});
	let key = keyFor(o.set, sourceId);
	const more: Row = {};
	let base: Found | null = null;
	if (startFrom === 'record' || startFrom === 'copy') {
		const from =
			startFrom === 'copy' ? o.set : objectOf(ctx, 'sourceObject', 'object to create from');
		const id = await recordKey(ctx, from, field(ctx, 'sourceRecord'), 'Source Record');
		base = { set: from, key: id };
		if (startFrom === 'copy') more.copyOf = id;
		else {
			more.basedOn = { type: from, id };
			if (sourceId === '') key = keyFrom(o.set, from, id);
		}
	}
	form.warnings.push(...checkNew(o, form, base !== null));
	const data = dated(ctx, o, form.data);
	const values = { ...writing(o, ctx, form, more), data, newKey: key, base };
	const items = await withReason(ctx, o.set, key, runOld(ctx, runRecord, 'create', values));
	const [{ json }] = items;
	if (json._replayed !== true) return saved(items, o.info, form);
	if (json.DeletionMark === true) throw deleted(json, sourceId !== '');
	const other = otherValues(await preparable(ctx, o, key, form.data), json, o.info);
	const warnings = unsaved(json, other, sourceId !== '', KEPT);
	return saved(items, o.info, { rows: {}, warnings });
};

const SHOWN = ['Description', 'Number', 'Code', 'Date', 'DeletionMark'];

function nameOf(row: Row): string {
	const [name, number, code, date] = SHOWN.map((one) => textOf(row[one]));
	const more = [code || date.slice(0, 10), row.DeletionMark === true ? 'marked for deletion' : ''];
	const inside = more.filter(Boolean).join(', ');
	return `${name || number || String(row.Ref_Key)}${inside ? ` (${inside})` : ''}`;
}

/** A second run would answer with a record that somebody has deleted, and the data of this run would be lost. */
function deleted(row: Row, hasId: boolean, place = ''): OneCError {
	const name = nameOf({ ...row, DeletionMark: false });
	const which = hasId
		? `This Source ID belongs to ${name}, which`
		: `${name}, made from the same source record before,`;
	return invalid(
		`${place}${which} is marked for deletion in 1C. Remove the mark, or use another Source ID.`,
	);
}

const KEPT =
	'and this run saved nothing. For a new record use another Source ID; to change this one use Create or Update.';
const KEPT_TOGETHER =
	'and this run did not change it. For a new record use another Source ID; to change this one give match or record in place of sourceId.';

/** The record of an earlier run stays as it is, in a run without an error, so a warning names what differs. */
function unsaved(row: Row, other: string[], hasId: boolean, end: string): string[] {
	if (other.length === 0) return [];
	const which = hasId
		? `This Source ID already has ${nameOf(row)}.`
		: `${nameOf(row)} was made from the same source record before.`;
	return [`${which} 1C holds other values than this run gave for ${firstOf(other)}, ${end}`];
}

/**
 * The data as 1C takes it, for a record that is there. A value that 1C no longer finds, such as a client with a new
 * name, is left out; when it stands in a table, only its column is.
 */
async function preparable(
	ctx: ActionContext,
	{ set, info }: Chosen,
	key: string,
	data: Row,
): Promise<Row> {
	const t = await target(ctx, set);
	const at = { key, base: { set, key } };
	const attempt = async (part: Row) =>
		await prepare(ctx, t, part, at, true, fieldRules(info)).catch(() => undefined);
	const result: Row = {};
	for (const [name, value] of Object.entries(data)) {
		const whole = await attempt({ [name]: value });
		if (whole !== undefined || !Array.isArray(value)) {
			Object.assign(result, whole);
			continue;
		}
		const rows = value.filter(isRow);
		const lines = rows.map((): Row => ({}));
		for (const column of new Set(rows.flatMap((row) => Object.keys(row)))) {
			const cells = rows.map((row) => (column in row ? { [column]: row[column] } : {}));
			const made = rowsOf(await attempt({ [name]: cells }), name);
			made.forEach((line, i) => Object.assign(lines[i], line));
		}
		result[name] = lines;
	}
	return result;
}

/** The fields and tables of which a record in 1C holds other values than this prepared data. */
function otherValues(data: Row, stored: Row, { fields, tables }: ObjectInfo): string[] {
	const differing = (known: FieldInfo[], sent: Row, held: Row) =>
		Object.entries(sent).flatMap(([name, value]) => {
			const about = known.find((one) => name === one.field || name === `${one.field}_Type`);
			return about === undefined || isHeld(about, value, held[name]) ? [] : [about.label];
		});
	const others = tables.filter(({ name, fields: columns }) => {
		if (!(name in data)) return false;
		const lines = rowsOf(data, name);
		const held = inOrder(rowsOf(stored, name)) as Row[];
		const isOther = (line: Row, i: number) => differing(columns, line, held[i]).length > 0;
		return lines.length !== held.length || lines.some(isOther);
	});
	return [...new Set([...others.map(({ label }) => label), ...differing(fields, data, stored)])];
}

function isTooLong({ fields }: ObjectInfo, name: string, value: unknown): boolean {
	const length = fields.find((one) => one.name === name)?.length ?? 0;
	return length > 0 && String(value).length > length;
}

/** The data with clean values to match on: a cell is often copied with a space, which would make a second record. */
function trimmed({ match, data }: Pick<FormData, 'match' | 'data'>): Row {
	const names = new Set(match.map((name) => name.replace(/_Key$/, '')));
	return Object.fromEntries(
		Object.entries(data).map(([name, value]) => {
			const matches = typeof value === 'string' && names.has(name.replace(/_Key$/, ''));
			return [name, matches ? value.trim() : value];
		}),
	);
}

/**
 * The record that has the same values in the fields to match on, or the key that a new one gets: made from those
 * values, so that two runs at the same moment cannot create it twice.
 */
async function matched(
	ctx: ActionContext,
	{ set, model, types, info }: Chosen,
	{ match, data, sourceId: given }: Pick<FormData, 'match' | 'data' | 'sourceId'>,
	place = '',
	/** What the same search has found without the spaces around the values. */
	clean?: { found?: string },
): Promise<{ newKey: string; found?: string }> {
	if (match.length === 0) throw invalid(`${place}Choose the fields to match on.`);
	const sourceId = sourceIdOf(given);
	const values: string[] = [];
	const conditions: Row[] = [];
	for (const name of match) {
		const bare = name.replace(/_Key$/, '');
		const value = name === 'sourceId' ? sourceId : (data[bare] ?? data[`${bare}_Key`]);
		if (['', EMPTY_GUID].includes(textOf(value))) {
			const label = name === 'sourceId' ? 'Source ID' : name;
			throw invalid(`${place}The field to match on, ${label}, is empty.`);
		}
		// 1C cuts a longer text without a word, and then no later run would find the record.
		if (isTooLong(info, bare, value)) {
			const { length } = info.fields.find((one) => one.name === bare) as FieldInfo;
			throw invalid(
				`${place}The field to match on, ${name}, takes only ${String(length)} characters.`,
			);
		}
		values.push(
			`${name === 'sourceId' ? 'Source ID' : bare} ${typeof value === 'object' ? JSON.stringify(value) : String(value)}`,
		);
		if (name === 'sourceId') continue;
		const field = fieldFor(types, bare) ?? name;
		const type = types.get(field) ?? 'Edm.String';
		// A contract by name is that of the client beside it.
		const others = Object.entries(data).filter(
			([one]) => one.replace(/_Key$/, '') !== bare && !types.get(one)?.startsWith('Collection('),
		);
		const row = async () =>
			await prepare(ctx, await target(ctx, set), Object.fromEntries(others), {}, true);
		// A list of values and a link of several kinds stay as given, and any other value is as it will be written.
		const wanted =
			type !== 'Edm.String'
				? await valueOf(ctx, set, field, type, value, place + name, [{ set, row }])
				: value;
		conditions.push({ field: name, operator: 'eq', value: wanted });
	}
	const { rows } = await resolveFilters(ctx, model, set, types, conditions);
	const { toolMode, timeZone } = ctx;
	const tests = rows.map(
		(row) => buildFilter([row], { fields: types }, 'and', { toolMode, timeZone }) as string,
	);
	// 1C takes MD1 and md1 for equal, so both must give the same key.
	const same = `match\n${tests.sort().join('\n').toLowerCase()}`;
	const newKey = keyFor(set, sourceId === '' ? same : sourceId);
	const byKey = `(Ref_Key eq guid'${newKey}')`;
	if (match.includes('sourceId')) tests.push(byKey);
	if (types.has('IsFolder') && data.IsFolder !== true) tests.push('(IsFolder eq false)');
	// A marked duplicate must not stand in the way of the good record.
	if (clean?.found !== undefined && types.has('DeletionMark'))
		tests.push('(DeletionMark eq false)');
	const select = selectList(['Ref_Key', ...SHOWN.filter((name) => types.has(name))]);
	// Marked records too, and never only the allowed ones: a hidden one must not lead to a second.
	const read = async (filter: string) =>
		await fetchRows(
			ctx.client,
			entityPath(set),
			[
				['$select', select],
				['$filter', filter],
				['$orderby', 'Ref_Key asc'],
			],
			3,
		);
	const found = await read(tests.join(' and '));
	if (found.length === 1) {
		const [record] = found;
		if (record.DeletionMark !== true) return { newKey, found: String(record.Ref_Key) };
		throw invalid(
			`${place}The only match, ${nameOf({ ...record, DeletionMark: false })}, is marked for deletion. Clear the mark in 1C or match on another field.`,
		);
	}
	if (found.length > 1) {
		const count = found.length === 3 ? '3 or more' : '2';
		throw invalid(
			`${place}${count} records of ${set} have ${values.join(' and ')}: ${found.map(nameOf).join(', ')}. Match on one more field, or give the record's key.`,
		);
	}
	if (clean !== undefined) return { newKey };
	const [made] = await read(byKey);
	if (made !== undefined) {
		// Another run may have made it between the two questions.
		const now = await read([...tests, byKey].join(' and '));
		if (now.length === 1) return { newKey, found: newKey };
		throw invalid(
			`${place}This node has already made ${nameOf(made)} for ${values.join(' and ')}, but in 1C it has other values now. Change that record with Update, or match on another field.`,
		);
	}
	return { newKey };
}

/** The same without the spaces around the values. A text in 1C itself may have them, so they are looked for as well. */
async function matchedClean(
	ctx: ActionContext,
	o: Chosen,
	given: Pick<FormData, 'match' | 'data' | 'sourceId'>,
	place = '',
): Promise<{ newKey: string; found?: string }> {
	const data = trimmed(given);
	const clean = await matched(ctx, o, { ...given, data }, place);
	const padded = Object.entries(given.data).filter(([name, value]) => data[name] !== value);
	// 1C cannot hold a longer text, and a line break cannot be searched for.
	const canBeHeld = ([name, value]: [string, unknown]) =>
		!/[^\S ]/.test(String(value)) && !isTooLong(o.info, name, value);
	if (padded.length === 0 || !padded.every(canBeHeld)) return clean;
	const { found = clean.found } = await matched(ctx, o, given, place, clean);
	if (clean.found !== undefined && clean.found !== found) {
		throw invalid(
			`${place}1C has a record with the spaces around the value to match on and another one without them. Correct one of them in 1C, or match on another field.`,
		);
	}
	return { newKey: clean.newKey, found };
}

export const createOrUpdate: Operation = async (ctx) => {
	const o = await chosen(ctx, objectOf(ctx));
	const form = recordForm(ctx, o);
	// Other fields may differ, such as a new address: there the last item is right.
	refuseTwins(ctx, 'values to match on and different rows', (item) => {
		const given = formData(item, 'columns');
		const { match, sourceId, rows } = given;
		const data = trimmed(given);
		return [
			{ object: field(item, 'object'), sourceId, by: match.map((name) => data[name]) },
			{ rows: Object.keys(rows).map((table) => data[table]) },
		];
	});
	const { newKey, found } = await matchedClean(ctx, o, form);
	form.data = trimmed(form);
	const values = writing(o, ctx, form);
	let key = found;
	if (key === undefined) {
		const warnings = checkNew(o, form);
		const data = dated(ctx, o, form.data);
		const run = runOld(ctx, runRecord, 'create', { ...values, data, newKey });
		const items = await withReason(ctx, o.set, newKey, run);
		if (items[0].json._replayed !== true) {
			form.warnings.push(...warnings);
			return saved(items, o.info, form, { _created: true });
		}
		// Another run has just made it, so this one updates it.
		key = (await matched(ctx, o, form)).found ?? newKey;
	}
	return saved(await changeRecord(ctx, o, key, form, values), o.info, form, { _created: false });
};

async function changeRecord(
	ctx: ActionContext,
	o: Chosen,
	key: string,
	form: RecordForm,
	values: Row,
	expectedDataVersion = '',
): Promise<INodeExecutionData[]> {
	refuseAddedTables(o.info, form.data, false);
	const data = await checkRows(ctx, o, key, form.data, form);
	form.warnings.push(...keptRows(o.info, form));
	const how = { data, key, repost: true, oneStepOnly: true, expectedDataVersion };
	return await withReason(ctx, o.set, key, runOld(ctx, runRecord, 'update', { ...values, ...how }));
}

export const update: Operation = async (ctx) => {
	const o = await chosen(ctx, objectOf(ctx));
	const form = recordForm(ctx, o);
	const values = writing(o, ctx, form);
	if (Object.keys(form.data).length === 0 && values.more === null && values.postDocument !== true) {
		const lost = [...form.rowless.keys()].map((name) => labelOf(o.info, name));
		throw invalid(
			lost.length > 0
				? `${lost.join(', ')} got no rows. ${FROM_LIST} Nothing was saved.`
				: 'There is nothing to change: every field is empty. To empty a field use null in More Fields (JSON).',
		);
	}
	const key = await recordKey(ctx, o.set, field(ctx, 'record'), 'Record');
	const lost = 'a change of somebody else would go unnoticed';
	refuseGap(ctx, typedField(ctx, 'expectedDataVersion'), 'Expected Data Version', lost);
	const version = textOf(field(ctx, 'expectedDataVersion'));
	return saved(await changeRecord(ctx, o, key, form, values, version), o.info, form);
};

const STATES = new Map([
	['completed', { operation: 'complete' }],
	['marked', { operation: 'setDeletionMark', mark: true }],
	['posted', { operation: 'post' }],
	['started', { operation: 'start' }],
	['unmarked', { operation: 'setDeletionMark', mark: false }],
	['unposted', { operation: 'unpost' }],
]);

export const changeState: Operation = async (ctx) => {
	const set = objectOf(ctx);
	const state = textOf(field(ctx, 'state', 'posted'));
	const change = STATES.get(state);
	if (change === undefined) {
		throw invalid(`New State must be one of ${[...STATES.keys()].join(', ')}.`);
	}
	const key = await recordKey(ctx, set, field(ctx, 'record'), 'Record', state === 'unmarked');
	const operational = field(ctx, 'operational', false);
	const values = { entitySet: set, key, mark: change.mark, operational };
	const run = runOld(ctx, runRecord, change.operation, values);
	return await (state === 'posted' ? withReason(ctx, set, key, run) : run);
};

const ENTRY_KEYS = ['object', 'data', 'sourceId', 'match', 'record', 'Ref_Key', 'post'];
/** Keys that an extension before 1.2.0 would leave out without a word. */
const NEW_KEYS = ['basedOn', 'copyOf', 'contacts', 'added'];

const isRegister = ({ object }: Row) => setKind(textOf(object)) === 'informationRegister';

export const saveTogether: Operation = async (ctx) => {
	const typed = typedField(ctx, 'records');
	refuseGapsIn(ctx, typed, ['sourceId']);
	const records = readRecords(ctx);
	refuseGapsIn(
		ctx,
		typed,
		records.flatMap(({ match }) => (Array.isArray(match) ? match.map(String) : [])),
	);
	for (const [i, record] of records.entries()) {
		const known = isRegister(record) ? ['object', 'data'] : [...ENTRY_KEYS, ...NEW_KEYS];
		const other = Object.keys(record).find((name) => !known.includes(name));
		if (other !== undefined) {
			throw invalid(`Record ${i + 1} cannot have "${other}". It takes ${known.join(', ')}.`);
		}
	}
	if (records.some((one) => isRegister(one) || NEW_KEYS.some((name) => name in one))) {
		await requireExtension(ctx.client, '1.2.0');
	}
	await findTogether(ctx, records);
	const items: Row[] = [];
	const warnings: string[][] = records.map(() => []);
	for (const [i, record] of records.entries()) {
		const place = `Record ${i + 1}`;
		items.push(await ofRecord(place, entryOf(ctx, record, place, warnings[i])));
	}
	items.forEach((item, i) => {
		const same = items.findIndex(
			({ type, id, mode }) => mode === 'create' && type === item.type && id === item.id,
		);
		if (
			same < i &&
			item.mode === 'create' &&
			JSON.stringify(items[same]) !== JSON.stringify(item)
		) {
			throw invalid(
				`Records ${same + 1} and ${i + 1} are the same record with different data. Put all of it into one of them.`,
			);
		}
	});
	await checkMade(ctx, records, items, warnings);
	const answers = await sendTogether(ctx, records, items);
	return answers.map(({ json: { zeros, ...json } }, i) => {
		const given = items[i].data as Row;
		const left = Array.isArray(zeros) ? zeros.map(String).filter((name) => !(name in given)) : [];
		if (left.length > 0) {
			const holds = json.saved === true ? 'now holds' : 'would hold';
			warnings[i].push(
				`This row is new, and 1C ${holds} 0 in ${left.join(', ')}: no value was given.`,
			);
		}
		return { json: warnings[i].length > 0 ? { ...json, _warnings: warnings[i] } : json };
	});
};

/**
 * 1C answers only that a record of an earlier run is there, and saves the others. One that somebody has deleted stops
 * all, and for any other a warning names the values that this run gave in vain. A user who may not read the records can
 * still save them, so a failure here stops nothing.
 */
async function checkMade(
	ctx: ActionContext,
	records: Row[],
	items: Row[],
	warnings: string[][],
): Promise<void> {
	const made = items.filter(({ mode }) => mode === 'create');
	for (const set of new Set(made.map(({ type }) => textOf(type)))) {
		const { info } = await chosen(ctx, set);
		const own = made.filter(({ type }) => type === set);
		const tables = info.tables.filter(({ name }) => own.some(({ data }) => name in (data as Row)));
		for (const group of chunks([...new Set(own.map(({ id }) => textOf(id)))], MAX_OR_VALUES)) {
			const query: Array<[string, string]> = [
				['$select', ['**', ...tables.map(({ name }) => name)].join(',')],
				['$filter', group.map((key) => `Ref_Key eq ${guidLiteral(key)}`).join(' or ')],
				['$orderby', 'Ref_Key asc'],
			];
			const rows = await fetchRows(ctx.client, entityPath(set), query, group.length).catch(
				() => [],
			);
			for (const row of rows) {
				const key = textOf(row.Ref_Key).toLowerCase();
				const i = items.findIndex(({ type, id }) => type === set && id === key);
				const { data: given, sourceId } = records[i];
				const hasId = sourceId !== undefined;
				if (row.DeletionMark === true) throw deleted(row, hasId, `Record ${i + 1}: `);
				const { Date: date, ...data } = items[i].data as Row;
				if (isRow(given) && given.Date) data.Date = date;
				const other = otherValues(data, row, info);
				warnings[i].push(...unsaved(row, other, hasId, KEPT_TOGETHER));
			}
		}
	}
}

/** One entry of Save Several Together as the extension takes it. */
async function entryOf(
	ctx: ActionContext,
	record: Row,
	place: string,
	warnings: string[],
): Promise<Row> {
	const set = textOf(record.object);
	if (set === '') {
		throw invalid(`${place}: object is missing, such as "object": "Catalog_Контрагенты".`);
	}
	const given = record.data ?? {};
	if (!isRow(given)) throw invalid(`${place}: data must be an object with field values.`);
	let data = given;
	const o = await chosen(ctx, set);
	const rules = fieldRules(o.info);
	if (isRegister(record)) {
		const row = await rowValues(ctx, set, data, rules, place);
		return { type: set, mode: 'save', data: row };
	}
	const t = await target(ctx, set);
	const { sourceId, match, record: known = record.Ref_Key, basedOn, copyOf } = record;
	const ways = [sourceId, match, known].filter((one) => one !== undefined).length;
	const filled = basedOn !== undefined || copyOf !== undefined;
	if (ways > 1 || (ways === 0 && !filled)) {
		throw invalid(
			`${place}: give one of sourceId, to create the record once, match, a list of fields to create or update it by, or record, the key, number or name of the one to change.`,
		);
	}
	if (filled && (match !== undefined || known !== undefined || (basedOn && copyOf))) {
		throw invalid(
			`${place}: basedOn or copyOf is for a new record, one of the two, with sourceId or alone.`,
		);
	}
	const item: Row = { type: set, mode: 'create' };
	let base: Found | undefined;
	if (basedOn !== undefined) {
		if (!isRow(basedOn) || textOf(basedOn.object) === '') {
			throw invalid(
				`${place}: basedOn must be like {"object": "Document_ЗаказКлиента", "record": "000123"}.`,
			);
		}
		const type = textOf(basedOn.object);
		const id = await recordKey(ctx, type, basedOn.record, `${place}, basedOn`);
		item.basedOn = { type, id };
		base = { set: type, key: id };
		item.id = keyFrom(set, type, id);
	} else if (copyOf !== undefined) {
		const id = await recordKey(ctx, set, copyOf, `${place}, copyOf`);
		item.copyOf = id;
		base = { set, key: id };
		item.id = keyFrom(set, set, id);
	}
	if (sourceId !== undefined) {
		const id = sourceIdOf(sourceId, `${place}: `);
		if (id === '') throw invalid(`${place}: sourceId is empty.`);
		item.id = keyFor(set, id);
	} else if (match !== undefined) {
		const names = Array.isArray(match) ? match.map(String) : [];
		const { newKey, found } = await matchedClean(ctx, o, { match: names, data }, `${place}: `);
		data = trimmed({ match: names, data });
		item.id = found ?? newKey;
		if (found !== undefined) item.mode = 'update';
	} else if (known !== undefined) {
		item.id = await recordKey(ctx, set, known, `${place}, record`);
		item.mode = 'update';
	}
	refuseAddedTables(o.info, data, item.mode === 'create', `${place}: `);
	// The extension itself dates a document, by the clock of 1C.
	const undated = item.mode === 'create' && !filled && t.kind !== 'document';
	const key = String(item.id);
	if (item.mode === 'update') {
		base = { set, key };
		data = await checkRows(ctx, o, key, data, { place: `${place}: `, warnings });
	}
	refuseMissingNumbers(o.info, data);
	const full = undated ? dated(ctx, o, data) : data;
	item.data = await prepare(ctx, t, full, { key, base }, true, rules);
	const post = record.post === undefined ? undefined : yes(record.post);
	if (post !== undefined) item.post = post;
	// As in 1C, a draft of a document may be incomplete.
	if (t.kind === 'document' && item.mode === 'create' && !post) item.checkRequired = false;
	const added = {
		...addedKeys(ctx, o.info, record.contacts, true, place),
		...addedKeys(ctx, o.info, record.added, false, place),
	};
	if (Object.keys(added).length > 0) item.added = added;
	return item;
}

/** 1C would take 0 for a number that a row lacks. A column that no row has was left out on purpose. */
function refuseMissingNumbers({ tables }: ObjectInfo, data: Row): void {
	for (const { name, label, fields } of tables) {
		const rows = rowsOf(data, name);
		for (const { field: column, type, label: title } of fields) {
			if (!NUMERIC_TYPES.has(type) || column === 'LineNumber') continue;
			const empty = rows.flatMap((row, i) => (textOf(row[column]) === '' ? [i + 1] : []));
			if (empty.length === 0 || !rows.some((row) => column in row)) continue;
			throw invalid(`${nothingIn(`${label}.${title}`, empty)} Write 0 only where 0 is right.`);
		}
	}
}

/** Contacts and added fields by their keys in 1C; given by title or key. */
function addedKeys(
	ctx: ActionContext,
	{ set, added }: ObjectInfo,
	given: unknown,
	contact: boolean,
	place: string,
): Row {
	if (given === undefined) return {};
	const what = contact ? 'contacts' : 'added';
	if (!isRow(given)) {
		const example = contact ? '{"Email": "info@example.com"}' : '{"Credit days": 45}';
		throw invalid(`${place}: ${what} must be like ${example}.`);
	}
	const known = added.filter((one) => (one.contact === true) === contact);
	return Object.fromEntries(
		Object.entries(given).map(([name, value]) => {
			const wanted = name.trim().toLowerCase();
			const exact = known.filter(
				({ key, title }) => key === name || title.toLowerCase() === wanted,
			);
			// 1C puts the set of a field after its title, such as Credit days (Main).
			const bare = (title: string) => title.toLowerCase().replace(/ \([^()]*\)$/, '');
			const same = exact.length > 0 ? exact : known.filter(({ title }) => bare(title) === wanted);
			if (same.length === 1) return [same[0].key, untyped(ctx, value)];
			const list = (same.length > 1 ? same : known).map(({ key, title }) => `${title} (${key})`);
			throw invalid(
				same.length > 1
					? `${place}: ${what} "${name}" can mean more than one: ${list.join(', ')}. Give the key.`
					: `${place}: ${set} has no ${what} "${name}". It has ${list.join(', ') || 'none'}.`,
			);
		}),
	);
}

export const print: Operation = async (ctx) => {
	const set = objectOf(ctx);
	const more = field(ctx, 'moreRecords');
	const others: unknown[] = Array.isArray(more) ? more : textOf(more).split(/[,;\n]+/);
	const ids = [
		idFor(set, field(ctx, 'record'), 'Record'),
		...others.filter((one) => textOf(one) !== '').map((one) => idFor(set, one, 'More Records')),
	];
	const language = textOf(field(ctx, 'language'));
	const stamp = yes(field(ctx, 'stamp', false));
	if (language !== '' || stamp || !ids.every(isGuid)) await requireExtension(ctx.client, '1.2.0');
	return await runOld(ctx, runPrintForm, 'print', {
		entitySet: set,
		printIds: ids,
		printForm: field(ctx, 'printForm'),
		printFormat: field(ctx, 'format', 'pdf'),
		language,
		stamp,
		binaryPropertyName: field(ctx, 'binaryPropertyName', 'data'),
	});
};
