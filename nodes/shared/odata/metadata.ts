import { METADATA_CACHE_ENTRIES, METADATA_TTL_MS } from '../constants';
import type {
	ClientContext,
	EdmEntityType,
	EdmFunction,
	EdmProperty,
	ODataModel,
	XmlElement,
} from '../types';
import { parseXml } from '../xml/reader';
import { cancelSignalOf, mayHaveWritten, odataRequest } from './client';
import { OneCError, oneCError, PUBLISH_HINT } from './errors';
import { assertName } from './url';

export type { ODataModel } from '../types';

export type SetKind =
	| 'catalog'
	| 'document'
	| 'documentJournal'
	| 'constant'
	| 'exchangePlan'
	| 'chartOfCharacteristicTypes'
	| 'chartOfAccounts'
	| 'chartOfCalculationTypes'
	| 'informationRegister'
	| 'accumulationRegister'
	| 'accountingRegister'
	| 'calculationRegister'
	| 'businessProcess'
	| 'task'
	| 'unknown';

const SET_PREFIXES: Array<[string, SetKind]> = [
	['Catalog_', 'catalog'],
	['Document_', 'document'],
	['DocumentJournal_', 'documentJournal'],
	['Constant_', 'constant'],
	['ExchangePlan_', 'exchangePlan'],
	['ChartOfCharacteristicTypes_', 'chartOfCharacteristicTypes'],
	['ChartOfAccounts_', 'chartOfAccounts'],
	['ChartOfCalculationTypes_', 'chartOfCalculationTypes'],
	['InformationRegister_', 'informationRegister'],
	['AccumulationRegister_', 'accumulationRegister'],
	['AccountingRegister_', 'accountingRegister'],
	['CalculationRegister_', 'calculationRegister'],
	['BusinessProcess_', 'businessProcess'],
	['Task_', 'task'],
];

const COLLECTED = new Set([
	'EntityType',
	'ComplexType',
	'Association',
	'EntitySet',
	'FunctionImport',
	'EnumType',
]);

const lists = new WeakMap<ODataModel, string[][]>();

/** The lists of values that 1C has. $metadata does not say which field takes which. */
export function valueLists(model: ODataModel): string[][] {
	return lists.get(model) ?? [];
}

function unreadable(reason: string) {
	return oneCError('BAD_RESPONSE', {
		message: `Could not read the 1C $metadata document: ${reason}`,
	});
}

function attr(el: XmlElement, name: string): string {
	const value: string | undefined = el.attrs[name];
	return value ?? '';
}

function childrenNamed(el: XmlElement, name: string): XmlElement[] {
	return el.children.filter((child) => child.name === name);
}

function isCollection(type: string): boolean {
	return type.startsWith('Collection(');
}

function elementType(type: string): string {
	return /^Collection\((.*)\)$/.exec(type)?.[1] ?? type;
}

function stripNamespace(type: string, namespace: string): string {
	const inner = elementType(type);
	const prefix = `${namespace}.`;
	const short = namespace !== '' && inner.startsWith(prefix) ? inner.slice(prefix.length) : inner;
	return inner === type ? short : `Collection(${short})`;
}

function propertiesOf(el: XmlElement, namespace: string): EdmProperty[] {
	return childrenNamed(el, 'Property')
		.map((p) => ({
			name: attr(p, 'Name'),
			type: stripNamespace(attr(p, 'Type'), namespace),
			nullable: attr(p, 'Nullable') !== 'false',
		}))
		.filter((p) => p.name !== '');
}

function addFunction(model: ODataModel, el: XmlElement, name: string): void {
	const params = childrenNamed(el, 'Parameter').map((p) => ({
		name: attr(p, 'Name'),
		type: stripNamespace(attr(p, 'Type'), model.namespace),
	}));
	const binding = params.find((p) => p.name === 'bindingParameter');
	if (!binding) return;
	const fn: EdmFunction = {
		name,
		bindingType: binding.type,
		// The EDM default is true, and an unmarked function then stays POST-only (I5).
		sideEffecting: attr(el, 'IsSideEffecting') !== 'false',
		params: params.filter((p) => p !== binding && p.name !== ''),
	};
	const returnType = attr(el, 'ReturnType');
	if (returnType !== '') fn.returnType = stripNamespace(returnType, model.namespace);
	const list = model.functionsByBinding.get(binding.type);
	if (list) list.push(fn);
	else model.functionsByBinding.set(binding.type, [fn]);
}

