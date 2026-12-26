import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import { mock } from 'node:test';
import type {
	IBinaryData,
	ICredentialDataDecryptedObject,
	IDataObject,
	IExecuteFunctions,
	IGetNodeParameterOptions,
	IHttpRequestOptions,
	ILoadOptionsFunctions,
	INode,
	INodeExecutionData,
	INodeParameters,
	INodeTypes,
	IPairedItemData,
	IPollFunctions,
	IRunExecutionData,
	IWebhookFunctions,
	JsonObject,
	WorkflowExecuteMode,
} from 'n8n-workflow';
import {
	deepCopy,
	fileTypeFromMimeType,
	NodeApiError,
	NodeConnectionTypes,
	NodeOperationError,
	OperationalError,
	UserError,
	Workflow,
} from 'n8n-workflow';
import { OneCODataApi } from '../../credentials/OneCODataApi.credentials';

export const PACKAGE_NAME = '@polidataverse/n8n-nodes-1c';

export type FakeNodeType =
	| 'oneC'
	| 'oneCTool'
	| 'oneCTrigger'
	| 'oneCExchangeTrigger'
	| 'oneCConnectorTrigger';

export interface RecordedRequest {
	method: string;
	/** The full URL as sent, after our authenticate and WHATWG URL parsing (as axios builds it). */
	url: string;
	/** Header names in lower case, as the server receives them. */
	headers: Record<string, string>;
	body?: Buffer;
	/** The options after our authenticate, for checks such as timeout or disableFollowRedirect. */
	options: IHttpRequestOptions;
}

export interface LoggedCall {
	level: 'debug' | 'info' | 'warn' | 'error';
	message: string;
	meta?: object;
}

export interface FakeRecords {
	requests: RecordedRequest[];
	logs: LoggedCall[];
}

export interface CommonContextOptions {
	nodeName?: string;
	/** Default 1. */
	typeVersion?: number;
	/** What getNodeParameter returns (resolved values). */
	parameters?: IDataObject;
	/** node.parameters as stored in the workflow, e.g. raw "={{ $fromAI(...) }}" strings. Default: parameters. */
	rawParameters?: IDataObject;
	/** Decrypted credential data by credential name. */
	credentials?: Record<string, ICredentialDataDecryptedObject>;
	/** Default Europe/Chisinau. */
	timezone?: string;
	workflow?: { id: string; name: string; active: boolean };
}

export interface ExecuteContextOptions extends CommonContextOptions {
	nodeType?: 'oneC' | 'oneCTool';
	/** Per-item values, shallow-merged over parameters for that item index. */
	itemParameters?: IDataObject[];
	/** What expressions in the credential give for that item index, shallow-merged over each credential. */
	itemCredentials?: ICredentialDataDecryptedObject[];
	/** Default one empty item. */
	items?: INodeExecutionData[];
	/** What earlier nodes gave, for expressions such as $('Webhook').item. */
	nodeOutputs?: Record<string, INodeExecutionData[]>;
	continueOnFail?: boolean;
	isToolExecution?: boolean;
	/** What getExecutionCancelSignal returns; n8n's helper also puts it on every request. */
	abortSignal?: AbortSignal;
	/** Default 'manual'. */
	mode?: WorkflowExecuteMode;
}

export interface PollContextOptions extends CommonContextOptions {
	/** The object getWorkflowStaticData('node') returns. Pass the same object again to keep state across polls. */
	staticData?: IDataObject;
	/** Default 'trigger'. */
	mode?: 'trigger' | 'manual';
	/** Freezes Date for the code under test (node:test mock timers). Omitted: the real clock. */
	now?: Date | string | number;
}

export interface WebhookContextOptions extends CommonContextOptions {
	/** A real or fake Express request. */
	req?: object;
	/** A real or fake Express response. */
	res?: object;
	/** Default 'oneCExchangeTrigger'. */
	nodeType?: 'oneCExchangeTrigger' | 'oneCConnectorTrigger';
	/** Default 'webhook'; 'manual' is the editor's test address. */
	mode?: 'webhook' | 'manual';
	/** The address that n8n gives the webhook of the node. */
	webhookUrl?: string;
}

export type FakeExecuteContext = IExecuteFunctions & FakeRecords;
export type FakeLoadOptionsContext = ILoadOptionsFunctions & FakeRecords;
export type FakePollContext = IPollFunctions & FakeRecords;
export type FakeWebhookContext = IWebhookFunctions & FakeRecords;

