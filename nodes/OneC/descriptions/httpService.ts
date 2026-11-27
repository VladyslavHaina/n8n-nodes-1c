import type { INodeProperties } from 'n8n-workflow';

const SHOW = { resource: ['httpService'], operation: ['call'] };

export const httpServiceProperties: INodeProperties[] = [
	{
		displayName: 'Operation',
		name: 'operation',
		type: 'options',
		noDataExpression: true,
		displayOptions: { show: { resource: ['httpService'] } },
		options: [
			{
				name: 'Call',
				value: 'call',
				description: 'Call a custom HTTP service of the same 1C publication',
				action: 'Write to 1C by calling an HTTP service that may change data',
			},
		],
		default: 'call',
	},
	{
		displayName: 'Method',
		name: 'method',
		type: 'options',
		options: [
			{ name: 'DELETE', value: 'DELETE' },
			{ name: 'GET', value: 'GET' },
			{ name: 'PATCH', value: 'PATCH' },
			{ name: 'POST', value: 'POST' },
			{ name: 'PUT', value: 'PUT' },
		],
		default: 'GET',
		description:
			'The HTTP method. Every method needs a read and write credential, because a 1C handler may change data even on GET.',
		displayOptions: { show: SHOW },
	},
	{
		displayName: 'Path',
		name: 'path',
		type: 'string',
		required: true,
		default: '',
		placeholder: 'myservice/orders',
		description:
			'The path after /hs/ of the publication, without a leading slash, in the letter case 1C has it. Segments use letters, digits, _, -, . and ~; . and .. are not allowed.',
		displayOptions: { show: SHOW },
	},
	{
		displayName: 'Query Parameters',
		name: 'queryParameters',
		type: 'fixedCollection',
		typeOptions: { multipleValues: true },
		placeholder: 'Add Parameter',
		default: {},
		displayOptions: { show: SHOW },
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
						description: 'Letters, digits, _, - and . only, at most 64 characters.',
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
	},
	{
		displayName: 'Body',
		name: 'body',
		type: 'json',
		default: '',
		description: 'JSON sent as the request body. Leave empty to send no body.',
		displayOptions: { show: { ...SHOW, method: ['DELETE', 'PATCH', 'POST', 'PUT'] } },
	},
	{
		displayName: 'Response Format',
		name: 'responseFormat',
		type: 'options',
		options: [
			{
				name: 'Autodetect',
				value: 'auto',
				description:
					'An attachment as a file; JSON as data, also when 1C sends it as text or with no content type; other text and XML as text; any other type as a file',
			},
			{ name: 'File', value: 'binary' },
			{ name: 'JSON', value: 'json' },
			{ name: 'Text', value: 'text' },
		],
		default: 'auto',
		displayOptions: { show: SHOW },
	},
	{
		displayName: 'Put Output File in Field',
		name: 'binaryPropertyName',
		type: 'string',
		required: true,
		default: 'data',
		hint: 'The name of the output binary field to put the file in',
		displayOptions: { show: { ...SHOW, responseFormat: ['auto', 'binary'] } },
	},
];
