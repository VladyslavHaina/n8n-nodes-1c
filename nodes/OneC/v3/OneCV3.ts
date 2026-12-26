import type {
	IExecuteFunctions,
	INodeExecutionData,
	INodeType,
	INodeTypeBaseDescription,
	INodeTypeDescription,
} from 'n8n-workflow';
import { NodeConnectionTypes } from 'n8n-workflow';
import { oneCError } from '../../shared/odata/errors';
import { assertToolForm } from '../../shared/toolMode';
import type { Gate } from '../execute';
import { runItems } from '../execute';
import { NOT_A_TOOL } from './common';
import { listSearch, loadOptions, resourceMapping } from './lists';
import { OPERATIONS, WRITES } from './operations';
import {
	fileProperties,
	productProperties,
	registerProperties,
	reportProperties,
	systemProperties,
} from './other';
import { recordProperties } from './record';

const GATE: Gate = { writes: WRITES, assertTool: assertToolForm };

/** Version 3: a form for people who do not know 1C. It runs the actions of versions 1 and 2. */
export class OneCV3 implements INodeType {
	description: INodeTypeDescription;

	constructor(baseDescription: INodeTypeBaseDescription) {
		this.description = {
			...baseDescription,
			// A list: to a default version that is a number n8n adds Custom API Call, which our credential refuses.
			version: [3],
			subtitle: '={{ $parameter["operation"] + ": " + $parameter["resource"] }}',
			defaults: { name: '1C:Enterprise' },
			usableAsTool: true,
			inputs: [NodeConnectionTypes.Main],
			outputs: [NodeConnectionTypes.Main],
			credentials: [{ name: 'oneCODataApi', required: true }],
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
							description: 'Files attached to records',
							displayOptions: NOT_A_TOOL,
						},
						{
							name: 'Product',
							value: 'product',
							description: 'Products with their stock and price',
						},
						{
							name: 'Record',
							value: 'record',
							description: 'Orders, invoices, customers, items: every document and catalog of 1C',
						},
						{
							name: 'Register',
							value: 'register',
							description: 'Stock, debts, sales totals, prices and currency rates',
						},
						{
							name: 'Report',
							value: 'report',
							description: 'The reports of 1C as rows, PDF or Excel',
						},
						{
							name: 'System',
							value: 'system',
							description:
								'For whoever looks after 1C: check the connection, run a query or a command, publish objects',
						},
					],
					default: 'record',
				},
				...recordProperties,
				...productProperties,
				...registerProperties,
				...reportProperties,
				...fileProperties,
				...systemProperties,
			],
		};
	}

	methods = { loadOptions, listSearch, resourceMapping };

	async execute(this: IExecuteFunctions): Promise<INodeExecutionData[][]> {
		return await runItems(this, GATE, async (ctx, resource, operation) => {
			const run = OPERATIONS[`${resource}.${operation}`];
			if (run === undefined) throw oneCError('INVALID_INPUT', { message: 'Unknown operation.' });
			return await run(ctx);
		});
	}
}
