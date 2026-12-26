import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import type { IExecuteFunctions, IHttpRequestOptions } from 'n8n-workflow';
import {
	BUSY_FIRST_DELAY_MS,
	LOCKED_DELAYS_MS,
	HS_MAX_RESPONSE_BYTES,
	MAX_BYTES_DATA,
	MAX_BYTES_METADATA,
	MAX_BYTES_TOOL,
	RETRY_AFTER_MAX_MS,
	RETRY_DELAYS_MS,
	RETRY_MAX_ATTEMPTS,
	TIMEOUT_DATA_MS,
	TIMEOUT_METADATA_MS,
	TIMEOUT_TOOL_MS,
	TIMEOUT_VIRTUAL_MS,
	TOOL_RETRY_MAX_ATTEMPTS,
} from '../../nodes/shared/constants';
import { normalizeCredentials } from '../../nodes/shared/credentials';
import { hsRequest, odataRequest, retryAfterMs } from '../../nodes/shared/odata/client';
import { MESSAGES, OneCError, toToolResult } from '../../nodes/shared/odata/errors';
import type { ClientContext } from '../../nodes/shared/types';
import type { FakeExecuteContext } from '../helpers/fake-context.cjs';
import { createExecuteContext } from '../helpers/fake-context.cjs';

const PASSWORD = 'pässwörd';
const ROOT = '/trade/odata/standard.odata/';

interface Seen {
	method: string;
	url: string;
	headers: http.IncomingHttpHeaders;
	body: string;
}

type Handler = (req: http.IncomingMessage, res: http.ServerResponse) => void;

function listen(server: http.Server | https.Server, scheme: string, seen: Seen[]) {
	return new Promise<{ base: string; seen: Seen[]; close: () => Promise<void> }>((resolve) => {
		server.listen(0, '127.0.0.1', () => {
			const { port } = server.address() as AddressInfo;
			resolve({
				base: `${scheme}://127.0.0.1:${port}`,
				seen,
				close: async () => {
					server.closeAllConnections();
					await new Promise((done) => server.close(done));
				},
			});
		});
	});
}

function recording(handler: Handler, seen: Seen[]): Handler {
	return (req, res) => {
		const chunks: Buffer[] = [];
		req.on('data', (chunk: Buffer) => chunks.push(chunk));
		req.on('end', () => {
			seen.push({
				method: req.method ?? '',
				url: req.url ?? '',
				headers: req.headers,
				body: Buffer.concat(chunks).toString('utf8'),
			});
			handler(req, res);
		});
	};
}

async function startServer(handler: Handler) {
	const seen: Seen[] = [];
	return await listen(http.createServer(recording(handler, seen)), 'http', seen);
}

function reply(
	res: http.ServerResponse,
	status: number,
	body: string | Buffer,
	headers: http.OutgoingHttpHeaders = {},
) {
	res.writeHead(status, { 'Content-Type': 'application/json;charset=utf-8', ...headers });
	res.end(body);
}

function clientFor(base: string, opts: { toolMode?: boolean; abortSignal?: AbortSignal } = {}) {
	const raw = {
		baseUrl: `${base}/trade`,
		username: 'n8n',
		password: PASSWORD,
		access: 'readWrite',
	};
	const fn = createExecuteContext({
		credentials: { oneCODataApi: raw },
		abortSignal: opts.abortSignal,
	});
	const ctx: ClientContext = {
		fn,
		creds: normalizeCredentials(raw),
		toolMode: opts.toolMode ?? false,
	};
	return { fn, ctx };
}

async function failure(promise: Promise<unknown>): Promise<OneCError> {
	const error = await promise.then(
		() => assert.fail('the request should fail'),
		(e: unknown) => e,
	);
	assert.ok(error instanceof OneCError, `expected a OneCError, got ${String(error)}`);
	return error;
}

// Shrinks the socket timeout the fake helper applies, and records what the client asked for.
function shortTimeout(fn: FakeExecuteContext, ms: number): Array<number | undefined> {
	const asked: Array<number | undefined> = [];
	const original = fn.helpers.httpRequestWithAuthentication;
	fn.helpers.httpRequestWithAuthentication = async function (
		this: IExecuteFunctions,
		name: string,
		options: IHttpRequestOptions,
	) {
		asked.push(options.timeout);
		return await original.call(this, name, { ...options, timeout: ms });
	} as typeof original;
	return asked;
}

// Stands in for AbortSignal.timeout, so a test fires the last tool deadline instead of waiting for it.
function toolDeadlines(t: TestContext): { asked: number[]; fire: () => void } {
	const asked: number[] = [];
	const made: AbortController[] = [];
	t.mock.method(AbortSignal, 'timeout', (ms: number) => {
		asked.push(ms);
		made.push(new AbortController());
		return made[made.length - 1].signal;
	});
	const fire = () => made[made.length - 1]?.abort(new DOMException('Timed out', 'TimeoutError'));
	return { asked, fire };
}

function outcome(promise: Promise<unknown>, waitMs: number): Promise<string> {
	return Promise.race([
		promise.then(
			() => 'answered',
			(error: unknown) => (error as OneCError).code,
		),
		delay(waitMs).then(() => 'still waiting'),
	]);
}

