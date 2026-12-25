import type { INodeProperties, INodePropertyOptions } from 'n8n-workflow';

/** The set kinds of section 6, offered by List Objects. */
export const KIND_OPTIONS: INodePropertyOptions[] = [
	{ name: 'Accounting Register', value: 'accountingRegister' },
	{ name: 'Accumulation Register', value: 'accumulationRegister' },
	{ name: 'Business Process', value: 'businessProcess' },
	{ name: 'Calculation Register', value: 'calculationRegister' },
	{ name: 'Catalog', value: 'catalog' },
	{ name: 'Chart of Accounts', value: 'chartOfAccounts' },
	{ name: 'Chart of Calculation Types', value: 'chartOfCalculationTypes' },
	{ name: 'Chart of Characteristic Types', value: 'chartOfCharacteristicTypes' },
	{ name: 'Constant', value: 'constant' },
	{ name: 'Document', value: 'document' },
	{ name: 'Document Journal', value: 'documentJournal' },
	{ name: 'Exchange Plan', value: 'exchangePlan' },
	{ name: 'Information Register', value: 'informationRegister' },
	{ name: 'Task', value: 'task' },
];

export const metadataProperties: INodeProperties[] = [
	{
		displayName: 'Operation',
		name: 'operation',
		type: 'options',
		noDataExpression: true,
		displayOptions: { show: { resource: ['metadata'] } },
		options: [
			{
				name: 'Check Connection',
				value: 'checkConnection',
				description:
					'What works with this 1C: the published objects, and what the extension can do here',
				action: 'Check what works with this 1C',
			},
			{
				name: 'Describe Object',
				value: 'describeEntitySet',
				description: 'Fields, tabular sections and functions of one published object',
				action: 'Read the fields and functions of a 1C object',
			},
			{
				name: 'List Objects',
				value: 'listEntitySets',
				description: 'Catalogs, documents and registers published over OData',
				action: 'Read the list of published 1C objects',
			},
		],
		default: 'listEntitySets',
	},
	{
		displayName: 'Kinds',
		name: 'kinds',
		type: 'multiOptions',
		options: KIND_OPTIONS,
		default: [],
		description: 'Which kinds of objects to list. Leave empty to list every published object.',
		displayOptions: { show: { resource: ['metadata'], operation: ['listEntitySets'] } },
	},
	{
		displayName: 'Object Name or ID',
		name: 'entitySet',
		type: 'options',
		typeOptions: { loadOptionsMethod: 'getEntitySets' },
		required: true,
		default: '',
		description:
			'The published object to describe, for example Catalog_Номенклатура. Choose from the list, or specify an ID using an <a href="https://docs.n8n.io/code/expressions/">expression</a>.',
		displayOptions: { show: { resource: ['metadata'], operation: ['describeEntitySet'] } },
	},
];
