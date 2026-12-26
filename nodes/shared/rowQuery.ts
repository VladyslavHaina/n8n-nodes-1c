import { MAX_LIMIT } from './constants';
import { EXTENSION_DOCS, extensionRequest, rowsOf } from './extension';
import { invalid, OneCError, oneCError } from './odata/errors';
import { buildFilter, NOT_EMPTY } from './odata/filter';
import { booleanLiteral, localTime, normalizeDateTime, NUMERIC_TYPES } from './odata/literals';
import { fieldTypes } from './odata/metadata';
import type { FieldPath } from './odata/path';
import { fieldPath } from './odata/path';
import { assertName, likePattern, searchPatterns } from './odata/url';
import type { ActionContext, FilterRow, ODataModel } from './types';

export interface RowQuery {
	combine: 'and' | 'or';
	search?: { text: string; fields: string[] };
	sort: Array<{ path: FieldPath; direction: 'asc' | 'desc' }>;
	includeDeleted: boolean;
	includeFolders: boolean;
	limit: number;
	skip: number;
}

const COMPARISONS: Record<string, string> = {
	eq: '=',
	ne: '<>',
	gt: '>',
	ge: '>=',
	lt: '<',
	le: '<=',
};

/** Document_Заказ as the query language names it: Document.Заказ. */
const tableOf = (set: string) => set.replace('_', '.');

/** A path of OData, such as cast(Основание,'Document_Заказ')/Number, as a field of the query. */
function column(alias: string, odata: string): string {
	const [, inner, kind, rest] = /^cast\((.+),'([^']+)'\)(.*)$/.exec(odata) ?? [];
	const start =
		inner === undefined ? `${alias}.` : `CAST(${column(alias, inner)} AS ${tableOf(kind)})`;
	return start + (rest ?? odata).replace(/\//g, '.').replace(/_Key$/, '');
}

/** Adds a parameter of the query and gives its place in the text. */
type Add = (type: string, value: unknown) => string;

/** One condition. Its names are checked by fieldPath, and its value by buildFilter; it goes in as a parameter. */
function test(
	ctx: ActionContext,
	alias: string,
	path: FieldPath,
	row: FilterRow,
	add: Add,
): string {
	const { operator, value, type = path.type } = row;
	const field = column(alias, path.odata);
	const compare = COMPARISONS[operator];
	const like = (pattern: string) => `${field} LIKE ${add('text', pattern)}`;
	if (path.mixed && type === 'Edm.String') return `${field} ${compare} UNDEFINED`;
	if (type.startsWith('Enum_')) {
		const values = (Array.isArray(value) ? value : [value]) as string[];
		[type, ...values].forEach(assertName);
		const list = values.map((one) => `VALUE(${tableOf(type)}.${one})`).join(', ');
		return `${field} ${operator === 'eq' ? '' : 'NOT '}IN (${list})`;
	}
	if (type === 'Edm.String') {
		if (operator === 'contains' || operator === 'startsWith') {
			const text = String(value);
			return like(
				likePattern(text, { mode: operator, ignoreDiacritics: false, toolMode: ctx.toolMode }),
			);
		}
		if (value === '') return `${operator === 'eq' ? 'NOT ' : ''}${like(NOT_EMPTY)}`;
		return `${field} ${compare} ${add('text', String(value))}`;
	}
	if (type === 'Edm.DateTime') {
		const at = (one: unknown) =>
			add('date', normalizeDateTime(localTime(one, ctx.timeZone) as string));
		if (row.until === undefined) return `${field} ${compare} ${at(value)}`;
		return `${operator === 'eq' ? '' : 'NOT '}(${field} BETWEEN ${at(value)} AND ${at(row.until)})`;
	}
	if (type === 'Edm.Boolean') {
		const yes = booleanLiteral(value as boolean | string) === 'true';
		return `${field} ${compare} ${add('boolean', yes)}`;
	}
	if (NUMERIC_TYPES.has(type)) {
		return `${field} ${compare} ${add('number', Number(value))}`;
	}
	const kind = type === 'Edm.Guid' ? path.to : type;
	if (kind === undefined) {
		throw invalid(
			`${row.field}: this field cannot be used together with a condition on table rows.`,
		);
	}
	return `${field} ${compare} ${add(kind, value)}`;
}

