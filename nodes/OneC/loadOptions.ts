import type {
	FieldType,
	ILoadOptionsFunctions,
	INodePropertyOptions,
	ResourceMapperField,
	ResourceMapperFields,
} from 'n8n-workflow';
import { normalizeCredentials } from '../shared/credentials';
import { extensionRequest } from '../shared/extension';
import { isRow, oneCError, toNodeError } from '../shared/odata/errors';
import { NUMERIC_TYPES } from '../shared/odata/literals';
import type { SetKind } from '../shared/odata/metadata';
import {
	entityTypeOf,
	findFunction,
	functionFields,
	getModel,
	isRecordTypeSet,
	isTabularSection,
	navigationTargetSet,
	OBJECT_KINDS,
	READABLE_KINDS,
	registerRecordSet,
	setKind,
	TABLES,
	tabularSections,
	withFreshNames,
} from '../shared/odata/metadata';
import { linksOf, NAME_SUFFIX } from '../shared/odata/names';
import { fetchRows } from '../shared/odata/paging';
import { entityPath } from '../shared/odata/url';
import type {
	ClientContext,
	EdmFunction,
	EdmProperty,
	ODataModel,
	OneCCredentials,
} from '../shared/types';

import { isWritableField } from './actions/record';
import { isWritable, totalsDimensions } from './actions/register';

type Option = INodePropertyOptions & { name: string; value: string; description: string };

// The default names of section 7 come first, so the usual choice is at the top of each list.
const DEFAULT_NAMES = [
	'Catalog_Номенклатура',
	'AccumulationRegister_ТоварыНаСкладах',
	'InformationRegister_ЦеныНоменклатуры',
	'AccountingRegister_Хозрасчетный',
	'ChartOfAccounts_Хозрасчетный',
	'Ref_Key',
	'Description',
	'Code',
	'Артикул',
	'Number',
	'Date',
	'Posted',
	'Номенклатура',
	'Склад',
	'ВидЦены',
	'ВНаличииBalance',
	'КоличествоBalanceDr',
	'Цена',
];

// 7.6: a value list shows at most this many catalog rows.
const MAX_OPTION_ROWS = 500;

/** The node's OData credential, normalised; a bad address is CONFIGURATION with its fixed reason. */
export async function readCredentials(
	fn: Pick<ILoadOptionsFunctions, 'getCredentials'>,
): Promise<OneCCredentials> {
	const raw = await fn.getCredentials('oneCODataApi');
	try {
		return normalizeCredentials(raw);
	} catch (error) {
		throw oneCError('CONFIGURATION', { message: (error as Error).message });
	}
}

// The UI value as stored: an expression cannot be resolved here, so it lists nothing. Version 2 keeps the less used
// fields in the Options list, and there only when the user added them, so their default is given here.
function current(fn: ILoadOptionsFunctions, name: string, fallback?: string): string | undefined {
	const value =
		fn.getCurrentNodeParameter(name) ?? fn.getCurrentNodeParameter(`options.${name}`) ?? fallback;
	return typeof value === 'string' && value !== '' && !value.startsWith('=') ? value : undefined;
}

function rank(name: string): number {
	const at = DEFAULT_NAMES.indexOf(name);
	return at === -1 ? DEFAULT_NAMES.length : at;
}

/** Asks 1C for a list or a form of the editor. */
export async function askOneC<T>(
	fn: ILoadOptionsFunctions,
	work: (client: ClientContext) => Promise<T>,
): Promise<T> {
	try {
		const client: ClientContext = { fn, creds: await readCredentials(fn), toolMode: false };
		return await withFreshNames(client, async () => await work(client));
	} catch (error) {
		// Tool-mode rendering: our fixed message only, no 1C free text and no request options.
		throw toNodeError(fn, error, 0, true);
	}
}

async function load(
	fn: ILoadOptionsFunctions,
	list: (model: ODataModel, client: ClientContext) => Option[] | Promise<Option[]>,
): Promise<INodePropertyOptions[]> {
	const options = await askOneC(fn, async (client) => await list(await getModel(client), client));
	return options.sort((a, b) => rank(a.name) - rank(b.name) || a.name.localeCompare(b.name));
}

function setOptions(model: ODataModel, keep: (set: string) => boolean): Option[] {
	return [...model.entitySets.keys()].filter(keep).map((set) => ({
		name: set,
		value: set,
		description: isTabularSection(model, set) ? `${setKind(set)} tabular section` : setKind(set),
	}));
}

function fieldOptions(fields: EdmProperty[]): Option[] {
	return fields
		.filter((field) => !field.type.startsWith('Collection('))
		.map((field) => ({ name: field.name, value: field.name, description: field.type }));
}

