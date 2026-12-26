import type { INodeTypeBaseDescription, IVersionedNodeType } from 'n8n-workflow';
import { VersionedNodeType } from 'n8n-workflow';
import { OneCV2 } from './v2/OneCV2';
import { OneCV3 } from './v3/OneCV3';

export class OneC extends VersionedNodeType {
	constructor() {
		const baseDescription: INodeTypeBaseDescription = {
			displayName: '1C:Enterprise',
			name: 'oneC',
			icon: { light: 'file:onec.svg', dark: 'file:onec.dark.svg' },
			group: ['transform'],
			description: 'Read and write orders, invoices, customers, stock and prices in 1C',
			defaultVersion: 3,
		};
		const old = new OneCV2(baseDescription);
		const nodeVersions: IVersionedNodeType['nodeVersions'] = {
			1: old,
			2: old,
			3: new OneCV3(baseDescription),
		};
		super(nodeVersions, baseDescription);
	}
}
