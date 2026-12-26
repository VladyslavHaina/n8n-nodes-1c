import type { IDataObject, INodeExecutionData, IPollFunctions } from 'n8n-workflow';
import { deepCopy } from 'n8n-workflow';
import { MANUAL_SAMPLE } from '../shared/constants';
import { EXTENSION_DOCS, extensionRequest, rowsOf } from '../shared/extension';
import { invalid, isRow, OneCError, oneCError, PUBLISH_HINT } from '../shared/odata/errors';
import { nowLocal } from '../shared/odata/literals';
import type { ODataModel } from '../shared/odata/metadata';
import { entityTypeOf, getModel, setKind } from '../shared/odata/metadata';
import { linkOfName } from '../shared/odata/names';
import { assertName } from '../shared/odata/url';
import type { ClientContext } from '../shared/types';
import {
	assertRecording,
	deadlineOf,
	pollByComparing,
	pollExtension,
	readRecords,
	readRows,
	readVersions,
	RECORDS_AT_ONCE,
	RECORDS_PER_RUN,
	watched,
} from './changes';
import { pollDocuments } from './OneCTriggerV1';

type Way = 'extension' | 'compare' | 'dates';

/** Each way of watching with the events it can see. */
const WAYS: Record<Way, { label: string; sees: string[] }> = {
	extension: {
		label: '1C Extension',
		sees: ['created', 'changed', 'posted', 'unposted', 'marked', 'deleted'],
	},
	compare: { label: 'Comparing Records', sees: ['created', 'changed', 'deleted'] },
	dates: { label: 'Document Dates', sees: ['created', 'posted'] },
};
const LABELS: Record<string, string> = {
	changed: 'Changed',
	created: 'Created',
	deleted: 'Deleted',
	marked: 'Marked for Deletion',
	posted: 'Posted',
	unposted: 'Unposted',
};

interface Form {
	objects: string[];
	events: string[];
	watch?: Way;
	/** Empty for the whole record. */
	fields: string[];
	includeOwn: boolean;
	lookBackHours: IDataObject[string];
}

function chosen(value: unknown, message: string): string[] {
	if (!Array.isArray(value) || value.length === 0) throw invalid(message);
	return [...new Set(value.map(String))];
}

function readForm(fn: IPollFunctions): Form {
	const objects = chosen(fn.getNodeParameter('objects', []), 'Choose what to watch.');
	const events = chosen(fn.getNodeParameter('events', []), 'Choose at least one event.');
	const options = fn.getNodeParameter('options', {}) as IDataObject;
	const { watch, fields = [], includeOwn, lookBackHours = 24 } = options;
	const unknown = events.find((event) => !(event in LABELS));
	if (unknown !== undefined) throw invalid(`Trigger On has no event ${unknown}.`);
	if (watch !== undefined && !(String(watch) in WAYS)) {
		throw invalid(`Watch By has no way ${String(watch)}.`);
	}
	if (!Array.isArray(fields)) throw invalid('Field Names or IDs must be a list of field names.');
	return {
		objects,
		events,
		watch: watch as Way | undefined,
		fields: fields.map(String),
		includeOwn: includeOwn === true,
		lookBackHours,
	};
}

const isDocument = (set: string) => setKind(set) === 'document';
const isRecorded = (set: string) => isDocument(set) || setKind(set) === 'catalog';

/** The chosen events that this object can have. Only documents are posted. */
function eventsOf(set: string, events: string[]): string[] {
	return events.filter((event) => isDocument(set) || !['posted', 'unposted'].includes(event));
}

/** Why this object cannot be watched for these events in this way. */
function refusal(set: string, way: Way, asked: string[], byOption: boolean): string | undefined {
	const events = eventsOf(set, asked);
	const without = 'Take out the option Watch By.';
	if (events.length === 0) {
		return `${set} is never posted. Choose another event, or take it off the list.`;
	}
	if (way === 'dates' && !isDocument(set)) {
		return `${set} is not a document, so it has no date to watch. ${without}`;
	}
	const unseen = events.find((event) => !WAYS[way].sees.includes(event));
	if (byOption) {
		if (unseen !== undefined)
			return `${WAYS[way].label} does not see ${LABELS[unseen]}. ${without}`;
		return way === 'dates' && events.length > 1
			? `Document Dates watches for Created or for Posted, not for both. Choose one. Or: ${without}`
			: undefined;
	}
	if (unseen === undefined) return undefined;
	if (!isRecorded(set)) return `${set} can be watched only for Created, Changed and Deleted.`;
	return unseen === 'posted'
		? `Posted together with other events needs the 1C extension. Choose Posted alone, or install it: ${EXTENSION_DOCS}`
		: `${LABELS[unseen]} needs the 1C extension. How to install it: ${EXTENSION_DOCS}`;
}

