import { normalizeCredentials } from '../../nodes/shared/credentials';
import { getModel } from '../../nodes/shared/odata/metadata';
import type { ActionContext, ClientContext } from '../../nodes/shared/types';
import type { ExecuteContextOptions, FakeExecuteContext } from './fake-context.cjs';
import { createExecuteContext } from './fake-context.cjs';

export interface ActionContextOptions extends ExecuteContextOptions {
	/** Default: true for nodeType 'oneCTool', else false. */
	toolMode?: boolean;
	itemIndex?: number;
}

/** The ActionContext the router builds, over a fake execute context. Needs credentials.oneCODataApi. */
export function createActionContext(opts: ActionContextOptions = {}): {
	ctx: ActionContext;
	fn: FakeExecuteContext;
} {
	const fn = createExecuteContext(opts);
	const creds = normalizeCredentials(opts.credentials?.oneCODataApi ?? {});
	const toolMode = opts.toolMode ?? opts.nodeType === 'oneCTool';
	const client: ClientContext = { fn, creds, toolMode };
	const ctx: ActionContext = {
		fn,
		root: fn,
		itemIndex: opts.itemIndex ?? 0,
		creds,
		toolMode,
		client,
		timeZone: creds.timeZone || fn.getTimezone(),
		model: () => getModel(client),
	};
	return { ctx, fn };
}
