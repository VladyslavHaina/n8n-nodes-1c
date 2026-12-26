import type { ClientContext, ODataModel } from './types';

// What the extension's action describe sends.
export interface DescribedField {
	name: string;
	title: string;
	types?: string[];
	typesTotal?: number;
	/** 0 is a text without a limit. */
	length?: number;
	values?: Array<{ value: string; title: string }>;
	required?: true;
	off?: true;
	hint?: string;
	role?: 'dimension' | 'resource' | 'column';
}

export interface AddedField {
	key: string;
	title: string;
	in: string;
	by: string;
	value: string;
	contact?: true;
	types?: string[];
}

export interface DescribedObject {
	name: string;
	title: string;
	fields: DescribedField[];
	tables?: Array<{
		name: string;
		title: string;
		required?: true;
		off?: true;
		fields: DescribedField[];
	}>;
	search?: string[];
	basedOn?: string[];
	added?: AddedField[];
	create?: true;
	update?: true;
	post?: true;
}

export interface ListedObject {
	name: string;
	title: string;
	create?: true;
	update?: true;
	technical?: true;
	off?: true;
}

export interface FieldInfo {
	/** Without _Key. */
	name: string;
	/** As in OData. */
	field: string;
	type: string;
	label: string;
	kinds?: string[];
	mixed: boolean;
	values?: Array<{ value: string; title: string }>;
	required: boolean;
	off: boolean;
	length?: number;
	role?: string;
}

/** An object as the lists and forms show it: $metadata, with titles and rules from the extension if it is there. */
export interface ObjectInfo {
	set: string;
	title: string;
	fields: FieldInfo[];
	tables: Array<{ name: string; label: string; off: boolean; fields: FieldInfo[] }>;
	search: string[];
	basedOn: string[];
	added: AddedField[];
	create: boolean;
	update: boolean;
	described: boolean;
}

/** undefined without the extension. `owner` is the model, or ctx.fn where there is no OData. */
export const describeList: (
	ctx: ClientContext,
	owner: object,
) => Promise<Map<string, ListedObject> | undefined> = async () => {
	throw new Error('Not built yet');
};

export const describeObject: (
	ctx: ClientContext,
	owner: object,
	set: string,
) => Promise<DescribedObject | undefined> = async () => {
	throw new Error('Not built yet');
};

export const objectInfo: (
	ctx: ClientContext,
	model: ODataModel,
	set: string,
) => Promise<ObjectInfo> = async () => {
	throw new Error('Not built yet');
};

/** 'Catalog_ВидЦены' becomes 'Вид цены': what is shown when 1C gives no title. */
export const titleOf: (name: string) => string = () => {
	throw new Error('Not built yet');
};
