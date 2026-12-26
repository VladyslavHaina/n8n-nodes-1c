import type { INodeProperties } from 'n8n-workflow';
import {
	ALLOWED_ONLY,
	combine,
	conditionRows,
	inVersion,
	limit,
	NAMES,
	needsExtension,
	optional,
	rawFilter,
	show as showFor,
	SKIP,
	sortRows,
} from './shared';

const READS = ['get', 'getMany', 'search'];
const show = (...operation: string[]) => showFor('record', operation);
const OF_OBJECT = (loadOptionsMethod: string) => ({
	loadOptionsMethod,
	loadOptionsDependsOn: ['entitySet'],
});

const DATA: INodeProperties = {
	displayName: 'Data',
	name: 'data',
	type: 'json',
	required: true,
	default: '{}',
	description:
		'The fields to write as a JSON object with 1C field names, for example {"Description": "Chair"}. A tabular section is a list of rows and replaces all rows of that section. A link takes the key of its record, such as Контрагент_Key. A new document needs a Date, such as 2026-11-24T10:15:00 in the 1C server\'s time: 1C does not date a document itself, and the node does not fill it in.',
	displayOptions: show('create', 'update'),
};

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
				name: 'Save Several Together',
				value: 'saveTogether',
				description:
					'Create, change and post several records in one 1C transaction: all of them or none. Needs the 1C extension.',
				action: 'Write several records in one transaction',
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
					'Change fields of an existing record. A posted document needs the option Post Again, or Unpost before and Post after.',
				action: 'Write changes to a record',
			},
		],
		default: 'get',
	},
	needsExtension('record', ['saveTogether']),
	{
		displayName: 'Object Name or ID',
		name: 'entitySet',
		type: 'options',
		typeOptions: { loadOptionsMethod: 'getObjectSets' },
		required: true,
		default: '',
		description:
			'The catalog, document or other object, for example Catalog_Номенклатура. Choose from the list, or specify an ID using an <a href="https://docs.n8n.io/code/expressions/">expression</a>.',
		displayOptions: show(...READS, 'create', 'update', 'setDeletionMark', 'post', 'unpost'),
	},
	{
		displayName: 'Key',
		name: 'key',
		type: 'string',
		required: true,
		default: '',
		placeholder: 'e.g. 8d04ce3c-1c4a-11e6-80c4-00155d0a0b00',
		description: 'The Ref_Key of the record, a GUID',
		displayOptions: show('get', 'update', 'setDeletionMark', 'post', 'unpost'),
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
		displayOptions: show('search'),
	},
	conditionRows(
		{
			displayName: 'Filters',
			name: 'filters',
			description:
				'Conditions the records must meet. A date may carry a time zone, as {{ $now }} does.',
			displayOptions: show('getMany'),
		},
		OF_OBJECT('getFields'),
	),
	{
		displayName: 'Idempotency Key',
		name: 'idempotencyKey',
		type: 'string',
		required: true,
		default: '',
		placeholder: 'e.g. shop-order-1042',
		description:
			"A stable ID from the source, such as the shop's order number. Running the node again with the same key returns the record created the first time instead of creating a second one. The key must be unique across every source that creates records in this object, now and later, so start it with the source, for example shop-a:1042.",
		displayOptions: show('create'),
	},
	...inVersion(1, [DATA]),
	...inVersion(2, [
		{
			displayName: 'Enter Data As',
			name: 'dataMode',
			type: 'options',
			options: [
				{
					name: 'Form',
					value: 'form',
					description: 'A field for each field of the object in 1C',
				},
				{
					name: 'JSON',
					value: 'json',
					description: 'One JSON object, for example from another node',
				},
			],
			default: 'form',
			displayOptions: show('create', 'update'),
		},
		{
			displayName: 'Fields',
			name: 'columns',
			type: 'resourceMapper',
			noDataExpression: true,
			default: { mappingMode: 'defineBelow', value: null },
			required: true,
			typeOptions: {
				loadOptionsDependsOn: ['entitySet', 'operation'],
				resourceMapper: {
					resourceMapperMethod: 'getRecordColumns',
					mode: 'add',
					fieldWords: { singular: 'field', plural: 'fields' },
					addAllFields: true,
					multiKeyMatch: false,
				},
			},
			description:
				'The fields to write. An empty field is not sent; to empty a field in 1C, enter the data as JSON. A link takes the exact name or code of its record, or its key. A list of rows is JSON, such as [{"Номенклатура": "Chair", "Количество": 2}], and replaces all rows of that table.',
			displayOptions: showFor('record', ['create', 'update'], { dataMode: ['form'] }),
		},
		{
			...DATA,
			description:
				'The fields to write as a JSON object with 1C field names, for example {"Description": "Chair"}. A table is a list of rows and replaces all its rows. A link takes the exact name or code of its record, its key, or its fields, such as {"Номенклатура": {"Артикул": "AB-1"}}. A new document without a Date gets the time of now.',
			displayOptions: showFor('record', ['create', 'update'], { dataMode: ['json'] }),
		},
	]),
	{
		displayName: 'Records',
		name: 'records',
		type: 'json',
		required: true,
		default:
			'[\n  {\n    "object": "Catalog_Контрагенты",\n    "sourceId": "shop-client-7",\n    "data": { "Description": "New client" }\n  }\n]',
		description:
			'A list of records. Each has object, data and either sourceId, to create it once, or Ref_Key, to change an existing one. sourceId is the same value as the Idempotency Key of Create. Add "post": true to post a document. A link to another record of the list is {"sourceId": "shop-client-7"}.',
		displayOptions: show('saveTogether'),
	},
	{
		displayName: 'Check Only',
		name: 'checkOnly',
		type: 'boolean',
		default: false,
		description:
			'Whether 1C only tries the records with all its own checks and then takes everything back, so nothing is saved',
		displayOptions: show('saveTogether'),
	},
	{
		displayName: 'Mark for Deletion',
		name: 'mark',
		type: 'boolean',
		default: true,
		description: 'Whether to set the deletion mark (on) or clear it (off)',
		displayOptions: show('setDeletionMark'),
	},
	...limit('record', ['getMany'], true),
	...limit('record', ['search'], false),
	...optional(
		'record',
		[
			{
				displayName: 'Expected Data Version',
				name: 'expectedDataVersion',
				type: 'string',
				default: '',
				description:
					'The DataVersion read before. If 1C holds another version, the update stops with a conflict instead of overwriting changes made since. For a catalog item or a document, version 1.1.0 or later of the 1C extension, with Safe mode off, compares it while the record is locked. Otherwise two writers at the same moment can both pass the check. Leave empty to skip the check.',
				displayOptions: show('update'),
			},
			{
				displayName: 'Operational Posting',
				name: 'operational',
				type: 'boolean',
				default: false,
				description:
					'Whether to post in the operational (real-time) mode of 1C. 1C accepts it only for a document dated now, in a configuration that allows it. Keep it off for any other document.',
				displayOptions: show('post'),
			},
			{
				displayName: 'Search Field Names or IDs',
				name: 'searchFields',
				type: 'multiOptions',
				typeOptions: OF_OBJECT('getStringFields'),
				default: ['Description'],
				description:
					'The text fields to search in. Choose from the list, or specify IDs using an <a href="https://docs.n8n.io/code/expressions/">expression</a>.',
				displayOptions: show('search'),
			},
			{
				displayName: 'Ignore Diacritics',
				name: 'ignoreDiacritics',
				type: 'boolean',
				default: true,
				description:
					'Whether a, i, s and t also find ă, â, î, ș, ş, ț and ţ, so masina finds Mașină, and е and ё find each other',
				displayOptions: show('search'),
			},
			{
				displayName: 'Include Folders',
				name: 'includeFolders',
				type: 'boolean',
				default: false,
				description: 'Whether to include catalog folders (groups) in the results',
				displayOptions: show('search'),
			},
			combine(show('getMany')),
			sortRows(show('getMany'), OF_OBJECT('getFields')),
			rawFilter(show('getMany'), "e.g. Code eq '000000011'"),
			{
				displayName: 'Field Names or IDs',
				name: 'fields',
				type: 'multiOptions',
				typeOptions: OF_OBJECT('getReadableFields'),
				default: [],
				description:
					'The fields to read; Ref_Key is always read. Leave empty to read every field. When this node is itself an AI agent\'s tool, it reads a short default set instead, and a name such as Контрагент_Name only when it is chosen here. In a workflow called by another tool, the node runs in normal mode and reads every field. Choose from the list, or specify IDs using an <a href="https://docs.n8n.io/code/expressions/">expression</a>.',
				displayOptions: show(...READS),
			},
			{
				displayName: 'Tabular Section Names or IDs',
				name: 'tabularSections',
				type: 'multiOptions',
				typeOptions: OF_OBJECT('getTabularSections'),
				default: [],
				description:
					'Tables of the record to read with it, such as the goods of an order. Not read when this node is itself an AI agent\'s tool. In a workflow called by another tool, the node runs in normal mode and reads them. Choose from the list, or specify IDs using an <a href="https://docs.n8n.io/code/expressions/">expression</a>.',
				displayOptions: show(...READS),
			},
			{
				displayName: 'Include Marked for Deletion',
				name: 'includeDeleted',
				type: 'boolean',
				default: false,
				description: 'Whether to include records marked for deletion',
				displayOptions: show('getMany', 'search'),
			},
		],
		[
			{ ...NAMES, displayOptions: show(...READS) },
			{ ...SKIP, displayOptions: show('getMany', 'search') },
			{ ...ALLOWED_ONLY, displayOptions: show('getMany', 'search') },
			{
				displayName: 'Include All Tables',
				name: 'includeTables',
				type: 'boolean',
				default: true,
				description: 'Whether to read every table of the record, such as the goods of an order',
				displayOptions: show('get'),
			},
			{
				displayName: 'Include All Tables',
				name: 'includeTables',
				type: 'boolean',
				default: true,
				description:
					'Whether to read every table of the records too, such as the goods of each order. Without this option lists come without tables.',
				displayOptions: show('getMany', 'search'),
			},
			{
				displayName: 'Post the Document',
				name: 'postDocument',
				type: 'boolean',
				default: true,
				description: 'Whether to post the new document as soon as it is saved',
				displayOptions: show('create'),
			},
			{
				displayName: 'Post Again',
				name: 'repost',
				type: 'boolean',
				default: true,
				description:
					'Whether to change a posted document too and post it again. With the 1C extension, and Safe mode off for it, 1C does both in one transaction or changes nothing. Otherwise the node unposts the document, changes it and posts it: if a step fails, the node posts it as it was, or says that it is unposted, so do not use Retry On Fail then. Without this option a posted document is refused.',
				displayOptions: show('update'),
			},
			{
				displayName: 'Check Required Fields',
				name: 'checkRequired',
				type: 'boolean',
				default: true,
				description: 'Whether 1C also checks that the fields it marks as required are filled',
				displayOptions: show('saveTogether'),
			},
		],
	),
];
