import type {
	IDataObject,
	INodeExecutionData,
	INodeType,
	INodeTypeBaseDescription,
	INodeTypeDescription,
	IPollFunctions,
} from 'n8n-workflow';
import { NodeConnectionTypes } from 'n8n-workflow';
import { getDocumentSets, getFields, getObjectSets, readCredentials } from '../OneC/loadOptions';
import { MANUAL_SAMPLE, PAGE_SIZE, POLL_MAX_ROWS, SEEN_MAX } from '../shared/constants';
import { OneCError, oneCError, PUBLISH_HINT, toNodeError } from '../shared/odata/errors';
import { andAll } from '../shared/odata/filter';
import { dateTimeLiteral, nowLocal } from '../shared/odata/literals';
import {
	fieldTypes,
	getModel,
	isTabularSection,
	setKind,
	tabularSections,
	typesOf,
	withFreshNames,
} from '../shared/odata/metadata';
import type { ODataModel } from '../shared/odata/metadata';
import { fetchRows } from '../shared/odata/paging';
import { entityPath, selectList } from '../shared/odata/url';
import { cleanRecord } from '../shared/output';
import type { ClientContext } from '../shared/types';
import { allRenewed, pollByComparing, pollExtension } from './changes';
import { triggerProperties } from './v1';

const STATE_VERSION = 1;
const ALWAYS_FIELDS = ['Ref_Key', 'DataVersion', 'Number', 'Date', 'Posted', 'DeletionMark'];
const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NAIVE_DATE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/;

/** Ref_Key to [DataVersion, Date]. */
type Seen = Map<string, [string, string]>;

interface PollState {
	baselined: boolean;
	anchor: string | null;
	/** Where the last window started; the next one never starts earlier. */
	from: string | null;
	/** Where the next poll reads on while a window is read in batches; null reads from `from`. */
	cursor: string | null;
	seen: Seen;
}

interface Settings {
	set: string;
	path: string;
	select: string;
	types: Map<string, string>;
	/** The field types of each tabular section's rows, for a section named in Fields. */
	rows: Map<string, Map<string, string>>;
	onlyPosted: boolean;
	emitChanges: boolean;
	lookBackHours: number;
}

/** min(anchor, now) minus the look-back, in naive arithmetic: 1C dates carry no time zone. */
export function windowStart(anchor: string | null, now: string, lookBackHours: number): string {
	const end = anchor !== null && anchor < now ? anchor : now;
	return new Date(Date.parse(`${end}Z`) - lookBackHours * 3_600_000).toISOString().slice(0, 19);
}

function readSettings(fn: IPollFunctions, model: ODataModel): Settings | OneCError {
	const set = fn.getNodeParameter('documentType') as string;
	const fields = fn.getNodeParameter('fields', []) as unknown;
	const lookBackHours = fn.getNodeParameter('lookBackHours', 24) as unknown;
	const path = entityPath(set);
	if (!model.entitySets.has(set)) {
		return oneCError('NAME_NOT_FOUND', {
			message: `The Document Type ${set} is not in the 1C metadata. ${PUBLISH_HINT}`,
		});
	}
	if (setKind(set) !== 'document' || isTabularSection(model, set)) {
		return oneCError('INVALID_INPUT', {
			message: `The Document Type ${set} is not a 1C document. Choose a Document_ set, not a tabular section.`,
		});
	}
	if (typeof lookBackHours !== 'number' || !(lookBackHours >= 1 && lookBackHours <= 168)) {
		return oneCError('INVALID_INPUT', {
			message: 'Look Back (Hours) must be a number from 1 to 168.',
		});
	}
	if (!Array.isArray(fields)) {
		return oneCError('INVALID_INPUT', {
			message: 'Field Names or IDs must be a list of field names.',
		});
	}
	const types = fieldTypes(model, set);
	const unknown = fields.filter((name) => typeof name !== 'string' || !types.has(name));
	if (unknown.length > 0) {
		return oneCError('NAME_NOT_FOUND', {
			message: `Field Names or IDs has names that are not in the 1C metadata of ${set}: ${unknown.map(String).join(', ')}. ${PUBLISH_HINT}`,
		});
	}
	return {
		set,
		path,
		select: selectList([...ALWAYS_FIELDS.filter((name) => types.has(name)), ...fields]),
		types,
		rows: new Map(
			tabularSections(model, set).map((section) => [section.name, typesOf(section.fields)]),
		),
		onlyPosted: fn.getNodeParameter('onlyPosted', false) === true,
		emitChanges: fn.getNodeParameter('event', 'new') === 'newOrChanged',
		lookBackHours,
	};
}

