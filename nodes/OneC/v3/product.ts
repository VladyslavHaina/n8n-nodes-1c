import type { INodeExecutionData } from 'n8n-workflow';
import type { ActionContext } from '../../shared/types';

type Operation = (ctx: ActionContext) => Promise<INodeExecutionData[]>;

export const getProducts: Operation = async () => {
	throw new Error('Not built yet');
};
