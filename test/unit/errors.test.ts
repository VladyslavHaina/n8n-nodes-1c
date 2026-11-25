import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { inspect } from 'node:util';
import type { IHttpRequestOptions, INode, JsonObject } from 'n8n-workflow';
import { ExpressionError, NodeApiError, NodeOperationError } from 'n8n-workflow';
import { normalizeCredentials } from '../../nodes/shared/credentials';
import { odataRequest } from '../../nodes/shared/odata/client';
import {
	MESSAGES,
	OneCError,
	mapHttpError,
	mapNetworkError,
	oneCError,
	parseODataError,
	toNodeError,
	toToolResult,
} from '../../nodes/shared/odata/errors';
import type { ClientContext, OneCErrorCode, RequestKind } from '../../nodes/shared/types';
import { createExecuteContext } from '../helpers/fake-context';

const NODE: INode = {
	id: 'node-1',
	name: '1C',
	type: '@polidataverse/n8n-nodes-1c.oneC',
	typeVersion: 1,
	position: [0, 0],
	parameters: {},
};
const fn = { getNode: () => NODE };

function odataBody(code: string | number, value = 'Текст ошибки 1С'): string {
	return JSON.stringify({ 'odata.error': { code, message: { lang: 'ru', value } } });
}

test('parseODataError reads the JSON and XML error bodies of 1C', () => {
	assert.deepEqual(parseODataError(odataBody('9', 'Объект не найден')), {
		oneCCode: '9',
		oneCMessage: 'Объект не найден',
		isOData: true,
	});
	assert.deepEqual(parseODataError('{"odata.error":{"code":14,"message":"Syntax error"}}'), {
		oneCCode: '14',
		oneCMessage: 'Syntax error',
		isOData: true,
	});
	const xml =
		'<?xml version="1.0" encoding="utf-8"?><m:error xmlns:m="http://schemas.microsoft.com/ado/2007/08/dataservices/metadata">' +
		'<m:code>6</m:code><m:message xml:lang="ru-RU">Поле &quot;Цена&quot; &lt;нет&gt; &amp; всё</m:message></m:error>';
	assert.deepEqual(parseODataError(xml), {
		oneCCode: '6',
		oneCMessage: 'Поле "Цена" <нет> & всё',
		isOData: true,
	});
	for (const text of [
		undefined,
		'',
		'<html><body>Not Found</body></html>',
		'Not Found',
		'{"error":"x"}',
	]) {
		assert.deepEqual(parseODataError(text), { isOData: false }, String(text));
	}
});

test('parseODataError reads 1 MB of unclosed <code and <message tags in well under a second', () => {
	const text = '<error>' + '<code<message'.repeat(80_000);
	const started = process.hrtime.bigint();
	const parsed = parseODataError(text);
	const ms = Number(process.hrtime.bigint() - started) / 1e6;
	assert.ok(ms < 1000, `a ${text.length}-character body took ${ms} ms`);
	assert.deepEqual(parsed, { oneCCode: undefined, oneCMessage: undefined, isOData: true });
});

test('oneCMessage is sanitised: control characters out, whitespace collapsed, at most 300 characters', () => {
	const messy = parseODataError(odataBody(-1, ' a\u0000b\r\n\t  c\u0007' + 'x'.repeat(400)));
	assert.equal(messy.oneCCode, '-1');
	assert.equal(messy.oneCMessage?.length, 300);
	assert.ok(messy.oneCMessage?.startsWith('a b c x'));

	const cut = parseODataError(odataBody(-1, 'x'.repeat(299) + '\u{1F600}tail'));
	assert.equal(cut.oneCMessage, 'x'.repeat(299), 'no half surrogate pair is left at the cut');
});

