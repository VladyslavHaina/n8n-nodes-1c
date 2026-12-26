import assert from 'node:assert/strict';
import { afterEach, mock, test } from 'node:test';
import type { IDataObject, INodeExecutionData } from 'n8n-workflow';
import { NodeApiError, NodeOperationError } from 'n8n-workflow';
import { windowStart } from '../../nodes/OneCTrigger/OneCTriggerV1';
import { MANUAL_SAMPLE, PAGE_SIZE, POLL_MAX_ROWS, SEEN_MAX } from '../../nodes/shared/constants';
import { nowLocal } from '../../nodes/shared/odata/literals';
import { createPollContext } from '../helpers/fake-context.cjs';
import { oneCTriggerV1 } from '../helpers/one-c.cjs';
import { edmx } from '../mock/odata-edmx.cjs';
import { MODEL } from '../mock/odata-model.cjs';
import type { MockOData, RequestLog } from '../mock/odata-server.cjs';
import { IDS, startMockOData, TRADE_BASE } from '../mock/odata-server.cjs';

const SET = 'Document_ЗаказКлиента';
// 12:00:00 in Chisinau (EET, UTC+2); with the default 24 hours the window starts at 2026-11-21T12:00:00.
const NOW = '2026-11-22T10:00:00Z';

// createPollContext freezes Date through the global mock timers.
afterEach(() => mock.timers.reset());

interface PollOptions {
	parameters?: IDataObject;
	staticData?: IDataObject;
	now?: string;
	mode?: 'trigger' | 'manual';
	timezone?: string;
	user?: { username: string; password: string };
	/** Collects the failed executions that a poll reports while it goes on. */
	gaps?: string[];
}

async function poll(odata: MockOData, opts: PollOptions = {}) {
	const context = createPollContext({
		credentials: {
			oneCODataApi: {
				baseUrl: `${odata.url}${TRADE_BASE}`,
				username: 'n8n',
				password: 'secret',
				...opts.user,
			},
		},
		parameters: {
			documentType: SET,
			event: 'new',
			onlyPosted: false,
			fields: [],
			lookBackHours: 24,
			...opts.parameters,
		},
		staticData: opts.staticData,
		now: opts.now ?? NOW,
		mode: opts.mode,
		timezone: opts.timezone,
	});
	context.__emitError = (error) => {
		if (opts.gaps === undefined) throw error;
		opts.gaps.push(error.message);
	};
	return await oneCTriggerV1.poll.call(context);
}

function emitted(result: INodeExecutionData[][] | null): IDataObject[] | null {
	return result === null ? null : result[0].map((item) => item.json);
}

function refs(result: INodeExecutionData[][] | null): unknown[] | null {
	return emitted(result)?.map((json) => json.Ref_Key) ?? null;
}

function dataRequests(odata: MockOData): RequestLog[] {
	return odata.log.filter((entry) => entry.path.endsWith(`/${SET}`));
}

function param(entry: RequestLog, name: string): string | undefined {
	return entry.params.find(([key]) => key === name)?.[1];
}

function plusSeconds(naive: string, seconds: number): string {
	return new Date(Date.parse(`${naive}Z`) + seconds * 1000).toISOString().slice(0, 19);
}

/** Adds `count` documents, `perSecond` to a second from `start`; returns their refs in the trigger's order. */
function addBurst(
	odata: MockOData,
	count: number,
	start: string,
	perSecond: number,
	fields: IDataObject = {},
): string[] {
	const added: Array<[string, string]> = [];
	for (let i = 0; i < count; i++) {
		const date = plusSeconds(start, Math.floor(i / perSecond));
		added.push([
			date,
			odata.addRow(SET, { Number: `B-${i}`, Date: date, ...fields }).Ref_Key as string,
		]);
	}
	return added.sort(([d1, r1], [d2, r2]) => (d1 + r1 < d2 + r2 ? -1 : 1)).map(([, r]) => r);
}

/** Polls once at each time and returns every ref emitted, in order. */
async function pollAt(odata: MockOData, opts: PollOptions, times: string[]): Promise<unknown[]> {
	const all: unknown[] = [];
	for (const now of times) all.push(...(refs(await poll(odata, { ...opts, now })) ?? []));
	return all;
}

function storedRow(odata: MockOData, ref: string): IDataObject {
	const row = odata.state.rows.get(SET)?.find((r) => r.Ref_Key === ref);
	assert.ok(row, `row ${ref}`);
	return row as IDataObject;
}

test('nowLocal gives the naive local time in Europe/Chisinau across both 2026 DST changes', () => {
	const cases: Array<[string, string]> = [
		['2026-03-29T00:59:59Z', '2026-03-29T02:59:59'],
		// Clocks jump from 03:00 EET to 04:00 EEST.
		['2026-03-29T01:00:00Z', '2026-03-29T04:00:00'],
		['2026-07-01T09:00:00Z', '2026-07-01T12:00:00'],
		['2026-10-25T00:59:59Z', '2026-10-25T03:59:59'],
		// Clocks go back from 04:00 EEST to 03:00 EET, so 03:00 to 03:59 happens twice.
		['2026-10-25T01:00:00Z', '2026-10-25T03:00:00'],
		['2026-12-31T22:00:00Z', '2027-01-01T00:00:00'],
	];
	for (const [utc, local] of cases) {
		assert.equal(nowLocal('Europe/Chisinau', new Date(utc)), local, utc);
	}
	createPollContext({ now: '2026-10-25T01:30:00Z' });
	assert.equal(nowLocal('Europe/Chisinau'), '2026-10-25T03:30:00', 'reads the current clock');
});

test('the window starts at min(anchor, now) minus the look-back, in naive arithmetic', () => {
	assert.equal(windowStart(null, '2026-11-22T12:00:00', 24), '2026-11-21T12:00:00');
	assert.equal(
		windowStart('2026-11-20T10:15:00', '2026-11-22T12:00:00', 24),
		'2026-11-19T10:15:00',
	);
	assert.equal(
		windowStart('2026-12-31T10:00:00', '2026-11-22T12:00:00', 24),
		'2026-11-21T12:00:00',
	);
	// One naive hour before 04:00 on 29 March is 03:00, an hour Chisinau clocks skip that day.
	assert.equal(windowStart(null, '2026-03-29T04:00:00', 1), '2026-03-29T03:00:00');
	assert.equal(windowStart(null, '2026-03-01T06:00:00', 168), '2026-02-22T06:00:00');
});

test(
	'manual mode returns at most MANUAL_SAMPLE documents, newest first, and keeps the state',
	{ timeout: 20_000 },
	async (t) => {
		const odata = await startMockOData();
		t.after(() => odata.close());
		for (let i = 0; i <= MANUAL_SAMPLE; i++) {
			odata.addRow(SET, { Number: `M-${i}`, Date: `2026-11-23T0${i}:00:00` });
		}
		const staticData: IDataObject = {
			v: 1,
			set: SET,
			baselined: true,
			anchor: '2026-11-22T11:00:00',
			seen: { [IDS.orderPosted]: ['AAAAAAAAAAA=', '2026-11-21T14:30:00'] },
		};
		const before = structuredClone(staticData);

		const result = emitted(await poll(odata, { staticData, mode: 'manual' }));

		assert.deepEqual(
			result?.map((json) => [json.Number, json._event]),
			[5, 4, 3, 2, 1].map((n) => [`M-${n}`, 'new']),
		);
		assert.deepEqual(staticData, before);
		const [request] = dataRequests(odata);
		assert.equal(param(request, '$orderby'), 'Date desc');
		assert.equal(param(request, '$top'), String(MANUAL_SAMPLE));
		assert.equal(param(request, '$filter'), '(DeletionMark eq false)');
	},
);

