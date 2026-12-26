import { randomUUID } from 'crypto';
import type { IDataObject, INodeExecutionData, IPollFunctions } from 'n8n-workflow';
import { namesIfPossible } from '../OneC/actions/common';
import { MANUAL_SAMPLE, MAX_OR_VALUES } from '../shared/constants';
import { extensionRequest } from '../shared/extension';
import { odataRequest } from '../shared/odata/client';
import {
	invalid,
	isRow,
	OneCError,
	oneCError,
	PUBLISH_HINT,
	toNodeError,
} from '../shared/odata/errors';
import { guidLiteral, nowLocal } from '../shared/odata/literals';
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
/** The most events of the extension that start one run, with their records and without. */
const RECORDS_PER_RUN = 1000;
const EVENTS_PER_RUN = 5000;
/** n8n 3 abandons a poll after 45 seconds, so after this time a poll hands over what it has. */
const READ_ON_MS = 25_000;
/** Between so many records, and between so many confirmations, a poll checks the time again. */
const RECORDS_AT_ONCE = 50;
// 1C deletes confirmed events one by one, each in a transaction of its own.
const CONFIRM_AT_ONCE = 1000;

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
	// All in one answer: between two pages a record could move from one to the other.
	const { json } = await odataRequest(client, {
		method: 'GET',
		path: entityPath(set),
		query: [
			['$select', 'Ref_Key,DataVersion'],
			['$orderby', 'Ref_Key asc'],
			['$top', String(COMPARE_MAX)],
			['$inlinecount', 'allpages'],
		],
		kind: 'data',
	});
	const { value: rows, 'odata.count': total } = isRow(json) ? json : {};
	const count = Number(total);
	if (!Array.isArray(rows) || !rows.every(isRow) || !Number.isInteger(count)) {
		throw oneCError('BAD_RESPONSE');
	}
	if (count > COMPARE_MAX) {
		throw oneCError('CONFIGURATION', {
			message: `${set} has ${count} records, and at most ${COMPARE_MAX} can be compared. Watch it with the 1C extension, or documents by their date.`,
		});
	}
	if (fn.getMode() === 'manual') return await sample(client, model, set, 'new');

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
	// An absent record is asked for by its key, so that none is reported as deleted by mistake.
	const still = await readRecords(client, model, set, absent);
	for (const key of absent.filter((candidate) => !still.has(candidate))) {
		known.delete(key);
		if (events.has('deleted'))
			items.push({ json: { Ref_Key: key, _event: 'deleted', _object: set } });
	}
	data.versions = Object.fromEntries(known);
	return items;
}

/** 1C records changes for a trigger that has not asked for them until this time is over. */
const RECORDED_MS = 8 * 86_400_000;

