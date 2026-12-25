import type { IDisplayOptions, INodeProperties, INodePropertyOptions } from 'n8n-workflow';
import { MAX_LIMIT } from '../../shared/constants';

const CHOOSE_ONE =
	'Choose from the list, or specify an ID using an <a href="https://docs.n8n.io/code/expressions/">expression</a>';

const OPERATORS: INodePropertyOptions[] = [
	{ name: 'Contains', value: 'contains' },
	{ name: 'Equals', value: 'eq' },
	{ name: 'Greater Than', value: 'gt' },
	{ name: 'Greater Than or Equal', value: 'ge' },
	{ name: 'Less Than', value: 'lt' },
	{ name: 'Less Than or Equal', value: 'le' },
	{ name: 'Not Equals', value: 'ne' },
	{ name: 'Starts With', value: 'startsWith' },
];

export function show(resource: string, operation: string[], more: IDisplayOptions['show'] = {}) {
	return { show: { resource: [resource], operation, ...more } };
}

interface FieldList {
	loadOptionsMethod: string;
	loadOptionsDependsOn: string[];
}

/** Field, operator and value rows. Without `fields` the user types the field's name. */
export function conditionRows(
	property: Pick<INodeProperties, 'displayName' | 'name' | 'description' | 'displayOptions'>,
	fields?: FieldList,
): INodeProperties {
	return {
		...property,
		type: 'fixedCollection',
		typeOptions: { multipleValues: true },
		placeholder: 'Add Condition',
		default: {},
		options: [
			{
				displayName: 'Condition',
				name: 'conditions',
				values: [
					{
						displayName: fields ? 'Field Name or ID' : 'Field',
						name: 'field',
						type: fields ? 'options' : 'string',
						...(fields ? { typeOptions: fields } : {}),
						default: '',
						description: fields ? CHOOSE_ONE : 'The name of the field, as 1C has it',
					},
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
							'Text, a number, true or false, a date such as 2026-11-24, or the GUID of a reference',
					},
				],
			},
		],
	};
}

export function sortRows(
	displayOptions: IDisplayOptions,
	fields: FieldList,
	displayName = 'Sort',
): INodeProperties {
	return {
		displayName,
		name: 'orderBy',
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
					{
						displayName: 'Field Name or ID',
						name: 'field',
						type: 'options',
						typeOptions: fields,
						default: '',
						description: CHOOSE_ONE,
					},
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
	};
}

export function combine(displayOptions: IDisplayOptions): INodeProperties {
	return {
		displayName: 'Combine Filters',
		name: 'combine',
		type: 'options',
		options: [
			{ name: 'All Must Match (AND)', value: 'and' },
			{ name: 'Any Can Match (OR)', value: 'or' },
		],
		default: 'and',
		displayOptions,
	};
}

export function rawFilter(displayOptions: IDisplayOptions, placeholder: string): INodeProperties {
	return {
		displayName: 'Raw Filter (Advanced)',
		name: 'rawFilter',
		type: 'string',
		default: '',
		placeholder,
		description:
			"An OData $filter expression, added to the filters with and. 1C gets it as written, so never build it from untrusted input. Refused when this node is itself an AI agent's tool. In a workflow called by another tool, such as Call n8n Workflow Tool, the node runs in normal mode and uses it.",
		displayOptions,
	};
}

export const NAMES: INodeProperties = {
	displayName: 'Include Names of Linked Records',
	name: 'names',
	type: 'boolean',
	default: true,
	description:
		'Whether to add the name of each linked record next to its key, for example Контрагент_Name next to Контрагент_Key',
};

export const SKIP: INodeProperties = {
	displayName: 'Skip',
	name: 'skip',
	type: 'number',
	typeOptions: { minValue: 0 },
	default: 0,
	description: 'How many results to leave out from the start, to read a long list in parts',
};

export const ALLOWED_ONLY: INodeProperties = {
	displayName: 'Only Records the User May Read',
	name: 'allowedOnly',
	type: 'boolean',
	default: true,
	description:
		'Whether to leave out the records that the 1C user may not read. Without this option 1C refuses the whole list when a role limits the user to some of its records.',
};

