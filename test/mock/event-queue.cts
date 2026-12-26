import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { TestContext } from 'node:test';
import { startMockOData } from './odata-server.cjs';

export interface Change {
	id: string;
	event?: string;
	isNew?: boolean;
	type?: string;
	Ref_Key?: string;
	time?: string;
	user?: string;
}

interface Asked {
	subscription: string;
	types: string[];
	confirm: string[];
	ignoreOwn: boolean;
	limit: number;
}

export interface Answer {
	status: number;
	body?: unknown;
	headers?: Record<string, string>;
}

const SERVICE_PATH = '/trade/hs/n8n-polidataverse/v1/';
export const SAFE_MODE =
	'The extension runs in safe mode. An administrator can clear Safe mode for it in Configuration extensions.';

/** An error in the words of the extension. */
export const own = (code: string, message: string, messages: string[] = []) => ({
	error: { code, message, requestId: 'a1b2', messages },
});

/** The /events service of the extension, as extension/src has it: what is not confirmed comes again. */
export class Extension {
	/** What each poll sent. */
	readonly asked: Asked[] = [];
	queue: Change[] = [];
	readonly subscriptions = new Set<string>();
	/** Answers the next request with this instead of the events. */
	next?: Answer;
	/** 1C answers as if the extension were switched off, or refuses events in Safe mode. */
	state: 'on' | 'off' | 'safe' = 'on';
	/** The next answer says that nothing had asked for more than eight days. */
	missed = false;
	/** The connection breaks after the next request was handled, so its answer is lost. */
	loseNext = false;
	delayMs = 0;
	private made = 0;

	changed(event: string, type: string, key: string, more: Partial<Change> = {}): string {
		const id = `event-${this.queue.length + 1}-${++this.made}`;
		const time = '2026-12-25T10:15:00';
		this.queue.push({
			id,
			event,
			isNew: false,
			type,
			Ref_Key: key,
			time,
			user: 'Мария',
			...more,
		});
		return id;
	}

	answer(asked: Asked): Answer {
		this.asked.push(asked);
		const { next } = this;
		this.next = undefined;
		if (next) return next;
		if (this.state === 'off') return { status: 404, body: '' };
		if (this.state === 'safe') {
			return { status: 501, body: own('not_supported_here', SAFE_MODE) };
		}
		this.queue = this.queue.filter(({ id }) => !asked.confirm.includes(id));
		const started = !this.subscriptions.has(asked.subscription);
		this.subscriptions.add(asked.subscription);
		const events = this.queue.slice(0, asked.limit);
		const { missed } = this;
		this.missed = false;
		return {
			status: 200,
			body: {
				started,
				...(missed ? { missed } : {}),
				events,
				more: this.queue.length > events.length,
			},
		};
	}

	info(): Answer {
		if (this.state === 'off') return { status: 404, body: '' };
		const events =
			this.state === 'safe' ? { available: false, reason: SAFE_MODE } : { available: true };
		return { status: 200, body: { api: 1, version: '1.1.0', capabilities: { events } } };
	}
}

/** A 1C base with the extension: it is answered here, everything else by the simulator. */
export async function startBase(t: TestContext) {
	const mock = await startMockOData();
	const extension = new Extension();
	const server = http.createServer((req, res) => {
		const chunks: Buffer[] = [];
		req.on('data', (chunk: Buffer) => chunks.push(chunk));
		req.on('end', () => {
			const body = Buffer.concat(chunks);
			if (req.url?.startsWith(SERVICE_PATH)) {
				const answer =
					req.url === `${SERVICE_PATH}events`
						? extension.answer(JSON.parse(body.toString('utf8')) as Asked)
						: extension.info();
				if (extension.loseNext) {
					extension.loseNext = false;
					req.socket.destroy();
					return;
				}
				const text = typeof answer.body === 'string' ? answer.body : JSON.stringify(answer.body);
				const type = { 'Content-Type': 'application/json; charset=utf-8' };
				setTimeout(() => {
					res.writeHead(answer.status, { ...type, ...answer.headers });
					res.end(text);
				}, extension.delayMs);
				return;
			}
			const { method, headers } = req;
			const forward = http.request(`${mock.url}${req.url}`, { method, headers }, (from) => {
				res.writeHead(from.statusCode ?? 502, from.headers);
				from.pipe(res);
			});
			forward.end(body);
		});
	});
	await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
	t.after(async () => {
		server.closeAllConnections();
		await new Promise((resolve) => server.close(resolve));
		await mock.close();
	});
	const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
	return { mock, extension, url };
}
