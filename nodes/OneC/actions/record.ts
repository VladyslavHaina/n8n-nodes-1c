import type { IDataObject, INodeExecutionData } from 'n8n-workflow';
import { MAX_LIMIT, MAX_TOTAL_ROWS } from '../../shared/constants';
import { odataRequest } from '../../shared/odata/client';
import {
	invalid,
	isRow,
	OneCError,
	oneCError,
	parseJson,
	PUBLISH_HINT,
} from '../../shared/odata/errors';
import { andAll, buildFilter, checkRawFilter } from '../../shared/odata/filter';
import {
	assertCleanText,
	booleanLiteral,
	EMPTY_DATE,
	EMPTY_GUID,
	guidLiteral,
	normalizeDateTime,
	numberLiteral,
	NUMERIC_TYPES,
} from '../../shared/odata/literals';
import type { SetKind } from '../../shared/odata/metadata';
import {
	entityTypeOf,
	findFunction,
	isTabularSection,
	setKind,
	tabularSections,
} from '../../shared/odata/metadata';
import { fetchRows } from '../../shared/odata/paging';
import {
	actionPath,
	assertName,
	entityPath,
	keyPath,
	searchFilter,
	selectList,
} from '../../shared/odata/url';
import { cleanRecord } from '../../shared/output';
import { limitOf } from '../../shared/toolMode';
import type {
	ActionContext,
	ActionRunner,
	FilterOperator,
	FilterRow,
	OneCErrorCode,
} from '../../shared/types';
import { uuidFromKey } from '../../shared/uuid';

type Row = Record<string, unknown>;

interface Target {
	set: string;
	kind: SetKind;
	/** Edm type by field name, tabular sections left out. */
	fields: Map<string, string>;
	/** The field types of each tabular section's rows. */
	sections: Map<string, Map<string, string>>;
}

const OBJECT_KINDS = new Set<SetKind>([
	'catalog',
	'document',
	'chartOfCharacteristicTypes',
	'chartOfAccounts',
	'chartOfCalculationTypes',
	'exchangePlan',
	'businessProcess',
	'task',
]);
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
const INTEGER_TYPES = new Set(['Edm.Int16', 'Edm.Int32', 'Edm.Int64', 'Edm.Byte', 'Edm.SByte']);
// After these errors the record may be in 1C, from this request or another run, so a read by its key decides.
const MAYBE_WRITTEN = new Set<OneCErrorCode>([
	'TIMEOUT',
	'UNREACHABLE',
	'RESPONSE_TOO_LARGE',
	'UNEXPECTED_HTML',
	'BAD_RESPONSE',
	'ALREADY_EXISTS',
	'REFUSED_BY_1C',
	'SERVER_ERROR',
]);
const MAX_KEY_LENGTH = 200;

function asRow(value: unknown): Row {
	if (!isRow(value)) throw oneCError('BAD_RESPONSE');
	return value;
}

function notInMetadata(name: string, set: string): OneCError {
	return oneCError('NAME_NOT_FOUND', {
		message: `${set} has no field or tabular section ${name} in the 1C metadata. ${PUBLISH_HINT}`,
	});
}

async function target(ctx: ActionContext): Promise<Target> {
	const set: unknown = ctx.fn.getNodeParameter('entitySet', ctx.itemIndex, '');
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
		tabularSections(model, set).map((section): [string, Map<string, string>] => [
			section.name,
			new Map(section.fields.map((field): [string, string] => [field.name, field.type])),
		]),
	);
	return {
		set,
		kind,
		fields: new Map(
			type.properties
				.filter((property) => !sections.has(property.name))
				.map((property): [string, string] => [property.name, property.type]),
		),
		sections,
	};
}

// guidLiteral checks the GUID and gives guid'<lower case>'.
function guidOf(value: unknown): string {
	return guidLiteral(value as string).slice(5, -1);
}

function readKey(ctx: ActionContext): string {
	return guidOf(ctx.fn.getNodeParameter('key', ctx.itemIndex, ''));
}

function readText(ctx: ActionContext, name: string, label: string): string {
	const value: unknown = ctx.fn.getNodeParameter(name, ctx.itemIndex, '');
	if (typeof value === 'number' && Number.isFinite(value)) return String(value);
	if (typeof value !== 'string') throw invalid(`${label} must be text.`);
	return value;
}

