import { createHash, randomUUID, timingSafeEqual } from 'crypto';
import type { IHttpRequestOptions } from 'n8n-workflow';
import { sleep } from 'n8n-workflow';

/** Every answer of the connector carries this header; an answer without it is not from a connector. */
export const CONNECTOR_HEADER = 'x-1c-connector';
export const MIN_KEY_LENGTH = 32;
/** Below the 1 MB that nginx accepts by default, with room for the head. */
const PART_BYTES = 1_000_000;
export const MESSAGE_LIMIT = 2 * 1024 * 1024;

// Shorter than the idle limit of any usual proxy (nginx 60 s, Cloudflare 100 s).
const HOLD_MS = 25_000;
// 1C that called this recently is between two calls.
const SEEN_MS = 20_000;
const PICKUP_MS = 10_000;
const CALL_HEADER = 'x-1c-call';
const MAX_TIMEOUT_S = 300;
const MAX_CALLS = 50;
const MAX_BYTES = 256 * 1024 * 1024;

export type Role = 'n8n' | '1c';

export interface Reply {
	status: number;
	headers: Record<string, string>;
	body: Buffer;
}

type Head = Record<string, unknown>;

interface Call {
	/** What 1C gets to see. */
	head: Head;
	parts: Buffer[];
	/** The loop of 1C that took it; empty while it waits in the queue. */
	takenBy: string;
	answer?: Reply;
	answerParts: Buffer[];
	expires: number;
	maxBytes: number;
	wake?: () => void;
}

interface Poll {
	loop: string;
	call?: Call;
	wake: () => void;
}

const REFUSALS = ['no-web', 'refused'];
const EMPTY = Buffer.alloc(0);

/** One JSON line, then the bytes as they are. 1C reads and writes this without Base64. */
export function frame(head: Head, body: Buffer = EMPTY): Buffer {
	return Buffer.concat([Buffer.from(JSON.stringify(head) + '\n', 'utf8'), body]);
}

export function unframe(message: Buffer): { head: Head; body: Buffer } | undefined {
	const end = message.indexOf(10);
	try {
		const head: unknown = JSON.parse(message.toString('utf8', 0, end < 0 ? message.length : end));
		if (typeof head !== 'object' || head === null || Array.isArray(head)) return undefined;
		return { head: head as Head, body: end < 0 ? EMPTY : message.subarray(end + 1) };
	} catch {
		return undefined;
	}
}

/** People copy one key; each side sends its own hash of it, so a copy of the 1C base cannot act as n8n. */
export function roleKey(role: Role, key: string): string {
	return createHash('sha256').update(`${role}:${key}`, 'utf8').digest('hex');
}

export function roleOf(authorization: string | undefined, key: string): Role | undefined {
	const sent = Buffer.from((authorization ?? '').replace(/^Bearer /i, '').toLowerCase(), 'utf8');
	return (['n8n', '1c'] as const).find((role) => {
		const own = Buffer.from(roleKey(role, key), 'utf8');
		return sent.length === own.length && timingSafeEqual(sent, own);
	});
}

export function problem(status: number, code: string, text = ''): Reply {
	return {
		status,
		headers: { [CONNECTOR_HEADER]: code, 'content-type': 'application/json; charset=utf-8' },
		body: Buffer.from(JSON.stringify({ connector: code, message: text }), 'utf8'),
	};
}

const HOP_HEADERS = new Set([
	'connection',
	'content-length',
	'date',
	'keep-alive',
	'server',
	'set-cookie',
	'transfer-encoding',
	'upgrade',
]);

function answerHeaders(raw: unknown): Record<string, string> {
	const headers: Record<string, string> = {};
	for (const [name, value] of Object.entries((raw ?? {}) as Head)) {
		const key = name.toLowerCase();
		const text = String(value);
		if (HOP_HEADERS.has(key) || !/^[\w-]+$/.test(key) || !/^[\t\x20-\x7e]*$/.test(text)) continue;
		headers[key] = text;
	}
	return { ...headers, [CONNECTOR_HEADER]: 'answer' };
}

/** What the credential makes of any request: one POST to the connector with the real request inside. */
export function toConnector(
	options: IHttpRequestOptions,
	address: string,
	path: string,
	key: string,
): IHttpRequestOptions {
	const { [CALL_HEADER]: given, ...headers } = (options.headers ?? {}) as Record<string, string>;
	// n8n's credential test brings no call of its own.
	const call = given ? (JSON.parse(given) as Head) : { id: randomUUID(), timeout: 20 };
	const head = call.again ? call : { ...call, method: options.method ?? 'GET', path, headers };
	return {
		...options,
		method: 'POST',
		baseURL: undefined,
		url: address,
		headers: {
			Authorization: `Bearer ${roleKey('n8n', key)}`,
			'Content-Type': 'application/octet-stream',
		},
		body: frame(head, Buffer.isBuffer(options.body) ? options.body : EMPTY),
	};
}