function addElement(model: ODataModel, el: XmlElement): void {
	const name = attr(el, 'Name');
	if (name === '') return;
	const ns = model.namespace;
	switch (el.name) {
		case 'EntityType':
			model.entityTypes.set(name, {
				name,
				keys: childrenNamed(el, 'Key')
					.flatMap((key) => childrenNamed(key, 'PropertyRef').map((ref) => attr(ref, 'Name')))
					.filter((key) => key !== ''),
				properties: propertiesOf(el, ns),
				navigation: childrenNamed(el, 'NavigationProperty')
					.map((nav) => ({
						name: attr(nav, 'Name'),
						relationship: stripNamespace(attr(nav, 'Relationship'), ns),
						toRole: attr(nav, 'ToRole'),
					}))
					.filter((nav) => nav.name !== ''),
			});
			break;
		case 'ComplexType':
			model.complexTypes.set(name, propertiesOf(el, ns));
			break;
		case 'Association':
			model.associationEnds.set(
				name,
				new Map(
					childrenNamed(el, 'End').map((end): [string, string] => [
						attr(end, 'Role'),
						stripNamespace(attr(end, 'Type'), ns),
					]),
				),
			);
			break;
		case 'EntitySet':
			model.entitySets.set(name, stripNamespace(attr(el, 'EntityType'), ns));
			break;
		case 'FunctionImport':
			addFunction(model, el, name);
			break;
		case 'EnumType':
			lists.set(
				model,
				valueLists(model).concat([childrenNamed(el, 'Member').map((one) => attr(one, 'Name'))]),
			);
			break;
	}
}

export function parseMetadata(xml: string): ODataModel {
	const model: ODataModel = {
		namespace: '',
		entitySets: new Map(),
		entityTypes: new Map(),
		complexTypes: new Map(),
		associationEnds: new Map(),
		functionsByBinding: new Map(),
	};
	let root = '';
	try {
		parseXml(xml, {
			onOpen(name, attrs, path) {
				const value = (key: string): string => attrs[key] ?? '';
				if (path.length === 1) root = name;
				else if (name === 'Schema') model.namespace = value('Namespace');
			},
			collect: (name) => COLLECTED.has(name),
			onElement: (el) => addElement(model, el),
		});
	} catch (error) {
		throw unreadable(error instanceof Error ? `${error.message}.` : 'it is not well-formed XML.');
	}
	if (root !== 'Edmx') throw unreadable('it is not an EDMX document.');
	return model;
}

interface CachedModel {
	model: Promise<ODataModel>;
	/** Infinity while loading, so concurrent callers share the one request. */
	expiresAt: number;
}

const modelCache = new Map<string, CachedModel>();

/** The youngest description that is read again for the sake of a name it does not have. */
const REREAD_AFTER_MS = 60_000;

/** The next getModel reads the description from 1C again. */
export function forgetModel(ctx: ClientContext): void {
	modelCache.delete(ctx.creds.cacheKey);
}

/**
 * Runs `work`. When it refuses a name that the kept description does not have, the name may be new in 1C: the
 * description is then read again, at most once a minute, and `work` runs once more.
 */
export async function withFreshNames<T>(ctx: ClientContext, work: () => Promise<T>): Promise<T> {
	let failure: unknown;
	try {
		return await work();
	} catch (error) {
		failure = error;
	}
	// With an HTTP status it is 1C itself that does not know the name.
	const unknownName =
		failure instanceof OneCError && failure.code === 'NAME_NOT_FOUND' && !failure.httpStatus;
	const cached = modelCache.get(ctx.creds.cacheKey);
	const old = cached && cached.expiresAt - METADATA_TTL_MS + REREAD_AFTER_MS <= Date.now();
	if (!unknownName || !old || mayHaveWritten(ctx)) throw failure;
	forgetModel(ctx);
	return await work();
}

