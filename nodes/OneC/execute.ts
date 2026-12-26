import type { IExecuteFunctions, INode, INodeExecutionData } from 'n8n-workflow';
import { invalid, oneCError, toNodeError, toToolResult } from '../shared/odata/errors';
import { getModel, withFreshNames } from '../shared/odata/metadata';
import { capToolOutput, isToolMode } from '../shared/toolMode';
import type { ActionContext, ClientContext } from '../shared/types';
import { readCredentials } from './loadOptions';

/** What a version of the node allows. An operation is named `${resource}.${operation}`. */
export interface Gate {
	reads: ReadonlySet<string>;
	/** Operations that may change data in 1C; they need Access = Read and write (I4). */
	writes: ReadonlySet<string>;
	/** Refuses what an AI agent may not use or fill in. */
	assertTool(node: INode, key: string): void;
}

// The AI Agent shows the model an empty string for a tool call that returns no items.
const NOTHING_FOUND = { found: 0, message: 'Nothing in 1C matches the request.' };

/** Runs the operation of each input item, the same way in every version of the node. */
export async function runItems(
	fn: IExecuteFunctions,
	gate: Gate,
	run: (ctx: ActionContext, resource: string, operation: string) => Promise<INodeExecutionData[]>,
): Promise<INodeExecutionData[][]> {
	const items = fn.getInputData();
	const toolMode = isToolMode(fn);
	const output: INodeExecutionData[] = [];
	// One per credential, as the actions keep what they found in 1C under it.
	const roots = new Map<string, IExecuteFunctions>();
	for (let i = 0; i < items.length; i++) {
		try {
			const resource = fn.getNodeParameter('resource', i) as string;
			const operation = fn.getNodeParameter('operation', i) as string;
			// Expressions in the credential may name another 1C for each item. n8n's request helper reads the
			// credential again to sign in, and on its own it would take that of the first item.
			const own = Object.create(fn, {
				getCredentials: { value: async (name: string) => await fn.getCredentials(name, i) },
			}) as IExecuteFunctions;
			const creds = await readCredentials(own);
			const root = roots.get(creds.cacheKey) ?? own;
			roots.set(creds.cacheKey, root);
			const key = `${resource}.${operation}`;
			if (toolMode) gate.assertTool(fn.getNode(), key);
			// The actions know operations of other versions too, which this gate does not.
			if (!gate.reads.has(key) && !gate.writes.has(key)) throw invalid('Unknown operation.');
			if (gate.writes.has(key) && creds.access !== 'readWrite') throw oneCError('READ_ONLY');
			const client: ClientContext = { fn: root, creds, toolMode };
			const ctx: ActionContext = {
				fn: root,
				root,
				itemIndex: i,
				creds,
				toolMode,
				client,
				timeZone: creds.timeZone || fn.getTimezone(),
				model: async () => await getModel(client),
			};
			let result = await withFreshNames(client, async () => await run(ctx, resource, operation));
			if (toolMode) {
				if (result.length === 0) result = [{ json: { ...NOTHING_FOUND }, pairedItem: { item: i } }];
				result = capToolOutput(result);
			}
			output.push(...result.map((item) => ({ ...item, pairedItem: { item: i } })));
		} catch (error) {
			if (toolMode) {
				output.push({ json: toToolResult(error), pairedItem: { item: i } });
			} else if (fn.continueOnFail()) {
				const { message, description } = toNodeError(fn, error, i, false);
				// 1C's own reason. n8n's error output takes an item only with the keys error, message, details.
				const json = description ? { error: message, details: description } : { error: message };
				output.push({ json, pairedItem: { item: i } });
			} else {
				throw toNodeError(fn, error, i, false);
			}
		}
	}
	return [output];
}
