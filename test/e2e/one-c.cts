import { startMockExtension } from '../mock/extension-server.cjs';
import { startOneC } from '../mock/one-c-connector.cjs';

// Stands in for a 1C without a public address for test/e2e/run.sh: calls the 1C Connector in n8n and runs what it gets
// on a mock 1C with our extension, whose address n8n does not know. Prints one line for each request.
// Usage: E2E_CONNECTOR_KEY=... node .test-dist/test/e2e/one-c.cjs <Production URL>

async function main(): Promise<void> {
	const inside = await startMockExtension({
		version: '1.2.0',
		safeMode: false,
		table: { columns: ['Всего'], rows: [[42]] },
	});
	const key = process.env.E2E_CONNECTOR_KEY ?? '';
	startOneC(process.argv[2] ?? '', key, async ({ method, path, headers }, body) => {
		console.log(`${String(method)} ${decodeURIComponent(String(path))}`);
		const answer = await fetch(`${inside.url}/trade${String(path)}`, {
			method: String(method),
			headers: headers as Record<string, string>,
			body: method === 'GET' ? undefined : Uint8Array.from(body),
		});
		return {
			status: answer.status,
			headers: Object.fromEntries(answer.headers),
			body: Buffer.from(await answer.arrayBuffer()),
		};
	});
}

main().catch((error: unknown) => {
	console.error(error);
	process.exit(1);
});
