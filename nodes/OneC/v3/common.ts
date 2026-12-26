import type { IDisplayOptions, INodeProperties, INodePropertyOptions } from 'n8n-workflow';

export type Show = NonNullable<IDisplayOptions['show']>;

/** An object, such as Document_ЗаказКлиента: n8n compares the value inside a resource locator. */
export const kind = (...prefixes: string[]) =>
	prefixes.map((startsWith) => ({ _cnd: { startsWith } }));

export const at = (resource: string, operation: string[], more: Show = {}): IDisplayOptions => ({
	show: { resource: [resource], operation, ...more },
});

export const operations = (
	resource: string,
	options: INodePropertyOptions[],
	initial: string,
): INodeProperties => ({
	displayName: 'Operation',
	name: 'operation',
	type: 'options',
	noDataExpression: true,
	displayOptions: { show: { resource: [resource] } },
	options,
	default: initial,
});

/** Only what an agent may use is offered when the node is a tool. */
export const NOT_A_TOOL: IDisplayOptions = { hide: { '@tool': [true] } };

/** A choice from a long list, or typed. n8n shows a mode named id always as "By ID", so none has that name. */
export function picker(
	property: Pick<INodeProperties, 'displayName' | 'name' | 'description' | 'displayOptions'>,
	searchListMethod: string,
	typed: { displayName: string; name: string; placeholder: string },
	required = true,
): INodeProperties {
	return {
		...property,
		type: 'resourceLocator',
		...(required ? { required: true } : {}),
		default: { mode: 'list', value: '' },
		modes: [
			{
				displayName: 'From List',
				name: 'list',
				type: 'list',
				typeOptions: { searchListMethod, searchable: true },
			},
			{ ...typed, type: 'string' },
		],
	};
}

export const BY_NAME = {
	displayName: 'By Name',
	name: 'name',
	placeholder: 'e.g. Document_ЗаказКлиента',
};

export const objectField = (
	displayOptions: IDisplayOptions,
	description = 'The kind of record, as 1C calls it, such as an order, an invoice or a customer',
	required = true,
	searchListMethod = 'searchObjects',
): INodeProperties =>
	picker(
		{ displayName: 'Object', name: 'object', description, displayOptions },
		searchListMethod,
		BY_NAME,
		required,
	);

const BY_KEY = {
	displayName: 'By Key, Number or Name',
	name: 'key',
	placeholder: 'e.g. 8d04ce3c-1c4a-11e6-80c4-00155d0a0b00',
};

export const recordField = (
	displayOptions: IDisplayOptions,
	description = 'The record itself. Its key is Ref_Key in the output of the other 1C nodes; a number, a code, an exact name or a link copied in 1C works too, if only one record has it.',
	required = true,
): INodeProperties =>
	picker(
		{ displayName: 'Record', name: 'record', description, displayOptions },
		'searchRecords',
		BY_KEY,
		required,
	);

export const sourceObjectField = (displayOptions: IDisplayOptions): INodeProperties =>
	picker(
		{
			displayName: 'Source Object',
			name: 'sourceObject',
			description: 'What to create from. The list has what 1C itself offers under Create Based On.',
			displayOptions,
		},
		'searchSources',
		BY_NAME,
	);

export const sourceRecordField = (displayOptions: IDisplayOptions): INodeProperties =>
	picker(
		{
			displayName: 'Source Record',
			name: 'sourceRecord',
			description: 'The record to take the values from, such as the order',
			displayOptions,
		},
		'searchSourceRecords',
		BY_KEY,
	);

/** A field of the object, of its tables or of a linked record. */
const fieldPicker = (searchListMethod: string, description: string): INodeProperties => ({
	displayName: 'Field',
	name: 'field',
	type: 'resourceLocator',
	required: true,
	default: { mode: 'list', value: '' },
	description,
	modes: [
		{
			displayName: 'From List',
			name: 'list',
			type: 'list',
			typeOptions: { searchListMethod, searchable: true },
		},
		{
			displayName: 'By Name',
			name: 'name',
			type: 'string',
			placeholder: 'e.g. Контрагент.ИНН',
		},
	],
});

const OPERATORS: INodePropertyOptions[] = [
	{ name: 'Contains', value: 'contains' },
	{ name: 'Equals', value: 'eq' },
	{ name: 'Greater Than', value: 'gt' },
	{ name: 'Greater Than or Equal', value: 'ge' },
	{ name: 'Is Empty', value: 'empty' },
	{ name: 'Is Not Empty', value: 'notEmpty' },
	{ name: 'Less Than', value: 'lt' },
	{ name: 'Less Than or Equal', value: 'le' },
	{ name: 'Not Equals', value: 'ne' },
	{ name: 'Starts With', value: 'startsWith' },
];

export const filterRows = (
	displayOptions: IDisplayOptions,
	searchListMethod: string,
	description: string,
): INodeProperties => ({
	displayName: 'Filters',
	name: 'filters',
	type: 'fixedCollection',
	typeOptions: { multipleValues: true },
	placeholder: 'Add Filter',
	default: {},
	description,
	displayOptions,
	options: [
		{
			displayName: 'Filter',
			name: 'conditions',
			values: [
				fieldPicker(searchListMethod, 'The field to compare'),
				{
					displayName: 'Operator',
					name: 'operator',
					type: 'options',
					options: OPERATORS,
					default: 'eq',
				},
				{
					displayName: 'Value',
					name: 'value',
					type: 'string',
					default: '',
					description:
						'Text, a number, true or false, a date such as 2026-12-25, or for a linked record its name, code or key',
					displayOptions: { hide: { operator: ['empty', 'notEmpty'] } },
				},
			],
		},
	],
});