test('mapHttpError follows the 4.3 table row by row', () => {
	const cf = 'https://team.cloudflareaccess.com/cdn-cgi/access/login/1c.example.md?kid=1';
	const rows: Array<
		[number, string | undefined, OneCErrorCode, boolean, Record<string, string>?, RequestKind?]
	> = [
		[302, undefined, 'ACCESS_TOKEN_REJECTED', false, { location: cf }],
		[302, undefined, 'ACCESS_TOKEN_REJECTED', false, { location: '/cdn-cgi/access/login/x' }],
		[302, undefined, 'REDIRECT_BLOCKED', false, { location: 'https://other.example.md/trade' }],
		[301, undefined, 'REDIRECT_BLOCKED', false],
		[307, undefined, 'REDIRECT_BLOCKED', false],
		...['6', '8', '10', '11'].map((c): [number, string, OneCErrorCode, boolean] => [
			400,
			odataBody(c),
			'NAME_NOT_FOUND',
			false,
		]),
		[400, odataBody('14'), 'BAD_QUERY', false],
		...['1', '4', '5', '7', '16'].map((c): [number, string, OneCErrorCode, boolean] => [
			400,
			odataBody(c),
			'INVALID_VALUE',
			false,
		]),
		[400, odataBody('15'), 'ALREADY_EXISTS', false],
		...['0', '13', '17', '19', '21'].map((c): [number, string, OneCErrorCode, boolean] => [
			400,
			odataBody(c),
			'NOT_SUPPORTED',
			false,
		]),
		[400, odataBody('99'), 'BAD_QUERY', false],
		[400, '<html>Bad Request</html>', 'BAD_QUERY', false],
		[401, odataBody('20'), 'ACCESS_DENIED', false],
		[401, '', 'AUTH_FAILED', false],
		[403, '', 'ACCESS_DENIED', false],
		[404, odataBody('9'), 'NOT_FOUND', false],
		[404, odataBody('6'), 'NAME_NOT_FOUND', false],
		[404, odataBody('8'), 'NAME_NOT_FOUND', false],
		[404, '<html>Not Found</html>', 'NOT_PUBLISHED', false],
		[404, undefined, 'NOT_PUBLISHED', false],
		[405, '', 'NOT_SUPPORTED', false],
		[406, '', 'BUSY', true],
		[409, '', 'CONFLICT', false],
		[412, '', 'CONFLICT', false],
		[413, '', 'REQUEST_TOO_LARGE', false],
		[414, '', 'REQUEST_TOO_LARGE', false],
		[431, '', 'REQUEST_TOO_LARGE', false],
		[429, '', 'RATE_LIMITED', true],
		[500, odataBody('-1'), 'REFUSED_BY_1C', false],
		[500, odataBody('3'), 'SERVER_ERROR', false],
		[500, '', 'SERVER_ERROR', false],
		[501, '', 'NOT_SUPPORTED', false],
		[502, '', 'UNAVAILABLE', true],
		[503, '', 'UNAVAILABLE', true],
		[504, '', 'UNAVAILABLE', true, {}, 'data'],
		[504, '', 'UNAVAILABLE', false, {}, 'virtualTable'],
		[504, '', 'UNAVAILABLE', false, {}, 'metadata'],
	];
	for (const [status, body, code, retryable, headers, kind] of rows) {
		const label = `${status} ${body ?? ''} ${kind ?? ''}`;
		const error = mapHttpError(status, body, headers ?? {}, kind ?? 'data');
		assert.ok(error instanceof OneCError, label);
		assert.equal(error.code, code, label);
		assert.equal(error.retryable, retryable, label);
		assert.equal(error.httpStatus, status, label);
		assert.equal(error.message, MESSAGES[code], label);
	}

	const detailed = mapHttpError(400, odataBody('14', 'Ошибка синтаксиса'), {}, 'data');
	assert.equal(detailed.oneCCode, '14');
	assert.equal(detailed.oneCMessage, 'Ошибка синтаксиса');
	const service = mapHttpError(500, 'Ошибка в модуле\r\nстрока 5', {}, 'hs');
	assert.equal(
		service.oneCMessage,
		'Ошибка в модуле строка 5',
		'HTTP-service text kept as oneCMessage',
	);
});

function wrapped(code: string | undefined, message: string, name = 'Error'): NodeApiError {
	const original = Object.assign(new Error(message), code === undefined ? {} : { code });
	original.name = name;
	return new NodeApiError(NODE, original as unknown as JsonObject);
}

