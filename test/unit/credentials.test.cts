import assert from 'node:assert/strict';
import { test } from 'node:test';
import type {
	ICredentialDataDecryptedObject,
	IHttpRequestOptions,
	INode,
	INodeTypes,
} from 'n8n-workflow';
import { injectDomainRestrictionFields, Workflow } from 'n8n-workflow';
import { OneCODataApi } from '../../credentials/OneCODataApi.credentials';
import { normalizeCredentials } from '../../nodes/shared/credentials';
import { pressTest } from '../helpers/credential-test.cjs';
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

test('normalizeCredentials refuses unsafe base URLs and allows http only on loopback', () => {
	for (const baseUrl of [
		'1c.example.md/trade',
		'https://user:pw@1c.example.md/trade',
		'https://1c.example.md/trade?x=1',
		'https://1c.example.md/trade#x',
		'https://1c.example.md/trade?',
		'https://1c.example.md/trade#',
		'http://1c.example.md/trade',
		'http://10.0.0.5/trade',
		'ftp://1c.example.md/trade',
		'https://1c.example.md/trade/odata/standard.odata',
		'https://1c.example.md/trade/OData/standard.odata/',
	]) {
		assert.throws(() => normalizeCredentials(creds({ baseUrl })), Error, baseUrl);
	}
	for (const baseUrl of [
		'http://localhost:8080/trade',
		'http://127.0.0.1/trade',
		'http://127.10.0.1/trade',
		'http://[::1]:8080/trade',
	]) {
		assert.equal(normalizeCredentials(creds({ baseUrl })).basePath, '/trade', baseUrl);
	}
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

// Resolves a value with n8n's expression engine, with $credentials in scope as in a credential test.
function resolveLikeN8n(value: string | undefined, credentials: ICredentialDataDecryptedObject) {
	const node = { name: 'Test', type: 'noOp', typeVersion: 1, parameters: {} } as unknown as INode;
	const nodeTypes = { getByNameAndVersion: () => undefined } as unknown as INodeTypes;
	const workflow = new Workflow({ nodes: [node], connections: {}, active: false, nodeTypes });
	const keys = { $credentials: credentials };
	return workflow.expression.getParameterValue(value, null, 0, 0, node.name, [], 'internal', keys);
}

test('the credential test asks for the service document of the publication the nodes use', async () => {
	const { request } = new OneCODataApi().test;
	for (const baseUrl of [
		'https://erp.example.md/trade',
		'https://erp.example.md/trade ',
		' https://erp.example.md/trade',
		'https://erp.example.md/trade/',
	]) {
		const credentials = creds({ baseUrl });
		const options = await authenticate(credentials, {
			...request,
			baseURL: resolveLikeN8n(request.baseURL, credentials),
		});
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
	assert.match(await press(EMPTY_BASE), /^OData is on but publishes no objects\./);
	assert.equal(
		await press(TRADE_BASE, 'nobody'),
		'1C rejected the user name or password. Check both. If the 1C base has no users yet, it rejects every name: create the user first.',
	);
	assert.match(await press('/shop'), /letter by letter.*turn on the standard OData interface/);
	for (const [status, shown] of [
		[402, /^The password of the 1C user has expired/],
		[403, /closed for other users right now.*no right to OData/],
		...[406, 500, 502, 503, 504].map((busy) => [busy, /^1C is busy, or it is being updated/]),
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
