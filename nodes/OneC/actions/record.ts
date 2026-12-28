import type { IDataObject, INodeExecutionData } from 'n8n-workflow';
import { sleep } from 'n8n-workflow';
import { LOCKED_DELAYS_MS, MAX_OR_VALUES } from '../../shared/constants';
import {
	batchVersion,
	extensionLost,
	inSafeMode,
	requireExtension,
	saveBatch,
} from '../../shared/extension';
import { odataRequest } from '../../shared/odata/client';
import {
	invalid,
	isRow,
	NOTHING_SAVED,
	OneCError,
	oneCError,
	parseJson,
	PUBLISH_HINT,
	RUN_AGAIN,
} from '../../shared/odata/errors';

import { andAll } from '../../shared/odata/filter';
import type { Found, Near } from '../../shared/odata/links';
import { expectRecords, findLinks } from '../../shared/odata/links';
import {
	assertCleanText,
	booleanLiteral,
	EMPTY_DATE,
	EMPTY_GUID,
	guidLiteral,
	nowLocal,
} from '../../shared/odata/literals';
import type { SetKind } from '../../shared/odata/metadata';
import {
	entityTypeOf,
	findFunction,
	isTabularSection,
	OBJECT_KINDS,
	setKind,
	tabularSections,
	typesOf,
} from '../../shared/odata/metadata';
import { ALL_NAMES, linkOfName, withNameFields, withNames } from '../../shared/odata/names';
import { fetchRows } from '../../shared/odata/paging';
import {
	actionPath,
	assertName,
	entityPath,
	keyPath,
	searchFilter,
	selectList,
} from '../../shared/odata/url';
import { cleanRecord, inOrder } from '../../shared/output';
import type { ActionContext, ActionRunner, OneCErrorCode } from '../../shared/types';
import { uuidFromKey } from '../../shared/uuid';
import type { Row } from './common';
import {
	chosenFields,
	chunks,
	filterOf,
	isSimple,
	limitsOf,
	namesIfPossible,
	namesWanted,
	onlyAllowed,
	orderOf,
	orSayPartly,
	param,
	readList,
	readNames,
	readText,
	textOf,
} from './common';
import type { FieldRules } from './values';
import { coerce, differences, fieldFor, guidOf, ownersFirst, ruledValue, valueOf } from './values';

interface Target {
	set: string;
	kind: SetKind;
	/** Edm type by field name, tabular sections left out. */
	fields: Map<string, string>;
	/** The field types of each tabular section's rows. */
	sections: Map<string, Map<string, string>>;
}

interface Selection {
	select: string;
	/** What an AI agent sees: a proxy or a 1C extension may answer with more than was asked for. */
	keep?: Set<string>;
}

const COMPACT_FIELDS = ['Description', 'Code', 'Number', 'Date', 'Posted'];
// 1C sets these itself, and the deletion mark and posting have their own operations.
const NOT_WRITABLE = new Set([
	'Ref_Key',
	'DataVersion',
	'Predefined',
	'PredefinedDataName',
	'Posted',
	'DeletionMark',
]);
// Writing these changes only the record: 1C starts no process with them and gives the next user no task.
const PROCESS_STATE = new Set(['Started', 'Completed', 'Executed']);
// After these errors the record may be in 1C, from this request or another run, so a read by its key decides.
const NO_ANSWER = new Set<OneCErrorCode>(['TIMEOUT', 'UNREACHABLE', 'UNAVAILABLE']);
const MAYBE_WRITTEN = new Set<OneCErrorCode>([
	'TIMEOUT',
	'UNREACHABLE',
	'UNAVAILABLE',
	'RESPONSE_TOO_LARGE',
	'UNEXPECTED_HTML',
	'BAD_RESPONSE',
	'ALREADY_EXISTS',
	'CONFLICT',
	'REFUSED_BY_1C',
	'SERVER_ERROR',
]);
const POSTING_FIELDS = ['Posted', 'DeletionMark', 'DataVersion'];
const MAX_KEY_LENGTH = 200;
// One transaction holds locks in 1C for all its records.
const MAX_TOGETHER = 200;
const MAX_NAMES = 30;
// The kinds of which the batch action of the extension writes every field that OData writes.
const BATCH_KINDS = new Set<SetKind>(['catalog', 'document']);
const SAFE = 'Running it again is safe.';
const EARLIER =
	'An earlier run saved this record, and the data of this run was not used. Change it with Update, then post it.';
// A second run finds an unposted document and leaves it so.
const POST_FIRST = 'Post it yourself before you run this again.';
const postedMessage = (safeMode: boolean) =>
	`The document is posted. Set it to Unposted with Change State, update it, then set it to Posted. With ${safeMode ? 'Safe mode of the 1C extension switched off' : 'the 1C extension'} this is one step.`;
const OLD_MOVEMENTS =
	'The change is saved, but somebody posted the document at the same moment, so its register records still show the old data. Unpost the document and post it again.';

/** 1C may have done a write whose answer was lost, so the error must not read as if nothing had happened. */
export function unanswered(error: unknown, again = SAFE): never {
	if (error instanceof OneCError) {
		const broken = error.code === 'UNREACHABLE';
		if (broken || error.code === 'TIMEOUT' || [502, 503, 504].includes(error.httpStatus ?? 0)) {
			const reason = broken ? 'The connection to 1C broke.' : error.message;
			error.message = `${reason} It is not known whether 1C did this. ${again}`;
		}
	}
	throw error;
}

function asRow(value: unknown): Row {
	if (!isRow(value)) throw oneCError('BAD_RESPONSE');
	return value;
}

function notInMetadata(name: string, set: string): OneCError {
	return oneCError('NAME_NOT_FOUND', {
		message: `${set} has no field or tabular section ${name} in the 1C metadata. ${PUBLISH_HINT}`,
	});
}