export interface FakeHttpResponse {
	status: number;
	statusText: string;
	headers: http.IncomingHttpHeaders;
	data: unknown;
}

interface ErrorConfig {
	method: string;
	url: string;
	headers: Record<string, string>;
}

// The error shapes of axios and n8n 2.48.4, which n8n's helper wraps as new NodeApiError(node, error).
export class AxiosError extends Error {
	readonly isAxiosError = true;

	constructor(
		message: string,
		readonly code: string | undefined,
		// Like axios, the config keeps the request headers, Authorization included.
		readonly config: ErrorConfig,
		readonly response?: FakeHttpResponse,
	) {
		super(message);
		this.name = 'AxiosError';
	}
}

export class CanceledError extends AxiosError {
	constructor(config: ErrorConfig) {
		super('canceled', 'ERR_CANCELED', config);
		this.name = 'CanceledError';
	}
}

export class HttpResponseSizeLimitError extends OperationalError {
	readonly code = 'ERR_RESPONSE_TOO_LARGE';

	constructor(maxBytes: number) {
		super(`Response body exceeded the maximum allowed size of ${maxBytes} bytes`);
	}
}

type Authenticate = (
	credentials: ICredentialDataDecryptedObject,
	options: IHttpRequestOptions,
) => Promise<IHttpRequestOptions>;

const AUTHENTICATE: Record<string, Authenticate | undefined> = {
	oneCODataApi: new OneCODataApi().authenticate,
};

// n8n sets axios.defaults.timeout to five minutes.
const DEFAULT_TIMEOUT_MS = 300000;

const DEFAULT_WORKFLOW = { id: 'workflow-1', name: 'Test workflow', active: false };

function readPath(values: IDataObject, name: string): unknown {
	let value: unknown = values;
	for (const key of name.replace(/\[(\d+)\]/g, '.$1').split('.')) {
		value = value !== null && typeof value === 'object' ? (value as IDataObject)[key] : undefined;
	}
	return value;
}

function readParameter(
	values: IDataObject,
	name: string,
	fallback: unknown,
	options?: IGetNodeParameterOptions,
): unknown {
	const found = readPath(values, name);
	let value = found === undefined ? fallback : found;
	if (value === undefined) {
		throw new UserError(`Could not get parameter "${name}"`, { extra: { parameterName: name } });
	}
	if (options?.extractValue && isResourceLocator(value)) {
		value = value.value;
	}
	return deepCopy(value as IDataObject);
}

function isResourceLocator(value: unknown): value is { __rl: true; value: unknown } {
	return typeof value === 'object' && value !== null && (value as IDataObject).__rl === true;
}

function returnJsonArray(jsonData: IDataObject | IDataObject[]): INodeExecutionData[] {
	const list = Array.isArray(jsonData) ? jsonData : [jsonData];
	return list.map((data) =>
		data?.json ? ({ ...data, json: data.json } as INodeExecutionData) : { json: data },
	);
}

function constructExecutionMetaData(
	inputData: INodeExecutionData[],
	options: { itemData: IPairedItemData | IPairedItemData[] },
): INodeExecutionData[] {
	return inputData.map(({ json, ...rest }) => ({ json, pairedItem: options.itemData, ...rest }));
}

async function prepareBinaryData(
	data: Buffer,
	filePath?: string,
	mimeType?: string,
): Promise<IBinaryData> {
	const type = mimeType ?? 'text/plain';
	const binary: IBinaryData = {
		mimeType: type,
		fileType: fileTypeFromMimeType(type),
		data: data.toString('base64'),
		fileSize: `${data.length} B`,
		bytes: data.length,
	};
	if (filePath) {
		const parts = path.parse(filePath);
		binary.fileName = parts.base;
		if (parts.dir !== '') binary.directory = parts.dir;
		if (parts.ext !== '') binary.fileExtension = parts.ext.slice(1);
	}
	return binary;
}

function targetUrl(options: IHttpRequestOptions): string {
	const isAbsolute = /^([a-z][a-z\d+\-.]*:)?\/\//i.test(options.url);
	if (options.baseURL === undefined || isAbsolute) return options.url;
	return options.baseURL.replace(/\/?\/$/, '') + '/' + options.url.replace(/^\/+/, '');
}

function requestBody(body: unknown): Buffer | undefined {
	if (body === undefined || body === null) return undefined;
	if (Buffer.isBuffer(body)) return body;
	return Buffer.from(typeof body === 'string' ? body : JSON.stringify(body), 'utf8');
}