/** What is said when 1C did not record every change. */
const GAPS = {
	missed:
		'This trigger did not ask 1C for changes for more than eight days, and 1C then stops recording them. The changes it still had were handed over, the later ones are missing.',
	unknown:
		'1C no longer knew this trigger. This happens after a long time without a poll, or when the extension was installed again. Changes made in 1C in the meantime are missing.',
	off: '1C answered without the extension for a while. If the extension was switched off or in Safe mode, the changes made in 1C in that time were not recorded and are missing.',
};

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
	const ignoreOwn = fn.getNodeParameter('ignoreOwn', true) === true;
	if (fn.getMode() === 'manual') {
		const { capabilities } = await extensionRequest(client, 'GET', 'info');
		const recording = isRow(capabilities) ? capabilities.events : undefined;
		if (isRow(recording) && recording.available === false) {
			throw oneCError('NOT_SUPPORTED', { message: String(recording.reason) });
		}
		return await extensionSample(client, model, types[0], includeRecord);
	}

	const deadline = Date.now() + Math.min(READ_ON_MS, fn.getPollBudgetMs?.() ?? READ_ON_MS);
	const data = fn.getWorkflowStaticData('node');
	const now = nowLocal(client.creds.timeZone || fn.getTimezone());
	// 1C says "missed" only once, so this also tells it when that answer was lost on the way.
	let silent = Date.parse(`${now}Z`) - Date.parse(`${String(data.polled)}Z`) > RECORDED_MS;
	const base = `${client.creds.origin}${client.creds.basePath}`;
	// The same base can get a new address. The number is random, so another base does not know it and starts anew.
	const known = typeof data.subscription === 'string';
	const subscription = known ? (data.subscription as string) : randomUUID();
	const isWanted = (event: Record<string, unknown>) =>
		// Events of an object that was taken off the list can still wait in the queue.
		types.includes(String(event.type)) &&
		(events.has(String(event.event)) || (event.isNew === true && events.has('created')));
	const most = includeRecord ? RECORDS_PER_RUN : EVENTS_PER_RUN;
	let wanted: Array<Record<string, unknown>> = [];
	let unconfirmed: unknown[] = Array.isArray(data.received) ? data.received : [];
	let more = true;
	do {
		const confirm = unconfirmed.slice(0, CONFIRM_AT_ONCE);
		unconfirmed = unconfirmed.slice(CONFIRM_AT_ONCE);
		// Until all are confirmed, 1C would only give the same events again.
		const last = unconfirmed.length === 0;
		const limit = last ? wanted.length + most : 1;
		const body = { subscription, types, confirm, ignoreOwn, limit };
		const answer = await extensionRequest(client, 'POST', 'events', { body }).catch(
			(error: unknown) => {
				// Without the extension 1C answers 404, and in Safe mode the extension refuses.
				const off =
					error instanceof OneCError &&
					(error.code === 'CONFIGURATION' || error.code === 'NOT_SUPPORTED');
				if (!off || !known || data.off === true) throw error;
				// The first good poll has to know this, and n8n 3 keeps no state of a poll that throws.
				data.off = true;
				fn.__emitError(toNodeError(fn, error, 0, false));
				return undefined;
			},
		);
		if (answer === undefined) return [];
		if (!Array.isArray(answer.events) || !answer.events.every(isRow)) {
			throw oneCError('BAD_RESPONSE');
		}
		let gap: string | undefined;
		if (answer.missed === true || (silent && answer.started !== true)) gap = GAPS.missed;
		else if (known && answer.started === true && data.subscribed === base) gap = GAPS.unknown;
		else if (data.off === true) gap = GAPS.off;
		// At once, because 1C says it only once and this poll can still fail.
		if (gap !== undefined) {
			const since = typeof data.polled === 'string' ? ` at ${data.polled}` : '';
			reportGap(fn, `${gap} Check in 1C what was changed after the last good poll${since}.`);
		}
		delete data.off;
		silent = false;
		if (!last) continue;
		wanted = answer.events.filter(isWanted);
		// What the workflow gets is confirmed by the next poll, in case n8n does not keep this one. The rest can go now.
		unconfirmed = answer.events
			.filter((event) => !isWanted(event))
			.map((event) => String(event.id));
		more = answer.more === true && wanted.length < most;
	} while (more && Date.now() < deadline);
	wanted = wanted.slice(0, most);

	const records = new Map<string, IDataObject>();
	for (let i = 0; includeRecord && i < wanted.length; i += RECORDS_AT_ONCE) {
		if (i > 0 && Date.now() >= deadline) {
			wanted = wanted.slice(0, i);
			break;
		}
		const part = wanted.slice(i, i + RECORDS_AT_ONCE);
		for (const type of types) {
			const keys = part
				.filter((event) => event.type === type && event.event !== 'deleted')
				.map((event) => String(event.Ref_Key).toLowerCase())
				.filter((key) => !records.has(`${type}\n${key}`));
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
	data.received = [...unconfirmed, ...wanted.map((event) => String(event.id))];
	data.polled = now;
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