export async function target(
	ctx: ActionContext,
	set = param(ctx, 'entitySet', ''),
): Promise<Target> {
	assertName(set);
	const kind = setKind(set);
	if (!OBJECT_KINDS.has(kind)) {
		throw invalid(
			`${set} is not a catalog, document, chart, exchange plan, business process or task. Read registers with the Register resource.`,
		);
	}
	const model = await ctx.model();
	if (isTabularSection(model, set)) {
		throw invalid(
			`${set} is a tabular section. Choose its object and read the section with Tabular Sections.`,
		);
	}
	const type = entityTypeOf(model, set);
	const sections = new Map(
		tabularSections(model, set).map((section) => [section.name, typesOf(section.fields)]),
	);
	return {
		set,
		kind,
		fields: typesOf(type.properties.filter((property) => !sections.has(property.name))),
		sections,
	};
}

function readKey(ctx: ActionContext): string {
	const key = guidOf(ctx.fn.getNodeParameter('key', ctx.itemIndex, ''));
	if (key === EMPTY_GUID) throw invalid('Key is empty. Give the Ref_Key of a record.');
	return key;
}

function selection(ctx: ActionContext, t: Target, names: boolean, allTables: boolean): Selection {
	for (const field of readNames(ctx, 'fields', 'Fields')) {
		if (t.sections.has(field)) {
			throw invalid(`${field} is a tabular section. Choose it under Tabular Sections.`);
		}
		if (!t.fields.has(field) && linkOfName(field, t.fields) === undefined) {
			throw notInMetadata(field, t.set);
		}
	}
	const fields = chosenFields(ctx, t.fields);
	const chosenTables = readNames(ctx, 'tabularSections', 'Tabular Sections');
	const unknown = chosenTables.find((section) => !t.sections.has(section));
	if (unknown !== undefined) throw notInMetadata(unknown, t.set);
	// An AI tool gets no tabular sections, to keep its answer short.
	const tables = ctx.toolMode
		? []
		: chosenTables.length === 0 && allTables
			? [...t.sections.keys()]
			: [...new Set(chosenTables)];
	const tableParts = tables.flatMap((name) =>
		names ? [`${name}/**`, `${name}/${ALL_NAMES}`] : [name],
	);
	// Every field by name can exceed IIS's 2048-byte query limit; ** means all fields but tables.
	if (fields.length === 0 && !ctx.toolMode) {
		return { select: ['**', ...(names ? [ALL_NAMES] : []), ...tableParts].join(',') };
	}
	const chosen = fields.length > 0 ? fields : COMPACT_FIELDS.filter((field) => t.fields.has(field));
	const parts = withNameFields(chosen, t.fields, names && !ctx.toolMode);
	return {
		select: [selectList(['Ref_Key', ...parts]), ...tableParts].join(','),
		keep: ctx.toolMode ? new Set(['Ref_Key', ...chosen]) : undefined,
	};
}

function output(row: Row, t: Target, toolMode: boolean, keep?: Set<string>): IDataObject {
	const named = withNames(row, t.fields);
	for (const [name, types] of t.sections) {
		const lines = named[name];
		// 1C gives a table row the Ref_Key of its object in a list, and not when the object is read or written by key.
		if (Array.isArray(lines)) {
			named[name] = lines.map((line: unknown) =>
				isRow(line) ? { Ref_Key: row.Ref_Key, ...withNames(line, types) } : line,
			);
		}
	}
	const kept = keep
		? Object.fromEntries(Object.entries(named).filter(([name]) => keep.has(name)))
		: named;
	return cleanRecord(kept, { toolMode, types: t.fields, rows: t.sections }) as IDataObject;
}

async function readRow(ctx: ActionContext, path: string, select?: string): Promise<Row> {
	const query: Array<[string, string]> = select === undefined ? [] : [['$select', select]];
	const response = await odataRequest(ctx.client, { method: 'GET', path, query, kind: 'data' });
	return asRow(response.json);
}

async function readFields(
	ctx: ActionContext,
	t: Target,
	path: string,
	names: string[],
): Promise<Row> {
	return await readRow(
		ctx,
		path,
		selectList(['Ref_Key', ...names.filter((name) => t.fields.has(name))]),
	);
}

// Only NOT_FOUND means absent: after any other error it is unknown whether the record exists.
async function findRow(ctx: ActionContext, path: string): Promise<Row | undefined> {
	return await readRow(ctx, path).catch((error: unknown) => {
		if (error instanceof OneCError && error.code === 'NOT_FOUND') return undefined;
		throw error;
	});
}

function notDeleted(ctx: ActionContext, t: Target): string | undefined {
	const include = param(ctx, 'includeDeleted', false) === true;
	return include || !t.fields.has('DeletionMark') ? undefined : 'DeletionMark eq false';
}

async function get(ctx: ActionContext): Promise<INodeExecutionData[]> {
	const key = readKey(ctx);
	const t = await target(ctx);
	// Chosen fields mean that only those are wanted; without them the simpler form reads the whole record.
	const whole = isSimple(ctx) && readNames(ctx, 'fields', 'Fields').length === 0;
	const allTables = param(ctx, 'includeTables', whole) === true;
	return await namesIfPossible(namesWanted(ctx), async (names) => {
		const { select, keep } = selection(ctx, t, names, allTables);
		const row = await readRow(ctx, keyPath(t.set, key), select);
		return [{ json: output(row, t, ctx.toolMode, keep) }];
	});
}

async function list(
	ctx: ActionContext,
	t: Target,
	filter: string | undefined,
	orderBy: string,
): Promise<INodeExecutionData[]> {
	const limits = limitsOf(ctx);
	const allTables = param(ctx, 'includeTables', false) === true;
	return await namesIfPossible(namesWanted(ctx), async (names) => {
		const { select, keep } = selection(ctx, t, names, allTables);
		const path = entityPath(t.set);
		return await readList(ctx, path, { select, filter, orderBy }, limits, (row) =>
			output(row, t, ctx.toolMode, keep),
		);
	});
}

