import type { IDataObject, INodeExecutionData } from 'n8n-workflow';
import {
	MAX_ACCOUNTS,
	MAX_LIMIT,
	MAX_LITERAL_LENGTH,
	MAX_OR_VALUES,
	MAX_TOTAL_ROWS,
	TOOL_MAX_LITERAL_LENGTH,
} from '../../shared/constants';
import { odataRequest } from '../../shared/odata/client';
import { invalid, isRow, oneCError, PUBLISH_HINT } from '../../shared/odata/errors';
import { andAll, buildFilter, checkRawFilter } from '../../shared/odata/filter';
import { guidLiteral, nowLocal, periodArg, stringLiteral } from '../../shared/odata/literals';
import {
	entityTypeOf,
	findFunction,
	functionFields,
	isRecordTypeSet,
	navigationTargetSet,
	registerDimensions,
	registerRecordSet,
	setKind,
} from '../../shared/odata/metadata';
import { fetchRows } from '../../shared/odata/paging';
import { assertName, entityPath, functionCall, selectList } from '../../shared/odata/url';
import { cleanRecord } from '../../shared/output';
import { limitOf } from '../../shared/toolMode';
import type {
	ActionContext,
	ActionRunner,
	EdmProperty,
	FilterRow,
	FunctionArg,
	ODataModel,
	OneCCredentials,
} from '../../shared/types';

type Row = Record<string, unknown>;
type Param = (name: string, fallback: unknown) => unknown;

export interface TableArg extends FunctionArg {
	/** Label of the node parameter the user set; a function without this argument is then an error. */
	parameter?: string;
}

const TABLES: Record<string, string> = {
	sliceLast: 'SliceLast',
	sliceFirst: 'SliceFirst',
	balance: 'Balance',
	turnovers: 'Turnovers',
	balanceAndTurnovers: 'BalanceAndTurnovers',
};
const REGISTER_KINDS = new Set([
	'informationRegister',
	'accumulationRegister',
	'accountingRegister',
]);
const ACCOUNT_CODE = /^[0-9A-Za-z.]{1,20}$/;

const accountCache = new WeakMap<object, Map<string, string[]>>();

function missing(parameter: string, name: string) {
	return oneCError('NAME_NOT_FOUND', {
		message: `${parameter}: ${name} is not in the 1C metadata of this object. ${PUBLISH_HINT}`,
	});
}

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

function chunks<T>(list: T[], size: number): T[][] {
	return Array.from({ length: Math.ceil(list.length / size) }, (_, i) =>
		list.slice(i * size, (i + 1) * size),
	);
}

function typesOf(fields: EdmProperty[]): Map<string, string> {
	return new Map(fields.map((field) => [field.name, field.type]));
}

