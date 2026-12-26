import type { INodeProperties } from 'n8n-workflow';
import { conditionRows, fileField, limit, needsExtension, show as showFor } from './shared';

const query = (...operation: string[]) => showFor('query', operation);
const report = (...operation: string[]) => showFor('report', operation);
const printForm = (...operation: string[]) => showFor('printForm', operation);
const file = (...operation: string[]) => showFor('file', operation);

const FILE_FORMATS = [
	{ name: 'Cells', value: 'cells', description: 'The table as 1C shows it, one item per line' },
	{ name: 'Excel', value: 'xlsx' },
	{ name: 'PDF', value: 'pdf' },
];

export const queryProperties: INodeProperties[] = [
	{
		displayName: 'Operation',
		name: 'operation',
		type: 'options',
		noDataExpression: true,
		displayOptions: { show: { resource: ['query'] } },
		options: [
			{
				name: 'Run',
				value: 'run',
				description:
					"Read any data with a query in 1C's own query language. It cannot change data.",
				action: 'Read data with a 1C query',
			},
		],
		default: 'run',
	},
	needsExtension('query'),
	{
		displayName: 'Query',
		name: 'queryText',
		type: 'string',
		typeOptions: { rows: 8 },
		required: true,
		noDataExpression: true,
		default: '',
		placeholder:
			'e.g. ВЫБРАТЬ Т.Ссылка КАК Item, Т.Наименование КАК Name ИЗ Справочник.Номенклатура КАК Т ГДЕ Т.Артикул = &Артикул',
		description:
			'A query in the 1C query language, Russian or English keywords. Name the columns with КАК (AS). Put values in as &Name and give them under Query Parameters, never into the text.',
		displayOptions: query('run'),
	},
	{
		displayName: 'Query Parameters',
		name: 'queryParameters',
		type: 'fixedCollection',
		typeOptions: { multipleValues: true },
		placeholder: 'Add Parameter',
		default: {},
		displayOptions: query('run'),
		options: [
			{
				displayName: 'Parameter',
				name: 'parameters',
				values: [
					{
						displayName: 'Name',
						name: 'name',
						type: 'string',
						default: '',
						description: 'The name from the query, without &',
					},
					{
						displayName: 'Object Name or ID',
						name: 'object',
						type: 'options',
						typeOptions: { loadOptionsMethod: 'getObjectSets' },
						default: '',
						description:
							'The object that the key belongs to. Choose from the list, or specify an ID using an <a href="https://docs.n8n.io/code/expressions/">expression</a>.',
						displayOptions: { show: { type: ['record'] } },
					},
					{
						displayName: 'Type',
						name: 'type',
						type: 'options',
						options: [
							{ name: 'Date', value: 'date' },
							{ name: 'Number', value: 'number' },
							{ name: 'Record Key', value: 'record' },
							{ name: 'Text', value: 'text' },
							{ name: 'Yes or No', value: 'boolean' },
						],
						default: 'text',
					},
					{
						displayName: 'Value',
						name: 'value',
						type: 'string',
						default: '',
						description:
							'The value, or an expression that gives a list for conditions such as В (&List)',
					},
				],
			},
		],
	},
	...limit('query', ['run'], true),
];