function responseData(raw: Buffer, encoding: IHttpRequestOptions['encoding']): unknown {
	if (encoding === 'arraybuffer') return raw;
	const text = raw.toString('utf8').replace(/^\uFEFF/, '');
	if (encoding === 'text') return text;
	try {
		return JSON.parse(text);
	} catch {
		return text;
	}
}

function networkError(error: NodeJS.ErrnoException, config: ErrorConfig): AxiosError {
	const wrapped = new AxiosError(error.message, error.code, config);
	wrapped.name = error.name;
	Object.defineProperty(wrapped, 'cause', { value: error, configurable: true });
	return wrapped;
}

// Sends like n8n 2.48.4 over axios: redirects are never followed (maxRedirects 0).
async function send(options: IHttpRequestOptions, requests: RecordedRequest[]): Promise<unknown> {
	const url = new URL(targetUrl(options));
	const method = (options.method ?? 'GET').toUpperCase();
	const headers: Record<string, string> = {};
	for (const [name, value] of Object.entries(options.headers ?? {})) {
		if (value !== undefined && value !== null) headers[name.toLowerCase()] = String(value);
	}
	const body = method === 'GET' ? undefined : requestBody(options.body);
	if (body !== undefined) headers['content-length'] = String(body.length);
	const config: ErrorConfig = { method, url: url.href, headers };

	if (url.protocol !== 'http:' && url.protocol !== 'https:') {
		throw new AxiosError(`Unsupported protocol ${url.protocol}`, 'ERR_BAD_REQUEST', config);
	}
	const signal = options.abortSignal as AbortSignal | undefined;
	if (signal?.aborted) throw new CanceledError(config);

	requests.push({ method, url: url.href, headers, body, options });
	const limit = options.maxResponseBodyBytes;
	const timeout = options.timeout ?? DEFAULT_TIMEOUT_MS;
	const transport = url.protocol === 'https:' ? https : http;

	return await new Promise((resolve, reject) => {
		let settled = false;
		const finish = () => {
			settled = true;
			signal?.removeEventListener('abort', onAbort);
		};
		const fail = (error: unknown) => {
			if (settled) return;
			finish();
			reject(error);
			req.destroy();
		};
		const onAbort = () => fail(new CanceledError(config));

		const req = transport.request(url, { method, headers, agent: false }, (res) => {
			const chunks: Buffer[] = [];
			let total = 0;
			res.on('data', (chunk: Buffer) => {
				total += chunk.length;
				if (typeof limit === 'number' && Number.isFinite(limit) && total > limit) {
					fail(new HttpResponseSizeLimitError(limit));
					return;
				}
				chunks.push(chunk);
			});
			// axios has words of its own for a connection that breaks inside the answer.
			res.on('error', () =>
				fail(new AxiosError('stream has been aborted', 'ERR_BAD_RESPONSE', config)),
			);
			res.on('end', () => {
				if (settled) return;
				const status = res.statusCode ?? 0;
				const data = responseData(Buffer.concat(chunks), options.encoding);
				const response = {
					status,
					statusText: res.statusMessage ?? '',
					headers: res.headers,
					data,
				};
				if (!options.ignoreHttpStatusErrors && (status < 200 || status >= 300)) {
					const code = ['ERR_BAD_REQUEST', 'ERR_BAD_RESPONSE'][Math.floor(status / 100) - 4];
					fail(new AxiosError(`Request failed with status code ${status}`, code, config, response));
					return;
				}
				finish();
				resolve(
					options.returnFullResponse
						? {
								body: data,
								headers: res.headers,
								statusCode: status,
								statusMessage: response.statusText,
							}
						: data,
				);
			});
		});
		req.on('error', (error: NodeJS.ErrnoException) => fail(networkError(error, config)));
		if (timeout) {
			req.setTimeout(timeout, () =>
				fail(new AxiosError(`timeout of ${timeout}ms exceeded`, 'ECONNABORTED', config)),
			);
		}
		signal?.addEventListener('abort', onAbort);
		req.end(body);
	});
}

function statusOf(error: unknown): number | undefined {
	return error instanceof AxiosError ? error.response?.status : undefined;
}

