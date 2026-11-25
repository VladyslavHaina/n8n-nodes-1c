import type { INodeProperties } from 'n8n-workflow';
import { MAX_LIMIT } from '../../shared/constants';

const ALL = [
	'getRecords',
	'sliceLast',
	'sliceFirst',
	'balance',
	'turnovers',
	'balanceAndTurnovers',
];
const TOTALS = ['balance', 'turnovers', 'balanceAndTurnovers'];
const PERIODS = ['turnovers', 'balanceAndTurnovers'];

const show = (operation: string[]) => ({ show: { resource: ['register'], operation } });

const OPERATORS = [
	{ name: 'Contains', value: 'contains' },
	{ name: 'Equals', value: 'eq' },
	{ name: 'Greater Than', value: 'gt' },
	{ name: 'Greater Than or Equal', value: 'ge' },
	{ name: 'Less Than', value: 'lt' },
	{ name: 'Less Than or Equal', value: 'le' },
	{ name: 'Not Equals', value: 'ne' },
	{ name: 'Starts With', value: 'startsWith' },
];

function conditionRows(
	name: string,
	displayName: string,
	description: string,
	fieldsMethod: string,
	operations: string[],
): INodeProperties {
	return {
		displayName,
		name,
		type: 'fixedCollection',
		typeOptions: { multipleValues: true },
		placeholder: 'Add Condition',
		default: {},
		description,
		displayOptions: show(operations),
		options: [
			{
				displayName: 'Condition',
				name: 'conditions',
				values: [
					{
						displayName: 'Field Name or ID',
						name: 'field',
						type: 'options',
						typeOptions: {
							loadOptionsMethod: fieldsMethod,
							loadOptionsDependsOn: ['register', 'operation'],
						},
						default: '',
						description:
							'Choose from the list, or specify an ID using an <a href="https://docs.n8n.io/code/expressions/">expression</a>',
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
					},
				],
			},
		],
	};
}