async function getMany(ctx: ActionContext): Promise<INodeExecutionData[]> {
	const t = await target(ctx);
	// From version 3, which has found them with a query.
	const keys = param(ctx, 'keys', null) as string[] | null;
	if (keys !== null) return await byKeys(ctx, t, keys);
	const text = readText(ctx, 'searchText', 'Search Text');
	const filter = filterOf(
		ctx,
		t.fields,
		notDeleted(ctx, t),
		text.trim() === '' ? undefined : searched(ctx, t, text),
		noFolders(ctx, t, true),
	);
	return await list(ctx, t, filter, orderOf(ctx, t.fields, ['Ref_Key']));
}

/** The records with these keys, in the same order. */
async function byKeys(
	ctx: ActionContext,
	t: Target,
	keys: string[],
): Promise<INodeExecutionData[]> {
	const allTables = param(ctx, 'includeTables', false) === true;
	return await namesIfPossible(namesWanted(ctx), async (names) => {
		const { select, keep } = selection(ctx, t, names, allTables);
		const found = new Map<string, INodeExecutionData>();
		for (const group of chunks(keys, MAX_OR_VALUES)) {
			const query: Array<[string, string]> = [
				['$select', select],
				['$filter', group.map((key) => `Ref_Key eq ${guidLiteral(key)}`).join(' or ')],
				['$orderby', 'Ref_Key asc'],
			];
			if (ctx.toolMode || onlyAllowed(ctx)) query.push(['allowedOnly', 'true']);
			const read = fetchRows(ctx.client, entityPath(t.set), query, group.length);
			for (const row of await orSayPartly(ctx, read)) {
				found.set(guidOf(row.Ref_Key), { json: output(row, t, ctx.toolMode, keep) });
			}
		}
		return keys.flatMap((key) => found.get(guidOf(key)) ?? []);
	});
}

async function search(ctx: ActionContext): Promise<INodeExecutionData[]> {
	const text = readText(ctx, 'searchText', 'Search Text');
	const t = await target(ctx);
	const filter = andAll([searched(ctx, t, text), noFolders(ctx, t, false), notDeleted(ctx, t)]);
	// 1C cannot sort by a text of unlimited length. By the key it sorts a catalog by name and documents by date.
	return await list(ctx, t, filter, 'Ref_Key asc');
}

function searched(ctx: ActionContext, t: Target, text: string): string {
	const fields = readNames(ctx, 'searchFields', 'Search Fields', ['Description']);
	const ignoreDiacritics = param(ctx, 'ignoreDiacritics', true) !== false;
	for (const field of fields) {
		if (!t.fields.has(field)) throw notInMetadata(field, t.set);
		if (t.fields.get(field) !== 'Edm.String') {
			throw invalid(`${field} is not a text field, so it cannot be searched.`);
		}
	}
	return searchFilter(text, fields, { ignoreDiacritics, toolMode: ctx.toolMode });
}

function noFolders(ctx: ActionContext, t: Target, fallback: boolean): string | undefined {
	const include = param(ctx, 'includeFolders', fallback) === true;
	return include || !t.fields.has('IsFolder') ? undefined : 'IsFolder eq false';
}

/** Whether 1C lets this field of an object of this kind be written. */
export function isWritableField(kind: SetKind, name: string): boolean {
	const process = kind === 'businessProcess' || kind === 'task';
	return (
		!NOT_WRITABLE.has(name) &&
		!(process && PROCESS_STATE.has(name)) &&
		(name !== 'IsFolder' || kind === 'catalog')
	);
}

function writable(t: Target, name: string): boolean {
	return t.fields.has(name) && isWritableField(t.kind, name);
}

/** The names that a wrong one can be corrected to: the fields of a table, or those of the object with its tables. */
function namesFor(t: Target, place: string): string {
	const columns = t.sections.get(place);
	const names = columns
		? [...columns.keys()].filter((name) => name !== 'Ref_Key' && name !== 'LineNumber')
		: [...[...t.fields.keys()].filter((name) => writable(t, name)), ...t.sections.keys()];
	const more = names.length - MAX_NAMES;
	return `${place} takes ${names.slice(0, MAX_NAMES).join(', ')}${more > 0 ? ` and ${more} more. Describe the object to see them all` : ''}.`;
}

async function tableRows(
	ctx: ActionContext,
	t: Target,
	name: string,
	rowFields: Map<string, string>,
	value: unknown,
	lookUp: boolean,
	rules: FieldRules | null,
	record: Near,
): Promise<Row[]> {
	if (!Array.isArray(value) || !value.every(isRow)) {
		throw invalid(`Data field ${name} is a tabular section: give it as a list of row objects.`);
	}
	const set = `${t.set}_${name}`;
	const lines: Row[] = [];
	for (const row of value) {
		// 1C wants rows numbered 1 to n in order; a row's Ref_Key is its owner's key, set by 1C.
		const line: Row = { LineNumber: lines.length + 1 };
		const near: Near = [{ set, row: () => line }, ...record];
		const cells = lookUp
			? await ownersFirst(ctx, set, rules, `${name}.`, row)
			: Object.entries(row);
		for (const [given, cell] of cells) {
			if (given === 'LineNumber' || given === 'Ref_Key') continue;
			const field = fieldFor(rowFields, given) as string;
			const type = rowFields.get(field) as string;
			const label = `${name}.${given}, row ${lines.length + 1}`;
			const ruled = await ruledValue(ctx, rules, `${name}.`, field, row, cell, label, near);
			if (ruled !== undefined) Object.assign(line, ruled);
			else {
				line[field] = lookUp
					? await valueOf(ctx, set, field, type, cell, label, near)
					: coerce(label, type, cell);
			}
		}
		lines.push(line);
	}
	return lines;
}

