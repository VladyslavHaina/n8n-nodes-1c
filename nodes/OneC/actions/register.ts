import type { IDataObject, INodeExecutionData } from 'n8n-workflow';
import {
	MAX_ACCOUNTS,
	MAX_LITERAL_LENGTH,
	MAX_OR_VALUES,
	TOOL_MAX_LITERAL_LENGTH,
} from '../../shared/constants';
import { odataRequest } from '../../shared/odata/client';
import { invalid, isRow, OneCError, oneCError, parseJson } from '../../shared/odata/errors';
import { andAll, buildFilter } from '../../shared/odata/filter';
import { isForm } from '../../shared/odata/links';
import {
	guidLiteral,
	literalFor,
	nowLocal,
	NUMERIC_TYPES,
	periodArg,
	periodTime,
	stringLiteral,
} from '../../shared/odata/literals';
import {
	entityTypeOf,
	findFunction,
	functionFields,
	isRecordTypeSet,
	navigationTargetSet,
	READABLE_KINDS,
	registerRecordSet,
	setKind,
	TABLES,
	typesOf,
} from '../../shared/odata/metadata';
import {
	ALL_NAMES,
	linkOfName,
	linksOf,
	NAME_SUFFIX,
	nameField,
	withNameFields,
	withNames,
} from '../../shared/odata/names';
import { fetchRows } from '../../shared/odata/paging';
import { assertName, entityPath, functionCall, selectList } from '../../shared/odata/url';
import { cleanRecord } from '../../shared/output';
import type {
	ActionContext,
	ActionRunner,
	EdmFunction,
	FilterRow,
	FunctionArg,
	ODataModel,
	OneCCredentials,
	OneCErrorCode,
} from '../../shared/types';
import type { Row } from './common';
import {
	chosenFields,
	chunks,
	cut,
	filterOf,
	filterRows,
	isSimple,
	limitsOf,
	namesIfPossible,
	namesWanted,
	notInMetadata,
	onlyAllowed,
	orderOf,
	orSayPartly,
	param,
	readList,
	readNames,
	textOf,
	tooManyRows,
} from './common';
import { unanswered } from './record';
import type { FieldRules } from './values';
import { differences, fieldFor, ownersFirst, ruledValue, valueOf } from './values';

export interface TableArg extends FunctionArg {
	/** Label of the node parameter the user set; a function without this argument is then an error. */
	parameter?: string;
}

/** Its own Order and Top do nothing in 1C, $orderby and $top work. */
const ENTRIES = TABLES.entries;
const ENTRY_ORDER = 'Period desc,Recorder asc,LineNumber asc';

/** An accounting register keeps its totals for each account, whatever else they are grouped by. */
const ACCOUNT = 'Account';

/** So many amounts of an accounting register fit into one address of IIS, beside ten accounts. */
const AMOUNTS_AT_ONCE = 8;

const ACCOUNT_CODE = /^[\p{L}\p{N}.]{1,20}$/u;

const accountCache = new WeakMap<object, Map<string, string[]>>();

const STYLE_NAMES: Record<OneCCredentials['virtualTableParameters'], string> = {
	query: 'Query string',
	path: 'Path',
	pathDoubled: 'Path with doubled quotes',
};

export function parametersNotApplied(style: OneCCredentials['virtualTableParameters']) {
	const others = Object.entries(STYLE_NAMES).flatMap(([key, name]) =>
		key === style ? [] : [name],
	);
	return oneCError('CONFIGURATION', {
		message: `1C did not apply the virtual-table parameters. Set How to Pass Virtual-Table Parameters in the credential to ${others.join(' or ')}.`,
	});
}

/** The virtual table `name` of a register (on the set or its _RecordType), called with declared arguments only. */
export function virtualTable(model: ODataModel, register: string, name: string) {
	const found = findFunction(model, register, name);
	if (!found) throw oneCError('NOT_SUPPORTED', { message: `This register has no ${name} table.` });
	const declared = new Set(found.fn.params.map((param) => param.name));
	// 1C ignores unknown arguments silently, so one the user asked for must not be dropped quietly.
	const accepts = (argument: string, parameter?: string): boolean => {
		if (declared.has(argument)) return true;
		if (parameter === undefined) return false;
		throw invalid(`${parameter} cannot be used here: ${name} of this register has no ${argument}.`);
	};
	return {
		fn: found.fn,
		/** Result fields of the function: name to Edm type. */
		types: typesOf(functionFields(model, found.fn)),
		accepts,
		async call(
			ctx: ActionContext,
			args: TableArg[],
			more: Array<[string, string]> = [],
		): Promise<Row[]> {
			const sent = args.filter((arg) => accepts(arg.name, arg.parameter));
			const { path, query } = functionCall(found.set, name, sent, ctx.creds.virtualTableParameters);
			const response = await odataRequest(ctx.client, {
				method: 'GET',
				path,
				query: [...query, ...more],
				kind: 'virtualTable',
			});
			const rows = (response.json as { value?: unknown } | undefined)?.value;
			if (!Array.isArray(rows) || !rows.every(isRow)) throw oneCError('BAD_RESPONSE');
			return rows;
		},
	};
}