export const registerProperties: INodeProperties[] = [
	{
		displayName: 'Operation',
		name: 'operation',
		type: 'options',
		noDataExpression: true,
		displayOptions: { show: { resource: ['register'] } },
		options: [
			{
				name: 'Get Balance',
				value: 'balance',
				description: 'Balances of an accumulation or accounting register',
				action: 'Read register balances',
			},
			{
				name: 'Get Balance and Turnovers',
				value: 'balanceAndTurnovers',
				description: 'Opening and closing balances with turnovers for a period',
				action: 'Read register balances and turnovers',
			},
			{
				name: 'Get First Values',
				value: 'sliceFirst',
				description: 'Earliest values of an information register at a date',
				action: 'Read the earliest values of a register',
			},
			{
				name: 'Get Latest Values',
				value: 'sliceLast',
				description: 'Latest values of an information register at a date, such as current prices',
				action: 'Read the latest values of a register',
			},
			{
				name: 'Get Records',
				value: 'getRecords',
				description: 'Rows stored in a register',
				action: 'Read register records',
			},
			{
				name: 'Get Turnovers',
				value: 'turnovers',
				description: 'Turnovers of an accumulation or accounting register for a period',
				action: 'Read register turnovers',
			},
		],
		default: 'getRecords',
	},
	{
		displayName: 'Register Name or ID',
		name: 'register',
		type: 'options',
		typeOptions: { loadOptionsMethod: 'getRegisterSets' },
		required: true,
		default: '',
		description:
			'The information, accumulation or accounting register. Choose from the list, or specify an ID using an <a href="https://docs.n8n.io/code/expressions/">expression</a>.',
		displayOptions: show(ALL),
	},
	{
		displayName: 'Period',
		name: 'period',
		type: 'string',
		default: '',
		placeholder: 'e.g. 2026-11-24',
		description:
			'Date of the values or balances, like 2026-11-24 or 2026-11-24T10:15. Empty means now for latest values and balances, and the earliest values ever recorded for first values. Now is the time in the workflow time zone, so set that to the time zone of the 1C server.',
		displayOptions: show(['sliceLast', 'sliceFirst', 'balance']),
	},
	{
		displayName: 'Start Period',
		name: 'startPeriod',
		type: 'string',
		required: true,
		default: '',
		placeholder: 'e.g. 2026-11-01',
		description: 'First day of the period; a date without a time starts at 00:00:00',
		displayOptions: show(PERIODS),
	},
	{
		displayName: 'End Period',
		name: 'endPeriod',
		type: 'string',
		required: true,
		default: '',
		placeholder: 'e.g. 2026-11-30',
		description: 'Last day of the period; a date without a time ends at 23:59:59',
		displayOptions: show(PERIODS),
	},
	{
		displayName: 'Field Names or IDs',
		name: 'fields',
		type: 'multiOptions',
		typeOptions: {
			loadOptionsMethod: 'getRegisterFields',
			loadOptionsDependsOn: ['register', 'operation'],
		},
		default: [],
		description:
			'Fields to return. Empty returns all. When this node is itself the tool of an AI agent, the agent sees only the fields chosen here. Inside a workflow called by another tool, the node runs as a normal node. Choose from the list, or specify IDs using an <a href="https://docs.n8n.io/code/expressions/">expression</a>.',
		displayOptions: show(ALL),
	},
	{
		displayName: 'Dimension Names or IDs',
		name: 'dimensions',
		type: 'multiOptions',
		typeOptions: {
			loadOptionsMethod: 'getDimensions',
			loadOptionsDependsOn: ['register', 'operation'],
		},
		default: [],
		description:
			'Dimensions to group the totals by. Empty groups by all of them. Choose from the list, or specify IDs using an <a href="https://docs.n8n.io/code/expressions/">expression</a>.',
		displayOptions: show(TOTALS),
	},
	{
		displayName: 'Account Codes',
		name: 'accountCodes',
		type: 'string',
		default: '',
		placeholder: 'e.g. 216, 217',
		description:
			'Accounting registers only: comma-separated account codes. Subaccounts are included.',
		displayOptions: show(TOTALS),
	},
	conditionRows(
		'conditions',
		'Conditions',
		'Conditions the rows must all meet',
		'getRegisterFields',
		['sliceLast', 'sliceFirst'],
	),
	conditionRows(
		'conditions',
		'Conditions',
		'Conditions on dimensions that the totals must all meet',
		'getDimensions',
		TOTALS,
	),
	conditionRows('filters', 'Filters', 'Conditions the records must meet', 'getRegisterFields', [
		'getRecords',
	]),
	{
		displayName: 'Combine Filters',
		name: 'combine',
		type: 'options',
		options: [
			{ name: 'All Filters Must Match (And)', value: 'and' },
			{ name: 'Any Filter Must Match (Or)', value: 'or' },
		],
		default: 'and',
		displayOptions: show(['getRecords']),
	},
	{
		displayName: 'Raw Filter',
		name: 'rawFilter',
		type: 'string',
		default: '',
		placeholder: "e.g. Period ge datetime'2026-11-01T00:00:00'",
		description:
			'An OData $filter expression, added to the filters with and. Not available when this node is itself the tool of an AI agent. Inside a workflow called by another tool, the node runs as a normal node and sends it as written, so never build it from untrusted input.',
		displayOptions: show(['getRecords']),
	},
	{
		displayName: 'Order By',
		name: 'orderBy',
		type: 'fixedCollection',
		typeOptions: { multipleValues: true },
		placeholder: 'Add Sort Rule',
		default: {},
		displayOptions: show(['getRecords']),
		options: [
			{
				displayName: 'Rule',
				name: 'rules',
				values: [
					{
						displayName: 'Field Name or ID',
						name: 'field',
						type: 'options',
						typeOptions: {
							loadOptionsMethod: 'getRegisterFields',
							loadOptionsDependsOn: ['register', 'operation'],
						},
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
		displayName: 'Return All',
		name: 'returnAll',
		type: 'boolean',
		default: false,
		description: 'Whether to return all results or only up to a given limit',
		displayOptions: show(ALL),
	},
	{
		displayName: 'Limit',
		name: 'limit',
		type: 'number',
		typeOptions: { minValue: 1, maxValue: MAX_LIMIT },
		default: 50,
		description: 'Max number of results to return',
		displayOptions: { show: { resource: ['register'], operation: ALL, returnAll: [false] } },
	},
];