function textOf(value: unknown): string {
	return value === undefined || value === null ? '' : String(value).trim();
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
		async call(ctx: ActionContext, args: TableArg[]): Promise<Row[]> {
			const sent = args.filter((arg) => accepts(arg.name, arg.parameter));
			const { path, query } = functionCall(found.set, name, sent, ctx.creds.virtualTableParameters);
			const response = await odataRequest(ctx.client, {
				method: 'GET',
				path,
				query,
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
	const cache = accountCache.get(ctx.fn) ?? new Map<string, string[]>();
	accountCache.set(ctx.fn, cache);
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
		if (ctx.toolMode) query.push(['allowedOnly', 'true']);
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

function checkRegister(model: ODataModel, register: unknown): string {
	if (register === '') throw invalid('Choose a register.');
	assertName(register);
	if (!model.entitySets.has(register)) throw missing('Register', register);
	if (!REGISTER_KINDS.has(setKind(register)) || isRecordTypeSet(register)) {
		throw invalid(`${register} is not an information, accumulation or accounting register.`);
	}
	return register;
}

function checkNames(value: unknown, available: Set<string>, parameter: string): string[] {
	if (!Array.isArray(value)) throw invalid(`${parameter} must be a list of names.`);
	for (const name of value) {
		assertName(name);
		if (!available.has(name)) throw missing(parameter, name);
	}
	return value as string[];
}

function rowsOf(value: unknown, key: string): unknown[] {
	const rows = isRow(value) ? value[key] : undefined;
	return Array.isArray(rows) ? rows : [];
}

function orderOf(value: unknown, fields: Map<string, string>, keys: string[]): string {
	const order: string[] = [];
	const used = new Set<string>();
	for (const rule of rowsOf(value, 'rules')) {
		const { field, direction } = isRow(rule) ? rule : { field: undefined, direction: undefined };
		assertName(field);
		if (!fields.has(field)) throw missing('Order By', field);
		if (direction !== 'asc' && direction !== 'desc')
			throw invalid('Sort directions are asc and desc.');
		order.push(`${field} ${direction}`);
		used.add(field);
	}
	// The keys make the order unique, so pages neither repeat nor skip rows.
	for (const key of keys) if (!used.has(key)) order.push(`${key} asc`);
	return order.join(',');
}

async function getRecords(
	ctx: ActionContext,
	model: ODataModel,
	register: string,
	param: Param,
): Promise<INodeExecutionData[]> {
	const set = registerRecordSet(model, register);
	const type = entityTypeOf(model, set);
	const props = type.properties.filter((p) => !p.type.startsWith('Collection('));
	const types = typesOf(props);
	const fields = checkNames(param('fields', []), new Set(types.keys()), 'Fields');
	const filter = andAll([
		buildFilter(
			rowsOf(param('filters', {}), 'conditions') as FilterRow[],
			{ fields: types },
			param('combine', 'and') as 'and' | 'or',
			{ toolMode: ctx.toolMode },
		),
		checkRawFilter(param('rawFilter', ''), ctx.toolMode),
	]);
	// Every field by name can exceed IIS's 2048-byte query limit; ** means all fields but tables.
	const query: Array<[string, string]> = [
		['$select', fields.length > 0 ? selectList(fields) : '**'],
	];
	if (filter) query.push(['$filter', filter]);
	query.push(['$orderby', orderOf(param('orderBy', {}), types, type.keys)]);
	if (ctx.toolMode) query.push(['allowedOnly', 'true']);
	const returnAll = !ctx.toolMode && param('returnAll', false) === true;
	const max = returnAll ? MAX_TOTAL_ROWS + 1 : limitOf(ctx.toolMode, param('limit', 50), MAX_LIMIT);
	// As an AI tool one row more than the limit is read, so that the model learns when the list was cut.
	const rows = await fetchRows(ctx.client, entityPath(set), query, ctx.toolMode ? max + 1 : max);
	if (returnAll && rows.length > MAX_TOTAL_ROWS) {
		throw invalid(`More than ${MAX_TOTAL_ROWS} records match. Add a filter.`);
	}
	const keep = new Set(fields);
	const items = rows.slice(0, max).map((row) => {
		const clean = cleanRecord(row, { toolMode: ctx.toolMode, types });
		// The model sees only the chosen fields, even if 1C answers with more than $select asked for.
		const json = ctx.toolMode
			? Object.fromEntries(Object.entries(clean).filter(([key]) => keep.has(key)))
			: clean;
		return { json: json as IDataObject };
	});
	if (rows.length > max) items[items.length - 1].json.truncated = true;
	return items;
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
	const param: Param = (name, fallback) => ctx.fn.getNodeParameter(name, ctx.itemIndex, fallback);
	const fieldsValue = param('fields', []);
	// A customer-facing agent must not see cost or margin fields by accident.
	if (ctx.toolMode && (!Array.isArray(fieldsValue) || fieldsValue.length === 0)) {
		throw invalid('Choose the fields the AI may see.');
	}
	const model = await ctx.model();
	const register = checkRegister(model, param('register', ''));
	if (operation === 'getRecords') return await getRecords(ctx, model, register, param);
	const name = TABLES[operation];
	if (name === undefined) throw oneCError('NOT_SUPPORTED');
	const table = virtualTable(model, register, name);
	const types = table.types;
	const fields = checkNames(fieldsValue, new Set(types.keys()), 'Fields');
	const totals = name !== 'SliceLast' && name !== 'SliceFirst';

	const args: TableArg[] = [];
	if (name === 'Turnovers' || name === 'BalanceAndTurnovers') {
		const start = textOf(param('startPeriod', ''));
		const end = textOf(param('endPeriod', ''));
		if (start === '' || end === '') throw invalid('Enter the start and the end of the period.');
		args.push(
			{ name: 'StartPeriod', literal: periodArg(start, 'start'), parameter: 'Start Period' },
			{ name: 'EndPeriod', literal: periodArg(end, 'end'), parameter: 'End Period' },
		);
	} else {
		const period = textOf(param('period', ''));
		const bound = name === 'SliceLast' ? 'end' : name === 'SliceFirst' ? 'start' : 'balanceAt';
		// Without a Period, 1C's latest values and balances include records dated in the future.
		const at = period === '' && name !== 'SliceFirst' ? nowLocal(ctx.fn.getTimezone()) : period;
		if (at !== '') {
			args.push({ name: 'Period', literal: periodArg(at, bound), parameter: 'Period' });
		}
	}
	const dimensions = totals
		? checkNames(
				param('dimensions', []),
				new Set(registerDimensions(model, register, table.fn)),
				'Dimensions',
			)
		: [];
	if (dimensions.length > 0) {
		args.push({
			name: 'Dimensions',
			literal: stringLiteral(dimensions.join(',')),
			parameter: 'Dimensions',
		});
	}
	// A value typed in the node is fixed; an expression may carry text from the model.
	const raw = rowsOf(ctx.fn.getNode().parameters.conditions, 'conditions');
	const condition = buildFilter(
		(rowsOf(param('conditions', {}), 'conditions') as FilterRow[]).map((row, i) => {
			const value = isRow(raw[i]) ? raw[i].value : undefined;
			return { ...row, fixed: typeof value === 'string' && !value.startsWith('=') };
		}),
		{ fields: types },
		'and',
		{ toolMode: ctx.toolMode, style: ctx.creds.virtualTableParameters, virtualTable: true },
	);
	const conditionArgs: TableArg[] = condition
		? [{ name: 'Condition', literal: condition, parameter: 'Conditions' }]
		: [];
	const codes = totals ? accountCodes(param('accountCodes', ''), 'Account Codes') : [];
	// The account lookup is a request of its own, so every argument is checked before it.
	for (const arg of [...args, ...conditionArgs]) table.accepts(arg.name, arg.parameter);
	if (codes.length > 0) table.accepts('AccountCondition', 'Account Codes');
	const returnAll = !ctx.toolMode && param('returnAll', false) === true;
	const limit = returnAll ? MAX_TOTAL_ROWS : limitOf(ctx.toolMode, param('limit', 50), MAX_LIMIT);

	const rows: Row[] = [];
	if (codes.length === 0) {
		rows.push(...(await table.call(ctx, [...args, ...conditionArgs])));
	} else {
		const accounts = await accountKeys(ctx, chartOf(model, register), codes);
		for (const group of chunks(accounts, MAX_OR_VALUES)) {
			if (rows.length > limit) break;
			const accountCondition = group
				.map((key) => `Account_Key eq ${guidLiteral(key)}`)
				.join(' or ');
			rows.push(
				...(await table.call(ctx, [
					...args,
					{ name: 'AccountCondition', literal: accountCondition, parameter: 'Account Codes' },
					...conditionArgs,
				])),
			);
		}
	}
	// 1C can leave the Period unapplied without an error; a slice row on the wrong side of it shows that.
	const period = args.find((arg) => arg.name === 'Period')?.literal.slice("datetime'".length, -1);
	if (!totals && period !== undefined) {
		for (const row of rows) {
			const at = textOf(row.Period).slice(0, 19);
			if (at !== '' && (name === 'SliceLast' ? at > period : at < period)) {
				throw parametersNotApplied(ctx.creds.virtualTableParameters);
			}
		}
	}

	if (returnAll && rows.length > MAX_TOTAL_ROWS) {
		throw invalid(`More than ${MAX_TOTAL_ROWS} rows match. Add a condition.`);
	}

	const keep =
		fields.length > 0
			? new Set([...fields, ...dimensions.flatMap((d) => [d, `${d}_Key`, `${d}_Type`])])
			: undefined;
	const items = rows.slice(0, limit).map((row) => {
		const clean = cleanRecord(row, { toolMode: ctx.toolMode, types });
		const json = keep
			? Object.fromEntries(Object.entries(clean).filter(([key]) => keep.has(key)))
			: clean;
		return { json: json as IDataObject };
	});
	if (rows.length > limit) items[items.length - 1].json.truncated = true;
	return items;
};