/** Sends one request through the connector: the body in parts, then asks until 1C has answered. */
export async function throughConnector(
	request: (options: IHttpRequestOptions) => Promise<unknown>,
	options: IHttpRequestOptions,
): Promise<unknown> {
	const body = Buffer.isBuffer(options.body) ? options.body : EMPTY;
	const call = {
		id: randomUUID(),
		timeout: Math.ceil((options.timeout ?? 60_000) / 1000),
		maxBytes: options.maxResponseBodyBytes,
		size: body.length,
	};
	const ask = async (more: Head, part?: Buffer) =>
		await request({
			...options,
			body: part,
			timeout: HOLD_MS + 15_000,
			headers: { ...options.headers, [CALL_HEADER]: JSON.stringify({ ...call, ...more }) },
		});
	const parts = Math.max(1, Math.ceil(body.length / PART_BYTES));
	let answer: unknown;
	for (let part = 1; part <= parts; part++) {
		answer = await ask({ part, parts }, body.subarray((part - 1) * PART_BYTES, part * PART_BYTES));
		if (part < parts && connectorCode(answer) !== 'part') return answer;
	}
	while (connectorCode(answer) === 'wait') answer = await ask({ again: true });
	return answer;
}

function connectorCode(answer: unknown): unknown {
	return (answer as { headers?: Head } | undefined)?.headers?.[CONNECTOR_HEADER];
}

/** n8n waits for it no more, so 1C must not run it either. */
const isOver = ({ expires }: Call) => expires <= Date.now();
const partOf = (head: Head) => Number(head.part ?? 1);
const isPart = (head: Head) => partOf(head) < Number(head.parts ?? 1);
const sizeOf = (parts: Buffer[]) => parts.reduce((sum, part) => sum + part.length, 0);

/** Whether nothing got lost on the way of a body in parts, for example when another process took one of them. */
const isWhole = (parts: Buffer[], head: Head) =>
	parts.length === Number(head.parts ?? 1) &&
	(head.size === undefined || sizeOf(parts) === head.size);

async function hold(waiter: { wake?: () => void }, ms: number, gone: AbortSignal): Promise<void> {
	const woken = new AbortController();
	waiter.wake = () => woken.abort();
	gone.addEventListener('abort', waiter.wake, { once: true });
	await sleep(ms, AbortSignal.any([woken.signal, gone])).catch(() => undefined);
	gone.removeEventListener('abort', waiter.wake);
}

/** Lives in the memory of the process that serves the webhook, one for each connector node. */
export class Connector {
	private readonly calls = new Map<string, Call>();
	/** Holds a request only while n8n waits for it, so 1C never runs one that n8n gave up. */
	private readonly queue: Call[] = [];
	private readonly polls: Poll[] = [];
	private bytes = 0;
	private seen = 0;
	/** Until then 1C may be at work on a request that n8n gave up. */
	private busyUntil = 0;
	private base = '';

	/** The 1C node asks: hands over a request, or asks again (`again`) for the answer to it. */
	async n8n(head: Head, body: Buffer, gone: AbortSignal): Promise<Reply> {
		const id = String(head.id ?? '');
		let call = this.calls.get(id);
		if (!call) {
			if (!id || head.again || partOf(head) > 1) return problem(503, 'lost');
			call = this.add(id, head);
			if (!call) return problem(503, 'full');
		}
		if (!head.again) {
			if (this.bytes + body.length > MAX_BYTES) {
				this.drop(id);
				return problem(503, 'full');
			}
			this.keep(call.parts, head, body);
			if (isPart(head)) return problem(202, 'part');
			if (!isWhole(call.parts, head)) {
				this.drop(id);
				return problem(503, 'lost');
			}
		}
		if (!call.takenBy && !this.queue.includes(call)) this.give(call);
		const left = call.expires - Date.now();
		const limit = this.online() ? HOLD_MS : PICKUP_MS;
		if (!call.answer) await hold(call, Math.max(0, Math.min(left, limit)), gone);
		this.unqueue(call);

		if (call.answer) {
			this.drop(id);
			return call.answer;
		}
		const over = isOver(call) || gone.aborted;
		if (!over && (call.takenBy || this.online())) return problem(202, 'wait');
		this.drop(id);
		if (call.takenBy) return problem(503, 'unanswered');
		if (this.online()) return problem(503, 'busy');
		const seen = new Date(this.seen).toISOString().slice(0, 16).replace('T', ' ');
		return problem(503, 'offline', this.seen > 0 ? `${seen} UTC` : '');
	}

