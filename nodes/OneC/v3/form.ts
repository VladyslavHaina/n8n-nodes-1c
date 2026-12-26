import type { INodeExecutionData } from 'n8n-workflow';
import type { ObjectInfo } from '../../shared/describe';
import type { ActionContext, ActionRunner } from '../../shared/types';
import type { Row } from '../actions/common';

/** A field of the form: Options first, then the form itself. Unwraps n8n's picker. */
export const field: (ctx: ActionContext, name: string, fallback?: unknown) => unknown = () => {
	throw new Error('Not built yet');
};

/** The chosen period as naive date-times of 1C. */
export const periodOf: (ctx: ActionContext) => { start?: string; end?: string } = () => {
	throw new Error('Not built yet');
};

/** The Fields form: those of the record, and its tables put together from their columns. */
export const formData: (
	ctx: ActionContext,
	parameter: string,
) => {
	data: Row;
	match: string[];
	sourceId?: unknown;
	added: Record<string, unknown>;
	rows: Record<string, number>;
} = () => {
	throw new Error('Not built yet');
};

export const simplify: (row: Row, info: ObjectInfo) => Row = () => {
	throw new Error('Not built yet');
};

/**
 * Runs a runner of versions 1 and 2 with these parameters. `raw` holds the same as typed, for the checks that must
 * know an expression from a fixed value.
 */
export const runOld: (
	ctx: ActionContext,
	runner: ActionRunner,
	operation: string,
	values: Row,
	raw?: Row,
) => Promise<INodeExecutionData[]> = async () => {
	throw new Error('Not built yet');
};