/** Comma-separated chart-of-accounts codes, such as "211, 216". */
export function accountCodes(value: unknown, parameter: string): string[] {
	const codes = textOf(value)
		.split(',')
		.map((code) => code.trim())
		.filter((code) => code !== '');
	if (codes.length > MAX_OR_VALUES || !codes.every((code) => ACCOUNT_CODE.test(code))) {
		throw invalid(
			`${parameter}: enter at most ${MAX_OR_VALUES} account codes separated by commas, each of up to 20 letters, digits or dots.`,
		);
	}
	return [...new Set(codes)];
}

/** Keys of the accounts whose code is one of `codes` or starts with one (subaccounts), cached per execution. */
export async function accountKeys(
	ctx: ActionContext,
	chart: string,
	codes: string[],
): Promise<string[]> {
	const cache = accountCache.get(ctx.root) ?? new Map<string, string[]>();
	accountCache.set(ctx.root, cache);
	const cacheKey = `${ctx.creds.cacheKey}\n${chart}\n${codes.join(',')}`;
	const cached = cache.get(cacheKey);
	if (cached) return cached;
	const maxLength = ctx.toolMode ? TOOL_MAX_LITERAL_LENGTH : MAX_LITERAL_LENGTH;
	const keys = new Set<string>();
	// Each code adds two alternatives to the OR chain.
	for (const group of chunks(codes, Math.floor(MAX_OR_VALUES / 2))) {
		const filter = group
			.map((code) => {
				const literal = stringLiteral(code, maxLength);
				return `Code eq ${literal} or startswith(Code, ${literal})`;
			})
			.join(' or ');
		const query: Array<[string, string]> = [
			['$select', 'Ref_Key,Code'],
			['$filter', filter],
			['$orderby', 'Ref_Key asc'],
		];
		if (ctx.toolMode || onlyAllowed(ctx)) query.push(['allowedOnly', 'true']);
		for (const row of await fetchRows(ctx.client, entityPath(chart), query, MAX_ACCOUNTS + 1)) {
			if (typeof row.Ref_Key === 'string') keys.add(row.Ref_Key.toLowerCase());
		}
	}
	const list = codes.join(', ');
	if (keys.size > MAX_ACCOUNTS) {
		throw oneCError('CONFIGURATION', {
			message: `The account codes ${list} match more than ${MAX_ACCOUNTS} accounts in ${chart}. Choose fewer or more precise codes.`,
		});
	}
	if (keys.size === 0) {
		throw oneCError('CONFIGURATION', { message: `No account in ${chart} has the code ${list}.` });
	}
	const result = [...keys];
	cache.set(cacheKey, result);
	return result;
}

// 1C's own fields in the records of a register.
const OWN_FIELDS = new Set([
	'Period',
	'Recorder',
	'Recorder_Key',
	'LineNumber',
	'Active',
	'RecordType',
]);

/**
 * The dimensions of a table of totals: its fields that the register's own records have too. A record of an accounting
 * register can hold a dimension for each side, as <name>Dr and <name>Cr, and the table then <name> and <name>Balanced.
 */
export function totalsDimensions(model: ODataModel, register: string, fn: EdmFunction): string[] {
	const accounting = setKind(register) === 'accountingRegister';
	const records = entityTypeOf(model, registerRecordSet(model, register)).properties;
	const stored = new Set(records.map(({ name }) => name));
	const names = functionFields(model, fn).map(({ name }) => name);
	const isDimension = (name: string): boolean => {
		if (OWN_FIELDS.has(name) || (accounting && name === 'Account_Key')) return false;
		if (name.endsWith('_Type') && names.includes(name.slice(0, -'_Type'.length))) return false;
		const [, base, key] = /^(.*?)(_Key)?$/.exec(name) as RegExpExecArray;
		const side = `${base.replace(/Balanced$/, '')}Dr${key ?? ''}`;
		return stored.has(name) || (accounting && stored.has(side));
	};
	return names.filter(isDimension).map((name) => name.replace(/_Key$/, ''));
}