/** The data to write: the form of version 2, matched input fields, or a JSON object. */
function givenData(ctx: ActionContext, t: Target): Row {
	const mode = isSimple(ctx) ? param(ctx, 'dataMode', 'form') : 'json';
	if (mode === 'json') {
		const raw = param(ctx, 'data', '{}');
		const data = typeof raw === 'string' ? parseJson(raw) : raw;
		if (!isRow(data))
			throw invalid('Data must be a JSON object, such as {"Description": "Chair"}.');
		return data;
	}
	const form = param(ctx, 'columns', {});
	if (!isRow(form)) throw invalid('Fields must be filled in the form.');
	const auto = form.mappingMode === 'autoMapInputData';
	const values = auto ? ctx.fn.getInputData()[ctx.itemIndex].json : (form.value ?? {});
	// The editor keeps a value, such as No, also for a field that is not on the form.
	const schema = Array.isArray(form.schema) ? form.schema.filter(isRow) : [];
	const hidden = new Set(schema.filter((entry) => entry.removed === true).map((entry) => entry.id));
	const data: Row = {};
	for (const [name, value] of Object.entries(isRow(values) ? values : {})) {
		// The form sends null for a field left empty, and the input item has fields that are not meant for 1C.
		if (value === null || value === undefined || value === '' || (!auto && hidden.has(name)))
			continue;
		const rowFields = t.sections.get(name);
		if (rowFields !== undefined) {
			const rows = typeof value === 'string' ? parseJson(value) : value;
			data[name] = withoutNames(rows, rowFields);
			continue;
		}
		const field = fieldFor(t.fields, name);
		if (auto && (field === undefined || !writable(t, field))) continue;
		data[name] = value;
	}
	if (auto && Object.keys(data).length === 0) {
		throw invalid(`The input item has no field of ${t.set}, so there is nothing to write.`);
	}
	return data;
}

/** Table rows without the names that this node adds to them when it reads. */
function withoutNames(rows: unknown, types: Map<string, string>): unknown {
	if (!Array.isArray(rows)) return rows;
	return rows.map((row: unknown) =>
		isRow(row)
			? Object.fromEntries(
					Object.entries(row).filter(([name]) => linkOfName(name, types) === undefined),
				)
			: row,
	);
}

/**
 * Checks every name against the metadata and gives the values the form 1C takes. With `lookUp`, a link may be the
 * code or name of its record; version 1 takes only keys, as before. `key` is the record that the data is for, and
 * `base` the one in 1C that its other fields come from.
 */
export async function prepare(
	ctx: ActionContext,
	t: Target,
	data: Row,
	{ key, base }: { key?: string; base?: Found } = {},
	lookUp = isSimple(ctx),
	rules = param(ctx, 'fieldRules', null) as FieldRules | null,
): Promise<Row> {
	const fieldIn = (types: Map<string, string>, name: string) =>
		lookUp || types.has(name) ? fieldFor(types, name) : undefined;
	const refused = new Set<string>();
	const places = new Set<string>();
	let unknown = false;
	for (const [name, value] of Object.entries(data)) {
		const rowFields = t.sections.get(name);
		const field = fieldIn(t.fields, name);
		if (rowFields === undefined) {
			if (field === undefined || !writable(t, field) || (field !== name && field in data)) {
				refused.add(name);
				places.add(t.set);
				unknown ||= field === undefined;
			}
		} else if (Array.isArray(value)) {
			for (const row of value.filter(isRow)) {
				for (const cell of Object.keys(row)) {
					const column = fieldIn(rowFields, cell);
					const twice = column !== undefined && column !== cell && column in row;
					if ((column === undefined && cell !== 'Ref_Key') || twice) {
						refused.add(`${name}.${cell}`);
						places.add(name);
						unknown ||= column === undefined;
					}
				}
			}
		}
	}
	if (refused.size > 0) {
		const state = [...refused].some((name) => PROCESS_STATE.has(name) && t.fields.has(name))
			? ' Started, Completed and Executed change when a user starts the process or completes the task in 1C.'
			: '';
		// A name that the kept description lacks may be new in 1C: with this code the description is read again.
		throw oneCError(unknown ? 'NAME_NOT_FOUND' : 'INVALID_INPUT', {
			message: `Data has fields that cannot be written to ${t.set}: ${[...refused].join(', ').slice(0, 300)}. Use field names from the 1C metadata. ${[...places].map((place) => namesFor(t, place)).join(' ')} 1C sets Ref_Key, DataVersion, Predefined and PredefinedDataName itself.${state} Posting a document and marking it for deletion are operations of their own. IsFolder can be written only on catalogs.`,
		});
	}
	if (lookUp) await findLinks(ctx, await ctx.model(), [{ set: t.set, data }]);
	const body: Row = {};
	const record: Near = [{ set: t.set, row: () => ({ Ref_Key: key, ...body }) }];
	if (base !== undefined && (await ctx.model()).entitySets.has(base.set)) {
		let stored: Promise<Row> | undefined;
		const read = async () => await readRow(ctx, keyPath(base.set, base.key), '**');
		record.push({ set: base.set, row: async () => await (stored ??= read()) });
	}
	const fields = lookUp ? await ownersFirst(ctx, t.set, rules, '', data) : Object.entries(data);
	const isTable = ([name]: [string, unknown]) => t.sections.has(name);
	// A row of a table may need the owner that stands in the record.
	for (const [name, value] of [
		...fields.filter((one) => !isTable(one)),
		...fields.filter(isTable),
	]) {
		const rowFields = t.sections.get(name);
		if (rowFields) {
			body[name] = await tableRows(ctx, t, name, rowFields, value, lookUp, rules, record);
			continue;
		}
		const field = fieldIn(t.fields, name) as string;
		const type = t.fields.get(field) as string;
		const label = `Data field ${name}`;
		const ruled = await ruledValue(ctx, rules, '', field, data, value, label, record);
		if (ruled !== undefined) Object.assign(body, ruled);
		else {
			body[field] = lookUp
				? await valueOf(ctx, t.set, field, type, value, label, record)
				: coerce(label, type, value);
		}
	}
	return body;
}

