import { randomUUID } from 'crypto';
import type { IDataObject, INodeExecutionData, IPollFunctions } from 'n8n-workflow';
import { namesIfPossible } from '../OneC/actions/common';
import { MANUAL_SAMPLE, MAX_OR_VALUES } from '../shared/constants';
import { extensionRequest } from '../shared/extension';
import { odataRequest } from '../shared/odata/client';
import { invalid, isRow, oneCError, PUBLISH_HINT, toNodeError } from '../shared/odata/errors';
import { guidLiteral } from '../shared/odata/literals';
import type { ODataModel } from '../shared/odata/metadata';
import {
	entityTypeOf,
	isTabularSection,
	OBJECT_KINDS,
	setKind,
	tabularSections,
} from '../shared/odata/metadata';
import { ALL_NAMES, withNames } from '../shared/odata/names';
import { fetchRows } from '../shared/odata/paging';
import { assertName, entityPath } from '../shared/odata/url';
import { cleanRecord } from '../shared/output';
import type { ClientContext } from '../shared/types';

/** The state of a comparison is kept in the workflow, so it must stay small. */
const COMPARE_MAX = 20000;
/** Changes found by a comparison that one poll reads and emits; the next poll goes on with the rest. */
const CHANGES_PER_POLL = 100;
/** Events of the extension that one poll takes, with their records and without. */
// n8n 3 gives a poll 45 seconds, and records are read ten at a time.
const RECORDS_PER_POLL = 100;
const EVENTS_PER_POLL = 500;

/**
 * Shows a gap in the changes as one failed execution, which also starts the Error Workflow, while the poll goes on.
 * Throwing would show it too, but n8n 3 then drops the state of the poll, and each later poll would fail as well.
 */
function reportGap(fn: IPollFunctions, message: string): void {
	fn.__emitError(toNodeError(fn, oneCError('CONFIGURATION', { message }), 0, false));
}

/**
 * True when so many known records have a new version that 1C must have been restored from a backup, which renews them
 * all. The caller then remembers the versions and emits no changes.
 */
export function allRenewed(
	fn: IPollFunctions,
	set: string,
	changed: number,
	known: number,
): boolean {
	if (changed <= 20 || changed <= known / 2) return false;
	reportGap(
		fn,
		`${changed} of ${known} known records of ${set} have a new version at once, as after a 1C backup was restored or after a mass change. They were not reported as changed; later changes will be. If you need them, read them once with Get Many of the 1C node.`,
	);
	return true;
}

function watched(model: ODataModel, set: unknown): string {
	if (set === '' || set === undefined) throw invalid('Choose what to watch.');
	assertName(set);
	if (!model.entitySets.has(set)) {
		throw oneCError('NAME_NOT_FOUND', {
			message: `${set} is not in the 1C metadata. ${PUBLISH_HINT}`,
		});
	}
	if (!OBJECT_KINDS.has(setKind(set)) || isTabularSection(model, set)) {
		throw invalid(`${set} is not a catalog, a document or another object with records of its own.`);
	}
	return set;
}

function chosen(fn: IPollFunctions, name: string, fallback: string[]): Set<string> {
	const value: unknown = fn.getNodeParameter(name, fallback);
	if (!Array.isArray(value) || value.length === 0) throw invalid('Choose at least one event.');
	return new Set(value.map(String));
}

/** Whole records with their tables and the names of links, by key. A key that is gone has no entry. */
async function readRecords(
	client: ClientContext,
	model: ODataModel,
	set: string,
	keys: string[],
	allowedOnly = false,
): Promise<Map<string, IDataObject>> {
	const found = new Map<string, IDataObject>();
	for (let i = 0; i < keys.length; i += MAX_OR_VALUES) {
		const group = keys.slice(i, i + MAX_OR_VALUES);
		const filter = group.map((key) => `Ref_Key eq ${guidLiteral(key)}`).join(' or ');
		const query: Array<[string, string]> = [
			['$filter', filter],
			['$orderby', 'Ref_Key asc'],
			...(allowedOnly ? [['allowedOnly', 'true'] as [string, string]] : []),
		];
		for (const record of await readWhole(client, model, set, query, group.length)) {
			found.set(String(record.Ref_Key).toLowerCase(), record);
		}
	}
	return found;
}