/** The stored state for `set` on `base`; another set, base or version, or no baseline, starts over. */
function readState(data: IDataObject, set: string, base: string): PollState {
	const seen: Seen = new Map();
	if (
		data.v !== STATE_VERSION ||
		data.set !== set ||
		data.base !== base ||
		data.baselined !== true
	) {
		return { baselined: false, anchor: null, from: null, cursor: null, seen };
	}
	for (const [ref, entry] of Object.entries(data.seen ?? {})) {
		if (
			GUID.test(ref) &&
			Array.isArray(entry) &&
			typeof entry[0] === 'string' &&
			typeof entry[1] === 'string'
		) {
			seen.set(ref, [entry[0], entry[1]]);
		}
	}
	const date = (value: unknown) =>
		typeof value === 'string' && NAIVE_DATE_TIME.test(value) ? value : null;
	return {
		baselined: true,
		anchor: date(data.anchor),
		from: date(data.from),
		cursor: date(data.cursor),
		seen,
	};
}

/**
 * Drops entries dated before `from`. Over SEEN_MAX entries dated before `limit`, it moves `from` up to the oldest
 * date it keeps of them. Entries from `limit` on always stay, so they do not count: a document whose entry goes must
 * be dated before the window, or it would be emitted again.
 */
function pruneSeen(
	seen: Seen,
	from: string,
	limit: string,
): { from: string; kept: Array<[string, [string, string]]> } {
	const kept = [...seen].filter(([, [, date]]) => date >= from);
	const older = kept.map(([, [, date]]) => date).filter((date) => date < limit);
	if (older.length <= SEEN_MAX) return { from, kept };
	const raised = older.sort()[older.length - SEEN_MAX];
	return { from: raised, kept: kept.filter(([, [, date]]) => date >= raised) };
}

function documentKey(
	row: Record<string, unknown>,
): { ref: string; version: string; date: string } | undefined {
	const { Ref_Key: ref, DataVersion: version } = row;
	const date = typeof row.Date === 'string' ? row.Date.slice(0, 19) : '';
	if (typeof ref !== 'string' || !GUID.test(ref) || typeof version !== 'string') return undefined;
	return NAIVE_DATE_TIME.test(date) ? { ref, version, date } : undefined;
}

/** n8n 3 gives a poll up after this time, and what it still finds goes nowhere. */
const POLL_GIVEN_UP_MS = 45_000;

/** The poll that runs now, for each trigger node. */
const running = new Map<string, { state: object; since: number }>();

/**
 * Runs a poll, unless another one of this node runs: both would start from the same state and hand over the same
 * records. n8n 2 starts the next poll while a slow one still runs, and they share one state object. n8n 3 gives each
 * poll its own, and after a crash repeats the poll that broke off beside the regular one.
 */
export async function pollOnce(
	fn: IPollFunctions,
	poll: (fn: IPollFunctions) => Promise<INodeExecutionData[]>,
): Promise<INodeExecutionData[]> {
	if (fn.getMode() === 'manual') return await poll(fn);
	const node = `${fn.getWorkflow().id} ${fn.getNode().id}`;
	const own = { state: fn.getWorkflowStaticData('node'), since: Date.now() };
	const other = running.get(node);
	if (other && (other.state === own.state || own.since - other.since < POLL_GIVEN_UP_MS)) return [];
	running.set(node, own);
	try {
		return await poll(fn);
	} finally {
		if (running.get(node) === own) running.delete(node);
	}
}