/** Return All with Limit, or Limit alone where a list cannot be returned whole. */
export function limit(
	resource: string,
	operation: string[],
	returnAll: boolean,
	more: IDisplayOptions['show'] = {},
): INodeProperties[] {
	const number: INodeProperties = {
		displayName: 'Limit',
		name: 'limit',
		type: 'number',
		typeOptions: { minValue: 1, maxValue: MAX_LIMIT },
		default: 50,
		description: 'Max number of results to return',
		displayOptions: show(resource, operation, returnAll ? { ...more, returnAll: [false] } : more),
	};
	if (!returnAll) return [number];
	return [
		{
			displayName: 'Return All',
			name: 'returnAll',
			type: 'boolean',
			default: false,
			description: 'Whether to return all results or only up to a given limit',
			displayOptions: show(resource, operation, more),
		},
		number,
	];
}

export function fileField(displayOptions: IDisplayOptions, input = false): INodeProperties {
	return {
		displayName: input ? 'Input Binary Field' : 'Put Output File in Field',
		name: 'binaryPropertyName',
		type: 'string',
		required: true,
		default: 'data',
		hint: input
			? 'The name of the input field containing the binary file data to be uploaded'
			: 'The name of the output binary field to put the file in',
		displayOptions,
	};
}

/** Tells on every form of the extension's resources what they need. */
export function needsExtension(resource: string, operation?: string[]): INodeProperties {
	return {
		displayName:
			'This needs the free Polidataverse extension in 1C. <a href="https://github.com/VladyslavHaina/n8n-nodes-1c#the-1c-extension" target="_blank">How to install it</a>. To see what works with your 1C, run Metadata: Check Connection.',
		name: 'extensionNotice',
		type: 'notice',
		default: '',
		displayOptions: { show: { resource: [resource], ...(operation ? { operation } : {}) } },
	};
}

const withVersion = (property: INodeProperties, version: number): INodeProperties => ({
	...property,
	displayOptions: {
		...property.displayOptions,
		show: { ...property.displayOptions?.show, '@version': [version] },
	},
});

/** Fields that only version 1, or only version 2, shows. */
export const inVersion = (version: 1 | 2, properties: INodeProperties[]): INodeProperties[] =>
	properties.map((property) => withVersion(property, version));

/**
 * The less used fields: version 1 shows each of them on the form, version 2 puts them in one Options list for each
 * operation. `added` are options that only version 2 has. The code reads both through param().
 */
export function optional(
	resource: string,
	properties: INodeProperties[],
	added: INodeProperties[] = [],
): INodeProperties[] {
	const operationsOf = (property: INodeProperties) =>
		(property.displayOptions?.show?.operation ?? []) as string[];
	const all = [...properties, ...added];
	const listed = new Set(all.map(({ name }) => name));
	const operations = [...new Set(all.flatMap(operationsOf))];
	const lists = operations.map((operation): INodeProperties => {
		const options = all
			.filter((property) => operationsOf(property).includes(operation))
			.map((property): INodeProperties => {
				const { displayOptions, ...rest } = property;
				// Inside a list a condition on a field of the form starts with /; one on another option does not.
				const conditions = Object.entries(displayOptions?.show ?? {}).flatMap(([name, values]) =>
					name === 'resource' || name === 'operation'
						? []
						: [[listed.has(name) ? name : `/${name}`, values] as const],
				);
				return conditions.length > 0
					? { ...rest, displayOptions: { show: Object.fromEntries(conditions) } }
					: rest;
			})
			.sort((a, b) => a.displayName.localeCompare(b.displayName));
		return {
			displayName: 'Options',
			name: 'options',
			type: 'collection',
			placeholder: 'Add Option',
			default: {},
			displayOptions: { show: { resource: [resource], operation: [operation], '@version': [2] } },
			options,
		};
	});
	return [...inVersion(1, properties), ...lists];
}
