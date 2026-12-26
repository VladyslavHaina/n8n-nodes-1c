import type {
	ILoadOptionsFunctions,
	INodeExecutionData,
	INodePropertyOptions,
	INodeType,
	INodeTypeBaseDescription,
	INodeTypeDescription,
	IPollFunctions,
} from 'n8n-workflow';
import { NodeConnectionTypes } from 'n8n-workflow';
import { readCredentials } from '../OneC/loadOptions';
import { loadOptions } from '../OneC/v3/lists';
import { objectInfo } from '../shared/describe';
import { toNodeError } from '../shared/odata/errors';
import { getModel, withFreshNames } from '../shared/odata/metadata';
import type { ClientContext } from '../shared/types';
import { pollOnce } from './OneCTriggerV1';
import { triggerProperties } from './v2';
import { pollObjects } from './watch';

/** The fields and tables that every chosen object has; those that 1C has switched off come last. */
async function getCommonFields(this: ILoadOptionsFunctions): Promise<INodePropertyOptions[]> {
	const objects: unknown = this.getCurrentNodeParameter('objects');
	if (!Array.isArray(objects) || objects.length === 0) return [];
	try {
		const client: ClientContext = { fn: this, creds: await readCredentials(this), toolMode: false };
		const [first, ...others] = await withFreshNames(client, async () => {
			const model = await getModel(client);
			return await Promise.all(
				objects.map(async (set) => {
					const { fields, tables } = await objectInfo(client, model, String(set));
					const own = fields.filter(({ field }) => field !== 'Ref_Key');
					return new Map([
						...own.map(({ field, label, off }) => [field, { label, off }] as const),
						...tables.map(
							({ name, label, off }) => [name, { label: `${label} (table)`, off }] as const,
						),
					]);
				}),
			);
		});
		const common = [...first]
			.filter(([name]) => others.every((fields) => fields.has(name)))
			.sort(([, a], [, b]) => Number(a.off) - Number(b.off) || a.label.localeCompare(b.label))
			.map(([name, { label }]) => ({ name: label, value: name, description: name }));
		return [{ name: 'Key', value: 'Ref_Key', description: 'Ref_Key' }, ...common];
	} catch (error) {
		throw toNodeError(this, error, 0, true);
	}
}

/** Version 2: the builder chooses what to watch and what starts the workflow. */
export class OneCTriggerV2 implements INodeType {
	description: INodeTypeDescription;

	constructor(baseDescription: INodeTypeBaseDescription) {
		this.description = {
			...baseDescription,
			version: 2,
			subtitle: '={{ [$parameter["objects"]].flat().join(", ") }}',
			defaults: { name: '1C:Enterprise Trigger' },
			polling: true,
			inputs: [],
			outputs: [NodeConnectionTypes.Main],
			credentials: [{ name: 'oneCODataApi', required: true }],
			// A copy, because n8n puts Poll Times into the list.
			properties: [...triggerProperties],
		};
	}

	methods = { loadOptions: { getObjects: loadOptions.getObjects, getCommonFields } };

	async poll(this: IPollFunctions): Promise<INodeExecutionData[][] | null> {
		try {
			const items = await pollOnce(this, async (fn) => {
				const client: ClientContext = { fn, creds: await readCredentials(fn), toolMode: false };
				return await withFreshNames(client, async () => await pollObjects(fn, client));
			});
			return items.length > 0 ? [items] : null;
		} catch (error) {
			throw toNodeError(this, error, 0, false);
		}
	}
}
