import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import type { INode, INodeParameters, INodeProperties, INodeType } from 'n8n-workflow';
import { NodeHelpers } from 'n8n-workflow';
import * as file from '../../nodes/OneC/actions/file';
import * as httpService from '../../nodes/OneC/actions/httpService';
import * as metadata from '../../nodes/OneC/actions/metadata';
import * as product from '../../nodes/OneC/actions/product';
import * as query from '../../nodes/OneC/actions/query';
import * as record from '../../nodes/OneC/actions/record';
import * as register from '../../nodes/OneC/actions/register';
import * as report from '../../nodes/OneC/actions/report';
import { OPERATIONS, READS, WRITES as WRITES_V3 } from '../../nodes/OneC/v3/operations';
import { OneCTrigger } from '../../nodes/OneCTrigger/OneCTrigger.node';
import { MESSAGES } from '../../nodes/shared/odata/errors';
import { assertToolForm, STRUCTURAL, TOOL_OPERATIONS } from '../../nodes/shared/toolMode';
import { createExecuteContext } from '../helpers/fake-context.cjs';
import { oneCV2, oneCV3 } from '../helpers/one-c.cjs';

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

const properties = oneCV2.description.properties;
const propertiesV3 = oneCV3.description.properties;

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

/** `${resource}.${operation}` for every operation option of a version of the node. */
function operations(list: INodeProperties[]): string[] {
	return list
		.filter((property) => property.name === 'operation')
		.flatMap((property) => {
			const [resource] = property.displayOptions?.show?.resource ?? [];
			return (property.options ?? []).flatMap((option) =>
				'value' in option ? [`${String(resource)}.${String(option.value)}`] : [],
			);
		});
}

/** The versions of a node, oldest first, also of a node that has only one class. */
function versions(node: INodeType | { nodeVersions: Record<string, INodeType> }): INodeType[] {
	return 'nodeVersions' in node ? [...new Set(Object.values(node.nodeVersions))] : [node];
}

/** The names under a key such as loadOptionsMethod, wherever a description has it. */
function named(key: string, part: unknown): string[] {
	if (part === null || typeof part !== 'object') return [];
	return Object.entries(part).flatMap(([name, value]) =>
		name === key ? [String(value)] : named(key, value),
	);
}

const sha256 = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

test('versions 1 and 2 of the node and version 1 of the trigger look as in 0.4.0', () => {
	const { defaultVersion, properties: fields, ...head } = oneCV2.description;
	assert.equal(defaultVersion, 3);
	// A list, or n8n offers Custom API Call in every menu of the default version.
	assert.deepEqual(oneCV3.description.version, [3]);
	assert.deepEqual(head, {
		displayName: '1C:Enterprise',
		name: 'oneC',
		icon: { light: 'file:onec.svg', dark: 'file:onec.dark.svg' },
		group: ['transform'],
		version: [1, 2],
		subtitle: '={{$parameter["operation"] + ": " + $parameter["resource"]}}',
		description:
			'Read and write catalogs, documents, registers, stock and prices of 1C:Enterprise 8.3; with the free 1C extension also reports, print forms, files and queries',
		defaults: { name: '1C:Enterprise' },
		usableAsTool: true,
		inputs: ['main'],
		outputs: ['main'],
		credentials: [{ name: 'oneCODataApi', required: true }],
	});
	assert.equal(sha256(fields), '67c405c0809b03d6c9fedc4c39cdec90b96686564d40e728287e2a400e56c045');
	const [trigger] = versions(new OneCTrigger());
	assert.equal(
		sha256(trigger.description.properties),
		'1b6b255bd52a07bbce2d4859afee869a58c0c1d9f56c694cc9f234d33b864e90',
	);
});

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

