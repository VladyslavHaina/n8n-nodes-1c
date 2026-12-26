import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ICredentialDataDecryptedObject, IHttpRequestOptions } from 'n8n-workflow';
import { injectDomainRestrictionFields } from 'n8n-workflow';
import { OneCODataApi } from '../../credentials/OneCODataApi.credentials';
import { unframe } from '../../nodes/shared/connector';
import {
	isPrivateCaller,
	isPrivateHost,
	normalizeCredentials,
} from '../../nodes/shared/credentials';
import { pressTest, testRequest } from '../helpers/credential-test.cjs';
import { EMPTY_BASE, startMockOData, TRADE_BASE } from '../mock/odata-server.cjs';

const CYRILLIC_PATH = '/%D0%A2%D0%BE%D1%80%D0%B3%D0%BE%D0%B2%D0%BB%D1%8F';

function creds(extra: ICredentialDataDecryptedObject = {}): ICredentialDataDecryptedObject {
	return { baseUrl: 'https://1c.example.md/trade', username: 'n8n', password: 'secret', ...extra };
}

async function authenticate(
	credentials: ICredentialDataDecryptedObject,
	options: Record<string, unknown>,
): Promise<IHttpRequestOptions> {
	return await new OneCODataApi().authenticate(
		credentials,
		options as unknown as IHttpRequestOptions,
	);
}

test('normalizeCredentials builds the roots for /trade, a root publication and a Cyrillic path', () => {
	const trade = normalizeCredentials(creds({ baseUrl: 'https://1c.example.md/trade//' }));
	assert.equal(trade.origin, 'https://1c.example.md');
	assert.equal(trade.basePath, '/trade');
	assert.equal(trade.odataRoot, 'https://1c.example.md/trade/odata/standard.odata/');
	assert.equal(trade.hsRoot, 'https://1c.example.md/trade/hs/');

	const root = normalizeCredentials(creds({ baseUrl: 'https://1c.example.md/' }));
	assert.equal(root.basePath, '');
	assert.equal(root.odataRoot, 'https://1c.example.md/odata/standard.odata/');

	const cyrillic = normalizeCredentials(creds({ baseUrl: 'https://1c.example.md/Торговля' }));
	assert.equal(cyrillic.basePath, CYRILLIC_PATH);
	assert.equal(cyrillic.hsRoot, `https://1c.example.md${CYRILLIC_PATH}/hs/`);
});

test('normalizeCredentials refuses unsafe base URLs and allows http only inside the own network', () => {
	for (const baseUrl of [
		'1c.example.md/trade',
		'https://user:pw@1c.example.md/trade',
		'https://1c.example.md/trade?x=1',
		'https://1c.example.md/trade#x',
		'https://1c.example.md/trade?',
		'https://1c.example.md/trade#',
		'http://1c.example.md/trade',
		'http://134744072/trade',
		'ftp://1c.example.md/trade',
		'https://1c.example.md/trade/odata/standard.odata',
		'https://1c.example.md/trade/OData/standard.odata/',
	]) {
		assert.throws(() => normalizeCredentials(creds({ baseUrl })), Error, baseUrl);
	}
	for (const baseUrl of [
		'http://localhost:8080/trade',
		'http://127.0.0.1/trade',
		'http://10.0.0.5/trade',
		'http://server/trade',
		'http://127.10.0.1/trade',
		'http://[::1]:8080/trade',
	]) {
		assert.equal(normalizeCredentials(creds({ baseUrl })).basePath, '/trade', baseUrl);
	}
});

test('an address is private only when nothing public can answer to it', () => {
	const check = (hosts: string, expected: boolean) => {
		for (const host of hosts.split(' ')) {
			// As the credential sees it: what URL makes of the typed address.
			assert.equal(isPrivateHost(new URL(`http://${host}/`).hostname), expected, host);
		}
	};
	check('localhost 127.0.0.1 127.10.0.1 10.0.0.5 172.16.0.1 172.31.255.1 192.168.1.10', true);
	check('169.254.1.1 1c srv-1c SERVER srv.lan 1c.local onec.internal [::1] [fd12:3456::1]', true);
	check('[fe80::1] [fc00::1] 3232235777 0x0a.0.0.1 сервер', true);
	check('md. 1c. 10.0.0.1.nip.io 192.168.1.1.example.com 1c.example.md 8.8.8.8 134744072', false);
	check('0x08080808 172.15.0.1 172.32.0.1 192.169.0.1 11.0.0.1 128.0.0.1 local.md', false);
	check('[2a02:2f00::1] [fe00::1] [fc::1] [fd::1] [::2] [::ffff:8.8.8.8]', false);
	// A caller: the address of the connection, which URL never saw.
	for (const ip of ['127.0.0.1', '::1', '::ffff:192.168.1.20', 'fe80::1%eth0', 'FD00::1']) {
		assert.equal(isPrivateHost(ip), true, ip);
	}
	for (const ip of ['', '203.0.113.7', '::ffff:203.0.113.7', '2a02:2f00::1', '10.0.0.1, 8.8.8.8']) {
		assert.equal(isPrivateHost(ip), false, ip);
	}
});

