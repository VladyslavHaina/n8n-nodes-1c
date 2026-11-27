import type {
	IExecuteFunctions,
	INodeExecutionData,
	INodeType,
	INodeTypeDescription,
} from 'n8n-workflow';
import { NodeConnectionTypes } from 'n8n-workflow';
import { oneCError, toNodeError, toToolResult } from '../shared/odata/errors';
import { getModel } from '../shared/odata/metadata';
import {
	assertNoAiStructure,
	assertToolAllowed,
	capToolOutput,
	isToolMode,
} from '../shared/toolMode';
import type { ActionContext, ActionRunner, ClientContext, OneCCredentials } from '../shared/types';
import { runHttpService } from './actions/httpService';
import { runMetadata } from './actions/metadata';
import { runProduct } from './actions/product';
import { runRecord } from './actions/record';
import { runRegister } from './actions/register';
import { httpServiceProperties } from './descriptions/httpService';
import { metadataProperties } from './descriptions/metadata';
import { productProperties } from './descriptions/product';
import { recordProperties } from './descriptions/record';
import { registerProperties } from './descriptions/register';
import { loadOptions, readCredentials } from './loadOptions';

// Operations that may change data in 1C; they need Access = Read and write (I4).
const WRITES = new Set([
	'record.create',
	'record.update',
	'record.setDeletionMark',
	'record.post',
	'record.unpost',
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
		version: 1,
		subtitle: '={{$parameter["operation"] + ": " + $parameter["resource"]}}',
		description:
			'Read and write catalogs, documents, registers, stock and prices of 1C:Enterprise 8.3 over its standard OData interface',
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
						name: 'Product',
						value: 'product',
						description: 'Stock and price of products, for chat bots',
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
				],
				default: 'record',
			},
			...recordProperties,
			...registerProperties,
			...productProperties,
			...metadataProperties,
			...httpServiceProperties,
		],
	};

	methods = { loadOptions };

	async execute(this: IExecuteFunctions): Promise<INodeExecutionData[][]> {
		const items = this.getInputData();
		const toolMode = isToolMode(this);
		const output: INodeExecutionData[] = [];
		// Read once per execution, on the first item, so its failure is handled like any item error.
		let credentials: Promise<OneCCredentials> | undefined;
		for (let i = 0; i < items.length; i++) {
			try {
				const resource = this.getNodeParameter('resource', i) as string;
				const operation = this.getNodeParameter('operation', i) as string;
				credentials ??= readCredentials(this);
				const creds = await credentials;
				if (toolMode) {
					assertToolAllowed(resource, operation);
					assertNoAiStructure(this.getNode(), resource, operation);
				}
				if (WRITES.has(`${resource}.${operation}`) && creds.access !== 'readWrite') {
					throw oneCError('READ_ONLY');
				}
				const client: ClientContext = { fn: this, creds, toolMode };
				const ctx: ActionContext = {
					fn: this,
					itemIndex: i,
					creds,
					toolMode,
					client,
					model: async () => await getModel(client),
				};
				let result = await runnerFor(resource)(ctx, operation);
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
