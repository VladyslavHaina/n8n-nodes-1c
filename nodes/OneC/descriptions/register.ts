import type { INodeProperties } from 'n8n-workflow';
import {
	ALLOWED_ONLY,
	combine,
	conditionRows,
	limit,
	NAMES,
	optional,
	rawFilter,
	show as showFor,
	SKIP,
	sortRows,
} from './shared';

const TOTALS = ['balance', 'turnovers', 'balanceAndTurnovers'];
const PERIODS = ['turnovers', 'balanceAndTurnovers'];
const READS = ['getRecords', 'sliceLast', 'sliceFirst', ...TOTALS];
const WRITES = ['saveRow', 'deleteRow'];

const show = (...operation: string[]) => showFor('register', operation);
const OF_REGISTER = (loadOptionsMethod: string) => ({
	loadOptionsMethod,
	loadOptionsDependsOn: ['register', 'operation'],
});

export const registerProperties: INodeProperties[] = [
	{
		displayName: 'Operation',
		name: 'operation',
		type: 'options',
		noDataExpression: true,
		displayOptions: { show: { resource: ['register'] } },
		options: [
			{
				name: 'Delete Row',
				value: 'deleteRow',
				description: 'Delete a row of an information register that has no recorder',
				action: 'Write to 1C by deleting a register row',
			},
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
				description: 'Rows stored in a register, a document journal or a constant',
				action: 'Read register records',
			},
			{
				name: 'Get Turnovers',
				value: 'turnovers',
				description: 'Turnovers of an accumulation or accounting register for a period',
				action: 'Read register turnovers',
			},
			{
				name: 'Save Row',
				value: 'saveRow',
				description:
					'Write a row of an information register that has no recorder, such as a currency rate or a barcode',
				action: 'Write a register row',
			},
		],
		default: 'getRecords',
	},
	{
		displayName: 'Register Name or ID',
		name: 'register',
		type: 'options',
		typeOptions: { loadOptionsMethod: 'getRegisterSets', loadOptionsDependsOn: ['operation'] },
		required: true,
		default: '',
		description:
			'The register; Get Records also reads document journals and constants. Choose from the list, or specify an ID using an <a href="https://docs.n8n.io/code/expressions/">expression</a>.',
		displayOptions: show(...READS, ...WRITES),
	},
	{
		displayName: 'Row',
		name: 'row',
		type: 'json',
		required: true,
		default: '{}',
		description:
			'The row as a JSON object with 1C field names, for example {"Period": "2026-12-25", "Валюта": "EUR", "Курс": 19.5, "Кратность": 1}. Every key field must be there: Period, if the register has it, and all dimensions. If a row with these keys exists, Save Row changes it. A link takes the exact name or code of its record, or its key.',
		displayOptions: show(...WRITES),
	},
	{
		displayName: 'Period',
		name: 'period',
		type: 'string',
		default: '',
		placeholder: 'e.g. 2026-11-24',
		description:
			'Date of the values or balances, like 2026-11-24 or 2026-11-24T10:15. Empty means now for latest values and balances, and the earliest values ever recorded for first values. Now is the time in the 1C Time Zone of the credential, or in the workflow time zone when that is empty.',
		displayOptions: show('sliceLast', 'sliceFirst', 'balance'),
	},
	{
		displayName: 'Start Period',
		name: 'startPeriod',
		type: 'string',
		required: true,
		default: '',
		placeholder: 'e.g. 2026-11-01',
		description: 'First day of the period; a date without a time starts at 00:00:00',
		displayOptions: show(...PERIODS),
	},
	{
		displayName: 'End Period',
		name: 'endPeriod',
		type: 'string',
		required: true,
		default: '',
		placeholder: 'e.g. 2026-11-30',
		description: 'Last day of the period; a date without a time ends at 23:59:59',
		displayOptions: show(...PERIODS),
	},
	{
		displayName: 'Dimension Names or IDs',
		name: 'dimensions',
		type: 'multiOptions',
		typeOptions: OF_REGISTER('getDimensions'),
		default: [],
		description:
			'Dimensions to group the totals by. Empty groups by all of them. Choose from the list, or specify IDs using an <a href="https://docs.n8n.io/code/expressions/">expression</a>.',
		displayOptions: show(...TOTALS),
	},
	conditionRows(
		{
			displayName: 'Conditions',
			name: 'conditions',
			description: 'Conditions the rows must all meet',
			displayOptions: show('sliceLast', 'sliceFirst'),
		},
		OF_REGISTER('getRegisterFields'),
	),
	conditionRows(
		{
			displayName: 'Conditions',
			name: 'conditions',
			description: 'Conditions on dimensions that the totals must all meet',
			displayOptions: show(...TOTALS),
		},
		OF_REGISTER('getDimensions'),
	),
	conditionRows(
		{
			displayName: 'Filters',
			name: 'filters',
			description: 'Conditions the records must meet',
			displayOptions: show('getRecords'),
		},
		OF_REGISTER('getRegisterFields'),
	),
	...limit('register', READS, true),
	...optional(
		'register',
		[
			{
				displayName: 'Field Names or IDs',
				name: 'fields',
				type: 'multiOptions',
				typeOptions: OF_REGISTER('getReadableRegisterFields'),
				default: [],
				description:
					'Fields to return. Empty returns all. When this node is itself the tool of an AI agent, the agent sees only the fields chosen here. Inside a workflow called by another tool, the node runs as a normal node. Choose from the list, or specify IDs using an <a href="https://docs.n8n.io/code/expressions/">expression</a>.',
				displayOptions: show(...READS),
			},
			{
				displayName: 'Account Codes',
				name: 'accountCodes',
				type: 'string',
				default: '',
				placeholder: 'e.g. 216, 217',
				description:
					'Accounting registers only: comma-separated account codes. Subaccounts are included.',
				displayOptions: show(...TOTALS),
			},
			combine(show('getRecords')),
			rawFilter(show('getRecords'), "e.g. Period ge datetime'2026-11-01T00:00:00'"),
			sortRows(show('getRecords'), OF_REGISTER('getRegisterFields')),
		],
		[
			{ ...NAMES, displayOptions: show(...READS) },
			{ ...SKIP, displayOptions: show('getRecords') },
			{ ...ALLOWED_ONLY, displayOptions: show(...READS) },
		],
	),
];