async function readWhole(
	client: ClientContext,
	model: ODataModel,
	set: string,
	query: Array<[string, string]>,
	max: number,
): Promise<IDataObject[]> {
	const tables = tabularSections(model, set);
	const rowTypes = new Map(
		tables.map((table) => [table.name, new Map(table.fields.map((f) => [f.name, f.type]))]),
	);
	const types = new Map(entityTypeOf(model, set).properties.map((p) => [p.name, p.type]));
	const read = async (select: string[]) =>
		await fetchRows(client, entityPath(set), [...query, ['$select', select.join(',')]], max);
	const named = [
		'**',
		ALL_NAMES,
		...tables.flatMap(({ name }) => [`${name}/**`, `${name}/${ALL_NAMES}`]),
	];
	const plain = ['**', ...tables.map((t) => t.name)];
	const rows = await namesIfPossible(true, async (names) => await read(names ? named : plain));
	return rows.map((row) => {
		const record = withNames(row, types);
		for (const [name, columns] of rowTypes) {
			const lines = record[name];
			if (Array.isArray(lines)) {
				record[name] = lines.map((line: unknown) =>
					isRow(line) ? withNames(line, columns) : line,
				);
			}
		}
		return cleanRecord(record, { toolMode: false, types, rows: rowTypes }) as IDataObject;
	});
}

/** The newest records, to build the workflow with. Nothing is remembered. */
async function sample(
	client: ClientContext,
	model: ODataModel,
	set: string,
	event: string,
	allowedOnly = false,
) {
	const fields = entityTypeOf(model, set).properties.map((p) => p.name);
	const order = fields.includes('Date') ? 'Date desc,Ref_Key asc' : 'Ref_Key asc';
	const query: Array<[string, string]> = [['$orderby', order]];
	if (allowedOnly) query.push(['allowedOnly', 'true']);
	const records = await readWhole(client, model, set, query, MANUAL_SAMPLE);
	return records.map((record) => ({ json: { ...record, _event: event, _object: set } }));
}

/** The same shape as a real event, so that a workflow built on the sample also fits what comes later. */
async function extensionSample(
	client: ClientContext,
	model: ODataModel,
	set: string,
	includeRecord: boolean,
) {
	const items = await sample(client, model, set, 'saved', true);
	return items.map(({ json }) => {
		const record: IDataObject = json;
		return {
			json: {
				...(includeRecord ? record : { Ref_Key: record.Ref_Key }),
				_object: set,
				_event: record.Posted === true ? 'posted' : 'saved',
				_isNew: true,
				_time: record.Date ?? null,
				_user: client.creds.username,
			},
		};
	});
}

/** Compares the key and version of every record with those of the last poll. Works with any 1C, without an extension. */
export async function pollByComparing(
	fn: IPollFunctions,
	client: ClientContext,
	model: ODataModel,
): Promise<INodeExecutionData[]> {
	const set = watched(model, fn.getNodeParameter('compareSet', ''));
	const events = chosen(fn, 'compareEvents', ['new', 'changed']);
	const { json } = await odataRequest(client, {
		method: 'GET',
		path: entityPath(set),
		query: [
			['$select', 'Ref_Key'],
			['$top', '0'],
			['$inlinecount', 'allpages'],
		],
		kind: 'data',
	});
	const count = Number(isRow(json) ? json['odata.count'] : undefined);
	if (!Number.isInteger(count)) throw oneCError('BAD_RESPONSE');
	if (count > COMPARE_MAX) {
		throw oneCError('CONFIGURATION', {
			message: `${set} has ${count} records, and at most ${COMPARE_MAX} can be compared. Watch it with the 1C extension, or documents by their date.`,
		});
	}
	if (fn.getMode() === 'manual') return await sample(client, model, set, 'new');

	const rows = await fetchRows(
		client,
		entityPath(set),
		[
			['$select', 'Ref_Key,DataVersion'],
			['$orderby', 'Ref_Key asc'],
		],
		COMPARE_MAX,
	);
	const now = new Map(
		rows.map((row) => [String(row.Ref_Key).toLowerCase(), String(row.DataVersion)]),
	);

	const data = fn.getWorkflowStaticData('node');
	const id = `${client.creds.origin}${client.creds.basePath}\n${set}`;
	const before = data.compared === id && isRow(data.versions) ? data.versions : undefined;
	if (before === undefined) {
		data.compared = id;
		data.versions = Object.fromEntries(now);
		return [];
	}
	const known = new Map(Object.entries(before).map(([key, version]) => [key, String(version)]));
	const eventOf = (key: string) => (known.has(key) ? 'changed' : 'new');
	const differing = [...now].filter(([key, version]) => known.get(key) !== version);
	const changed = differing.filter(([key]) => known.has(key)).length;
	if (events.has('changed') && allRenewed(fn, set, changed, known.size)) events.delete('changed');
	const touched = differing.filter(([key]) => events.has(eventOf(key))).slice(0, CHANGES_PER_POLL);
	// Changes nobody asked for are only remembered, so that they do not hold up the others.
	for (const [key, version] of differing.filter(([key]) => !events.has(eventOf(key)))) {
		known.set(key, version);
	}
	const absent = [...known.keys()].filter((key) => !now.has(key)).slice(0, CHANGES_PER_POLL);
	if (differing.length === 0 && absent.length === 0) return [];

	const items: INodeExecutionData[] = [];
	const records = await readRecords(
		client,
		model,
		set,
		touched.map(([key]) => key),
	);
	for (const [key, version] of touched) {
		const event = eventOf(key);
		known.set(key, version);
		const record = records.get(key);
		if (record) items.push({ json: { ...record, _event: event, _object: set } });
	}
	// A record saved while the pages were read can slip between two of them, so an absent one is asked for by its key.
	const still = await readRecords(client, model, set, absent);
	for (const key of absent.filter((candidate) => !still.has(candidate))) {
		known.delete(key);
		if (events.has('deleted'))
			items.push({ json: { Ref_Key: key, _event: 'deleted', _object: set } });
	}
	data.versions = Object.fromEntries(known);
	return items;
}

