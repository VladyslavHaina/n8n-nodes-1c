import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import type { IDataObject, INode, INodeTypes } from 'n8n-workflow';
import { Workflow } from 'n8n-workflow';

const FILE = path.resolve(__dirname, '../../../examples/telegram-stock-bot.json');
const example = JSON.parse(readFileSync(FILE, 'utf8')) as { nodes: INode[] };

// The text the example's Answer node hands to Telegram for one item of the AI Agent, by n8n's expression engine.
function answer(json: IDataObject): string {
	const node = example.nodes.find((candidate) => candidate.name === 'Answer');
	assert.ok(node, 'the example has a node named Answer');
	const nodeTypes = { getByNameAndVersion: () => undefined } as unknown as INodeTypes;
	const workflow = new Workflow({ nodes: [node], connections: {}, active: false, nodeTypes });
	const { assignments } = node.parameters.assignments as { assignments: Array<{ value: string }> };
	const text = workflow.expression.getParameterValue(
		assignments[0].value,
		null,
		0,
		0,
		node.name,
		[{ json }],
		'internal',
		{},
	);
	return String(text);
}

test("the example's answer is escaped for Telegram, then cut without a broken entity", () => {
	assert.equal(answer({ output: ' ART_12 <b>A&B</b> ' }), 'ART_12 &lt;b&gt;A&amp;B&lt;/b&gt;');
	// Telegram takes 4,096 characters: an entity or a surrogate pair that does not fit goes whole.
	assert.equal(answer({ output: 'a'.repeat(4094) + '&&' }), 'a'.repeat(4094));
	assert.equal(answer({ output: 'a'.repeat(4091) + '<<' }), 'a'.repeat(4091) + '&lt;');
	assert.equal(answer({ output: 'a'.repeat(4095) + '😀' }), 'a'.repeat(4095));
	assert.equal(answer({ output: 'я'.repeat(5000) }).length, 4096);
});

test('the example answers also when the model returns nothing or the agent fails', () => {
	const fallback =
		'Sorry, I cannot answer this message right now. Please try again a little later.';
	// Telegram refuses an empty text; a failed agent that continues gives an item with no output.
	for (const json of [{ output: '' }, { output: ' \n' }, { error: 'The model call failed' }]) {
		assert.equal(answer(json), fallback, JSON.stringify(json));
	}
});

test('the example carries no node IDs, so n8n gives each import its own', () => {
	// n8n makes the Telegram webhook's secret token from the workflow's ID and the trigger node's ID.
	assert.deepEqual(
		example.nodes.filter((node) => node.id !== undefined).map((node) => node.name),
		[],
	);
});