async function loadModel(ctx: ClientContext): Promise<ODataModel> {
	const res = await odataRequest(ctx, { method: 'GET', path: '$metadata', kind: 'metadata' });
	if (res.text === undefined) throw unreadable('it is not XML.');
	return parseMetadata(res.text);
}

export async function getModel(ctx: ClientContext): Promise<ODataModel> {
	let failure: unknown;
	try {
		return await cachedModel(ctx);
	} catch (error) {
		failure = error;
	}
	// A shared load runs under its first caller's cancel signal, so a caller that was not stopped loads again.
	const signal = cancelSignalOf(ctx);
	if (failure instanceof OneCError && failure.code === 'CANCELLED' && !signal?.aborted) {
		return await cachedModel(ctx);
	}
	throw failure;
}

async function cachedModel(ctx: ClientContext): Promise<ODataModel> {
	const key = ctx.creds.cacheKey;
	const cached = modelCache.get(key);
	// Deleting first moves the key to the end of the Map's order: the most recently used.
	modelCache.delete(key);
	if (cached && cached.expiresAt > Date.now()) {
		modelCache.set(key, cached);
		return await cached.model;
	}
	const entry: CachedModel = { model: loadModel(ctx), expiresAt: Infinity };
	modelCache.set(key, entry);
	for (const oldest of modelCache.keys()) {
		if (modelCache.size <= METADATA_CACHE_ENTRIES) break;
		modelCache.delete(oldest);
	}
	const drop = () => {
		if (modelCache.get(key) === entry) modelCache.delete(key);
	};
	void entry.model.then((model) => {
		entry.expiresAt = Date.now() + METADATA_TTL_MS;
		// Nothing is published yet, and somebody is about to change that.
		if (model.entitySets.size === 0) drop();
	}, drop);
	return await entry.model;
}

function typeOfSet(model: ODataModel, set: string): EdmEntityType | undefined {
	const typeName = model.entitySets.get(set);
	return typeName === undefined ? undefined : model.entityTypes.get(typeName);
}

function fieldsOfType(model: ODataModel, typeName: string): EdmProperty[] | undefined {
	return model.complexTypes.get(typeName) ?? model.entityTypes.get(typeName)?.properties;
}