test('a GET sends $format=json, Accept JSON and %20-encoded values with the 4.1 options', async (t) => {
	const server = await startServer((_req, res) => reply(res, 200, '{"value":[{"Code":"001"}]}'));
	t.after(server.close);
	const { fn, ctx } = clientFor(server.base);

	const res = await odataRequest(ctx, {
		method: 'GET',
		path: 'Catalog_%D0%A2%D0%BE%D0%B2%D0%B0%D1%80%D1%8B',
		query: [
			['$filter', "Description eq 'a b+c'"],
			['$top', '5'],
		],
		kind: 'data',
	});
	assert.deepEqual(res.json, { value: [{ Code: '001' }] });
	assert.equal(res.status, 200);

	const sent = server.seen[0];
	assert.equal(
		sent.url,
		`${ROOT}Catalog_%D0%A2%D0%BE%D0%B2%D0%B0%D1%80%D1%8B?$filter=Description%20eq%20%27a%20b%2Bc%27&$top=5&$format=json`,
	);
	assert.ok(!sent.url.includes('+'), 'a space is never sent as +');
	assert.equal(sent.headers.accept, 'application/json');
	assert.equal(sent.headers['content-type'], undefined);
	assert.equal(sent.body, '');

	const options = fn.requests[0].options;
	assert.equal(options.encoding, 'arraybuffer');
	assert.equal(options.returnFullResponse, true);
	assert.equal(options.ignoreHttpStatusErrors, true);
	assert.equal(options.disableFollowRedirect, true);
	assert.equal(options.json, false);
	assert.equal(options.qs, undefined);
	assert.equal(options.timeout, TIMEOUT_DATA_MS);
	assert.equal(options.maxResponseBodyBytes, MAX_BYTES_DATA);
});

test('POST and PATCH send UTF-8 JSON with Content-Type, and If-Match when given', async (t) => {
	const server = await startServer((_req, res) => reply(res, 200, '{"Ref_Key":"k"}'));
	t.after(server.close);
	const { ctx } = clientFor(server.base);

	await odataRequest(ctx, {
		method: 'POST',
		path: 'Catalog_A',
		body: { Description: 'Mașină' },
		kind: 'data',
	});
	await odataRequest(ctx, {
		method: 'PATCH',
		path: "Catalog_A(guid'0f8fad5b-d9cb-469f-a165-70867728950e')",
		body: { Description: 'Склад' },
		ifMatch: 'W/"AAAAAAAAAAE="',
		kind: 'data',
	});
	const [post, patch] = server.seen;
	assert.equal(post.method, 'POST');
	assert.equal(post.headers['content-type'], 'application/json; charset=utf-8');
	assert.equal(post.body, '{"Description":"Mașină"}');
	assert.equal(post.headers['if-match'], undefined);
	assert.equal(patch.method, 'PATCH');
	assert.equal(patch.body, '{"Description":"Склад"}');
	assert.equal(patch.headers['if-match'], 'W/"AAAAAAAAAAE="');
});

test('$metadata goes with Accept XML and no $format, and loads over 4 MiB in tool mode', async (t) => {
	const edmx = '<?xml version="1.0"?><edmx:Edmx>' + ' '.repeat(5 * 1024 * 1024) + '</edmx:Edmx>';
	const server = await startServer((_req, res) =>
		reply(res, 200, edmx, { 'Content-Type': 'application/xml;charset=utf-8' }),
	);
	t.after(server.close);
	const { fn, ctx } = clientFor(server.base, { toolMode: true });

	const res = await odataRequest(ctx, { method: 'GET', path: '$metadata', kind: 'metadata' });
	assert.equal(res.text, edmx);
	assert.equal(res.json, undefined);
	assert.equal(server.seen[0].url, `${ROOT}$metadata`);
	assert.equal(server.seen[0].headers.accept, 'application/xml');
	assert.equal(fn.requests[0].options.timeout, TIMEOUT_METADATA_MS);
	assert.equal(fn.requests[0].options.maxResponseBodyBytes, MAX_BYTES_METADATA);

	await odataRequest(ctx, { method: 'GET', path: 'Catalog_A', kind: 'data' }).catch(
		() => undefined,
	);
	await odataRequest(ctx, { method: 'GET', path: 'Catalog_A/Balance', kind: 'virtualTable' }).catch(
		() => undefined,
	);
	for (const request of fn.requests.slice(1)) {
		assert.equal(request.options.timeout, TIMEOUT_TOOL_MS);
		assert.equal(request.options.maxResponseBodyBytes, MAX_BYTES_TOOL);
	}
});

test(
	'a GET is retried on 503, 406 and 429, after Retry-After seconds when given',
	{ timeout: 15000 },
	async (t) => {
		const counts = new Map<string, number>();
		const server = await startServer((req, res) => {
			const path = (req.url ?? '').split('?')[0];
			const count = (counts.get(path) ?? 0) + 1;
			counts.set(path, count);
			const [, status, wait] = /Catalog_(\d+)_(\w+)/.exec(path) ?? [];
			if (count > 1) return reply(res, 200, '{"value":[]}');
			reply(res, Number(status), '', wait === 'none' ? {} : { 'Retry-After': wait });
		});
		t.after(server.close);
		const { ctx } = clientFor(server.base);

		for (const status of [503, 406, 429]) {
			const started = Date.now();
			const res = await odataRequest(ctx, {
				method: 'GET',
				path: `Catalog_${status}_0`,
				kind: 'data',
			});
			assert.deepEqual(res.json, { value: [] });
			assert.equal(counts.get(`${ROOT}Catalog_${status}_0`), 2, `${status} retried once`);
			assert.ok(
				Date.now() - started < RETRY_DELAYS_MS[0] - 100,
				'Retry-After: 0 replaces the default wait',
			);
		}
		// Each wait is up to twice its delay, so that two refused requests do not come back together.
		t.mock.method(Math, 'random', () => 0.5);
		const started = Date.now();
		await odataRequest(ctx, { method: 'GET', path: 'Catalog_503_none', kind: 'data' });
		assert.ok(
			Date.now() - started >= RETRY_DELAYS_MS[0] * 1.5 - 20,
			'without Retry-After the first delay applies, with its random part',
		);
	},
);