test('a caller over http is private only without any trace of a proxy', () => {
	const from = (headers: object, ip = '192.168.1.20') =>
		isPrivateCaller(
			ip,
			{ host: '192.168.1.10:5678', ...headers },
			'http://localhost:5678/webhook/x',
		);
	assert.equal(from({ 'user-agent': '1C+Enterprise/8.3', accept: '*/*' }), true);
	for (const host of ['localhost:5678', 'n8n', '[fd12::1]:5678', 'n8n.lan']) {
		assert.equal(from({ host }), true, host);
	}
	// A proxy that adds no header still passes on the public name.
	for (const host of ['n8n.example.md', 'n8n.example.md:80', '203.0.113.7', '', 'a b', undefined]) {
		assert.equal(from({ host }), false, String(host));
	}
	for (const name of [
		'forwarded',
		'x-forwarded-for',
		'x-forwarded-proto',
		'via',
		'x-real-ip',
		'cf-connecting-ip',
		'true-client-ip',
		'x-client-ip',
	]) {
		assert.equal(from({ [name]: '10.0.0.1' }), false, name);
	}
	assert.equal(from({}, '203.0.113.7'), false);
	// nginx by default adds no header and puts its own target into Host: only the address of n8n tells.
	const behind = (webhookUrl?: string) =>
		isPrivateCaller('172.18.0.2', { host: 'n8n:5678' }, webhookUrl);
	for (const url of [undefined, 'http://192.168.1.10:5678/webhook/x', 'http://n8n.lan/webhook/x']) {
		assert.equal(behind(url), true, url);
	}
	for (const url of [
		'https://n8n.example.md/webhook/x',
		'http://n8n.example.md/webhook/x',
		'https://192.168.1.10/webhook/x',
	]) {
		assert.equal(behind(url), false, url);
	}
});

test('through the connector the whole request travels inside one POST to its address', async () => {
	const address = 'https://n8n.example.md/webhook/5f/1c-connector';
	const secret = 'k'.repeat(64);
	const credentials = creds({
		connection: 'connector',
		baseUrl: `${address}/`,
		connectorSecret: ` ${secret} `,
		cfAccessClientId: 'id.access',
		cfAccessClientSecret: 'cf-secret',
	});
	const sent = await authenticate(credentials, {
		url: `${address}/odata/standard.odata/Catalog_Items?$top=1`,
		headers: { Accept: 'application/json' },
	});
	assert.deepEqual([sent.method, sent.url, sent.baseURL], ['POST', address, undefined]);
	assert.deepEqual(Object.keys(sent.headers ?? {}), ['Authorization', 'Content-Type']);
	assert.match(String(sent.headers?.Authorization), /^Bearer [0-9a-f]{64}$/);
	const { method, path, headers } = unframe(sent.body as Buffer)?.head ?? {};
	assert.deepEqual([method, path], ['GET', '/odata/standard.odata/Catalog_Items?$top=1']);
	assert.deepEqual(headers, {
		Accept: 'application/json',
		Authorization: 'Basic bjhuOnNlY3JldA==',
	});
	assert.ok(!JSON.stringify([sent.headers, String(sent.body)]).includes(secret));
	await assert.rejects(authenticate(credentials, { url: `${address}/ws/x` }), /only to the OData/);
	const plain = creds({ connection: 'connector', baseUrl: 'http://n8n.example.md/webhook/5f' });
	assert.throws(() => normalizeCredentials(plain), /must use https/);
});

test('a user name with a colon is refused: the sign-in would send its end as the password', async () => {
	assert.throws(() => normalizeCredentials(creds({ username: 'shop:n8n' })), /without a colon/);
	const request = { url: 'https://1c.example.md/trade/odata/standard.odata/' };
	await assert.rejects(authenticate(creds({ username: 'n8n:' }), request), /without a colon/);
	assert.equal(normalizeCredentials(creds({ password: 'a:b' })).password, 'a:b');
});

