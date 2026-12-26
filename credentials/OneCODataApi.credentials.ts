import type {
	ICredentialDataDecryptedObject,
	ICredentialTestRequest,
	ICredentialType,
	IDataObject,
	IHttpRequestOptions,
	Icon,
	INodeProperties,
} from 'n8n-workflow';
import { toConnector } from '../nodes/shared/connector';
import { normalizeCredentials } from '../nodes/shared/credentials';
import { MESSAGES, NOTHING_PUBLISHED, PASSWORD_EXPIRED } from '../nodes/shared/odata/errors';

const UNAVAILABLE =
	'1C is busy, or it is being updated or restored right now. Try again in a minute. If that does not help, the operation Check Connection shows the reason.';

const ABSOLUTE_URL = /^[a-z][a-z\d+\-.]*:\/\//i;

export class OneCODataApi implements ICredentialType {
	name = 'oneCODataApi';

	displayName = '1C:Enterprise OData API';

	documentationUrl = 'https://github.com/VladyslavHaina/n8n-nodes-1c#set-up-1c-for-odata';

	icon: Icon = { light: 'file:../nodes/OneC/onec.svg', dark: 'file:../nodes/OneC/onec.dark.svg' };

	restrictToSupportedNodes = true as const;

	// n8n's domain fields would restrict nothing: only the 1C nodes may use this credential, and they ignore them.
	hideDomainRestrictionFields = true;

	properties: INodeProperties[] = [
		{
			displayName: 'Connection',
			name: 'connection',
			type: 'options',
			options: [
				{ name: 'Direct', value: 'direct', description: 'The address of 1C opens from n8n' },
				{
					name: 'Through the 1C Connector',
					value: 'connector',
					description: '1C has no address that opens from n8n, so 1C calls n8n',
				},
			],
			default: 'direct',
		},
		{
			displayName: 'Connector URL',
			name: 'baseUrl',
			type: 'string',
			required: true,
			default: '',
			placeholder: 'e.g. https://n8n.example.md/webhook/…/1c-connector',
			description:
				'The Production URL of the 1C:Enterprise Connector Trigger. Its workflow must be published.',
			displayOptions: { show: { connection: ['connector'] } },
		},
		{
			displayName: 'Connection Key',
			name: 'connectorSecret',
			type: 'string',
			typeOptions: { password: true },
			required: true,
			default: '',
			description: 'The key that 1C showed in Connection to n8n, the same as in the connector',
			displayOptions: { show: { connection: ['connector'] } },
		},
		{
			displayName: 'Publication URL',
			name: 'baseUrl',
			type: 'string',
			required: true,
			default: '',
			placeholder: 'e.g. https://1c.example.md/trade',
			description:
				'Address of the 1C web publication, without /odata/standard.odata. Use https; http works only inside your own network, and the password then travels unencrypted.',
			displayOptions: { hide: { connection: ['connector'] } },
		},
		{
			displayName: 'Username',
			name: 'username',
			type: 'string',
			required: true,
			default: '',
			description:
				'The 1C user name, without a colon. A Latin login is recommended; other letters work too.',
		},
		{
			displayName: 'Password',
			name: 'password',
			type: 'string',
			typeOptions: { password: true },
			default: '',
			description: 'Leave empty if the 1C user has no password',
		},
		{
			displayName: 'Access',
			name: 'access',
			type: 'options',
			options: [
				{ name: 'Read only', value: 'read' },
				{ name: 'Read and write', value: 'readWrite' },
			],
			default: 'read',
			description:
				'Read and write allows creating, changing and posting records, and HTTP service calls. Give such a credential a 1C user whose role allows only the objects n8n may change.',
		},
		{
			displayName: '1C Time Zone',
			name: 'timeZone',
			type: 'string',
			default: '',
			placeholder: 'e.g. Europe/Chisinau',
			description:
				'The time zone of the 1C server. 1C keeps local times without a zone, and the node needs it to know what "now" is there. Leave empty to use the time zone of the workflow.',
		},
		{
			displayName: 'How to Pass Virtual-Table Parameters',
			name: 'virtualTableParameters',
			type: 'options',
			options: [
				{ name: 'Query string', value: 'query' },
				{ name: 'Path', value: 'path' },
				{ name: 'Path with doubled quotes', value: 'pathDoubled' },
			],
			default: 'query',
			description:
				'How register balances, turnovers and slices receive their parameters. Keep Query string unless your 1C base needs a path style; path styles are limited by the web server (IIS allows 260 characters in one URL segment).',
		},
		{
			displayName: 'Cloudflare Access Client ID',
			name: 'cfAccessClientId',
			type: 'string',
			default: '',
			description: 'Optional. The client ID of a Cloudflare Access service token.',
			displayOptions: { hide: { connection: ['connector'] } },
		},
		{
			displayName: 'Cloudflare Access Client Secret',
			name: 'cfAccessClientSecret',
			type: 'string',
			typeOptions: { password: true },
			default: '',
			description: 'Optional. Sent only when both the client ID and the secret are set.',
			displayOptions: { hide: { connection: ['connector'] } },
		},
	];

