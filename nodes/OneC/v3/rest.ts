import type { IDataObject, INodeExecutionData } from 'n8n-workflow';
import { MAX_LIMIT } from '../../shared/constants';
import { describeList, describeObject, objectInfo, titleOf } from '../../shared/describe';
import { extensionRequest, requireExtension } from '../../shared/extension';
import { invalid, isRow, OneCError, oneCError } from '../../shared/odata/errors';
import { wholeDay } from '../../shared/odata/filter';
import { fromLink } from '../../shared/odata/links';
import { isGuid, nowLocal, periodMoment, periodTime } from '../../shared/odata/literals';
import {
	entityTypeOf,
	findFunction,
	forgetModel,
	objectSets,
	setKind,
	TABLES,
} from '../../shared/odata/metadata';
import { limitOf } from '../../shared/toolMode';
import type { ActionContext, FilterRow, ODataModel } from '../../shared/types';
import type { Row } from '../actions/common';
import { readRows, textOf } from '../actions/common';
import { runFile } from '../actions/file';
import { runHttpService } from '../actions/httpService';
import { runMetadata } from '../actions/metadata';
import { runQuery as runOldQuery } from '../actions/query';
import { runReport as runOldReport } from '../actions/report';
import { unanswered, yes } from '../actions/record';
import { untyped } from '../actions/values';
import type { Operation } from './form';
import { field, filterForm, idFor, periodOf, runOld } from './form';
import { objectOf } from './records';

/** The record of a file, sent as it is when it is not a key: the extension finds it by number, code or name. */
async function ownerOf(ctx: ActionContext): Promise<Row> {
	const entitySet = objectOf(ctx);
	const recordId = idFor(entitySet, field(ctx, 'record'), 'Record');
	if (!isGuid(recordId)) await requireExtension(ctx.client, '1.2.0');
	return { entitySet, recordId };
}

export const downloadFile: Operation = async (ctx) => {
	const [fileObject, fileKey = ''] = textOf(field(ctx, 'file')).split('/');
	if (!isGuid(fileKey)) {
		throw invalid('File must be the value "file" that Get Many returns for each file.');
	}
	const binaryPropertyName = field(ctx, 'binaryPropertyName', 'data');
	return await runOld(ctx, runFile, 'download', { fileObject, fileKey, binaryPropertyName });
};

export const getFiles: Operation = async (ctx) => {
	const files = await runOld(ctx, runFile, 'getMany', await ownerOf(ctx));
	return files.map(({ json }) => ({
		json: { file: `${String(json.type)}/${String(json.Ref_Key)}`, ...json },
	}));
};

export const uploadFile: Operation = async (ctx) =>
	await runOld(ctx, runFile, 'upload', {
		...(await ownerOf(ctx)),
		binaryPropertyName: field(ctx, 'binaryPropertyName', 'data'),
		fileName: field(ctx, 'fileName'),
	});

/** One list of the form as the parameters and the filters of the report. */
async function reportRows(ctx: ActionContext, name: string) {
	const rows = filterForm(ctx);
	const parameters: Row[] = [];
	const filters: Row[] = [];
	if (rows.length === 0) return { parameters, filters };
	const about = await extensionRequest(ctx.client, 'GET', 'report', { query: [['name', name]] });
	const find = (list: unknown, wanted: unknown) =>
		Array.isArray(list) ? list.filter(isRow).find((one) => one.name === wanted) : undefined;
	for (const row of rows) {
		const wanted = textOf(row.field);
		if (wanted === '') throw invalid('Choose a field in each filter.');
		const parameter = find(about.parameters, wanted);
		const known = parameter ?? find(about.filterFields, wanted);
		const { operator } = row;
		const empty = operator === 'empty' || operator === 'notEmpty';
		const given: Row = empty
			? { field: wanted, operator, value: '', fixed: true }
			: { field: wanted, operator, value: reportValue(ctx, row.value, known) };
		if (parameter === undefined || (operator !== 'eq' && find(about.filterFields, wanted))) {
			if (empty) await requireExtension(ctx.client, '1.2.0');
			filters.push(...(empty ? [given] : wholeDays(ctx, given, known)));
		} else if (operator === 'eq' || operator === 'empty') {
			parameters.push({ ...given, name: wanted });
		} else throw invalid(`${wanted} is a setting of the report. Use Equals for it.`);
	}
	return { parameters, filters };
}

