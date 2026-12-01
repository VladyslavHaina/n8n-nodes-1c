import { config } from '@n8n/node-cli/eslint';

export default [
	// Tests are not shipped, and the node rules do not fit a mock server. .real-1c holds local working files.
	{ ignores: ['test/**', '.real-1c/**'] },
	...config,
];