async function poll(fn: IPollFunctions): Promise<INodeExecutionData[]> {
	const client: ClientContext = { fn, creds: await readCredentials(fn), toolMode: false };
	return await withFreshNames(client, async () => {
		const model = await getModel(client);
		switch (fn.getNodeParameter('watch', 'dates')) {
			case 'compare':
				return await pollByComparing(fn, client, model);
			case 'extension':
				return await pollExtension(fn, client, model);
			default: {
				const outcome = await pollDocuments(fn, client, model);
				if (outcome instanceof OneCError) throw outcome;
				return outcome;
			}
		}
	});
}

/** A save only raises the version of a document; after a backup was restored into a file base it starts low again. */
function isLower(version: string, before: string): boolean {
	return Buffer.compare(Buffer.from(version, 'base64'), Buffer.from(before, 'base64')) < 0;
}

export async function pollDocuments(
	fn: IPollFunctions,
	client: ClientContext,
	model: ODataModel,
): Promise<INodeExecutionData[] | OneCError> {
	const settings = readSettings(fn, model);
	if (settings instanceof OneCError) return settings;
	const { path, select, types, rows: rowTypes } = settings;
	const posted = settings.onlyPosted ? 'Posted eq true' : undefined;
	const toItem = (row: Record<string, unknown>, event: 'new' | 'changed'): INodeExecutionData => ({
		json: {
			...cleanRecord(row, { toolMode: false, types, rows: rowTypes }),
			_event: event,
		} as IDataObject,
	});

	if (fn.getMode() === 'manual') {
		const sample = await fetchRows(
			client,
			path,
			[
				['$filter', andAll(['DeletionMark eq false', posted]) as string],
				['$orderby', 'Date desc'],
				['$select', select],
			],
			MANUAL_SAMPLE,
		);
		return sample.map((row) => toItem(row, 'new'));
	}

	const data = fn.getWorkflowStaticData('node');
	const base = `${client.creds.origin}${client.creds.basePath}`;
	const state = readState(data, settings.set, base);
	const now = nowLocal(client.creds.timeZone || fn.getTimezone());
	const start = windowStart(state.anchor, now, settings.lookBackHours);
	// Dates before the last window start were pruned from seen, so going back would emit them again.
	const from = state.from !== null && state.from > start ? state.from : start;
	// A window of more than POLL_MAX_ROWS documents is read in batches, oldest first, then again from its start.
	// A batch cut on a document dated after now leaves a cursor past the anchor. Once that date has passed, documents
	// created since can be dated before the cursor, so the pass starts again.
	const restart =
		state.cursor !== null && state.cursor <= now && state.cursor > (state.anchor ?? now);
	const cursor = state.cursor !== null && state.cursor > from && !restart ? state.cursor : from;
	const query = (since: string): Array<[string, string]> => [
		[
			'$filter',
			andAll([`Date ge ${dateTimeLiteral(since)}`, 'DeletionMark eq false', posted]) as string,
		],
		['$orderby', 'Date asc,Ref_Key asc'],
		['$select', select],
	];
	// 1C answers each page as its own query, so a document that leaves or enters the filter between two pages moves
	// the next page by a row. After the baseline each page starts on the last row read: if that row moved, the poll
	// reads on with a new query from its date. A row the baseline misses is emitted later, once.
	const rows: Array<Record<string, unknown>> = [];
	let next: string | null = null;
	let since = cursor;
	let read = 0;
	for (;;) {
		const back = read > 0 && state.baselined ? 1 : 0;
		const top = Math.min(PAGE_SIZE, POLL_MAX_ROWS + 1 - rows.length + back);
		const page = await fetchRows(client, path, query(since), top, read - back);
		const fence = rows[rows.length - 1];
		if (back === 1 && (page[0]?.Ref_Key !== fence.Ref_Key || page[0]?.Date !== fence.Date)) {
			const last = documentKey(fence);
			if (last === undefined) return oneCError('BAD_RESPONSE');
			// 500 or more rows share that second, so a new query would read the same page: the next poll reads on.
			if (last.date <= since) {
				next = last.date;
				break;
			}
			since = last.date;
			read = 0;
			continue;
		}
		rows.push(...page.slice(back));
		read += page.length - back;
		if (page.length < top || rows.length > POLL_MAX_ROWS) break;
	}
	if (rows.length > POLL_MAX_ROWS) {
		const last = documentKey(rows[POLL_MAX_ROWS - 1]);
		if (last === undefined) return oneCError('BAD_RESPONSE');
		// The baseline must see the whole window, or the documents it leaves out would be emitted later as new.
		if (!state.baselined) {
			return oneCError('CONFIGURATION', {
				message: `More than ${POLL_MAX_ROWS} documents are dated ${from} or later. Reduce Look Back (Hours), or check the workflow time zone and the documents dated in the future.`,
			});
		}
		if (last.date <= cursor) {
			return oneCError('CONFIGURATION', {
				message: `${POLL_MAX_ROWS} or more documents are dated ${cursor}; the trigger cannot read past them. Give them different times in 1C or mark them for deletion, and it goes on.`,
			});
		}
		rows.length = POLL_MAX_ROWS;
		next = last.date;
	}
	let items: INodeExecutionData[] = [];
	let met = 0;
	let lowered = 0;
	let anchor = state.anchor;
	// A document read twice, as after a new query, is handled once, where it was first read, with its last read.
	for (const row of new Map(rows.map((r) => [r.Ref_Key, r])).values()) {
		const key = documentKey(row);
		if (key === undefined) return oneCError('BAD_RESPONSE');
		const known = state.seen.get(key.ref);
		// The baseline emits nothing: those documents existed before the trigger was activated.
		if (state.baselined) {
			if (known === undefined) items.push(toItem(row, 'new'));
			else if (settings.emitChanges && known[0] !== key.version) {
				items.push(toItem(row, 'changed'));
				if (isLower(key.version, known[0])) lowered++;
			}
			if (known !== undefined) met++;
		}
		state.seen.set(key.ref, [key.version, key.date]);
		// A future anchor ends the window at now, so an outage longer than Look Back loses its backlog.
		if (key.date <= now && (anchor === null || key.date > anchor)) anchor = key.date;
	}

	if (allRenewed(fn, settings.set, lowered, met)) {
		items = items.filter((item) => item.json._event === 'new');
	}

	// Until a document is seen, the first poll is the anchor, so an outage before the first order is caught up too.
	const newest = anchor ?? now;
	// To fit seen, the window may give up its oldest documents, never the rows still to read or the new ones.
	const pruned = pruneSeen(state.seen, from, next !== null && next < newest ? next : newest);
	data.v = STATE_VERSION;
	data.set = settings.set;
	data.base = base;
	data.baselined = true;
	data.anchor = newest;
	data.from = pruned.from;
	data.cursor = next;
	data.seen = Object.fromEntries(pruned.kept);
	return items;
}

/** Version 1: the builder chooses first how 1C is watched. */
export class OneCTriggerV1 implements INodeType {
	description: INodeTypeDescription;

	constructor(baseDescription: INodeTypeBaseDescription) {
		this.description = {
			...baseDescription,
			version: 1,
			subtitle:
				'={{ {dates: $parameter["documentType"], compare: $parameter["compareSet"], extension: $parameter["extensionSets"]}[$parameter["watch"]] }}',
			description: 'Starts the workflow when records are created or changed in 1C:Enterprise',
			defaults: { name: '1C:Enterprise Trigger' },
			polling: true,
			inputs: [],
			outputs: [NodeConnectionTypes.Main],
			credentials: [{ name: 'oneCODataApi', required: true }],
			// A copy, because n8n puts Poll Times into the list.
			properties: [...triggerProperties],
		};
	}

	methods = { loadOptions: { getDocumentSets, getFields, getObjectSets } };

	async poll(this: IPollFunctions): Promise<INodeExecutionData[][] | null> {
		try {
			const items = await pollOnce(this, poll);
			return items.length > 0 ? [items] : null;
		} catch (error) {
			throw toNodeError(this, error, 0, false);
		}
	}
}