/** What totals can be grouped by: their dimensions, and in accounting the analytics and the account of the other side. */
export function totalsGroups(model: ODataModel, register: string, fn: EdmFunction): string[] {
	const analytics = functionFields(model, fn)
		.map(({ name }) => name.replace(/_Key$/, ''))
		.filter((name) => /^(?:(?:Balanced)?ExtDimension\d+|BalancedAccount)$/.test(name));
	return [...new Set([...totalsDimensions(model, register, fn), ...analytics])];
}

/** The field a path begins with, such as Валюта of Валюта/Code or of cast(Валюта,'Catalog_Валюты')/Code, without _Key. */
const firstStep = (path: string) =>
	(/^(?:cast\()*([^/,]*)/.exec(path)?.[1] ?? '').replace(/_(?:Key|Type)$/, '');

/**
 * Whether a condition may go into the Condition of a slice. 1C applies that one before it looks for the latest rows, so
 * a condition on a price or a currency would take an older row that meets it for the latest. One on the date says of
 * which day the latest rows are.
 */
export function onDimension(model: ODataModel, register: string): (field: string) => boolean {
	const { keys } = entityTypeOf(model, registerRecordSet(model, register));
	const dimensions = new Set(keys.filter((key) => !OWN_FIELDS.has(key)).map(firstStep));
	return (field) => field === 'Period' || dimensions.has(firstStep(field));
}

/** Whether rows can be written directly: only a register without a recorder keeps rows that no document owns. */
export function isWritable(model: ODataModel, register: string): boolean {
	// With a single kind of recorder 1C names the key Recorder_Key.
	const { keys } = entityTypeOf(model, register);
	const recorded = keys.includes('Recorder') || keys.includes('Recorder_Key');
	return setKind(register) === 'informationRegister' && !recorded;
}

function checkRegister(model: ODataModel, register: unknown): string {
	if (register === '') throw invalid('Choose a register.');
	assertName(register);
	if (!model.entitySets.has(register)) throw notInMetadata(register, 'Register');
	if (!READABLE_KINDS.has(setKind(register)) || isRecordTypeSet(register)) {
		throw invalid(`${register} is not a register, a document journal or a constant.`);
	}
	return register;
}

/** $select for the chosen fields, or for all of them, with the names of links. */
function selectOf(types: Map<string, string>, fields: string[], names: boolean): string {
	// Every field by name can exceed IIS's 2048-byte query limit; ** means all fields but tables.
	if (fields.length === 0) return names ? `**,${ALL_NAMES}` : '**';
	return selectList(withNameFields(fields, types, names));
}

function toJson(ctx: ActionContext, types: Map<string, string>, keep?: Set<string>) {
	return (row: Row): Row => {
		const clean = cleanRecord(withNames(row, types), { toolMode: ctx.toolMode, types });
		return keep
			? Object.fromEntries(Object.entries(clean).filter(([key]) => keep.has(key)))
			: clean;
	};
}

async function getRecords(
	ctx: ActionContext,
	model: ODataModel,
	register: string,
): Promise<INodeExecutionData[]> {
	const set = registerRecordSet(model, register);
	const type = entityTypeOf(model, set);
	const types = typesOf(type.properties.filter((p) => !p.type.startsWith('Collection(')));
	if (setKind(register) === 'constant') {
		// 1C serves a constant only whole: any option of the query fails on its key, which is not a field.
		const path = entityPath(register);
		const { json } = await odataRequest(ctx.client, { method: 'GET', path, kind: 'data' });
		const values = isRow(json) && Array.isArray(json.value) ? json.value.filter(isRow) : [];
		return values.map((row) => {
			const value = toJson(ctx, types)(row) as IDataObject;
			// Its technical key, always 0.
			delete value.SurrogateKey;
			return { json: value };
		});
	}
	const fields = chosenFields(ctx, types);
	const filter = filterOf(ctx, types, moreFilter(ctx));
	const orderBy = orderOf(ctx, types, type.keys);
	const limits = limitsOf(ctx);
	// The keys are read too, to find each row once. The model sees only the chosen fields, whatever 1C answers.
	const extra = fields.length > 0 ? type.keys.filter((key) => !fields.includes(key)) : [];
	const whole = toJson(ctx, types, ctx.toolMode ? new Set(fields) : undefined);
	const convert = (row: Row) => {
		const json = whole(row);
		for (const key of extra) delete json[key];
		return json;
	};
	return await namesIfPossible(namesWanted(ctx), async (names) => {
		const select = [selectOf(types, fields, names), ...extra].join(',');
		const query = { select, filter, orderBy, keys: type.keys };
		return await readList(ctx, entityPath(set), query, limits, convert);
	});
}

/** The period and the accounts from version 3, as a filter that every row must meet. */
function moreFilter(ctx: ActionContext): string | undefined {
	return (param(ctx, 'moreFilter', null) as string | null) ?? undefined;
}

/** The values of a register row as 1C takes them, with one for each key field. Links may be codes or names. */
export async function rowValues(
	ctx: ActionContext,
	register: string,
	given: Row,
	rules: FieldRules | null,
	place: string,
): Promise<Row> {
	const model = await ctx.model();
	const type = entityTypeOf(model, register);
	const types = typesOf(type.properties);
	if (!isWritable(model, register)) {
		throw invalid(
			`${register} gets its rows from documents. Only an information register without a recorder can be written directly. Create, change or unpost the document that fills it.`,
		);
	}
	const row: Row = {};
	const near = [{ set: register, row: () => row }];
	for (const [name, value] of await ownersFirst(ctx, register, rules, '', given)) {
		const field = fieldFor(types, name);
		if (field === undefined) throw notInMetadata(name, place);
		const label = `${place} field ${name}`;
		const ruled = await ruledValue(ctx, rules, '', field, given, value, label, near);
		if (ruled !== undefined) {
			Object.assign(row, ruled);
			continue;
		}
		const edm = types.get(field) as string;
		// null empties a field; for a link and a key it is the empty value of 1C.
		const empty = value === null && edm !== 'Edm.Guid';
		row[field] = empty ? null : await valueOf(ctx, register, field, edm, value, label, near);
	}
	const absent = type.keys.filter((key) => row[key] === undefined || row[key] === null);
	if (absent.length > 0) {
		throw invalid(
			`${place} needs a value for each key field of ${register}: ${absent.join(', ')}.`,
		);
	}
	return row;
}

/** The row a Save or Delete means: its key fields in the URL, and the values to write. */
async function rowOf(ctx: ActionContext, model: ODataModel, register: string) {
	const { keys, properties } = entityTypeOf(model, register);
	const types = typesOf(properties);
	const raw = param(ctx, 'row', '{}');
	const given = typeof raw === 'string' ? parseJson(raw) : raw;
	if (!isRow(given))
		throw invalid('Row must be a JSON object, such as {"Period": "2026-12-25", "Курс": 19.5}.');
	const rules = param(ctx, 'fieldRules', null) as FieldRules | null;
	const row = await rowValues(ctx, register, given, rules, 'Row');
	const key = keys
		.map((name) => {
			const edm = types.get(name) as string;
			const literal =
				edm === 'Edm.String' ? stringLiteral(row[name] as string) : literalFor(edm, row[name]);
			return `${name}=${literal}`;
		})
		.join(',');
	// A web server refuses an encoded / in an address, so such a row can be added but not found again by its key.
	const path = key.includes('/')
		? undefined
		: `${entityPath(register)}(${encodeURIComponent(key)})`;
	return { row, types, path };
}

const KEY_NOT_IN_ADDRESS =
	'The key of this row is too long, or holds a character such as / or ?, for the web server of 1C to accept it in an address, so the node cannot change or delete the row. Do it in 1C.';

/**
 * The web server refused the address itself: IIS with its page 404 for + ? \\ and %, or 400 for one too long. A 1C on
 * a server of its own reads the address only up to the ?, and misses the rest of the key.
 */
function isAddressRefused(error: unknown, path: string): boolean {
	if (!(error instanceof OneCError)) return false;
	const odd = /%(?:2B|3F|5C|25)/i.test(path);
	return (
		(error.code === 'NOT_PUBLISHED' && odd) ||
		(error.oneCCode === '7' && /%3F/i.test(path)) ||
		(error.code === 'UNEXPECTED_HTML' && error.httpStatus === 400)
	);
}

function hasCode(error: unknown, code: OneCErrorCode): boolean {
	return error instanceof OneCError && error.code === code;
}

async function saveRow(ctx: ActionContext, model: ODataModel, register: string) {
	const { row, types, path } = await rowOf(ctx, model, register);
	const patch = async (address: string) =>
		await odataRequest(ctx.client, { method: 'PATCH', path: address, body: row, kind: 'data' });
	let added = false;
	const post = async () => {
		const request = { method: 'POST' as const, path: entityPath(register), kind: 'data' as const };
		const response = await odataRequest(ctx.client, { ...request, body: row });
		added = true;
		return response;
	};
	const add = async (address?: string) =>
		await post().catch(async (error: unknown) => {
			if (!hasCode(error, 'ALREADY_EXISTS')) return unanswered(error);
			if (address === undefined) return unanswered(invalid(KEY_NOT_IN_ADDRESS));
			// Another run has added the row since 1C did not find it.
			return await patch(address).catch(unanswered);
		});
	const change = async (address: string) =>
		await patch(address).catch(async (error: unknown) => {
			// 1C changes only a row that is there; a new one is sent to the register itself.
			if (hasCode(error, 'NOT_FOUND')) return await add(address);
			return isAddressRefused(error, address) ? await add() : unanswered(error);
		});
	const response = path === undefined ? await add() : await change(path);
	if (!isRow(response.json)) return [{ json: toJson(ctx, types)(row) as IDataObject }];
	const json = toJson(ctx, types)(response.json) as IDataObject;
	// 1C sets the Period of a register by day, month or quarter to its start; that is no loss.
	const sent = { ...row };
	delete sent.Period;
	const stored = response.json;
	const warnings = differences(sent, stored, types);
	const zeros = [...types.keys()].filter(
		(name) =>
			NUMERIC_TYPES.has(types.get(name) as string) && !(name in row) && Number(stored[name]) === 0,
	);
	if (added && zeros.length > 0 && isForm(ctx)) {
		warnings.push(
			`This row is new, and 1C now holds 0 in ${zeros.join(', ')}: no value was given.`,
		);
	}
	return [{ json: warnings.length > 0 ? { ...json, _warnings: warnings } : json }];
}

async function deleteRow(ctx: ActionContext, model: ODataModel, register: string) {
	const { path } = await rowOf(ctx, model, register);
	if (path === undefined) throw invalid(KEY_NOT_IN_ADDRESS);
	const deleted = await odataRequest(ctx.client, { method: 'DELETE', path, kind: 'data' }).then(
		() => true,
		(error: unknown) => {
			if (hasCode(error, 'NOT_FOUND')) return false;
			return unanswered(isAddressRefused(error, path) ? invalid(KEY_NOT_IN_ADDRESS) : error);
		},
	);
	return [{ json: { deleted } }];
}

function chartOf(model: ODataModel, register: string): string {
	const records = registerRecordSet(model, register);
	const chart =
		navigationTargetSet(model, records, 'Account') ??
		navigationTargetSet(model, records, 'AccountDr');
	if (
		chart === undefined ||
		!entityTypeOf(model, chart).properties.some((p) => p.name === 'Code')
	) {
		throw oneCError('CONFIGURATION', {
			message: `The 1C metadata does not show the chart of accounts of ${register}, so account codes cannot be used with it.`,
		});
	}
	return chart;
}

export const runRegister: ActionRunner = async (ctx, operation) => {
	// A customer-facing agent must not see cost or margin fields by accident.
	if (ctx.toolMode && readNames(ctx, 'fields', 'Fields').length === 0) {
		throw invalid('Choose the fields the AI may see.');
	}
	const model = await ctx.model();
	const register = checkRegister(model, param(ctx, 'register', ''));
	if (operation === 'getRecords') return await getRecords(ctx, model, register);
	if (operation === 'saveRow') return await saveRow(ctx, model, register);
	if (operation === 'deleteRow') return await deleteRow(ctx, model, register);
	const name = TABLES[operation];
	if (name === undefined) throw oneCError('NOT_SUPPORTED');
	const table = virtualTable(model, register, name);
	const types = table.types;
	const fields = chosenFields(ctx, types);
	const isSlice = name === 'SliceLast' || name === 'SliceFirst';
	const totals = !isSlice && name !== ENTRIES;

	const args = periodArgs(ctx, name);
	const grouping = totals ? groupingOf(ctx, model, register, table, fields) : undefined;
	const { dimensions = [], bySelect = false } = grouping ?? {};
	if (!bySelect && dimensions.length > 0) {
		args.push({
			name: 'Dimensions',
			literal: stringLiteral(dimensions.join(',')),
			parameter: 'Dimensions',
		});
	}
	// 1C takes a condition on the account of a total only apart from the others.
	const apart = totals && table.accepts('AccountCondition');
	const onAccount = ({ path }: FilterRow) => apart && /^Account(?:_Key$|\/)/.test(path ?? '');
	const isBefore = isSlice ? onDimension(model, register) : () => true;
	const names = filterRows(ctx, 'conditions', 'Conditions').map(fieldOf);
	// With Any Filter the latest rows are asked for everything at once; only a date must come before them.
	const isAfter = isAnyFilter(ctx) && !names.includes('Period') && !names.every(isBefore);
	const isFirst = (row: FilterRow) => !isAfter && isBefore(fieldOf(row));
	const own = conditionOf(ctx, types, (row) => !onAccount(row) && isFirst(row));
	const after = conditionOf(ctx, types, (row) => !isFirst(row), false);
	const more = moreFilter(ctx);
	const condition = own && more ? andAll([own, more]) : (own ?? more);
	const account = conditionOf(ctx, types, onAccount);
	if (isAnyFilter(ctx) && [own, after, account].filter(Boolean).length > 1) {
		throw invalid(
			'Any Filter cannot be used with these filters: 1C takes one on the date or on the account before the others. Choose All Filters, or use a node for each filter.',
		);
	}
	const conditionArgs: TableArg[] = condition
		? [{ name: 'Condition', literal: condition, parameter: 'Conditions' }]
		: [];
	const codes = totals ? accountCodes(param(ctx, 'accountCodes', ''), 'Account Codes') : [];
	// The account lookup is a request of its own, so every argument is checked before it.
	for (const arg of [...args, ...conditionArgs]) table.accepts(arg.name, arg.parameter);
	if (codes.length > 0) table.accepts('AccountCondition', 'Account Codes');
	const { max, returnAll } = limitsOf(ctx);

	const select = tableSelect(ctx, name, types, fields, dimensions, totals);
	const always: Array<[string, string]> = onlyAllowed(ctx) ? [['allowedOnly', 'true']] : [];
	if (after) always.push(['$filter', after]);
	const sort = param(ctx, 'resolvedSort', null) as Row[] | null;
	if (sort?.length) always.push(['$orderby', orderOf(ctx, types, [])]);
	else if (name === ENTRIES) always.push(['$orderby', ENTRY_ORDER]);
	else if (grouping?.group.includes(ACCOUNT)) always.push(['$orderby', `${ACCOUNT}_Key asc`]);
	const readTable = async (chosen: Array<[string, string]>) => {
		const query = [...always, ...chosen];
		const call = async (more: TableArg[]) =>
			await table.call(ctx, [...args, ...more, ...conditionArgs], query);
		const accountArg = (literal: string | undefined): TableArg[] =>
			literal ? [{ name: 'AccountCondition', literal, parameter: 'Account Codes' }] : [];
		if (codes.length === 0) return await call(accountArg(account));
		const accounts = await accountKeys(ctx, chartOf(model, register), codes);
		if (sort?.length && accounts.length > MAX_OR_VALUES) {
			throw invalid(
				`Rows of at most ${MAX_OR_VALUES} accounts can be sorted, and these codes match ${accounts.length}. Choose fewer codes.`,
			);
		}
		const found: Row[] = [];
		for (const some of chunks(accounts, MAX_OR_VALUES)) {
			if (found.length > max) break;
			const literal = some.map((key) => `Account_Key eq ${guidLiteral(key)}`).join(' or ');
			found.push(...(await call(accountArg(account ? andAll([literal, account]) : literal))));
		}
		return found;
	};
	const top: [string, string] = ['$top', String(max + 1)];
	const named = select === undefined ? [] : [['$select', select] as [string, string]];
	// A 1C that refuses to choose rows here is asked for the whole table, which is then cut. $top gives the rows of a
	// table in another order, so version 2 keeps asking for the whole one when it is only the names that 1C refuses.
	const readAll = async () =>
		await namesIfPossible(true, async (whole) => {
			if (!whole) return await readTable([]);
			if (!isForm(ctx)) return await readTable([top, ...named]);
			return await namesIfPossible(
				named.length > 0,
				async (names) => await readTable(names ? [top, ...named] : [top]),
			);
		});
	const rows = await orSayPartly(
		ctx,
		grouping && bySelect ? readGroups(ctx, types, fields, grouping, top, readTable) : readAll(),
	);
	if (!totals) checkPeriod(ctx, name, args, rows);
	if (returnAll && rows.length > max) throw tooManyRows();

	const keep =
		fields.length > 0
			? new Set(
					[
						...fields,
						...(grouping?.group ?? []).flatMap((d) => [d, `${d}_Key`, `${d}_Type`]),
					].flatMap((name) => [
						name,
						...(isSimple(ctx) && !ctx.toolMode
							? [name.replace(/_(?:Key|Type)$/, '') + NAME_SUFFIX]
							: []),
					]),
				)
			: undefined;
	const convert = toJson(ctx, types, keep);
	return cut(
		rows.slice(0, max + 1).map((row) => ({ json: convert(row) as IDataObject })),
		max,
	);
};

interface Grouping {
	dimensions: string[];
	/** The dimensions, and the account of an accounting register. */
	group: string[];
	/** The amounts to read. */
	amounts: string[];
	/**
	 * 1C groups by the fields that $select names. The argument Dimensions leaves the totals of an accounting register
	 * split by every analytic, and cannot ask for one total of everything.
	 */
	bySelect: boolean;
}

function groupingOf(
	ctx: ActionContext,
	model: ODataModel,
	register: string,
	{ fn, types }: ReturnType<typeof virtualTable>,
	chosen: string[],
): Grouping {
	const given = readNames(ctx, 'dimensions', 'Dimensions');
	const available = totalsGroups(model, register, fn);
	const unknown = given.find((dimension) => !available.includes(dimension));
	if (unknown !== undefined) throw notInMetadata(unknown, 'Dimensions');
	const isAmount = (field: string) =>
		NUMERIC_TYPES.has(types.get(field) as string) &&
		!OWN_FIELDS.has(field) &&
		!available.includes(field);
	const all = [...types.keys()].filter(isAmount);
	const filtered = filterRows(ctx, 'conditions', 'Conditions').map(fieldOf);
	const total = filtered.find((name) => all.includes(name));
	if (total !== undefined) {
		throw invalid(
			`${total} is a total and cannot be filtered in 1C. Read the rows and put a Filter node after this one.`,
		);
	}
	const accounting = setKind(register) === 'accountingRegister';
	const fields = chosen.map((name) => linkOfName(name, types) ?? firstStep(name));
	// In version 3 the chosen fields say what the totals are for, or a product would come once for each warehouse.
	const byFields = isForm(ctx) && given.length === 0;
	const dimensions = byFields ? available.filter((name) => fields.includes(name)) : given;
	const amounts = accounting ? all : all.filter((name) => fields.includes(name));
	const isGrouped =
		dimensions.length > 0 || (byFields && fields.length > 0 && (accounting || amounts.length > 0));
	const group = accounting && isGrouped ? [ACCOUNT, ...dimensions] : dimensions;
	const sort = (param(ctx, 'resolvedSort', null) ?? []) as Row[];
	const split = sort
		.map(({ field }) => firstStep(String(field)))
		.find((name) => isGrouped && !group.includes(name) && !all.includes(name));
	if (split !== undefined) {
		throw invalid(
			`Sort: the totals here are not counted for ${split}. Add it to ${byFields ? 'Field Names' : 'Group By'}, or sort by another field.`,
		);
	}
	const bySelect = isGrouped && (accounting || dimensions.length === 0);
	return { dimensions, group, amounts, bySelect };
}

/** The totals that 1C groups by the fields it is asked for. */
async function readGroups(
	ctx: ActionContext,
	types: Map<string, string>,
	fields: string[],
	{ group, amounts }: Grouping,
	top: [string, string],
	read: (query: Array<[string, string]>) => Promise<Row[]>,
): Promise<Row[]> {
	const columns = group
		.flatMap((name) => [name, `${name}_Key`, `${name}_Type`])
		.filter((name) => types.has(name));
	const texts = linksOf(types)
		.filter((link) => group.includes(link))
		.filter((link) => namesWanted(ctx) || fields.includes(link + NAME_SUFFIX))
		.map(nameField);
	const select = (...names: string[]): [string, string] => ['$select', names.join(',')];
	// Asked for one total and a $top, 1C forgets to group.
	const first = columns.length > 0 ? [top] : [];
	return await namesIfPossible(texts.length > 0, async (names) => {
		const shown = names ? [...columns, ...texts] : columns;
		return await read([...first, select(...shown, ...amounts)]).catch(async (error: unknown) => {
			if (!hasCode(error, 'REQUEST_TOO_LARGE') || columns.length === 0) throw error;
			// IIS takes no address as long as all amounts need. Asked for none of them, 1C still gives every group.
			const rows = await read([...first, select(...shown)]);
			const idOf = (row: Row) => JSON.stringify(columns.map((name) => row[name]));
			const known = new Map(rows.map((row) => [idOf(row), row]));
			for (const row of rows) for (const name of amounts) row[name] = 0;
			for (const part of chunks(amounts, AMOUNTS_AT_ONCE)) {
				for (const row of await read([select(...columns, ...part)])) {
					Object.assign(known.get(idOf(row)) ?? {}, row);
				}
			}
			return rows;
		});
	});
}

/** The $select of a virtual table; undefined when all its fields are wanted, without the names of links. */
function tableSelect(
	ctx: ActionContext,
	table: string,
	types: Map<string, string>,
	fields: string[],
	dimensions: string[],
	totals: boolean,
): string | undefined {
	const names = namesWanted(ctx);
	if (!totals && fields.length > 0) {
		// checkPeriod needs the Period, chosen or not.
		return selectList([...withNameFields(fields, types, names), 'Period']);
	}
	// A name chosen as a field is read in any version, and for an AI agent too.
	if (!names && !fields.some((field) => linkOfName(field, types) !== undefined)) return undefined;
	// 1C groups totals by the fields it is asked for, so it gives them all, and only the names of links are chosen.
	// It fails when asked for the name of a link it does not give: the recorder, or a dimension that is not grouped by.
	const chosen = new Set(
		[...fields, ...dimensions].map((field) => field.replace(/_(?:Key|Type|Name)$/, '')),
	);
	const all = chosen.size === 0;
	// On turnovers 1C fails when asked for all names at once. Version 2 gives them without names.
	if (all && !(isForm(ctx) && table.endsWith('Turnovers'))) return `*,${ALL_NAMES}`;
	const links = linksOf(types).filter(
		(link) =>
			(all || chosen.has(link)) &&
			!OWN_FIELDS.has(link) &&
			(dimensions.length === 0 || dimensions.includes(link)),
	);
	return links.length > 0 ? ['*', ...links.map(nameField)].join(',') : undefined;
}

function periodArgs(ctx: ActionContext, table: string): TableArg[] {
	const read = (name: string) => textOf(periodTime(param(ctx, name, ''), ctx.timeZone));
	if (table === 'Turnovers' || table === 'BalanceAndTurnovers') {
		const start = read('startPeriod');
		const end = read('endPeriod');
		if (start === '' || end === '') throw invalid('Enter the start and the end of the period.');
		return [
			{ name: 'StartPeriod', literal: periodArg(start, 'start'), parameter: 'Start Period' },
			{ name: 'EndPeriod', literal: periodArg(end, 'end'), parameter: 'End Period' },
		];
	}
	if (table === ENTRIES) {
		return (['start', 'end'] as const).flatMap((bound) => {
			const value = read(`${bound}Period`);
			const name = bound === 'start' ? 'StartPeriod' : 'EndPeriod';
			return value === '' ? [] : [{ name, literal: periodArg(value, bound), parameter: 'Period' }];
		});
	}
	const period = read('period');
	const bound = table === 'SliceLast' ? 'end' : table === 'SliceFirst' ? 'start' : 'balanceAt';
	// Without a Period, 1C's latest values and balances include records dated in the future.
	const at = period === '' && table !== 'SliceFirst' ? nowLocal(ctx.timeZone) : period;
	return at === '' ? [] : [{ name: 'Period', literal: periodArg(at, bound), parameter: 'Period' }];
}

const fieldOf = ({ path, field }: FilterRow) => path ?? field;

/** Versions 1 and 2 offer Combine only for all records of a register. */
const isAnyFilter = (ctx: ActionContext) => isForm(ctx) && param(ctx, 'combine', 'and') === 'or';

function conditionOf(
	ctx: ActionContext,
	types: Map<string, string>,
	keep: (row: FilterRow) => boolean,
	virtualTable = true,
): string | undefined {
	// A value typed in the node is fixed; an expression may carry text from the model.
	const stored: unknown = ctx.fn.getNode().parameters.conditions;
	const raw: unknown[] = isRow(stored) && Array.isArray(stored.conditions) ? stored.conditions : [];
	const rows = filterRows(ctx, 'conditions', 'Conditions').map((row, i) => {
		const typed = raw[i];
		const value = isRow(typed) ? typed.value : undefined;
		return { ...row, fixed: row.fixed ?? (typeof value === 'string' && !value.startsWith('=')) };
	});
	const { toolMode, timeZone, creds } = ctx;
	return buildFilter(rows.filter(keep), { fields: types }, isAnyFilter(ctx) ? 'or' : 'and', {
		toolMode,
		timeZone,
		...(virtualTable ? { style: creds.virtualTableParameters, virtualTable } : {}),
	});
}

// 1C can leave the Period unapplied without an error; a slice row on the wrong side of it shows that.
function checkPeriod(ctx: ActionContext, table: string, args: TableArg[], rows: Row[]): void {
	const period = args.find((arg) => arg.name === 'Period')?.literal.slice("datetime'".length, -1);
	if (period === undefined) return;
	for (const row of rows) {
		const at = textOf(row.Period).slice(0, 19);
		if (at !== '' && (table === 'SliceLast' ? at > period : at < period)) {
			throw parametersNotApplied(ctx.creds.virtualTableParameters);
		}
	}
}