test('mapNetworkError reads the error n8n wraps in cause and follows the 4.3 table', () => {
	const rows: Array<[NodeApiError | Error, OneCErrorCode, boolean, RequestKind?]> = [
		[wrapped('ETIMEDOUT', 'connect ETIMEDOUT 10.0.0.1:443'), 'TIMEOUT', true],
		[wrapped('ETIMEDOUT', 'connect ETIMEDOUT 10.0.0.1:443'), 'TIMEOUT', false, 'virtualTable'],
		[wrapped('ETIMEDOUT', 'connect ETIMEDOUT 10.0.0.1:443'), 'TIMEOUT', false, 'metadata'],
		[wrapped('ESOCKETTIMEDOUT', 'socket hang'), 'TIMEOUT', true],
		[wrapped('ECONNABORTED', 'timeout of 60000ms exceeded'), 'TIMEOUT', true],
		[wrapped('ECONNABORTED', 'timeout of 180000ms exceeded'), 'TIMEOUT', false, 'virtualTable'],
		[wrapped('ECONNABORTED', 'aborted'), 'UNREACHABLE', false],
		[wrapped('ERR_CANCELED', 'canceled', 'CanceledError'), 'CANCELLED', false],
		[wrapped(undefined, 'blocked', 'SsrfBlockedIpError'), 'BLOCKED_BY_N8N', false],
		[wrapped(undefined, 'blocked', 'SsrfBlockedHostnameError'), 'BLOCKED_BY_N8N', false],
		...['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'ECONNRESET', 'EPIPE'].map(
			(code): [NodeApiError, OneCErrorCode, boolean] => [wrapped(code, code), 'UNREACHABLE', true],
		),
		...[
			'DEPTH_ZERO_SELF_SIGNED_CERT',
			'SELF_SIGNED_CERT_IN_CHAIN',
			'CERT_HAS_EXPIRED',
			'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
			'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
			'ERR_TLS_CERT_ALTNAME_INVALID',
		].map((code): [NodeApiError, OneCErrorCode, boolean] => [
			wrapped(code, code),
			'TLS_ERROR',
			false,
		]),
		[wrapped('ERR_RESPONSE_TOO_LARGE', 'Response body exceeded'), 'RESPONSE_TOO_LARGE', false],
		[wrapped('EHOSTUNREACH', 'connect EHOSTUNREACH'), 'UNREACHABLE', false],
		[wrapped(undefined, 'something else'), 'UNREACHABLE', false],
		[
			Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }),
			'UNREACHABLE',
			true,
		],
	];
	for (const [err, code, retryable, kind] of rows) {
		const label = `${String((err.cause as Error | undefined)?.message ?? err.message)} ${kind ?? ''}`;
		const error = mapNetworkError(err, kind ?? 'data');
		assert.equal(error.code, code, label);
		assert.equal(error.retryable, retryable, label);
		assert.equal(error.httpStatus, undefined, label);
	}
});

test('toNodeError: NodeApiError with httpCode for HTTP and network codes, NodeOperationError for ours', () => {
	const operation = ['INVALID_INPUT', 'CONFIGURATION', 'READ_ONLY', 'TOOL_REFUSED', 'INTERNAL'];
	for (const code of Object.keys(MESSAGES) as OneCErrorCode[]) {
		const error = toNodeError(fn, oneCError(code), 3, false);
		if (operation.includes(code)) {
			assert.ok(error instanceof NodeOperationError, code);
		} else {
			assert.ok(error instanceof NodeApiError, code);
			assert.equal(error.httpCode, code, code);
		}
		assert.equal(error.message, MESSAGES[code], `${code}: n8n keeps our message`);
		assert.equal(error.context.itemIndex, 3);
	}
	const http401 = toNodeError(fn, oneCError('AUTH_FAILED', { httpStatus: 401 }), 0, false);
	assert.ok(http401 instanceof NodeApiError);
	assert.equal(http401.httpCode, '401');
	assert.equal(http401.message, MESSAGES.AUTH_FAILED);
});

test('1C code and text reach the description in normal mode only, never in tool mode', () => {
	const error = mapHttpError(400, odataBody('14', 'Синтаксическая ошибка в запросе'), {}, 'data');

	const normal = toNodeError(fn, error, 0, false);
	assert.match(normal.description ?? '', /14/);
	assert.match(normal.description ?? '', /Синтаксическая ошибка в запросе/);

	const tool = toNodeError(fn, error, 0, true);
	assert.equal(tool.description ?? undefined, undefined);
	assert.doesNotMatch(inspect(tool, { showHidden: true, depth: Infinity }), /Синтаксическая/);
	assert.deepEqual(toToolResult(error), { error: 'BAD_QUERY', message: MESSAGES.BAD_QUERY });
	assert.doesNotMatch(JSON.stringify(toToolResult(error)), /Синтаксическая|14/);
});

test('a tool result keeps the code but not the operator hints of connection errors', () => {
	const operator: OneCErrorCode[] = [
		'AUTH_FAILED',
		'ACCESS_TOKEN_REJECTED',
		'BLOCKED_BY_N8N',
		'TLS_ERROR',
		'NOT_PUBLISHED',
		'UNEXPECTED_HTML',
		'REDIRECT_BLOCKED',
		'UNREACHABLE',
	];
	for (const code of Object.keys(MESSAGES) as OneCErrorCode[]) {
		const message = operator.includes(code) ? MESSAGES.UNAVAILABLE : MESSAGES[code];
		assert.deepEqual(toToolResult(oneCError(code)), { error: code, message }, code);
	}
	const access = mapHttpError(
		302,
		'',
		{ location: 'https://team.cloudflareaccess.com/cdn-cgi/access/login/x' },
		'data',
	);
	assert.deepEqual(toToolResult(access), {
		error: 'ACCESS_TOKEN_REJECTED',
		message: MESSAGES.UNAVAILABLE,
	});
});