test(
	'the first poll pages the whole window, emits nothing and sets baselined, even with no rows',
	{ timeout: 20_000 },
	async (t) => {
		const odata = await startMockOData();
		t.after(() => odata.close());
		const count = PAGE_SIZE + 10;
		for (let i = 0; i < count; i++) {
			odata.addRow(SET, { Number: `B-${i}`, Date: plusSeconds('2026-11-22T00:00:00', i) });
		}
		const staticData: IDataObject = {};

		assert.equal(await poll(odata, { staticData }), null);

		assert.equal(staticData.v, 1);
		assert.equal(staticData.set, SET);
		assert.equal(staticData.baselined, true);
		assert.equal(staticData.anchor, plusSeconds('2026-11-22T00:00:00', count - 1));
		// The window also holds the posted seed order; the draft is older and the marked one is deleted.
		const seen = staticData.seen as IDataObject;
		assert.equal(Object.keys(seen).length, count + 1);
		assert.ok(IDS.orderPosted in seen);
		assert.ok(!(IDS.orderDraft in seen) && !(IDS.orderMarked in seen));
		assert.deepEqual(
			dataRequests(odata).map((r) => [param(r, '$top'), param(r, '$skip')]),
			[
				[String(PAGE_SIZE), '0'],
				[String(PAGE_SIZE), String(PAGE_SIZE)],
			],
		);

		const empty: IDataObject = {};
		assert.equal(await poll(odata, { staticData: empty, now: '2026-12-31T10:00:00Z' }), null);
		assert.deepEqual(empty, {
			v: 1,
			set: SET,
			base: `${odata.url}${TRADE_BASE}`,
			baselined: true,
			anchor: '2026-12-31T12:00:00',
			from: '2026-12-30T12:00:00',
			cursor: null,
			seen: {},
		});
	},
);

test(
	'after the baseline a poll emits only documents it has not seen',
	{ timeout: 20_000 },
	async (t) => {
		const odata = await startMockOData();
		t.after(() => odata.close());
		const staticData: IDataObject = {};
		await poll(odata, { staticData });
		const later = odata.addRow(SET, { Number: 'N-1', Date: '2026-11-22T12:05:00' });
		const earlier = odata.addRow(SET, { Number: 'N-2', Date: '2026-11-22T12:01:00' });
		const backDated = odata.addRow(SET, { Number: 'N-3', Date: '2026-11-21T20:00:00' });

		const result = emitted(await poll(odata, { staticData, now: '2026-11-22T10:10:00Z' }));

		assert.deepEqual(
			result?.map((json) => [json.Ref_Key, json._event]),
			[backDated, earlier, later].map((row) => [row.Ref_Key, 'new']),
		);
		assert.equal(await poll(odata, { staticData, now: '2026-11-22T10:20:00Z' }), null);
	},
);

test(
	'a tabular section named in Fields comes with the numbers of its rows as numbers',
	{ timeout: 20_000 },
	async (t) => {
		const odata = await startMockOData();
		t.after(() => odata.close());
		const staticData: IDataObject = {};
		const parameters = { fields: ['Товары'] };
		await poll(odata, { staticData, parameters });
		const row = { Номенклатура_Key: IDS.adidas, Количество: 2, Цена: 1299, Сумма: 2598 };
		const order = odata.addRow(SET, { Number: 'N-1', Date: '2026-11-22T12:05:00', Товары: [row] });

		const result = emitted(
			await poll(odata, { staticData, parameters, now: '2026-11-22T10:10:00Z' }),
		);

		// 1C sends LineNumber, an Int64, as text.
		assert.deepEqual(result?.[0].Товары, [{ Ref_Key: order.Ref_Key, LineNumber: 1, ...row }]);
	},
);

test(
	'newOrChanged emits a document again when its DataVersion changes; new does not',
	{ timeout: 20_000 },
	async (t) => {
		const odata = await startMockOData();
		t.after(() => odata.close());
		const changes: IDataObject = {};
		const onlyNew: IDataObject = {};
		const newOrChanged = { event: 'newOrChanged' };
		await poll(odata, { staticData: changes, parameters: newOrChanged });
		await poll(odata, { staticData: onlyNew });
		storedRow(odata, IDS.orderPosted).DataVersion = 'AAAAAAAAAGQ=';

		const result = emitted(await poll(odata, { staticData: changes, parameters: newOrChanged }));

		assert.deepEqual(
			result?.map((json) => [json.Ref_Key, json._event, json.DataVersion]),
			[[IDS.orderPosted, 'changed', 'AAAAAAAAAGQ=']],
		);
		assert.equal(await poll(odata, { staticData: changes, parameters: newOrChanged }), null);
		assert.equal(await poll(odata, { staticData: onlyNew }), null);
	},
);

test(
	'when the versions of most documents go back, as after a restored backup, it is said once and they are not emitted',
	{ timeout: 20_000 },
	async (t) => {
		const odata = await startMockOData();
		t.after(() => odata.close());
		const old = addBurst(odata, 30, '2026-11-22T08:00:00', 1);
		const staticData: IDataObject = {};
		const gaps: string[] = [];
		const options = { staticData, gaps, parameters: { event: 'newOrChanged' } };
		await poll(odata, options);
		// Version 1 for every record, and in 1C the number of the record in its table.
		for (const ref of old) storedRow(odata, ref).DataVersion = 'AAAAAAAAAAE=';
		const [added] = addBurst(odata, 1, '2026-11-22T11:00:00', 1);
		assert.deepEqual(refs(await poll(odata, options)), [added]);
		assert.equal(gaps.length, 1);
		assert.match(gaps[0], /^30 of 3\d known records of Document_ЗаказКлиента have a new version/);
		assert.equal(await poll(odata, options), null);
		storedRow(odata, old[4]).DataVersion = 'AAAAAAAAAAI=';
		assert.deepEqual(refs(await poll(odata, options)), [old[4]]);
		assert.equal(gaps.length, 1);
		// With New Document alone no change is emitted, so there is nothing to say.
		for (const ref of old) storedRow(odata, ref).DataVersion = 'AAAAAAAAAAA=';
		assert.equal(await poll(odata, { ...options, parameters: { event: 'new' } }), null);
		assert.equal(gaps.length, 1);
	},
);

test('drafts that are all posted before the next poll are all changed', async (t) => {
	const odata = await startMockOData();
	t.after(() => odata.close());
	const drafts = addBurst(odata, 30, '2026-11-22T08:00:00', 1);
	const staticData: IDataObject = {};
	const options = { staticData, parameters: { event: 'newOrChanged' } };
	await poll(odata, options);
	drafts.forEach((ref, i) => {
		const version = Buffer.from([0, 0, 0, 1, 0, 0, 0, i]).toString('base64');
		Object.assign(storedRow(odata, ref), { Posted: true, DataVersion: version });
	});
	// No failed execution: poll() throws it when no list is given for it.
	const items = emitted(await poll(odata, options)) ?? [];
	assert.deepEqual(items.map((json) => json.Ref_Key).sort(), [...drafts].sort());
	assert.ok(items.every((json) => json._event === 'changed'));
});

test('a document dated in the future does not move the window', { timeout: 20_000 }, async (t) => {
	const odata = await startMockOData();
	t.after(() => odata.close());
	odata.addRow(SET, { Number: 'F-1', Date: '2026-12-31T10:00:00' });
	const staticData: IDataObject = {};
	await poll(odata, { staticData });
	// F-1 is after now, so the posted seed order stays the anchor and the window keeps its start.
	assert.equal(staticData.anchor, '2026-11-21T14:30:00');
	const current = odata.addRow(SET, { Number: 'F-2', Date: '2026-11-22T12:30:00' });
	odata.log.length = 0;

	const result = emitted(await poll(odata, { staticData, now: '2026-11-22T11:00:00Z' }));

	assert.equal(
		param(dataRequests(odata)[0], '$filter'),
		"(Date ge datetime'2026-11-21T12:00:00') and (DeletionMark eq false)",
	);
	assert.deepEqual(
		result?.map((json) => json.Ref_Key),
		[current.Ref_Key],
	);
});

