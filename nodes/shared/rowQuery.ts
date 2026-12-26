import type { FieldPath } from './odata/path';
import type { ActionContext, FilterRow, ODataModel } from './types';

export interface RowQuery {
	combine: 'and' | 'or';
	search?: { text: string; fields: string[] };
	sort: Array<{ path: FieldPath; direction: 'asc' | 'desc' }>;
	includeDeleted: boolean;
	includeFolders: boolean;
	limit: number;
	skip: number;
}

/** The keys of the records that meet conditions on the rows of their tables, found with one query of the extension. */
export const keysByRows: (
	ctx: ActionContext,
	model: ODataModel,
	set: string,
	rows: FilterRow[],
	q: RowQuery,
) => Promise<{ keys: string[]; more: boolean }> = async () => {
	throw new Error('Not built yet');
};
