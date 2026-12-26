import type { INodeProperties } from 'n8n-workflow';
import type { Show } from './common';
import {
	at,
	BY_NAME,
	filterRows,
	JSON_DATA,
	limitFields,
	MATCH,
	NOT_A_TOOL,
	objectField,
	operations,
	options,
	outputFile,
	periodFields,
	picker,
	RAW_FILTER,
	recordField,
	simplify,
	SKIP,
	sortRows,
} from './common';

const PRODUCT = ['getMany'];
const product = (more: Show = {}) => at('product', PRODUCT, more);

export const productProperties: INodeProperties[] = [
	operations(
		'product',
		[
			{
				name: 'Get Many',
				value: 'getMany',
				action: 'Get many products with stock and price',
				description: 'Find products and return their stock and price as of now',
			},
		],
		'getMany',
	),
	{
		displayName: 'Search Text',
		name: 'searchText',
		type: 'string',
		default: '',
		placeholder: 'e.g. masina de spalat Bosch',
		description: 'Product name, article or code. Leave empty to get every product.',
		displayOptions: product(),
	},
	{
		displayName: 'Found in This 1C',
		name: 'settings',
		type: 'resourceMapper',
		noDataExpression: true,
		required: true,
		default: { mappingMode: 'defineBelow', value: null },
		typeOptions: {
			resourceMapper: {
				resourceMapperMethod: 'getProductSettings',
				mode: 'add',
				valuesLabel: 'Found in This 1C',
				fieldWords: { singular: 'setting', plural: 'settings' },
				addAllFields: true,
				supportAutoMap: false,
			},
		},
		description: 'Where this 1C keeps its stock and prices',
		displayOptions: product(),
	},
	...limitFields('product', PRODUCT),
	options(product(), [
		{
			displayName: 'Low Stock Threshold',
			name: 'lowStockThreshold',
			type: 'number',
			typeOptions: { minValue: 0 },
			default: 5,
			description: 'A quantity above zero and up to this number shows as low',
			displayOptions: { show: { stockDisplay: ['bands'] } },
		},
		{
			displayName: 'Search In Names or IDs',
			name: 'searchFields',
			type: 'multiOptions',
			typeOptions: { loadOptionsMethod: 'getProductFields' },
			default: [],
			description:
				'The text fields to search in. Empty takes those that 1C itself searches. Choose from the list, or specify IDs using an <a href="https://docs.n8n.io/code/expressions/">expression</a>.',
		},
		{
			displayName: 'Stock Display',
			name: 'stockDisplay',
			type: 'options',
			options: [
				{ name: 'Exact Quantity', value: 'exact' },
				{ name: 'In Stock or Out of Stock', value: 'yesNo' },
				{ name: 'In Stock, Low or Out of Stock', value: 'bands' },
			],
			default: 'yesNo',
			description:
				'How much of the stock to show. Without this option a workflow gets the quantity, and an AI agent only whether it is in stock.',
		},
		{
			displayName: 'Warehouse Names or IDs',
			name: 'warehouses',
			type: 'multiOptions',
			typeOptions: { loadOptionsMethod: 'getWarehouses' },
			default: [],
			description:
				'The warehouses whose stock counts. Empty counts all. Choose from the list, or specify IDs using an <a href="https://docs.n8n.io/code/expressions/">expression</a>.',
		},
	]),
];

const register = (operation: string[], more: Show = {}) => at('register', operation, more);
const OF_REGISTER = ['register.value', 'view'];
const ROWS_ONLY = ['records', 'sliceLast', 'sliceFirst', 'entries'];

const registerField = (operation: string[], description: string, method: string): INodeProperties =>
	picker(
		{ displayName: 'Register', name: 'register', description, displayOptions: register(operation) },
		method,
		{ ...BY_NAME, placeholder: 'e.g. AccumulationRegister_ТоварыНаСкладах' },
	);

