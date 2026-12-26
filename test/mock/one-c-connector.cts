import { frame, roleKey, unframe } from '../../nodes/shared/connector';

/** What 1C did with a request: `status`, `headers` and `body`, or `error` with a `code`. Bytes alone are a 200. */
export type Work = (
	head: Record<string, unknown>,
	body: Buffer,
) => Record<string, unknown> | Uint8Array | Promise<Record<string, unknown>>;

const PART = 1_000_000;

/**
 * Stands in for the job in 1C that calls the 1C Connector at `url`: asks, runs `work`, brings the answer in parts with
 * the next call. Gives the function that stops it.
 */
export function startOneC(url: string, key: string, work: Work): () => void {
	let on = true;
	const ask = async (head: Record<string, unknown>, chunk: Uint8Array) => {
		const response = await fetch(url, {
			method: 'POST',
			headers: {
				Authorization: `Bearer ${roleKey('1c', key)}`,
				'Content-Type': 'application/octet-stream',
			},
			body: Uint8Array.from(frame({ poll: 'p', ...head }, Buffer.from(chunk))),
		});
		const body = Buffer.from(await response.arrayBuffer());
		return response.status === 200 ? unframe(body) : undefined;
	};
	const loop = async () => {
		let last = '';
		let answer: Record<string, unknown> = {};
		let body: Uint8Array = Buffer.alloc(0);
		while (on) {
			const parts = Math.max(1, Math.ceil(body.length / PART));
			let message: Awaited<ReturnType<typeof ask>>;
			for (let part = 1; part <= parts; part++) {
				const wait = part === parts ? 0.5 : 0;
				const chunk = body.subarray((part - 1) * PART, part * PART);
				message = await ask({ last, wait, ...answer, part, parts }, chunk);
			}
			answer = {};
			body = Buffer.alloc(0);
			if (!message) continue;
			last = String(message.head.id);
			const done = await work(message.head, message.body);
			const { body: bytes, ...rest } =
				done instanceof Uint8Array ? { status: 200, headers: {}, body: done } : done;
			answer = { id: last, ...rest };
			if (bytes instanceof Uint8Array) body = bytes;
		}
	};
	loop().catch((error: unknown) => {
		if (on) throw error;
	});
	return () => (on = false);
}