test('Retry-After seconds are capped at RETRY_AFTER_MAX_MS', () => {
	assert.equal(retryAfterMs('2'), 2000);
	assert.equal(retryAfterMs('3600'), RETRY_AFTER_MAX_MS);
});

test(
	'a GET gives up after the attempt limit, which is lower in tool mode',
	{ timeout: 10000 },
	async (t) => {
		const server = await startServer((_req, res) => reply(res, 503, '', { 'Retry-After': '0' }));
		t.after(server.close);

		const normal = await failure(
			odataRequest(clientFor(server.base).ctx, { method: 'GET', path: 'Catalog_A', kind: 'data' }),
		);
		assert.equal(normal.code, 'UNAVAILABLE');
		assert.equal(server.seen.length, RETRY_MAX_ATTEMPTS);

		const tool = clientFor(server.base, { toolMode: true }).ctx;
		await failure(odataRequest(tool, { method: 'GET', path: 'Catalog_A', kind: 'data' }));
		assert.equal(server.seen.length, RETRY_MAX_ATTEMPTS + TOOL_RETRY_MAX_ATTEMPTS);
	},
);

test('a read that breaks inside the answer is repeated', { timeout: 10000 }, async (t) => {
	t.mock.method(Math, 'random', () => 0);
	const server = await startServer((_req, res) => {
		if (server.seen.length > 1) return reply(res, 200, '{"value":[]}');
		res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': 1000 });
		res.write('{"value":[');
		setTimeout(() => res.destroy(), 50);
	});
	t.after(server.close);
	const read = { method: 'GET', path: 'Catalog_A', kind: 'data' } as const;
	assert.deepEqual((await odataRequest(clientFor(server.base).ctx, read)).json, { value: [] });
	assert.equal(server.seen.length, 2);
});

test('a busy 1C gets one early repeat more, also as an AI tool', { timeout: 10000 }, async (t) => {
	const times: number[] = [];
	const server = await startServer((_req, res) => {
		times.push(Date.now());
		if (times.length < 3) return reply(res, 406, '');
		reply(res, 200, '{"value":[]}');
	});
	t.after(server.close);
	const random = t.mock.method(Math, 'random', () => 0);
	const tool = clientFor(server.base, { toolMode: true }).ctx;
	const res = await odataRequest(tool, { method: 'GET', path: 'Catalog_A', kind: 'data' });
	assert.deepEqual(res.json, { value: [] });
	assert.ok(times[1] - times[0] < RETRY_DELAYS_MS[0] / 2, 'the first repeat comes early');
	assert.ok(times[2] - times[1] >= RETRY_DELAYS_MS[0] - 20, 'the next one after the usual wait');

	// A normal read gets the early repeat too, and that wait has its random part. One refusal is left to come.
	random.mock.mockImplementation(() => 1);
	times.length = 1;
	await odataRequest(clientFor(server.base).ctx, {
		method: 'GET',
		path: 'Catalog_A',
		kind: 'data',
	});
	const early = times[2] - times[1];
	assert.ok(early >= BUSY_FIRST_DELAY_MS * 2 - 20, 'the early repeat has a random part');
	assert.ok(early < RETRY_DELAYS_MS[0] / 2, 'a normal read is repeated early too');
});

test('a 1C that stays busy gets one request more than the attempt limit, also as an AI tool', async (t) => {
	const server = await startServer((_req, res) => reply(res, 406, '', { 'Retry-After': '0' }));
	t.after(server.close);
	const read = { method: 'GET', path: 'Catalog_A', kind: 'data' } as const;

	await failure(odataRequest(clientFor(server.base).ctx, read));
	assert.equal(server.seen.length, RETRY_MAX_ATTEMPTS + 1);
	await failure(odataRequest(clientFor(server.base, { toolMode: true }).ctx, read));
	assert.equal(server.seen.length, RETRY_MAX_ATTEMPTS + 1 + TOOL_RETRY_MAX_ATTEMPTS + 1);
});

test('POST and PATCH are never retried', async (t) => {
	const server = await startServer((_req, res) => reply(res, 503, '', { 'Retry-After': '0' }));
	t.after(server.close);
	const { ctx } = clientFor(server.base);

	for (const method of ['POST', 'PATCH'] as const) {
		const error = await failure(
			odataRequest(ctx, { method, path: 'Catalog_A', body: {}, kind: 'data' }),
		);
		assert.equal(error.code, 'UNAVAILABLE');
		assert.equal(error.retryable, true);
	}
	assert.equal(server.seen.length, 2);
});

