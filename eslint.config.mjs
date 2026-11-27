import { configWithoutCloudSupport } from '@n8n/node-cli/eslint';

export default [
	// Tests are not shipped, and the node rules do not fit a mock server. .real-1c holds local working files.
	{ ignores: ['test/**', '.real-1c/**'] },
	...configWithoutCloudSupport,
	{
		// Private package until the owner picks a licence; these rules assume a public MIT package.
		files: ['package.json'],
		rules: {
			'n8n-nodes-base/community-package-json-license-not-default': 'off',
			'@n8n/community-nodes/valid-author': 'off',
			'@n8n/community-nodes/require-homepage': 'off',
		},
	},
	{
		// The private package has no public docs URL yet.
		files: ['credentials/**/*.ts'],
		rules: {
			'n8n-nodes-base/cred-class-field-documentation-url-missing': 'off',
		},
	},
];