	/** 1C calls: brings the answer to `id`, and is held for `wait` seconds until there is work. */
	async '1c'(head: Head, body: Buffer, gone: AbortSignal): Promise<Reply> {
		const base = String(head.base ?? '');
		if (this.base !== base && this.online()) return problem(409, 'other-base');
		// The form in 1C only asks whether the connection works. This is no loop, so it changes nothing.
		if (!head.poll) return this.checked();
		this.base = base;
		this.seen = Date.now();
		this.busyUntil = 0;
		this.sweep();
		this.accept(head, body);
		const wait = Math.min(Number(head.wait) * 1000 || 0, HOLD_MS);
		if (wait <= 0) return problem(204, 'ok');
		const loop = String(head.poll);
		// A loop names the last request it received. One that went to it after that got lost on the way, so it may go out again.
		for (const call of this.calls.values()) {
			if (call.takenBy !== loop || call.answer || typeof head.last !== 'string') continue;
			if (head.last === call.head.id || isOver(call)) continue;
			call.takenBy = '';
			this.queue.unshift(call);
		}

		const poll: Poll = { loop, wake: () => undefined };
		this.polls.push(poll);
		while (!poll.call && this.queue.length > 0) this.give(this.queue.shift() as Call);
		if (!poll.call) {
			await hold(poll, wait, gone);
			const at = this.polls.indexOf(poll);
			if (at >= 0) this.polls.splice(at, 1);
			this.seen = Date.now();
		}
		const call = poll.call;
		if (!call) return problem(204, 'none');
		if (gone.aborted) {
			call.takenBy = '';
			this.give(call);
			return problem(204, 'none');
		}
		const timeout = Math.max(1, Math.ceil((call.expires - Date.now()) / 1000));
		const message = frame({ ...call.head, timeout }, Buffer.concat(call.parts));
		return { ...problem(200, 'call'), body: message };
	}

	private checked(): Reply {
		const reply = problem(204, 'ok');
		const seconds = this.polls.length > 0 ? 0 : Math.round((Date.now() - this.seen) / 1000);
		if (this.seen > 0) reply.headers['x-1c-seen'] = String(seconds);
		return reply;
	}

	private online(): boolean {
		return (
			this.polls.length > 0 ||
			Date.now() - this.seen < SEEN_MS ||
			Date.now() < this.busyUntil ||
			[...this.calls.values()].some((call) => call.takenBy && !call.answer && !isOver(call))
		);
	}

	/** Whatever became of the node that asked, its request leaves the memory, with the login in it. */
	private sweep(): void {
		for (const [id, { expires }] of this.calls) {
			if (Date.now() > expires + HOLD_MS) this.drop(id);
		}
	}

	private add(id: string, head: Head): Call | undefined {
		this.sweep();
		if (this.calls.size >= MAX_CALLS) return undefined;
		const timeout = Math.min(Number(head.timeout) || 60, MAX_TIMEOUT_S) * 1000;
		const call: Call = {
			head: {
				id,
				method: head.method,
				path: head.path,
				headers: head.headers,
				maxBytes: head.maxBytes,
			},
			parts: [],
			takenBy: '',
			answerParts: [],
			expires: Date.now() + timeout,
			maxBytes: Number(head.maxBytes) || MAX_BYTES,
		};
		this.calls.set(id, call);
		return call;
	}

	private keep(parts: Buffer[], head: Head, part: Buffer): void {
		// A part that comes again after a broken connection is already here.
		if (partOf(head) !== parts.length + 1) return;
		parts.push(part);
		this.bytes += part.length;
	}

	private drop(id: string): void {
		const call = this.calls.get(id);
		if (!call) return;
		this.calls.delete(id);
		this.unqueue(call);
		if (call.takenBy && !call.answer) this.busyUntil = Math.max(this.busyUntil, call.expires);
		for (const part of [...call.parts, ...call.answerParts]) this.bytes -= part.length;
	}

	private unqueue(call: Call): void {
		const at = this.queue.indexOf(call);
		if (at >= 0) this.queue.splice(at, 1);
	}

	private give(call: Call): void {
		if (isOver(call)) return;
		// The newest call of 1C: an older one may hang on a connection that is long dead.
		const poll = this.polls.pop();
		if (!poll) {
			this.queue.push(call);
			return;
		}
		poll.call = call;
		call.takenBy = poll.loop;
		poll.wake();
	}

	/** An answer that nobody waits for any more, or that came already, is left out. */
	private accept(head: Head, body: Buffer): void {
		const call = this.calls.get(String(head.id ?? ''));
		if (!call?.takenBy || call.answer) return;
		this.keep(call.answerParts, head, body);
		if (sizeOf(call.answerParts) > call.maxBytes || this.bytes > MAX_BYTES) {
			call.answer = problem(503, 'too-large');
		} else if (head.error !== undefined) {
			// With one of these words 1C refused before anything ran; without it nobody knows how far it came.
			const code = REFUSALS.find((word) => word === head.code) ?? 'failed';
			call.answer = problem(503, code, String(head.error).slice(0, 300));
		} else if (isPart(head)) {
			return;
		} else if (!isWhole(call.answerParts, head)) {
			call.answer = problem(503, 'lost');
		} else {
			const status = Number(head.status);
			call.answer = {
				status: status >= 200 && status < 600 ? Math.trunc(status) : 502,
				headers: answerHeaders(head.headers),
				body: Buffer.concat(call.answerParts),
			};
		}
		call.wake?.();
	}
}