function readNames(ctx: ActionContext, name: string, label: string, fallback: string[]): string[] {
	const value: unknown = ctx.fn.getNodeParameter(name, ctx.itemIndex, fallback);
	if (!Array.isArray(value) || !value.every((item) => typeof item === 'string')) {
		throw invalid(`${label} must be a list of names.`);
	}
	return value;
}

function readLimit(ctx: ActionContext, fallback: number): number {
	const value = ctx.fn.getNodeParameter('limit', ctx.itemIndex, ctx.toolMode ? '' : fallback);
	return limitOf(ctx.toolMode, value, MAX_LIMIT);
}

// n8n stores an empty fixedCollection, or one set by an expression, as {}; other shapes are refused, never dropped.
function readRows(ctx: ActionContext, name: string, key: string, label: string): Row[] {
	const value: unknown = ctx.fn.getNodeParameter(name, ctx.itemIndex, {});
	const rows = isRow(value) ? (value[key] ?? []) : undefined;
	if (!Array.isArray(rows) || !rows.every(isRow)) throw invalid(`${label} must be a list of rows.`);
	return rows;
}

function selection(ctx: ActionContext, t: Target): string {
	const fields = readNames(ctx, 'fields', 'Fields', []);
	// An AI tool gets no tabular sections, to keep its answer short.
	const sections = ctx.toolMode ? [] : readNames(ctx, 'tabularSections', 'Tabular Sections', []);
	for (const field of fields) {
		assertName(field);
		if (t.sections.has(field)) {
			throw invalid(`${field} is a tabular section. Choose it under Tabular Sections.`);
		}
		if (!t.fields.has(field)) throw notInMetadata(field, t.set);
	}
	for (const section of sections) {
		assertName(section);
		if (!t.sections.has(section)) throw notInMetadata(section, t.set);
	}
	// Every field by name can exceed IIS's 2048-byte query limit; ** means all fields but tables.
	if (fields.length === 0 && !ctx.toolMode) return ['**', ...new Set(sections)].join(',');
	const chosen = fields.length > 0 ? fields : COMPACT_FIELDS.filter((field) => t.fields.has(field));
	return selectList(['Ref_Key', ...chosen, ...sections]);
}

// A proxy or a 1C extension may answer with more than $select asked for; an AI agent sees only that.
function keepSelected(row: Row, select: string, toolMode: boolean): Row {
	if (!toolMode) return row;
	const names = new Set(select.split(','));
	return Object.fromEntries(Object.entries(row).filter(([name]) => names.has(name)));
}

function output(row: Row, t: Target, toolMode: boolean): IDataObject {
	const json = cleanRecord(row, { toolMode, types: t.fields, rows: t.sections });
	for (const name of t.sections.keys()) {
		const lines = json[name];
		// 1C gives a table row the Ref_Key of its object in a list, and not when the object is read or written by key.
		if (Array.isArray(lines)) {
			json[name] = lines.map((line: unknown) =>
				isRow(line) ? { Ref_Key: row.Ref_Key, ...line } : line,
			);
		}
	}
	return json as IDataObject;
}

// As an AI tool one row more than the limit is read, so that the model learns when the list was cut.
function listed(ctx: ActionContext, t: Target, select: string, found: Row[], limit: number) {
	const items = found.slice(0, limit).map((row) => ({
		json: output(keepSelected(row, select, ctx.toolMode), t, ctx.toolMode),
	}));
	if (found.length > limit) items[items.length - 1].json.truncated = true;
	return items;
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
	const include = ctx.fn.getNodeParameter('includeDeleted', ctx.itemIndex, false) === true;
	return include || !t.fields.has('DeletionMark') ? undefined : 'DeletionMark eq false';
}

function rowsQuery(
	ctx: ActionContext,
	select: string,
	filter: string | undefined,
	orderBy: string,
): Array<[string, string]> {
	const query: Array<[string, string]> = [['$select', select]];
	if (filter !== undefined) query.push(['$filter', filter]);
	query.push(['$orderby', orderBy]);
	// With record-level security 1C then leaves out rows the user may not read instead of failing.
	if (ctx.toolMode) query.push(['allowedOnly', 'true']);
	return query;
}

