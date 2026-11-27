import type { IncomingMessage, ServerResponse } from 'node:http';

// Mock of an OpenAI-compatible chat model (POST /v1/chat/completions) and of the Anthropic Messages API
// (POST /v1/messages) for the end-to-end run (design 15.3). The first request gets one call of the first tool
// offered; a request that carries a tool result gets a final text quoting it. Every request is recorded.

export interface LlmRequest {
	method: string;
	path: string;
	body: ChatBody;
}

interface ChatMessage {
	role?: string;
	content?: unknown;
}

interface ChatTool {
	function?: {
		name?: string;
		parameters?: { properties?: Record<string, { type?: string }> };
	};
	name?: string;
	input_schema?: { properties?: Record<string, { type?: string }> };
}

export interface ChatBody {
	model?: string;
	messages?: ChatMessage[];
	tools?: ChatTool[];
}

export interface LlmMock {
	log: LlmRequest[];
	handle(req: IncomingMessage, res: ServerResponse): Promise<void>;
}

export function llmMock(): LlmMock {
	const log: LlmRequest[] = [];
	return {
		log,
		async handle(req, res) {
			const raw = await readBody(req);
			let body: ChatBody = {};
			try {
				body = JSON.parse(raw) as ChatBody;
			} catch {
				// Recorded as an empty body; the path check below answers it.
			}
			log.push({ method: req.method ?? '', path: req.url ?? '', body });

			const path = (req.url ?? '').split('?')[0];
			if (req.method === 'POST' && path.endsWith('/chat/completions'))
				return answer(res, body, log.length);
			if (req.method === 'POST' && path.endsWith('/v1/messages'))
				return answerAnthropic(res, body, log.length);
			res.writeHead(404, { 'Content-Type': 'application/json' });
			res.end(
				JSON.stringify({
					error: { message: 'Only POST /v1/chat/completions and /v1/messages are mocked' },
				}),
			);
		},
	};
}

function answer(res: ServerResponse, body: ChatBody, n: number): void {
	const messages = body.messages ?? [];
	const tool = body.tools?.[0]?.function;
	const toolResults = messages.filter((m) => m.role === 'tool').map((m) => textOf(m.content));
	let message: Record<string, unknown>;
	let finish: string;
	if (toolResults.length > 0 || !tool?.name) {
		message = { role: 'assistant', content: `1C answered: ${toolResults.join('\n')}` };
		finish = 'stop';
	} else {
		const question = textOf([...messages].reverse().find((m) => m.role === 'user')?.content);
		const args: Record<string, unknown> = {};
		for (const [name, schema] of Object.entries(tool.parameters?.properties ?? {})) {
			args[name] = schema.type === 'number' || schema.type === 'integer' ? 3 : question;
		}
		const call = {
			id: `call_e2e_${n}`,
			type: 'function',
			function: { name: tool.name, arguments: JSON.stringify(args) },
		};
		message = { role: 'assistant', content: null, tool_calls: [call] };
		finish = 'tool_calls';
	}
	res.writeHead(200, { 'Content-Type': 'application/json' });
	res.end(
		JSON.stringify({
			id: `chatcmpl-e2e-${n}`,
			object: 'chat.completion',
			created: Math.floor(Date.now() / 1000),
			model: body.model ?? 'e2e',
			choices: [{ index: 0, message, finish_reason: finish, logprobs: null }],
			usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 },
		}),
	);
}

function answerAnthropic(res: ServerResponse, body: ChatBody, n: number): void {
	const messages = body.messages ?? [];
	const tool = body.tools?.[0];
	const blocks = messages.flatMap((m) => (Array.isArray(m.content) ? m.content : []));
	const toolResults = blocks
		.filter((b: { type?: unknown }) => b?.type === 'tool_result')
		.map((b: { content?: unknown }) => textOf(b.content));
	const question = textOf([...messages].reverse().find((m) => m.role === 'user')?.content);
	// Two questions with a fixed answer: a failure the client does not retry, and a final answer with no text.
	if (question === 'e2e model error') {
		res.writeHead(400, { 'Content-Type': 'application/json' });
		const error = { type: 'invalid_request_error', message: 'e2e model error' };
		res.end(JSON.stringify({ type: 'error', error }));
		return;
	}
	let content: Array<Record<string, unknown>>;
	let stop: string;
	if (question === 'e2e empty answer') {
		content = [];
		stop = 'end_turn';
	} else if (toolResults.length > 0 || !tool?.name) {
		// Characters that legacy Markdown and HTML in Telegram would read as markup.
		content = [
			{ type: 'text', text: `1C answered for ART_12 <b>A&B</b>: ${toolResults.join('\n')}` },
		];
		stop = 'end_turn';
	} else {
		const input: Record<string, unknown> = {};
		for (const [name, schema] of Object.entries(tool.input_schema?.properties ?? {})) {
			input[name] = schema.type === 'number' || schema.type === 'integer' ? 3 : question;
		}
		content = [{ type: 'tool_use', id: `toolu_e2e_${n}`, name: tool.name, input }];
		stop = 'tool_use';
	}
	res.writeHead(200, { 'Content-Type': 'application/json' });
	res.end(
		JSON.stringify({
			id: `msg_e2e_${n}`,
			type: 'message',
			role: 'assistant',
			model: body.model ?? 'e2e',
			// Current Claude models think by default and, with display omitted, send an empty thinking block first.
			content: [{ type: 'thinking', thinking: '', signature: 'e2e' }, ...content],
			stop_reason: stop,
			stop_sequence: null,
			usage: { input_tokens: 10, output_tokens: 10 },
		}),
	);
}

/** A message content as text: a string, or the text parts of a content array. */
function textOf(content: unknown): string {
	if (typeof content === 'string') return content;
	if (Array.isArray(content)) {
		return content
			.map((part: { text?: unknown }) => (typeof part?.text === 'string' ? part.text : ''))
			.join('');
	}
	return '';
}

export function readBody(req: IncomingMessage): Promise<string> {
	return new Promise((resolve, reject) => {
		const chunks: Buffer[] = [];
		req.on('data', (chunk: Buffer) => chunks.push(chunk));
		req.on('error', reject);
		req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
	});
}