test('every method that a description names exists on its version of the node', () => {
	const nodes: INodeType[] = [oneCV2, oneCV3, ...versions(new OneCTrigger())];
	for (const node of nodes) {
		const { version, name, properties: fields } = node.description;
		for (const [key, methods] of [
			['loadOptionsMethod', node.methods?.loadOptions],
			['searchListMethod', node.methods?.listSearch],
			['resourceMapperMethod', node.methods?.resourceMapping],
		] as const) {
			for (const method of named(key, fields)) {
				assert.ok(methods?.[method], `${name} ${String(version)}: ${method}`);
			}
		}
		assert.ok(named('loadOptionsMethod', fields).length > 0, name);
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
	for (const key of operations(properties)) {
		const [resource, operation] = key.split('.');
		const fn = createExecuteContext({
			continueOnFail: true,
			parameters: { resource, operation },
			credentials: {
				oneCODataApi: { baseUrl: 'https://1c.example.test/trade', username: 'n8n', access: 'read' },
			},
		});
		const [[item]] = await oneCV2.execute.call(fn);
		if (item.json.error === MESSAGES.READ_ONLY) gated.push(key);
		else assert.deepEqual(item.json, { ran: true }, key);
		assert.equal(fn.requests.length, 0, key);
	}
	assert.deepEqual(gated.sort(), [...WRITES].sort());
});

test('every operation of version 3 is known as a read or a write, and only a write is gated', async (t) => {
	const all = operations(propertiesV3).sort();
	assert.equal(all.length, 23);
	assert.deepEqual([...READS, ...WRITES_V3].sort(), all);
	assert.deepEqual(Object.keys(OPERATIONS).sort(), all);
	const gated: string[] = [];
	for (const key of all) {
		t.mock.method(OPERATIONS, key, async () => [{ json: { ran: true } }]);
		const [resource, operation] = key.split('.');
		const fn = createExecuteContext({
			continueOnFail: true,
			parameters: { resource, operation },
			credentials: {
				oneCODataApi: { baseUrl: 'https://1c.example.test/trade', username: 'n8n', access: 'read' },
			},
		});
		const [[item]] = await oneCV3.execute.call(fn);
		if (item.json.error === MESSAGES.READ_ONLY) gated.push(key);
		else assert.deepEqual(item.json, { ran: true }, key);
	}
	assert.deepEqual(gated, [...WRITES_V3].sort());
});

test('an operation that a version does not offer never writes, whatever a workflow names it', async () => {
	// All the writes that the actions know, some of them only for another version.
	const record = ['create', 'createOrUpdate', 'update', 'setDeletionMark', 'post', 'unpost'];
	const names = [
		...[...record, 'changeState', 'start', 'complete', 'saveTogether'].map(
			(one) => `record.${one}`,
		),
		'register.saveRow',
		'register.deleteRow',
		'file.upload',
	];
	for (const typeVersion of [1, 2, 3]) {
		for (const key of names) {
			const [resource, operation] = key.split('.');
			const fn = createExecuteContext({
				typeVersion,
				continueOnFail: true,
				parameters: {
					resource,
					operation,
					entitySet: 'Task_Задача',
					object: 'Task_Задача',
					register: 'InformationRegister_КурсыВалют',
					key: '8d04ce3c-1c4a-11e6-80c4-00155d0a0b00',
				},
				credentials: {
					oneCODataApi: { baseUrl: 'http://127.0.0.1:9/trade', username: 'n8n', access: 'read' },
				},
			});
			const node = typeVersion === 3 ? oneCV3 : oneCV2;
			const [[{ json }]] = await node.execute.call(fn);
			const label = `${typeVersion} ${key}: ${String(json.error)}`;
			assert.ok([MESSAGES.READ_ONLY, 'Unknown operation.'].includes(String(json.error)), label);
			assert.equal(fn.requests.length, 0, label);
		}
	}
});

test('the Fields form of Update opens empty and offers to add each field', () => {
	const form = (operation: string) => {
		const [found] = propertiesV3.filter(
			(one) => one.name === 'columns' && shownFor(one, 'record', operation),
		);
		const { mode, addAllFields } = found.typeOptions?.resourceMapper ?? {};
		return [mode, addAllFields];
	};
	// n8n 3.7 shows no Add Field in mode update.
	assert.deepEqual(form('update'), ['add', false]);
	assert.deepEqual(form('create'), ['add', true]);
	assert.deepEqual(form('createOrUpdate'), ['upsert', true]);
});

/** What n8n shows of version 3 when it is a tool: the fields and, in a list, the choices. */
function shownInTool(values: INodeParameters, list = propertiesV3): INodeProperties[] {
	const description = { ...oneCV3.description, name: 'oneCTool' };
	return list.filter((property) =>
		NodeHelpers.displayParameter(values, property, { typeVersion: 3 }, description),
	);
}

function choices(name: string, values: INodeParameters): string[] {
	const [property] = shownInTool(values).filter((one) => one.name === name);
	const options = (property?.options ?? []) as INodeProperties[];
	return shownInTool(values, options).map((option) =>
		String((option as { value?: unknown }).value),
	);
}

test('as a tool version 3 shows six operations, and an AI agent fills only the open values', () => {
	const shown = choices('resource', {}).flatMap((resource) =>
		choices('operation', { resource }).map((operation) => `${resource}.${operation}`),
	);
	assert.deepEqual(shown, [
		'product.getMany',
		'record.get',
		'record.getMany',
		'register.getRows',
		'report.run',
		'system.runQuery',
	]);
	const open = ['record', 'searchText', 'limit', 'period', 'start', 'end'];
	const refused = (key: string, parameters: INodeParameters) => {
		const [resource, operation] = key.split('.');
		const node = { parameters: { resource, operation, ...parameters } } as unknown as INode;
		try {
			assertToolForm(node, key);
			return false;
		} catch {
			return true;
		}
	};
	const ai = "={{ $fromAI('value') }}";
	for (const key of operations(propertiesV3)) {
		assert.equal(refused(key, {}), !shown.includes(key), key);
	}
	for (const key of shown) {
		const [resource, operation] = key.split('.');
		for (const { name, options = [] } of shownInTool({ resource, operation, period: 'custom' })) {
			if (['resource', 'operation'].includes(name)) continue;
			assert.equal(refused(key, { [name]: ai }), !open.includes(name), `${key}: ${name}`);
			if (name !== 'options') continue;
			for (const option of options) {
				assert.ok(refused(key, { options: { [option.name]: ai } }), `${key}: ${option.name}`);
			}
		}
	}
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
