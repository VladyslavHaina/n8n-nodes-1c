import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import type { INodeProperties } from 'n8n-workflow';
import * as file from '../../nodes/OneC/actions/file';
import * as httpService from '../../nodes/OneC/actions/httpService';
import * as metadata from '../../nodes/OneC/actions/metadata';
import * as product from '../../nodes/OneC/actions/product';
import * as query from '../../nodes/OneC/actions/query';
import * as record from '../../nodes/OneC/actions/record';
import * as register from '../../nodes/OneC/actions/register';
import * as report from '../../nodes/OneC/actions/report';
import { OneC } from '../../nodes/OneC/OneC.node';
import { OneCTrigger } from '../../nodes/OneCTrigger/OneCTrigger.node';
import { MESSAGES } from '../../nodes/shared/odata/errors';
import { STRUCTURAL, TOOL_OPERATIONS } from '../../nodes/shared/toolMode';
import { createExecuteContext } from '../helpers/fake-context.cjs';

const ROOT = join(__dirname, '../../..');

// The parameters an AI agent may fill (the [V] parameters of design section 7).
const VALUE_PARAMETERS = [
	'key',
	'limit',
	'maxProducts',
	'searchText',
	'idempotencyKey',
	'expectedDataVersion',
	'period',
	'startPeriod',
	'endPeriod',
];

const WRITES = [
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
];

const properties = new OneC().description.properties;

function allows(values: unknown, value: string): boolean {
	return values === undefined || (Array.isArray(values) && values.includes(value));
}

function shownFor(property: INodeProperties, resource: string, operation: string): boolean {
	const show = property.displayOptions?.show;
	const hide = property.displayOptions?.hide;
	return (
		allows(show?.resource, resource) &&
		allows(show?.operation, operation) &&
		!(hide?.resource?.includes(resource) ?? false) &&
		!(hide?.operation?.includes(operation) ?? false)
	);
}

/** `${resource}.${operation}` for every operation option of the OneC description. */
function operations(): string[] {
	return properties
		.filter((property) => property.name === 'operation')
		.flatMap((property) => {
			const [resource] = property.displayOptions?.show?.resource ?? [];
			return (property.options ?? []).flatMap((option) =>
				'value' in option ? [`${String(resource)}.${String(option.value)}`] : [],
			);
		});
}

function loadOptionsMethods(list: INodeProperties[]): string[] {
	return list.flatMap((property) => [
		...(property.typeOptions?.loadOptionsMethod ? [property.typeOptions.loadOptionsMethod] : []),
		...(property.options ?? []).flatMap((option) =>
			'values' in option
				? loadOptionsMethods(option.values)
				: 'type' in option
					? loadOptionsMethods([option])
					: [],
		),
	]);
}

test('every structural parameter is shown for its resource and operation', () => {
	assert.deepEqual(Object.keys(STRUCTURAL).sort(), [...TOOL_OPERATIONS].sort());
	for (const [key, names] of Object.entries(STRUCTURAL)) {
		const [resource, operation] = key.split('.');
		for (const name of names) {
			assert.ok(
				properties.some((p) => p.name === name && shownFor(p, resource, operation)),
				`${key}: ${name}`,
			);
		}
	}
});

test('the values an AI agent may fill are never structural', () => {
	for (const [key, names] of Object.entries(STRUCTURAL)) {
		for (const name of VALUE_PARAMETERS) assert.ok(!names.includes(name), `${key}: ${name}`);
	}
});

test('every load-options method a description names exists on its node', () => {
	for (const node of [new OneC(), new OneCTrigger()]) {
		const methods = Object.keys(node.methods.loadOptions);
		const named = loadOptionsMethods(node.description.properties);
		assert.ok(named.length > 0, node.description.name);
		for (const method of named)
			assert.ok(methods.includes(method), `${node.description.name}: ${method}`);
	}
});

test('every product parameter is structural or a value an AI agent may fill', () => {
	const structural = STRUCTURAL['product.checkAvailability'];
	for (const property of properties.filter((p) => shownFor(p, 'product', 'checkAvailability'))) {
		const { name } = property;
		// Everything in the Options list of version 2 is structural.
		assert.ok(
			structural.includes(name) || VALUE_PARAMETERS.includes(name) || name === 'options',
			name,
		);
	}
});

test('the write gate covers exactly the operations that can change data in 1C', async (t) => {
	const ran = async () => [{ json: { ran: true } }];
	t.mock.method(record, 'runRecord', ran);
	t.mock.method(register, 'runRegister', ran);
	t.mock.method(product, 'runProduct', ran);
	t.mock.method(metadata, 'runMetadata', ran);
	t.mock.method(httpService, 'runHttpService', ran);
	t.mock.method(query, 'runQuery', ran);
	t.mock.method(report, 'runReport', ran);
	t.mock.method(file, 'runPrintForm', ran);
	t.mock.method(file, 'runFile', ran);
	const gated: string[] = [];
	for (const key of operations()) {
		const [resource, operation] = key.split('.');
		const fn = createExecuteContext({
			continueOnFail: true,
			parameters: { resource, operation },
			credentials: {
				oneCODataApi: { baseUrl: 'https://1c.example.test/trade', username: 'n8n', access: 'read' },
			},
		});
		const [[item]] = await new OneC().execute.call(fn);
		if (item.json.error === MESSAGES.READ_ONLY) gated.push(key);
		else assert.deepEqual(item.json, { ran: true }, key);
		assert.equal(fn.requests.length, 0, key);
	}
	assert.deepEqual(gated.sort(), [...WRITES].sort());
});

test('package.json names a source file for every node and credential', () => {
	const { n8n } = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as {
		n8n: { nodes: string[]; credentials: string[] };
	};
	assert.ok(n8n.nodes.length > 0 && n8n.credentials.length > 0);
	for (const built of [...n8n.nodes, ...n8n.credentials]) {
		assert.match(built, /^dist\/.+\.js$/);
		const source = built.replace(/^dist\//, '').replace(/\.js$/, '.ts');
		assert.ok(existsSync(join(ROOT, source)), source);
	}
});

test('every node codex has resources, without which n8n drops the codex and its categories', () => {
	const { n8n } = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as {
		n8n: { nodes: string[] };
	};
	for (const built of n8n.nodes) {
		const file = built.replace(/^dist\//, '').replace(/\.js$/, '.json');
		const codex = JSON.parse(readFileSync(join(ROOT, file), 'utf8')) as { resources?: unknown };
		// n8n's DirectoryLoader.getCodex destructures resources, and a throw there skips the codex.
		assert.ok(typeof codex.resources === 'object' && codex.resources !== null, file);
	}
});