function sortOrder(rules: Row[], t: Target): string {
	const keys = rules.map(({ field, direction }) => {
		assertName(field);
		if (!t.fields.has(field)) throw notInMetadata(field, t.set);
		if (direction !== 'asc' && direction !== 'desc') {
			throw invalid('Sort directions are asc and desc.');
		}
		return `${field} ${direction}`;
	});
	// A unique last key keeps $skip pages from repeating or skipping rows.
	if (!rules.some((rule) => rule.field === 'Ref_Key')) keys.push('Ref_Key asc');
	return keys.join(',');
}

async function get(ctx: ActionContext): Promise<INodeExecutionData[]> {
	const key = readKey(ctx);
	const t = await target(ctx);
	const select = selection(ctx, t);
	const row = await readRow(ctx, keyPath(t.set, key), select);
	return [{ json: output(keepSelected(row, select, ctx.toolMode), t, ctx.toolMode) }];
}

async function getMany(ctx: ActionContext): Promise<INodeExecutionData[]> {
	const { fn, itemIndex, toolMode } = ctx;
	const conditions = readRows(ctx, 'filters', 'conditions', 'Filters');
	const rules = readRows(ctx, 'orderBy', 'rules', 'Sort');
	const combine = fn.getNodeParameter('combine', itemIndex, 'and') as 'and' | 'or';
	const raw = checkRawFilter(fn.getNodeParameter('rawFilter', itemIndex, ''), toolMode);
	const returnAll = !toolMode && fn.getNodeParameter('returnAll', itemIndex, false) === true;
	// One row more than the cap shows that the cap was passed.
	const max = returnAll ? MAX_TOTAL_ROWS + 1 : readLimit(ctx, 50);
	const t = await target(ctx);
	const select = selection(ctx, t);
	const rows: FilterRow[] = conditions.map((row) => ({
		field: row.field as string,
		operator: row.operator as FilterOperator,
		value: row.value,
	}));
	const filter = andAll([
		buildFilter(rows, { fields: t.fields }, combine, { toolMode }),
		raw,
		notDeleted(ctx, t),
	]);
	const query = rowsQuery(ctx, select, filter, sortOrder(rules, t));
	const found = await fetchRows(ctx.client, entityPath(t.set), query, toolMode ? max + 1 : max);
	if (returnAll && found.length > MAX_TOTAL_ROWS) {
		throw invalid(`More than ${MAX_TOTAL_ROWS} records match. Add a filter.`);
	}
	return listed(ctx, t, select, found, max);
}

async function search(ctx: ActionContext): Promise<INodeExecutionData[]> {
	const { fn, itemIndex, toolMode } = ctx;
	const text = readText(ctx, 'searchText', 'Search Text');
	const fields = readNames(ctx, 'searchFields', 'Search Fields', ['Description']);
	const ignoreDiacritics = fn.getNodeParameter('ignoreDiacritics', itemIndex, true) !== false;
	const includeFolders = fn.getNodeParameter('includeFolders', itemIndex, false) === true;
	const limit = readLimit(ctx, 10);
	const t = await target(ctx);
	for (const field of fields) {
		assertName(field);
		if (!t.fields.has(field)) throw notInMetadata(field, t.set);
		if (t.fields.get(field) !== 'Edm.String') {
			throw invalid(`${field} is not a text field, so it cannot be searched.`);
		}
	}
	const filter = andAll([
		searchFilter(text, fields, { ignoreDiacritics, toolMode }),
		includeFolders || !t.fields.has('IsFolder') ? undefined : 'IsFolder eq false',
		notDeleted(ctx, t),
	]);
	const select = selection(ctx, t);
	// 1C cannot sort by a text of unlimited length. By the key it sorts a catalog by name and documents by date.
	const query = rowsQuery(ctx, select, filter, 'Ref_Key asc');
	const path = entityPath(t.set);
	const found = await fetchRows(ctx.client, path, query, toolMode ? limit + 1 : limit);
	return listed(ctx, t, select, found, limit);
}