/**
 * The keys of the records that meet conditions on the rows of their tables, found with one query of the extension.
 * With `and`, conditions on one table mean the same row. `partly`: 1C lets this user read only some of the records.
 */
export async function keysByRows(
	ctx: ActionContext,
	model: ODataModel,
	set: string,
	rows: FilterRow[],
	q: RowQuery,
): Promise<{ keys: string[]; more: boolean; partly?: true }> {
	const types = fieldTypes(model, set);
	const parameters: Array<{ name: string; type: string; value: unknown }> = [];
	const add: Add = (type, value) => {
		const name = `P${parameters.length}`;
		parameters.push({ name, type, value });
		return `&${name}`;
	};
	const { toolMode, timeZone } = ctx;
	// The same checks of operators and values as for OData.
	buildFilter(rows, { fields: types }, q.combine, { toolMode, timeZone });

	const conditions: string[] = [];
	const byTable = new Map<string, string[]>();
	let onRows = false;
	const inTable = (table: string, tests: string[]) =>
		`T.Ref IN (SELECT R.Ref FROM ${tableOf(set)}.${table} AS R WHERE ${tests.join(' AND ')})`;
	for (const row of rows) {
		const path = await fieldPath(ctx, model, set, types, row.field, row.field);
		const { table } = path;
		const alias = table === undefined ? 'T' : 'R';
		const own = test(ctx, alias, path, row, add);
		const condition = row.gone ? `(${own} OR ${column(alias, path.odata)} IS NULL)` : own;
		onRows ||= table !== undefined;
		if (table === undefined) conditions.push(condition);
		else if (q.combine === 'or') conditions.push(inTable(table, [condition]));
		else byTable.set(table, [...(byTable.get(table) ?? []), condition]);
	}
	for (const [table, tests] of byTable) conditions.push(inTable(table, tests));

	const where =
		conditions.length > 0 ? [`(${conditions.join(q.combine === 'or' ? ' OR ' : ' AND ')})`] : [];
	if (q.search !== undefined) {
		const { text, fields } = q.search;
		fields.forEach(assertName);
		for (const pattern of searchPatterns(text, { ignoreDiacritics: true, toolMode })) {
			const word = add('text', pattern);
			where.push(`(${fields.map((field) => `T.${field} LIKE ${word}`).join(' OR ')})`);
		}
	}
	if (!q.includeDeleted && types.has('DeletionMark')) where.push('T.DeletionMark = FALSE');
	if (!q.includeFolders && types.has('IsFolder')) where.push('T.IsFolder = FALSE');
	const order = q.sort.map(({ path, direction }) => {
		if (path.table !== undefined)
			throw invalid(`Records cannot be sorted by a column of ${path.table}.`);
		return `${column('T', path.odata)} ${direction === 'desc' ? 'DESC' : 'ASC'}`;
	});

	const limit = q.skip + Math.min(q.limit, MAX_LIMIT);
	const read = async (allowed: string) => {
		// The extension puts the limit into the query, one row more than asked, to see whether there are more.
		const text = `SELECT ${allowed}T.Ref AS Ref FROM ${tableOf(set)} AS T WHERE ${where.join(' AND ')} ORDER BY ${[...order, 'T.Ref'].join(', ')}`;
		const body = { text, parameters, limit };
		return await extensionRequest(ctx.client, 'POST', 'query', { body });
	};
	let partly = false;
	const answer = await read(toolMode ? 'ALLOWED ' : '').catch(async (error: unknown) => {
		if (!(error instanceof OneCError)) throw error;
		if (error.code === 'ACCESS_DENIED' && !toolMode) {
			partly = true;
			return await read('ALLOWED ');
		}
		if (error.code !== 'CONFIGURATION') throw error;
		throw oneCError('CONFIGURATION', {
			message: `${onRows ? 'A condition on the rows of a table' : 'This condition'} needs the 1C extension. ${EXTENSION_DOCS}`,
		});
	});
	const more = answer.truncated === true;
	if (more && q.limit > MAX_LIMIT) {
		throw invalid(
			`More than ${MAX_LIMIT} records match. With a condition on table rows add another condition, or use Run Query.`,
		);
	}
	const keys = rowsOf(answer, toolMode).map(({ Ref_Key: key }) => String(key));
	return { keys: keys.slice(q.skip), more, ...(partly ? { partly } : {}) };
}
