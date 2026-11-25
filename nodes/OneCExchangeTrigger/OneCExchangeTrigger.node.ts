import { randomBytes } from 'crypto';
import type { IncomingMessage, ServerResponse } from 'http';
import type {
	ICredentialsDecrypted,
	ICredentialTestFunctions,
	IHookFunctions,
	INodeCredentialTestResult,
	INodeExecutionData,
	INodeType,
	INodeTypeDescription,
	IWebhookFunctions,
	IWebhookResponseData,
} from 'n8n-workflow';
import { NodeConnectionTypes } from 'n8n-workflow';
import { parseCommerceMl } from '../shared/commerceml/parse';
import type { CmlParseResult } from '../shared/commerceml/parse';
import {
	clientAddress,
	couldNotRead,
	ExchangeState,
	handle,
	transportCheck,
} from '../shared/commerceml/protocol';
import type { ExchangeResponse, ExchangeResult } from '../shared/commerceml/protocol';
import { EXCHANGE_FILE_LIMIT } from '../shared/constants';
import { decodeXmlBuffer } from '../shared/xml/decode';

// What Express and n8n's raw body reader add; n8n-workflow types the last two as always present.
interface ExchangeHttpRequest extends Omit<IncomingMessage, 'rawBody' | 'readRawBody'> {
	ip?: string;
	protocol?: string;
	query?: Record<string, unknown>;
	rawBody?: Buffer;
	readRawBody?: () => Promise<void>;
}

const BODY_CAP = EXCHANGE_FILE_LIMIT + 64 * 1024;
const QUERY_NAMES = ['type', 'mode', 'filename', 'version'];

// Module level, because one 1C exchange session spans many webhook calls.
const states = new Map<string, ExchangeState>();

export class OneCExchangeTrigger implements INodeType {
	description: INodeTypeDescription = {
		displayName: '1C:Enterprise Exchange Trigger',
		name: 'oneCExchangeTrigger',
		icon: { light: 'file:onecexchange.svg', dark: 'file:onecexchange.dark.svg' },
		group: ['trigger'],
		// Version 1 on purpose: n8n skips its own body parsing for v1 webhook nodes with options.binaryData.
		version: 1,
		subtitle: 'CommerceML exchange',
		description:
			'Receives the catalog, prices and stock that 1C sends with its built-in exchange with website (CommerceML 2.x)',
		defaults: {
			name: '1C:Enterprise Exchange Trigger',
		},
		inputs: [],
		outputs: [NodeConnectionTypes.Main],
		credentials: [
			{
				name: 'oneCExchangeApi',
				required: true,
				testedBy: 'oneCExchangeCredentialCheck',
			},
		],
		webhooks: [
			{
				name: 'default',
				httpMethod: 'GET',
				responseMode: 'onReceived',
				path: 'exchange',
			},
			{
				name: 'default',
				httpMethod: 'POST',
				responseMode: 'onReceived',
				path: 'exchange',
			},
		],
		properties: [
			{
				displayName: 'Options',
				name: 'options',
				type: 'hidden',
				default: { binaryData: true },
			},
		],
	};

	// 1C calls n8n, so nothing is registered elsewhere.
	webhookMethods = {
		default: {
			async checkExists(this: IHookFunctions): Promise<boolean> {
				return true;
			},
			async create(this: IHookFunctions): Promise<boolean> {
				return true;
			},
			async delete(this: IHookFunctions): Promise<boolean> {
				return true;
			},
		},
	};

	methods = {
		credentialTest: {
			async oneCExchangeCredentialCheck(
				this: ICredentialTestFunctions,
				credential: ICredentialsDecrypted,
			): Promise<INodeCredentialTestResult> {
				const { user, password } = credential.data ?? {};
				// Basic splits at the first colon, so such a user could never log in.
				if (typeof user === 'string' && user.includes(':')) {
					return { status: 'Error', message: 'The user name cannot contain a colon (:)' };
				}
				if (
					typeof user === 'string' &&
					user !== '' &&
					typeof password === 'string' &&
					password !== ''
				) {
					return { status: 'OK', message: 'Saved. 1C checks this login when it connects.' };
				}
				return {
					status: 'Error',
					message: 'Enter the user and password set in the 1C exchange settings',
				};
			},
		},
	};