// Real 1C ignores unknown fields and cuts long strings without an error, so the answer is compared.
function written(
	ctx: ActionContext,
	t: Target,
	key: string,
	sent: Row,
	answer: unknown,
): IDataObject {
	if (!isRow(answer)) {
		return {
			Ref_Key: key,
			_warnings: ['1C did not send back the stored record. Read it with Get to check it.'],
		};
	}
	const json = output(answer, t, ctx.toolMode);
	const warnings = differences(sent, answer, t.fields);
	for (const [name, types] of t.sections) {
		const lines = sent[name];
		const back = Array.isArray(answer[name]) ? inOrder(answer[name]) : [];
		// A table that came back with all its rows is compared cell by cell.
		if (!Array.isArray(lines) || back.length !== lines.length) continue;
		lines.forEach((line: Row, row) => {
			const stored = isRow(back[row]) ? back[row] : {};
			warnings.push(...differences(line, stored, types, `${name}, row ${row + 1}, `));
		});
	}
	const stored = typeof answer.Ref_Key === 'string' ? answer.Ref_Key.toLowerCase() : key;
	if (stored !== key) {
		warnings.push(
			`1C stored the record under Ref_Key ${stored} instead of the key this node sent (${key}). A re-run with the same Idempotency Key can create a duplicate.`,
		);
	}
	if (warnings.length > 0) json._warnings = warnings;
	return json;
}

function sourceKey(value: string): string {
	if (value.trim() === '') {
		throw invalid(
			'Enter an Idempotency Key: a stable ID from the source, such as the order number, so that a re-run does not create the record twice.',
		);
	}
	assertCleanText(value, MAX_KEY_LENGTH);
	return value;
}

async function create(ctx: ActionContext): Promise<INodeExecutionData[]> {
	// Version 3 makes the key itself, from more than one kind of source.
	const newKey = param(ctx, 'newKey', null) as string | null;
	const source = newKey ?? sourceKey(readText(ctx, 'idempotencyKey', 'Idempotency Key'));
	const t = await target(ctx);
	const post = param(ctx, 'postDocument', false) === true;
	if (post && t.kind !== 'document') throw notDocument(t.set);
	const key = newKey ?? uuidFromKey(`${t.set}\n${source}`);
	const path = keyPath(t.set, key);
	// The simpler form looks links up by name, and a name may have changed since the record was created.
	const known = isSimple(ctx) ? await findRow(ctx, path) : undefined;
	const data = known ? {} : await newData(ctx, t, key);
	const existing = isSimple(ctx) ? known : await findRow(ctx, path);
	const more = moreOf(ctx);
	const json = existing
		? { ...output(existing, t, ctx.toolMode), _replayed: true }
		: more === null
			? await createOnce(ctx, t, key, data)
			: await createFilled(ctx, t, key, data, more);
	// Version 3 says itself that somebody has deleted the record since.
	if (newKey !== null && existing?.DeletionMark === true) return [{ json }];
	// createOnce also finds what this run itself has saved, after an answer that got lost.
	const earlier = existing !== undefined || (more !== null && json._replayed === true);
	return [{ json: post ? { ...json, ...(await postSaved(ctx, t, key, earlier)) } : json }];
}

/** What only the extension can do with a record: basedOn or copyOf, and added. */
function moreOf(ctx: ActionContext): Row | null {
	return param(ctx, 'more', null) as Row | null;
}

async function createFilled(
	ctx: ActionContext,
	t: Target,
	key: string,
	data: Row,
	more: Row,
): Promise<IDataObject> {
	await requireExtension(ctx.client, '1.2.0');
	const item = { type: t.set, mode: 'create', id: key, data, checkRequired: false, ...more };
	const { items } = await saveBatch(ctx.client, { items: [item] }).catch(unanswered);
	const stored = await readRow(ctx, keyPath(t.set, key)).catch(() => undefined);
	const json = written(ctx, t, key, data, stored);
	// Another run has made the record since this one looked for it.
	const made = Array.isArray(items) && isRow(items[0]) && items[0].result === 'unchanged';
	return made ? { ...json, _replayed: true } : json;
}

async function newData(ctx: ActionContext, t: Target, key: string): Promise<Row> {
	// From version 3: the record that a copy is made of, or that the new one is based on.
	const base = (param(ctx, 'base', null) as Found | null) ?? undefined;
	const data = await prepare(ctx, t, givenData(ctx, t), { key, base });
	if (t.kind !== 'document' || (data.Date ?? EMPTY_DATE) !== EMPTY_DATE) return data;
	if (isSimple(ctx)) return { ...data, Date: nowLocal(ctx.timeZone) };
	throw invalid(
		'Data needs a Date for a new document, such as 2026-11-24T10:15:00: 1C does not date a document itself.',
	);
}

async function createOnce(
	ctx: ActionContext,
	t: Target,
	key: string,
	data: Row,
): Promise<IDataObject> {
	const sent = await odataRequest(ctx.client, {
		method: 'POST',
		path: entityPath(t.set),
		body: { Ref_Key: key, ...data },
		kind: 'data',
	}).then(
		(response) => ({ response }),
		(error: unknown) => ({ error }),
	);
	if ('response' in sent) return written(ctx, t, key, data, sent.response.json);
	const recovered =
		sent.error instanceof OneCError && MAYBE_WRITTEN.has(sent.error.code)
			? await findRow(ctx, keyPath(t.set, key)).catch(() => undefined)
			: undefined;
	if (recovered === undefined) return unanswered(sent.error);
	return { ...written(ctx, t, key, data, recovered), _replayed: true };
}

