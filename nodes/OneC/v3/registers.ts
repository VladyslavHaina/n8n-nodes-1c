import type { INodeExecutionData } from 'n8n-workflow';
import type { ActionContext } from '../../shared/types';

type Operation = (ctx: ActionContext) => Promise<INodeExecutionData[]>;

export const getRows: Operation = async () => {
	throw new Error('Not built yet');
};

export const saveRow: Operation = async () => {
	throw new Error('Not built yet');
};

export const deleteRow: Operation = async () => {
	throw new Error('Not built yet');
};
