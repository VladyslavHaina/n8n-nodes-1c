import type { INodeProperties } from 'n8n-workflow';
import { MAX_LIMIT } from '../../shared/constants';

export const recordProperties: INodeProperties[] = [
	{
		displayName: 'Operation',
		name: 'operation',
		type: 'options',
		noDataExpression: true,
		displayOptions: { show: { resource: ['record'] } },
		options: [
			{
				name: 'Create',
				value: 'create',
				description: 'Create a catalog item or document in 1C',
				action: 'Write a new record to 1C',
			},
			{
				name: 'Get',
				value: 'get',
				description: 'Read one record by its key',
				action: 'Read a record by its key',
			},
			{
				name: 'Get Many',
				value: 'getMany',
				description: 'Read records with optional filters',
				action: 'Read many records with optional filters',
			},
			{
				name: 'Post',
				value: 'post',
				description: 'Post a document so it moves stock and money in 1C',
				action: 'Write to 1C by posting a document',
			},
			{
				name: 'Search',
				value: 'search',
				description: 'Find records whose name or other text fields contain the words',
				action: 'Read records that match a search text',
			},
			{
				name: 'Set Deletion Mark',
				value: 'setDeletionMark',
				description: 'Mark a record for deletion or clear the mark',
				action: 'Write the deletion mark of a record',
			},
			{
				name: 'Unpost',
				value: 'unpost',
				description: 'Cancel the posting of a document',
				action: 'Write to 1C by unposting a document',
			},
			{
				name: 'Update',
				value: 'update',
				description:
					'Change fields of an existing record. A posted document needs Unpost first and Post after: nothing posts it again.',
				action: 'Write changes to a record',
			},
		],
		default: 'get',
	},
	{
		displayName: 'Object Name or ID',
		name: 'entitySet',
		type: 'options',
		typeOptions: { loadOptionsMethod: 'getObjectSets' },
		required: true,
		default: '',
		description:
			'The catalog, document or other object, for example Catalog_Номенклатура. Choose from the list, or specify an ID using an <a href="https://docs.n8n.io/code/expressions/">expression</a>.',
		displayOptions: { show: { resource: ['record'] } },
	},
	{
		displayName: 'Key',
		name: 'key',
		type: 'string',
		required: true,
		default: '',
		placeholder: 'e.g. 8d04ce3c-1c4a-11e6-80c4-00155d0a0b00',
		description: 'The Ref_Key of the record, a GUID',
		displayOptions: {
			show: {
				resource: ['record'],
				operation: ['get', 'update', 'setDeletionMark', 'post', 'unpost'],
			},
		},
	},
	{
		displayName: 'Idempotency Key',
		name: 'idempotencyKey',
		type: 'string',
		required: true,
		default: '',
		placeholder: 'e.g. shop-order-1042',
		description:
			"A stable ID from the source, such as the shop's order number. Running the node again with the same key returns the record created the first time instead of creating a second one. The key must be unique across every source that creates records in this object, now and later, so start it with the source, for example shop-a:1042.",
		displayOptions: { show: { resource: ['record'], operation: ['create'] } },
	},
	{
		displayName: 'Data',
		name: 'data',
		type: 'json',
		required: true,
		default: '{}',
		description:
			'The fields to write as a JSON object with 1C field names, for example {"Description": "Chair"}. A tabular section is a list of rows and replaces all rows of that section. A new document needs a Date, such as 2026-11-24T10:15:00 in the 1C server\'s time: 1C does not date a document itself, and the node does not fill it in.',
		displayOptions: { show: { resource: ['record'], operation: ['create', 'update'] } },
	},
	{
		displayName: 'Expected Data Version',
		name: 'expectedDataVersion',
		type: 'string',
		default: '',
		description:
			'The DataVersion read before. If 1C holds another version, the update stops with a conflict instead of overwriting changes made since. Leave empty to skip the check.',
		displayOptions: { show: { resource: ['record'], operation: ['update'] } },
	},
	{
		displayName: 'Mark for Deletion',
		name: 'mark',
		type: 'boolean',
		default: true,
		description: 'Whether to set the deletion mark (on) or clear it (off)',
		displayOptions: { show: { resource: ['record'], operation: ['setDeletionMark'] } },
	},
	{
		displayName: 'Operational Posting',
		name: 'operational',
		type: 'boolean',
		default: false,
		description:
			'Whether to post in the operational (real-time) mode of 1C. 1C accepts it only for a document dated now, in a configuration that allows it. Keep it off for any other document.',
		displayOptions: { show: { resource: ['record'], operation: ['post'] } },
	},
	{
		displayName: 'Search Text',
		name: 'searchText',
		type: 'string',
		required: true,
		default: '',
		placeholder: 'e.g. samsung a15',
		description:
			'The words to find, in any order. Every word must appear in one of the search fields.',
		displayOptions: { show: { resource: ['record'], operation: ['search'] } },
	},
	{
		displayName: 'Search Field Names or IDs',
		name: 'searchFields',
		type: 'multiOptions',
		typeOptions: { loadOptionsMethod: 'getStringFields', loadOptionsDependsOn: ['entitySet'] },
		default: ['Description'],
		description:
			'The text fields to search in. Choose from the list, or specify IDs using an <a href="https://docs.n8n.io/code/expressions/">expression</a>.',
		displayOptions: { show: { resource: ['record'], operation: ['search'] } },
	},
	{
		displayName: 'Ignore Diacritics',
		name: 'ignoreDiacritics',
		type: 'boolean',
		default: true,
		description:
			'Whether a, i, s and t also find ă, â, î, ș, ş, ț and ţ, so masina finds Mașină, and е and ё find each other',
		displayOptions: { show: { resource: ['record'], operation: ['search'] } },
	},
	{
		displayName: 'Include Folders',
		name: 'includeFolders',
		type: 'boolean',
		default: false,
		description: 'Whether to include catalog folders (groups) in the results',
		displayOptions: { show: { resource: ['record'], operation: ['search'] } },
	},
	{
		displayName: 'Filters',
		name: 'filters',
		type: 'fixedCollection',
		typeOptions: { multipleValues: true },
		placeholder: 'Add Condition',
		default: {},
		displayOptions: { show: { resource: ['record'], operation: ['getMany'] } },
		options: [
			{
				displayName: 'Conditions',
				name: 'conditions',
				values: [
					{
						displayName: 'Field Name or ID',
						name: 'field',
						type: 'options',
						typeOptions: { loadOptionsMethod: 'getFields', loadOptionsDependsOn: ['entitySet'] },
						default: '',
						description:
							'Choose from the list, or specify an ID using an <a href="https://docs.n8n.io/code/expressions/">expression</a>',
					},
					{
						displayName: 'Operator',
						name: 'operator',
						type: 'options',
						options: [
							{ name: 'Contains', value: 'contains' },
							{ name: 'Equals', value: 'eq' },
							{ name: 'Greater Than', value: 'gt' },
							{ name: 'Greater Than or Equal', value: 'ge' },
							{ name: 'Less Than', value: 'lt' },
							{ name: 'Less Than or Equal', value: 'le' },
							{ name: 'Not Equals', value: 'ne' },
							{ name: 'Starts With', value: 'startsWith' },
						],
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
	},
	{
		displayName: 'Combine Conditions',
		name: 'combine',
		type: 'options',
		options: [
			{ name: 'All Must Match (AND)', value: 'and' },
			{ name: 'Any Can Match (OR)', value: 'or' },
		],
		default: 'and',
		displayOptions: { show: { resource: ['record'], operation: ['getMany'] } },
	},
	{
		displayName: 'Sort',
		name: 'orderBy',
		type: 'fixedCollection',
		typeOptions: { multipleValues: true },
		placeholder: 'Add Sort Rule',
		default: {},
		displayOptions: { show: { resource: ['record'], operation: ['getMany'] } },
		options: [
			{
				displayName: 'Rules',
				name: 'rules',
				values: [
					{
						displayName: 'Field Name or ID',
						name: 'field',
						type: 'options',
						typeOptions: { loadOptionsMethod: 'getFields', loadOptionsDependsOn: ['entitySet'] },
						default: '',
						description:
							'Choose from the list, or specify an ID using an <a href="https://docs.n8n.io/code/expressions/">expression</a>',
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
	},
	{
		displayName: 'Raw Filter (Advanced)',
		name: 'rawFilter',
		type: 'string',
		default: '',
		placeholder: "e.g. Code eq '000000011'",
		description:
			"An OData $filter expression, added to the conditions with and. 1C gets it as written, so never build it from untrusted input. Refused when this node is itself an AI agent's tool. In a workflow called by another tool, such as Call n8n Workflow Tool, the node runs in normal mode and uses it.",
		displayOptions: { show: { resource: ['record'], operation: ['getMany'] } },
	},
	{
		displayName: 'Field Names or IDs',
		name: 'fields',
		type: 'multiOptions',
		typeOptions: { loadOptionsMethod: 'getFields', loadOptionsDependsOn: ['entitySet'] },
		default: [],
		description:
			'The fields to read; Ref_Key is always read. Leave empty to read every field. When this node is itself an AI agent\'s tool, it reads a short default set instead. In a workflow called by another tool, the node runs in normal mode and reads every field. Choose from the list, or specify IDs using an <a href="https://docs.n8n.io/code/expressions/">expression</a>.',
		displayOptions: { show: { resource: ['record'], operation: ['get', 'getMany', 'search'] } },
	},
	{
		displayName: 'Tabular Section Names or IDs',
		name: 'tabularSections',
		type: 'multiOptions',
		typeOptions: { loadOptionsMethod: 'getTabularSections', loadOptionsDependsOn: ['entitySet'] },
		default: [],
		description:
			'Tables of the record to read with it, such as the goods of an order. Not read when this node is itself an AI agent\'s tool. In a workflow called by another tool, the node runs in normal mode and reads them. Choose from the list, or specify IDs using an <a href="https://docs.n8n.io/code/expressions/">expression</a>.',
		displayOptions: { show: { resource: ['record'], operation: ['get', 'getMany', 'search'] } },
	},
	{
		displayName: 'Include Marked for Deletion',
		name: 'includeDeleted',
		type: 'boolean',
		default: false,
		description: 'Whether to include records marked for deletion',
		displayOptions: { show: { resource: ['record'], operation: ['getMany', 'search'] } },
	},
	{
		displayName: 'Return All',
		name: 'returnAll',
		type: 'boolean',
		default: false,
		description: 'Whether to return all results or only up to a given limit',
		displayOptions: { show: { resource: ['record'], operation: ['getMany'] } },
	},
	{
		displayName: 'Limit',
		name: 'limit',
		type: 'number',
		typeOptions: { minValue: 1, maxValue: MAX_LIMIT },
		default: 50,
		description: 'Max number of results to return',
		displayOptions: { show: { resource: ['record'], operation: ['getMany'], returnAll: [false] } },
	},
	{
		displayName: 'Limit',
		name: 'limit',
		type: 'number',
		typeOptions: { minValue: 1, maxValue: MAX_LIMIT },
		// eslint-disable-next-line n8n-nodes-base/node-param-default-wrong-for-limit -- design 7.1 sets 10 for a search
		default: 10,
		description: 'Max number of results to return',
		displayOptions: { show: { resource: ['record'], operation: ['search'] } },
	},
];
