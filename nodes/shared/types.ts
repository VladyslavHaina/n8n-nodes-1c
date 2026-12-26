import type {
	IExecuteFunctions,
	ILoadOptionsFunctions,
	INodeExecutionData,
	IPollFunctions,
} from 'n8n-workflow';

export interface OneCCredentials {
	origin: string;
	basePath: string;
	odataRoot: string;
	hsRoot: string;
	username: string;
	password: string;
	access: 'read' | 'readWrite';
	virtualTableParameters: 'query' | 'path' | 'pathDoubled';
	/** The time zone of the 1C server; empty means the time zone of the workflow. */
	timeZone: string;
	cfAccess?: { id: string; secret: string };
	/** Set when the address is that of a 1C Connector. */
	connectorKey?: string;
	cacheKey: string;
}

export type RequestKind = 'data' | 'virtualTable' | 'metadata' | 'action' | 'hs';

export interface ClientContext {
	fn: IExecuteFunctions | ILoadOptionsFunctions | IPollFunctions;
	creds: OneCCredentials;
	toolMode: boolean;
}

export interface ODataRequest {
	method: 'GET' | 'POST' | 'PATCH' | 'DELETE';
	path: string;
	query?: Array<[string, string]>;
	body?: unknown;
	kind: RequestKind;
	ifMatch?: string;
	/** This write rests on a read before it, so after a lock the caller must read again, not send it again. */
	once?: boolean;
}

export interface ODataResponse {
	status: number;
	json?: unknown;
	text?: string;
	headers: Record<string, string>;
}

export type OneCErrorCode =
	| 'AUTH_FAILED'
	| 'ACCESS_DENIED'
	| 'NOT_FOUND'
	| 'NOT_PUBLISHED'
	| 'NAME_NOT_FOUND'
	| 'BAD_QUERY'
	| 'INVALID_VALUE'
	| 'ALREADY_EXISTS'
	| 'CONFLICT'
	| 'REFUSED_BY_1C'
	| 'NOT_SUPPORTED'
	| 'BUSY'
	| 'RATE_LIMITED'
	| 'UNAVAILABLE'
	| 'TIMEOUT'
	| 'UNREACHABLE'
	| 'TLS_ERROR'
	| 'REDIRECT_BLOCKED'
	| 'ACCESS_TOKEN_REJECTED'
	| 'BLOCKED_BY_N8N'
	| 'REQUEST_TOO_LARGE'
	| 'RESPONSE_TOO_LARGE'
	| 'UNEXPECTED_HTML'
	| 'BAD_RESPONSE'
	| 'SERVER_ERROR'
	| 'CANCELLED'
	| 'READ_ONLY'
	| 'TOOL_REFUSED'
	| 'INVALID_INPUT'
	| 'CONFIGURATION'
	| 'INTERNAL';

export type EdmType =
	| 'Edm.String'
	| 'Edm.Guid'
	| 'Edm.DateTime'
	| 'Edm.Boolean'
	| 'Edm.Int16'
	| 'Edm.Int32'
	| 'Edm.Int64'
	| 'Edm.Double'
	| 'Edm.Decimal'
	| 'Edm.Byte'
	| 'Edm.SByte'
	| 'Edm.Single'
	| string;

export interface EdmProperty {
	name: string;
	type: string;
	nullable: boolean;
}

export interface EdmEntityType {
	name: string;
	keys: string[];
	properties: EdmProperty[];
	navigation: Array<{ name: string; relationship: string; toRole: string }>;
}

export interface EdmFunction {
	name: string;
	bindingType?: string;
	sideEffecting: boolean;
	returnType?: string;
	params: Array<{ name: string; type: string }>;
}

export interface ODataModel {
	namespace: string;
	entitySets: Map<string, string>;
	entityTypes: Map<string, EdmEntityType>;
	complexTypes: Map<string, EdmProperty[]>;
	associationEnds: Map<string, Map<string, string>>;
	functionsByBinding: Map<string, EdmFunction[]>;
}

export type FilterOperator = 'eq' | 'ne' | 'gt' | 'ge' | 'lt' | 'le' | 'contains' | 'startsWith';