test(
	'only a date that has passed moves the anchor, so an outage longer than Look Back is caught up',
	{ timeout: 20_000 },
	async (t) => {
		const odata = await startMockOData();
		t.after(() => odata.close());
		const staticData: IDataObject = {};
		await poll(odata, { staticData });
		// A mistyped year: dated after every poll below.
		const typo = odata.addRow(SET, { Number: 'F-1', Date: '2026-12-31T10:00:00' });
		assert.deepEqual(refs(await poll(odata, { staticData, now: '2026-11-22T10:01:00Z' })), [
			typo.Ref_Key,
		]);
		// n8n is down for three days while 1C takes orders.
		const outage = [
			odata.addRow(SET, { Number: 'O-1', Date: '2026-11-22T15:00:00' }),
			odata.addRow(SET, { Number: 'O-2', Date: '2026-11-23T09:00:00' }),
			odata.addRow(SET, { Number: 'O-3', Date: '2026-11-25T11:00:00' }),
		];
		assert.deepEqual(
			refs(await poll(odata, { staticData, now: '2026-11-25T10:00:00Z' })),
			outage.map((row) => row.Ref_Key),
		);

		// The 1C clock runs two minutes ahead of n8n.
		const ahead = odata.addRow(SET, { Number: 'F-2', Date: '2026-11-25T12:03:00' });
		assert.deepEqual(refs(await poll(odata, { staticData, now: '2026-11-25T10:01:00Z' })), [
			ahead.Ref_Key,
		]);
		assert.equal(staticData.anchor, '2026-11-25T11:00:00');
		assert.equal(await poll(odata, { staticData, now: '2026-11-25T10:05:00Z' }), null);
		assert.equal(staticData.anchor, '2026-11-25T12:03:00');

		// A date equal to now counts as passed.
		odata.addRow(SET, { Number: 'F-3', Date: '2026-11-25T12:06:00' });
		await poll(odata, { staticData, now: '2026-11-25T10:06:00Z' });
		assert.equal(staticData.anchor, '2026-11-25T12:06:00');
	},
);

test(
	'with no past-dated document yet the first poll is the anchor, so an outage before the first order is caught up',
	{ timeout: 20_000 },
	async (t) => {
		const odata = await startMockOData();
		t.after(() => odata.close());
		// A mistyped year is the only document in the first window.
		odata.addRow(SET, { Number: 'F-1', Date: '2026-12-31T10:00:00' });
		const staticData: IDataObject = {};
		await poll(odata, { staticData, now: '2026-11-23T10:00:00Z' });
		assert.equal(staticData.anchor, '2026-11-23T12:00:00');
		// The 1C clock runs two minutes ahead of n8n, so this date has not passed and keeps the anchor.
		const ahead = odata.addRow(SET, { Number: 'S-1', Date: '2026-11-23T12:03:00' });
		assert.deepEqual(refs(await poll(odata, { staticData, now: '2026-11-23T10:01:00Z' })), [
			ahead.Ref_Key,
		]);
		assert.equal(staticData.anchor, '2026-11-23T12:00:00');
		// n8n is down for three days while 1C takes orders.
		const outage = [
			odata.addRow(SET, { Number: 'O-1', Date: '2026-11-23T15:00:00' }),
			odata.addRow(SET, { Number: 'O-2', Date: '2026-11-24T09:00:00' }),
			odata.addRow(SET, { Number: 'O-3', Date: '2026-11-26T11:00:00' }),
		];
		assert.deepEqual(
			refs(await poll(odata, { staticData, now: '2026-11-26T10:00:00Z' })),
			outage.map((row) => row.Ref_Key),
		);
	},
);

test(
	'a date moves the anchor only once it has passed in the workflow time zone',
	{ timeout: 20_000 },
	async (t) => {
		const odata = await startMockOData();
		t.after(() => odata.close());
		const staticData: IDataObject = {};
		await poll(odata, { staticData, timezone: 'UTC' });
		// 11:00 has passed in Chisinau (12:01) but not in UTC (10:01).
		const z1 = odata.addRow(SET, { Number: 'Z-1', Date: '2026-11-22T11:00:00' });
		assert.deepEqual(
			refs(await poll(odata, { staticData, now: '2026-11-22T10:01:00Z', timezone: 'UTC' })),
			[z1.Ref_Key],
		);
		assert.equal(staticData.anchor, '2026-11-21T14:30:00');
	},
);

test(
	'the window does not move back at a DST fall-back, so nothing is emitted twice',
	{ timeout: 20_000 },
	async (t) => {
		const odata = await startMockOData();
		t.after(() => odata.close());
		const staticData: IDataObject = {};
		await poll(odata, { staticData, now: '2026-10-24T00:30:00Z' });
		const d1 = odata.addRow(SET, { Number: 'D-1', Date: '2026-10-24T03:40:00' });
		assert.deepEqual(refs(await poll(odata, { staticData, now: '2026-10-24T00:45:00Z' })), [
			d1.Ref_Key,
		]);
		const d2 = odata.addRow(SET, { Number: 'D-2', Date: '2026-10-25T03:59:00' });
		assert.deepEqual(refs(await poll(odata, { staticData, now: '2026-10-25T00:59:30Z' })), [
			d2.Ref_Key,
		]);
		// 03:59:40 EEST: the window starts a day before the anchor D-2, after D-1, which leaves seen.
		assert.equal(await poll(odata, { staticData, now: '2026-10-25T00:59:40Z' }), null);
		odata.log.length = 0;

		// 03:02 EET: the clocks went back an hour, so the anchor D-2 is after now.
		assert.equal(await poll(odata, { staticData, now: '2026-10-25T01:02:00Z' }), null);
		assert.equal(
			param(dataRequests(odata)[0], '$filter'),
			"(Date ge datetime'2026-10-24T03:59:00') and (DeletionMark eq false)",
		);
	},
);

test(
	'the window does not move back when the workflow time zone changes',
	{ timeout: 20_000 },
	async (t) => {
		const odata = await startMockOData();
		t.after(() => odata.close());
		const staticData: IDataObject = {};
		await poll(odata, { staticData, now: '2026-11-23T08:00:00Z' });
		const y1 = odata.addRow(SET, { Number: 'Y-1', Date: '2026-11-23T09:30:00' });
		assert.deepEqual(refs(await poll(odata, { staticData, now: '2026-11-23T08:01:00Z' })), [
			y1.Ref_Key,
		]);
		const t1 = odata.addRow(SET, { Number: 'T-1', Date: '2026-11-24T09:55:00' });
		assert.deepEqual(refs(await poll(odata, { staticData, now: '2026-11-24T08:00:00Z' })), [
			t1.Ref_Key,
		]);
		// 10:01 in Chisinau: the window starts at 2026-11-23T09:55:00, so Y-1 leaves seen.
		assert.equal(await poll(odata, { staticData, now: '2026-11-24T08:01:00Z' }), null);

		// In UTC the clock reads two hours earlier.
		assert.equal(
			await poll(odata, { staticData, now: '2026-11-24T08:02:00Z', timezone: 'UTC' }),
			null,
		);
	},
);

test('the window does not move back when Look Back grows', { timeout: 20_000 }, async (t) => {
	const odata = await startMockOData();
	t.after(() => odata.close());
	const staticData: IDataObject = {};
	await poll(odata, { staticData });
	const l1 = odata.addRow(SET, { Number: 'L-1', Date: '2026-11-22T12:05:00' });
	assert.deepEqual(refs(await poll(odata, { staticData, now: '2026-11-22T10:10:00Z' })), [
		l1.Ref_Key,
	]);
	const l2 = odata.addRow(SET, { Number: 'L-2', Date: '2026-11-23T12:30:00' });
	assert.deepEqual(refs(await poll(odata, { staticData, now: '2026-11-23T10:35:00Z' })), [
		l2.Ref_Key,
	]);
	// The window starts at 2026-11-22T12:30:00, so L-1 and the posted seed order leave seen.
	assert.equal(await poll(odata, { staticData, now: '2026-11-23T10:40:00Z' }), null);

	const longer = { lookBackHours: 48 };
	assert.equal(
		await poll(odata, { staticData, now: '2026-11-23T10:45:00Z', parameters: longer }),
		null,
	);
});

