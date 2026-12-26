import type { IExecuteFunctions, INodeExecutionData } from 'n8n-workflow';
import type { AddedField, ObjectInfo } from '../../shared/describe';
import { LIBRARY_TABLES } from '../../shared/describe';
import { invalid, isRow, parseJson } from '../../shared/odata/errors';
import { fromLink } from '../../shared/odata/links';
import {
	EMPTY_GUID,
	isGuid,
	nowLocal,
	periodMoment,
	periodTime,
} from '../../shared/odata/literals';
import { NAME_SUFFIX } from '../../shared/odata/names';
import type { ActionContext, ActionRunner } from '../../shared/types';
import type { Row } from '../actions/common';
import { readRows, textOf } from '../actions/common';

export type Operation = (ctx: ActionContext) => Promise<INodeExecutionData[]>;

/** A field of the form: Options first, then the form itself. Unwraps n8n's picker. */
export function field(ctx: ActionContext, name: string, fallback: unknown = ''): unknown {
	const options = ctx.fn.getNodeParameter('options', ctx.itemIndex, {});
	const own = isRow(options) ? options[name] : undefined;
	return picked(own ?? ctx.fn.getNodeParameter(name, ctx.itemIndex, null) ?? fallback);
}

export function picked(value: unknown): unknown {
	return isRow(value) && '__rl' in value ? value.value : value;
}

export const isExpression = (raw: unknown): raw is string =>
	typeof raw === 'string' && raw.startsWith('=');

const PARTS = /\{\{[^]*?\}\}/g;

/**
 * An ID or a value to match on that is put together from expressions. A part of an ID that gives nothing makes it the
 * same for every record, and all but the first would be lost. A value to match on would find, and change, another record.
 */
export function refuseGap(ctx: ActionContext, raw: unknown, label: string, result: string): void {
	if (!isExpression(raw)) return;
	for (const [part] of raw.matchAll(PARTS)) {
		const value: unknown = ctx.fn.evaluateExpression(part, ctx.itemIndex);
		if (textOf(value) !== '' && !Number.isNaN(value)) continue;
		const shown = part.length > 200 ? `${part.slice(0, 200)}…` : part;
		const wayOut =
			result === UNCLEAR ? ' If this part may be missing, write the whole text as one {{ }}.' : '';
		throw invalid(
			`${label}: ${shown} gave nothing, so ${result}. Check that the input has this value.${wayOut}`,
		);
	}
}

export const SAME_ID = 'every record would get the same ID';
const UNCLEAR = 'the node cannot tell which record is meant';