// Mirrors n8n-core's httpRequestWithAuthentication for a credential with a function authenticate.
async function requestWithAuthentication(
	self: Pick<IExecuteFunctions, 'getCredentials'>,
	node: INode,
	requests: RecordedRequest[],
	credentialName: string,
	requestOptions: IHttpRequestOptions,
): Promise<unknown> {
	// Replaces any abortSignal the caller set, as n8n does.
	if ('getExecutionCancelSignal' in self) {
		requestOptions.abortSignal = (self as IExecuteFunctions).getExecutionCancelSignal();
	}
	let options: IHttpRequestOptions = { ...requestOptions };

	const authenticate = AUTHENTICATE[credentialName];
	let credentials: ICredentialDataDecryptedObject | undefined;
	let failure: unknown;
	try {
		credentials = await self.getCredentials<ICredentialDataDecryptedObject>(credentialName);
		if (authenticate) options = await authenticate(credentials, options);
		return await send(options, requests);
	} catch (error) {
		failure = error;
	}
	// n8n re-sends once after a thrown 401; with ignoreHttpStatusErrors nothing is thrown, so nothing is re-sent.
	if (credentials !== undefined && statusOf(failure) === 401) {
		try {
			if (authenticate) options = await authenticate(credentials, options);
			return await send(options, requests);
		} catch (error) {
			failure = error;
		}
	}
	throw new NodeApiError(node, failure as JsonObject);
}

function createBase(
	opts: CommonContextOptions,
	type: FakeNodeType,
	itemCredentials?: ICredentialDataDecryptedObject[],
) {
	const parameters = opts.parameters ?? {};
	const rawParameters = opts.rawParameters ?? parameters;
	const node: INode = {
		id: 'node-1',
		name: opts.nodeName ?? '1C',
		type: `${PACKAGE_NAME}.${type}`,
		typeVersion: opts.typeVersion ?? 1,
		position: [0, 0],
		parameters: deepCopy(rawParameters) as INodeParameters,
	};
	const credentials = opts.credentials ?? {};
	const requests: RecordedRequest[] = [];
	const logs: LoggedCall[] = [];
	const log = (level: LoggedCall['level']) => (message: string, meta?: object) => {
		logs.push({ level, message, meta });
	};
	// Without an item index n8n resolves the credential's expressions for the first item.
	const getCredentials = async (
		name: string,
		itemIndex = 0,
	): Promise<ICredentialDataDecryptedObject> => {
		const data = credentials[name];
		if (data === undefined) {
			throw new NodeOperationError(
				node,
				`Node "${node.name}" does not have any credentials set for "${name}"`,
			);
		}
		return deepCopy({ ...data, ...itemCredentials?.[itemIndex] });
	};
	return {
		parameters,
		rawParameters,
		common: {
			requests,
			logs,
			getNode: () => deepCopy(node),
			getCredentials,
			getTimezone: () => opts.timezone ?? 'Europe/Chisinau',
			getWorkflow: () => ({ ...(opts.workflow ?? DEFAULT_WORKFLOW) }),
			logger: { debug: log('debug'), info: log('info'), warn: log('warn'), error: log('error') },
		},
		// A method, not an arrow: n8n's helper reads the cancel signal from its `this`.
		async httpRequestWithAuthentication(
			this: Pick<IExecuteFunctions, 'getCredentials'>,
			credentialName: string,
			options: IHttpRequestOptions,
		): Promise<unknown> {
			return await requestWithAuthentication(this, node, requests, credentialName, options);
		},
	};
}

/** n8n's own expression engine over the input items. As in n8n, it puts the = in front of the text itself. */
function evaluator(
	node: INode,
	items: INodeExecutionData[],
	nodeOutputs: Record<string, INodeExecutionData[]>,
) {
	const earlier = Object.keys(nodeOutputs);
	const workflow = new Workflow({
		nodes: [node, ...earlier.map((name) => ({ ...node, id: name, name, parameters: {} }))],
		connections: Object.fromEntries(
			earlier.map((name) => [
				name,
				{ main: [[{ node: node.name, type: NodeConnectionTypes.Main, index: 0 }]] },
			]),
		),
		active: false,
		nodeTypes: {
			getByNameAndVersion: () => ({ description: { properties: [] } }),
		} as unknown as INodeTypes,
	});
	const runData = Object.fromEntries(
		earlier.map((name) => [name, [{ data: { main: [nodeOutputs[name]] }, source: [] }]]),
	);
	const input = items.map((item, i) => ({ pairedItem: { item: i }, ...item }));
	return (expression: string, itemIndex: number) =>
		workflow.expression.getParameterValue(
			`=${expression}`,
			{ resultData: { runData } } as unknown as IRunExecutionData,
			0,
			itemIndex,
			node.name,
			input,
			'manual',
			{},
			{ data: { main: [input] }, node, source: { main: [{ previousNode: earlier[0] ?? '' }] } },
		);
}