test('a write that 1C took back because of a deadlock is sent again, up to three times', async (t) => {
	const value = 'Конфликт блокировок при выполнении транзакции:\nERROR: deadlock detected';
	const deadlock = JSON.stringify({ 'odata.error': { code: '-1', message: { value } } });
	let left = 2;
	const server = await startServer((_req, res) =>
		left-- > 0 ? reply(res, 500, deadlock, { 'Retry-After': '0' }) : reply(res, 200, '{}'),
	);
	t.after(server.close);
	const { ctx } = clientFor(server.base);
	const write = { method: 'PATCH', path: 'Catalog_A', body: {}, kind: 'data' } as const;

	await odataRequest(ctx, write);
	assert.equal(server.seen.length, 3);
	left = 9;
	const error = await failure(odataRequest(ctx, write));
	assert.equal(error.code, 'CONFLICT');
	assert.equal(server.seen.length, 3 + 1 + LOCKED_DELAYS_MS.length);
});

test('POST and PATCH are not repeated when 1C is busy either', async (t) => {
	const server = await startServer((_req, res) => reply(res, 406, '', { 'Retry-After': '0' }));
	t.after(server.close);
	const { ctx } = clientFor(server.base);

	for (const method of ['POST', 'PATCH'] as const) {
		const error = await failure(
			odataRequest(ctx, { method, path: 'Catalog_A', body: {}, kind: 'data' }),
		);
		assert.equal(error.code, 'BUSY');
	}
	assert.equal(server.seen.length, 2);
});

test('an HTTP service request is never retried, not even a GET', async (t) => {
	const server = await startServer((req, res) => {
		if (req.url?.includes('reset')) req.socket.destroy();
		else reply(res, 504, '', { 'Retry-After': '0' });
	});
	t.after(server.close);
	const { ctx } = clientFor(server.base);

	const timedOut = await failure(hsRequest(ctx, { method: 'GET', path: 'shop/makeInvoice' }));
	assert.equal(timedOut.code, 'UNAVAILABLE');
	const reset = await failure(hsRequest(ctx, { method: 'GET', path: 'shop/reset' }));
	assert.equal(reset.code, 'UNREACHABLE');
	assert.equal(server.seen.length, 2);
});

test('a 401 yields AUTH_FAILED after exactly one request', async (t) => {
	const server = await startServer((_req, res) =>
		reply(res, 401, '', { 'WWW-Authenticate': 'Basic realm="1C:Enterprise 8.3"' }),
	);
	t.after(server.close);
	const { fn, ctx } = clientFor(server.base);

	const error = await failure(
		odataRequest(ctx, { method: 'GET', path: 'Catalog_A', kind: 'data' }),
	);
	assert.equal(error.code, 'AUTH_FAILED');
	assert.equal(error.httpStatus, 401);
	assert.equal(server.seen.length, 1);
	assert.equal(fn.requests.length, 1);
});

test('a 302 is not followed and the other origin gets no request', async (t) => {
	const other = await startServer((_req, res) => reply(res, 200, '{}'));
	t.after(other.close);
	const server = await startServer((_req, res) => {
		res.writeHead(302, { Location: `${other.base}${ROOT}Catalog_A` });
		res.end();
	});
	t.after(server.close);
	const { ctx } = clientFor(server.base);

	const error = await failure(
		odataRequest(ctx, { method: 'GET', path: 'Catalog_A', kind: 'data' }),
	);
	assert.equal(error.code, 'REDIRECT_BLOCKED');
	assert.equal(error.httpStatus, 302);
	assert.equal(server.seen.length, 1);
	assert.equal(other.seen.length, 0, 'nothing, so no Authorization, reached the other origin');
});

test('a redirect to Cloudflare Access is ACCESS_TOKEN_REJECTED', async (t) => {
	const server = await startServer((_req, res) => {
		res.writeHead(302, {
			Location: 'https://team.cloudflareaccess.com/cdn-cgi/access/login/1c.example.md?kid=abc',
		});
		res.end();
	});
	t.after(server.close);

	const error = await failure(
		odataRequest(clientFor(server.base).ctx, { method: 'GET', path: 'Catalog_A', kind: 'data' }),
	);
	assert.equal(error.code, 'ACCESS_TOKEN_REJECTED');
	assert.equal(error.message, MESSAGES.ACCESS_TOKEN_REJECTED);
	assert.equal(server.seen.length, 1);
});

test('a virtual-table TIMEOUT is not retried', { timeout: 10000 }, async (t) => {
	const server = await startServer(() => undefined);
	t.after(server.close);
	const { fn, ctx } = clientFor(server.base);
	const asked = shortTimeout(fn, 100);

	const error = await failure(
		odataRequest(ctx, {
			method: 'GET',
			path: 'AccumulationRegister_A/Balance',
			kind: 'virtualTable',
		}),
	);
	assert.equal(error.code, 'TIMEOUT');
	assert.equal(error.retryable, false);
	assert.deepEqual(asked, [TIMEOUT_VIRTUAL_MS]);
	assert.equal(server.seen.length, 1);
});

test('the response byte cap gives RESPONSE_TOO_LARGE', { timeout: 10000 }, async (t) => {
	const server = await startServer((_req, res) =>
		reply(res, 200, Buffer.alloc(MAX_BYTES_TOOL + 1, 'a')),
	);
	t.after(server.close);
	const { fn, ctx } = clientFor(server.base, { toolMode: true });

	const error = await failure(
		odataRequest(ctx, { method: 'GET', path: 'Catalog_A', kind: 'data' }),
	);
	assert.equal(error.code, 'RESPONSE_TOO_LARGE');
	assert.equal(fn.requests.length, 1);
});

