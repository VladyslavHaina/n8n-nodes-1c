import type { ILoadOptionsFunctions, INodePropertyOptions } from 'n8n-workflow';
import { normalizeCredentials } from '../shared/credentials';
import { oneCError, toNodeError } from '../shared/odata/errors';
import type { SetKind } from '../shared/odata/metadata';
import {
	entityTypeOf,
	findFunction,
	functionFields,
	getModel,
	isRecordTypeSet,
	isTabularSection,
	navigationTargetSet,
	registerDimensions,
	registerRecordSet,
	setKind,
	tabularSections,
} from '../shared/odata/metadata';
import { fetchRows } from '../shared/odata/paging';
import { entityPath } from '../shared/odata/url';
import type {
	ClientContext,
	EdmFunction,
	EdmProperty,
	ODataModel,
	OneCCredentials,
} from '../shared/types';

type Option = INodePropertyOptions & { name: string; value: string; description: string };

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

const REGISTER_KINDS = new Set<SetKind>([
	'informationRegister',
	'accumulationRegister',
	'accountingRegister',
]);

const FUNCTION_OF_OPERATION = new Map([
	['sliceLast', 'SliceLast'],
	['sliceFirst', 'SliceFirst'],
	['balance', 'Balance'],
	['turnovers', 'Turnovers'],
	['balanceAndTurnovers', 'BalanceAndTurnovers'],
]);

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

// The UI value as stored: an expression cannot be resolved here, so it lists nothing.
function current(fn: ILoadOptionsFunctions, name: string): string | undefined {
	const value = fn.getCurrentNodeParameter(name);
	return typeof value === 'string' && value !== '' && !value.startsWith('=') ? value : undefined;
}

function rank(name: string): number {
	const at = DEFAULT_NAMES.indexOf(name);
	return at === -1 ? DEFAULT_NAMES.length : at;
}

async function load(
	fn: ILoadOptionsFunctions,
	list: (model: ODataModel, client: ClientContext) => Option[] | Promise<Option[]>,
): Promise<INodePropertyOptions[]> {
	try {
		const client: ClientContext = { fn, creds: await readCredentials(fn), toolMode: false };
		const options = await list(await getModel(client), client);
		return options.sort((a, b) => rank(a.name) - rank(b.name) || a.name.localeCompare(b.name));
	} catch (error) {
		// Tool-mode rendering: our fixed message only, no 1C free text and no request options.
		throw toNodeError(fn, error, 0, true);
	}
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

function registerFunction(
	model: ODataModel,
	register: string,
	operation: string | undefined,
): EdmFunction | undefined {
	entityTypeOf(model, register);
	const name = FUNCTION_OF_OPERATION.get(operation ?? '');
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
): Promise<INodePropertyOptions[]> {
	const register = current(fn, registerParameter);
	const dimension = current(fn, dimensionParameter);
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
	return await load(this, (model) =>
		setOptions(model, (set) => OBJECT_KINDS.has(setKind(set)) && !isTabularSection(model, set)),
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
	return await load(this, (model) =>
		setOptions(model, (set) => REGISTER_KINDS.has(setKind(set)) && !isRecordTypeSet(set)),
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

export async function getStringFields(
	this: ILoadOptionsFunctions,
): Promise<INodePropertyOptions[]> {
	const set =
		current(this, 'resource') === 'product'
			? current(this, 'itemsCatalog')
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

export async function getRegisterFields(
	this: ILoadOptionsFunctions,
): Promise<INodePropertyOptions[]> {
	const register = current(this, 'register');
	if (register === undefined) return [];
	const operation = current(this, 'operation');
	return await load(this, (model) =>
		fieldOptions(registerFields(model, register, registerFunction(model, register, operation))),
	);
}

export async function getDimensions(this: ILoadOptionsFunctions): Promise<INodePropertyOptions[]> {
	const register = current(this, 'register');
	if (register === undefined) return [];
	const operation = current(this, 'operation');
	return await load(this, (model) => {
		const fn = registerFunction(model, register, operation);
		const fields = registerFields(model, register, fn);
		return registerDimensions(model, register, fn).map((name) => ({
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
	return await dimensionValues(this, 'stockRegister', 'stockWarehouseDimension');
}

export async function getPriceTypes(this: ILoadOptionsFunctions): Promise<INodePropertyOptions[]> {
	return await dimensionValues(this, 'priceRegister', 'priceTypeDimension');
}

export const loadOptions = {
	getObjectSets,
	getDocumentSets,
	getRegisterSets,
	getEntitySets,
	getFields,
	getStringFields,
	getTabularSections,
	getRegisterFields,
	getDimensions,
	getBalanceFields,
	getAccountingBalanceFields,
	getWarehouses,
	getPriceTypes,
};
