import http from 'node:http';
import https from 'node:https';

// Mock of 1C's own "exchange with website" client (design section 13).

export interface UploadFile {
	name: string;
	content: Buffer;
}

export interface ConnectionOptions {
	/** The exchange address saved in 1C, with no query string. */
	url: string;
	user: string;
	password: string;
	/** Send Basic on every request, not only on checkauth. */
	basicOnEveryRequest?: boolean;
	/** Send X-Forwarded-Proto with this value, as a proxy in front of n8n would. */
	forwardedProto?: string;
	/** Send the cookie from checkauth on later requests (default true). */
	useCookie?: boolean;
}

export interface CatalogExchangeOptions extends ConnectionOptions {
	/** XML files: uploaded, then imported by name. */
	files: UploadFile[];
	/** Content-Type of uploads; none when absent. */
	contentType?: 'application/x-www-form-urlencoded' | 'text/xml' | 'application/octet-stream';
	partSize?: number;
	/** UT and ERP: fail unless init answers exactly two lines. */
	strictInit?: boolean;
	/** UNF in Bitrix mode: version=2.09 on init, and checkauth line 4 on later requests. */
	sendVersion?: boolean;
	/** Non-XML uploads such as pictures and attachments: never imported, must get success. */
	extraFiles?: UploadFile[];
	/** UT and ERP "export without waiting for import confirmation": upload, never call import. */
	skipImport?: boolean;
}

export interface TranscriptStep {
	step: string;
	status: number;
	body: string;
}

export interface ExchangeRun {
	ok: boolean;
	transcript: TranscriptStep[];
}

export async function runCatalogExchange(opts: CatalogExchangeOptions): Promise<ExchangeRun> {
	const client = new ExchangeClient(opts, 'catalog', opts.sendVersion === true);
	if (!(await client.checkauth())) return client.done(false);

	const init = await client.send('GET', 'init', opts.sendVersion ? 'version=2.09' : '');
	const lines = init.body.split('\n');
	const fileLimit = Number(
		lines.find((line) => line.startsWith('file_limit='))?.slice('file_limit='.length),
	);
	if (
		(opts.strictInit && lines.length !== 2) ||
		!Number.isSafeInteger(fileLimit) ||
		fileLimit <= 0
	) {
		return client.done(false);
	}

	const partSize = Math.min(opts.partSize ?? fileLimit, fileLimit);
	for (const file of [...opts.files, ...(opts.extraFiles ?? [])]) {
		for (let offset = 0; offset < Math.max(file.content.length, 1); offset += partSize) {
			const part = file.content.subarray(offset, offset + partSize);
			const answer = await client.send(
				'POST',
				'file',
				fileQuery(file.name),
				part,
				opts.contentType,
			);
			if (firstLine(answer.body) !== 'success') return client.done(false);
		}
	}

	if (!opts.skipImport) {
		for (const file of opts.files) {
			let answer = await client.send('GET', 'import', fileQuery(file.name));
			// UT and ERP repeat import at once while the answer is progress.
			while (firstLine(answer.body) === 'progress') {
				answer = await client.send('GET', 'import', fileQuery(file.name));
			}
			if (firstLine(answer.body) !== 'success') return client.done(false);
		}
	}

	const complete = await client.send('GET', 'complete');
	return client.done(firstLine(complete.body) === 'success');
}

/** Order download as UT and ERP do it: checkauth, query with no init, success. */
export async function runSaleQuery(opts: ConnectionOptions): Promise<ExchangeRun> {
	const client = new ExchangeClient(opts, 'sale', false);
	if (!(await client.checkauth())) return client.done(false);
	const query = await client.send('GET', 'query');
	if (!query.body.startsWith('<?xml')) return client.done(false);
	const success = await client.send('GET', 'success');
	return client.done(firstLine(success.body) === 'success');
}

class ExchangeClient {
	readonly transcript: TranscriptStep[] = [];
	private cookie = '';
	private sessidLine = '';

	constructor(
		private readonly opts: ConnectionOptions,
		private readonly type: 'catalog' | 'sale',
		// UNF in Bitrix mode appends checkauth line 4 (sessid=...) to every later URL as it is.
		private readonly sendSessid: boolean,
	) {}

	async checkauth(): Promise<boolean> {
		const answer = await this.send('GET', 'checkauth');
		const lines = answer.body.split('\n').map((line) => line.trim());
		// 1C checks only line 1, trimmed and in lower case.
		if (lines[0].toLowerCase() !== 'success' || !lines[1] || !lines[2]) return false;
		this.cookie = `${lines[1]}=${lines[2]}`;
		this.sessidLine = lines[3] ?? '';
		return true;
	}

	async send(
		method: 'GET' | 'POST',
		mode: string,
		extraQuery = '',
		body?: Buffer,
		contentType?: string,
	): Promise<{ status: number; body: string }> {
		const query = [`type=${this.type}`, `mode=${mode}`, extraQuery];
		if (this.sendSessid && mode !== 'checkauth') query.push(this.sessidLine);
		const headers: Record<string, string> = {};
		if (mode === 'checkauth' || this.opts.basicOnEveryRequest) {
			const basic = Buffer.from(`${this.opts.user}:${this.opts.password}`, 'utf8').toString(
				'base64',
			);
			headers.authorization = `Basic ${basic}`;
		}
		if (this.cookie && this.opts.useCookie !== false) headers.cookie = this.cookie;
		if (this.opts.forwardedProto !== undefined)
			headers['x-forwarded-proto'] = this.opts.forwardedProto;
		if (contentType !== undefined) headers['content-type'] = contentType;
		if (body !== undefined) headers['content-length'] = String(body.length);

		const url = `${this.opts.url}?${query.filter((part) => part !== '').join('&')}`;
		const answer = await request(url, method, headers, body);
		const filename = /(?:^|&)filename=([^&]*)/.exec(extraQuery)?.[1];
		const step = filename === undefined ? mode : `${mode} ${decodeURIComponent(filename)}`;
		this.transcript.push({ step, ...answer });
		return answer;
	}

	done(ok: boolean): ExchangeRun {
		return { ok, transcript: this.transcript };
	}
}

function fileQuery(name: string): string {
	return `filename=${encodeURIComponent(name).replace(/%2F/g, '/')}`;
}

function firstLine(body: string): string {
	return body.split('\n')[0].trim().toLowerCase();
}

function request(
	url: string,
	method: 'GET' | 'POST',
	headers: Record<string, string>,
	body?: Buffer,
): Promise<{ status: number; body: string }> {
	const target = new URL(url);
	const transport = target.protocol === 'https:' ? https : http;
	return new Promise((resolve, reject) => {
		const req = transport.request(target, { method, headers, agent: false }, (res) => {
			const chunks: Buffer[] = [];
			res.on('data', (chunk: Buffer) => chunks.push(chunk));
			res.on('error', reject);
			res.on('end', () =>
				resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }),
			);
		});
		req.on('error', reject);
		req.end(body);
	});
}