function writable(t: Target, name: string): boolean {
	return (
		t.fields.has(name) && !NOT_WRITABLE.has(name) && (name !== 'IsFolder' || t.kind === 'catalog')
	);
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

function coerce(name: string, type: string, value: unknown): unknown {
	try {
		return valueFor(type, value);
	} catch (error) {
		throw invalid(`Data field ${name}: ${(error as Error).message}`);
	}
}

function tableRows(name: string, rowFields: Map<string, string>, value: unknown): Row[] {
	if (!Array.isArray(value) || !value.every(isRow)) {
		throw invalid(`Data field ${name} is a tabular section: give it as a list of row objects.`);
	}
	// 1C wants rows numbered 1 to n in order; a row's Ref_Key is its owner's key, set by 1C.
	return value.map((row, index) => {
		const line: Row = { LineNumber: index + 1 };
		for (const [field, cell] of Object.entries(row)) {
			if (field !== 'LineNumber' && field !== 'Ref_Key') {
				line[field] = coerce(`${name}.${field}`, rowFields.get(field) as string, cell);
			}
		}
		return line;
	});
}

function readData(ctx: ActionContext, t: Target): Row {
	const raw: unknown = ctx.fn.getNodeParameter('data', ctx.itemIndex, '{}');
	const data = typeof raw === 'string' ? parseJson(raw) : raw;
	if (!isRow(data)) throw invalid('Data must be a JSON object, such as {"Description": "Chair"}.');
	const refused = new Set<string>();
	for (const [name, value] of Object.entries(data)) {
		const rowFields = t.sections.get(name);
		if (rowFields === undefined) {
			if (!writable(t, name)) refused.add(name);
		} else if (Array.isArray(value)) {
			for (const field of value.flatMap((row) => (isRow(row) ? Object.keys(row) : []))) {
				if (!rowFields.has(field)) refused.add(`${name}.${field}`);
			}
		}
	}
	if (refused.size > 0) {
		throw invalid(
			`Data has fields that cannot be written to ${t.set}: ${[...refused].join(', ').slice(0, 300)}. Use field names from the 1C metadata. 1C sets Ref_Key, DataVersion, Predefined and PredefinedDataName itself. To post a document use the Post operation, not Posted, and for DeletionMark use Set Deletion Mark. IsFolder can be written only on catalogs.`,
		);
	}
	const body: Row = {};
	for (const [name, value] of Object.entries(data)) {
		const rowFields = t.sections.get(name);
		body[name] = rowFields
			? tableRows(name, rowFields, value)
			: coerce(name, t.fields.get(name) as string, value);
	}
	return body;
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
	const warnings: string[] = [];
	const same = (label: string, type: string | undefined, value: unknown, back: unknown) => {
		if (sameValue(type, value, back)) return true;
		warnings.push(`Field ${label}: 1C stored a different value (possibly truncated or ignored)`);
		return false;
	};
	for (const [name, value] of Object.entries(sent)) {
		const types = t.sections.get(name);
		// A table that came back with all its rows is compared cell by cell.
		if (!same(name, t.fields.get(name), value, answer[name]) || !types) continue;
		(value as Row[]).forEach((line, i) => {
			const back = (answer[name] as Row[])[i];
			for (const [field, cell] of Object.entries(line)) {
				same(`${name}, row ${i + 1}, ${field}`, types.get(field), cell, back?.[field]);
			}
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

async function create(ctx: ActionContext): Promise<INodeExecutionData[]> {
	const idempotencyKey = readText(ctx, 'idempotencyKey', 'Idempotency Key');
	if (idempotencyKey.trim() === '') {
		throw invalid(
			'Enter an Idempotency Key: a stable ID from the source, such as the order number, so that a re-run does not create the record twice.',
		);
	}
	assertCleanText(idempotencyKey, MAX_KEY_LENGTH);
	const t = await target(ctx);
	const data = readData(ctx, t);
	if (t.kind === 'document' && (data.Date ?? EMPTY_DATE) === EMPTY_DATE) {
		throw invalid(
			'Data needs a Date for a new document, such as 2026-11-24T10:15:00: 1C does not date a document itself.',
		);
	}
	const key = uuidFromKey(`${t.set}\n${idempotencyKey}`);
	const path = keyPath(t.set, key);
	const existing = await findRow(ctx, path);
	if (existing) return [{ json: { ...output(existing, t, ctx.toolMode), _replayed: true } }];
	const sent = await odataRequest(ctx.client, {
		method: 'POST',
		path: entityPath(t.set),
		body: { Ref_Key: key, ...data },
		kind: 'data',
	}).then(
		(response) => ({ response }),
		(error: unknown) => ({ error }),
	);
	if ('response' in sent) return [{ json: written(ctx, t, key, data, sent.response.json) }];
	const recovered =
		sent.error instanceof OneCError && MAYBE_WRITTEN.has(sent.error.code)
			? await findRow(ctx, path).catch(() => undefined)
			: undefined;
	if (recovered === undefined) throw sent.error;
	return [{ json: { ...written(ctx, t, key, data, recovered), _replayed: true } }];
}

async function update(ctx: ActionContext): Promise<INodeExecutionData[]> {
	const key = readKey(ctx);
	const expected = readText(ctx, 'expectedDataVersion', 'Expected Data Version').trim();
	const t = await target(ctx);
	const data = readData(ctx, t);
	const path = keyPath(t.set, key);
	const current = await readFields(ctx, t, path, ['DataVersion', 'Posted']);
	if (expected !== '' && current.DataVersion !== expected) throw oneCError('CONFLICT');
	if (current.Posted === true) {
		throw oneCError('CONFIGURATION', {
			message: 'The document is posted. Unpost it, update, then post again.',
		});
	}
	const version = current.DataVersion;
	const response = await odataRequest(ctx.client, {
		method: 'PATCH',
		path,
		body: data,
		kind: 'data',
		ifMatch: typeof version === 'string' ? version : undefined,
	});
	return [{ json: written(ctx, t, key, data, response.json) }];
}

async function setDeletionMark(ctx: ActionContext): Promise<INodeExecutionData[]> {
	const key = readKey(ctx);
	const raw = ctx.fn.getNodeParameter('mark', ctx.itemIndex, true) as boolean | string;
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
	const response = await odataRequest(ctx.client, { method: 'PATCH', path, body, kind: 'data' });
	return [{ json: written(ctx, t, key, body, response.json) }];
}

async function postOrUnpost(
	ctx: ActionContext,
	operation: 'post' | 'unpost',
): Promise<INodeExecutionData[]> {
	const key = readKey(ctx);
	const posting = operation === 'post';
	const operational = posting
		? booleanLiteral(
				ctx.fn.getNodeParameter('operational', ctx.itemIndex, false) as boolean | string,
			)
		: undefined;
	const t = await target(ctx);
	if (t.kind !== 'document') {
		throw invalid(`Only documents can be posted or unposted, and ${t.set} is not a document.`);
	}
	const action = posting ? 'Post' : 'Unpost';
	const found = findFunction(await ctx.model(), t.set, action);
	if (found === undefined) {
		throw oneCError('NOT_SUPPORTED', {
			message: `The 1C metadata has no ${action} action for ${t.set}.`,
		});
	}
	const path = keyPath(t.set, key);
	const current = await readFields(ctx, t, path, ['Posted', 'DeletionMark']);
	if (posting && current.DeletionMark === true) {
		throw oneCError('CONFIGURATION', {
			message: 'The document is marked for deletion. Clear the mark before posting it.',
		});
	}
	if (current.Posted === posting) {
		return [{ json: { ...output(current, t, ctx.toolMode), _changed: false } }];
	}
	const declared = found.fn.params.some((param) => param.name === 'PostingModeOperational');
	const query: Array<[string, string]> =
		operational !== undefined && declared ? [['PostingModeOperational', operational]] : [];
	await odataRequest(ctx.client, {
		method: 'POST',
		path: actionPath(t.set, key, action),
		query,
		kind: 'action',
	});
	const after = await readFields(ctx, t, path, ['Posted', 'DeletionMark']);
	if (after.Posted !== posting) {
		throw oneCError('REFUSED_BY_1C', {
			message: posting ? '1C did not post the document.' : '1C did not unpost the document.',
		});
	}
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
		case 'unpost':
			return await postOrUnpost(ctx, operation);
		default:
			throw invalid('Unknown record operation.');
	}
};