/** Posts a document that this run, or an `earlier` one, has saved. A failure must say that it stays in 1C, unposted. */
async function postSaved(
	ctx: ActionContext,
	t: Target,
	key: string,
	earlier = false,
	version?: unknown,
): Promise<IDataObject> {
	const posted = await setPosted(ctx, t, key, true, { version }).catch(async (error: unknown) => {
		// 1C may have posted it and only the answer was lost.
		const path = keyPath(t.set, key);
		const now = await readFields(ctx, t, path, POSTING_FIELDS).catch(() => undefined);
		if (now?.Posted === true) return output(now, t, ctx.toolMode);
		if (error instanceof OneCError) {
			const state = now ? 'but not posted.' : 'but may not be posted. Check it in 1C.';
			const reason = error.message.replace(` ${NOTHING_SAVED}`, '');
			error.message = `${reason} The document is saved in 1C ${state}${earlier ? ` ${EARLIER}` : ''}`;
		}
		throw error;
	});
	return { Posted: posted.Posted, DataVersion: posted.DataVersion };
}

async function update(ctx: ActionContext, attempt = 0): Promise<INodeExecutionData[]> {
	const key = readKey(ctx);
	const expected = readText(ctx, 'expectedDataVersion', 'Expected Data Version').trim();
	const t = await target(ctx);
	const post = param(ctx, 'postDocument', false) === true;
	if (post && t.kind !== 'document') throw notDocument(t.set);
	const data = await prepare(ctx, t, givenData(ctx, t), { key, base: { set: t.set, key } });
	const current = await readFields(ctx, t, keyPath(t.set, key), ['DataVersion', 'Posted']);
	if (expected !== '' && current.DataVersion !== expected) throw oneCError('CONFLICT');
	const again = t.kind === 'document' && param(ctx, 'repost', false) === true;
	if (current.Posted === true && !again) {
		throw oneCError('CONFIGURATION', {
			message: isSimple(ctx)
				? 'The document is posted. Turn on the option Post Again to unpost it, change it and post it again.'
				: 'The document is posted. Unpost it, update, then post again.',
		});
	}
	// Version 3: a posted document is changed in one transaction or not at all.
	const oneStep = param(ctx, 'oneStepOnly', false) === true;
	const whole = oneStep && current.Posted === true;
	// Between a save and a posting of its own, somebody could change what the expected version stands for.
	const isHeld = oneStep && expected !== '';
	const change = async () => {
		const done = await updateAtOnce(ctx, t, key, data, again, expected, whole, post && isHeld);
		if (done === undefined && whole) {
			throw oneCError('CONFIGURATION', { message: postedMessage(inSafeMode(ctx.client)) });
		}
		return done ?? (await updateInSteps(ctx, t, key, data, again, current));
	};
	const json = await change().catch(async (error: unknown) => {
		// Somebody else saved the record at the same moment, and 1C took nothing of ours. The record may be posted now or
		// have another version than expected, so all of it starts anew.
		const overtaken =
			error instanceof OneCError &&
			((error.httpStatus === 412 && expected === '') ||
				(error.httpStatus === 500 && error.code === 'CONFLICT' && error.retryable));
		if (!overtaken || again || attempt === LOCKED_DELAYS_MS.length) throw error;
		await sleep(LOCKED_DELAYS_MS[attempt] * (1 + Math.random()));
		const [item] = await update(ctx, attempt + 1);
		return item.json;
	});
	if (post && json.Posted !== true) {
		// Without the version of the save nothing can be compared: an empty one matches none, so nothing is posted.
		const version = isHeld ? (json.DataVersion ?? '') : undefined;
		return [{ json: { ...json, ...(await postSaved(ctx, t, key, false, version)) } }];
	}
	if (again && !oneStep && json.Posted === false) {
		const warnings = Array.isArray(json._warnings) ? json._warnings : [];
		json._warnings = [...warnings, 'The document was not posted before, so it was not posted now.'];
	}
	return [{ json }];
}

/** The change, and the posting after it, in one transaction of the extension; undefined when that is not possible. */
async function updateAtOnce(
	ctx: ActionContext,
	t: Target,
	key: string,
	data: Row,
	again: boolean,
	expected: string,
	whole: boolean,
	post: boolean,
): Promise<IDataObject | undefined> {
	const more = moreOf(ctx);
	if (more !== null) await requireExtension(ctx.client, '1.2.0');
	else {
		if (!BATCH_KINDS.has(t.kind) || (!again && expected === '')) return undefined;
		const version = await batchVersion(ctx.client);
		// Version 1.0.0 of the extension does not compare the DataVersion.
		if (version === undefined || (!again && version === '1.0.0')) return undefined;
	}
	const item = {
		type: t.set,
		mode: 'update',
		id: key,
		data,
		// 1C runs no such check over OData.
		checkRequired: false,
		...(expected === '' ? {} : { version: expected }),
		...(post ? { post } : {}),
		...more,
	};
	try {
		await saveBatch(ctx.client, { items: [item] });
	} catch (error) {
		// The extension refuses a text that OData cuts. Nothing is saved in either case.
		const refused = error instanceof OneCError && error.code === 'INVALID_VALUE';
		if (more === null && ((refused && !whole) || extensionLost(ctx.client, error)))
			return undefined;
		return unanswered(error);
	}
	const stored = await readRow(ctx, keyPath(t.set, key)).catch(() => undefined);
	return written(ctx, t, key, data, stored);
}

