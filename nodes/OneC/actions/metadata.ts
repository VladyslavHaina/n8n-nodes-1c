import type { IDataObject } from 'n8n-workflow';
import { version as NODE_VERSION } from '../../../package.json';
import { extensionRequest } from '../../shared/extension';
import { isRow, NOTHING_PUBLISHED, OneCError, oneCError } from '../../shared/odata/errors';
import { isForm } from '../../shared/odata/links';
import { nowLocal } from '../../shared/odata/literals';
import {
	compositeFields,
	entityTypeOf,
	forgetModel,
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

/** The version of the 1C extension that this node was built with. */
const EXTENSION_VERSION = '1.2.0';
const CLOCK_TOLERANCE_MS = 5 * 60_000;
const NO_CLOCK =
	'The time zone could not be checked: make one test document and look at its time in 1C.';
const CAPABILITY_NAMES: Record<string, string> = {
	batch: 'Save Several Together',
	commands: 'Commands',
	events: 'The trigger by events',
	files: 'Files',
	pdf: 'PDF files',
	printForms: 'Print forms',
};

function reasonOf(error: unknown): string {
	if (!(error instanceof OneCError)) throw error;
	return [error.message, error.oneCMessage].filter(Boolean).join(' ');
}

/** What works with this 1C, read from 1C at this moment, and in `problems` what does not and what to do about it. */
async function checkConnection(ctx: ActionContext): Promise<IDataObject> {
	const { access, connectorKey } = ctx.creds;
	forgetModel(ctx.client);
	// Without a web server 1C has no OData, but the extension still answers.
	const info = await extensionRequest(ctx.client, 'GET', 'info').catch((error: unknown) => {
		reasonOf(error);
		return error as OneCError;
	});
	const kinds: Record<string, number> = {};
	const problems: string[] = [];
	const model = await ctx.model().catch((error: unknown) => {
		if (info instanceof OneCError) throw error;
		problems.push(`Records, registers and products do not work. ${reasonOf(error)}`);
		return undefined;
	});
	for (const name of model?.entitySets.keys() ?? []) {
		if (model && !isTabularSection(model, name)) {
			kinds[setKind(name)] = (kinds[setKind(name)] ?? 0) + 1;
		}
	}
	if (model?.entitySets.size === 0) problems.push(NOTHING_PUBLISHED);
	let extension: Record<string, unknown>;
	if (info instanceof OneCError) {
		const reason = reasonOf(info);
		const what = 'Queries, reports, print forms, files and events do not work.';
		problems.push(`${what}${isForm(ctx) ? ` ${NO_CLOCK}` : ''} ${reason}`);
		// Only a missing answer means that it is not there; without the role, for example, it is.
		extension = { ...(info.code === 'CONFIGURATION' ? { installed: false } : {}), reason };
	} else {
		problems.push(...extensionProblems(ctx, info));
		extension = { installed: true, ...info };
	}
	return {
		access,
		connection: connectorKey === undefined ? 'direct' : 'connector',
		nodeVersion: NODE_VERSION,
		publishedObjects: kinds,
		extension: extension as IDataObject,
		problems,
	};
}

/** An older extension leaves out what it does not know, and then nothing is said about it. */
function extensionProblems(ctx: ActionContext, info: Record<string, unknown>): string[] {
	const problems: string[] = [];
	const version = String(info.version);
	if (version.localeCompare(EXTENSION_VERSION, 'en', { numeric: true }) < 0) {
		problems.push(
			`The extension in 1C is version ${version}, and this node was built for ${EXTENSION_VERSION}. Update the extension.`,
		);
	}
	const objects = isRow(info.objects) ? info.objects : {};
	if (objects.published !== 0 && objects.readable === 0) {
		problems.push(
			'The 1C user may read none of the published objects. Ask your 1C partner to give the user a role for them.',
		);
	} else if (
		objects.published !== 0 &&
		objects.writable === 0 &&
		ctx.creds.access === 'readWrite'
	) {
		problems.push(
			'The credential allows changes, but the 1C user may change none of the published objects. Ask your 1C partner to give the user a role for them.',
		);
	}
	if (info.userInList === false) {
		problems.push(
			'The 1C user is not in the list Users of this configuration, so printing, files and some saves fail. Create the user there, not in Designer.',
		);
	}
	const distributed = isRow(info.distributed) ? info.distributed : {};
	// 1C shows the mark only to an administrator while Safe mode is on, so it can be unknown.
	if (distributed.extensionsInExchange === true && distributed.usedInDistributed !== true) {
		problems.push(
			'This is a distributed base that passes extensions to its other bases, and 1C stops that exchange while the extension n8n_Polidataverse is not marked for it. Make sure that "Use in distributed infobase" is ticked for it in the list of extensions.',
		);
	}
	for (const [name, capability] of Object.entries(
		isRow(info.capabilities) ? info.capabilities : {},
	)) {
		if (!isRow(capability) || typeof capability.reason !== 'string') continue;
		// A configuration without reports, print forms or files is a fact, not a fault.
		if (capability.available === true || name === 'events' || name === 'pdf') {
			problems.push(`${CAPABILITY_NAMES[name] ?? name}: ${capability.reason}`);
		}
	}
	return [...problems, ...clockProblem(ctx, info.time)];
}

function clockProblem({ timeZone, creds }: ActionContext, time: unknown): string[] {
	const here = nowLocal(timeZone);
	const apart = Math.abs(Date.parse(`${String(time)}Z`) - Date.parse(`${here}Z`));
	if (!(apart > CLOCK_TOLERANCE_MS)) return [];
	const advice = creds.timeZone
		? 'Correct 1C Time Zone in the credential, or the clock of the 1C server.'
		: 'Fill in 1C Time Zone in the credential, or correct the clock of the 1C server.';
	return [
		`The clock of 1C shows ${String(time)}, but in the time zone ${timeZone}, which n8n uses for 1C, it is ${here}. Documents and prices would get the wrong time. ${advice}`,
	];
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
