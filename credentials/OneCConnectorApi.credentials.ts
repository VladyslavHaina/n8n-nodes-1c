import type { ICredentialType, Icon, INodeProperties } from 'n8n-workflow';

export class OneCConnectorApi implements ICredentialType {
	name = 'oneCConnectorApi';

	displayName = '1C Connector API';

	documentationUrl = 'https://github.com/VladyslavHaina/n8n-nodes-1c#1c-without-a-public-address';

	icon: Icon = { light: 'file:../nodes/OneC/onec.svg', dark: 'file:../nodes/OneC/onec.dark.svg' };

	properties: INodeProperties[] = [
		{
			displayName: 'Connection Key',
			name: 'secret',
			type: 'string',
			typeOptions: { password: true },
			required: true,
			default: '',
			description:
				'In 1C open Connection to n8n and press Create a key. 1C shows it once. Use the same key in the credential of the 1C node.',
		},
	];
}