export const reportProperties: INodeProperties[] = [
	{
		displayName: 'Operation',
		name: 'operation',
		type: 'options',
		noDataExpression: true,
		displayOptions: { show: { resource: ['report'] } },
		options: [
			{
				name: 'Describe',
				value: 'describe',
				description: 'Variants, parameters and filter fields of a report',
				action: 'Read what a report can be set to',
			},
			{
				name: 'Get Many',
				value: 'getMany',
				description: 'The reports the 1C user may run',
				action: 'Read the list of reports',
			},
			{
				name: 'Run',
				value: 'run',
				description: 'Run a report and get its rows, its cells, a PDF or an Excel file',
				action: 'Read a report',
			},
		],
		default: 'run',
	},
	needsExtension('report'),
	{
		displayName: 'Report Name or ID',
		name: 'report',
		type: 'options',
		typeOptions: { loadOptionsMethod: 'getReports' },
		required: true,
		default: '',
		description:
			'The report to run. Choose from the list, or specify an ID using an <a href="https://docs.n8n.io/code/expressions/">expression</a>.',
		displayOptions: report('describe', 'run'),
	},
	{
		displayName: 'Variant Name or ID',
		name: 'reportVariant',
		type: 'options',
		typeOptions: { loadOptionsMethod: 'getReportVariants', loadOptionsDependsOn: ['report'] },
		default: '',
		description:
			'The saved settings of the report. Empty takes the standard ones. Choose from the list, or specify an ID using an <a href="https://docs.n8n.io/code/expressions/">expression</a>.',
		displayOptions: report('run'),
	},
	{
		displayName: 'Start Period',
		name: 'reportStart',
		type: 'string',
		default: '',
		placeholder: 'e.g. 2026-11-01',
		description: 'First day of the report. Empty keeps the period of the variant.',
		displayOptions: report('run'),
	},
	{
		displayName: 'End Period',
		name: 'reportEnd',
		type: 'string',
		default: '',
		placeholder: 'e.g. 2026-11-30',
		description: 'Last day of the report. Empty keeps the period of the variant.',
		displayOptions: report('run'),
	},
	{
		displayName: 'Result',
		name: 'reportFormat',
		type: 'options',
		options: [
			...FILE_FORMATS,
			{
				name: 'Rows',
				value: 'rows',
				description:
					'The data behind the report, one item per row, without subtotals. The own code of the report does not run, so compare the figures once with Cells before you rely on them.',
			},
		],
		default: 'rows',
		displayOptions: report('run'),
	},
	conditionRows(
		{
			displayName: 'Report Filters',
			name: 'reportFilters',
			description:
				'Conditions on the report. A link takes the key of its record, or Catalog_Name/key when it can be of several kinds. For a field of a linked record, such as Контрагент.КодФискальный, use an expression.',
			displayOptions: report('run'),
		},
		{ loadOptionsMethod: 'getReportFilterFields', loadOptionsDependsOn: ['report'] },
	),
	{
		displayName: 'Report Parameters',
		name: 'reportParameters',
		type: 'fixedCollection',
		typeOptions: { multipleValues: true },
		placeholder: 'Add Parameter',
		default: {},
		description: 'Other parameters of the report, such as the currency',
		displayOptions: report('run'),
		options: [
			{
				displayName: 'Parameter',
				name: 'parameters',
				values: [
					{
						displayName: 'Name or ID',
						name: 'name',
						type: 'options',
						typeOptions: {
							loadOptionsMethod: 'getReportParameters',
							loadOptionsDependsOn: ['report'],
						},
						default: '',
						description:
							'Choose from the list, or specify an ID using an <a href="https://docs.n8n.io/code/expressions/">expression</a>',
					},
					{ displayName: 'Value', name: 'value', type: 'string', default: '' },
				],
			},
		],
	},
	...limit('report', ['run'], true, { reportFormat: ['rows', 'cells'] }),
	fileField(showFor('report', ['run'], { reportFormat: ['pdf', 'xlsx'] })),
];