test(
	'the first poll after the baseline does not reach before the baseline window',
	{ timeout: 20_000 },
	async (t) => {
		const odata = await startMockOData();
		t.after(() => odata.close());
		// It existed before activation, dated before the baseline window but within a day of the anchor.
		odata.addRow(SET, { Number: 'S-1', Date: '2026-11-21T08:00:00' });
		const staticData: IDataObject = {};
		await poll(odata, { staticData });
		assert.equal(staticData.anchor, '2026-11-21T14:30:00');

		assert.equal(await poll(odata, { staticData, now: '2026-11-22T10:01:00Z' }), null);
	},
);

test(
	'seen drops entries dated before the window and keeps at most SEEN_MAX, oldest removed first',
	{ timeout: 20_000 },
	async (t) => {
		const odata = await startMockOData();
		t.after(() => odata.close());
		const ref = (n: number) => `${n.toString(16).padStart(8, '0')}-0000-4000-8000-000000000000`;
		// The anchor is before now, so the window starts at 2026-11-21T11:00:00.
		const state = (seen: IDataObject): IDataObject => ({
			v: 1,
			set: SET,
			base: `${odata.url}${TRADE_BASE}`,
			baselined: true,
			anchor: '2026-11-22T11:00:00',
			seen,
		});
		const pruned = state({
			[ref(1)]: ['AAAAAAAAAAE=', '2026-11-21T10:59:59'],
			[ref(2)]: ['AAAAAAAAAAE=', '2026-11-21T11:00:00'],
		});
		await poll(odata, { staticData: pruned });
		assert.deepEqual(
			Object.keys(pruned.seen as IDataObject).sort(),
			[ref(2), IDS.orderPosted].sort(),
		);

		const seen: IDataObject = {};
		for (let i = 1; i <= SEEN_MAX + 5; i++) {
			seen[ref(i)] = ['AAAAAAAAAAE=', plusSeconds('2026-11-21T11:00:00', i)];
		}
		const capped = state(seen);
		await poll(odata, { staticData: capped });

		const kept = capped.seen as IDataObject;
		assert.equal(Object.keys(kept).length, SEEN_MAX);
		// The window holds SEEN_MAX + 6 entries with the posted seed order, so the 6 oldest go.
		for (let i = 1; i <= 6; i++) assert.ok(!(ref(i) in kept), `oldest ${i}`);
		assert.ok(ref(7) in kept);
		assert.ok(ref(SEEN_MAX + 5) in kept);
		assert.ok(IDS.orderPosted in kept);
	},
);

test('another documentType or state version resets the state', { timeout: 20_000 }, async (t) => {
	const odata = await startMockOData();
	t.after(() => odata.close());
	const base = `${odata.url}${TRADE_BASE}`;
	const other: IDataObject = {
		v: 1,
		set: 'Document_РеализацияТоваровУслуг',
		base,
		baselined: true,
		anchor: '2026-11-22T11:00:00',
		seen: { [IDS.orderPosted]: ['AAAAAAAAAAA=', '2026-11-21T14:30:00'] },
	};

	// Without the reset, the old DataVersion would emit the posted order as changed.
	assert.equal(
		await poll(odata, { staticData: other, parameters: { event: 'newOrChanged' } }),
		null,
	);

	assert.deepEqual(other, {
		v: 1,
		set: SET,
		base,
		baselined: true,
		anchor: '2026-11-21T14:30:00',
		from: '2026-11-21T12:00:00',
		cursor: null,
		seen: {
			[IDS.orderPosted]: [storedRow(odata, IDS.orderPosted).DataVersion, '2026-11-21T14:30:00'],
		},
	});

	// Without the reset, the posted order would be emitted as new.
	const older: IDataObject = { v: 0, set: SET, base, baselined: true, anchor: null, seen: {} };
	assert.equal(await poll(odata, { staticData: older }), null);
	assert.equal(older.v, 1);
	assert.ok(IDS.orderPosted in (older.seen as IDataObject));
});

test(
	'a state from another 1C base starts over; another user of the same base keeps it',
	{ timeout: 20_000 },
	async (t) => {
		const copy = await startMockOData();
		t.after(() => copy.close());
		const production = await startMockOData();
		t.after(() => production.close());
		const staticData: IDataObject = {};
		await poll(copy, { staticData });
		copy.addRow(SET, { Number: 'C-1', Date: '2026-11-22T12:05:00' });
		assert.equal(emitted(await poll(copy, { staticData, now: '2026-11-22T10:06:00Z' }))?.length, 1);
		// The copy never had this order; it existed in production before the switch.
		production.addRow(SET, { Number: 'P-1', Date: '2026-11-22T11:00:00' });

		assert.equal(await poll(production, { staticData, now: '2026-11-22T10:10:00Z' }), null);

		assert.equal(staticData.base, `${production.url}${TRADE_BASE}`);
		const next = production.addRow(SET, { Number: 'P-2', Date: '2026-11-22T12:15:00' });
		const otherUser = { username: 'Интеграция', password: 'пароль' };
		assert.deepEqual(
			refs(await poll(production, { staticData, now: '2026-11-22T10:20:00Z', user: otherUser })),
			[next.Ref_Key],
		);
	},
);

test(
	'more than POLL_MAX_ROWS documents fail the first poll; a baselined trigger reads them in batches',
	{ timeout: 60_000 },
	async (t) => {
		const odata = await startMockOData();
		t.after(() => odata.close());
		// With the posted seed order the window holds POLL_MAX_ROWS + 1 documents.
		const xs: unknown[] = [];
		for (let i = 0; i < POLL_MAX_ROWS; i++) {
			xs.push(
				odata.addRow(SET, { Number: `X-${i}`, Date: plusSeconds('2026-11-22T00:00:00', i) })
					.Ref_Key,
			);
		}
		const staticData: IDataObject = {};

		await assert.rejects(
			poll(odata, { staticData }),
			(err: unknown) =>
				err instanceof NodeOperationError &&
				err.message ===
					`More than ${POLL_MAX_ROWS} documents are dated 2026-11-21T12:00:00 or later. Reduce Look Back (Hours), or check the workflow time zone and the documents dated in the future.`,
		);

		assert.deepEqual(staticData, {});
		const pages = dataRequests(odata);
		assert.equal(pages.length, POLL_MAX_ROWS / PAGE_SIZE + 1);
		assert.equal(param(pages[pages.length - 1], '$top'), '1');

		// Baselined, it emits the oldest POLL_MAX_ROWS, reads on from the last of them, then starts the window again.
		const base = `${odata.url}${TRADE_BASE}`;
		const cut = plusSeconds('2026-11-22T00:00:00', POLL_MAX_ROWS - 2);
		const cases: Array<[string | null, string]> = [
			[null, '2026-11-21T12:00:00'],
			['2026-11-22T11:00:00', '2026-11-21T11:00:00'],
		];
		for (const [anchor, start] of cases) {
			const anchored: IDataObject = { v: 1, set: SET, base, baselined: true, anchor, seen: {} };
			assert.equal(emitted(await poll(odata, { staticData: anchored }))?.length, POLL_MAX_ROWS);
			assert.equal(anchored.from, start, String(anchor));
			assert.equal(anchored.cursor, cut);
			assert.equal(anchored.anchor, anchor ?? cut);
			assert.equal(Object.keys(anchored.seen as IDataObject).length, POLL_MAX_ROWS);
			assert.deepEqual(refs(await poll(odata, { staticData: anchored })), [xs[POLL_MAX_ROWS - 1]]);
			assert.equal(anchored.cursor, null);
			assert.equal(await poll(odata, { staticData: anchored }), null);
		}
	},
);