export interface FilterRow {
	field: string;
	operator: FilterOperator;
	value: unknown;
	/** The value is typed in the node, not set by an expression. */
	fixed?: boolean;
	/** Set by fieldPath only, never read from the form: the field as OData names it, and its type. */
	path?: string;
	type?: string;
	/** Set by wholeDay only: the last moment of the day that Equals and Not Equals mean. */
	until?: string;
	/** Set by resolveFilters for Is Empty only: conditions of OData, of which one is true when the record that has the field is not there. */
	gone?: string[];
}

export interface FilterTarget {
	fields: Map<string, string>;
}

export interface FunctionArg {
	name: string;
	literal: string;
}

export interface XmlElement {
	name: string;
	attrs: Record<string, string>;
	children: XmlElement[];
	text: string;
}

export interface XmlHandlers {
	onOpen?(name: string, attrs: Record<string, string>, path: readonly string[]): void;
	collect?(name: string, path: readonly string[]): boolean;
	onElement?(el: XmlElement, path: readonly string[]): void;
}

export interface XmlLimits {
	maxDepth: number;
	maxAttrs: number;
	maxNameLength: number;
	maxTextLength: number;
	maxElements: number;
}

export interface ExchangeRequest {
	method: 'GET' | 'POST';
	query: Record<string, string | undefined>;
	authorization?: string;
	cookie?: string;
	ip: string;
	body?: Buffer;
	now: number;
}

export interface ExchangeResponse {
	status: number;
	body: string;
	contentType: string;
	headers?: Record<string, string>;
}

export interface ExchangeResult {
	response: ExchangeResponse;
	imported?: { fileName: string; xml: Buffer };
	/** The upload passed every check: call again with its body. response is the answer if it cannot be read. */
	needsBody?: boolean;
	warnings?: string[];
}

export interface ExchangeConfig {
	user: string;
	password: string;
}

export type CmlKind = 'catalog' | 'offers' | 'offerChanges' | 'documents' | 'unknown';

export interface CmlResult {
	kind: CmlKind;
	items: CmlItem[];
}

interface CmlItemBase {
	fileName: string;
	generatedAt: string | null;
	isFullExport: boolean | null;
}

export interface GroupItem extends CmlItemBase {
	kind: 'group';
	id: string;
	name: string;
	parentId: string | null;
}

export interface PropertyItem extends CmlItemBase {
	kind: 'property';
	id: string;
	name: string;
	valueType?: string;
	values: Array<{ id: string; value: string }>;
}

export interface ProductItem extends CmlItemBase {
	kind: 'product';
	id: string;
	productId: string;
	variantId: string | null;
	sku: string | null;
	name: string;
	description: string | null;
	unit: { code: string | null; name: string | null; short: string | null } | null;
	groupIds: string[];
	barcode: string | null;
	images: string[];
	properties: Array<{ id: string; value: string }>;
	requisites: Array<{ name: string; value: string }>;
	taxes: Array<{ name: string; rate: string }>;
	deleted: boolean;
}

export interface PriceTypeItem extends CmlItemBase {
	kind: 'priceType';
	id: string;
	name: string;
	currency: string | null;
}

export interface WarehouseItem extends CmlItemBase {
	kind: 'warehouse';
	id: string;
	name: string;
}

export interface OfferItem extends CmlItemBase {
	kind: 'offer';
	id: string;
	productId: string;
	variantId: string | null;
	sku?: string;
	name?: string;
	prices: Array<{
		priceTypeId: string;
		price: number | null;
		currency: string | null;
		unit: string | null;
		coefficient: number | null;
	}>;
	quantity: number | null;
	stock: Array<{ warehouseId: string; quantity: number | null }>;
	deleted: boolean;
}

export type CmlItem =
	| GroupItem
	| PropertyItem
	| ProductItem
	| PriceTypeItem
	| WarehouseItem
	| OfferItem;

export interface ActionContext {
	fn: IExecuteFunctions;
	/** One per credential and execution: the key of every cache. Version 3 gives the runners another `fn` each time. */
	root: object;
	itemIndex: number;
	creds: OneCCredentials;
	toolMode: boolean;
	client: ClientContext;
	/** The time zone 1C keeps its dates in. */
	timeZone: string;
	model(): Promise<ODataModel>;
}

// Returns items without pairedItem; the router adds it.
export type ActionRunner = (ctx: ActionContext, operation: string) => Promise<INodeExecutionData[]>;