const rowMapper = (
	name: string,
	operation: string,
	method: string,
	description: string,
): INodeProperties => ({
	displayName: 'Fields',
	name,
	type: 'resourceMapper',
	noDataExpression: true,
	default: { mappingMode: 'defineBelow', value: null },
	required: true,
	typeOptions: {
		loadOptionsDependsOn: ['register.value'],
		resourceMapper: {
			resourceMapperMethod: method,
			mode: 'add',
			fieldWords: { singular: 'field', plural: 'fields' },
			addAllFields: true,
			multiKeyMatch: false,
		},
	},
	description,
	displayOptions: register([operation]),
});

export const registerProperties: INodeProperties[] = [
	operations(
		'register',
		[
			{
				name: 'Delete Row',
				value: 'deleteRow',
				action: 'Delete register row',
				description:
					'Delete one row of a register that people fill in by hand, such as a currency rate',
				displayOptions: NOT_A_TOOL,
			},
			{
				name: 'Get Rows',
				value: 'getRows',
				action: 'Get stock or debts or prices or sales totals',
				description: 'Read balances, turnovers, latest values or rows of any register',
			},
			{
				name: 'Save Row',
				value: 'saveRow',
				action: 'Save register row, such as a currency rate',
				description: 'Write a currency rate, a barcode or another row that people fill in by hand',
				displayOptions: NOT_A_TOOL,
			},
		],
		'getRows',
	),
	registerField(
		['getRows'],
		'Where 1C keeps the numbers, such as stock in warehouses, sales, debts or prices',
		'searchRegisters',
	),
	registerField(
		['deleteRow', 'saveRow'],
		'The register to write to. The list has only those that take rows from outside.',
		'searchWritableRegisters',
	),
	{
		displayName: 'View Name or ID',
		name: 'view',
		type: 'options',
		typeOptions: {
			loadOptionsMethod: 'getRegisterTables',
			loadOptionsDependsOn: ['register.value'],
		},
		default: '',
		description:
			'Automatic reads the balance where there is one, else the turnovers or the latest values. The list has what this register offers. Choose from the list, or specify an ID using an <a href="https://docs.n8n.io/code/expressions/">expression</a>.',
		displayOptions: register(['getRows']),
	},
	...periodFields(register(['getRows']), {
		name: 'All Until Now',
		description: 'Balances and latest values as of now, everything else from the beginning',
	}),
	{
		displayName: 'Group By Names or IDs',
		name: 'dimensions',
		type: 'multiOptions',
		typeOptions: { loadOptionsMethod: 'getDimensions', loadOptionsDependsOn: OF_REGISTER },
		default: [],
		description:
			'What to count the totals for, such as the customer. Empty takes the fields chosen in Field Names, or else counts for everything. Choose from the list, or specify IDs using an <a href="https://docs.n8n.io/code/expressions/">expression</a>.',
		displayOptions: {
			show: { resource: ['register'], operation: ['getRows'] },
			hide: { view: ROWS_ONLY },
		},
	},
	filterRows(
		register(['getRows']),
		'searchRegisterFields',
		'Conditions the rows must meet. A total can be filtered only by what it is grouped by.',
	),
	...limitFields('register', ['getRows']),
	simplify(register(['getRows'])),
	rowMapper(
		'rowColumns',
		'saveRow',
		'getRowColumns',
		'A linked record is given by its name, code or key. A row with the same key fields is replaced.',
	),
	rowMapper('rowKeys', 'deleteRow', 'getRowKeys', 'The key fields of the row to delete'),
	options(register(['getRows']), [
		{
			displayName: 'Account Codes',
			name: 'accountCodes',
			type: 'string',
			default: '',
			placeholder: 'e.g. 221, 521',
			description:
				'For accounting: the accounts to read, with commas between. Subaccounts are included.',
		},
		{
			displayName: 'Field Names or IDs',
			name: 'fields',
			type: 'multiOptions',
			typeOptions: {
				loadOptionsMethod: 'getReadableRegisterFields',
				loadOptionsDependsOn: OF_REGISTER,
			},
			default: [],
			description:
				'The only fields to return. Empty returns every field. Choose from the list, or specify IDs using an <a href="https://docs.n8n.io/code/expressions/">expression</a>.',
		},
		{ ...MATCH, displayOptions: { show: { '/view': ['records'] } } },
		{ ...RAW_FILTER, displayOptions: { show: { '/view': ['records'] }, ...NOT_A_TOOL } },
		{ ...SKIP, displayOptions: { show: { '/view': ['records'] } } },
	]),
	options(register(['saveRow']), [JSON_DATA]),
	options(register(['deleteRow']), [JSON_DATA]),
	sortRows(register(['getRows']), 'searchRegisterFields'),
];