const hasType = ({ types }: Row, name: string) => Array.isArray(types) && types.includes(name);
/** An extension before 1.2.0 does not say which fields are dates. */
const isDate = (about: Row) => hasType(about, 'date') || hasType(about, 'dateTime');

/** A day without a time is the whole day, as in Filters elsewhere. A report has no "or", so no day can be left out. */
function wholeDays(ctx: ActionContext, given: Row, about: Row = {}): Row[] {
	if (!isDate(about)) return [given];
	const row = { ...given, type: 'Edm.DateTime' } as FilterRow;
	const { value, until } = wholeDay(row, ctx.timeZone);
	const { field: name, operator } = given;
	const plain = operator === 'ne' && hasType(about, 'date');
	if (until === undefined || plain) return [{ ...given, value }];
	if (operator === 'eq') {
		return [
			{ field: name, operator: 'ge', value },
			{ field: name, operator: 'le', value: until },
		];
	}
	throw invalid(
		`${textOf(name)}: a report cannot leave out one day. Use Less Than for the days before it, or Greater Than for the days after it.`,
	);
}

/** A 1C link as key, with the kind where the field takes several; a value of a list also by its title. */
function reportValue(ctx: ActionContext, value: unknown, about: Row = {}): unknown {
	const link = typeof value === 'string' ? fromLink(value) : undefined;
	if (link !== undefined) {
		const { types } = about;
		const single = Array.isArray(types) && types.length === 1;
		return single ? link.key : `${link.set}/${link.key}`;
	}
	if (isDate(about)) return periodTime(value, ctx.timeZone);
	const text = textOf(value).toLowerCase();
	const values = Array.isArray(about.values) ? about.values.filter(isRow) : [];
	return values.find(({ title }) => textOf(title).toLowerCase() === text)?.value ?? value;
}

export const runReport: Operation = async (ctx) => {
	const report = objectOf(ctx, 'report', 'report');
	const { start, end } = periodOf(ctx);
	const { parameters, filters } = await reportRows(ctx, report);
	const run = runOld(ctx, runOldReport, 'run', {
		report,
		reportVariant: field(ctx, 'settings'),
		reportStart: start,
		reportEnd: end,
		reportFormat: field(ctx, 'format', 'rows'),
		reportParameters: { parameters },
		reportFilters: { conditions: filters },
		returnAll: field(ctx, 'returnAll', false),
		limit: field(ctx, 'limit', null),
		binaryPropertyName: field(ctx, 'binaryPropertyName', 'data'),
	});
	return await run.catch(async (error: unknown) => {
		// An older extension takes only the key of a record, and does not say which fields are links.
		if (/ is not a record key\.$/.test((error as Error).message)) {
			await requireExtension(ctx.client, '1.2.0');
		}
		throw error;
	});
};

export const runQuery: Operation = async (ctx) => {
	const queryParameters = field(ctx, 'parameters', {});
	if (readRows(ctx, 'parameters', 'parameters', 'Parameters').length > 0) {
		await requireExtension(ctx.client, '1.2.0');
	}
	const values = {
		queryText: field(ctx, 'queryText'),
		queryParameters,
		untyped: true,
		returnAll: field(ctx, 'returnAll', false),
		limit: field(ctx, 'limit', null),
	};
	const typed = { queryParameters: ctx.fn.getNode().parameters.parameters };
	return await runOld(ctx, runOldQuery, 'run', values, typed);
};

