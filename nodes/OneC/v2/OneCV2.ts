import type {
	IExecuteFunctions,
	INodeExecutionData,
	INodeType,
	INodeTypeBaseDescription,
	INodeTypeDescription,
} from 'n8n-workflow';
import { NodeConnectionTypes } from 'n8n-workflow';
import { oneCError } from '../../shared/odata/errors';
import { assertNoAiStructure, assertToolAllowed } from '../../shared/toolMode';
import type { ActionRunner } from '../../shared/types';
import { runFile, runPrintForm } from '../actions/file';
import { runHttpService } from '../actions/httpService';
import { runMetadata } from '../actions/metadata';
import { runProduct } from '../actions/product';
import { runQuery } from '../actions/query';
import { runRecord } from '../actions/record';
import { runRegister } from '../actions/register';
import { runReport } from '../actions/report';
import {
	fileProperties,
	printFormProperties,
	queryProperties,
	reportProperties,
} from '../descriptions/extension';
import { httpServiceProperties } from '../descriptions/httpService';
import { metadataProperties } from '../descriptions/metadata';
import { productProperties } from '../descriptions/product';
import { recordProperties } from '../descriptions/record';
import { registerProperties } from '../descriptions/register';
import type { Gate } from '../execute';
import { runItems } from '../execute';
import { getRecordColumns, loadOptions } from '../loadOptions';

const GATE: Gate = {
	reads: new Set([
		'record.get',
		'record.getMany',
		'record.search',
		'register.getRecords',
		'register.sliceLast',
		'register.sliceFirst',
		'register.balance',
		'register.turnovers',
		'register.balanceAndTurnovers',
		'product.checkAvailability',
		'query.run',
		'report.getMany',
		'report.describe',
		'report.run',
		'printForm.getMany',
		'printForm.print',
		'file.getMany',
		'file.download',
		'metadata.checkConnection',
		'metadata.listEntitySets',
		'metadata.describeEntitySet',
	]),
	writes: new Set([
		'record.create',
		'record.update',
		'record.setDeletionMark',
		'record.post',
		'record.unpost',
		'record.saveTogether',
		'register.saveRow',
		'register.deleteRow',
		'file.upload',
		'httpService.call',
	]),
	assertTool(node, key) {
		const [resource, operation] = key.split('.');
		assertToolAllowed(resource, operation);
		assertNoAiStructure(node, resource, operation);
	},
};

function runnerFor(resource: string): ActionRunner {
	switch (resource) {
		case 'record':
			return runRecord;
		case 'register':
			return runRegister;
		case 'product':
			return runProduct;
		case 'query':
			return runQuery;
		case 'report':
			return runReport;
		case 'printForm':
			return runPrintForm;
		case 'file':
			return runFile;
		case 'metadata':
			return runMetadata;
		case 'httpService':
			return runHttpService;
		default:
			throw oneCError('INVALID_INPUT', { message: 'Unknown resource.' });
	}
}

/** Versions 1 and 2. Workflows built with them keep their fields and their results. */
export class OneCV2 implements INodeType {
	description: INodeTypeDescription;

	constructor(baseDescription: INodeTypeBaseDescription) {
		this.description = {
			...baseDescription,
			version: [1, 2],
			subtitle: '={{$parameter["operation"] + ": " + $parameter["resource"]}}',
			description:
				'Read and write catalogs, documents, registers, stock and prices of 1C:Enterprise 8.3; with the free 1C extension also reports, print forms, files and queries',
			defaults: {
				name: '1C:Enterprise',
			},
			usableAsTool: true,
			inputs: [NodeConnectionTypes.Main],
			outputs: [NodeConnectionTypes.Main],
			credentials: [
				{
					name: 'oneCODataApi',
					required: true,
				},
			],
			properties: [
				{
					displayName: 'Resource',
					name: 'resource',
					type: 'options',
					noDataExpression: true,
					options: [
						{
							name: 'File',
							value: 'file',
							description: 'Files attached to records (needs the 1C extension)',
						},
						{
							name: 'HTTP Service',
							value: 'httpService',
							description: 'A custom HTTP service of the same publication (normal workflows only)',
						},
						{
							name: 'Metadata',
							value: 'metadata',
							description: 'The objects and fields the publication offers',
						},
						{
							name: 'Print Form',
							value: 'printForm',
							description: 'Invoices and other forms as PDF or Excel (needs the 1C extension)',
						},
						{
							name: 'Product',
							value: 'product',
							description: 'Stock and price of products, for chat bots',
						},
						{
							name: 'Query',
							value: 'query',
							description: 'Any data, with a query in the 1C language (needs the 1C extension)',
						},
						{
							name: 'Record',
							value: 'record',
							description: 'Catalog items, documents and other reference objects',
						},
						{
							name: 'Register',
							value: 'register',
							description: 'Information, accumulation and accounting registers',
						},
						{
							name: 'Report',
							value: 'report',
							description: 'The reports of 1C as rows, PDF or Excel (needs the 1C extension)',
						},
					],
					default: 'record',
				},
				...recordProperties,
				...registerProperties,
				...productProperties,
				...queryProperties,
				...reportProperties,
				...printFormProperties,
				...fileProperties,
				...metadataProperties,
				...httpServiceProperties,
			],
		};
	}

	methods = { loadOptions, resourceMapping: { getRecordColumns } };

	async execute(this: IExecuteFunctions): Promise<INodeExecutionData[][]> {
		return await runItems(
			this,
			GATE,
			async (ctx, resource, operation) => await runnerFor(resource)(ctx, operation),
		);
	}
}