const report = (more: Show = {}) => at('report', ['run'], more);

export const reportProperties: INodeProperties[] = [
	operations(
		'report',
		[
			{
				name: 'Run',
				value: 'run',
				action: 'Run report as rows or PDF or Excel',
				description: 'Get a report of 1C as rows, PDF or Excel. Needs the 1C extension.',
			},
		],
		'run',
	),
	picker(
		{
			displayName: 'Report',
			name: 'report',
			description: 'The report to run, also one that your 1C partner has added',
			displayOptions: report(),
		},
		'searchReports',
		{ ...BY_NAME, placeholder: 'e.g. Продажи' },
	),
	{
		displayName: 'Settings Name or ID',
		name: 'settings',
		type: 'options',
		typeOptions: { loadOptionsMethod: 'getReportSettings', loadOptionsDependsOn: ['report.value'] },
		default: '',
		description:
			'The settings to use, also those someone saved in 1C. The easiest way to a report that fits: set it up in 1C, save the settings, choose them here. Choose from the list, or specify an ID using an <a href="https://docs.n8n.io/code/expressions/">expression</a>.',
		displayOptions: report(),
	},
	...periodFields(report(), {
		name: 'As in the Settings',
		description: 'The period that is saved in the settings',
	}),
	{
		displayName: 'Format',
		name: 'format',
		type: 'options',
		options: [
			{
				name: 'Cells',
				value: 'cells',
				description: 'The table as 1C shows it, one item per line',
				displayOptions: NOT_A_TOOL,
			},
			{ name: 'Excel', value: 'xlsx', displayOptions: NOT_A_TOOL },
			{ name: 'PDF', value: 'pdf', displayOptions: NOT_A_TOOL },
			{ name: 'Rows', value: 'rows', description: 'The data behind the report, without subtotals' },
		],
		default: 'rows',
		displayOptions: report(),
	},
	filterRows(
		report(),
		'searchReportFields',
		'Conditions on the report, and its own parameters, such as the currency',
	),
	...limitFields('report', ['run'], { format: ['rows', 'cells'] }),
	outputFile(report({ format: ['pdf', 'xlsx'] })),
];

const file = (operation: string[]) => at('file', operation);

export const fileProperties: INodeProperties[] = [
	operations(
		'file',
		[
			{
				name: 'Download',
				value: 'download',
				action: 'Download file of a record',
				description: 'Get a file that is attached to a record. Needs the 1C extension.',
			},
			{
				name: 'Get Many',
				value: 'getMany',
				action: 'Get many files of a record',
				description: 'List the files attached to a record. Needs the 1C extension.',
			},
			{
				name: 'Upload',
				value: 'upload',
				action: 'Upload file to a record',
				description: 'Attach a file to a record. Needs the 1C extension.',
			},
		],
		'getMany',
	),
	objectField(file(['getMany', 'upload'])),
	recordField(file(['getMany', 'upload']), 'The record that the files belong to'),
	{
		displayName: 'File',
		name: 'file',
		type: 'string',
		required: true,
		default: '={{ $json.file }}',
		description: 'The file, as Get Many returns it',
		displayOptions: file(['download']),
	},
	outputFile(file(['download'])),
	{
		displayName: 'Input Binary Field',
		name: 'binaryPropertyName',
		type: 'string',
		required: true,
		default: 'data',
		hint: 'The name of the input field containing the binary file data to be uploaded',
		displayOptions: file(['upload']),
	},
	options(file(['upload']), [
		{
			displayName: 'File Name',
			name: 'fileName',
			type: 'string',
			default: '',
			placeholder: 'e.g. invoice.pdf',
			description: 'The name the file gets in 1C. Without it the file keeps its name.',
		},
	]),
];