export const callHttpService: Operation = async (ctx) =>
	await runOld(ctx, runHttpService, 'call', {
		method: field(ctx, 'method', 'GET'),
		path: field(ctx, 'path'),
		queryParameters: field(ctx, 'parameters', {}),
		body: field(ctx, 'body'),
		responseFormat: field(ctx, 'responseFormat', 'auto'),
		binaryPropertyName: field(ctx, 'binaryPropertyName', 'data'),
	});

export const checkConnection: Operation = async (ctx) => {
	const [{ json }] = await runOld(ctx, runMetadata, 'checkConnection', {});
	const { problems, ...rest } = json;
	return [{ json: { problems, ...rest } }];
};

export const getEventLog: Operation = async (ctx) => {
	await requireExtension(ctx.client, '1.2.0');
	const start = textOf(periodTime(field(ctx, 'start'), ctx.timeZone));
	const from =
		start === ''
			? nowLocal(ctx.timeZone, new Date(Date.now() - 24 * 60 * 60_000))
			: periodMoment(start, 'start');
	const query: Array<[string, string]> = [
		['from', from],
		['limit', String(limitOf(false, field(ctx, 'limit', 50), MAX_LIMIT))],
	];
	if (yes(field(ctx, 'onlyErrors', true))) query.push(['errors', '1']);
	for (const name of ['event', 'user']) {
		const value = textOf(field(ctx, name));
		if (value !== '') query.push([name, value]);
	}
	const { entries } = await extensionRequest(ctx.client, 'GET', 'eventlog', { query });
	if (!Array.isArray(entries)) throw oneCError('BAD_RESPONSE');
	return entries.filter(isRow).map((json) => ({ json: json as IDataObject }));
};

export const runCommand: Operation = async (ctx) => {
	await requireExtension(ctx.client, '1.2.0');
	const id = textOf(field(ctx, 'command'));
	if (id === '') throw invalid('Choose the command.');
	const parameters: Row = {};
	for (const { name, value } of readRows(ctx, 'parameters', 'parameters', 'Parameters')) {
		if (textOf(name) === '') throw invalid('Give each parameter the name that the command knows.');
		parameters[textOf(name)] = untyped(ctx, value);
	}
	const given = field(ctx, 'records');
	const list: unknown[] = Array.isArray(given) ? given : textOf(given).split(/[,;\n]+/);
	const wanted = list.filter((one) => textOf(one) !== '');
	const type = wanted.length > 0 ? objectOf(ctx, 'object', 'object of the records') : '';
	const records = wanted.map((one) => ({ type, id: idFor(type, one, 'Records') }));
	const body = { id, parameters, records };
	// It may have run although the answer was lost, and only its author knows whether it may run twice.
	const json = await extensionRequest(ctx.client, 'POST', 'command', { body }).catch(
		(error: unknown) => unanswered(error, 'Check in 1C before you run it again.'),
	);
	return [{ json: json as IDataObject }];
};

/** The model, or why there is none: a 1C without a web server has no OData, and the extension still knows its objects. */
async function modelOr(ctx: ActionContext): Promise<{ model?: ODataModel; error?: OneCError }> {
	return await ctx.model().then(
		(model) => ({ model }),
		(error: unknown) => {
			if (error instanceof OneCError) return { error };
			throw error;
		},
	);
}

/** The entries of the list that stand for all objects of a kind. */
const ALL = new Map([
	['*Catalog', /^Catalog_/],
	['*Document', /^Document_/],
	['*Register', /^(?:Information|Accumulation|Accounting|Calculation)Register_/],
]);