/** A text in typed JSON: its name, and what is in the quotes. */
const JSON_TEXT = /"([^"{}]+)"\s*:\s*"((?:\{\{[^]*?\}\}|\\.|[^"\\])*)"/g;

/** The same for a Source ID, or for values to match on, that stand in typed JSON. */
export function refuseGapsIn(ctx: ActionContext, typed: unknown, names: string[]): void {
	if (!isExpression(typed)) return;
	const wanted = new Set(names.map(bareOf));
	for (const [, name, text] of typed.matchAll(JSON_TEXT)) {
		if (!wanted.has(bareOf(name))) continue;
		if (name === 'sourceId') refuseGap(ctx, `=${text}`, 'Source ID', SAME_ID);
		else refuseGap(ctx, `=${text}`, name, UNCLEAR);
	}
}

/** A parameter as it is typed in the node, with its expressions; those in Options go first. */
export function typedField(ctx: ActionContext, name: string): unknown {
	const { parameters } = ctx.fn.getNode();
	const options: unknown = parameters.options;
	return (isRow(options) ? options[name] : undefined) ?? parameters[name];
}

/** The chosen period as naive date-times of 1C, the end to its last second. */
export function periodOf(ctx: ActionContext): { start?: string; end?: string } {
	const period = textOf(field(ctx, 'period'));
	if (period === '') return {};
	const bound = (name: 'start' | 'end', value: unknown) => {
		const text = textOf(periodTime(value, ctx.timeZone));
		return text === '' ? {} : { [name]: periodMoment(text, name) };
	};
	if (period === 'custom') {
		const given: { start?: string; end?: string } = {
			...bound('start', field(ctx, 'start')),
			...bound('end', field(ctx, 'end')),
		};
		if (given.start && given.end && given.start > given.end) {
			throw invalid('The period ends before it starts. Check Start and End.');
		}
		return given;
	}
	const [y, month, d] = nowLocal(ctx.timeZone).slice(0, 10).split('-').map(Number);
	const m = month - 1;
	const monday = d - ((new Date(Date.UTC(y, m, d)).getUTCDay() + 6) % 7);
	const day = (inMonth: number, n: number) =>
		new Date(Date.UTC(y, inMonth, n)).toISOString().slice(0, 10);
	const days = new Map([
		['today', [day(m, d), day(m, d)]],
		['yesterday', [day(m, d - 1), day(m, d - 1)]],
		['thisWeek', [day(m, monday), day(m, monday + 6)]],
		['lastWeek', [day(m, monday - 7), day(m, monday - 1)]],
		['thisMonth', [day(m, 1), day(m + 1, 0)]],
		['lastMonth', [day(m - 1, 1), day(m, 0)]],
		['thisYear', [day(0, 1), day(11, 31)]],
	]);
	const found = days.get(period);
	if (found === undefined) {
		throw invalid(`Period must be one of ${[...days.keys()].join(', ')} or custom.`);
	}
	return { ...bound('start', found[0]), ...bound('end', found[1]) };
}

const QUOTED = '(?:"[^"]*"|\'[^\']*\'|`[^`]*`)';
const NAME = String.raw`[\p{L}_$][\p{L}\p{N}_$]*`;
const NUMBER = String.raw`\s*(?:\?\.\s*)?\[\s*\d+\s*\]`;
const PATH = String.raw`(?:\$json|\$input|\$\(\s*${QUOTED}\s*\)|\$node\s*\[\s*${QUOTED}\s*\]|\$node(?=\s*\.))(?:\s*\??\.\s*${NAME}(?:\(\s*\))?|\s*(?:\?\.\s*)?\[\s*${QUOTED}\s*\]|${NUMBER})*`;
/** A list in an expression, up to the number in brackets after it, such as $json.items[0]. */
const ROW_OF = new RegExp(`(${PATH})${NUMBER}`, 'gu');
/** A number in brackets after anything else than a comma or a bracket that opens a list. */
const ANY_ROW = new RegExp(String.raw`[^\s,([{:?]${NUMBER}`, 'u');
/** A piece of a text, such as .split("-")[1] or .match(/\d+/)[0]: it says nothing about rows. */
const PIECE = new RegExp(
	String.raw`\.\s*(?:split|match)\s*\((?:${QUOTED}|/(?:\\.|\[(?:\\.|[^\]\\])*\]|[^/\\[])+/\w*|\((?:${QUOTED}|[^()"'\x60])*\)|[^()"'\x60/])*\)${NUMBER}`,
	'gu',
);
const OUTER = new RegExp(`^(.*?)${NUMBER}`, 'su');
/** An expression that is one dragged field and nothing else. */
const DRAGGED = new RegExp(String.raw`^=\s*\{\{\s*${PATH}\s*\}\}\s*$`, 'u');

/** What a column of a table gives: a value for each row, or one for all of them. */
interface Column {
	cells: unknown;
	/** It is an expression, or a column of the input, so nothing in it means that the input lacks something. */
	isExpression: boolean;
	/** The list that its rows come from is not in the input, and the expression has no other value. */
	isLost?: boolean;
}

/**
 * The value of a table column for each row. A builder drags the field in from the first row of the input, and
 * [0] then stands for every row. A list stays a list, and any other value is the same in each row.
 */
function columnValues(
	fn: IExecuteFunctions,
	raw: unknown,
	evaluated: unknown,
	item: number,
	label: string,
): Column {
	if (!isExpression(raw)) return { cells: evaluated, isExpression: false };
	const column = eachRow(fn, raw, evaluated, item, label);
	const { cells } = column;
	const whole = DRAGGED.test(raw)
		? (Array.isArray(cells) ? cells : [cells]).find(isRow)
		: undefined;
	if (whole !== undefined) {
		const inside = Object.keys(whole).find((key) => typeof whole[key] !== 'object');
		throw invalid(
			`${label} got a whole row. Drag the field inside the first row${inside ? `, such as ${inside}` : ''}.`,
		);
	}
	return column;
}

function eachRow(
	fn: IExecuteFunctions,
	raw: string,
	evaluated: unknown,
	item: number,
	label: string,
): Column {
	const same: Column = { cells: evaluated, isExpression: true };
	const lists = [...new Set([...raw.matchAll(ROW_OF)].map((match) => match[1]))];
	if (lists.length === 0) {
		const code = [...raw.matchAll(PARTS)].join('\n').replace(PIECE, '');
		if (Array.isArray(evaluated) || !ANY_ROW.test(code)) return same;
		// Otherwise the document would get one row in place of many, without a word.
		throw invalid(
			`${label}: the node cannot tell which list the number in [ ] belongs to. Write the path of the list before it, such as {{ $json.items[0].sku }}: [0] then stands for each row. For one value in every row write .first() in its place, or take the value out in an Edit Fields node before.`,
		);
	}
	if (lists.length > 1) {
		throw invalid(`${label} takes rows from two lists: ${lists.join(' and ')}. Use one of them.`);
	}
	const [list] = lists;
	// A list inside a row: [0] can stand for the rows of either.
	const outer = OUTER.exec(list)?.[1];
	if (outer !== undefined) {
		throw invalid(
			`${label} takes rows from two lists: ${outer} and ${list}. Use one of them: write .first() in place of [0] after the other.`,
		);
	}
	// evaluateExpression puts the = in front itself. With a second one it answers a text such as "=2".
	const length = fn.evaluateExpression(
		`{{ Array.isArray(${list}) ? ${list}.length : typeof ${list} }}`,
		item,
	);
	// [0] of a text is its first letter.
	if (length === 'string' && !isEmpty(evaluated)) return same;
	if (typeof length !== 'number') return { ...same, isLost: isEmpty(evaluated) };
	// Only the builder's own expression is evaluated again, never input data.
	const cells = Array.from({ length }, (_, n) =>
		fn.evaluateExpression(raw.slice(1).replace(ROW_OF, `$1[${n}]`), item),
	);
	return { ...same, cells };
}

/**
 * The rows of Filters. `fixed` marks a value typed in the node; an expression may carry text from a model. One that
 * gives nothing must not find the records without a value.
 */
export function filterForm(ctx: ActionContext): Row[] {
	const stored: unknown = ctx.fn.getNode().parameters.filters;
	const raw: unknown[] = isRow(stored) && Array.isArray(stored.conditions) ? stored.conditions : [];
	return readRows(ctx, 'filters', 'conditions', 'Filters').map((row, i) => {
		const typed = raw[i];
		const value = isRow(typed) ? typed.value : undefined;
		const fixed = typeof value === 'string' && !value.startsWith('=');
		const name = textOf(picked(row.field));
		const needsValue = name !== '' && row.operator !== 'empty' && row.operator !== 'notEmpty';
		if (needsValue && ['', EMPTY_GUID].includes(textOf(row.value))) {
			throw invalid(
				ctx.toolMode
					? `${name}: a value is required.`
					: `${name}: the value is empty. To find records without one choose Is Empty.`,
			);
		}
		return { ...row, field: name, fixed };
	});
}

/** A record for the extension, which finds it without OData: its key, or its number, code or name as given. */
export function idFor(set: string, value: unknown, label: string): string {
	const text = textOf(value);
	if (text === '' || text === EMPTY_GUID) {
		throw invalid(`${label} is empty. Give a key, a number, a code or a name.`);
	}
	const link = fromLink(text);
	if (link !== undefined && link.set !== set) {
		throw invalid(`${label}: this is a record of ${link.set}, and ${set} is expected.`);
	}
	return link?.key ?? (isGuid(text) ? text.toLowerCase() : text);
}

const isEmpty = (value: unknown) => value === undefined || value === null || value === '';

export interface FormData {
	data: Row;
	/** The fields to match on. */
	match: string[];
	sourceId?: unknown;
	/** Values of contacts and of fields the firm has added, by their key. */
	added: Record<string, unknown>;
	/** How many rows each table got. */
	rows: Record<string, number>;
	/** Fields of the record whose expression gave nothing, or that are empty in the input of Map Automatically. */
	blank: Set<string>;
	/**
	 * Tables without rows, and why: the input lacks the list of their expressions, or has it without rows. With Map
	 * Automatically the item itself has no rows for them.
	 */
	rowless: Map<string, 'lost' | 'empty' | 'mapped'>;
	/** By table and column, the numbers of the rows in which an expression gave nothing, or the input has nothing. */
	holes: Map<string, Map<string, number[]>>;
	/** Map Automatically: the values are the fields of the input item. */
	automatic: boolean;
	/** What the item lacks: fields of the form, and columns of the tables that have rows. */
	missing: Set<string>;
	/** Fields of the item that the form does not know, and titles of fields that the item has by their inner name too. */
	unused: string[];
	twice: string[];
	/** Titles of 1C's own code or number, which the sheet of a supplier has for its own. */
	codes: string[];
}

/** The Fields form with More Fields (JSON), which wins: fields of the record, and tables put together from columns. */
export function formData(ctx: ActionContext, parameter: string): FormData {
	const { fn, itemIndex } = ctx;
	const form: unknown = fn.getNodeParameter(parameter, itemIndex, {});
	if (!isRow(form)) throw invalid('Fields must be filled in the form.');
	const { parameters } = fn.getNode();
	const stored: unknown = parameters[parameter];
	const automatic = form.mappingMode === 'autoMapInputData';
	const raw = !automatic && isRow(stored) && isRow(stored.value) ? stored.value : {};
	const schema = new Map(
		(Array.isArray(form.schema) ? form.schema.filter(isRow) : []).map((entry) => [entry.id, entry]),
	);
	const match = Array.isArray(form.matchingColumns) ? form.matchingColumns.map(String) : [];
	const input = automatic ? fromInput(fn.getInputData()[itemIndex].json, schema, match) : undefined;
	const values = input?.values ?? (isRow(form.value) ? form.value : {});
	const result: FormData = {
		data: {},
		match,
		added: {},
		rows: {},
		blank: new Set(),
		rowless: new Map(),
		holes: new Map(),
		automatic,
		missing: new Set(),
		unused: input ? unusedOf(ctx, parameter, input.unknown) : [],
		twice: input?.twice ?? [],
		// An update is often told by the code which record to change.
		codes: input?.codes.filter((name) => !textOf(picked(parameters.record)).includes(name)) ?? [],
	};
	const tables = new Map<string, Map<string, Column>>();
	for (const [name, value] of Object.entries(values)) {
		// The editor keeps a value, such as No, also for a field that is not on the form.
		if (!automatic && schema.get(name)?.removed === true) continue;
		const [table, column] = name.split('.');
		if (name === 'sourceId') refuseGap(ctx, raw[name], 'Source ID', SAME_ID);
		else if (result.match.includes(name)) {
			refuseGap(ctx, raw[name], titleIn(schema, name) || name, UNCLEAR);
		}
		if (name.startsWith('added:')) {
			if (!isEmpty(value)) result.added[name.slice('added:'.length)] = value;
		} else if (name === 'sourceId') {
			if (!isEmpty(value)) result.sourceId = value;
		} else if (column === undefined) {
			if (!isEmpty(value)) result.data[name] = value;
			if (textOf(value) === '' && (automatic || isExpression(raw[name]))) {
				result.blank.add(bareOf(name));
			}
		} else {
			const label = labelOf(schema, name).join('.');
			const cells = automatic
				? { cells: value, isExpression: true }
				: columnValues(fn, raw[name], value, itemIndex, label);
			const columns = tables.get(table) ?? new Map<string, Column>();
			tables.set(table, columns.set(column, cells));
		}
	}
	for (const [table, columns] of tables) {
		const all = [...columns.values()];
		const hasList = all.some(({ cells }) => Array.isArray(cells));
		// Without its list a fixed value beside it, such as a warehouse, would make a row of its own.
		const isLost = !hasList && all.some((column) => column.isLost);
		const lines = isLost ? undefined : linesOf(table, columns, schema);
		if (lines === undefined) {
			if (automatic || !all.some((column) => column.isExpression)) continue;
			result.rowless.set(table, 'lost');
			result.rows[table] = 0;
			continue;
		}
		result.data[table] = lines;
		result.rows[table] = lines.length;
		if (lines.length === 0) result.rowless.set(table, 'empty');
		const holes = new Map<string, number[]>();
		for (const [column, { cells, isExpression: isDynamic }] of columns) {
			const empty = lines.flatMap((_, n) => (isEmpty(cellOf(cells, n)) ? [n + 1] : []));
			if (isDynamic && empty.length > 0) holes.set(bareOf(column), empty);
		}
		if (holes.size > 0) result.holes.set(table, holes);
	}
	if (automatic) {
		const given = new Set(Object.keys(values).map(bareOf));
		for (const id of [...schema.keys()].map(String)) {
			const [table, column] = id.split('.');
			if (column !== undefined && !result.rows[table]) result.rowless.set(table, 'mapped');
			else if (!given.has(id)) result.missing.add(id);
		}
	}
	refuseGapsIn(ctx, typedField(ctx, 'data'), result.match);
	for (const [name, value] of Object.entries(moreFields(ctx))) {
		const bare = bareOf(name);
		delete result.data[bare];
		delete result.data[`${bare}_Key`];
		result.data[name] = value;
		result.blank.delete(bare);
		result.rowless.delete(name);
		result.holes.delete(name);
		for (const id of result.missing) {
			if (id === bare || id.startsWith(`${name}.`)) result.missing.delete(id);
		}
		if (Array.isArray(value)) result.rows[name] = value.length;
	}
	return result;
}

function moreFields(ctx: ActionContext): Row {
	const given = field(ctx, 'data');
	const data = typeof given === 'string' ? (given.trim() === '' ? {} : parseJson(given)) : given;
	if (isRow(data)) return data;
	throw invalid(
		'More Fields (JSON) must be a JSON object, such as {"Description": "Chair"}. Check quotes and commas.',
	);
}

const bareOf = (name: string) => name.replace(/_Key$/, '');

/**
 * What the node's own answers have beside the fields of the form, and the number that n8n's Google Sheets node gives
 * each row.
 */
const OWN = new Set([
	...LIBRARY_TABLES,
	'Ref_Key',
	'DataVersion',
	'LineNumber',
	'Posted',
	'DeletionMark',
	'IsFolder',
	'Predefined',
	'PredefinedDataName',
	'Contacts',
	'AddedFields',
	'row_number',
]);

/** What the names in the input mean: the inner name of a field, else the title that the form shows for it. */
function understood(names: string[], titles: Map<string, string>) {
	const plain = (title: string) => titleOnly(title).trim().toLowerCase();
	const byTitle = new Map<string, string[]>();
	for (const [id, title] of titles) {
		byTitle.set(plain(title), [...(byTitle.get(plain(title)) ?? []), id]);
	}
	const innerOf = (name: string) => [name, bareOf(name)].find((id) => titles.has(id));
	const ids = new Map(names.filter(innerOf).map((name) => [name, name]));
	const taken = new Set([...ids.keys()].map(innerOf));
	const all = new Set(names);
	const unknown: string[] = [];
	const twice: string[] = [];
	for (const name of names) {
		const link = name.replace(/_(?:Name|Type)$/, '');
		const isBeside = link !== name && (all.has(link) || all.has(`${link}_Key`));
		if (ids.has(name) || name.startsWith('_') || OWN.has(name) || isBeside) continue;
		const [id, ...others] = byTitle.get(plain(name)) ?? [];
		if (id === undefined || others.length > 0) unknown.push(name);
		else if (taken.has(id)) twice.push(name);
		else {
			taken.add(id);
			ids.set(name, id);
		}
	}
	return { ids, unknown, twice };
}

/** The title of the code that 1C gives itself. One with a title of its own, such as Bank code, is a field like others. */
const OWN_CODE = /^(?:код|номер|code|number|cod|număr)$/i;

/** What an input item has for the form, by its names; a table as a list for each column. */
function fromInput(json: Row, schema: Map<unknown, Row>, match: string[]) {
	const titles = new Map<string, string>();
	const tables = new Map<string, Map<string, string>>();
	for (const id of [...schema.keys()].map(String)) {
		titles.set(id, titleIn(schema, id));
		const [table, column] = id.split('.');
		if (column === undefined) continue;
		const [title, own] = labelOf(schema, id);
		titles.set(table, title);
		tables.set(table, (tables.get(table) ?? new Map<string, string>()).set(column, own));
	}
	const { ids, unknown, twice } = understood(Object.keys(json), titles);
	const isOwnCode = ([name, id]: [string, string]) =>
		['Code', 'Number'].includes(id) &&
		OWN_CODE.test(titles.get(id) ?? '') &&
		!(name === id || match.includes(id) || isStarred(schema, id));
	const own = [...ids].filter(isOwnCode).map(([name]) => name);
	for (const name of own) ids.delete(name);
	const codes = own.filter((name) => !isEmpty(json[name]));
	const values: Row = {};
	for (const [name, id] of ids) {
		const value = json[name];
		const columns = tables.get(id);
		if (columns === undefined || !Array.isArray(value) || !value.every(isRow)) {
			values[id] = value;
			continue;
		}
		const cells = understood([...new Set(value.flatMap((row) => Object.keys(row)))], columns);
		if (cells.unknown.length > 0)
			throw unknownColumns(titles.get(id) ?? id, cells.unknown, columns);
		twice.push(...cells.twice.map((column) => `${name}.${column}`));
		// Rows in which nothing is known are rows all the same.
		if (cells.ids.size === 0) cells.ids.set('', [...columns.keys()][0]);
		for (const [column, own] of cells.ids) {
			values[`${id}.${own}`] = value.map((row) => row[column]);
		}
	}
	if (Object.keys(values).length === 0) {
		const hint =
			codes.length > 0
				? ` If you mean 1C's own code, rename ${codes[0]} to Code, or to Number in a document.`
				: '';
		throw invalid(`The input item has no field of this form, so there is nothing to write.${hint}`);
	}
	return { values, unknown, twice, codes };
}

/** The titles that share the most pairs of letters with the names come first. */
function unknownColumns(table: string, names: string[], columns: Map<string, string>): Error {
	const pairs = (text: string) =>
		[...text.toLowerCase()].map((letter, i, all) => letter + (all[i + 1] ?? ''));
	const wanted = new Set(names.flatMap(pairs));
	const likeness = (title: string) =>
		pairs(title).filter((pair) => wanted.has(pair)).length / title.length;
	const nearest = [...columns.values()].sort((a, b) => likeness(b) - likeness(a)).slice(0, 6);
	return invalid(
		`${table} has no column ${names.slice(0, 6).join(' or ')} in 1C. The nearest are ${nearest.join(', ')}. Rename it in the input, or take it out.`,
	);
}

/** Without the fields of the item that other parameters use, such as the order number in the Source ID. */
function unusedOf(ctx: ActionContext, parameter: string, names: string[]): string[] {
	const wordsOf = (text: string) => text.split(/[^\p{L}\p{N}_]+/u).filter(Boolean);
	const others = JSON.stringify({ ...ctx.fn.getNode().parameters, [parameter]: null });
	const used = new Set(wordsOf((others.match(PARTS) ?? []).join(' ')));
	return names.filter((name) => !wordsOf(name).every((word) => used.has(word)));
}

const titleOnly = (title: string) => title.replace(/ \*(?=$| \()| \(name or code\)/g, '');

const titleIn = (schema: Map<unknown, Row>, id: string) =>
	titleOnly(textOf(schema.get(id)?.displayName));

const isStarred = (schema: Map<unknown, Row>, id: string) =>
	textOf(schema.get(id)?.displayName).endsWith(' *');

/** The names of a table and its column as the form shows them. */
function labelOf(schema: Map<unknown, Row>, id: string): string[] {
	const parts = titleIn(schema, id).split(' › ');
	return parts.length === 2 ? parts : id.split('.');
}

const cellOf = (cells: unknown, row: number): unknown =>
	Array.isArray(cells) ? cells[row] : cells;

/** The rows of a table from its columns; undefined when no column has a value. */
function linesOf(
	table: string,
	columns: Map<string, Column>,
	schema: Map<unknown, Row>,
): Row[] | undefined {
	const filled = [...columns]
		.map(([column, { cells }]): [string, unknown] => [column, cells])
		.filter(([, cells]) => !isEmpty(cells));
	if (filled.length === 0) return undefined;
	const lists = filled.filter((entry): entry is [string, unknown[]] => Array.isArray(entry[1]));
	const length = lists.length > 0 ? lists[0][1].length : 1;
	const other = lists.find(([, cells]) => cells.length !== length);
	if (other !== undefined) {
		const [title, first] = labelOf(schema, `${table}.${lists[0][0]}`);
		const [, second] = labelOf(schema, `${table}.${other[0]}`);
		const has = (n: number) => `has ${n} ${n === 1 ? 'row' : 'rows'}`;
		throw invalid(
			`${title}: ${first} ${has(length)} and ${second} has ${other[1].length}. [0] stands for each row here; to use one value in every row write .first() in its place.`,
		);
	}
	return Array.from({ length }, (_, n) =>
		Object.fromEntries(
			filled
				.map(([column, cells]) => [column, cellOf(cells, n)])
				.filter(([, cell]) => !isEmpty(cell)),
		),
	);
}

const NOISE = new Set(['DataVersion', 'LineNumber']);

/** Without what says nothing: empty texts, dates and keys, and the kind beside a link. Zero and No stay. */
function compact(row: Row): Row {
	return Object.fromEntries(
		Object.entries(row).filter(
			([name, value]) =>
				!isEmpty(value) &&
				!NOISE.has(name) &&
				!(name.endsWith('_Type') && name.slice(0, -'_Type'.length) in row),
		),
	);
}

/** Contacts and added fields as plain names and values, tables without the key of their record, no empty values. */
export function simplify(row: Row, info: Pick<ObjectInfo, 'added'>): Row {
	const result: Row = {};
	for (const [name, value] of Object.entries(compact(row))) {
		if (!Array.isArray(value)) {
			result[name] = value;
			continue;
		}
		const known = info.added.filter((entry) => entry.in === name);
		if (known.length > 0) {
			const place = known[0].contact ? 'Contacts' : 'AddedFields';
			const values = addedValues(value.filter(isRow), known);
			if (Object.keys(values).length > 0) result[place] = values;
			continue;
		}
		result[name] = value.map((line: unknown) => {
			if (!isRow(line)) return line;
			const cells = compact(line);
			delete cells.Ref_Key;
			return cells;
		});
	}
	return result;
}

function addedValues(rows: Row[], known: AddedField[]): Row {
	const values: Row = {};
	for (const row of rows) {
		const { by, value: at } = known[0];
		const key = row[`${by}_Key`];
		const title = textOf(known.find((entry) => entry.key === key)?.title ?? row[by + NAME_SUFFIX]);
		const value = typed(row, at);
		if (isEmpty(value) || title === '') continue;
		// A record can have two phones of one kind.
		values[title] = title in values ? `${String(values[title])}, ${String(value)}` : value;
	}
	return values;
}

/** 1C gives a value of a field with several types as a text, with its type beside it. */
function typed(row: Row, name: string): unknown {
	const value = row[name];
	const type = textOf(row[`${name}_Type`]);
	if (type.startsWith('StandardODATA.')) return row[name + NAME_SUFFIX] ?? value;
	if (type === 'Edm.Double' && !isEmpty(value)) return Number(value);
	return type === 'Edm.Boolean' ? value === 'true' || value === true : value;
}

/**
 * Runs a runner of versions 1 and 2 with these parameters. `raw` holds the same as typed, for the checks that must
 * know an expression from a fixed value.
 */
export async function runOld(
	ctx: ActionContext,
	runner: ActionRunner,
	operation: string,
	values: Row,
	raw: Row = values,
): Promise<INodeExecutionData[]> {
	const node = { ...ctx.fn.getNode(), parameters: raw };
	const fn = Object.create(ctx.fn, {
		getNodeParameter: {
			value: (name: string, _item: number, fallback?: unknown) => values[name] ?? fallback,
		},
		getNode: { value: () => node },
	}) as IExecuteFunctions;
	return await runner({ ...ctx, fn }, operation);
}