/** The fields a node can return: those of 1C, and the names of its links. */
function readableOptions(fields: EdmProperty[]): Option[] {
	const types = new Map(fields.map((field) => [field.name, field.type]));
	const names = linksOf(types).map((link) => link + NAME_SUFFIX);
	return [
		...fieldOptions(fields),
		...names
			.filter((name) => !types.has(name))
			.map((name) => ({ name, value: name, description: 'Name of the linked record' })),
	];
}

function registerFunction(
	model: ODataModel,
	register: string,
	operation: string | undefined,
): EdmFunction | undefined {
	entityTypeOf(model, register);
	const name = TABLES[operation ?? ''];
	if (name === undefined) return undefined;
	const found = findFunction(model, register, name);
	if (!found) throw oneCError('NOT_SUPPORTED', { message: `This register has no ${name} table.` });
	return found.fn;
}

function registerFields(
	model: ODataModel,
	register: string,
	fn: EdmFunction | undefined,
): EdmProperty[] {
	return fn
		? functionFields(model, fn)
		: entityTypeOf(model, registerRecordSet(model, register)).properties;
}

async function balanceFields(
	fn: ILoadOptionsFunctions,
	registerParameter: string,
): Promise<INodePropertyOptions[]> {
	const register = current(fn, registerParameter);
	if (register === undefined) return [];
	return await load(fn, (model) =>
		fieldOptions(registerFields(model, register, registerFunction(model, register, 'balance'))),
	);
}

// The catalog behind a register dimension: its navigation property on the record set (7.6).
async function dimensionValues(
	fn: ILoadOptionsFunctions,
	registerParameter: string,
	dimensionParameter: string,
	usual: string,
): Promise<INodePropertyOptions[]> {
	const register = current(fn, registerParameter);
	const dimension = current(fn, dimensionParameter, usual);
	if (register === undefined || dimension === undefined) return [];
	return await load(fn, async (model, client) => {
		entityTypeOf(model, register);
		const catalog = navigationTargetSet(model, registerRecordSet(model, register), dimension);
		if (catalog === undefined) {
			throw oneCError('NAME_NOT_FOUND', {
				message: `${register} has no dimension ${dimension} that refers to a catalog in the 1C metadata.`,
			});
		}
		// Register rows hold elements only, so a chosen folder would match no row.
		const hasFolders = entityTypeOf(model, catalog).properties.some((p) => p.name === 'IsFolder');
		const rows = await fetchRows(
			client,
			entityPath(catalog),
			[
				['$select', 'Ref_Key,Description'],
				[
					'$filter',
					hasFolders ? 'DeletionMark eq false and IsFolder eq false' : 'DeletionMark eq false',
				],
				['$orderby', 'Description asc,Ref_Key asc'],
			],
			MAX_OPTION_ROWS,
		);
		return rows
			.filter((row) => typeof row.Ref_Key === 'string')
			.map((row) => {
				const key = row.Ref_Key as string;
				const label =
					typeof row.Description === 'string' && row.Description ? row.Description : key;
				return { name: label, value: key, description: key };
			});
	});
}

export async function getObjectSets(this: ILoadOptionsFunctions): Promise<INodePropertyOptions[]> {
	// The extension records changes of these two kinds only.
	const byExtension = current(this, 'watch') === 'extension';
	const kinds = byExtension ? new Set<SetKind>(['catalog', 'document']) : OBJECT_KINDS;
	return await load(this, (model) =>
		setOptions(model, (set) => kinds.has(setKind(set)) && !isTabularSection(model, set)),
	);
}

export async function getDocumentSets(
	this: ILoadOptionsFunctions,
): Promise<INodePropertyOptions[]> {
	return await load(this, (model) =>
		setOptions(model, (set) => setKind(set) === 'document' && !isTabularSection(model, set)),
	);
}

export async function getRegisterSets(
	this: ILoadOptionsFunctions,
): Promise<INodePropertyOptions[]> {
	const operation = current(this, 'operation') ?? '';
	const table = TABLES[operation];
	return await load(this, (model) =>
		setOptions(model, (set) => {
			if (!READABLE_KINDS.has(setKind(set)) || isRecordTypeSet(set)) return false;
			if (operation === 'saveRow' || operation === 'deleteRow') return isWritable(model, set);
			return table === undefined || findFunction(model, set, table) !== undefined;
		}),
	);
}

/** Every published set, for Describe Object. */
export async function getEntitySets(this: ILoadOptionsFunctions): Promise<INodePropertyOptions[]> {
	return await load(this, (model) => setOptions(model, () => true));
}

