import type { ActionContext, FilterRow, ODataModel } from '../types';

type Row = Record<string, unknown>;

/** A field given with dots, such as Контрагент.ИНН. */
export interface FieldPath {
	odata: string;
	type: string;
	set: string;
	field: string;
	to?: string;
	mixed: boolean;
	table?: string;
}

/** `types` are the fields allowed as the first step: those of the object, or of a virtual table of the register `set`. */
export const fieldPath: (
	ctx: ActionContext,
	model: ODataModel,
	set: string,
	types: Map<string, string>,
	name: string,
	label: string,
) => Promise<FieldPath> = async () => {
	throw new Error('Not built yet');
};

/** Fields checked, names of linked records turned into keys, empty and notEmpty into eq and ne with 1C's empty value. */
export const resolveFilters: (
	ctx: ActionContext,
	model: ODataModel,
	set: string,
	types: Map<string, string>,
	rows: Row[],
) => Promise<{ rows: FilterRow[]; onTables: boolean }> = async () => {
	throw new Error('Not built yet');
};