/** Over OData each step is a request of its own, so another user can change the document between two of them. */
async function updateInSteps(
	ctx: ActionContext,
	t: Target,
	key: string,
	data: Row,
	again: boolean,
	current: Row,
): Promise<IDataObject> {
	const repost = again && current.Posted === true;
	const change = async () => {
		const { DataVersion: version } = repost
			? await setPosted(ctx, t, key, false, { version: current.DataVersion })
			: current;
		return await odataRequest(ctx.client, {
			method: 'PATCH',
			path: keyPath(t.set, key),
			body: data,
			kind: 'data',
			ifMatch: typeof version === 'string' ? version : undefined,
			once: true,
		}).catch(unanswered);
	};
	const response = await change().catch(async (error: unknown) => {
		// The change did not go in, so the document goes back to posted, as it was.
		const restored =
			!repost ||
			(await setPosted(ctx, t, key, true).then(
				// After a lost answer 1C may still be unposting it, so "it is posted" proves nothing then.
				({ _changed }) =>
					_changed !== false || !(error instanceof OneCError && NO_ANSWER.has(error.code)),
				() => false,
			));
		if (restored) throw error;
		return halfDone(error, `The document may now be unposted in 1C. Check it. ${POST_FIRST}`);
	});
	const json = written(ctx, t, key, data, response.json);
	// 1C changes a posted document and leaves its register records as they were.
	const postedMeanwhile =
		t.kind === 'document' && isRow(response.json) && response.json.Posted === true;
	if (postedMeanwhile && !again) throw oneCError('CONFLICT', { message: OLD_MOVEMENTS });
	if (!repost && !postedMeanwhile) return json;
	if (postedMeanwhile) {
		await setPosted(ctx, t, key, false).catch((error: unknown) => halfDone(error, OLD_MOVEMENTS));
	}
	const posted = await postSaved(ctx, t, key).catch((error: unknown) =>
		halfDone(error, POST_FIRST),
	);
	return { ...json, ...posted };
}

/** Post Again broke off between two steps, and a second run does not put that right by itself. */
function halfDone(error: unknown, state: string): never {
	if (error instanceof OneCError) {
		for (const advice of [SAFE, NOTHING_SAVED, RUN_AGAIN]) {
			error.message = error.message.replace(` ${advice}`, '');
		}
		error.message = `${error.message} ${state}`;
	}
	throw error;
}

/** A yes/no value, also when an expression gives it as text. */
export function yes(value: unknown): boolean {
	return booleanLiteral(value as boolean | string) === 'true';
}

/** The list of Save Several Together. */
export function readRecords(ctx: ActionContext): Row[] {
	const raw = param(ctx, 'records', '[]');
	const records = typeof raw === 'string' ? parseJson(raw) : raw;
	if (records === undefined && textOf(raw) !== '') {
		throw invalid(
			'Records is not valid JSON. A text that may hold quotes or line breaks goes in as {{ JSON.stringify($json.name) }}, without quotes around it.',
		);
	}
	if (!Array.isArray(records) || records.length === 0 || !records.every(isRow)) {
		throw invalid(
			'Records must be a list of objects, such as [{"object": "Catalog_…", "sourceId": "shop-1", "data": {}}].',
		);
	}
	if (records.length > MAX_TOGETHER) {
		throw invalid(`One transaction takes at most ${MAX_TOGETHER} records.`);
	}
	return records;
}

/** Looks the links of all the records up with few requests. Any record may link to any other before 1C has it. */
export async function findTogether(ctx: ActionContext, records: Row[]): Promise<void> {
	expectRecords(
		ctx,
		records
			.filter(({ sourceId }) => sourceId !== undefined)
			.map(({ object, sourceId }) => uuidFromKey(`${String(object)}\n${String(sourceId)}`)),
	);
	await findLinks(
		ctx,
		await ctx.model(),
		records.flatMap(({ object, data }) =>
			typeof object === 'string' && isRow(data) ? [{ set: object, data }] : [],
		),
	);
}

export async function sendTogether(
	ctx: ActionContext,
	records: Row[],
	items: Row[],
): Promise<INodeExecutionData[]> {
	const dryRun = yes(param(ctx, 'checkOnly', false));
	const answer = await saveBatch(ctx.client, { dryRun, items }).catch(unanswered);
	const { items: saved, messages } = answer;
	if (!Array.isArray(saved) || saved.length !== records.length || !saved.every(isRow)) {
		throw oneCError('BAD_RESPONSE');
	}
	return saved.map((json, i) => ({
		json: {
			...json,
			...(records[i].sourceId === undefined ? {} : { sourceId: records[i].sourceId }),
			saved: answer.saved === true,
			// What 1C's own code would have told a user, about all the records.
			...(i === 0 && Array.isArray(messages) && messages.length > 0 ? { _messages: messages } : {}),
		} as IDataObject,
	}));
}

/** Any error about one record of Save Several Together says which record it is. */
export async function ofRecord<T>(place: string, run: Promise<T>): Promise<T> {
	return await run.catch((error: unknown) => {
		if (error instanceof OneCError && !error.message.startsWith(place)) {
			error.message = `${place}: ${error.message}`;
		}
		throw error;
	});
}

/** Saves the records of one item in one 1C transaction, through the extension. */
async function saveTogether(ctx: ActionContext): Promise<INodeExecutionData[]> {
	const records = readRecords(ctx);
	const checkRequired = yes(param(ctx, 'checkRequired', true));
	await findTogether(ctx, records);
	const items: Row[] = [];
	for (const [index, record] of records.entries()) {
		const place = `Record ${index + 1}`;
		items.push(await ofRecord(place, entryOf(ctx, record, place, checkRequired)));
	}
	return await sendTogether(ctx, records, items);
}

async function entryOf(
	ctx: ActionContext,
	record: Row,
	place: string,
	checkRequired: boolean,
): Promise<Row> {
	const t = await target(ctx, record.object);
	const data = record.data ?? {};
	if (!isRow(data)) throw invalid(`${place}: data must be an object with field values.`);
	const { Ref_Key: key, sourceId, post } = record;
	const named =
		typeof sourceId === 'string' ? sourceId.trim() !== '' : typeof sourceId === 'number';
	if (named === (key !== undefined)) {
		throw invalid(
			`${place}: give either sourceId, a text or a number, to create the record once, or Ref_Key, to change an existing one.`,
		);
	}
	const id = named ? uuidFromKey(`${t.set}\n${sourceKey(String(sourceId))}`) : guidOf(key);
	const at = { key: id, base: named ? undefined : { set: t.set, key: id } };
	return {
		type: t.set,
		mode: named ? 'create' : 'update',
		id,
		data: await prepare(ctx, t, data, at, true),
		...(post === undefined ? {} : { post: yes(post) }),
		checkRequired,
	};
}

