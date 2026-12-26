import type {
	IExecuteFunctions,
	INodeExecutionData,
	INodeType,
	INodeTypeDescription,
} from 'n8n-workflow';
import { NodeConnectionTypes } from 'n8n-workflow';
import { oneCError, toNodeError, toToolResult } from '../shared/odata/errors';
import { getModel, withFreshNames } from '../shared/odata/metadata';
import {
	assertNoAiStructure,
	assertToolAllowed,
	capToolOutput,
	isToolMode,
} from '../shared/toolMode';
import type { ActionContext, ActionRunner, ClientContext } from '../shared/types';
import { runFile, runPrintForm } from './actions/file';
import { runHttpService } from './actions/httpService';
import { runMetadata } from './actions/metadata';
import { runProduct } from './actions/product';
import { runQuery } from './actions/query';
import { runRecord } from './actions/record';
import { runRegister } from './actions/register';
import { runReport } from './actions/report';
import {
	fileProperties,
	printFormProperties,
	queryProperties,
	reportProperties,
} from './descriptions/extension';
import { httpServiceProperties } from './descriptions/httpService';
import { metadataProperties } from './descriptions/metadata';
import { productProperties } from './descriptions/product';
import { recordProperties } from './descriptions/record';
import { registerProperties } from './descriptions/register';
import { getRecordColumns, loadOptions, readCredentials } from './loadOptions';

// Operations that may change data in 1C; they need Access = Read and write (I4).
const WRITES = new Set([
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
]);

// The AI Agent shows the model an empty string for a tool call that returns no items.
const NOTHING_FOUND = { found: 0, message: 'Nothing in 1C matches the request.' };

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

export class OneC implements INodeType {
	description: INodeTypeDescription = {
		displayName: '1C:Enterprise',
		name: 'oneC',
		icon: { light: 'file:onec.svg', dark: 'file:onec.dark.svg' },
		group: ['transform'],
		// Version 2 shows fewer fields and puts the rest under Options. Workflows built with version 1 keep it.
		version: [1, 2],
		defaultVersion: 2,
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

	methods = { loadOptions, resourceMapping: { getRecordColumns } };

	async execute(this: IExecuteFunctions): Promise<INodeExecutionData[][]> {
		const items = this.getInputData();
		const toolMode = isToolMode(this);
		const output: INodeExecutionData[] = [];
		// One per credential, as the actions keep what they found in 1C under it.
		const contexts = new Map<string, IExecuteFunctions>();
		for (let i = 0; i < items.length; i++) {
			try {
				const resource = this.getNodeParameter('resource', i) as string;
				const operation = this.getNodeParameter('operation', i) as string;
				// Expressions in the credential may name another 1C for each item. n8n's request helper reads the
				// credential again to sign in, and on its own it would take that of the first item.
				const own = Object.create(this, {
					getCredentials: { value: async (name: string) => await this.getCredentials(name, i) },
				}) as IExecuteFunctions;
				const creds = await readCredentials(own);
				const fn = contexts.get(creds.cacheKey) ?? own;
				contexts.set(creds.cacheKey, fn);
				if (toolMode) {
					assertToolAllowed(resource, operation);
					assertNoAiStructure(this.getNode(), resource, operation);
				}
				if (WRITES.has(`${resource}.${operation}`) && creds.access !== 'readWrite') {
					throw oneCError('READ_ONLY');
				}
				const client: ClientContext = { fn, creds, toolMode };
				const ctx: ActionContext = {
					fn,
					itemIndex: i,
					creds,
					toolMode,
					client,
					timeZone: creds.timeZone || this.getTimezone(),
					model: async () => await getModel(client),
				};
				const run = runnerFor(resource);
				let result = await withFreshNames(client, async () => await run(ctx, operation));
				if (toolMode) {
					if (result.length === 0)
						result = [{ json: { ...NOTHING_FOUND }, pairedItem: { item: i } }];
					result = capToolOutput(result);
				}
				output.push(...result.map((item) => ({ ...item, pairedItem: { item: i } })));
			} catch (error) {
				if (toolMode) {
					output.push({ json: toToolResult(error), pairedItem: { item: i } });
				} else if (this.continueOnFail()) {
					const { message, description } = toNodeError(this, error, i, false);
					// 1C's own reason. n8n's error output takes an item only with the keys error, message, details.
					const json = description ? { error: message, details: description } : { error: message };
					output.push({ json, pairedItem: { item: i } });
				} else {
					throw toNodeError(this, error, i, false);
				}
			}
		}
		return [output];
	}
}
