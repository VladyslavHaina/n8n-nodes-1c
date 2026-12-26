import { createHash } from 'crypto';
import type { ICredentialDataDecryptedObject } from 'n8n-workflow';
import type { OneCCredentials } from './types';

const VIRTUAL_TABLE_STYLES = ['query', 'path', 'pathDoubled'] as const;

/** A name or address that only this network knows. `host` is what URL makes of it, or the address of a caller. */
export function isPrivateHost(host: string): boolean {
	const h = host
		.toLowerCase()
		.replace(/^\[|\]$/g, '')
		.replace(/^::ffff:(?=\d+\.)/, '');
	return (
		h === '::1' ||
		/^(?:127|10)(?:\.\d{1,3}){3}$/.test(h) ||
		/^(?:192\.168|169\.254|172\.(?:1[6-9]|2\d|3[01]))(?:\.\d{1,3}){2}$/.test(h) ||
		/^(?:f[cd][0-9a-f]{2}|fe[89ab][0-9a-f]):/.test(h) ||
		/^(?!\d+$)(?!0x)[a-z0-9_-]+$/.test(h) ||
		/^[a-z0-9_.-]+\.(?:local|lan|internal)$/.test(h)
	);
}

// What a proxy adds to a request.
const OF_A_PROXY = /^(?:(?:x-)?forwarded|via$|(?:x-real|x-client|true-client|cf-connecting)-ip$)/;

const isPrivateHttp = (address: string) =>
	URL.canParse(address) &&
	new URL(address).protocol === 'http:' &&
	isPrivateHost(new URL(address).hostname);

/**
 * Plain http is safe only straight from the own network: behind a proxy nobody can be sure who called. nginx by default
 * adds no header and puts its own target into Host, so the address that n8n gives its webhooks must be private too.
 */
export function isPrivateCaller(
	ip: string,
	headers: { host?: string },
	webhookUrl: string | undefined,
): boolean {
	return (
		isPrivateHost(ip) &&
		isPrivateHttp(`http://${headers.host ?? ''}`) &&
		(webhookUrl === undefined || isPrivateHttp(webhookUrl)) &&
		!Object.keys(headers).some((name) => OF_A_PROXY.test(name))
	);
}

/** The address to use in place of plain http, when n8n knows it. */
export const httpsAddress = (webhookUrl = '') =>
	webhookUrl.startsWith('https:') ? webhookUrl : '';

function isTimeZone(name: string): boolean {
	try {
		new Intl.DateTimeFormat('en-US', { timeZone: name });
		return true;
	} catch {
		return false;
	}
}

export function normalizeCredentials(raw: ICredentialDataDecryptedObject): OneCCredentials {
	const baseUrl = String(raw.baseUrl ?? '').trim();
	if (!URL.canParse(baseUrl)) {
		throw new Error('Enter the address as a full URL, for example https://1c.example.md/trade');
	}
	const url = new URL(baseUrl);
	if (url.username || url.password) {
		throw new Error('Enter the address without a user name or password');
	}
	if (/[?#]/.test(baseUrl)) {
		throw new Error('Enter the address without a query string or fragment');
	}
	if (url.protocol !== 'https:' && !(url.protocol === 'http:' && isPrivateHost(url.hostname))) {
		throw new Error(
			'The address must use https. Plain http works only inside your own network, such as http://192.168.1.10/trade or http://server/trade',
		);
	}
	const basePath = url.pathname.replace(/\/+$/, '');
	if (/\/odata\/standard\.odata(\/|$)/i.test(basePath)) {
		throw new Error('Enter the publication address without /odata/standard.odata');
	}

	const origin = url.origin;
	const username = String(raw.username ?? '');
	if (username.includes(':')) {
		throw new Error(
			'Enter a 1C user name without a colon (:). The sign-in cuts the name at the colon and sends the rest as the password',
		);
	}
	const password = String(raw.password ?? '');
	const timeZone = String(raw.timeZone ?? '').trim();
	if (timeZone !== '' && !isTimeZone(timeZone)) {
		throw new Error('Enter the 1C time zone as a name such as Europe/Chisinau, or leave it empty');
	}
	const cfId = String(raw.cfAccessClientId ?? '').trim();
	const cfSecret = String(raw.cfAccessClientSecret ?? '').trim();
	const viaConnector = raw.connection === 'connector';
	const connectorKey = viaConnector ? String(raw.connectorSecret ?? '').trim() : undefined;
	const cfAccess = !viaConnector && cfId && cfSecret ? { id: cfId, secret: cfSecret } : undefined;
	const secretHash = createHash('sha256')
		.update(`${password}\0${cfAccess?.secret ?? ''}\0${connectorKey ?? ''}`, 'utf8')
		.digest('hex');

	return {
		origin,
		basePath,
		odataRoot: `${origin}${basePath}/odata/standard.odata/`,
		hsRoot: `${origin}${basePath}/hs/`,
		username,
		password,
		access: raw.access === 'readWrite' ? 'readWrite' : 'read',
		virtualTableParameters:
			VIRTUAL_TABLE_STYLES.find((style) => style === raw.virtualTableParameters) ?? 'query',
		timeZone,
		cfAccess,
		connectorKey,
		cacheKey: `${origin}${basePath}|${username}|${secretHash}`,
	};
}
