import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import type { IHttpRequestOptions } from 'n8n-workflow';
import { NodeApiError } from 'n8n-workflow';
import type { ExecuteContextOptions, FakeExecuteContext } from '../helpers/fake-context.cjs';
import {
	AxiosError,
	CanceledError,
	createExecuteContext,
	createPollContext,
	HttpResponseSizeLimitError,
} from '../helpers/fake-context.cjs';

interface SeenRequest {
	method: string;
	url: string;
	headers: http.IncomingHttpHeaders;
}

async function startServer(handler: http.RequestListener) {
	const seen: SeenRequest[] = [];
	const server = http.createServer((req, res) => {
		seen.push({ method: req.method ?? '', url: req.url ?? '', headers: req.headers });
		handler(req, res);
	});
	await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
	const { port } = server.address() as AddressInfo;
	return {
		base: `http://127.0.0.1:${port}`,
		seen,
		close: async () => {
			server.closeAllConnections();
			await new Promise((resolve) => server.close(resolve));
		},
	};
}

const PASSWORD = 'pässwörd';
const BASIC = 'Basic ' + Buffer.from(`n8n:${PASSWORD}`, 'utf8').toString('base64');

function contextFor(base: string, extra: ExecuteContextOptions = {}): FakeExecuteContext {
	return createExecuteContext({
		credentials: {
			oneCODataApi: { baseUrl: `${base}/trade`, username: 'n8n', password: PASSWORD },
		},
		...extra,
	});
}

function clientOptions(url: string, extra: Partial<IHttpRequestOptions> = {}): IHttpRequestOptions {
	return {
		method: 'GET',
		url,
		encoding: 'arraybuffer',
		returnFullResponse: true,
		ignoreHttpStatusErrors: true,
		disableFollowRedirect: true,
		timeout: 5000,
		maxResponseBodyBytes: 1024 * 1024,
		...extra,
	};
}

async function send(ctx: FakeExecuteContext, options: IHttpRequestOptions): Promise<unknown> {
	return await ctx.helpers.httpRequestWithAuthentication.call(ctx, 'oneCODataApi', options);
}

async function rejection(promise: Promise<unknown>): Promise<NodeApiError> {
	const error = await promise.then(
		() => assert.fail('the request should fail'),
		(e: unknown) => e,
	);
	assert.ok(error instanceof NodeApiError, 'n8n wraps every failure in NodeApiError');
	return error;
}

test('requests go through our credential authenticate: Basic added, foreign paths refused unsent', async (t) => {
	const server = await startServer((_req, res) => res.end('{"value":[]}'));
	t.after(server.close);
	const ctx = contextFor(server.base);

	await send(
		ctx,
		clientOptions(`${server.base}/trade/odata/standard.odata/Catalog_A?$format=json`),
	);
	assert.equal(server.seen[0].headers.authorization, BASIC);
	assert.equal(ctx.requests[0].headers.authorization, BASIC);
	assert.equal(
		ctx.requests[0].url,
		`${server.base}/trade/odata/standard.odata/Catalog_A?$format=json`,
	);
	assert.equal(ctx.requests[0].options.disableFollowRedirect, true);

	const refused = await rejection(
		send(ctx, clientOptions(`${server.base}/other/odata/standard.odata/`)),
	);
	assert.match((refused.cause as Error).message, /only to the OData and HTTP services/);
	assert.equal(server.seen.length, 1);
	assert.equal(ctx.requests.length, 1);
});

test('returns the full response with a Buffer body and joins baseURL with a relative url', async (t) => {
	const server = await startServer((_req, res) => {
		res.writeHead(201, 'Made', { 'X-Test': 'yes' });
		res.end('{"ok":true}');
	});
	t.after(server.close);
	const ctx = contextFor(server.base);

	const response = (await send(
		ctx,
		clientOptions('/odata/standard.odata/?$format=json', { baseURL: `${server.base}/trade/` }),
	)) as {
		body: Buffer;
		headers: http.IncomingHttpHeaders;
		statusCode: number;
		statusMessage: string;
	};
	assert.equal(server.seen[0].url, '/trade/odata/standard.odata/?$format=json');
	assert.equal(response.statusCode, 201);
	assert.equal(response.statusMessage, 'Made');
	assert.equal(response.headers['x-test'], 'yes');
	assert.ok(Buffer.isBuffer(response.body));
	assert.equal(response.body.toString('utf8'), '{"ok":true}');
});

test('never follows a redirect', async (t) => {
	const server = await startServer((_req, res) => {
		res.writeHead(302, { Location: '/trade/odata/standard.odata/B' });
		res.end();
	});
	t.after(server.close);
	const ctx = contextFor(server.base);

	const response = (await send(
		ctx,
		clientOptions(`${server.base}/trade/odata/standard.odata/A`),
	)) as { statusCode: number; headers: http.IncomingHttpHeaders };
	assert.equal(response.statusCode, 302);
	assert.equal(response.headers.location, '/trade/odata/standard.odata/B');
	assert.equal(server.seen.length, 1);
});

test('enforces the byte cap with HttpResponseSizeLimitError in cause', async (t) => {
	const server = await startServer((_req, res) => res.end(Buffer.alloc(4096, 'a')));
	t.after(server.close);
	const ctx = contextFor(server.base);

	const error = await rejection(
		send(
			ctx,
			clientOptions(`${server.base}/trade/odata/standard.odata/A`, { maxResponseBodyBytes: 1024 }),
		),
	);
	assert.ok(error.cause instanceof HttpResponseSizeLimitError);
	assert.equal((error.cause as HttpResponseSizeLimitError).code, 'ERR_RESPONSE_TOO_LARGE');
	assert.equal(error.httpCode, 'ERR_RESPONSE_TOO_LARGE');
});