test('other errors become INTERNAL; n8n operation errors pass unchanged', () => {
	const own = new NodeOperationError(NODE, 'Node "1C" does not have any credentials set');
	assert.equal(toNodeError(fn, own, 0, false), own);

	const bug = new TypeError("Cannot read properties of undefined (reading 'value')");
	const normal = toNodeError(fn, bug, 1, false);
	assert.ok(normal instanceof NodeOperationError);
	assert.equal(normal.message, MESSAGES.INTERNAL);
	assert.match(normal.description ?? '', /reading 'value'/);
	assert.equal(toNodeError(fn, bug, 1, true).description ?? undefined, undefined);
	assert.deepEqual(toToolResult(bug), { error: 'INTERNAL', message: MESSAGES.INTERNAL });
	assert.deepEqual(toToolResult(oneCError('TOOL_REFUSED')), {
		error: 'TOOL_REFUSED',
		message: MESSAGES.TOOL_REFUSED,
	});
});

test('an expression error passes unchanged, so n8n still names its parameter', () => {
	const expression = new ExpressionError('invalid syntax', { description: 'Check the expression' });
	// As n8n-core's getNodeParameter does before it rethrows.
	expression.context.parameter = 'entitySet';
	assert.equal(toNodeError(fn, expression, 0, false), expression);
	assert.equal(toNodeError(fn, expression, 0, true), expression);
});

const PASSWORD = 'Sëcret-pass-42';
const BASIC_VALUE = Buffer.from(`n8n:${PASSWORD}`, 'utf8').toString('base64');

async function startServer(handler: http.RequestListener) {
	const server = http.createServer(handler);
	await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
	const { port } = server.address() as AddressInfo;
	return {
		base: `http://127.0.0.1:${port}`,
		close: async () => {
			server.closeAllConnections();
			await new Promise((resolve) => server.close(resolve));
		},
	};
}

function dump(value: unknown): string {
	return inspect(value, { showHidden: true, depth: Infinity }) + JSON.stringify(value);
}

test(
	'no error, node error or tool result carries the password, Authorization or cookie',
	{ timeout: 10000 },
	async (t) => {
		const server = await startServer((req, res) => {
			if (req.url?.includes('Catalog_Auth')) {
				res.writeHead(401, {
					'Content-Type': 'application/json',
					'Set-Cookie': 'ibsession=SESSION-77',
				});
				res.end(odataBody('20', 'Нет прав'));
			} else if (req.url?.includes('Catalog_Fail')) {
				res.writeHead(500, { 'Set-Cookie': 'ibsession=SESSION-77' });
				res.end(odataBody('-1', 'Ошибка проведения'));
			} else if (req.url?.includes('Catalog_Drop')) {
				req.socket.destroy();
			}
			// Catalog_Hang never answers.
		});
		t.after(server.close);
		const raw = {
			baseUrl: `${server.base}/trade`,
			username: 'n8n',
			password: PASSWORD,
			access: 'readWrite',
		};
		const run = async (path: string, method: 'GET' | 'POST', abortAfterMs?: number) => {
			const controller = new AbortController();
			const ctxFn = createExecuteContext({
				credentials: { oneCODataApi: raw },
				abortSignal: controller.signal,
			});
			const ctx: ClientContext = { fn: ctxFn, creds: normalizeCredentials(raw), toolMode: false };
			if (abortAfterMs !== undefined) void delay(abortAfterMs).then(() => controller.abort());
			return await odataRequest(ctx, {
				method,
				path,
				kind: 'data',
				body: method === 'POST' ? {} : undefined,
			}).then(
				() => assert.fail('the request should fail'),
				(e: unknown) => e,
			);
		};

		const failures = [
			await run('Catalog_Auth', 'GET'),
			await run('Catalog_Fail', 'POST'),
			await run('Catalog_Drop', 'POST'),
			await run('Catalog_Hang', 'GET', 50),
		];
		assert.deepEqual(
			failures.map((e) => (e as OneCError).code),
			['ACCESS_DENIED', 'REFUSED_BY_1C', 'UNREACHABLE', 'CANCELLED'],
		);
		for (const error of failures) {
			const outputs = [
				error,
				toNodeError(fn, error, 0, false),
				toNodeError(fn, error, 0, true),
				toToolResult(error),
			];
			for (const output of outputs) {
				const text = dump(output);
				assert.ok(!text.includes(PASSWORD), 'no password');
				assert.ok(!text.includes(BASIC_VALUE), 'no Authorization value');
				assert.ok(!text.includes('SESSION-77'), 'no cookie');
			}
		}

		// The search itself works: the helper's own error does hold the Authorization value.
		const helperCtx = createExecuteContext({ credentials: { oneCODataApi: raw } });
		const options: IHttpRequestOptions = {
			url: `${server.base}/trade/odata/standard.odata/Catalog_Drop`,
		};
		const helperError = await helperCtx.helpers.httpRequestWithAuthentication
			.call(helperCtx, 'oneCODataApi', options)
			.then(
				() => assert.fail('the request should fail'),
				(e: unknown) => e,
			);
		assert.ok(dump(helperError).includes(BASIC_VALUE));
	},
);