export function createExecuteContext(opts: ExecuteContextOptions = {}): FakeExecuteContext {
	const base = createBase(opts, opts.nodeType ?? 'oneC', opts.itemCredentials);
	const items: INodeExecutionData[] = opts.items ?? [{ json: {} }];
	const signal = opts.abortSignal ?? new AbortController().signal;
	const context = {
		...base.common,
		getNodeParameter: (
			name: string,
			itemIndex: number,
			fallback?: unknown,
			options?: IGetNodeParameterOptions,
		) =>
			readParameter(
				{ ...base.parameters, ...opts.itemParameters?.[itemIndex] },
				name,
				fallback,
				options,
			),
		evaluateExpression: evaluator(base.common.getNode(), items, opts.nodeOutputs ?? {}),
		getInputData: () => items,
		continueOnFail: () => opts.continueOnFail ?? false,
		isToolExecution: () => opts.isToolExecution ?? false,
		getExecutionCancelSignal: () => signal,
		getMode: () => opts.mode ?? 'manual',
		helpers: {
			assertBinaryData: (index: number, field: string) => {
				const file = items[index].binary?.[field];
				if (!file)
					throw new UserError(
						`This operation expects the node's input data to contain a binary file '${field}', but none was found`,
					);
				return file;
			},
			getBinaryDataBuffer: async (index: number, field: string) =>
				Buffer.from(items[index].binary?.[field].data ?? '', 'base64'),
			httpRequestWithAuthentication: base.httpRequestWithAuthentication,
			prepareBinaryData,
			returnJsonArray,
			constructExecutionMetaData,
		},
	};
	return context as unknown as FakeExecuteContext;
}

// Like n8n's LoadOptionsContext: no cancel signal; getCurrentNodeParameter reads the unresolved UI values.
export function createLoadOptionsContext(opts: CommonContextOptions = {}): FakeLoadOptionsContext {
	const base = createBase(opts, 'oneC');
	const context = {
		...base.common,
		getCurrentNodeParameter: (name: string, options?: { extractValue?: boolean }) => {
			const value = readPath(base.rawParameters, name);
			return options?.extractValue && isResourceLocator(value) ? value.value : value;
		},
		getNodeParameter: (name: string, fallback?: unknown, options?: IGetNodeParameterOptions) =>
			readParameter(base.parameters, name, fallback, options),
		helpers: { httpRequestWithAuthentication: base.httpRequestWithAuthentication },
	};
	return context as unknown as FakeLoadOptionsContext;
}

export function createPollContext(opts: PollContextOptions = {}): FakePollContext {
	const base = createBase(opts, 'oneCTrigger');
	const nodeStaticData = opts.staticData ?? {};
	const globalStaticData: IDataObject = {};
	mock.timers.reset();
	if (opts.now !== undefined) {
		mock.timers.enable({ apis: ['Date'], now: new Date(opts.now) });
	}
	const context = {
		...base.common,
		getNodeParameter: (name: string, fallback?: unknown, options?: IGetNodeParameterOptions) =>
			readParameter(base.parameters, name, fallback, options),
		getWorkflowStaticData: (type: string) => (type === 'node' ? nodeStaticData : globalStaticData),
		getMode: () => opts.mode ?? 'trigger',
		helpers: {
			httpRequestWithAuthentication: base.httpRequestWithAuthentication,
			returnJsonArray,
		},
	};
	return context as unknown as FakePollContext;
}

export function createWebhookContext(opts: WebhookContextOptions = {}): FakeWebhookContext {
	const base = createBase(opts, opts.nodeType ?? 'oneCExchangeTrigger');
	const context = {
		...base.common,
		getMode: () => opts.mode ?? 'webhook',
		getRequestObject: () => opts.req,
		getResponseObject: () => opts.res,
		getNodeWebhookUrl: () => opts.webhookUrl,
		getNodeParameter: (name: string, fallback?: unknown, options?: IGetNodeParameterOptions) =>
			readParameter(base.parameters, name, fallback, options),
	};
	return context as unknown as FakeWebhookContext;
}