test('cancelling the execution gives CANCELLED', { timeout: 10000 }, async (t) => {
	const server = await startServer(() => undefined);
	t.after(server.close);
	const controller = new AbortController();
	const { ctx } = clientFor(server.base, { abortSignal: controller.signal });

	const pending = odataRequest(ctx, { method: 'GET', path: 'Catalog_A', kind: 'data' });
	await delay(50);
	controller.abort();
	assert.equal((await failure(pending)).code, 'CANCELLED');
	assert.equal(server.seen.length, 1);
});

test('an abort during the retry wait gives CANCELLED at once', { timeout: 10000 }, async (t) => {
	const server = await startServer((_req, res) => reply(res, 503, '', { 'Retry-After': '3600' }));
	t.after(server.close);
	const controller = new AbortController();
	const { ctx } = clientFor(server.base, { abortSignal: controller.signal });

	const started = Date.now();
	const pending = odataRequest(ctx, { method: 'GET', path: 'Catalog_A', kind: 'data' });
	await delay(100);
	controller.abort();
	assert.equal((await failure(pending)).code, 'CANCELLED');
	assert.ok(Date.now() - started < 2000);
	assert.equal(server.seen.length, 1);
});

test(
	'in tool mode a dripping answer ends at the deadline with TIMEOUT; a cancel still gives CANCELLED',
	{ timeout: 10000 },
	async (t) => {
		// Every byte comes well within the idle timeout, so only a deadline ends this answer.
		const server = await startServer((_req, res) => {
			res.writeHead(200, { 'Content-Type': 'application/json;charset=utf-8' });
			const drip = setInterval(() => res.write(' '), 20);
			res.on('close', () => clearInterval(drip));
		});
		t.after(server.close);
		const deadline = toolDeadlines(t);
		const controller = new AbortController();
		const { fn, ctx } = clientFor(server.base, { toolMode: true, abortSignal: controller.signal });
		shortTimeout(fn, 100);
		const get = () => odataRequest(ctx, { method: 'GET', path: 'Catalog_A', kind: 'data' });

		const dripping = get();
		assert.equal(
			await outcome(dripping, RETRY_DELAYS_MS[0] + 300),
			'still waiting',
			'the idle timeout never fires',
		);
		deadline.fire();
		assert.equal(await outcome(dripping, 1000), 'TIMEOUT');
		assert.deepEqual(deadline.asked, [TIMEOUT_TOOL_MS]);
		assert.equal(server.seen.length, 1);

		const cancelled = get();
		await delay(100);
		controller.abort();
		assert.equal(await outcome(cancelled, 1000), 'CANCELLED');
	},
);

test(
	"in tool mode the deadline also ends a retry wait, with 1C's last error",
	{ timeout: 10000 },
	async (t) => {
		const server = await startServer((_req, res) => reply(res, 503, '', { 'Retry-After': '10' }));
		t.after(server.close);
		const deadline = toolDeadlines(t);
		const { ctx } = clientFor(server.base, { toolMode: true });

		const pending = odataRequest(ctx, { method: 'GET', path: 'Catalog_A', kind: 'data' });
		assert.equal(await outcome(pending, 200), 'still waiting');
		deadline.fire();
		assert.equal(await outcome(pending, 1000), 'UNAVAILABLE');
		assert.equal(server.seen.length, 1, 'no attempt after the deadline');
	},
);

test('a refused connection gives UNREACHABLE', async () => {
	const server = await startServer(() => undefined);
	await server.close();

	const error = await failure(
		odataRequest(clientFor(server.base).ctx, {
			method: 'POST',
			path: 'Catalog_A',
			body: {},
			kind: 'data',
		}),
	);
	assert.equal(error.code, 'UNREACHABLE');
});

test('a certificate n8n does not trust gives TLS_ERROR', { timeout: 20000 }, async (t) => {
	const dir = mkdtempSync(join(tmpdir(), 'onec-tls-'));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const key = join(dir, 'key.pem');
	const cert = join(dir, 'cert.pem');
	const made = spawnSync(
		'openssl',
		['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes']
			.concat(['-keyout', key, '-out', cert, '-days', '1', '-subj', '/CN=127.0.0.1'])
			.concat(['-addext', 'subjectAltName=IP:127.0.0.1']),
		{ stdio: 'ignore' },
	);
	if (made.status !== 0) {
		t.skip('openssl is not available to make a test certificate');
		return;
	}
	const seen: Seen[] = [];
	const handler = recording((_req, res) => reply(res, 200, '{}'), seen);
	const tlsOptions = { key: readFileSync(key), cert: readFileSync(cert) };
	const server = await listen(https.createServer(tlsOptions, handler), 'https', seen);
	t.after(server.close);

	const error = await failure(
		odataRequest(clientFor(server.base).ctx, { method: 'GET', path: 'Catalog_A', kind: 'data' }),
	);
	assert.equal(error.code, 'TLS_ERROR');
	assert.equal(seen.length, 0);
});

test('a 2xx HTML page is UNEXPECTED_HTML; after a write the outcome is unknown', async (t) => {
	const server = await startServer((req, res) => {
		const page = req.url?.includes('Catalog_Lower')
			? '<html><body>login</body></html>'
			: '<!DOCTYPE html><html></html>';
		reply(res, 200, page, { 'Content-Type': 'text/html' });
	});
	t.after(server.close);
	const { ctx } = clientFor(server.base);

	for (const path of ['Catalog_A', 'Catalog_Lower']) {
		const read = await failure(odataRequest(ctx, { method: 'GET', path, kind: 'data' }));
		assert.equal(read.code, 'UNEXPECTED_HTML');
		assert.equal(read.message, MESSAGES.UNEXPECTED_HTML);
	}
	const write = await failure(
		odataRequest(ctx, { method: 'POST', path: 'Catalog_A', body: {}, kind: 'data' }),
	);
	assert.equal(write.code, 'UNEXPECTED_HTML');
	assert.match(write.message, /not known whether the change was saved/);
});

