import type { INodeProperties, INodePropertyOptions } from 'n8n-workflow';
import type { Show } from './common';
import {
	at,
	filterRows,
	JSON_DATA,
	kind,
	limitFields,
	MATCH,
	NOT_A_TOOL,
	objectField,
	operations,
	options,
	outputFile,
	RAW_FILTER,
	recordField,
	simplify,
	SKIP,
	sortRows,
	sourceObjectField,
	sourceRecordField,
} from './common';

const show = (operation: string[], more: Show = {}) => at('record', operation, more);
const OF_OBJECT = ['object.value'];
const DOCUMENT = { object: kind('Document_') };
const CATALOG = { '/object': kind('Catalog_') };

const STATES: INodePropertyOptions[] = [
	{
		name: 'Completed',
		value: 'completed',
		description: 'Complete a task, so that its process goes on',
		displayOptions: { show: { object: kind('Task_') } },
	},
	{ name: 'Marked for Deletion', value: 'marked', description: 'As the Del key does in 1C' },
	{ name: 'Not Marked for Deletion', value: 'unmarked', description: 'Clear the deletion mark' },
	{
		name: 'Posted',
		value: 'posted',
		description: 'Post a document, so that it moves stock and money',
		displayOptions: { show: DOCUMENT },
	},
	{
		name: 'Started',
		value: 'started',
		description: 'Start a business process, so that 1C makes its first task',
		displayOptions: { show: { object: kind('BusinessProcess_') } },
	},
	{
		name: 'Unposted',
		value: 'unposted',
		description: 'Cancel the posting of a document',
		displayOptions: { show: DOCUMENT },
	},
];

const mapper = (operation: string): INodeProperties => ({
	displayName: 'Fields',
	name: 'columns',
	type: 'resourceMapper',
	noDataExpression: true,
	default: { mappingMode: 'defineBelow', value: null },
	typeOptions: {
		// Create opens other fields when it starts from a record.
		loadOptionsDependsOn: operation === 'create' ? [...OF_OBJECT, 'startFrom'] : OF_OBJECT,
		resourceMapper: {
			resourceMapperMethod: 'getRecordColumns',
			// In mode update n8n offers no button to add a field.
			mode: operation === 'createOrUpdate' ? 'upsert' : 'add',
			fieldWords: { singular: 'field', plural: 'fields' },
			addAllFields: operation !== 'update',
			multiKeyMatch: true,
			matchingFieldsLabels: {
				title: 'Fields to Match On',
				description: 'A record with the same values in these fields is updated',
			},
		},
	},
	description: `A linked record is given by its name, code or key. For the rows of a table drag the field of the first row: [0] in a table column stands for each row.${operation === 'create' ? '' : ' Table columns replace all rows of that table in 1C.'} An empty field is left out.`,
	displayOptions: show([operation]),
});

const POST: INodeProperties = {
	displayName: 'Post Document',
	name: 'post',
	type: 'boolean',
	default: false,
	description:
		'Whether to post the document when it is saved. Off leaves a new document as a draft, and a posted one stays posted.',
	displayOptions: show(['create', 'createOrUpdate', 'update'], DOCUMENT),
};

const FIELDS: INodeProperties = {
	displayName: 'Field Names or IDs',
	name: 'fields',
	type: 'multiOptions',
	typeOptions: { loadOptionsMethod: 'getReadableFields', loadOptionsDependsOn: ['object.value'] },
	default: [],
	description:
		'The only fields to return, together with the key. Empty returns every field. Choose from the list, or specify IDs using an <a href="https://docs.n8n.io/code/expressions/">expression</a>.',
};

const TABLES: INodeProperties = {
	displayName: 'Table Names or IDs',
	name: 'tables',
	type: 'multiOptions',
	typeOptions: { loadOptionsMethod: 'getTables', loadOptionsDependsOn: ['object.value'] },
	default: [],
	description:
		'The tables to return with each record, such as the goods of an order. Without this option Get returns all of them and Get Many none. Choose from the list, or specify IDs using an <a href="https://docs.n8n.io/code/expressions/">expression</a>.',
};