/** Takes the events the 1C extension recorded with each save, and confirms them with the next poll. */
export async function pollExtension(
	fn: IPollFunctions,
	client: ClientContext,
	model: ODataModel,
): Promise<INodeExecutionData[]> {
	const sets: unknown = fn.getNodeParameter('extensionSets', []);
	if (!Array.isArray(sets) || sets.length === 0) throw invalid('Choose what to watch.');
	const types = sets.map((set) => watched(model, set));
	const events = chosen(fn, 'extensionEvents', ['created', 'posted']);
	const includeRecord = fn.getNodeParameter('includeRecord', true) === true;
	if (fn.getMode() === 'manual') {
		return await extensionSample(client, model, types[0], includeRecord);
	}

	const data = fn.getWorkflowStaticData('node');
	const base = `${client.creds.origin}${client.creds.basePath}`;
	const known = data.subscribed === base && typeof data.subscription === 'string';
	const subscription = known ? (data.subscription as string) : randomUUID();
	const answer = await extensionRequest(client, 'POST', 'events', {
		body: {
			subscription,
			types,
			confirm: known && Array.isArray(data.received) ? data.received : [],
			ignoreOwn: fn.getNodeParameter('ignoreOwn', true) === true,
			limit: includeRecord ? RECORDS_PER_POLL : EVENTS_PER_POLL,
		},
	});
	if (!Array.isArray(answer.events) || !answer.events.every(isRow)) throw oneCError('BAD_RESPONSE');
	if (known && answer.started === true) {
		fn.logger.warn(
			'1C had dropped the subscription of this trigger, because nothing asked for its events for seven days. Changes made in 1C since then are not reported.',
		);
	}
	// Events of an object that was taken off the list can still wait in the queue; they are only confirmed.
	const wanted = answer.events.filter(
		(event) =>
			types.includes(String(event.type)) &&
			(events.has(String(event.event)) || (event.isNew === true && events.has('created'))),
	);
	const records = new Map<string, IDataObject>();
	if (includeRecord) {
		for (const type of types) {
			const keys = wanted
				.filter((event) => event.type === type && event.event !== 'deleted')
				.map((event) => String(event.Ref_Key).toLowerCase());
			// A record the 1C user may not see is left out; otherwise the whole read, and so each poll, would fail.
			for (const [key, record] of await readRecords(
				client,
				model,
				type,
				[...new Set(keys)],
				true,
			)) {
				records.set(`${type}\n${key}`, record);
			}
		}
	}
	// Stored last: a failure above leaves the events unconfirmed, and the next poll gets them again.
	data.subscribed = base;
	data.subscription = subscription;
	data.received = answer.events.map((event) => String(event.id));
	return wanted.map(({ event, isNew, type, Ref_Key, time, user }) => ({
		json: {
			Ref_Key,
			...records.get(`${String(type)}\n${String(Ref_Key).toLowerCase()}`),
			_event: event,
			_isNew: isNew,
			_object: type,
			_time: time,
			_user: user,
		} as IDataObject,
	}));
}
