import type { IDataObject } from 'n8n-workflow';
import { extensionRequest } from '../../shared/extension';
import { OneCError, oneCError } from '../../shared/odata/errors';
import {
	compositeFields,
	entityTypeOf,
	functionsOf,
	isTabularSection,
	setKind,
	tabularSections,
} from '../../shared/odata/metadata';
import { assertName } from '../../shared/odata/url';
import type { ActionContext, ActionRunner, EdmProperty } from '../../shared/types';
import { KIND_OPTIONS } from '../descriptions/metadata';

// New objects every time: the model is shared by every execution and must not be changed.
function fieldList(fields: EdmProperty[]) {
	return fields.map(({ name, type, nullable }) => ({ name, type, nullable }));
}

/** What works with this 1C: the published objects, and the extension with the reasons for what it cannot do. */
async function checkConnection(ctx: ActionContext): Promise<IDataObject> {
	const model = await ctx.model();
	const kinds: Record<string, number> = {};
	for (const name of model.entitySets.keys()) {
		if (!isTabularSection(model, name)) kinds[setKind(name)] = (kinds[setKind(name)] ?? 0) + 1;
	}
	const extension = await extensionRequest(ctx.client, 'GET', 'info').then(
		(info) => ({ installed: true, ...info }),
		(error: unknown) => {
			if (!(error instanceof OneCError)) throw error;
			// Only a missing answer means that it is not there; without the role, for example, it is.
			const absent = error.code === 'CONFIGURATION';
			return { ...(absent ? { installed: false } : {}), reason: error.message };
		},
	);
	return { access: ctx.creds.access, publishedObjects: kinds, extension };
}

export const runMetadata: ActionRunner = async (ctx, operation) => {
	if (operation === 'checkConnection') return [{ json: await checkConnection(ctx) }];
	if (operation === 'listEntitySets') {
		const kinds: unknown = ctx.fn.getNodeParameter('kinds', ctx.itemIndex, []);
		const known = new Set(KIND_OPTIONS.map((option) => option.value));
		if (!Array.isArray(kinds) || kinds.some((kind) => !known.has(kind))) {
			throw oneCError('INVALID_INPUT', { message: 'Choose the kinds from the list.' });
		}
		const model = await ctx.model();
		return [...model.entitySets.keys()]
			.filter((name) => kinds.length === 0 || kinds.includes(setKind(name)))
			.map((name) => ({
				json: { name, kind: setKind(name), isTabularSection: isTabularSection(model, name) },
			}));
	}
	if (operation === 'describeEntitySet') {
		const name: unknown = ctx.fn.getNodeParameter('entitySet', ctx.itemIndex);
		assertName(name);
		const model = await ctx.model();
		const type = entityTypeOf(model, name);
		// A recorder-subordinate register has its tables on <set>_RecordType and its records in RecordSet.
		const register = setKind(name).endsWith('Register');
		const functions = register
			? [...functionsOf(model, name), ...functionsOf(model, `${name}_RecordType`)]
			: functionsOf(model, name);
		return [
			{
				json: {
					name,
					kind: setKind(name),
					keys: [...type.keys],
					fields: fieldList(type.properties.filter((p) => !p.type.startsWith('Collection('))),
					tabularSections: tabularSections(model, name)
						.filter((section) => !register || section.name !== 'RecordSet')
						.map((section) => ({
							name: section.name,
							fields: fieldList(section.fields),
						})),
					functions: functions.map((fn) => ({
						name: fn.name,
						sideEffecting: fn.sideEffecting,
						params: fn.params.map((param) => ({ name: param.name, type: param.type })),
					})),
					compositeFields: [...compositeFields(type)],
				},
			},
		];
	}
	throw oneCError('INVALID_INPUT', { message: 'Unknown metadata operation.' });
};
