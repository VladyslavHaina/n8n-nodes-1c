import type { IDataObject, INodeExecutionData } from 'n8n-workflow';
import { extensionRequest } from '../../shared/extension';
import { odataRequest } from '../../shared/odata/client';
import {
	invalid,
	isRow,
	OneCError,
	oneCError,
	parseJson,
	PUBLISH_HINT,
} from '../../shared/odata/errors';
import { andAll } from '../../shared/odata/filter';
import { linkKey } from '../../shared/odata/links';
import {
	assertCleanText,
	booleanLiteral,
	EMPTY_DATE,
	EMPTY_GUID,
	guidLiteral,
	localTime,
	normalizeDateTime,
	nowLocal,
	numberLiteral,
	NUMERIC_TYPES,
} from '../../shared/odata/literals';
import type { SetKind } from '../../shared/odata/metadata';
import {
	entityTypeOf,
	findFunction,
	isTabularSection,
	OBJECT_KINDS,
	setKind,
	tabularSections,
} from '../../shared/odata/metadata';
import { ALL_NAMES, linkOfName, linksOf, nameField, withNames } from '../../shared/odata/names';
import {
	actionPath,
	assertName,
	entityPath,
	keyPath,
	searchFilter,
	selectList,
} from '../../shared/odata/url';
import { cleanRecord } from '../../shared/output';
import type { ActionContext, ActionRunner, OneCErrorCode } from '../../shared/types';
import { uuidFromKey } from '../../shared/uuid';
import type { Row } from './common';
import {
	chosenFields,
	filterOf,
	isSimple,
	limitsOf,
	namesIfPossible,
	orderOf,
	param,
	readList,
	readNames,
	readText,
	typesOf,
} from './common';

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
// One transaction holds locks in 1C for all its records.
const MAX_TOGETHER = 200;

function asRow(value: unknown): Row {
	if (!isRow(value)) throw oneCError('BAD_RESPONSE');
	return value;
}

function notInMetadata(name: string, set: string): OneCError {
	return oneCError('NAME_NOT_FOUND', {
		message: `${set} has no field or tabular section ${name} in the 1C metadata. ${PUBLISH_HINT}`,
	});
}

