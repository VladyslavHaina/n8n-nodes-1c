import type { INodeTypeBaseDescription } from 'n8n-workflow';
import { VersionedNodeType } from 'n8n-workflow';
import { OneCTriggerV1 } from './OneCTriggerV1';
import { OneCTriggerV2 } from './OneCTriggerV2';

export class OneCTrigger extends VersionedNodeType {
	constructor() {
		const baseDescription: INodeTypeBaseDescription = {
			displayName: '1C:Enterprise Trigger',
			name: 'oneCTrigger',
			icon: { light: 'file:onec.svg', dark: 'file:onec.dark.svg' },
			group: ['trigger'],
			description: 'Starts the workflow when records are created or changed in 1C:Enterprise',
			defaultVersion: 2,
		};
		super(
			{ 1: new OneCTriggerV1(baseDescription), 2: new OneCTriggerV2(baseDescription) },
			baseDescription,
		);
	}
}