test('JSON with a BOM, or under a windows-1251 header, is read as UTF-8', async (t) => {
	const server = await startServer((req, res) => {
		if (req.url?.includes('Catalog_Bom')) {
			return reply(res, 200, Buffer.from('﻿{"Description":"Mașină"}', 'utf8'));
		}
		reply(res, 200, Buffer.from('{"Description":"Склад №1"}', 'utf8'), {
			'Content-Type': 'application/json; charset=windows-1251',
		});
	});
	t.after(server.close);
	const { ctx } = clientFor(server.base);

	const bom = await odataRequest(ctx, { method: 'GET', path: 'Catalog_Bom', kind: 'data' });
	assert.deepEqual(bom.json, { Description: 'Mașină' });
	const cp1251 = await odataRequest(ctx, { method: 'GET', path: 'Catalog_Cp', kind: 'data' });
	assert.deepEqual(cp1251.json, { Description: 'Склад №1' });
});

test('__proto__, constructor and prototype keys from 1C JSON are dropped', async (t) => {
	const body =
		'{"__proto__":{"polluted":true},"constructor":{"x":1},"prototype":2,' +
		'"value":[{"Ref_Key":"1","__proto__":{"polluted":true},"nested":{"constructor":3,"a":1}}]}';
	const server = await startServer((_req, res) => reply(res, 200, body));
	t.after(server.close);

	const res = await odataRequest(clientFor(server.base).ctx, {
		method: 'GET',
		path: 'Catalog_A',
		kind: 'data',
	});
	assert.deepEqual(res.json, { value: [{ Ref_Key: '1', nested: { a: 1 } }] });
	assert.deepEqual(Object.keys(res.json as object), ['value']);
	assert.equal(({} as Record<string, unknown>).polluted, undefined);
});

test('a query over IIS maxQueryString answered by a plain 404 page is REQUEST_TOO_LARGE', async (t) => {
	const server = await startServer((_req, res) =>
		reply(res, 404, '<html><body>404 - File or directory not found.</body></html>', {
			'Content-Type': 'text/html',
		}),
	);
	t.after(server.close);
	// The query string is the filter value plus 21 bytes: $filter=, & and $format=json.
	const get = (ctx: ClientContext, bytes: number) =>
		odataRequest(ctx, {
			method: 'GET',
			path: 'Catalog_A',
			query: [['$filter', 'a'.repeat(bytes - 21)]],
			kind: 'data',
		});

	const fits = await failure(get(clientFor(server.base).ctx, 2048));
	assert.equal(server.seen[0].url.split('?')[1].length, 2048);
	assert.equal(fits.code, 'NOT_PUBLISHED');

	const normal = await failure(get(clientFor(server.base).ctx, 2049));
	assert.equal(normal.code, 'REQUEST_TOO_LARGE');
	assert.equal(normal.httpStatus, 404);
	assert.match(normal.message, /IIS accepts by default \(maxQueryString, 2048 bytes\)/);

	const tool = await failure(get(clientFor(server.base, { toolMode: true }).ctx, 2049));
	assert.deepEqual(toToolResult(tool), {
		error: 'REQUEST_TOO_LARGE',
		message: 'The search is too long. Search again with fewer words.',
	});
});

test("Apache's 414 for a long request line tells an AI agent to search with fewer words", async (t) => {
	const server = await startServer((_req, res) =>
		reply(res, 414, '<html><head><title>414 Request-URI Too Long</title></head></html>', {
			'Content-Type': 'text/html',
		}),
	);
	t.after(server.close);
	const get = (ctx: ClientContext) =>
		odataRequest(ctx, { method: 'GET', path: 'Catalog_A', kind: 'data' });
	const normal = await failure(get(clientFor(server.base).ctx));
	assert.deepEqual(
		[normal.code, normal.httpStatus, normal.message],
		['REQUEST_TOO_LARGE', 414, MESSAGES.REQUEST_TOO_LARGE],
	);
	const tool = await failure(get(clientFor(server.base, { toolMode: true }).ctx));
	assert.deepEqual(toToolResult(tool), {
		error: 'REQUEST_TOO_LARGE',
		message: 'The search is too long. Search again with fewer words.',
	});
});

test("a query over maxQueryString only once each ' is sent as %27 is REQUEST_TOO_LARGE", async (t) => {
	const server = await startServer((_req, res) =>
		reply(res, 404, '<html><body>404 - File or directory not found.</body></html>', {
			'Content-Type': 'text/html',
		}),
	);
	t.after(server.close);
	// $filter=, & and $format=json are 21 bytes, so the query is 2048 bytes until both ' become %27.
	const error = await failure(
		odataRequest(clientFor(server.base).ctx, {
			method: 'GET',
			path: 'Catalog_A',
			query: [['$filter', `'${'a'.repeat(2048 - 21 - 2)}'`]],
			kind: 'data',
		}),
	);
	assert.equal(server.seen[0].url.split('?')[1].length, 2052);
	assert.equal(error.code, 'REQUEST_TOO_LARGE');
});