export const printFormProperties: INodeProperties[] = [
	{
		displayName: 'Operation',
		name: 'operation',
		type: 'options',
		noDataExpression: true,
		displayOptions: { show: { resource: ['printForm'] } },
		options: [
			{
				name: 'Get Many',
				value: 'getMany',
				description: 'The print forms of an object, such as an invoice',
				action: 'Read the list of print forms',
			},
			{
				name: 'Print',
				value: 'print',
				description:
					'Make a PDF or an Excel file of one or more records, as the Print button of 1C does',
				action: 'Read a document as a PDF',
			},
		],
		default: 'print',
	},
	needsExtension('printForm'),
	{
		displayName: 'Object Name or ID',
		name: 'entitySet',
		type: 'options',
		typeOptions: { loadOptionsMethod: 'getObjectSets' },
		required: true,
		default: '',
		description:
			'The kind of document or catalog to print. Choose from the list, or specify an ID using an <a href="https://docs.n8n.io/code/expressions/">expression</a>.',
		displayOptions: printForm('getMany', 'print'),
	},
	{
		displayName: 'Keys',
		name: 'printKeys',
		type: 'string',
		required: true,
		default: '',
		placeholder: 'e.g. 8d04ce3c-1c4a-11e6-80c4-00155d0a0b00',
		description:
			'The Ref_Key of the record to print, or several with commas between them for one file',
		displayOptions: printForm('print'),
	},
	{
		displayName: 'Print Form Name or ID',
		name: 'printForm',
		type: 'options',
		typeOptions: { loadOptionsMethod: 'getPrintForms', loadOptionsDependsOn: ['entitySet'] },
		required: true,
		default: '',
		description:
			'The form to print, as in the Print menu of 1C. Choose from the list, or specify an ID using an <a href="https://docs.n8n.io/code/expressions/">expression</a>.',
		displayOptions: printForm('print'),
	},
	{
		displayName: 'Format',
		name: 'printFormat',
		type: 'options',
		options: FILE_FORMATS,
		default: 'pdf',
		displayOptions: printForm('print'),
	},
	fileField(showFor('printForm', ['print'], { printFormat: ['pdf', 'xlsx'] })),
];

export const fileProperties: INodeProperties[] = [
	{
		displayName: 'Operation',
		name: 'operation',
		type: 'options',
		noDataExpression: true,
		displayOptions: { show: { resource: ['file'] } },
		options: [
			{
				name: 'Download',
				value: 'download',
				description: 'Get a file that is attached to a record',
				action: 'Read an attached file',
			},
			{
				name: 'Get Many',
				value: 'getMany',
				description: 'The files attached to a record',
				action: 'Read the list of attached files',
			},
			{
				name: 'Upload',
				value: 'upload',
				description: 'Attach a file to a record',
				action: 'Write to 1C by attaching a file',
			},
		],
		default: 'getMany',
	},
	needsExtension('file'),
	{
		displayName: 'Object Name or ID',
		name: 'entitySet',
		type: 'options',
		typeOptions: { loadOptionsMethod: 'getObjectSets' },
		required: true,
		default: '',
		description:
			'The kind of record the files belong to. Choose from the list, or specify an ID using an <a href="https://docs.n8n.io/code/expressions/">expression</a>.',
		displayOptions: file('getMany', 'upload'),
	},
	{
		displayName: 'Key',
		name: 'key',
		type: 'string',
		required: true,
		default: '',
		placeholder: 'e.g. 8d04ce3c-1c4a-11e6-80c4-00155d0a0b00',
		description: 'The Ref_Key of the record, a GUID',
		displayOptions: file('getMany', 'upload'),
	},
	{
		displayName: 'File Object',
		name: 'fileObject',
		type: 'string',
		required: true,
		default: '={{ $json.type }}',
		description: 'The object that holds the file: the type from the Get Many operation',
		displayOptions: file('download'),
	},
	{
		displayName: 'File Key',
		name: 'fileKey',
		type: 'string',
		required: true,
		default: '={{ $json.Ref_Key }}',
		description: 'The Ref_Key of the file from the Get Many operation',
		displayOptions: file('download'),
	},
	fileField(file('download')),
	fileField(file('upload'), true),
	{
		displayName: 'File Name',
		name: 'fileName',
		type: 'string',
		default: '',
		placeholder: 'e.g. invoice.pdf',
		description: 'The name the file gets in 1C. Empty keeps the name of the input file.',
		displayOptions: file('upload'),
	},
];