export async function getFields(this: ILoadOptionsFunctions): Promise<INodePropertyOptions[]> {
	// The polling trigger names its set documentType.
	const set = current(this, 'entitySet') ?? current(this, 'documentType');
	if (set === undefined) return [];
	return await load(this, (model) => fieldOptions(entityTypeOf(model, set).properties));
}

export async function getReadableFields(
	this: ILoadOptionsFunctions,
): Promise<INodePropertyOptions[]> {
	const set = current(this, 'entitySet');
	if (set === undefined) return [];
	return await load(this, (model) => readableOptions(entityTypeOf(model, set).properties));
}

export async function getStringFields(
	this: ILoadOptionsFunctions,
): Promise<INodePropertyOptions[]> {
	const set =
		current(this, 'resource') === 'product'
			? current(this, 'itemsCatalog', 'Catalog_Номенклатура')
			: current(this, 'entitySet');
	if (set === undefined) return [];
	return await load(this, (model) =>
		fieldOptions(entityTypeOf(model, set).properties.filter((f) => f.type === 'Edm.String')),
	);
}

export async function getTabularSections(
	this: ILoadOptionsFunctions,
): Promise<INodePropertyOptions[]> {
	const set = current(this, 'entitySet');
	if (set === undefined) return [];
	return await load(this, (model) => {
		entityTypeOf(model, set);
		return tabularSections(model, set).map((section) => ({
			name: section.name,
			value: section.name,
			description: `${section.fields.length} fields`,
		}));
	});
}

async function fieldsOfRegister(
	fn: ILoadOptionsFunctions,
	toOptions: (fields: EdmProperty[]) => Option[],
): Promise<INodePropertyOptions[]> {
	const register = current(fn, 'register');
	if (register === undefined) return [];
	const operation = current(fn, 'operation');
	return await load(fn, (model) =>
		toOptions(registerFields(model, register, registerFunction(model, register, operation))),
	);
}

export async function getRegisterFields(
	this: ILoadOptionsFunctions,
): Promise<INodePropertyOptions[]> {
	return await fieldsOfRegister(this, fieldOptions);
}

export async function getReadableRegisterFields(
	this: ILoadOptionsFunctions,
): Promise<INodePropertyOptions[]> {
	return await fieldsOfRegister(this, readableOptions);
}

export async function getDimensions(this: ILoadOptionsFunctions): Promise<INodePropertyOptions[]> {
	const register = current(this, 'register');
	if (register === undefined) return [];
	const operation = current(this, 'operation');
	return await load(this, (model) => {
		const fn = registerFunction(model, register, operation);
		if (fn === undefined) return [];
		const fields = registerFields(model, register, fn);
		return totalsDimensions(model, register, fn).map((name) => ({
			name,
			value: name,
			description: fields.find((f) => f.name === name || f.name === `${name}_Key`)?.type ?? '',
		}));
	});
}

export async function getBalanceFields(
	this: ILoadOptionsFunctions,
): Promise<INodePropertyOptions[]> {
	return await balanceFields(this, 'stockRegister');
}

export async function getAccountingBalanceFields(
	this: ILoadOptionsFunctions,
): Promise<INodePropertyOptions[]> {
	return await balanceFields(this, 'accountingRegister');
}

export async function getWarehouses(this: ILoadOptionsFunctions): Promise<INodePropertyOptions[]> {
	return await dimensionValues(this, 'stockRegister', 'stockWarehouseDimension', 'Склад');
}

export async function getPriceTypes(this: ILoadOptionsFunctions): Promise<INodePropertyOptions[]> {
	return await dimensionValues(this, 'priceRegister', 'priceTypeDimension', 'ВидЦены');
}

/** A list the 1C extension gives, in its own order. */
export async function fromExtension(
	fn: ILoadOptionsFunctions,
	action: string,
	list: string,
	query: Array<[string, string]> = [],
): Promise<INodePropertyOptions[]> {
	return await askOneC(fn, async (client) => {
		const answer = await extensionRequest(client, 'GET', action, { query });
		const entries = answer[list];
		if (!Array.isArray(entries)) throw oneCError('BAD_RESPONSE');
		return entries.filter(isRow).map((entry) => {
			const value = String(entry.id ?? entry.name);
			return { name: String(entry.title || value), value, description: value };
		});
	});
}

export async function getReports(this: ILoadOptionsFunctions): Promise<INodePropertyOptions[]> {
	const reports = await fromExtension(this, 'reports', 'reports');
	return reports.sort((a, b) => a.name.localeCompare(b.name));
}

