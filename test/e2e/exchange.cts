import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { CatalogExchangeOptions } from '../mock/exchange-client.cjs';
import { runCatalogExchange } from '../mock/exchange-client.cjs';

// Runs the mock 1C exchange client once against n8n for test/e2e/run.sh and prints { ok, transcript } as JSON.
// Usage: E2E_EXCHANGE_PASSWORD=... node .test-dist/test/e2e/exchange.js '<options JSON>'
// Options: url, user, files (fixture names), contentType, strictInit, extraFiles (true), skipImport,
// forwardedProto, wrongPassword.

const FIXTURES = join(__dirname, '../../../test/fixtures/commerceml');

// A tiny bitmap and PDF, as 1C uploads pictures and attachments next to the XML.
const EXTRA_FILES = [
	{
		name: 'import_files/ab/cd.bmp',
		content: Buffer.from('BM\x1e\0\0\0\0\0\0\0\x1a\0\0\0', 'latin1'),
	},
	{ name: 'import_files/ab/spec.pdf', content: Buffer.from('%PDF-1.4\n%%EOF\n', 'latin1') },
];

interface Args {
	url: string;
	user: string;
	files?: string[];
	contentType?: CatalogExchangeOptions['contentType'];
	strictInit?: boolean;
	extraFiles?: boolean;
	skipImport?: boolean;
	forwardedProto?: string;
	wrongPassword?: boolean;
}

async function main(): Promise<void> {
	const args = JSON.parse(process.argv[2] ?? '{}') as Args;
	const secret = process.env.E2E_EXCHANGE_PASSWORD ?? '';
	const run = await runCatalogExchange({
		url: args.url,
		user: args.user,
		password: args.wrongPassword ? `${secret}-wrong` : secret,
		forwardedProto: args.forwardedProto,
		files: (args.files ?? []).map((name) => ({
			name,
			content: readFileSync(join(FIXTURES, name)),
		})),
		contentType: args.contentType,
		strictInit: args.strictInit,
		extraFiles: args.extraFiles ? EXTRA_FILES : undefined,
		skipImport: args.skipImport,
	});
	console.log(JSON.stringify(run));
}

main().catch((error: unknown) => {
	console.error(error);
	process.exit(1);
});
