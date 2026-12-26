import type { INodeProperties } from 'n8n-workflow';

/** Version 1 of the trigger: each way of watching has its own fields. */
export const triggerProperties: INodeProperties[] = [
	{
		displayName: 'Watch By',
		name: 'watch',
		type: 'options',
		options: [
			{
				name: '1C Extension',
				value: 'extension',
				description:
					'Every save, posting and deletion of documents and catalogs, recorded by 1C itself. Needs the 1C extension with Safe mode off.',
			},
			{
				name: 'Comparing Records',
				value: 'compare',
				description:
					'New, changed and deleted records of one object with up to 20,000 records. Needs nothing in 1C.',
			},
			{
				name: 'Document Dates',
				value: 'dates',
				description: 'New documents of one type, found by their date. Needs nothing in 1C.',
			},
		],
		default: 'dates',
	},
	{
		displayName:
			'This needs the free Polidataverse extension in 1C with its Safe mode off. <a href="https://github.com/VladyslavHaina/n8n-nodes-1c#the-1c-extension" target="_blank">How to install it</a>. A test run checks the extension and shows records that exist already.',
		name: 'extensionNotice',
		type: 'notice',
		default: '',
		displayOptions: { show: { watch: ['extension'] } },
	},
	{
		displayName: 'Object Names or IDs',
		name: 'extensionSets',
		type: 'multiOptions',
		typeOptions: { loadOptionsMethod: 'getObjectSets' },
		required: true,
		default: [],
		description:
			'The documents and catalogs to watch. Choose from the list, or specify IDs using an <a href="https://docs.n8n.io/code/expressions/">expression</a>.',
		displayOptions: { show: { watch: ['extension'] } },
	},
	{
		displayName: 'Events',
		name: 'extensionEvents',
		type: 'multiOptions',
		options: [
			{
				name: 'Created',
				value: 'created',
				description:
					'New records. They come with _isNew = true and the event that saved them, saved or posted.',
			},
			{ name: 'Deleted', value: 'deleted' },
			{ name: 'Marked for Deletion', value: 'marked' },
			{ name: 'Posted', value: 'posted' },
			{ name: 'Saved', value: 'saved', description: 'Saved without posting, new or not' },
			{ name: 'Unposted', value: 'unposted' },
		],
		default: ['created', 'posted'],
		description:
			'What starts the workflow. A document that is saved first and posted later gives an event for each. For one run per document choose Posted alone.',
		displayOptions: { show: { watch: ['extension'] } },
	},
	{
		displayName: 'Ignore Changes Made by This Credential',
		name: 'ignoreOwn',
		type: 'boolean',
		default: true,
		description:
			'Whether to leave out changes that n8n itself made with the 1C user of this credential, so that a workflow does not start itself',
		displayOptions: { show: { watch: ['extension'] } },
	},
	{
		displayName: 'Include the Record',
		name: 'includeRecord',
		type: 'boolean',
		default: true,
		description:
			'Whether to read the record too, with its tables and names. It comes as it is now, not as it was at the event.',
		displayOptions: { show: { watch: ['extension'] } },
	},
	{
		displayName: 'Object Name or ID',
		name: 'compareSet',
		type: 'options',
		typeOptions: { loadOptionsMethod: 'getObjectSets' },
		required: true,
		default: '',
		description:
			'The catalog, document or other object to watch. Choose from the list, or specify an ID using an <a href="https://docs.n8n.io/code/expressions/">expression</a>.',
		displayOptions: { show: { watch: ['compare'] } },
	},
	{
		displayName: 'Events',
		name: 'compareEvents',
		type: 'multiOptions',
		options: [
			{ name: 'Changed', value: 'changed', description: 'Also when it is marked for deletion' },
			{ name: 'Deleted', value: 'deleted' },
			{ name: 'New', value: 'new' },
		],
		default: ['new', 'changed'],
		description: 'What starts the workflow',
		displayOptions: { show: { watch: ['compare'] } },
	},
	{
		displayName: 'Document Type Name or ID',
		name: 'documentType',
		type: 'options',
		typeOptions: { loadOptionsMethod: 'getDocumentSets' },
		required: true,
		default: '',
		description:
			'The kind of 1C document to watch. Choose from the list, or specify an ID using an <a href="https://docs.n8n.io/code/expressions/">expression</a>.',
		displayOptions: { show: { watch: ['dates'] } },
	},
	{
		displayName: 'Event',
		name: 'event',
		type: 'options',
		options: [
			{
				name: 'New Document',
				value: 'new',
				description: 'Emit each document once, when it first appears',
			},
			{
				name: 'New or Changed Document',
				value: 'newOrChanged',
				description:
					'Also emit a document again when it changes while its date is within the look-back window',
			},
		],
		default: 'new',
		displayOptions: { show: { watch: ['dates'] } },
	},
	{
		displayName: 'Only Posted',
		name: 'onlyPosted',
		type: 'boolean',
		default: false,
		description:
			'Whether to emit only posted documents. A document posted after its date has left the look-back window is never emitted.',
		displayOptions: { show: { watch: ['dates'] } },
	},
	{
		displayName: 'Field Names or IDs',
		name: 'fields',
		type: 'multiOptions',
		typeOptions: { loadOptionsMethod: 'getFields', loadOptionsDependsOn: ['documentType'] },
		default: [],
		description:
			'Fields to return besides Ref_Key, DataVersion, Number, Date, Posted and DeletionMark, which always come. Empty returns those six only, not the whole document. Choose from the list, or specify IDs using an <a href="https://docs.n8n.io/code/expressions/">expression</a>.',
		displayOptions: { show: { watch: ['dates'] } },
	},
	{
		displayName: 'Look Back (Hours)',
		name: 'lookBackHours',
		type: 'number',
		typeOptions: { minValue: 1, maxValue: 168 },
		default: 24,
		description:
			'How far back each poll looks for documents by their date. 1C dates are local times without a time zone, so set 1C Time Zone in the credential (usually Europe/Chisinau).',
		displayOptions: { show: { watch: ['dates'] } },
	},
];
