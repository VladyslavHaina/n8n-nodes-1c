import { objectInfo } from '../../shared/describe';
import { invalid } from '../../shared/odata/errors';
import { buildFilter, wholeDay } from '../../shared/odata/filter';
import { nowLocal, NUMERIC_TYPES, stringLiteral } from '../../shared/odata/literals';
import {
	entityTypeOf,
	fieldTypes,
	findFunction,
	functionFields,
	registerRecordSet,
	TABLES,
	typesOf,
} from '../../shared/odata/metadata';
import { resolveFilters } from '../../shared/odata/path';
import type { ActionContext, FilterRow, ODataModel } from '../../shared/types';
import type { Row } from '../actions/common';
import { textOf } from '../actions/common';
import { accountCodes, runRegister } from '../actions/register';
import { fieldRules } from '../actions/values';
import type { Operation } from './form';
import { field, filterForm, formData, periodOf, runOld } from './form';
import {
	allowedRows,
	chosenNames,
	isSimplified,
	firstOf,
	leftOut,
	objectOf,
	orZero,
	simplified,
	sortForm,
	sortRows,
} from './records';

export const TOTALS = new Set(['balance', 'turnovers', 'balanceAndTurnovers']);
const FIRST_DAY = '0001-01-01T00:00:00';

/** What Automatic reads: the balance where there is one, else the turnovers, the latest values or all rows. */
export function automaticView(model: ODataModel, register: string): string {
	const views = ['balance', 'turnovers', 'sliceLast'];
	return views.find((view) => findFunction(model, register, TABLES[view])) ?? 'records';
}

function fieldsOf(model: ODataModel, register: string, view: string): Map<string, string> {
	const table = TABLES[view];
	const found = table === undefined ? undefined : findFunction(model, register, table);
	return found
		? typesOf(functionFields(model, found.fn))
		: fieldTypes(model, registerRecordSet(model, register));
}

/** The period of the form, as each table of 1C takes it. */
function periodFor(ctx: ActionContext, view: string, types: Map<string, string>): Row {
	const { start, end } = periodOf(ctx);
	switch (view) {
		case 'balance':
			// A balance leaves out what moved at its very moment, so a whole day must stay a day.
			return { period: end?.replace(/T23:59:59$/, '') };
		case 'sliceLast':
			return { period: end };
		case 'sliceFirst':
			return { period: start };
		case 'turnovers':
		case 'balanceAndTurnovers':
			return { startPeriod: start ?? FIRST_DAY, endPeriod: end ?? nowLocal(ctx.timeZone) };
		case 'entries':
			return { startPeriod: start, endPeriod: end };
	}
	if (start === undefined && end === undefined) return {};
	const date = ['Period', 'Date'].find((name) => types.has(name));
	if (date === undefined) {
		throw invalid('These rows have no date in 1C. Set Period to All Until Now.');
	}
	const rows = [
		{ operator: 'ge', value: start },
		{ operator: 'le', value: end },
	].filter(({ value }) => value !== undefined);
	const conditions = rows.map((row) => ({ field: date, ...row }) as FilterRow);
	return { moreFilter: buildFilter(conditions, { fields: types }, 'and', { toolMode: false }) };
}

/** Account codes for rows and entries: the account may stand on either side. */
function onAccounts(codes: string[], types: Map<string, string>): string {
	const sides = ['Account', 'AccountDr', 'AccountCr'].filter((side) => types.has(`${side}_Key`));
	if (sides.length === 0) throw invalid('Account Codes can be used only for accounting registers.');
	return codes
		.flatMap((code) => sides.map((side) => `startswith(${side}/Code, ${stringLiteral(code)})`))
		.join(' or ');
}

export const getRows: Operation = async (ctx) => {
	const register = objectOf(ctx, 'register', 'register');
	const model = await ctx.model();
	entityTypeOf(model, register);
	const view = textOf(field(ctx, 'view')) || automaticView(model, register);
	const types = fieldsOf(model, register, view);
	const at = { model, set: register, types };
	const { rows } = await resolveFilters(ctx, model, register, types, filterForm(ctx));
	const { moreFilter, ...period } = periodFor(ctx, view, types);
	const codes = accountCodes(field(ctx, 'accountCodes'), 'Account Codes');
	const total = TOTALS.has(view);
	const accounts = codes.length > 0 && !total ? onAccounts(codes, types) : undefined;
	const more = [moreFilter, accounts].filter(Boolean).map((one) => `(${String(one)})`);
	const values: Row = {
		register,
		...period,
		resolvedFilters: rows.map((row) => wholeDay(row, ctx.timeZone)),
		resolvedSort: sortRows(await sortForm(ctx, at)),
		moreFilter: more.length > 0 ? more.join(' and ') : null,
		accountCodes: total ? codes.join(',') : '',
		dimensions: total ? field(ctx, 'dimensions', []) : [],
		combine: field(ctx, 'combine', 'and'),
		rawFilter: view === 'records' ? field(ctx, 'rawFilter') : '',
		fields: chosenNames(ctx, types),
		names: isSimplified(ctx),
		returnAll: field(ctx, 'returnAll', false),
		limit: field(ctx, 'limit', null),
		skip: view === 'records' ? field(ctx, 'skip', 0) : 0,
	};
	const operation = view === 'records' ? 'getRecords' : view;
	const items = await allowedRows(
		ctx,
		async (allowedOnly) => await runOld(ctx, runRegister, operation, { ...values, allowedOnly }),
	);
	return isSimplified(ctx) ? simplified(items, { added: [] }) : items;
};

async function writeRow(ctx: ActionContext, operation: string, parameter: string) {
	const register = objectOf(ctx, 'register', 'register');
	const model = await ctx.model();
	const form = formData(ctx, parameter);
	const info = await objectInfo(ctx.client, model, register);
	const isSave = operation === 'saveRow';
	// 1C would take 0 for a price or a rate that the input lacks. A key field has a refusal of its own.
	const { keys } = entityTypeOf(model, register);
	const numbers = info.fields.filter(
		({ field: own, type }) => NUMERIC_TYPES.has(type) && !keys.includes(own),
	);
	const lost = numbers.find(({ name }) => form.blank.has(name));
	if (isSave && lost !== undefined) throw invalid(`${lost.label} got nothing. ${orZero(form)}`);
	// The input may have it under a name that 1C does not know.
	const absent = numbers.filter(({ name }) => form.missing.has(name)).map(({ label }) => label);
	if (isSave && absent.length > 0 && form.unused.length > 0) {
		throw invalid(
			`${firstOf(absent)}: not in the input, which has ${firstOf(form.unused)}, and 1C does not know that. If it is the same, rename the input field. Else give ${firstOf(absent)} in More Fields (JSON), or take ${firstOf(form.unused)} out.`,
		);
	}
	const values = { register, row: form.data, fieldRules: fieldRules(info) };
	const items = await runOld(ctx, runRegister, operation, values);
	const notes = isSave ? leftOut(form) : [];
	if (notes.length === 0) return items;
	const [{ json }] = items;
	const known = Array.isArray(json._warnings) ? json._warnings : [];
	return [{ json: { ...json, _warnings: [...known, ...notes] as string[] } }];
}

export const saveRow: Operation = async (ctx) => await writeRow(ctx, 'saveRow', 'rowColumns');

export const deleteRow: Operation = async (ctx) => await writeRow(ctx, 'deleteRow', 'rowKeys');