test(
	'a burst of more than POLL_MAX_ROWS documents within Look Back is caught up batch by batch',
	{ timeout: 60_000 },
	async (t) => {
		const odata = await startMockOData();
		t.after(() => odata.close());
		const parameters = { lookBackHours: 1 };
		odata.addRow(SET, { Number: 'A-1', Date: '2026-11-22T11:30:00' });
		const staticData: IDataObject = {};
		await poll(odata, { staticData, parameters });
		// Four documents a second for 42 minutes, all dated before the next poll.
		const order = addBurst(odata, POLL_MAX_ROWS + 10, '2026-11-22T11:31:00', 4);

		const first = refs(await poll(odata, { staticData, parameters, now: '2026-11-22T11:00:00Z' }));
		assert.deepEqual(first, order.slice(0, POLL_MAX_ROWS - 1));
		const second = refs(await poll(odata, { staticData, parameters, now: '2026-11-22T11:01:00Z' }));
		assert.deepEqual(second, order.slice(POLL_MAX_ROWS - 1));
	},
);

test(
	'a batch that ends after now reads on at once, and the window never moves back before its start',
	{ timeout: 60_000 },
	async (t) => {
		const odata = await startMockOData();
		t.after(() => odata.close());
		const parameters = { lookBackHours: 1 };
		// Dated before the first window, so it must never be emitted.
		odata.addRow(SET, { Number: 'Z-1', Date: '2026-11-22T10:45:00' });
		odata.addRow(SET, { Number: 'A-1', Date: '2026-11-22T11:30:00' });
		const staticData: IDataObject = {};
		await poll(odata, { staticData, parameters });
		const order = addBurst(odata, POLL_MAX_ROWS + 10, '2026-11-22T11:31:00', 4);
		// The workflow time zone becomes UTC: now is 10:30, before the window start and every new document.
		const utc = { staticData, parameters, timezone: 'UTC' };
		const first = refs(await poll(odata, { ...utc, now: '2026-11-22T10:30:00Z' }));
		assert.deepEqual(first, order.slice(0, POLL_MAX_ROWS - 1));
		const rest = refs(await poll(odata, { ...utc, now: '2026-11-22T10:31:00Z' }));
		assert.deepEqual(rest, order.slice(POLL_MAX_ROWS - 1));
		assert.equal(await poll(odata, { ...utc, now: '2026-11-22T10:32:00Z' }), null);
	},
);

test(
	'POLL_MAX_ROWS documents with one date stop the trigger with an error naming that date',
	{ timeout: 60_000 },
	async (t) => {
		const odata = await startMockOData();
		t.after(() => odata.close());
		const parameters = { lookBackHours: 1 };
		odata.addRow(SET, { Number: 'A-1', Date: '2026-11-22T11:30:00' });
		const staticData: IDataObject = {};
		await poll(odata, { staticData, parameters });
		// An import that dates all its documents with the same second.
		for (let i = 0; i <= POLL_MAX_ROWS; i++) {
			odata.addRow(SET, { Number: `I-${i}`, Date: '2026-11-22T11:45:00' });
		}
		const now = '2026-11-22T11:00:00Z';
		const first = refs(await poll(odata, { staticData, parameters, now }));
		assert.equal(first?.length, POLL_MAX_ROWS - 1);
		await assert.rejects(
			poll(odata, { staticData, parameters, now }),
			(err: unknown) =>
				err instanceof NodeOperationError &&
				err.message ===
					`${POLL_MAX_ROWS} or more documents are dated 2026-11-22T11:45:00; the trigger cannot read past them. Give them different times in 1C or mark them for deletion, and it goes on.`,
		);
		for (const row of odata.state.rows.get(SET) ?? []) {
			if (String(row.Number).startsWith('I-')) row.DeletionMark = true;
		}
		const later = odata.addRow(SET, { Number: 'N-1', Date: '2026-11-22T11:50:00' }).Ref_Key;
		assert.deepEqual(refs(await poll(odata, { staticData, parameters, now })), [later]);
	},
);

test(
	'a trigger behind by more than POLL_MAX_ROWS documents catches up in batches, oldest first',
	{ timeout: 60_000 },
	async (t) => {
		const odata = await startMockOData();
		t.after(() => odata.close());
		const parameters = { lookBackHours: 1 };
		odata.addRow(SET, { Number: 'A-1', Date: '2026-11-22T11:30:00' });
		const staticData: IDataObject = {};
		await poll(odata, { staticData, parameters });
		// A pause on a busy base: two documents a second, all dated after the anchor.
		const order = addBurst(odata, POLL_MAX_ROWS + 10, '2026-11-23T00:00:00', 2);

		// With A-1 the batch holds POLL_MAX_ROWS - 1 of them and ends inside a pair with one date.
		const first = refs(await poll(odata, { staticData, parameters, now: '2026-11-25T10:00:00Z' }));
		assert.deepEqual(first, order.slice(0, POLL_MAX_ROWS - 1));
		assert.equal(staticData.anchor, plusSeconds('2026-11-23T00:00:00', (POLL_MAX_ROWS - 2) / 2));
		const second = refs(await poll(odata, { staticData, parameters, now: '2026-11-25T10:01:00Z' }));
		assert.deepEqual(second, order.slice(POLL_MAX_ROWS - 1));
		assert.equal(await poll(odata, { staticData, parameters, now: '2026-11-25T10:02:00Z' }), null);
	},
);

test(
	'a batch that ends in the future does not shorten the window',
	{ timeout: 60_000 },
	async (t) => {
		const odata = await startMockOData();
		t.after(() => odata.close());
		const staticData: IDataObject = {};
		await poll(odata, { staticData });
		// An import with a mistyped year.
		const future = addBurst(odata, POLL_MAX_ROWS + 1, '2027-11-22T10:00:00', 1);
		const first = await pollAt(odata, { staticData }, [
			'2026-11-22T10:05:00Z',
			'2026-11-22T10:10:00Z',
		]);
		assert.deepEqual(first, future);
		// Saved after the last poll, but dated before it.
		const late = odata.addRow(SET, { Number: 'L-1', Date: '2026-11-22T12:09:00' }).Ref_Key;
		assert.deepEqual(refs(await poll(odata, { staticData, now: '2026-11-22T10:15:00Z' })), [late]);
	},
);

test(
	'while the window holds more than POLL_MAX_ROWS documents, one posted late is still emitted',
	{ timeout: 60_000 },
	async (t) => {
		const odata = await startMockOData();
		t.after(() => odata.close());
		const parameters = { lookBackHours: 1, onlyPosted: true };
		odata.addRow(SET, { Number: 'A-1', Date: '2026-11-22T11:30:00', Posted: true });
		const staticData: IDataObject = {};
		await poll(odata, { staticData, parameters });
		const draft = odata.addRow(SET, { Number: 'D-1', Date: '2026-11-22T11:35:00', Posted: false });
		const order = addBurst(odata, POLL_MAX_ROWS + 10, '2026-11-22T11:31:00', 4, { Posted: true });
		const times = ['2026-11-22T11:00:00Z', '2026-11-22T11:01:00Z'];
		assert.deepEqual(await pollAt(odata, { staticData, parameters }, times), order);

		storedRow(odata, draft.Ref_Key as string).Posted = true;
		const posted = refs(await poll(odata, { staticData, parameters, now: '2026-11-22T11:02:00Z' }));
		assert.deepEqual(posted, [draft.Ref_Key]);
	},
);