/** The way for each object. An extension that is there but cannot record is an error, never a reason for another way. */
async function findWays(client: ClientContext, form: Form): Promise<Record<string, Way>> {
	const { objects, events, watch } = form;
	const byExtension =
		watch === undefined &&
		objects.some(isRecorded) &&
		(await assertRecording(client).then(
			() => true,
			(error: unknown) => {
				if (error instanceof OneCError && error.code === 'CONFIGURATION') return false;
				throw error;
			},
		));
	const byDate = events.length === 1 && WAYS.dates.sees.includes(events[0]);
	return Object.fromEntries(
		objects.map((set): [string, Way] => {
			const found = byDate && isDocument(set) ? 'dates' : 'compare';
			const way = watch ?? (byExtension && isRecorded(set) ? 'extension' : found);
			const message = refusal(set, way, events, watch !== undefined);
			if (message !== undefined) throw invalid(message);
			return [set, way];
		}),
	);
}

/** The metadata, or the error that says why there is none: a 1C behind a connector may have no web server. */
async function modelOf(client: ClientContext): Promise<ODataModel | OneCError> {
	return await getModel(client).catch((error: unknown) => {
		const noWeb = client.creds.connectorKey !== undefined;
		if (noWeb && error instanceof OneCError && error.code === 'NOT_SUPPORTED') return error;
		throw error;
	});
}

function assertFields(model: ODataModel, set: string, fields: string[]): void {
	const types = new Map(entityTypeOf(model, set).properties.map((p) => [p.name, p.type]));
	const unknown = fields.find((name) => !types.has(name) && !linkOfName(name, types));
	if (unknown !== undefined) {
		throw oneCError('NAME_NOT_FOUND', {
			message: `Field Names or IDs: ${unknown} is not in the 1C metadata of ${set}. ${PUBLISH_HINT}`,
		});
	}
}

/** The poll functions as a poller of version 1 knows them: with its parameters, and a part of the state of its own. */
function asVersion1(fn: IPollFunctions, values: IDataObject, part: IDataObject): IPollFunctions {
	const own = Object.create(fn) as IPollFunctions;
	own.getNodeParameter = ((name: string, fallback?: unknown) =>
		values[name] ?? fallback) as IPollFunctions['getNodeParameter'];
	own.getWorkflowStaticData = () => part;
	return own;
}

/** New documents by their date, whole. Those that this poll has no time to read wait in the state for the next one. */
async function pollDates(
	fn: IPollFunctions,
	client: ClientContext,
	model: ODataModel,
	set: string,
	form: Form,
	part: IDataObject,
	deadline: number,
): Promise<IDataObject[]> {
	const { events, fields, lookBackHours } = form;
	const [event] = events;
	const values = { documentType: set, onlyPosted: event === 'posted', lookBackHours };
	const found = await pollDocuments(asVersion1(fn, values, part), client, model);
	if (found instanceof OneCError) throw found;
	const waiting = [
		...((part.waiting as string[] | undefined) ?? []),
		...found.map(({ json }) => String(json.Ref_Key)),
	];
	const items: IDataObject[] = [];
	do {
		const keys = waiting.splice(0, RECORDS_AT_ONCE);
		const records = await readRecords(client, model, set, keys, false, fields);
		for (const record of records.values()) items.push({ ...record, _event: event, _object: set });
	} while (waiting.length > 0 && items.length < RECORDS_PER_RUN && Date.now() < deadline);
	part.waiting = waiting;
	return items;
}

/** The events of version 2 in one event of a poller of version 1. */
function happened(event: unknown, isNew: unknown): string[] {
	if (event === 'new') return ['created'];
	const saved = isNew === true ? 'created' : 'changed';
	if (event === 'saved') return [saved];
	return event === 'posted' ? [saved, 'posted'] : [String(event)];
}

/** One item for each record, with all that happened to it since the last poll. */
function onePerRecord(found: IDataObject[], asked: string[]): IDataObject[] {
	const records = new Map<string, IDataObject & { _events: string[] }>();
	for (const { _event, _isNew, ...rest } of found) {
		const id = `${String(rest._object)}\n${String(rest.Ref_Key)}`;
		const events = [...(records.get(id)?._events ?? []), ...happened(_event, _isNew)];
		const _events = [...new Set(events)].filter((event) => asked.includes(event));
		records.set(id, { ...rest, _events });
	}
	return [...records.values()];
}

