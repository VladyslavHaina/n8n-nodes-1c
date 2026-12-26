import type {
	ICredentialsDecrypted,
	ICredentialTestFunctions,
	INodeCredentialTestResult,
	INodeType,
	INodeTypeDescription,
	IWebhookFunctions,
	IWebhookResponseData,
} from 'n8n-workflow';
import { NodeConnectionTypes } from 'n8n-workflow';
import {
	Connector,
	MESSAGE_LIMIT,
	MIN_KEY_LENGTH,
	problem,
	roleOf,
	unframe,
} from '../shared/connector';
import type { Reply } from '../shared/connector';
import { httpsAddress, isPrivateCaller } from '../shared/credentials';

// The parts of n8n's Express request and response that the trigger uses; node:http may not be imported in a verified node.
interface ConnectorRequest extends AsyncIterable<Buffer> {
	headers: { authorization?: string; host?: string };
	ip?: string;
	protocol?: string;
}

interface ConnectorResponse {
	statusCode: number;
	setHeader(name: string, value: string): unknown;
	end(body: Buffer): unknown;
	on(event: 'close', listener: () => void): unknown;
}

// Module level, because a request of n8n and the call of 1C that fetches it are two webhook calls.
const connectors = new Map<string, Connector>();

export class OneCConnectorTrigger implements INodeType {
	description: INodeTypeDescription = {
		displayName: '1C:Enterprise Connector Trigger',
		name: 'oneCConnectorTrigger',
		icon: { light: 'file:onecconnector.svg', dark: 'file:onecconnector.dark.svg' },
		group: ['trigger'],
		// Not 1: only from version 2 on does n8n leave a binary body unread, so a stranger cannot make it buffer one.
		version: 2,
		subtitle: 'Lets 1C call n8n',
		description: 'Connects a 1C that n8n cannot reach: 1C calls n8n and fetches the requests',
		defaults: { name: '1C:Enterprise Connector Trigger' },
		inputs: [],
		outputs: [NodeConnectionTypes.Main],
		credentials: [
			{ name: 'oneCConnectorApi', required: true, testedBy: 'oneCConnectorCredentialCheck' },
		],
		webhooks: [
			{ name: 'default', httpMethod: 'POST', responseMode: 'onReceived', path: '1c-connector' },
		],
		triggerPanel: {
			header: 'Nothing to test here',
			executionsHelp: 'The connector starts no executions. It only passes requests to 1C.',
			activationHint: 'It works as soon as its workflow is published.',
		},
		properties: [
			{
				displayName:
					'Use it when 1C has no address that opens from n8n. 1. In 1C open Connection to n8n, press Create a key and paste the key into the credential above. 2. Publish this workflow; it needs no other nodes. 3. Copy the Production URL into 1C and into the credential of the 1C node. Use one connector for each 1C base. <a href="https://github.com/VladyslavHaina/n8n-nodes-1c#1c-without-a-public-address" target="_blank">More</a>',
				name: 'notice',
				type: 'notice',
				default: '',
			},
		],
	};

	// 1C calls n8n, so nothing is registered elsewhere. The memory outlives a new version of the workflow.
	webhookMethods = {
		default: {
			checkExists: async (): Promise<boolean> => true,
			create: async (): Promise<boolean> => true,
			delete: async (): Promise<boolean> => true,
		},
	};

	methods = {
		credentialTest: {
			async oneCConnectorCredentialCheck(
				this: ICredentialTestFunctions,
				credential: ICredentialsDecrypted,
			): Promise<INodeCredentialTestResult> {
				return String(credential.data?.secret ?? '').trim().length < MIN_KEY_LENGTH
					? {
							status: 'Error',
							message: `The key needs at least ${MIN_KEY_LENGTH} characters. Copy the one that 1C shows.`,
						}
					: { status: 'OK', message: 'Saved. 1C checks this key when it connects.' };
			},
		},
	};

	async webhook(this: IWebhookFunctions): Promise<IWebhookResponseData> {
		const req = this.getRequestObject() as unknown as ConnectorRequest;
		const res = this.getResponseObject() as unknown as ConnectorResponse;
		// Express sets ip and protocol from X-Forwarded-* only when N8N_PROXY_HOPS trusts the proxy.
		const webhookUrl = this.getNodeWebhookUrl('default');
		if (req.protocol !== 'https' && !isPrivateCaller(req.ip ?? '', req.headers, webhookUrl)) {
			return send(res, problem(403, 'https', httpsAddress(webhookUrl)));
		}
		// Not 409, which tells 1C that another base is connected: for 1C this is no connector address.
		if (this.getMode() === 'manual') return send(res, problem(404, 'test-address'));
		const key = String((await this.getCredentials('oneCConnectorApi')).secret ?? '').trim();
		if (key.length < MIN_KEY_LENGTH) return send(res, problem(503, 'short-key'));
		const role = roleOf(req.headers.authorization, key);
		// Not 401: that is 1C's own answer to a wrong user name or password.
		if (!role) return send(res, problem(403, 'key'));

		const body = await readBody(req);
		if (!body) return send(res, problem(413, 'message-too-large'));
		const message = unframe(body);
		if (!message) return send(res, problem(400, 'message'));

		const gone = new AbortController();
		res.on('close', () => gone.abort());
		const id = `${this.getWorkflow().id}:${this.getNode().id}`;
		const connector = connectors.get(id) ?? new Connector();
		connectors.set(id, connector);
		return send(res, await connector[role](message.head, message.body, gone.signal));
	}
}

async function readBody(req: ConnectorRequest): Promise<Buffer | undefined> {
	const chunks: Buffer[] = [];
	let bytes = 0;
	for await (const chunk of req) {
		bytes += chunk.length;
		if (bytes > MESSAGE_LIMIT) return undefined;
		chunks.push(chunk);
	}
	return Buffer.concat(chunks);
}

function send(res: ConnectorResponse, reply: Reply): IWebhookResponseData {
	res.statusCode = reply.status;
	for (const [name, value] of Object.entries(reply.headers)) res.setHeader(name, value);
	// no-transform: n8n must not compress what it sends to itself.
	res.setHeader('Cache-Control', 'no-store, no-transform');
	res.end(reply.body);
	return { noWebhookResponse: true };
}