async function target(ctx: ActionContext, set = param(ctx, 'entitySet', '')): Promise<Target> {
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

// guidLiteral checks the GUID and gives guid'<lower case>'.
function guidOf(value: unknown): string {
	return guidLiteral(value as string).slice(5, -1);
}

function readKey(ctx: ActionContext): string {
	return guidOf(ctx.fn.getNodeParameter('key', ctx.itemIndex, ''));
}

function selection(ctx: ActionContext, t: Target, names: boolean, allTables: boolean): Selection {
	for (const field of readNames(ctx, 'fields', 'Fields')) {
		if (t.sections.has(field)) {
			throw invalid(`${field} is a tabular section. Choose it under Tabular Sections.`);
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
	const links = new Set(linksOf(t.fields));
	const parts = chosen.flatMap((field) => {
		const named = linkOfName(field, t.fields);
		if (named !== undefined) return [nameField(named)];
		const link = field.endsWith('_Key') ? field.slice(0, -'_Key'.length) : field;
		return names && !ctx.toolMode && links.has(link) ? [field, nameField(link)] : [field];
	});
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

function namesWanted(ctx: ActionContext): boolean {
	return isSimple(ctx) && !ctx.toolMode && param(ctx, 'names', true) === true;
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
	const allTables = isSimple(ctx) && param(ctx, 'includeTables', true) === true;
	return await namesIfPossible(ctx, namesWanted(ctx), async (names) => {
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
	return await namesIfPossible(ctx, namesWanted(ctx), async (names) => {
		const { select, keep } = selection(ctx, t, names, allTables);
		const path = entityPath(t.set);
		return await readList(ctx, path, { select, filter, orderBy }, limits, (row) =>
			output(row, t, ctx.toolMode, keep),
		);
	});
}

async function getMany(ctx: ActionContext): Promise<INodeExecutionData[]> {
	const t = await target(ctx);
	const filter = filterOf(ctx, t.fields, notDeleted(ctx, t));
	return await list(ctx, t, filter, orderOf(ctx, t.fields, ['Ref_Key']));
}

async function search(ctx: ActionContext): Promise<INodeExecutionData[]> {
	const text = readText(ctx, 'searchText', 'Search Text');
	const fields = readNames(ctx, 'searchFields', 'Search Fields', ['Description']);
	const ignoreDiacritics = param(ctx, 'ignoreDiacritics', true) !== false;
	const includeFolders = param(ctx, 'includeFolders', false) === true;
	const t = await target(ctx);
	for (const field of fields) {
		if (!t.fields.has(field)) throw notInMetadata(field, t.set);
		if (t.fields.get(field) !== 'Edm.String') {
			throw invalid(`${field} is not a text field, so it cannot be searched.`);
		}
	}
	const filter = andAll([
		searchFilter(text, fields, { ignoreDiacritics, toolMode: ctx.toolMode }),
		includeFolders || !t.fields.has('IsFolder') ? undefined : 'IsFolder eq false',
		notDeleted(ctx, t),
	]);
	// 1C cannot sort by a text of unlimited length. By the key it sorts a catalog by name and documents by date.
	return await list(ctx, t, filter, 'Ref_Key asc');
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

/** The field a name in the data means: itself, or X_Key for a link X. */
function fieldFor(types: Map<string, string>, name: string): string | undefined {
	if (types.has(name)) return name;
	return types.get(`${name}_Key`) === 'Edm.Guid' ? `${name}_Key` : undefined;
}

/** A value as 1C takes it. A link may also be the exact code or name of its record, or an object with its fields. */
async function valueOf(
	ctx: ActionContext,
	owner: string,
	field: string,
	type: string,
	value: unknown,
	label: string,
): Promise<unknown> {
	if (type === 'Edm.Guid' && field.endsWith('_Key')) {
		const link = field.slice(0, -'_Key'.length);
		return await linkKey(ctx, await ctx.model(), owner, link, value, `Data field ${label}`);
	}
	return coerce(label, type, type === 'Edm.DateTime' ? localTime(value, ctx.timeZone) : value);
}

async function tableRows(
	ctx: ActionContext,
	t: Target,
	name: string,
	rowFields: Map<string, string>,
	value: unknown,
): Promise<Row[]> {
	if (!Array.isArray(value) || !value.every(isRow)) {
		throw invalid(`Data field ${name} is a tabular section: give it as a list of row objects.`);
	}
	const lines: Row[] = [];
	for (const row of value) {
		// 1C wants rows numbered 1 to n in order; a row's Ref_Key is its owner's key, set by 1C.
		const line: Row = { LineNumber: lines.length + 1 };
		for (const [given, cell] of Object.entries(row)) {
			if (given === 'LineNumber' || given === 'Ref_Key') continue;
			const field = fieldFor(rowFields, given) as string;
			const type = rowFields.get(field) as string;
			const label = `${name}.${given}`;
			line[field] = await valueOf(ctx, `${t.set}_${name}`, field, type, cell, label);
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
	const data: Row = {};
	for (const [name, value] of Object.entries(isRow(values) ? values : {})) {
		// The form sends null for a field left empty, and the input item has fields that are not meant for 1C.
		if (value === null || value === undefined || value === '') continue;
		const table = t.sections.has(name);
		const field = table ? name : fieldFor(t.fields, name);
		if (auto && (field === undefined || (!table && !writable(t, field)))) continue;
		data[name] = table && typeof value === 'string' ? parseJson(value) : value;
	}
	return data;
}

/** Checks every name against the metadata and gives the values the form 1C takes. */
async function prepare(ctx: ActionContext, t: Target, data: Row): Promise<Row> {
	const refused = new Set<string>();
	for (const [name, value] of Object.entries(data)) {
		const rowFields = t.sections.get(name);
		const field = fieldFor(t.fields, name);
		if (rowFields === undefined) {
			if (field === undefined || !writable(t, field) || (field !== name && field in data)) {
				refused.add(name);
			}
		} else if (Array.isArray(value)) {
			for (const cell of value.flatMap((row) => (isRow(row) ? Object.keys(row) : []))) {
				if (fieldFor(rowFields, cell) === undefined && cell !== 'Ref_Key') {
					refused.add(`${name}.${cell}`);
				}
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
		if (rowFields) {
			body[name] = await tableRows(ctx, t, name, rowFields, value);
			continue;
		}
		const field = fieldFor(t.fields, name) as string;
		const type = t.fields.get(field) as string;
		body[field] = await valueOf(ctx, t.set, field, type, value, name);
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

function sourceKey(ctx: ActionContext, value: string): string {
	if (value.trim() === '') {
		throw invalid(
			'Enter an Idempotency Key: a stable ID from the source, such as the order number, so that a re-run does not create the record twice.',
		);
	}
	assertCleanText(value, MAX_KEY_LENGTH);
	return value;
}

async function create(ctx: ActionContext): Promise<INodeExecutionData[]> {
	const idempotencyKey = sourceKey(ctx, readText(ctx, 'idempotencyKey', 'Idempotency Key'));
	const t = await target(ctx);
	const post = param(ctx, 'postDocument', false) === true;
	if (post && t.kind !== 'document') throw notDocument(t.set);
	const data = await prepare(ctx, t, givenData(ctx, t));
	if (t.kind === 'document' && (data.Date ?? EMPTY_DATE) === EMPTY_DATE) {
		if (!isSimple(ctx)) {
			throw invalid(
				'Data needs a Date for a new document, such as 2026-11-24T10:15:00: 1C does not date a document itself.',
			);
		}
		data.Date = nowLocal(ctx.timeZone);
	}
	const key = uuidFromKey(`${t.set}\n${idempotencyKey}`);
	const json = await createOnce(ctx, t, key, data);
	if (!post) return [{ json }];
	return [{ json: { ...json, ...(await postSaved(ctx, t, key)) } }];
}

async function createOnce(
	ctx: ActionContext,
	t: Target,
	key: string,
	data: Row,
): Promise<IDataObject> {
	const path = keyPath(t.set, key);
	const existing = await findRow(ctx, path);
	if (existing) return { ...output(existing, t, ctx.toolMode), _replayed: true };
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
			? await findRow(ctx, path).catch(() => undefined)
			: undefined;
	if (recovered === undefined) throw sent.error;
	return { ...written(ctx, t, key, data, recovered), _replayed: true };
}

/** Posts a document this run has just saved. A failure must say that the document stays in 1C, unposted. */
async function postSaved(ctx: ActionContext, t: Target, key: string): Promise<IDataObject> {
	const { Posted, DataVersion } = await setPosted(ctx, t, key, true).catch((error: unknown) => {
		if (error instanceof OneCError) {
			error.message = `${error.message} The document is saved in 1C but not posted.`;
		}
		throw error;
	});
	return DataVersion === undefined ? { Posted } : { Posted, DataVersion };
}

async function update(ctx: ActionContext): Promise<INodeExecutionData[]> {
	const key = readKey(ctx);
	const expected = readText(ctx, 'expectedDataVersion', 'Expected Data Version').trim();
	const t = await target(ctx);
	const data = await prepare(ctx, t, givenData(ctx, t));
	const path = keyPath(t.set, key);
	const current = await readFields(ctx, t, path, ['DataVersion', 'Posted']);
	if (expected !== '' && current.DataVersion !== expected) throw oneCError('CONFLICT');
	const repost = current.Posted === true && param(ctx, 'repost', false) === true;
	if (current.Posted === true && !repost) {
		throw oneCError('CONFIGURATION', {
			message: isSimple(ctx)
				? 'The document is posted. Turn on the option Post Again to unpost it, change it and post it again.'
				: 'The document is posted. Unpost it, update, then post again.',
		});
	}
	let version = current.DataVersion;
	if (repost) {
		await setPosted(ctx, t, key, false);
		version = (await readFields(ctx, t, path, ['DataVersion'])).DataVersion;
	}
	const change = odataRequest(ctx.client, {
		method: 'PATCH',
		path,
		body: data,
		kind: 'data',
		ifMatch: typeof version === 'string' ? version : undefined,
	});
	const response = await change.catch(async (error: unknown) => {
		// The change did not go in, so the document goes back to posted, as it was.
		const restored =
			!repost ||
			(await setPosted(ctx, t, key, true).then(
				() => true,
				() => false,
			));
		if (!restored && error instanceof OneCError) {
			error.message = `${error.message} The document is now unposted in 1C. Post it again.`;
		}
		throw error;
	});
	const json = written(ctx, t, key, data, response.json);
	return [{ json: repost ? { ...json, ...(await postSaved(ctx, t, key)) } : json }];
}

/** Saves the records of one item in one 1C transaction, through the extension. */
async function saveTogether(ctx: ActionContext): Promise<INodeExecutionData[]> {
	const raw = param(ctx, 'records', '[]');
	const records = typeof raw === 'string' ? parseJson(raw) : raw;
	if (!Array.isArray(records) || records.length === 0 || !records.every(isRow)) {
		throw invalid(
			'Records must be a list of objects, such as [{"object": "Catalog_…", "sourceId": "shop-1", "data": {}}].',
		);
	}
	if (records.length > MAX_TOGETHER) {
		throw invalid(`One transaction takes at most ${MAX_TOGETHER} records.`);
	}
	const checkOnly = param(ctx, 'checkOnly', false) === true;
	const items: Row[] = [];
	for (const [index, record] of records.entries()) {
		const place = `Record ${index + 1}`;
		const t = await target(ctx, record.object);
		const data = record.data ?? {};
		if (!isRow(data)) throw invalid(`${place}: data must be an object with field values.`);
		const { Ref_Key: key, sourceId, post } = record;
		if ((key === undefined) === (sourceId === undefined)) {
			throw invalid(
				`${place}: give either sourceId, to create the record once, or Ref_Key, to change an existing one.`,
			);
		}
		items.push({
			type: t.set,
			mode: key === undefined ? 'create' : 'update',
			id:
				key === undefined
					? uuidFromKey(`${t.set}\n${sourceKey(ctx, String(sourceId))}`)
					: guidOf(key),
			data: await prepare(ctx, t, data),
			...(typeof post === 'boolean' ? { post } : {}),
			checkRequired: param(ctx, 'checkRequired', true) !== false,
		});
	}
	const answer = await extensionRequest(ctx.client, 'POST', 'batch', {
		body: { dryRun: checkOnly, items },
	});
	const saved = Array.isArray(answer.items) ? answer.items.filter(isRow) : [];
	return saved.map((json) => ({ json: { ...json, saved: answer.saved === true } as IDataObject }));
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
	const response = await odataRequest(ctx.client, { method: 'PATCH', path, body, kind: 'data' });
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
	return [{ json: await setPosted(ctx, t, key, posting, operational === 'true') }];
}

async function setPosted(
	ctx: ActionContext,
	t: Target,
	key: string,
	posting: boolean,
	operational = false,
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
	const current = await readFields(ctx, t, path, ['Posted', 'DeletionMark']);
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
	});
	const after = await readFields(ctx, t, path, ['Posted', 'DeletionMark', 'DataVersion']);
	if (after.Posted !== posting) {
		throw oneCError('REFUSED_BY_1C', {
			message: posting ? '1C did not post the document.' : '1C did not unpost the document.',
		});
	}
	return output(after, t, ctx.toolMode);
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
		case 'saveTogether':
			return await saveTogether(ctx);
		default:
			throw invalid('Unknown record operation.');
	}
};