export const recordProperties: INodeProperties[] = [
	operations(
		'record',
		[
			{
				name: 'Change State',
				value: 'changeState',
				action: 'Change record state: post, unpost, mark, start, complete',
				description:
					'Post or unpost a document, set the deletion mark, start a process, complete a task',
				displayOptions: NOT_A_TOOL,
			},
			{
				name: 'Create',
				value: 'create',
				action: 'Create record, such as an order or invoice',
				description: 'Create an order, an invoice, a customer or any other record',
				displayOptions: NOT_A_TOOL,
			},
			{
				name: 'Create or Update',
				value: 'createOrUpdate',
				action: 'Create or update record, such as a customer',
				description: 'Create a new record, or update the current one if it already exists (upsert)',
				displayOptions: NOT_A_TOOL,
			},
			{
				name: 'Get',
				value: 'get',
				action: 'Get record',
				description: 'Read one record with its tables',
			},
			{
				name: 'Get Many',
				value: 'getMany',
				action: 'Get many records',
				description: 'Find records by words and filters',
			},
			{
				name: 'Print',
				value: 'print',
				action: 'Print record as PDF or Excel',
				description: 'Get an invoice or another print form as a file. Needs the 1C extension.',
				displayOptions: NOT_A_TOOL,
			},
			{
				name: 'Save Several Together',
				value: 'saveTogether',
				action: 'Save several records together',
				description: 'Write all of the records or none of them. Needs the 1C extension.',
				displayOptions: NOT_A_TOOL,
			},
			{
				name: 'Update',
				value: 'update',
				action: 'Update record',
				description: 'Change fields of one record',
				displayOptions: NOT_A_TOOL,
			},
		],
		'getMany',
	),
	objectField(
		show(['changeState', 'create', 'createOrUpdate', 'get', 'getMany', 'print', 'update']),
	),
	recordField(show(['changeState', 'get', 'print', 'update'])),
	{
		displayName: 'New State',
		name: 'state',
		type: 'options',
		options: STATES,
		default: 'posted',
		displayOptions: show(['changeState']),
	},
	{
		displayName: 'Start From',
		name: 'startFrom',
		type: 'options',
		options: [
			{
				name: 'Another Record',
				value: 'record',
				description:
					'As Create Based On in 1C, such as an invoice from an order. Needs the 1C extension.',
			},
			{
				name: 'Copy',
				value: 'copy',
				description: 'A copy of a record of the same kind. Needs the 1C extension.',
			},
			{
				name: 'Empty Record',
				value: 'empty',
				description: '1C fills in its usual values, such as the company',
			},
		],
		default: 'empty',
		description: 'Fields you enter below win over what 1C fills in',
		displayOptions: show(['create']),
	},
	sourceObjectField(show(['create'], { startFrom: ['record'] })),
	sourceRecordField(show(['create'], { startFrom: ['record', 'copy'] })),
	{
		displayName: 'Source ID',
		name: 'sourceId',
		type: 'string',
		required: true,
		default: '',
		placeholder: 'e.g. shop-order-1042',
		description:
			'The number this record has where it comes from, with the name of that place before it. A second run with the same ID returns the first record, so nothing is created twice. For something that comes again, such as a weekly price list, put the date into it.',
		displayOptions: show(['create'], { startFrom: ['empty', 'copy'] }),
	},
	mapper('create'),
	mapper('createOrUpdate'),
	mapper('update'),
	POST,
	{
		displayName: 'Records',
		name: 'records',
		type: 'json',
		required: true,
		default:
			'[\n  {\n    "object": "Catalog_Контрагенты",\n    "sourceId": "shop-client-7",\n    "data": { "Description": "New client" }\n  }\n]',
		description:
			'A list of records and register rows. Each has object and data, and a record also one of sourceId (create once), match (a list of field names: create or update) or record (the key, number or name of the one to change). More keys: post, basedOn, copyOf, contacts, added. A link to another record of the list is {"sourceId": "shop-client-7"}.',
		displayOptions: show(['saveTogether']),
	},
	{
		displayName: 'Print Form Name or ID',
		name: 'printForm',
		type: 'options',
		typeOptions: { loadOptionsMethod: 'getPrintForms', loadOptionsDependsOn: ['object.value'] },
		required: true,
		default: '',
		description:
			'The form to print, as in the Print menu of 1C. Choose from the list, or specify an ID using an <a href="https://docs.n8n.io/code/expressions/">expression</a>.',
		displayOptions: show(['print']),
	},
	{
		displayName: 'Format',
		name: 'format',
		type: 'options',
		options: [
			{ name: 'Cells', value: 'cells', description: 'The text of the form, one item per line' },
			{ name: 'Excel', value: 'xlsx' },
			{ name: 'PDF', value: 'pdf' },
		],
		default: 'pdf',
		displayOptions: show(['print']),
	},
	outputFile(show(['print'], { format: ['pdf', 'xlsx'] })),
	{
		displayName: 'Search Text',
		name: 'searchText',
		type: 'string',
		default: '',
		placeholder: 'e.g. samsung a15',
		description:
			'Words to find in the name, code or number, in any order, with or without diacritics. Leave empty to get every record.',
		displayOptions: show(['getMany']),
	},
	filterRows(
		show(['getMany']),
		'searchFields',
		'Conditions the records must meet. A condition on the rows of a table needs the 1C extension.',
	),
	...limitFields('record', ['getMany']),
	simplify(show(['get', 'getMany'])),
	options(show(['create']), [
		JSON_DATA,
		{
			displayName: 'Source ID',
			name: 'sourceId',
			type: 'string',
			default: '',
			placeholder: 'e.g. order-1042-part-2',
			description:
				'Set it to make more than one record from the same source record. Without it a second run returns the first one.',
			displayOptions: { show: { '/startFrom': ['record'] } },
		},
	]),
	options(show(['createOrUpdate']), [JSON_DATA]),
	options(show(['update']), [
		JSON_DATA,
		{
			displayName: 'Expected Data Version',
			name: 'expectedDataVersion',
			type: 'string',
			default: '',
			description:
				'The DataVersion read before. If someone has changed the record since, the update stops.',
		},
	]),
	options(show(['changeState'], { state: ['posted'] }), [
		{
			displayName: 'Operational Posting',
			name: 'operational',
			type: 'boolean',
			default: false,
			description:
				'Whether to post in the operational (real-time) mode of 1C. 1C accepts it only for a document dated now.',
		},
	]),
	options(show(['saveTogether']), [
		{
			displayName: 'Check Only',
			name: 'checkOnly',
			type: 'boolean',
			default: true,
			description:
				'Whether 1C only tries the records with all its own checks and then takes everything back',
		},
	]),
	options(show(['print']), [
		{
			displayName: 'Language Name or ID',
			name: 'language',
			type: 'options',
			typeOptions: { loadOptionsMethod: 'getLanguages' },
			default: '',
			description:
				'The language of the form, if it has more than one. Choose from the list, or specify an ID using an <a href="https://docs.n8n.io/code/expressions/">expression</a>.',
		},
		{
			displayName: 'More Records',
			name: 'moreRecords',
			type: 'string',
			default: '',
			description: 'Keys of other records of the same kind for the same file, with commas between',
		},
		{
			displayName: 'Signature and Stamp',
			name: 'stamp',
			type: 'boolean',
			default: true,
			description:
				'Whether to put the pictures of the signature and stamp of the company on the form',
		},
	]),
	options(show(['get']), [FIELDS, TABLES]),
	options(show(['getMany']), [
		FIELDS,
		TABLES,
		MATCH,
		{ ...RAW_FILTER, displayOptions: NOT_A_TOOL },
		SKIP,
		{
			displayName: 'Search In Names or IDs',
			name: 'searchFields',
			type: 'multiOptions',
			typeOptions: { loadOptionsMethod: 'getStringFields', loadOptionsDependsOn: ['object.value'] },
			default: [],
			description:
				'The text fields to search in. Empty takes those that 1C itself searches. Choose from the list, or specify IDs using an <a href="https://docs.n8n.io/code/expressions/">expression</a>.',
		},
		{
			displayName: 'Include Folders',
			name: 'includeFolders',
			type: 'boolean',
			default: true,
			description: 'Whether to return the folders of a catalog too',
			displayOptions: { show: CATALOG },
		},
		{
			displayName: 'Include Marked for Deletion',
			name: 'includeDeleted',
			type: 'boolean',
			default: true,
			description: 'Whether to return records marked for deletion too',
		},
	]),
	sortRows(show(['getMany']), 'searchFields'),
];
