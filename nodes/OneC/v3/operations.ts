import type { INodeExecutionData } from 'n8n-workflow';
import type { ActionContext } from '../../shared/types';
import { getProducts } from './product';
import {
	changeState,
	create,
	createOrUpdate,
	get,
	getMany,
	print,
	saveTogether,
	update,
} from './records';
import { deleteRow, getRows, saveRow } from './registers';
import {
	callHttpService,
	checkConnection,
	describe,
	downloadFile,
	getEventLog,
	getFiles,
	publishObjects,
	runCommand,
	runQuery,
	runReport,
	uploadFile,
} from './rest';

/** Operations that may change data in 1C; they need Access = Read and write (I4). */
export const WRITES: ReadonlySet<string> = new Set([
	'file.upload',
	'record.changeState',
	'record.create',
	'record.createOrUpdate',
	'record.saveTogether',
	'record.update',
	'register.deleteRow',
	'register.saveRow',
	'system.callHttpService',
	'system.publishObjects',
	'system.runCommand',
]);

export const READS: ReadonlySet<string> = new Set([
	'file.download',
	'file.getMany',
	'product.getMany',
	'record.get',
	'record.getMany',
	'record.print',
	'register.getRows',
	'report.run',
	'system.checkConnection',
	'system.describe',
	'system.getEventLog',
	'system.runQuery',
]);

export const OPERATIONS: Record<string, (ctx: ActionContext) => Promise<INodeExecutionData[]>> = {
	'file.download': downloadFile,
	'file.getMany': getFiles,
	'file.upload': uploadFile,
	'product.getMany': getProducts,
	'record.changeState': changeState,
	'record.create': create,
	'record.createOrUpdate': createOrUpdate,
	'record.get': get,
	'record.getMany': getMany,
	'record.print': print,
	'record.saveTogether': saveTogether,
	'record.update': update,
	'register.deleteRow': deleteRow,
	'register.getRows': getRows,
	'register.saveRow': saveRow,
	'report.run': runReport,
	'system.callHttpService': callHttpService,
	'system.checkConnection': checkConnection,
	'system.describe': describe,
	'system.getEventLog': getEventLog,
	'system.publishObjects': publishObjects,
	'system.runCommand': runCommand,
	'system.runQuery': runQuery,
};