/** The newest records in the shape of real events, to build the workflow with. Nothing is remembered. */
async function sampleOf(
	client: ClientContext,
	model: ODataModel | OneCError,
	form: Form,
	ways: Record<string, Way>,
): Promise<IDataObject[]> {
	if (Object.values(ways).includes('extension')) await assertRecording(client);
	const now = nowLocal(client.creds.timeZone || client.fn.getTimezone());
	const items: IDataObject[] = [];
	for (const [set, way] of Object.entries(ways)) {
		// Too many records to compare are refused here too.
		if (way === 'compare' && !(model instanceof OneCError)) await readVersions(client, set);
		const events = eventsOf(set, form.events);
		const event = events.find((one) => one !== 'deleted') ?? 'deleted';
		for (const record of await newest(client, model, set, way, event, form.fields)) {
			items.push({
				...(event === 'deleted' ? { Ref_Key: record.Ref_Key } : record),
				_object: set,
				...(way === 'extension' ? { _time: now, _user: client.creds.username } : {}),
				_events: [event],
				_watch: way,
			});
		}
	}
	return items;
}

async function newest(
	client: ClientContext,
	model: ODataModel | OneCError,
	set: string,
	way: Way,
	event: string,
	fields: string[],
): Promise<IDataObject[]> {
	const order = isDocument(set) ? 'Date desc,Ref_Key asc' : 'Ref_Key asc';
	if (!(model instanceof OneCError)) {
		const query: Array<[string, string]> = [['$orderby', order]];
		if (event === 'posted') query.push(['$filter', 'Posted eq true']);
		if (way === 'extension') query.push(['allowedOnly', 'true']);
		return await readRows(client, model, set, query, MANUAL_SAMPLE, fields);
	}
	assertName(set);
	const text = `SELECT ALLOWED T.Ref AS Ref FROM ${set.replace('_', '.')} AS T ORDER BY ${isDocument(set) ? 'T.Date DESC' : 'T.Ref'}`;
	const body = { text, parameters: [], limit: MANUAL_SAMPLE };
	const rows = rowsOf(await extensionRequest(client, 'POST', 'query', { body }), false);
	return rows.map(({ Ref_Key }) => ({ Ref_Key }) as IDataObject);
}

/** Version 2: finds out how each object can be watched, and runs the pollers of version 1. */
export async function pollObjects(
	fn: IPollFunctions,
	client: ClientContext,
): Promise<INodeExecutionData[]> {
	const deadline = deadlineOf(fn);
	const form = readForm(fn);
	const { objects, events, fields } = form;
	const model = await modelOf(client);
	if (!(model instanceof OneCError)) {
		for (const set of objects) assertFields(model, watched(model, set), fields);
	}
	const data = fn.getWorkflowStaticData('node');
	const { origin, basePath } = client.creds;
	const id = JSON.stringify([
		origin + basePath,
		form.watch,
		[...objects].sort(),
		[...events].sort(),
	]);
	const ways =
		data.asked === id ? (data.ways as Record<string, Way>) : await findWays(client, form);
	if (fn.getMode() === 'manual') {
		return (await sampleOf(client, model, form, ways)).map((json) => ({ json }));
	}

	// A copy, so that a poll that fails leaves everything as it was.
	const before = isRow(data.parts) ? (deepCopy(data.parts) as Record<string, IDataObject>) : {};
	const parts: Record<string, IDataObject> = {};
	const partOf = (name: string) => (parts[name] ??= before[name] ?? {});
	const found: IDataObject[] = [];
	const recorded = objects.filter((set) => ways[set] === 'extension');
	if (recorded.length > 0) {
		const values = {
			extensionSets: recorded,
			extensionEvents: events,
			ignoreOwn: !form.includeOwn,
			includeRecord: !(model instanceof OneCError) && fields.join() !== 'Ref_Key',
			recordFields: fields,
		};
		const own = asVersion1(fn, values, partOf('extension'));
		const items = await pollExtension(own, client, model instanceof OneCError ? undefined : model);
		found.push(...items.map(({ json }) => json));
	}
	const others = objects.filter((set) => ways[set] !== 'extension');
	// The object that a poll has no time for is the first one of the next poll.
	const first = Math.max(0, others.indexOf(String(data.next)));
	let next = '';
	for (const [i, set] of [...others.slice(first), ...others.slice(0, first)].entries()) {
		if (model instanceof OneCError) throw model;
		const byDate = ways[set] === 'dates';
		// Which documents were posted already is not known to a part that watched for created ones.
		const part = partOf(byDate ? `${events[0]} ${set}` : set);
		if (Date.now() >= deadline && (i > 0 || found.length > 0)) {
			next ||= set;
		} else if (byDate) {
			found.push(...(await pollDates(fn, client, model, set, form, part, deadline)));
		} else {
			const compareEvents = eventsOf(set, events).map((one) => (one === 'created' ? 'new' : one));
			const own = asVersion1(fn, { compareSet: set, compareEvents, recordFields: fields }, part);
			found.push(...(await pollByComparing(own, client, model)).map(({ json }) => json));
		}
	}
	Object.assign(data, { asked: id, ways, parts, next });
	return onePerRecord(found, events).map((json) => ({ json }));
}
