import type {
	ICredentialDataDecryptedObject,
	IHttpRequestOptions,
	INode,
	INodeParameters,
	INodeTypes,
} from 'n8n-workflow';
import { Workflow } from 'n8n-workflow';
import { OneCODataApi } from '../../credentials/OneCODataApi.credentials';

/** n8n evaluates every key of a credential's test request, also the address. */
export function testRequest(data: ICredentialDataDecryptedObject): IHttpRequestOptions {
	const node = { name: 'Test', type: 'noOp', typeVersion: 1, parameters: {} } as unknown as INode;
	const nodeTypes = { getByNameAndVersion: () => undefined } as unknown as INodeTypes;
	const { expression } = new Workflow({ nodes: [node], connections: {}, active: false, nodeTypes });
	const request = new OneCODataApi().test.request as unknown as INodeParameters;
	return expression.getParameterValue(request, null, 0, 0, node.name, [], 'internal', {
		$credentials: data,
	}) as unknown as IHttpRequestOptions;
}

/**
 * Presses Test on the OData credential: sends n8n's test request and gives what n8n 2.48 then shows.
 * For a failed status that is the message of the rule for it, else the status text; for a 2xx, the message
 * of a body rule that matches (n8n's credentials-tester.service).
 */
export async function pressTest(
	data: ICredentialDataDecryptedObject,
): Promise<{ status: number; text: string; shown: string }> {
	const credential = new OneCODataApi();
	const { request, rules = [] } = credential.test;
	let sent = await credential.authenticate(data, testRequest(data));
	const send = async () =>
		await fetch(`${sent.baseURL ?? ''}${sent.url}`, {
			method: sent.method,
			headers: sent.headers as Record<string, string>,
			body: sent.body as Buffer<ArrayBuffer> | undefined,
			redirect: request.disableFollowRedirect ? 'manual' : 'follow',
		});
	let response = await send();
	if (response.status === 401) {
		// n8n signs the same options once more and sends them again.
		sent = await credential.authenticate(data, sent);
		response = await send();
	}
	const { status } = response;
	// trim() takes off the byte order mark 1C puts before its own error bodies.
	const text = (await response.text()).trim();
	const failed = status < 200 || status > 299;
	let shown = failed ? response.statusText : 'Connection successful!';
	for (const rule of rules) {
		if (rule.type === 'responseCode') {
			if (failed && rule.properties.value === status) shown = rule.properties.message;
		} else if (!failed && rule.type === 'responseSuccessBody') {
			const { key, value, message } = rule.properties;
			const found = key.split('.').reduce<unknown>((part, name) => {
				return (part as Record<string, unknown> | undefined)?.[name];
			}, JSON.parse(text));
			if (found === value) shown = message;
		}
	}
	return { status, text, shown };
}