const system = (operation: string[], more: Show = {}) => at('system', operation, more);
const parameterRows = (
	displayOptions: INodeProperties['displayOptions'],
	values: INodeProperties[],
): INodeProperties => ({
	displayName: 'Parameters',
	name: 'parameters',
	type: 'fixedCollection',
	typeOptions: { multipleValues: true },
	placeholder: 'Add Parameter',
	default: {},
	displayOptions,
	options: [{ displayName: 'Parameter', name: 'parameters', values }],
});
const NAME: INodeProperties = { displayName: 'Name', name: 'name', type: 'string', default: '' };
const VALUE: INodeProperties = { displayName: 'Value', name: 'value', type: 'string', default: '' };

export const systemProperties: INodeProperties[] = [
	operations(
		'system',
		[
			{
				name: 'Call HTTP Service',
				value: 'callHttpService',
				action: 'Call HTTP service of 1C',
				description: 'Call a service that your 1C partner has published in the same base',
				displayOptions: NOT_A_TOOL,
			},
			{
				name: 'Check Connection',
				value: 'checkConnection',
				action: 'Check connection to 1C',
				description: 'See step by step what works with this 1C and what is missing',
				displayOptions: NOT_A_TOOL,
			},
			{
				name: 'Describe',
				value: 'describe',
				action: 'Describe what 1C has',
				description:
					'List the objects and reports of this 1C, or the fields, tables and print forms of one',
				displayOptions: NOT_A_TOOL,
			},
			{
				name: 'Get Event Log',
				value: 'getEventLog',
				action: 'Get event log of 1C',
				description: 'Who changed what, and what went wrong. Needs the 1C extension.',
				displayOptions: NOT_A_TOOL,
			},
			{
				name: 'Publish Objects',
				value: 'publishObjects',
				action: 'Publish objects of 1C for n8n',
				description:
					'Let n8n see more catalogs, documents and registers. Needs the 1C extension and, once, an administrator credential.',
				displayOptions: NOT_A_TOOL,
			},
			{
				name: 'Run Command',
				value: 'runCommand',
				action: 'Run command that a 1C partner added',
				description: 'Run a command of an added data processor. Needs the 1C extension.',
				displayOptions: NOT_A_TOOL,
			},
			{
				name: 'Run Query',
				value: 'runQuery',
				action: 'Run query in the 1C language',
				description: 'Read any data with a query. It cannot change data. Needs the 1C extension.',
			},
		],
		'checkConnection',
	),
	{
		displayName: 'Query',
		name: 'queryText',
		type: 'string',
		typeOptions: { rows: 8 },
		required: true,
		noDataExpression: true,
		default: '',
		placeholder:
			'e.g. ВЫБРАТЬ Т.Ссылка, Т.Наименование ИЗ Справочник.Номенклатура КАК Т ГДЕ Т.Артикул = &Артикул',
		description:
			'A query in the 1C query language, with Russian or English keywords. Put values in as &Name and give them under Parameters, never into the text.',
		displayOptions: system(['runQuery']),
	},
	{
		displayName: 'Command Name or ID',
		name: 'command',
		type: 'options',
		typeOptions: { loadOptionsMethod: 'getCommands' },
		required: true,
		default: '',
		description:
			'The list has the commands that an administrator has added under Additional Reports and Data Processors and that run on the server. Choose from the list, or specify an ID using an <a href="https://docs.n8n.io/code/expressions/">expression</a>.',
		displayOptions: system(['runCommand']),
	},
	{
		displayName: 'Method',
		name: 'method',
		type: 'options',
		options: ['DELETE', 'GET', 'PATCH', 'POST', 'PUT'].map((value) => ({ name: value, value })),
		default: 'GET',
		displayOptions: system(['callHttpService']),
	},
	{
		displayName: 'Path',
		name: 'path',
		type: 'string',
		required: true,
		default: '',
		placeholder: 'e.g. myservice/orders',
		description: 'The path after /hs/, in the letter case 1C has it',
		displayOptions: system(['callHttpService']),
	},
	parameterRows(system(['runQuery']), [
		NAME,
		{
			...VALUE,
			description:
				'The value, or an expression that gives a list for conditions such as В (&List). 1C knows the type from the query. A record is given by its key, number, code or name.',
		},
	]),
	parameterRows(system(['callHttpService', 'runCommand']), [NAME, VALUE]),
	{
		displayName: 'Body',
		name: 'body',
		type: 'json',
		default: '',
		description: 'JSON to send. Leave empty to send nothing.',
		displayOptions: system(['callHttpService'], { method: ['DELETE', 'PATCH', 'POST', 'PUT'] }),
	},
	...limitFields('system', ['runQuery']),
	options(system(['runCommand']), [
		{
			displayName: 'Object Name or ID',
			name: 'object',
			type: 'options',
			typeOptions: { loadOptionsMethod: 'getObjects' },
			default: '',
			description:
				'The kind of the records, for a command that works on records. Choose from the list, or specify an ID using an <a href="https://docs.n8n.io/code/expressions/">expression</a>.',
		},
		{
			displayName: 'Records',
			name: 'records',
			type: 'string',
			default: '',
			description:
				'The records the command works on: their keys, numbers or codes, with commas between',
		},
	]),
	options(system(['callHttpService']), [
		{
			displayName: 'Put Output File in Field',
			name: 'binaryPropertyName',
			type: 'string',
			default: 'data',
			hint: 'The name of the output binary field to put the file in',
		},
		{
			displayName: 'Response Format',
			name: 'responseFormat',
			type: 'options',
			options: [
				{ name: 'Autodetect', value: 'auto' },
				{ name: 'File', value: 'binary' },
				{ name: 'JSON', value: 'json' },
				{ name: 'Text', value: 'text' },
			],
			default: 'auto',
		},
	]),
	objectField(
		system(['describe']),
		'The object or report to describe. Leave empty for the list of everything.',
		false,
		'searchDescribable',
	),
	{
		displayName: 'Objects to Publish Names or IDs',
		name: 'publish',
		type: 'multiOptions',
		typeOptions: { loadOptionsMethod: 'getUnpublished' },
		required: true,
		default: [],
		description:
			'What n8n may see from now on, such as All Documents. It only adds. The role of the 1C user still decides who may read what. Choose from the list, or specify IDs using an <a href="https://docs.n8n.io/code/expressions/">expression</a>.',
		displayOptions: system(['publishObjects']),
	},
	{
		displayName: 'Preview Only',
		name: 'previewOnly',
		type: 'boolean',
		default: true,
		description:
			'Whether to only show what would be published, with the records the chosen objects link to. Turn it off to publish.',
		displayOptions: system(['publishObjects']),
	},
	{
		displayName: 'Only Errors',
		name: 'onlyErrors',
		type: 'boolean',
		default: true,
		description: 'Whether to return only errors, or every entry of the log',
		displayOptions: system(['getEventLog']),
	},
	...limitFields('system', ['getEventLog'])
		.slice(1)
		.map((field) => ({ ...field, displayOptions: system(['getEventLog']) })),
	options(system(['getEventLog']), [
		{
			displayName: 'Event',
			name: 'event',
			type: 'string',
			default: '',
			placeholder: 'e.g. _$Data$_.Post',
			description: 'Only this event, by the name 1C gives it in the log',
		},
		{
			displayName: 'Start',
			name: 'start',
			type: 'string',
			default: '',
			placeholder: 'e.g. 2026-12-25',
			description: 'The first day to read. Without it the last 24 hours are read.',
		},
		{
			displayName: 'User',
			name: 'user',
			type: 'string',
			default: '',
			description: 'Only what this 1C user did',
		},
	]),
];
