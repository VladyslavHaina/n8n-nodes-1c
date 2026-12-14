import type { ICredentialDataDecryptedObject, IHttpRequestOptions } from 'n8n-workflow';
import { OneCODataApi } from '../../credentials/OneCODataApi.credentials';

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
	const sent = { ...request, baseURL: String(data.baseUrl) } as IHttpRequestOptions;
	const { baseURL, url, headers } = await credential.authenticate(data, sent);
	const response = await fetch(`${baseURL}${url}`, {
		headers: headers as Record<string, string>,
		redirect: request.disableFollowRedirect ? 'manual' : 'follow',
	});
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