	async webhook(this: IWebhookFunctions): Promise<IWebhookResponseData> {
		const req = this.getRequestObject() as ExchangeHttpRequest;
		const res = this.getResponseObject() as ServerResponse;
		// Express sets ip and protocol from X-Forwarded-* only when N8N_PROXY_HOPS trusts the proxy.
		const ip = clientAddress(req.ip ?? '');
		const refused = transportCheck(req.protocol ?? '', ip);
		if (refused) return reply(res, refused);

		const query: Record<string, string | undefined> = {};
		for (const name of QUERY_NAMES) {
			const value = req.query?.[name];
			query[name] = typeof value === 'string' ? value : undefined;
		}
		const method = req.method === 'POST' ? 'POST' : 'GET';
		const { user, password } = await this.getCredentials('oneCExchangeApi');
		const cfg = {
			user: typeof user === 'string' ? user : '',
			password: typeof password === 'string' ? password : '',
		};
		const state = stateOf(this);
		const exchange = (body?: Buffer): ExchangeResult => {
			const result = handle(
				state,
				cfg,
				{
					method,
					query,
					authorization: req.headers.authorization,
					cookie: req.headers.cookie,
					ip,
					body,
					now: Date.now(),
				},
				randomBytes,
			);
			for (const warning of result.warnings ?? []) this.logger.warn(warning);
			return result;
		};

		// The body is read only for an upload that passed every check, so a stranger cannot make n8n buffer it.
		let result = exchange();
		if (result.needsBody) {
			const body = await readBody(req).catch(() => undefined);
			if (!body) return reply(res, result.response);
			result = exchange(body);
		} else if (method === 'POST' && query.mode === 'file') {
			await drain(req).catch(() => undefined);
		}
		if (!result.imported) return reply(res, result.response);

		const { fileName, xml } = result.imported;
		const parsed = parseFile(xml, fileName);
		if (!parsed) return reply(res, couldNotRead(fileName));
		return { ...reply(res, result.response), workflowData: [itemsOf(parsed, fileName)] };
	}
}

function stateOf(fn: IWebhookFunctions): ExchangeState {
	const key = `${fn.getWorkflow().id}:${fn.getNode().id}`;
	const state = states.get(key) ?? new ExchangeState();
	states.set(key, state);
	return state;
}

async function readBody(req: ExchangeHttpRequest): Promise<Buffer> {
	await req.readRawBody?.();
	if (Buffer.isBuffer(req.rawBody)) return req.rawBody;
	const chunks: Buffer[] = [];
	let bytes = 0;
	for await (const chunk of req) {
		chunks.push(chunk as Buffer);
		bytes += (chunk as Buffer).length;
		// A part this large is refused anyway, so the rest is never read.
		if (bytes > BODY_CAP) break;
	}
	return Buffer.concat(chunks);
}

// A connection that closes with the body unread can be reset before 1C reads the answer.
async function drain(req: ExchangeHttpRequest): Promise<void> {
	let bytes = 0;
	for await (const chunk of req) {
		bytes += (chunk as Buffer).length;
		if (bytes > BODY_CAP) break;
	}
}

function parseFile(xml: Buffer, fileName: string): CmlParseResult | undefined {
	try {
		return parseCommerceMl(decodeXmlBuffer(xml), fileName);
	} catch {
		return undefined;
	}
}

function itemsOf(parsed: CmlParseResult, fileName: string): INodeExecutionData[] {
	if (parsed.kind === 'documents') {
		return [
			{
				json: {
					kind: 'documents',
					fileName,
					fileKind: 'documents',
					documentCount: parsed.documentCount,
				},
			},
		];
	}
	// UT and ERP name change packets the same way as full offer packages; fileKind tells them apart.
	return parsed.items.map((item) => ({ json: { ...item, fileKind: parsed.kind } }));
}

function reply(res: ServerResponse, response: ExchangeResponse): IWebhookResponseData {
	res.statusCode = response.status;
	for (const [name, value] of Object.entries(response.headers ?? {})) res.setHeader(name, value);
	res.setHeader('Content-Type', response.contentType);
	// The checkauth answer carries the session cookie.
	res.setHeader('Cache-Control', 'no-store');
	res.end(Buffer.from(response.body, 'utf8'));
	return { noWebhookResponse: true };
}