test(
	'a row that 1C moves between two pages makes the poll read on from the last row read, so even after an outage none is skipped',
	{ timeout: 60_000 },
	async (t) => {
		const odata = await startMockOData();
		t.after(() => odata.close());
		const staticData: IDataObject = {};
		await poll(odata, { staticData });
		// n8n is down for three days while 2,000 orders come in, one every 130 seconds.
		const order = Array.from(
			{ length: 2000 },
			(_, i) =>
				odata.addRow(SET, { Number: `O-${i}`, Date: plusSeconds('2026-11-22T12:01:00', i * 130) })
					.Ref_Key as string,
		);
		// Before the second page is read, a document on the first is marked for deletion and the last one read is dated
		// after the next, so the second page starts with that same document, but a row late.
		const push = odata.log.push.bind(odata.log);
		let requests = 0;
		odata.log.push = (...entries: RequestLog[]) => {
			if (entries.some((entry) => entry.path.endsWith(`/${SET}`)) && ++requests === 2) {
				storedRow(odata, order[4]).DeletionMark = true;
				const date = plusSeconds('2026-11-22T12:01:00', (PAGE_SIZE - 1) * 130 + 60);
				storedRow(odata, order[PAGE_SIZE - 2]).Date = date;
			}
			return push(...entries);
		};
		const before = dataRequests(odata).length;
		assert.deepEqual(refs(await poll(odata, { staticData, now: '2026-11-25T11:00:00Z' })), order);
		assert.equal(staticData.cursor, null);
		// One request more than the 5 without the change: a new query from the old date of the last row read.
		const pages = dataRequests(odata).slice(before);
		assert.equal(pages.length, 6);
		assert.deepEqual(
			[param(pages[2], '$skip'), param(pages[2], '$filter')],
			[
				'0',
				`(Date ge datetime'${plusSeconds('2026-11-22T12:01:00', (PAGE_SIZE - 2) * 130)}') and (DeletionMark eq false)`,
			],
		);
	},
);

test(
	'when 1C changes a row already read before every page, the poll still reads on at one request more per change',
	{ timeout: 60_000 },
	async (t) => {
		const odata = await startMockOData();
		t.after(() => odata.close());
		const staticData: IDataObject = {};
		await poll(odata, { staticData });
		const order = addBurst(odata, 5000, '2026-11-22T12:01:00', 1);
		// Before each page but the first of a query, the row before the last one read is marked for deletion.
		const push = odata.log.push.bind(odata.log);
		odata.log.push = (...entries: RequestLog[]) => {
			for (const entry of entries) {
				const skip = Number(param(entry, '$skip'));
				if (entry.path.endsWith(`/${SET}`) && skip > 0) {
					const since = /datetime'([^']+)'/.exec(param(entry, '$filter') ?? '')?.[1] ?? '';
					const live = (odata.state.rows.get(SET) ?? [])
						.filter((row) => row.DeletionMark !== true && String(row.Date) >= since)
						.sort((a, b) => (String(a.Date) + a.Ref_Key < String(b.Date) + b.Ref_Key ? -1 : 1));
					live[skip - 1].DeletionMark = true;
				}
			}
			return push(...entries);
		};
		const before = dataRequests(odata).length;
		assert.deepEqual(refs(await poll(odata, { staticData, now: '2026-11-22T12:00:00Z' })), order);
		assert.equal(staticData.cursor, null);
		// 11 requests without the changes, and one more for each of the 10.
		assert.equal(dataRequests(odata).length - before, 21);
	},
);

test(
	'when 500 or more rows share the second of the last row read, a row that 1C moves ends the poll there',
	{ timeout: 60_000 },
	async (t) => {
		const odata = await startMockOData();
		t.after(() => odata.close());
		const staticData: IDataObject = {};
		await poll(odata, { staticData });
		const order = addBurst(odata, 1200, '2026-11-22T11:30:00', 1200);
		// Before each page but the first of a query, a document already read is marked for deletion.
		const marked = [order[4], order[5]];
		const push = odata.log.push.bind(odata.log);
		odata.log.push = (...entries: RequestLog[]) => {
			for (const entry of entries) {
				if (entry.path.endsWith(`/${SET}`) && param(entry, '$skip') !== '0' && marked.length > 0) {
					storedRow(odata, marked.shift() as string).DeletionMark = true;
				}
			}
			return push(...entries);
		};
		const first = refs(await poll(odata, { staticData, now: '2026-11-22T10:01:00Z' }));
		assert.deepEqual(first, order.slice(0, PAGE_SIZE + 1));
		// A new query from that second would read the same page again, so the next poll reads on from it.
		assert.equal(staticData.cursor, '2026-11-22T11:30:00');
		const second = refs(await poll(odata, { staticData, now: '2026-11-22T10:02:00Z' }));
		assert.deepEqual(second, order.slice(PAGE_SIZE + 1));
	},
);

test(
	'a row that 1C moves between two pages of the first poll makes at most one existing document new',
	{ timeout: 20_000 },
	async (t) => {
		const odata = await startMockOData();
		t.after(() => odata.close());
		const order = addBurst(odata, 2 * PAGE_SIZE, '2026-11-22T00:00:00', 1);
		const push = odata.log.push.bind(odata.log);
		let requests = 0;
		odata.log.push = (...entries: RequestLog[]) => {
			if (entries.some((entry) => entry.path.endsWith(`/${SET}`)) && ++requests === 2) {
				storedRow(odata, order[4]).DeletionMark = true;
			}
			return push(...entries);
		};
		const staticData: IDataObject = {};
		assert.equal(await poll(odata, { staticData }), null);
		// The first poll has no fence, so the row the shift skips is emitted later, once, as new.
		const next = refs(await poll(odata, { staticData, now: '2026-11-22T10:01:00Z' }));
		assert.deepEqual(next, [order[PAGE_SIZE - 1]]);
	},
);

test(
	'with New or Changed, a document posted in the operational mode while a poll reads it is emitted once, posted',
	{ timeout: 20_000 },
	async (t) => {
		const odata = await startMockOData();
		t.after(() => odata.close());
		const parameters = { event: 'newOrChanged', lookBackHours: 1 };
		const staticData: IDataObject = {};
		await poll(odata, { staticData, parameters });
		const order = addBurst(odata, 2 * PAGE_SIZE, '2026-11-22T11:00:00', 2);
		// Before the second page, an order on the first is posted, and 1C dates it with the moment of posting.
		const push = odata.log.push.bind(odata.log);
		let requests = 0;
		odata.log.push = (...entries: RequestLog[]) => {
			if (entries.some((entry) => entry.path.endsWith(`/${SET}`)) && ++requests === 2) {
				Object.assign(storedRow(odata, order[10]), {
					Posted: true,
					DataVersion: 'AAAAAAAAD/8=',
					Date: '2026-11-22T11:59:00',
				});
			}
			return push(...entries);
		};
		const result = emitted(
			await poll(odata, { staticData, parameters, now: '2026-11-22T10:01:00Z' }),
		);
		assert.deepEqual(
			result?.map((json) => json.Ref_Key),
			order,
		);
		const posted = result?.find((json) => json.Ref_Key === order[10]);
		assert.deepEqual([posted?._event, posted?.Posted], ['new', true]);
		assert.equal(await poll(odata, { staticData, parameters, now: '2026-11-22T10:02:00Z' }), null);
	},
);

test(
	'a document read in a batch and dated forward while its old date is in the window is not emitted again',
	{ timeout: 60_000 },
	async (t) => {
		const odata = await startMockOData();
		t.after(() => odata.close());
		const parameters = { lookBackHours: 1 };
		odata.addRow(SET, { Number: 'A-1', Date: '2026-11-22T11:30:00' });
		const staticData: IDataObject = {};
		await poll(odata, { staticData, parameters });
		const order = addBurst(odata, POLL_MAX_ROWS + 10, '2026-11-22T11:31:00', 4);
		const first = refs(await poll(odata, { staticData, parameters, now: '2026-11-22T11:00:00Z' }));
		assert.deepEqual(first, order.slice(0, POLL_MAX_ROWS - 1));
		// Posted again in the operational mode, it takes the moment of posting as its date, after the batch.
		storedRow(odata, order[0]).Date = '2026-11-22T12:30:00';
		const second = refs(await poll(odata, { staticData, parameters, now: '2026-11-22T11:01:00Z' }));
		assert.deepEqual(second, order.slice(POLL_MAX_ROWS - 1));
	},
);

