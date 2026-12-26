import type { INodeExecutionData } from 'n8n-workflow';
import type { ActionContext } from '../../shared/types';

type Operation = (ctx: ActionContext) => Promise<INodeExecutionData[]>;

export const downloadFile: Operation = async () => {
	throw new Error('Not built yet');
};

export const getFiles: Operation = async () => {
	throw new Error('Not built yet');
};

export const uploadFile: Operation = async () => {
	throw new Error('Not built yet');
};

export const runReport: Operation = async () => {
	throw new Error('Not built yet');
};

export const callHttpService: Operation = async () => {
	throw new Error('Not built yet');
};

export const checkConnection: Operation = async () => {
	throw new Error('Not built yet');
};

export const describe: Operation = async () => {
	throw new Error('Not built yet');
};

export const getEventLog: Operation = async () => {
	throw new Error('Not built yet');
};

export const publishObjects: Operation = async () => {
	throw new Error('Not built yet');
};

export const runCommand: Operation = async () => {
	throw new Error('Not built yet');
};

export const runQuery: Operation = async () => {
	throw new Error('Not built yet');
};