/** The kinds whose entries are records with a Ref_Key. */
export const OBJECT_KINDS = new Set<SetKind>([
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

/** The kinds read as rows: registers, and the published tables that are neither registers nor records. */
export const READABLE_KINDS = new Set<SetKind>([
	...REGISTER_KINDS,
	'calculationRegister',
	'documentJournal',
	'constant',
]);

/** The virtual tables of registers, by the operation that reads them. */
export const TABLES: Readonly<Record<string, string>> = {
	sliceLast: 'SliceLast',
	sliceFirst: 'SliceFirst',
	balance: 'Balance',
	turnovers: 'Turnovers',
	balanceAndTurnovers: 'BalanceAndTurnovers',
	// Accounting entries with their analytics.
	entries: 'RecordsWithExtDimensions',
};

export function setKind(set: string): SetKind {
	return SET_PREFIXES.find(([prefix]) => set.startsWith(prefix))?.[1] ?? 'unknown';
}

export function entityTypeOf(model: ODataModel, set: string): EdmEntityType {
	assertName(set);
	const type = typeOfSet(model, set);
	if (type) return type;
	throw oneCError('NAME_NOT_FOUND', {
		message: `The entity set ${set} is not in the 1C metadata. ${PUBLISH_HINT}`,
	});
}

export function typesOf(fields: EdmProperty[]): Map<string, string> {
	return new Map(fields.map((field) => [field.name, field.type]));
}

/** The type of each field of an entity set. */
export function fieldTypes(model: ODataModel, set: string): Map<string, string> {
	return typesOf(entityTypeOf(model, set).properties);
}

export function isTabularSection(model: ODataModel, set: string): boolean {
	if (!model.entitySets.has(set)) return false;
	// Parent and section names may both contain _, so every split point is checked against the model.
	for (let at = set.indexOf('_'); at !== -1; at = set.indexOf('_', at + 1)) {
		const section = set.slice(at + 1);
		const parent = typeOfSet(model, set.slice(0, at));
		if (parent?.properties.some((p) => p.name === section && isCollection(p.type))) return true;
	}
	return false;
}

export function isRecordTypeSet(set: string): boolean {
	return set.endsWith('_RecordType');
}

/** The published sets that are objects of their own, not a table of one. */
export function objectSets(model: ODataModel): string[] {
	return [...model.entitySets.keys()].filter(
		(set) => !isRecordTypeSet(set) && !isTabularSection(model, set),
	);
}

export function functionsOf(model: ODataModel, set: string): EdmFunction[] {
	const typeName = model.entitySets.get(set);
	return typeName === undefined ? [] : (model.functionsByBinding.get(typeName) ?? []);
}

const isSlice = (name: string) => name === 'SliceLast' || name === 'SliceFirst';

// Real 1C declares SliceLast and SliceFirst on every information register, and answers them only on a periodic one.
function periodic(model: ODataModel, fn: EdmFunction): boolean {
	const fields = fieldsOfType(model, elementType(fn.returnType ?? ''));
	return fields === undefined || fields.some((field) => field.name === 'Period');
}

export function findFunction(
	model: ODataModel,
	set: string,
	name: string,
): { set: string; fn: EdmFunction } | undefined {
	for (const candidate of [set, `${set}_RecordType`]) {
		const fn = functionsOf(model, candidate).find((f) => f.name === name);
		if (fn) return isSlice(name) && !periodic(model, fn) ? undefined : { set: candidate, fn };
	}
	return undefined;
}

/** The set that a link points to, if it is published. For the virtual tables of a register, that of its rows. */
export function navigationTargetSet(
	model: ODataModel,
	set: string,
	navName: string,
): string | undefined {
	const navigation = [set, `${set}_RecordType`].flatMap(
		(name) => typeOfSet(model, name)?.navigation ?? [],
	);
	const named = (name: string) => navigation.find((n) => n.name === name);
	// A row with correspondence has AccountDr and AccountCr, or CurrencyDr and CurrencyCr, and its totals have Account,
	// Currency and CurrencyBalanced.
	const nav = named(navName) ?? named(`${navName.replace(/Balanced$/, '')}Dr`);
	const target = nav && model.associationEnds.get(nav.relationship)?.get(nav.toRole);
	if (target === undefined) return undefined;
	for (const [name, typeName] of model.entitySets) {
		if (typeName === target) return name;
	}
	return undefined;
}

export function compositeFields(type: EdmEntityType): Set<string> {
	const names = new Set(type.properties.map((p) => p.name));
	return new Set(
		type.properties
			.filter((p) => p.type === 'Edm.String' && names.has(`${p.name}_Type`))
			.map((p) => p.name),
	);
}

export function tabularSections(
	model: ODataModel,
	set: string,
): Array<{ name: string; rowType: string; fields: EdmProperty[] }> {
	return (typeOfSet(model, set)?.properties ?? [])
		.filter((p) => isCollection(p.type))
		.map((p) => {
			const rowType = elementType(p.type);
			return { name: p.name, rowType, fields: fieldsOfType(model, rowType) ?? [] };
		});
}

export function registerRecordSet(model: ODataModel, set: string): string {
	const records = `${set}_RecordType`;
	return model.entitySets.has(records) ? records : set;
}

export function functionFields(model: ODataModel, fn: EdmFunction): EdmProperty[] {
	const fields = fn.returnType && fieldsOfType(model, elementType(fn.returnType));
	if (fields) return fields;
	throw oneCError('NAME_NOT_FOUND', {
		message: `The result type of the 1C function ${fn.name} is not in the 1C metadata.`,
	});
}