async function setDeletionMark(ctx: ActionContext): Promise<INodeExecutionData[]> {
	const key = readKey(ctx);
	const raw = param(ctx, 'mark', true) as boolean | string;
	const mark = booleanLiteral(raw) === 'true';
	const t = await target(ctx);
	if (!t.fields.has('DeletionMark')) throw invalid(`${t.set} has no deletion mark.`);
	const path = keyPath(t.set, key);
	const current = await readFields(ctx, t, path, ['DeletionMark', 'Posted']);
	if (mark && current.Posted === true) {
		throw oneCError('CONFIGURATION', { message: 'Unpost the document first.' });
	}
	if (current.DeletionMark === mark) {
		return [{ json: { ...output(current, t, ctx.toolMode), _changed: false } }];
	}
	const body = { DeletionMark: mark };
	const response = await odataRequest(ctx.client, {
		method: 'PATCH',
		path,
		body,
		kind: 'data',
	}).catch(unanswered);
	return [{ json: written(ctx, t, key, body, response.json) }];
}

function notDocument(set: string): OneCError {
	return invalid(`Only documents can be posted or unposted, and ${set} is not a document.`);
}

async function postOrUnpost(ctx: ActionContext, posting: boolean): Promise<INodeExecutionData[]> {
	const key = readKey(ctx);
	const operational = posting
		? booleanLiteral(param(ctx, 'operational', false) as boolean | string)
		: undefined;
	const t = await target(ctx);
	return [{ json: await setPosted(ctx, t, key, posting, { operational: operational === 'true' }) }];
}

async function setPosted(
	ctx: ActionContext,
	t: Target,
	key: string,
	posting: boolean,
	{ operational = false, version }: { operational?: boolean; version?: unknown } = {},
): Promise<IDataObject> {
	if (t.kind !== 'document') throw notDocument(t.set);
	const action = posting ? 'Post' : 'Unpost';
	const found = findFunction(await ctx.model(), t.set, action);
	if (found === undefined) {
		throw oneCError('NOT_SUPPORTED', {
			message: `The 1C metadata has no ${action} action for ${t.set}.`,
		});
	}
	const path = keyPath(t.set, key);
	const fields = isSimple(ctx) ? POSTING_FIELDS : ['Posted', 'DeletionMark'];
	const current = await readFields(ctx, t, path, fields);
	if (version !== undefined && current.DataVersion !== version) throw oneCError('CONFLICT');
	if (posting && current.DeletionMark === true) {
		throw oneCError('CONFIGURATION', {
			message: 'The document is marked for deletion. Clear the mark before posting it.',
		});
	}
	if (current.Posted === posting) return { ...output(current, t, ctx.toolMode), _changed: false };
	const declared = found.fn.params.some((param) => param.name === 'PostingModeOperational');
	await odataRequest(ctx.client, {
		method: 'POST',
		path: actionPath(t.set, key, action),
		query: posting && declared ? [['PostingModeOperational', String(operational)]] : [],
		kind: 'action',
		once: version !== undefined,
	}).catch(unanswered);
	const after = await readFields(ctx, t, path, fields).catch((error: unknown) => {
		if (error instanceof OneCError && error.message.includes(NOTHING_SAVED)) {
			const done = posting ? 'posted' : 'unposted';
			error.message = `1C has ${done} the document, but another user or job holds it, so it could not be read afterwards. ${SAFE}`;
		}
		return unanswered(error);
	});
	if (after.Posted !== posting) {
		throw oneCError('REFUSED_BY_1C', {
			message: posting ? '1C did not post the document.' : '1C did not unpost the document.',
		});
	}
	return output(after, t, ctx.toolMode);
}

/** Starts a business process, or completes a task. */
async function setDone(
	ctx: ActionContext,
	action: 'Start' | 'ExecuteTask',
	kind: SetKind,
	field: string,
): Promise<INodeExecutionData[]> {
	const key = readKey(ctx);
	const t = await target(ctx);
	if (t.kind !== kind) {
		throw invalid(
			kind === 'task'
				? `Only a task can be completed, and ${t.set} is not one.`
				: `Only a business process can be started, and ${t.set} is not one.`,
		);
	}
	const path = keyPath(t.set, key);
	const fields = [field, 'DeletionMark', 'DataVersion'];
	const current = await readFields(ctx, t, path, fields);
	if (current[field] === true) {
		return [{ json: { ...output(current, t, ctx.toolMode), _changed: false } }];
	}
	const request = { method: 'POST' as const, path: `${path}/${action}`, kind: 'action' as const };
	await odataRequest(ctx.client, request).catch(unanswered);
	const after = await readFields(ctx, t, path, fields).catch(unanswered);
	if (after[field] !== true) throw oneCError('REFUSED_BY_1C');
	return [{ json: output(after, t, ctx.toolMode) }];
}

export const runRecord: ActionRunner = async (ctx, operation) => {
	switch (operation) {
		case 'get':
			return await get(ctx);
		case 'getMany':
			return await getMany(ctx);
		case 'search':
			return await search(ctx);
		case 'create':
			return await create(ctx);
		case 'update':
			return await update(ctx);
		case 'setDeletionMark':
			return await setDeletionMark(ctx);
		case 'post':
			return await postOrUnpost(ctx, true);
		case 'unpost':
			return await postOrUnpost(ctx, false);
		case 'start':
			return await setDone(ctx, 'Start', 'businessProcess', 'Started');
		case 'complete':
			return await setDone(ctx, 'ExecuteTask', 'task', 'Executed');
		case 'saveTogether':
			return await saveTogether(ctx);
		default:
			throw invalid('Unknown record operation.');
	}
};
