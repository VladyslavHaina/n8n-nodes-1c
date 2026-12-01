import type { ICredentialType, Icon, INodeProperties } from 'n8n-workflow';

export class OneCExchangeApi implements ICredentialType {
	name = 'oneCExchangeApi';

	displayName = '1C Exchange API';

	documentationUrl = 'https://github.com/VladyslavHaina/n8n-nodes-1c#exchange-with-a-website';

	icon: Icon = { light: 'file:../nodes/OneC/onec.svg', dark: 'file:../nodes/OneC/onec.dark.svg' };

	properties: INodeProperties[] = [
		{
			displayName: 'User',
			name: 'user',
			type: 'string',
			required: true,
			default: '',
			description: 'The user name set in the 1C exchange settings',
		},
		{
			displayName: 'Password',
			name: 'password',
			type: 'string',
			typeOptions: { password: true },
			required: true,
			default: '',
			description:
				'The password set in the 1C exchange settings: a random one of at least 20 characters. A shorter one refuses every login.',
		},
	];
}
