import { readFileSync } from 'node:fs';
import http from 'node:http';
import { join } from 'node:path';
import { llmMock, readBody } from '../mock/llm-server.cjs';
import { startMockOData } from '../mock/odata-server.cjs';

// Starts the mock 1C OData server over HTTPS on 18445 and the LLM mock on 18444 for test/e2e/run.sh.
// The LLM port also serves the Telegram Bot API at /bot<token>/<method>, and /_e2e/* so the script can read
// the request logs, reset them and make 1C drip.
// Usage: node .test-dist/test/e2e/mocks.js <cert dir with server.pem and server-key.pem>

// A Linux container reaches the host over the Docker bridge; Docker Desktop forwards to the host's loopback.
const HOST = process.platform === 'linux' ? '0.0.0.0' : '127.0.0.1';

async function main(): Promise<void> {
	const certs = process.argv[2];
	if (!certs) throw new Error('Usage: mocks.js <cert dir>');
	const odata = await startMockOData({
		https: {
			key: readFileSync(join(certs, 'server-key.pem')),
			cert: readFileSync(join(certs, 'server.pem')),
		},
		host: HOST,
		port: 18445,
	});
	const llm = llmMock();
	const telegram: Array<{ method: string; body: Record<string, unknown> }> = [];

	const bot = async (
		req: http.IncomingMessage,
		res: http.ServerResponse,
		url: URL,
	): Promise<void> => {
		const raw = await readBody(req);
		const body = (raw ? JSON.parse(raw) : {}) as Record<string, unknown>;
		const method = url.pathname.split('/').pop() ?? '';
		telegram.push({ method, body });
		const result =
			method === 'getWebhookInfo'
				? { url: '' }
				: method === 'sendMessage'
					? { message_id: telegram.length, chat: { id: body.chat_id }, text: body.text }
					: true;
		res.writeHead(200, { 'Content-Type': 'application/json' });
		res.end(JSON.stringify({ ok: true, result }));
	};

	const control = (req: http.IncomingMessage, res: http.ServerResponse, url: URL): void => {
		let value: unknown;
		if (req.method === 'POST' && url.pathname === '/_e2e/reset') {
			odata.log.length = 0;
			odata.state.sink.length = 0;
			llm.log.length = 0;
			telegram.length = 0;
			value = { reset: true };
		} else if (req.method === 'POST' && url.pathname === '/_e2e/drip') {
			odata.set({ dripMs: Number(url.searchParams.get('ms')) || undefined });
			value = { dripMs: odata.state.settings.dripMs ?? 0 };
		} else if (url.pathname === '/_e2e/odata-log') {
			value = odata.log;
		} else if (url.pathname === '/_e2e/llm-log') {
			value = llm.log;
		} else if (url.pathname === '/_e2e/telegram-log') {
			value = telegram;
		} else if (url.pathname === '/_e2e/sink') {
			value = odata.state.sink;
		} else if (url.pathname === '/_e2e/rows') {
			value = odata.state.rows.get(url.searchParams.get('set') ?? '') ?? [];
		} else {
			res.writeHead(404).end();
			return;
		}
		res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
		res.end(JSON.stringify(value));
	};

	const server = http.createServer((req, res) => {
		const url = new URL(req.url ?? '/', 'http://localhost');
		if (url.pathname.startsWith('/_e2e/')) return control(req, res, url);
		const handled = url.pathname.startsWith('/bot') ? bot(req, res, url) : llm.handle(req, res);
		handled.catch((error: unknown) => {
			if (!res.headersSent) res.writeHead(500);
			res.end(String(error));
		});
	});
	await new Promise<void>((resolve, reject) => {
		server.once('error', reject);
		server.listen(18444, HOST, () => resolve());
	});
	console.log(`mocks ready: ${odata.url} and http://127.0.0.1:18444`);

	const stop = () => {
		server.close();
		void odata.close().then(() => process.exit(0));
	};
	process.on('SIGTERM', stop);
	process.on('SIGINT', stop);
}

main().catch((error: unknown) => {
	console.error(error);
	process.exit(1);
});