test('authenticate accepts the url, uri and baseURL plus relative url shapes', async () => {
	const shapes: Array<Record<string, unknown>> = [
		{ url: 'https://1c.example.md/trade/odata/standard.odata/Catalog_Items?$format=json' },
		{ uri: 'https://1c.example.md/trade/hs/shop/orders' },
		{ baseURL: 'https://1c.example.md/trade/', url: '/odata/standard.odata/?$format=json' },
		{ baseURL: 'https://1c.example.md/trade', url: 'odata/standard.odata/' },
	];
	for (const shape of shapes) {
		const options = await authenticate(creds(), {
			...shape,
			auth: { username: 'other', password: 'other' },
			headers: { Accept: 'application/json' },
		});
		assert.equal(options.auth, undefined);
		assert.deepEqual(options.headers, {
			Accept: 'application/json',
			Authorization: 'Basic bjhuOnNlY3JldA==',
		});
	}
});

test('authenticate accepts a root publication and a Cyrillic path in both forms', async () => {
	await authenticate(creds({ baseUrl: 'https://1c.example.md' }), {
		url: 'https://1c.example.md/odata/standard.odata/Catalog_Items',
	});
	await authenticate(creds({ baseUrl: 'https://1c.example.md' }), {
		baseURL: 'https://1c.example.md',
		url: '/hs/shop/ping',
	});
	const cyrillic = creds({ baseUrl: 'https://1c.example.md/Торговля' });
	await authenticate(cyrillic, { url: 'https://1c.example.md/Торговля/odata/standard.odata/' });
	await authenticate(cyrillic, {
		url: `https://1c.example.md${CYRILLIC_PATH}/hs/shop/ping`,
	});
});

test('authenticate refuses requests outside its own publication', async () => {
	const refused: Array<Record<string, unknown>> = [
		{ url: 'https://evil.example/trade/odata/standard.odata/' },
		{ url: 'https://1c.example.md:8443/trade/odata/standard.odata/' },
		{ url: 'http://1c.example.md/trade/odata/standard.odata/' },
		{ url: 'https://1c.example.md/other/odata/standard.odata/' },
		{ url: 'https://1c.example.md/trade/odata/other/' },
		{ url: 'https://1c.example.md/trade/ws/service' },
		{ url: 'https://1c.example.md/trade/hs/../../x' },
		{ url: 'https://1c.example.md/trade/hs/%2e%2e/%2E%2E/x/hs/' },
		{ baseURL: 'https://1c.example.md/trade', url: '/hs/../../admin' },
		{ url: 'https://user:pw@1c.example.md/trade/hs/x' },
		{ baseURL: 'https://1c.example.md/trade', url: '//evil.example/trade/hs/x' },
		{ baseURL: 'https://evil.example/trade', url: '/odata/standard.odata/' },
		{ url: '/odata/standard.odata/' },
		{ url: '' },
		{},
	];
	for (const options of refused) {
		await assert.rejects(authenticate(creds(), options), Error, JSON.stringify(options));
	}
	await assert.rejects(
		authenticate(creds({ baseUrl: 'https://1c.example.md/trade/odata/standard.odata/' }), {
			url: 'https://1c.example.md/trade/odata/standard.odata/',
		}),
	);
	await assert.rejects(
		authenticate(creds({ baseUrl: 'http://1c.example.md/trade' }), {
			url: 'http://1c.example.md/trade/odata/standard.odata/',
		}),
	);
});

test('authenticate sends the user and password as UTF-8 Basic', async () => {
	const options = await authenticate(creds({ username: 'Администратор', password: 'пароль' }), {
		url: 'https://1c.example.md/trade/odata/standard.odata/',
	});
	assert.equal(
		options.headers?.Authorization,
		'Basic 0JDQtNC80LjQvdC40YHRgtGA0LDRgtC+0YA60L/QsNGA0L7Qu9GM',
	);
});