	authenticate = async (
		credentials: ICredentialDataDecryptedObject,
		requestOptions: IHttpRequestOptions,
	): Promise<IHttpRequestOptions> => {
		const creds = normalizeCredentials(credentials);
		const raw: unknown =
			requestOptions.url ?? (requestOptions as IHttpRequestOptions & { uri?: unknown }).uri;
		if (typeof raw !== 'string' || raw === '') {
			throw new Error('The request has no URL');
		}

		let target: string;
		if (ABSOLUTE_URL.test(raw)) {
			target = raw;
		} else if (raw.startsWith('//')) {
			throw new Error('Scheme-relative URLs are not allowed');
		} else if (typeof requestOptions.baseURL === 'string') {
			// The same join as axios combineURLs, which builds the URL that is sent.
			target = requestOptions.baseURL.replace(/\/+$/, '') + '/' + raw.replace(/^\/+/, '');
		} else {
			throw new Error('The request has a relative URL and no base URL');
		}

		const outside = new Error(
			'This credential sends requests only to the OData and HTTP services of its own 1C publication',
		);
		if (!URL.canParse(target)) {
			throw outside;
		}
		const url = new URL(target);
		// After a 401 n8n signs the same options once more, and these already go to the connector.
		if (creds.connectorKey !== undefined && target === creds.origin + creds.basePath) {
			return requestOptions;
		}
		const insidePublication =
			url.pathname.startsWith(`${creds.basePath}/odata/standard.odata/`) ||
			url.pathname.startsWith(`${creds.basePath}/hs/`);
		if (url.username || url.password || url.origin !== creds.origin || !insidePublication) {
			throw outside;
		}

		const headers: IDataObject = {
			...requestOptions.headers,
			Authorization:
				'Basic ' + Buffer.from(`${creds.username}:${creds.password}`, 'utf8').toString('base64'),
		};
		if (creds.cfAccess) {
			headers['CF-Access-Client-Id'] = creds.cfAccess.id;
			headers['CF-Access-Client-Secret'] = creds.cfAccess.secret;
		}
		const options: IHttpRequestOptions = { ...requestOptions, headers };
		delete options.auth;
		if (creds.connectorKey === undefined) return options;
		const path = url.pathname.slice(creds.basePath.length) + url.search;
		return toConnector(options, creds.origin + creds.basePath, path, creds.connectorKey);
	};

	test: ICredentialTestRequest = {
		request: {
			baseURL: '={{$credentials.baseUrl.trim()}}',
			// Without a web server 1C has no OData, but then the extension answers.
			url: '={{$credentials.connection === "connector" ? "/hs/n8n-polidataverse/v1/info" : "/odata/standard.odata/?$format=json"}}',
			method: 'GET',
			disableFollowRedirect: true,
		},
		// n8n reads each rule by its type; only its typing asks for one kind per list, hence the cast.
		rules: [
			{
				type: 'responseSuccessBody',
				properties: {
					key: 'value.length',
					value: 0,
					message: NOTHING_PUBLISHED,
				},
			},
			// Without a rule n8n shows only the status text, such as "Bad request".
			{
				type: 'responseCode',
				properties: {
					value: 400,
					message:
						'The server answered 400 (bad request). The Training version of 1C answers so when the password is not empty, and when another request holds its one session.',
				},
			},
			{
				type: 'responseCode',
				properties: {
					value: 401,
					message: `${MESSAGES.AUTH_FAILED} Check both. If the 1C base has no users yet, it rejects every name: create the user first.`,
				},
			},
			{ type: 'responseCode', properties: { value: 402, message: PASSWORD_EXPIRED } },
			{
				type: 'responseCode',
				properties: {
					value: 403,
					message:
						'Refused. With the 1C Connector: the connection key is wrong, the address is not the https address of n8n, or the 1C user lacks the role Access to the n8n service. Direct: 1C is closed right now, for example for an update or a backup, so try again in a few minutes. If it is open, this 1C user has no right to OData.',
				},
			},
			{
				type: 'responseCode',
				properties: {
					value: 404,
					message:
						'Nothing answers at this address. With the 1C Connector: publish its workflow, copy its Production URL, and let the web server of 1C serve extension services. Direct: check the name of the publication letter by letter, capital letters count. If it is right, turn on the standard OData interface in the publication and restart the web server.',
				},
			},
			{
				type: 'responseCode',
				properties: {
					value: 503,
					message:
						'1C did not answer. With the 1C Connector: 1C is not connected to n8n, or another 1C user is chosen there. Open Connection to n8n in 1C, and run the operation Check Connection here: it names the reason. Direct: 1C is busy, or it is being updated or restored right now. Try again in a minute.',
				},
			},
			...[406, 500, 502, 504].map((value) => ({
				type: 'responseCode',
				properties: { value, message: UNAVAILABLE },
			})),
			// Cloudflare Access answers a refused service token with 302; the test cannot see where it points.
			{
				type: 'responseCode',
				properties: {
					value: 302,
					message:
						'The server answered with a redirect. If Cloudflare Access protects 1C, its service token is wrong, expired or not in the policy: renew it and update the credential. Otherwise use the final https address.',
				},
			},
		] as ICredentialTestRequest['rules'],
	};
}