test(
	'after a batch, a document dated in the hour repeated when summer time ends is emitted',
	{ timeout: 60_000 },
	async (t) => {
		const odata = await startMockOData();
		t.after(() => odata.close());
		const opts = { parameters: { lookBackHours: 1 }, timezone: 'Europe/Chisinau' };
		odata.addRow(SET, { Number: 'A-1', Date: '2026-10-25T02:40:00' });
		const staticData: IDataObject = {};
		await poll(odata, { ...opts, staticData, now: '2026-10-24T23:50:00Z' });
		const order = addBurst(odata, POLL_MAX_ROWS + 10, '2026-10-25T03:00:00', 4);
		const times = ['2026-10-25T00:50:00Z', '2026-10-25T00:55:00Z'];
		assert.deepEqual(await pollAt(odata, { ...opts, staticData }, times), order);
		// At 04:00 the clocks go back to 03:00, so 1C dates the next order with an hour the batch has read.
		const late = odata.addRow(SET, { Number: 'W-1', Date: '2026-10-25T03:10:00' }).Ref_Key;
		const after = refs(await poll(odata, { ...opts, staticData, now: '2026-10-25T01:15:00Z' }));
		assert.deepEqual(after, [late]);
	},
);

test(
	'after a batch that ends on a document dated after now, a stop longer than Look Back loses none created meanwhile',
	{ timeout: 60_000 },
	async (t) => {
		const odata = await startMockOData();
		t.after(() => odata.close());
		const parameters = { lookBackHours: 1 };
		const staticData: IDataObject = {};
		await poll(odata, { staticData, parameters });
		// 9,995 orders from 11:03, three a second, and ten planned for 12:10, after the next poll.
		addBurst(odata, POLL_MAX_ROWS - 5, '2026-11-22T11:03:00', 3);
		const planned = addBurst(odata, 10, '2026-11-22T12:10:00', 1);
		const first = refs(await poll(odata, { staticData, parameters, now: '2026-11-22T10:01:00Z' }));
		assert.equal(first?.length, POLL_MAX_ROWS);
		assert.equal(staticData.cursor, '2026-11-22T12:10:04');
		// n8n is stopped from 12:01 to 13:30 while 1C takes orders.
		const outage = ['12:05', '12:30', '13:20'].map(
			(time) => odata.addRow(SET, { Number: `O-${time}`, Date: `2026-11-22T${time}:00` }).Ref_Key,
		);
		const times = ['2026-11-22T11:30:00Z', '2026-11-22T11:31:00Z', '2026-11-22T11:32:00Z'];
		const after = await pollAt(odata, { staticData, parameters }, times);
		assert.deepEqual(
			[...after].sort(),
			[...planned.slice(5), ...outage].sort(),
			'each order created during the stop and each planned one not yet read, once',
		);
	},
);

test(
	'after a batch that ends on a document dated after now, a stop longer than Look Back that ends in the second of the cursor loses none created meanwhile',
	{ timeout: 60_000 },
	async (t) => {
		const odata = await startMockOData();
		t.after(() => odata.close());
		const parameters = { lookBackHours: 1 };
		const staticData: IDataObject = {};
		await poll(odata, { staticData, parameters });
		addBurst(odata, POLL_MAX_ROWS - 5, '2026-11-22T11:03:00', 3);
		const planned = addBurst(odata, 10, '2026-11-22T13:25:00', 1);
		await poll(odata, { staticData, parameters, now: '2026-11-22T10:01:00Z' });
		assert.equal(staticData.cursor, '2026-11-22T13:25:04');
		// n8n is stopped from 12:01 to 13:25:04 while 1C takes orders.
		const outage = ['12:05', '12:30', '13:20'].map(
			(time) => odata.addRow(SET, { Number: `O-${time}`, Date: `2026-11-22T${time}:00` }).Ref_Key,
		);
		// Read on from the cursor, the first poll would move the anchor to 13:25:04 and 12:05 out of the window.
		const times = ['2026-11-22T11:25:04Z', '2026-11-22T11:26:00Z', '2026-11-22T11:27:00Z'];
		const after = await pollAt(odata, { staticData, parameters }, times);
		assert.deepEqual([...after].sort(), [...planned.slice(5), ...outage].sort());
	},
);

test(
	'over SEEN_MAX the window gives up its oldest documents instead of emitting them again',
	{ timeout: 20_000 },
	async (t) => {
		const odata = await startMockOData();
		t.after(() => odata.close());
		const live = [0, 1, 2].map((i) =>
			odata.addRow(SET, { Number: `L-${i}`, Date: plusSeconds('2026-11-21T12:00:00', i) }),
		);
		const seen: IDataObject = {};
		for (const row of [...live, storedRow(odata, IDS.orderPosted)]) {
			seen[row.Ref_Key as string] = [row.DataVersion, row.Date];
		}
		// Documents marked for deletion since they were seen, all dated after the live ones.
		const ref = (n: number) => `${n.toString(16).padStart(8, '0')}-0000-4000-8000-000000000000`;
		for (let i = 1; i <= SEEN_MAX; i++) {
			seen[ref(i)] = ['AAAAAAAAAAE=', plusSeconds('2026-11-21T13:00:00', i)];
		}
		const base = `${odata.url}${TRADE_BASE}`;
		const anchor = '2026-11-22T11:00:00';
		// Two more are dated from the newest date that has passed on, so they do not count; now is 12:00.
		seen[ref(SEEN_MAX + 1)] = ['AAAAAAAAAAE=', anchor];
		seen[ref(SEEN_MAX + 2)] = ['AAAAAAAAAAE=', '2026-11-22T11:30:00'];
		const staticData: IDataObject = { v: 1, set: SET, base, baselined: true, anchor, seen };

		assert.equal(await poll(odata, { staticData }), null);
		assert.equal(staticData.from, plusSeconds('2026-11-21T13:00:00', 2));
		assert.equal(Object.keys(staticData.seen as IDataObject).length, SEEN_MAX + 2);
		assert.equal(await poll(odata, { staticData, now: '2026-11-22T10:01:00Z' }), null);
	},
);

test(
	'over SEEN_MAX the window never gives up the rows still to read, and documents dated in the future do not count',
	{ timeout: 60_000 },
	async (t) => {
		const ref = (n: number) => `${n.toString(16).padStart(8, '0')}-0000-4000-8000-000000000000`;
		const state = (odata: MockOData, seen: IDataObject): IDataObject => ({
			v: 1,
			set: SET,
			base: `${odata.url}${TRADE_BASE}`,
			baselined: true,
			anchor: '2026-11-22T11:00:00',
			seen,
		});

		// Seen is full of documents marked for deletion, dated after a batch of new ones.
		const busy = await startMockOData();
		t.after(() => busy.close());
		const order = addBurst(busy, POLL_MAX_ROWS, '2026-11-22T00:00:00', 1);
		const deleted: IDataObject = {};
		for (let i = 1; i <= SEEN_MAX; i++) {
			deleted[ref(i)] = ['AAAAAAAAAAE=', plusSeconds('2026-11-22T03:00:00', i)];
		}
		const batch = state(busy, deleted);
		assert.equal(emitted(await poll(busy, { staticData: batch }))?.length, POLL_MAX_ROWS);
		assert.equal(batch.from, '2026-11-21T11:00:00');
		const rest = refs(await poll(busy, { staticData: batch, now: '2026-11-22T10:01:00Z' }));
		assert.deepEqual(rest, [order[POLL_MAX_ROWS - 1]]);

		// Seen is full of documents dated in the future; 1C dates a new one a little before n8n's clock.
		const odata = await startMockOData();
		t.after(() => odata.close());
		const future: IDataObject = {};
		for (let i = 1; i <= SEEN_MAX; i++) {
			future[ref(i)] = ['AAAAAAAAAAE=', plusSeconds('2027-01-01T00:00:00', i)];
		}
		const posted = storedRow(odata, IDS.orderPosted);
		const ahead = state(odata, { ...future, [IDS.orderPosted]: [posted.DataVersion, posted.Date] });
		assert.equal(await poll(odata, { staticData: ahead }), null);
		assert.equal(ahead.from, '2026-11-21T11:00:00');
		const early = odata.addRow(SET, { Number: 'E-1', Date: '2026-11-22T10:30:00' }).Ref_Key;
		const late = odata.addRow(SET, { Number: 'L-1', Date: '2026-11-22T11:30:00' }).Ref_Key;
		assert.deepEqual(refs(await poll(odata, { staticData: ahead, now: '2026-11-22T10:01:00Z' })), [
			early,
			late,
		]);
	},
);

