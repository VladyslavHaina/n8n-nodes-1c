import type { INodeProperties } from 'n8n-workflow';

const BY = (...watch: string[]) => ({ show: { watch } });

/** Version 2 of the trigger: what to watch and what starts it; how it is watched is found out. */
export const triggerProperties: INodeProperties[] = [
	{
		displayName: 'Object Names or IDs',
		name: 'objects',
		type: 'multiOptions',
		typeOptions: { loadOptionsMethod: 'getObjects' },
		required: true,
		default: [],
		description:
			'The documents and catalogs to watch, such as orders. Choose from the list, or specify IDs using an <a href="https://docs.n8n.io/code/expressions/">expression</a>.',
	},
	{
		displayName: 'Trigger On',
		name: 'events',
		type: 'multiOptions',
		options: [
			{ name: 'Changed', value: 'changed', description: 'An existing record was saved again' },
			{ name: 'Created', value: 'created', description: 'A new record was saved, posted or not' },
			{ name: 'Deleted', value: 'deleted' },
			{ name: 'Marked for Deletion', value: 'marked', description: 'Needs the 1C extension' },
			{
				name: 'Posted',
				value: 'posted',
				description:
					'A document was posted. Choose it alone to start once for each finished document.',
			},
			{ name: 'Unposted', value: 'unposted', description: 'Needs the 1C extension' },
		],
		required: true,
		default: ['created'],
		description:
			'What starts the workflow. A record comes once, also when several of these happened to it.',
	},
	{
		displayName: 'Options',
		name: 'options',
		type: 'collection',
		placeholder: 'Add Option',
		default: {},
		options: [
			{
				displayName: 'Field Names or IDs',
				name: 'fields',
				type: 'multiOptions',
				typeOptions: { loadOptionsMethod: 'getCommonFields', loadOptionsDependsOn: ['objects'] },
				default: [],
				description:
					'The only fields to return, together with the key. Without this option the whole record comes, with its tables. Choose from the list, or specify IDs using an <a href="https://docs.n8n.io/code/expressions/">expression</a>.',
			},
			{
				displayName: 'Include Changes Made by This Credential',
				name: 'includeOwn',
				type: 'boolean',
				default: true,
				description:
					'Whether changes that n8n itself made with this 1C user start the workflow too. Without this option they do not, so a workflow cannot start itself. Works with the 1C extension.',
			},
			{
				displayName: 'Look Back (Hours)',
				name: 'lookBackHours',
				type: 'number',
				typeOptions: { minValue: 1, maxValue: 168 },
				default: 24,
				description: 'How old the date of a document may be when it appears in 1C',
				displayOptions: BY('dates'),
			},
			{
				displayName: 'Watch By',
				name: 'watch',
				type: 'options',
				options: [
					{
						name: '1C Extension',
						value: 'extension',
						description: '1C itself records every save, posting and deletion',
					},
					{
						name: 'Comparing Records',
						value: 'compare',
						description: 'Reads all records at each poll, up to 20,000. Needs nothing in 1C.',
					},
					{
						name: 'Document Dates',
						value: 'dates',
						description: 'Finds new documents by their date. Needs nothing in 1C.',
					},
				],
				default: 'extension',
				description:
					'Without this option the 1C extension is used where it is installed, else Document Dates for documents and Comparing Records for the rest',
			},
		],
	},
];