export async function getReportVariants(
	this: ILoadOptionsFunctions,
): Promise<INodePropertyOptions[]> {
	const report = current(this, 'report');
	if (report === undefined) return [];
	const variants = await fromExtension(this, 'report', 'variants', [['name', report]]);
	// The empty default must be in the list too, or the editor shows it as an error.
	return [{ name: 'Standard', value: '', description: 'As 1C opens the report' }, ...variants];
}

export async function getReportParameters(
	this: ILoadOptionsFunctions,
): Promise<INodePropertyOptions[]> {
	const report = current(this, 'report');
	if (report === undefined) return [];
	return await fromExtension(this, 'report', 'parameters', [['name', report]]);
}

export async function getReportFilterFields(
	this: ILoadOptionsFunctions,
): Promise<INodePropertyOptions[]> {
	const report = current(this, 'report');
	if (report === undefined) return [];
	return await fromExtension(this, 'report', 'filterFields', [['name', report]]);
}

export async function getPrintForms(this: ILoadOptionsFunctions): Promise<INodePropertyOptions[]> {
	const type = current(this, 'entitySet');
	if (type === undefined) return [];
	return await fromExtension(this, 'printforms', 'printForms', [['type', type]]);
}

/** The form opens with this many fields; the others, and those that 1C fills itself, are under Add Field. */
const FORM_FIELDS = 12;
/** The label of a table names so many of its columns. */
const TABLE_COLUMNS = 8;
const FILLED_BY_1C = new Set(['Number', 'Code']);

function formType(type: string): FieldType {
	if (NUMERIC_TYPES.has(type)) return 'number';
	return type === 'Edm.Boolean' ? 'boolean' : 'string';
}

/** The fields of the chosen object for the form of Create and Update. */
export async function getRecordColumns(this: ILoadOptionsFunctions): Promise<ResourceMapperFields> {
	const set = current(this, 'entitySet');
	if (set === undefined) return { fields: [] };
	return await askOneC(this, async (client) => {
		const model = await getModel(client);
		entityTypeOf(model, set);
		const tables = new Map(
			tabularSections(model, set).map((section) => [
				section.name,
				section.fields
					.filter(({ name }) => name !== 'Ref_Key' && name !== 'LineNumber')
					.map(({ name }) => name.replace(/_Key$/, '')),
			]),
		);
		const column = (id: string, displayName: string, type: FieldType): ResourceMapperField => ({
			id,
			displayName,
			type,
			required: false,
			defaultMatch: false,
			display: true,
		});
		const properties = entityTypeOf(model, set).properties.filter(
			({ name }) => isWritableField(setKind(set), name) && name !== 'IsFolder',
		);
		const names = new Set(properties.map(({ name }) => name));
		const fields = properties.map(({ name, type }) => {
			const columns = tables.get(name);
			if (columns !== undefined) {
				const shown = columns.slice(0, TABLE_COLUMNS).join(', ');
				const more = columns.length > TABLE_COLUMNS ? ' …' : '';
				return column(name, `${name} (list of rows: ${shown}${more})`, 'array');
			}
			if (type === 'Edm.Guid' && name.endsWith('_Key')) {
				return column(name, `${name.slice(0, -4)} (name or code)`, 'string');
			}
			if (names.has(`${name}_Type`)) return column(name, `${name} (key)`, 'string');
			if (name.endsWith('_Type') && names.has(name.slice(0, -'_Type'.length))) {
				return column(name, `${name} (such as StandardODATA.Document_…)`, 'string');
			}
			return column(name, name, type === 'Edm.DateTime' ? 'dateTime' : formType(type));
		});
		fields.sort((a, b) => rank(a.id) - rank(b.id));
		const updating = current(this, 'operation') === 'update';
		const usual = fields.filter(({ id }) => !FILLED_BY_1C.has(id)).slice(0, FORM_FIELDS);
		// A link of several kinds needs its kind, which 1C lists at the end.
		const shown = new Set(usual.flatMap(({ id }) => [id, `${id}_Type`]));
		return {
			fields: fields.map((field) => ({ ...field, removed: updating || !shown.has(field.id) })),
			// n8n shows it whenever Map Automatically hides the fields, so it is only given where there are none.
			emptyFieldsNotice:
				fields.length === 0 ? 'This object has no fields that can be written.' : '',
		};
	});
}

export const loadOptions = {
	getObjectSets,
	getDocumentSets,
	getRegisterSets,
	getEntitySets,
	getFields,
	getReadableFields,
	getStringFields,
	getTabularSections,
	getRegisterFields,
	getReadableRegisterFields,
	getDimensions,
	getBalanceFields,
	getAccountingBalanceFields,
	getWarehouses,
	getPriceTypes,
	getReports,
	getReportVariants,
	getReportParameters,
	getReportFilterFields,
	getPrintForms,
};