export const publishObjects: Operation = async (ctx) => {
	await requireExtension(ctx.client, '1.2.0');
	const given = field(ctx, 'publish', []);
	if (!Array.isArray(given) || given.length === 0) throw invalid('Choose what to publish.');
	const { model } = await modelOr(ctx);
	const objects = new Set<string>();
	for (const name of given.map(String)) {
		const all = ALL.get(name);
		if (all === undefined) {
			objects.add(name);
			continue;
		}
		const known = await describeList(ctx.client, model ?? ctx.root);
		if (known === undefined) {
			throw oneCError('UNAVAILABLE', {
				message: '1C did not give the list of its objects. Run the node again.',
			});
		}
		for (const { name: one, technical, off } of known.values()) {
			const wanted = all.test(one) && !technical && !off;
			if (wanted && !model?.entitySets.has(one)) objects.add(one);
		}
	}
	if (objects.size === 0) {
		return [{ json: { saved: false, message: 'All of these objects are published already.' } }];
	}
	const dryRun = yes(field(ctx, 'previewOnly', true));
	const body = { objects: [...objects], dryRun };
	const answer = await extensionRequest(ctx.client, 'POST', 'publish', { body });
	if (!dryRun) forgetModel(ctx.client);
	const count = Array.isArray(answer.added) ? answer.added.length : 0;
	const what = count === 1 ? 'this object' : `these ${count} objects`;
	const message = `Nothing was saved. Turn off Preview Only to publish ${what}.`;
	return [{ json: { ...answer, ...(dryRun && count > 0 ? { message } : {}) } as IDataObject }];
};

const REPORT = 'Report_';

async function listAll(ctx: ActionContext): Promise<INodeExecutionData[]> {
	const { model, error } = await modelOr(ctx);
	const known = await describeList(ctx.client, model ?? ctx.root);
	if (known === undefined && error !== undefined) throw error;
	const names = new Set([...(known?.keys() ?? []), ...(model ? objectSets(model) : [])]);
	const objects = [...names].map((name) => {
		const about = known?.get(name);
		const plain = name.slice(name.indexOf('_') + 1);
		return {
			name,
			title: about && about.title !== plain ? about.title : titleOf(name),
			kind: setKind(name),
			published: model?.entitySets.has(name) === true,
			...(known ? { create: about?.create === true, update: about?.update === true } : {}),
		};
	});
	const reports = await extensionRequest(ctx.client, 'GET', 'reports').then(
		(answer) => (Array.isArray(answer.reports) ? answer.reports.filter(isRow) : []),
		// Without the extension, or without reports in this 1C, the rest of the list still helps.
		() => [],
	);
	return [
		...objects.map((json) => ({ json })),
		...reports.map(({ name, title }) => ({
			json: { name: REPORT + String(name), title: String(title), kind: 'report' },
		})),
	];
}

export const describe: Operation = async (ctx) => {
	const name = textOf(field(ctx, 'object'));
	if (name === '') return await listAll(ctx);
	if (name.startsWith(REPORT)) {
		return await runOld(ctx, runOldReport, 'describe', { report: name.slice(REPORT.length) });
	}
	const { model, error } = await modelOr(ctx);
	const kind = setKind(name);
	const query: Array<[string, string]> = [['type', name]];
	const forms = ['catalog', 'document'].includes(kind)
		? await extensionRequest(ctx.client, 'GET', 'printforms', { query }).then(
				({ printForms }) => printForms,
				() => [],
			)
		: [];
	if (model?.entitySets.has(name)) {
		const views = Object.keys(TABLES).filter((view) => findFunction(model, name, TABLES[view]));
		const json = {
			name,
			kind,
			published: true,
			...(await objectInfo(ctx.client, model, name)),
			printForms: forms,
			views: kind.endsWith('Register') ? [...views, 'records'] : [],
		};
		return [{ json: json as unknown as IDataObject }];
	}
	const about = await describeObject(ctx.client, model ?? ctx.root, name);
	if (about === undefined && model !== undefined) entityTypeOf(model, name);
	if (about === undefined) throw error ?? oneCError('NAME_NOT_FOUND');
	const json = { ...about, kind, published: false, printForms: forms };
	return [{ json: json as unknown as IDataObject }];
};