/** n8n wants the sort rules in their own list below Options. */
export const sortRows = (
	displayOptions: IDisplayOptions,
	searchListMethod: string,
): INodeProperties => ({
	displayName: 'Sort',
	name: 'sort',
	type: 'fixedCollection',
	typeOptions: { multipleValues: true },
	placeholder: 'Add Sort Rule',
	default: {},
	displayOptions,
	options: [
		{
			displayName: 'Rule',
			name: 'rules',
			values: [
				fieldPicker(searchListMethod, 'The field to sort by'),
				{
					displayName: 'Direction',
					name: 'direction',
					type: 'options',
					options: [
						{ name: 'Ascending', value: 'asc' },
						{ name: 'Descending', value: 'desc' },
					],
					default: 'asc',
				},
			],
		},
	],
});

export const limitFields = (
	resource: string,
	operation: string[],
	more: Show = {},
): INodeProperties[] => [
	{
		displayName: 'Return All',
		name: 'returnAll',
		type: 'boolean',
		default: false,
		description: 'Whether to return all results or only up to a given limit',
		displayOptions: { ...at(resource, operation, more), ...NOT_A_TOOL },
	},
	{
		displayName: 'Limit',
		name: 'limit',
		type: 'number',
		typeOptions: { minValue: 1 },
		default: 50,
		description: 'Max number of results to return',
		displayOptions: { ...at(resource, operation, more), hide: { returnAll: [true] } },
	},
];

export const simplify = (displayOptions: IDisplayOptions): INodeProperties => ({
	displayName: 'Simplify',
	name: 'simplify',
	type: 'boolean',
	default: true,
	description: 'Whether to return a simplified version of the response instead of the raw data',
	displayOptions,
});

export const options = (
	displayOptions: IDisplayOptions,
	list: INodeProperties[],
): INodeProperties => ({
	displayName: 'Options',
	name: 'options',
	type: 'collection',
	placeholder: 'Add Option',
	default: {},
	displayOptions,
	options: [...list].sort((a, b) => a.displayName.localeCompare(b.displayName)),
});

export const MATCH: INodeProperties = {
	displayName: 'Must Match',
	name: 'combine',
	type: 'options',
	options: [
		{ name: 'All Filters', value: 'and' },
		{ name: 'Any Filter', value: 'or' },
	],
	default: 'and',
	description: 'Whether a record must meet every filter or only one of them',
};

export const RAW_FILTER: INodeProperties = {
	displayName: 'Raw Filter',
	name: 'rawFilter',
	type: 'string',
	default: '',
	placeholder: "e.g. Code eq '000000011'",
	description:
		'An OData $filter expression, added to the filters. 1C gets it as written, so never build it from untrusted input.',
};

export const SKIP: INodeProperties = {
	displayName: 'Skip',
	name: 'skip',
	type: 'number',
	typeOptions: { minValue: 0 },
	default: 0,
	description: 'How many results to leave out from the start, to read a long list in parts',
};

export const JSON_DATA: INodeProperties = {
	displayName: 'More Fields (JSON)',
	name: 'data',
	type: 'json',
	default: '{}',
	description:
		'Fields as a JSON object with 1C field names, for data another node has prepared. They win over the fields above. Here null empties a field in 1C.',
};

/** The periods of 1C's own reports, counted in the time zone of the credential. */
export const periodFields = (
	displayOptions: IDisplayOptions,
	empty: { name: string; description: string },
): INodeProperties[] => [
	{
		displayName: 'Period',
		name: 'period',
		type: 'options',
		options: [
			{ name: empty.name, value: '', description: empty.description },
			{ name: 'Today', value: 'today' },
			{ name: 'Yesterday', value: 'yesterday' },
			{ name: 'This Week', value: 'thisWeek' },
			{ name: 'Last Week', value: 'lastWeek' },
			{ name: 'This Month', value: 'thisMonth' },
			{ name: 'Last Month', value: 'lastMonth' },
			{ name: 'This Year', value: 'thisYear' },
			{ name: 'Custom', value: 'custom', description: 'Enter the first and the last day' },
		],
		default: '',
		description: 'A balance and the latest values are those at the end of the period',
		displayOptions,
	},
	{
		displayName: 'Start',
		name: 'start',
		type: 'string',
		default: '',
		placeholder: 'e.g. 2026-12-01',
		description: 'The first day. Empty means from the beginning.',
		displayOptions: { show: { ...displayOptions.show, period: ['custom'] } },
	},
	{
		displayName: 'End',
		name: 'end',
		type: 'string',
		default: '',
		placeholder: 'e.g. 2026-12-31',
		description: 'The last day, to its end. Empty means until now.',
		displayOptions: { show: { ...displayOptions.show, period: ['custom'] } },
	},
];

export const outputFile = (displayOptions: IDisplayOptions): INodeProperties => ({
	displayName: 'Put Output File in Field',
	name: 'binaryPropertyName',
	type: 'string',
	required: true,
	default: 'data',
	hint: 'The name of the output binary field to put the file in',
	displayOptions,
});
