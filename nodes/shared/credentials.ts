import { createHash } from 'crypto';
import type { ICredentialDataDecryptedObject } from 'n8n-workflow';
import type { OneCCredentials } from './types';

const VIRTUAL_TABLE_STYLES = ['query', 'path', 'pathDoubled'] as const;

export function isLoopbackHost(host: string): boolean {
	const h = host.toLowerCase();
	return (
		h === 'localhost' || h === '::1' || h === '[::1]' || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h)
	);
}

export function isTimeZone(name: string): boolean {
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
		throw new Error(
			'Enter the publication address as a full URL, for example https://1c.example.md/trade',
		);
	}
	const url = new URL(baseUrl);
	if (url.username || url.password) {
		throw new Error('Enter the publication address without a user name or password');
	}
	if (/[?#]/.test(baseUrl)) {
		throw new Error('Enter the publication address without a query string or fragment');
	}
	if (url.protocol !== 'https:' && !(url.protocol === 'http:' && isLoopbackHost(url.hostname))) {
		throw new Error('The publication address must use https (http only for localhost)');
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
	const cfAccess = cfId && cfSecret ? { id: cfId, secret: cfSecret } : undefined;
	const secretHash = createHash('sha256')
		.update(password + '\0' + (cfAccess?.secret ?? ''), 'utf8')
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
		cacheKey: `${origin}${basePath}|${username}|${secretHash}`,
	};
}