test('a long query that fails for another reason keeps its own error', async (t) => {
	const server = await startServer((_req, res) =>
		reply(res, 401, '', { 'WWW-Authenticate': 'Basic realm="1C:Enterprise 8.3"' }),
	);
	t.after(server.close);
	const error = await failure(
		odataRequest(clientFor(server.base).ctx, {
			method: 'GET',
			path: 'Catalog_A',
			query: [['$filter', 'a'.repeat(3000)]],
			kind: 'data',
		}),
	);
	assert.equal(error.code, 'AUTH_FAILED');
});

test('a malformed 2xx JSON body is BAD_RESPONSE', async (t) => {
	const server = await startServer((_req, res) => reply(res, 200, '{"value":[1,'));
	t.after(server.close);

	const error = await failure(
		odataRequest(clientFor(server.base).ctx, { method: 'GET', path: 'Catalog_A', kind: 'data' }),
	);
	assert.equal(error.code, 'BAD_RESPONSE');
});

test(
	'at most two requests per credential are in flight; errors and aborts free their slot',
	{ timeout: 15000 },
	async (t) => {
		let active = 0;
		let maxActive = 0;
		const server = await startServer((req, res) => {
			if (req.url?.includes('Catalog_Drop')) {
				req.socket.destroy();
				return;
			}
			active++;
			maxActive = Math.max(maxActive, active);
			let done = false;
			const finish = () => {
				if (!done) active--;
				done = true;
			};
			res.on('close', finish);
			setTimeout(
				() => {
					finish();
					reply(res, 200, '{"value":[]}');
				},
				req.url?.includes('Catalog_Hold') ? 1000 : 150,
			);
		});
		t.after(server.close);
		const { ctx } = clientFor(server.base);
		const slow = (context: ClientContext, path = 'Catalog_Slow') =>
			odataRequest(context, { method: 'GET', path, kind: 'data' });

		await Promise.all([1, 2, 3, 4, 5].map(() => slow(ctx)));
		assert.equal(maxActive, 2);

		const dropped = await Promise.allSettled(
			[1, 2, 3].map(() =>
				odataRequest(ctx, { method: 'POST', path: 'Catalog_Drop', body: {}, kind: 'data' }),
			),
		);
		for (const result of dropped) {
			assert.equal(
				result.status === 'rejected' && (result.reason as OneCError).code,
				'UNREACHABLE',
			);
		}

		const inFlight = new AbortController();
		const queued = new AbortController();
		const aborted = slow(
			clientFor(server.base, { abortSignal: inFlight.signal }).ctx,
			'Catalog_Hold',
		);
		const kept = slow(ctx, 'Catalog_Hold');
		const waiting = slow(
			clientFor(server.base, { abortSignal: queued.signal }).ctx,
			'Catalog_Hold',
		);
		// A fixed wait fails on a busy machine: wait until 1C holds both requests.
		for (let i = 0; i < 400 && active < 2; i++) await delay(5);
		queued.abort();
		assert.equal((await failure(waiting)).code, 'CANCELLED');
		assert.equal(active, 2, 'the queued request left the queue while both slots were busy');
		inFlight.abort();
		assert.equal((await failure(aborted)).code, 'CANCELLED');
		await kept;

		maxActive = 0;
		await Promise.all([1, 2, 3, 4].map(() => slow(ctx)));
		assert.equal(maxActive, 2, 'both slots are still there');
	},
);

test('requests waiting for a slot start in FIFO order', { timeout: 10000 }, async (t) => {
	const server = await startServer((req, res) => {
		const wait = req.url?.includes('Catalog_Long')
			? 300
			: req.url?.includes('Catalog_Short')
				? 100
				: 0;
		setTimeout(() => reply(res, 200, '{}'), wait);
	});
	t.after(server.close);
	const { ctx } = clientFor(server.base);
	const get = (path: string) => odataRequest(ctx, { method: 'GET', path, kind: 'data' });

	await Promise.all(
		['Catalog_Long', 'Catalog_Short', 'Catalog_A', 'Catalog_B', 'Catalog_C'].map(get),
	);
	const order = server.seen.map((s) => s.url.slice(ROOT.length).split('?')[0]);
	assert.deepEqual(order.slice(2), ['Catalog_A', 'Catalog_B', 'Catalog_C']);
});

test(
	'in tool mode a request that waits a tool timeout for a slot gets BUSY; a normal one waits on',
	{ timeout: 10000 },
	async (t) => {
		let hold = true;
		const held: http.ServerResponse[] = [];
		const server = await startServer((_req, res) => {
			if (hold) held.push(res);
			else reply(res, 200, '{}');
		});
		t.after(server.close);
		const deadline = toolDeadlines(t);
		const tool = clientFor(server.base, { toolMode: true }).ctx;
		const get = (ctx: ClientContext) =>
			odataRequest(ctx, { method: 'GET', path: 'Catalog_A', kind: 'data' });
		const inFlight = [get(tool), get(tool)];
		while (held.length < 2) await delay(10);

		const late = get(tool);
		const patient = get(clientFor(server.base).ctx);
		deadline.fire();
		assert.equal(await outcome(late, 200), 'BUSY');

		hold = false;
		for (const res of held) reply(res, 200, '{}');
		await Promise.all([...inFlight, patient]);
		assert.equal(server.seen.length, 3, 'the refused request never reached 1C');
	},
);

