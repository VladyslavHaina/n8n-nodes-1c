import type { INodeExecutionData } from 'n8n-workflow';
import type { ActionContext } from '../../shared/types';

type Operation = (ctx: ActionContext) => Promise<INodeExecutionData[]>;

export const get: Operation = async () => {
	throw new Error('Not built yet');
};

export const getMany: Operation = async () => {
	throw new Error('Not built yet');
};

export const create: Operation = async () => {
	throw new Error('Not built yet');
};

export const createOrUpdate: Operation = async () => {
	throw new Error('Not built yet');
};

export const update: Operation = async () => {
	throw new Error('Not built yet');
};

export const changeState: Operation = async () => {
	throw new Error('Not built yet');
};

export const saveTogether: Operation = async () => {
	throw new Error('Not built yet');
};

export const print: Operation = async () => {
	throw new Error('Not built yet');
};