test('times out with the axios timeout error in cause', { timeout: 5000 }, async (t) => {
	const server = await startServer(() => undefined);
	t.after(server.close);
	const ctx = contextFor(server.base);

	const error = await rejection(
		send(ctx, clientOptions(`${server.base}/trade/odata/standard.odata/A`, { timeout: 100 })),
	);
	assert.ok(error.cause instanceof AxiosError);
	assert.equal((error.cause as AxiosError).code, 'ECONNABORTED');
	assert.equal((error.cause as AxiosError).message, 'timeout of 100ms exceeded');
	assert.equal(error.httpCode, 'ECONNABORTED');
});

test(
	'the execution cancel signal aborts a request in flight with ERR_CANCELED',
	{ timeout: 5000 },
	async (t) => {
		const controller = new AbortController();
		const server = await startServer(() => controller.abort());
		t.after(server.close);
		const ctx = contextFor(server.base, { abortSignal: controller.signal });

		const error = await rejection(
			send(ctx, clientOptions(`${server.base}/trade/odata/standard.odata/A`)),
		);
		assert.ok(error.cause instanceof CanceledError);
		assert.equal((error.cause as CanceledError).code, 'ERR_CANCELED');
		assert.equal(error.httpCode, 'ERR_CANCELED');
		assert.equal(ctx.requests[0].options.abortSignal, controller.signal);
	},
);

test('a refused connection keeps the network code', async () => {
	const closed = await startServer(() => undefined);
	await closed.close();
	const ctx = contextFor(closed.base);

	const error = await rejection(
		send(ctx, clientOptions(`${closed.base}/trade/odata/standard.odata/A`)),
	);
	assert.equal((error.cause as AxiosError).code, 'ECONNREFUSED');
	assert.equal(error.httpCode, 'ECONNREFUSED');
});

test('a 401 is answered once with ignoreHttpStatusErrors and re-sent once without it', async (t) => {
	const server = await startServer((_req, res) => {
		res.statusCode = 401;
		res.end('no');
	});
	t.after(server.close);
	const ctx = contextFor(server.base);
	const url = `${server.base}/trade/odata/standard.odata/A`;

	const answered = (await send(ctx, clientOptions(url))) as { statusCode: number };
	assert.equal(answered.statusCode, 401);
	assert.equal(server.seen.length, 1);

	const error = await rejection(send(ctx, clientOptions(url, { ignoreHttpStatusErrors: false })));
	assert.equal(error.httpCode, '401');
	assert.equal(server.seen.length, 3);
});

test('getNodeParameter reads dotted paths, item values and locators, and throws when missing', () => {
	const ctx = createExecuteContext({
		nodeType: 'oneCTool',
		parameters: {
			resource: 'record',
			options: { limit: 5 },
			entitySet: { __rl: true, mode: 'list', value: 'Catalog_A' },
		},
		rawParameters: { entitySet: "={{ $fromAI('set') }}" },
		itemParameters: [{}, { resource: 'register' }],
		items: [{ json: {} }, { json: {} }],
	});

	assert.equal(ctx.getNodeParameter('options.limit', 0), 5);
	assert.equal(ctx.getNodeParameter('resource', 1), 'register');
	assert.equal(
		ctx.getNodeParameter('entitySet', 0, undefined, { extractValue: true }),
		'Catalog_A',
	);
	assert.equal(ctx.getNodeParameter('missing', 0, 'fallback'), 'fallback');
	assert.throws(() => ctx.getNodeParameter('missing', 0), /Could not get parameter "missing"/);
	assert.equal(ctx.getNode().type, '@polidataverse/n8n-nodes-1c.oneCTool');
	assert.deepEqual(ctx.getNode().parameters, { entitySet: "={{ $fromAI('set') }}" });
	assert.equal(ctx.isToolExecution(), false);
});

test('evaluateExpression is that of n8n: the input item, earlier nodes, and a second = is text', () => {
	const fn = createExecuteContext({
		items: [{ json: { lines: [{ sku: 'A' }, { sku: 'B' }] } }],
		nodeOutputs: { Webhook: [{ json: { lines: [{ sku: 'X' }] } }] },
	});
	const cases: Array<[string, unknown]> = [
		['{{ $json.lines[1].sku }}', 'B'],
		['{{ $input.first().json.lines.length }}', 2],
		["{{ $('Webhook').item.json.lines[0].sku }}", 'X'],
		['={{ $json.lines.length }}', '=2'],
	];
	for (const [text, value] of cases) assert.equal(fn.evaluateExpression(text, 0), value, text);
});

test('the poll context keeps static data across polls and can freeze the clock', () => {
	const staticData = {};
	const first = createPollContext({ staticData, now: '2026-03-29T00:30:00Z', mode: 'manual' });
	first.getWorkflowStaticData('node').seen = 1;
	assert.equal(new Date().toISOString(), '2026-03-29T00:30:00.000Z');
	assert.equal(first.getMode(), 'manual');
	assert.equal(first.getTimezone(), 'Europe/Chisinau');
	assert.equal('getExecutionCancelSignal' in first, false);

	const second = createPollContext({ staticData });
	assert.equal(second.getWorkflowStaticData('node').seen, 1);
	assert.equal(second.getMode(), 'trigger');
	assert.notEqual(new Date().toISOString(), '2026-03-29T00:30:00.000Z');
});