test('a GET or PATCH to an action URL is refused before anything is sent', async (t) => {
	const server = await startServer((_req, res) => reply(res, 200, ''));
	t.after(server.close);
	const { ctx } = clientFor(server.base);
	const key = "(guid'0f8fad5b-d9cb-469f-a165-70867728950e')";

	const paths = [
		`Document_A${key}/Post`,
		`Document_A${key}/Unpost()`,
		`BusinessProcess_A${key}/Start`,
		`Task_A${key}/ExecuteTask`,
		`Document_A${key}/%50ost`,
		`Document_A${key}/post/`,
	];
	for (const path of paths) {
		for (const method of ['GET', 'PATCH'] as const) {
			const error = await failure(odataRequest(ctx, { method, path, kind: 'action' }));
			assert.equal(error.code, 'INTERNAL', `${method} ${path}`);
		}
	}
	assert.equal(server.seen.length, 0);

	const posted = await odataRequest(ctx, {
		method: 'POST',
		path: `Document_A${key}/Post`,
		kind: 'action',
	});
	assert.equal(posted.text, '', 'an empty 2xx body comes back as empty text');
	assert.equal(server.seen.length, 1);
	assert.equal(server.seen[0].method, 'POST');
});

test('hsRequest: under /hs/, no $format, raw bytes back, errors keep the service text', async (t) => {
	const server = await startServer((req, res) => {
		if (req.url?.startsWith('/trade/hs/test/echo')) {
			return reply(res, 200, Buffer.from([0, 1, 2, 255]), {
				'Content-Type': 'application/octet-stream',
				'Set-Cookie': 'ibsession=abc',
			});
		}
		reply(res, 500, 'Ошибка в обработчике\r\n  строка 5', { 'Content-Type': 'text/plain' });
	});
	t.after(server.close);
	const { fn, ctx } = clientFor(server.base);

	const ok = await hsRequest(ctx, { method: 'GET', path: 'test/echo', query: [['name', 'a b']] });
	assert.equal(ok.status, 200);
	assert.deepEqual(ok.body, Buffer.from([0, 1, 2, 255]));
	assert.equal(ok.headers['content-type'], 'application/octet-stream');
	assert.equal(
		ok.headers['set-cookie'],
		undefined,
		'the 1C session cookie never leaves the client',
	);
	assert.equal(server.seen[0].url, '/trade/hs/test/echo?name=a%20b');
	assert.equal(fn.requests[0].options.timeout, TIMEOUT_DATA_MS);
	assert.equal(fn.requests[0].options.maxResponseBodyBytes, HS_MAX_RESPONSE_BYTES);

	const error = await failure(
		hsRequest(ctx, { method: 'POST', path: 'test/fail', body: { a: 1 } }),
	);
	assert.equal(error.code, 'SERVER_ERROR');
	assert.equal(error.oneCMessage, 'Ошибка в обработчике строка 5');
	assert.equal(server.seen[1].body, '{"a":1}');

	const refused = await failure(hsRequest(ctx, { method: 'TRACE', path: 'test/echo' }));
	assert.equal(refused.code, 'INTERNAL');
	assert.equal(server.seen.length, 2);
});

test(
	'a request refused with BUSY leaves the queue, so both slots are still there',
	{ timeout: 10000 },
	async (t) => {
		let hold = true;
		const held: http.ServerResponse[] = [];
		const server = await startServer((_req, res) => {
			if (hold) held.push(res);
			else reply(res, 200, '{}');
		});
		t.after(server.close);
		const deadline = toolDeadlines(t);
		const { ctx } = clientFor(server.base, { toolMode: true });
		const get = () => odataRequest(ctx, { method: 'GET', path: 'Catalog_A', kind: 'data' });
		const first = [get(), get()];
		while (held.length < 2) await delay(10);
		const late = get();
		deadline.fire();
		assert.equal(await outcome(late, 200), 'BUSY');

		for (const res of held.splice(0)) reply(res, 200, '{}');
		await Promise.all(first);
		const second = [get(), get()];
		for (let i = 0; i < 100 && held.length < 2; i++) await delay(10);
		const inFlight = held.length;
		hold = false;
		for (const res of held) reply(res, 200, '{}');
		await Promise.all(second);
		assert.equal(inFlight, 2, 'both slots are still there');
	},
);

test(
	'in tool mode a cancel that comes with the deadline gives CANCELLED, in a request and in a retry wait',
	{ timeout: 10000 },
	async (t) => {
		const server = await startServer((req, res) => {
			if (req.url?.startsWith(`${ROOT}Catalog_A`)) {
				res.writeHead(200, { 'Content-Type': 'application/json;charset=utf-8' });
				const drip = setInterval(() => res.write(' '), 20);
				res.on('close', () => clearInterval(drip));
			} else {
				reply(res, 503, '', { 'Retry-After': '10' });
			}
		});
		t.after(server.close);
		const deadline = toolDeadlines(t);
		for (const path of ['Catalog_A', 'Catalog_B']) {
			const controller = new AbortController();
			const { ctx } = clientFor(server.base, { toolMode: true, abortSignal: controller.signal });
			const pending = odataRequest(ctx, { method: 'GET', path, kind: 'data' });
			assert.equal(await outcome(pending, 200), 'still waiting', path);
			controller.abort();
			deadline.fire();
			assert.equal(await outcome(pending, 1000), 'CANCELLED', path);
		}
	},
);