test('a stored cursor before the window start is not used', { timeout: 20_000 }, async (t) => {
	const odata = await startMockOData();
	t.after(() => odata.close());
	odata.addRow(SET, { Number: 'O-1', Date: '2026-11-21T08:00:00' });
	const posted = storedRow(odata, IDS.orderPosted);
	const staticData: IDataObject = {
		v: 1,
		set: SET,
		base: `${odata.url}${TRADE_BASE}`,
		baselined: true,
		anchor: null,
		from: '2026-11-21T12:00:00',
		cursor: '2026-11-21T00:00:00',
		seen: { [IDS.orderPosted]: [posted.DataVersion, posted.Date] },
	};
	assert.equal(await poll(odata, { staticData }), null);
});

test(
	'the query selects the fixed fields and the posted filter; rows are cleaned for normal mode',
	{ timeout: 20_000 },
	async (t) => {
		const odata = await startMockOData();
		t.after(() => odata.close());
		const parameters = { onlyPosted: true, fields: ['Комментарий', 'Контрагент_Key'] };
		const staticData: IDataObject = {};
		await poll(odata, { staticData, parameters });
		const added = odata.addRow(SET, {
			Number: 'C-1',
			Date: '2026-11-22T12:05:00',
			Posted: true,
			Комментарий: 'Livrare la domiciliu',
		});
		odata.addRow(SET, { Number: 'C-2', Date: '2026-11-22T12:06:00' });

		const result = emitted(
			await poll(odata, { staticData, parameters, now: '2026-11-22T10:10:00Z' }),
		);

		const [baseline] = dataRequests(odata);
		assert.equal(
			param(baseline, '$filter'),
			"(Date ge datetime'2026-11-21T12:00:00') and (DeletionMark eq false) and (Posted eq true)",
		);
		assert.equal(param(baseline, '$orderby'), 'Date asc,Ref_Key asc');
		assert.equal(
			param(baseline, '$select'),
			'Ref_Key,DataVersion,Number,Date,Posted,DeletionMark,Комментарий,Контрагент_Key',
		);
		// Normal mode keeps DataVersion; the empty GUID of an unset reference becomes null.
		assert.deepEqual(result, [
			{
				Ref_Key: added.Ref_Key,
				DataVersion: added.DataVersion,
				Number: 'C-1',
				Date: '2026-11-22T12:05:00',
				Posted: true,
				DeletionMark: false,
				Комментарий: 'Livrare la domiciliu',
				Контрагент_Key: null,
				_event: 'new',
			},
		]);
	},
);

test(
	'document type, fields and look-back are checked against the metadata before any data request',
	{ timeout: 20_000 },
	async (t) => {
		const odata = await startMockOData();
		t.after(() => odata.close());
		const cases: Array<[IDataObject, (err: unknown) => boolean]> = [
			[
				{ documentType: 'Document_Нет' },
				(err) =>
					err instanceof NodeApiError &&
					err.httpCode === 'NAME_NOT_FOUND' &&
					/Document Type Document_Нет is not in the 1C metadata/.test(err.message),
			],
			[
				{ documentType: 'Catalog_Контрагенты' },
				(err) => err instanceof NodeOperationError && /is not a 1C document/.test(err.message),
			],
			[
				{ documentType: `${SET}_Товары` },
				(err) => err instanceof NodeOperationError && /is not a 1C document/.test(err.message),
			],
			[
				{ documentType: "Document_X') or (true" },
				(err) => err instanceof NodeOperationError && /is not a valid 1C name/.test(err.message),
			],
			[
				{ fields: ['Комментарий', 'Сумма'] },
				(err) =>
					err instanceof NodeApiError &&
					err.httpCode === 'NAME_NOT_FOUND' &&
					/Field Names or IDs .*: Сумма\./.test(err.message),
			],
			[
				{ lookBackHours: 0 },
				(err) => err instanceof NodeOperationError && /Look Back \(Hours\)/.test(err.message),
			],
		];
		for (const [parameters, check] of cases) {
			await assert.rejects(
				poll(odata, { staticData: {}, parameters }),
				check,
				JSON.stringify(parameters),
			);
		}
		assert.equal(dataRequests(odata).length, 0);
	},
);

test('a bad publication address fails with its reason, not as an internal error', async () => {
	const context = createPollContext({
		credentials: {
			oneCODataApi: { baseUrl: 'http://1c.example.md/trade', username: 'n8n', password: 'secret' },
		},
		parameters: { documentType: SET, fields: [], lookBackHours: 24 },
		staticData: {},
	});
	await assert.rejects(
		oneCTriggerV1.poll.call(context),
		(err: unknown) =>
			err instanceof NodeOperationError &&
			err.message ===
				'The address must use https. Plain http works only inside your own network, such as http://192.168.1.10/trade or http://server/trade',
	);
	assert.equal(context.requests.length, 0);
});

test(
	'a failed poll throws a node error and leaves the state unchanged',
	{ timeout: 20_000 },
	async (t) => {
		const odata = await startMockOData();
		t.after(() => odata.close());
		const staticData: IDataObject = {};
		// The baseline also warms the metadata cache, so the faults below hit the data request.
		await poll(odata, { staticData });
		const before = structuredClone(staticData);
		odata.addRow(SET, { Number: 'E-1', Date: '2026-11-22T12:05:00' });

		odata.set({ failNext: { status: 403 } });
		await assert.rejects(
			poll(odata, { staticData }),
			(err: unknown) => err instanceof NodeApiError && err.httpCode === '403',
		);
		// A key that is not a GUID never becomes a property of the stored state (I12).
		odata.set({
			failNext: {
				status: 200,
				body: { value: [{ Ref_Key: '__proto__', DataVersion: 'x', Date: '2026-11-22T12:00:00' }] },
			},
		});
		await assert.rejects(
			poll(odata, { staticData }),
			(err: unknown) => err instanceof NodeApiError && err.httpCode === 'BAD_RESPONSE',
		);

		assert.deepEqual(staticData, before);
		assert.equal(emitted(await poll(odata, { staticData }))?.length, 1);
	},
);

test('a stored window start that is not a 1C date is ignored', { timeout: 20_000 }, async (t) => {
	const odata = await startMockOData();
	t.after(() => odata.close());
	const base = `${odata.url}${TRADE_BASE}`;
	const staticData: IDataObject = {
		v: 1,
		set: SET,
		base,
		baselined: true,
		anchor: null,
		from: 'x',
		cursor: '2027-01-01',
		seen: {},
	};
	assert.deepEqual(refs(await poll(odata, { staticData })), [IDS.orderPosted]);
	assert.equal(staticData.from, '2026-11-21T12:00:00');
	assert.equal(staticData.cursor, null);
});

test('a document type published a minute ago is found without a restart', async (t) => {
	const odata = await startMockOData();
	t.after(() => odata.close());
	const old = edmx(MODEL).replace(new RegExp(SET, 'g'), 'Document_Другой');
	odata.set({ failNext: { status: 200, body: old } });
	const staticData = {};
	await assert.rejects(poll(odata, { staticData }), /is not in the 1C metadata/);
	assert.equal(await poll(odata, { staticData, now: '2026-11-22T10:01:00Z' }), null);
});