test('authenticate adds the Cloudflare Access headers only when both are set', async () => {
	const request = { url: 'https://1c.example.md/trade/odata/standard.odata/' };
	for (const extra of [
		{ cfAccessClientId: '', cfAccessClientSecret: '' },
		{ cfAccessClientId: 'id.access', cfAccessClientSecret: '' },
		{ cfAccessClientId: '', cfAccessClientSecret: 'cf-secret' },
	]) {
		const headers = (await authenticate(creds(extra), request)).headers ?? {};
		assert.equal(headers['CF-Access-Client-Id'], undefined);
		assert.equal(headers['CF-Access-Client-Secret'], undefined);
	}
	const headers =
		(
			await authenticate(
				creds({ cfAccessClientId: 'id.access', cfAccessClientSecret: 'cf-secret' }),
				request,
			)
		).headers ?? {};
	assert.equal(headers['CF-Access-Client-Id'], 'id.access');
	assert.equal(headers['CF-Access-Client-Secret'], 'cf-secret');
});

test('cacheKey differs when only the password differs', () => {
	const first = normalizeCredentials(creds({ password: 'one' })).cacheKey;
	assert.equal(normalizeCredentials(creds({ password: 'one' })).cacheKey, first);
	assert.notEqual(normalizeCredentials(creds({ password: 'two' })).cacheKey, first);
	assert.ok(!first.includes('one'));
});

test('a publication named odata is accepted', async () => {
	assert.equal(
		normalizeCredentials(creds({ baseUrl: 'https://1c.example.md/odata' })).basePath,
		'/odata',
	);
	assert.equal(
		normalizeCredentials(creds({ baseUrl: 'https://1c.example.md/n8n/odata/' })).basePath,
		'/n8n/odata',
	);
	await authenticate(creds({ baseUrl: 'https://1c.example.md/odata' }), {
		url: 'https://1c.example.md/odata/odata/standard.odata/Catalog_Items',
	});
});

test('the credential test asks for the service document of the publication the nodes use', async () => {
	for (const baseUrl of [
		'https://erp.example.md/trade',
		'https://erp.example.md/trade ',
		' https://erp.example.md/trade',
		'https://erp.example.md/trade/',
	]) {
		const credentials = creds({ baseUrl });
		const options = await new OneCODataApi().authenticate(credentials, testRequest(credentials));
		const sent = `${String(options.baseURL).replace(/\/+$/, '')}/${options.url.replace(/^\/+/, '')}`;
		assert.equal(sent, `${normalizeCredentials(credentials).odataRoot}?$format=json`, baseUrl);
	}
});

test('Test says what is wrong: no objects, no such user, no OData there, 1C closed, a refused sign-in', async (t) => {
	const mock = await startMockOData();
	t.after(() => mock.close());
	const press = async (path: string, username = 'n8n') => {
		return (await pressTest({ baseUrl: `${mock.url}${path}`, username, password: 'secret' })).shown;
	};
	assert.equal(await press(TRADE_BASE), 'Connection successful!');
	assert.match(await press(EMPTY_BASE), /^The connection works, but 1C shows no objects yet\./);
	assert.equal(
		await press(TRADE_BASE, 'nobody'),
		'1C rejected the user name or password. Check both. If the 1C base has no users yet, it rejects every name: create the user first.',
	);
	assert.match(await press('/shop'), /letter by letter.*turn on the standard OData interface/);
	for (const [status, shown] of [
		[402, /^The password of the 1C user has expired/],
		[403, /^Refused\..*1C is closed right now.*no right to OData/],
		[503, /^1C did not answer\..*1C is busy, or it is being updated/],
		...[406, 500, 502, 504].map((busy) => [busy, /^1C is busy, or it is being updated/]),
	] as Array<[number, RegExp]>) {
		mock.set({ failNext: { status } });
		assert.match(await press(TRADE_BASE), shown, String(status));
	}
	// The Training version answers 400 to a password that is not empty and to a second session.
	mock.set({ failNext: { status: 400, body: '{"#exception":"Exception"}' } });
	assert.match(await press(TRADE_BASE), /^The server answered 400 \(bad request\)\. The Training/);
	mock.set({ cfAccessRedirect: true });
	assert.match(
		await press(TRADE_BASE),
		/redirect\. If Cloudflare Access protects 1C, its service token/,
	);
});

test('the credential test does not follow a redirect, which could take the password elsewhere', () => {
	assert.equal(new OneCODataApi().test.request.disableFollowRedirect, true);
});

test('n8n adds no domain fields to this credential, as its nodes reach only the publication', () => {
	const credential = new OneCODataApi();
	assert.deepEqual(
		injectDomainRestrictionFields(credential).map((property) => property.name),
		credential.properties.map((property) => property.name),
	);
});
