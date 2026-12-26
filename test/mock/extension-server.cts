// Mock of the HTTP service of our 1C extension (extension/src) at /trade/hs/n8n-polidataverse/v1/<action>, in front
// of the OData simulator: every other request goes on to the simulator. Statuses, codes, texts and shapes are those of
// n8n_Сервис, n8n_Данные, n8n_Отчеты and n8n_Библиотека. Like the simulator it imports nothing from nodes/.
// It does not run queries or reports: they return `table`, cut at the limit as 1C cuts it. POST events is not here.

/// <reference types="node" />

import { randomBytes, randomUUID } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { MockOData } from './odata-server.cjs';
import { IDS, PDF, startMockOData, TRADE_BASE } from './odata-server.cjs';

export const SERVICE = `${TRADE_BASE}/hs/n8n-polidataverse/v1/`;
export const REQUEST_ID = '3f0c1f5e-7a52-4a7e-9d0c-5b1f0a7c9e11';

type Row = Record<string, unknown>;

export interface MockTable {
	columns: unknown[];
	rows: unknown[];
}

export interface ExtensionSettings {
	/** 'missing': 1C's empty 404. 'unpublished': the web server's own 404 page. 'noRole': 1C's plain 403. */
	service?: 'ready' | 'missing' | 'unpublished' | 'noRole';
	/** Default '1.0.0', which knows neither the version of an item in batch nor the key of a file. */
	version?: string;
	/** Default true. */
	safeMode?: boolean;
	/** An older version of the extension knows only these, such as 'GET info'. */
	knows?: string[];
	/** The configuration has no Standard Subsystems Library. */
	noLibrary?: boolean;
	/** What queries and reports return. */
	table?: MockTable;
	/** The cells of every report and print form. */
	cells?: unknown;
	/** What the configuration's own code tells the user while it saves. */
	messages?: string[];
	/** Answers the next request with this, text and buffers as they are and objects as JSON. */
	failNext?: {
		status: number;
		body?: unknown;
		headers?: Record<string, string>;
		/** How many answers, 1 when left out. */
		times?: number;
	};
	/** Closes the connection instead of the next answer. */
	dropNext?: boolean;
	slowMs?: number;
}

export interface ExtensionLog {
	method: string;
	action: string;
	/** As received, still percent-encoded. */
	url: string;
	/** Decoded as a web form, so that a + sent as it is becomes a space, as in 1C. */
	query: Record<string, string>;
	headers: http.IncomingHttpHeaders;
	body: Buffer;
}

export interface MockFile {
	owner: string;
	type: string;
	Ref_Key: string;
	name: string;
	content: Buffer;
}

export interface MockExtension {
	url: string;
	close(): Promise<void>;
	/** Requests to the extension only; those to OData are in odata.log. */
	log: ExtensionLog[];
	odata: MockOData;
	files: MockFile[];
	/** What Save Several Together stored, by type and key. */
	saved: Map<string, Row>;
	set(settings: ExtensionSettings): void;
	/** Refuses the next request as the extension does. */
	refuseNext(status: number, code: string, message: string, messages?: string[]): void;
}

const XLSX_TYPE = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const DOCX_TYPE = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const FILE_TYPES: Record<string, string> = {
	pdf: 'application/pdf',
	xlsx: XLSX_TYPE,
	docx: DOCX_TYPE,
	jpg: 'image/jpeg',
	png: 'image/png',
	txt: 'text/plain',
};
export const XLSX = Buffer.from('PK\x03\x04\xE2\xE3 sheet', 'latin1');

const ORDER = 'Document_ЗаказКлиента';
const CLIENT = 'Catalog_Контрагенты';
const OBJECTS = new Set([ORDER, CLIENT, 'Catalog_Номенклатура', 'Catalog_Склады']);
const FILE_CATALOG = 'Catalog_ЗаказКлиентаПрисоединенныеФайлы';
export const SCAN_ID = '0a0b0c0d-0000-11e6-80c4-00155d0a0b01';

/** The records the extension finds; a document is posted or not. */
const RECORDS = new Map<string, Row>([
	[`${ORDER}/${IDS.orderPosted}`, { name: 'Заказ 000000002', Posted: true }],
	[`${ORDER}/${IDS.orderDraft}`, { name: 'Заказ 000000001', Posted: false }],
	[`${CLIENT}/${IDS.alfaTrade}`, { name: 'Alfa-Trade SRL' }],
	[`Catalog_Номенклатура/${IDS.samsung}`, { name: 'Samsung A15' }],
]);

const PRINT_FORMS: Record<string, Array<{ id: string; title: string; posted?: true }>> = {
	[ORDER]: [
		{ id: 'СчетНаОплату', title: 'Счёт на оплату / Cont de plată' },
		{ id: 'СчетНаОплату#2', title: 'Factură în limba română', posted: true },
		{ id: 'Договор', title: '' },
	],
};

const REPORTS: Record<
	string,
	{ title: string; variants: Row[]; parameters: Row[]; filterFields: Row[] } | { title: string }
> = {
	ОстаткиТоваров: {
		title: 'Stocuri: «Остатки товаров»',
		variants: [
			{ name: 'Основной', title: 'Остатки' },
			{ name: 'ПоСкладам', title: '' },
		],
		parameters: [
			{ name: 'Период', title: 'Период', type: 'Стандартный период' },
			{ name: 'Валюта', title: 'Valuta', type: 'Справочник ссылка: Валюты' },
		],
		filterFields: [
			{ name: 'Склад', title: 'Depozit', type: 'Справочник ссылка: Склады' },
			{ name: 'Номенклатура.Артикул', title: 'Артикул', type: 'Строка' },
		],
	},
	СписокСкладов: {
		title: 'Depozite',
		variants: [],
		parameters: [],
		filterFields: [],
	},
	// It has no data composition schema: its own code draws the table.
	ОборотнаяВедомость: { title: 'Balanță de verificare' },
};

class Refusal extends Error {
	constructor(
		readonly status: number,
		readonly code: string,
		message: string,
		/** 1C's own words, which the extension sends apart from its message. */
		readonly messages: string[] = [],
	) {
		super(message);
	}
}

function refuse(status: number, code: string, message: string, messages?: string[]): never {
	throw new Refusal(status, code, message, messages);
}

const NOT_RUN = '1C could not run this query.';

const errorBody = (code: string, message: string, messages: string[] = []) => ({
	error: { code, message, requestId: REQUEST_ID, messages },
});

interface Answer {
	status: number;
	body: Buffer;
	headers: Record<string, string>;
}

function json(body: unknown, status = 200): Answer {
	return {
		status,
		body: Buffer.from(JSON.stringify(body)),
		headers: { 'Content-Type': 'application/json; charset=utf-8' },
	};
}

// 1C encodes more than encodeURIComponent does.
const urlEncode = (text: string) =>
	encodeURIComponent(text).replace(
		/[!'()*]/g,
		(c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
	);

function fileAnswer(content: Buffer, fileName: string): Answer {
	const name = fileName.trim().replace(/[/\\:]/g, '-');
	return {
		status: 200,
		body: content,
		headers: {
			'Content-Type':
				FILE_TYPES[name.split('.').pop()?.toLowerCase() ?? ''] ?? 'application/octet-stream',
			'Content-Disposition': `attachment; filename*=UTF-8''${urlEncode(name)}`,
		},
	};
}

function find(type: string, id: string, saved: Map<string, Row>): Row {
	if (!OBJECTS.has(type)) refuse(404, 'name_not_found', `1C has no object ${type}.`);
	const row = saved.get(`${type}/${id}`) ?? RECORDS.get(`${type}/${id}`);
	return row ?? refuse(404, 'not_found', `1C has no record ${id} in ${type}.`);
}

export async function startMockExtension(settings: ExtensionSettings = {}): Promise<MockExtension> {
	const odata = await startMockOData();
	const log: ExtensionLog[] = [];
	const files: MockFile[] = [
		{
			owner: `${ORDER}/${IDS.orderPosted}`,
			type: FILE_CATALOG,
			Ref_Key: SCAN_ID,
			name: 'Скан договора № 5 (semnat) — «ștampilă».pdf',
			content: PDF,
		},
	];
	const saved = new Map<string, Row>();

	const cut = (limit: unknown): Row => {
		if (typeof limit !== 'number') return refuse(400, 'bad_request', 'The limit is missing.');
		const { columns, rows } = settings.table ?? { columns: [], rows: [] };
		return { columns, rows: rows.slice(0, limit), truncated: rows.length > limit };
	};

	function query({ text, parameters, limit }: Row): Row {
		const words = String(text);
		if (!/^\s*(ВЫБРАТЬ|SELECT)\s/i.test(words)) {
			refuse(400, 'bad_query', NOT_RUN, ['{(1, 1)}: Синтаксическая ошибка']);
		}
		if (/ДЛЯ ИЗМЕНЕНИЯ|FOR UPDATE/i.test(words)) {
			refuse(400, 'bad_query', 'Queries that lock data (FOR UPDATE) are not allowed.');
		}
		const given = parameters as Row[];
		for (const { type } of given) {
			if (['text', 'number', 'boolean', 'date'].includes(String(type))) continue;
			if (!OBJECTS.has(String(type)))
				refuse(404, 'name_not_found', `1C has no object ${String(type)}.`);
		}
		for (const [, name] of words.matchAll(/&([\p{L}\p{N}_]+)/gu)) {
			if (given.every((parameter) => parameter.name !== name)) {
				refuse(400, 'bad_query', NOT_RUN, [`{(1, 1)}: Не задано значение параметра "${name}"`]);
			}
		}
		return cut(limit);
	}

	function batch(body: Row): Row {
		const written = new Map(saved);
		const items = (body.items as Row[]).map((item, i) => {
			try {
				return save(item, written);
			} catch (error) {
				const { status, code, message, messages } = error as Refusal;
				return refuse(status, code, `Record ${i + 1} (${String(item.type)}): ${message}`, messages);
			}
		});
		if (body.dryRun !== true) {
			written.forEach((row, key) => saved.set(key, row));
			for (const item of body.items as Row[]) {
				const stored = item.mode === 'update' ? odataRow(item) : undefined;
				const { Posted } = written.get(`${String(item.type)}/${String(item.id)}`) ?? {};
				const DataVersion = randomBytes(8).toString('base64');
				if (stored) Object.assign(stored, item.data, { Posted, DataVersion });
			}
		}
		return { saved: body.dryRun !== true, items, messages: settings.messages ?? [] };
	}

	/** The same record in the OData simulator. */
	const odataRow = ({ type, id }: Row) =>
		odata.state.rows.get(String(type))?.find((row) => row.Ref_Key === id);
	const isNew = () => (settings.version ?? '1.0.0') !== '1.0.0';

	function save(item: Row, written: Map<string, Row>): Row {
		const type = String(item.type);
		const data = (item.data ?? {}) as Row;
		const key = `${type}/${String(item.id)}`;
		if (!OBJECTS.has(type)) refuse(404, 'name_not_found', `1C has no object ${type}.`);
		const existing = written.get(key) ?? RECORDS.get(key);
		const creating = item.mode === 'create';
		const document = type.startsWith('Document_');
		const describe = (row: Row, result: string) => ({
			type,
			Ref_Key: item.id,
			name: row.name,
			result,
			...(document ? { Number: '000000009', Date: row.Date, Posted: row.Posted } : {}),
		});
		if (creating && existing) {
			const { Posted: posted, DeletionMark: marked } = existing;
			if (item.post !== true || !document || posted === true || marked === true) {
				return describe(existing, 'unchanged');
			}
			const row = { ...existing, Posted: true };
			written.set(key, row);
			return describe(row, 'posted');
		}
		if (!creating && !existing) refuse(404, 'not_found', `1C has no record ${String(item.id)}.`);
		const now = creating ? undefined : odataRow(item);
		if (isNew() && item.version !== undefined && item.version !== now?.DataVersion) {
			refuse(409, 'conflict', 'The record changed in 1C since it was read.');
		}
		if (item.checkRequired !== false && creating && !document && !data.Description) {
			const said = 'Поле "Наименование" не заполнено';
			refuse(422, 'refused', "1C's check of required fields failed.", [said]);
		}
		if (item.post === true && !document) refuse(400, 'bad_request', `${type} cannot be posted.`);
		const row = {
			...existing,
			...data,
			name: data.Description ?? existing?.name ?? 'Заказ 000000009',
			...(document ? { Posted: item.post ?? now?.Posted ?? existing?.Posted ?? false } : {}),
		};
		written.set(key, row);
		return describe(row, creating ? 'created' : 'updated');
	}

	const table = (title: string, format: unknown, limit?: number): Answer => {
		const cells = settings.cells ?? [['Итого', '', '2598']];
		if (format === 'cells') {
			// One line more than the limit tells the node that the table was cut.
			return json({
				cells: Array.isArray(cells) && limit !== undefined ? cells.slice(0, limit + 1) : cells,
			});
		}
		return format === 'xlsx' ? fileAnswer(XLSX, `${title}.xlsx`) : fileAnswer(PDF, `${title}.pdf`);
	};

	function reportOf(name: unknown) {
		return (
			REPORTS[String(name)] ?? refuse(404, 'name_not_found', `1C has no report ${String(name)}.`)
		);
	}

	function report(body: Row): Answer {
		const found = reportOf(body.name);
		if (!('variants' in found)) {
			if (body.format === 'rows') {
				refuse(
					422,
					'not_supported_here',
					`The report ${String(body.name)} draws its table with its own code. Read it as cells, PDF or Excel.`,
				);
			}
			return table(found.title, body.format, body.limit as number);
		}
		const has = (list: Row[], name: unknown) => list.some((entry) => entry.name === name);
		if (body.variant && !has(found.variants, body.variant)) {
			refuse(404, 'name_not_found', `The report has no variant ${String(body.variant)}.`);
		}
		if ((body.periodStart || body.periodEnd) && !has(found.parameters, 'Период')) {
			refuse(
				422,
				'not_supported_here',
				`The ${body.periodStart ? 'start' : 'end'} of the report's period cannot be set here. Set its dates under Parameters or Filters.`,
			);
		}
		for (const { name } of body.parameters as Row[]) {
			if (!has(found.parameters, name)) {
				refuse(404, 'name_not_found', `The report has no parameter ${String(name)}.`);
			}
		}
		for (const { field } of body.filters as Row[]) {
			if (!has(found.filterFields, field)) {
				refuse(404, 'name_not_found', `The report cannot be filtered by ${String(field)}.`);
			}
		}
		if (body.format === 'rows') return json(cut(body.limit));
		return table(found.title, body.format, body.limit as number);
	}

	const needLibrary = (subsystem: string) => {
		if (!settings.noLibrary) return;
		refuse(
			501,
			'not_supported_here',
			`This 1C configuration has no standard ${subsystem} subsystem.`,
		);
	};

	function printForms(type: string) {
		needLibrary('print');
		if (!OBJECTS.has(type)) refuse(404, 'name_not_found', `1C has no object ${type}.`);
		return PRINT_FORMS[type] ?? [];
	}

	function print({ type, form, ids, format }: Row): Answer {
		const forms = printForms(String(type));
		const command =
			forms.find(({ id }) => id === form) ??
			refuse(404, 'name_not_found', `${String(type)} has no print form ${String(form)}.`);
		const records = (ids as string[]).map((id) => {
			const row = find(String(type), id, saved);
			if (command.posted && row.Posted !== true) {
				refuse(
					422,
					'refused',
					`1C prints this form only for posted documents, and ${id} is not posted.`,
				);
			}
			return row;
		});
		const title =
			records.length === 1 ? `${command.title} ${String(records[0].name)}` : command.title;
		// A form made from a Word template is a file whatever format is asked for.
		if (form !== 'Договор') return table(title, format);
		if (format === 'cells') {
			refuse(422, 'not_supported_here', '1C makes this form as a Word file, so it has no cells.');
		}
		return fileAnswer(XLSX, `${title}.docx`);
	}

	const describeFile = ({ type, Ref_Key, name, content }: MockFile): Row => ({
		type,
		Ref_Key,
		name,
		size: content.length,
		modified: '2026-12-25T10:15:00',
	});

	function info(): Row {
		const yes = { available: true };
		const library = (subsystem: string) =>
			settings.noLibrary
				? {
						available: false,
						reason: `This 1C configuration has no standard ${subsystem} subsystem.`,
					}
				: yes;
		return {
			api: 1,
			version: settings.version ?? '1.0.0',
			safeMode: settings.safeMode ?? true,
			platform: '8.3.27.1688',
			configuration: 'Управление торговлей, редакция 11',
			configurationVersion: '11.5.20.1',
			library: settings.noLibrary ? null : '3.1.10.150',
			user: 'n8n',
			time: '2026-12-25T10:15:00',
			capabilities: {
				query: yes,
				batch: yes,
				reports: yes,
				printForms: library('print'),
				files: library('file'),
				events: {
					available: false,
					reason:
						'The extension runs in safe mode. An administrator can clear Safe mode for it in Configuration extensions.',
				},
				pdf: yes,
			},
		};
	}

	function act(entry: ExtensionLog): Answer {
		const name = `${entry.method} ${entry.action.toLowerCase()}`;
		const need = (parameter: string): string =>
			entry.query[parameter] ||
			refuse(400, 'bad_request', `The parameter ${parameter} is missing.`);
		const body = (): Row => {
			let parsed: unknown;
			try {
				parsed = JSON.parse(entry.body.toString('utf8'));
			} catch {
				parsed = undefined;
			}
			if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
				refuse(400, 'bad_request', 'The request body is not a JSON object.');
			}
			return parsed as Row;
		};
		if (settings.knows === undefined || settings.knows.includes(name)) {
			switch (name) {
				case 'GET info':
					return json(info());
				case 'POST query':
					return json(query(body()));
				case 'POST batch':
					return json(batch(body()));
				case 'GET reports':
					return json({
						reports: Object.entries(REPORTS).map(([key, { title }]) => ({ name: key, title })),
					});
				case 'GET report': {
					const key = need('name');
					const found = reportOf(key);
					const { variants, parameters, filterFields } =
						'variants' in found ? found : { variants: [], parameters: [], filterFields: [] };
					return json({ name: key, variants, parameters, filterFields });
				}
				case 'POST report':
					return report(body());
				case 'GET printforms':
					return json({
						printForms: printForms(need('type')).map(({ id, title }) => ({ id, title })),
					});
				case 'POST print':
					return print(body());
				case 'GET files': {
					needLibrary('file');
					const [type, id] = [need('type'), need('id')];
					find(type, id, saved);
					const own = files.filter(({ owner }) => owner === `${type}/${id}`);
					return json({ files: own.map(describeFile) });
				}
				case 'GET file': {
					needLibrary('file');
					const [type, id] = [need('type'), need('id')];
					const file =
						files.find((one) => one.type === type && one.Ref_Key === id) ??
						refuse(404, 'not_found', `1C has no record ${id} in ${type}.`);
					return fileAnswer(file.content, file.name);
				}
				case 'POST file': {
					needLibrary('file');
					const [type, id, fileName] = [need('type'), need('id'), need('name')];
					find(type, id, saved);
					const key = isNew() ? entry.query.key : undefined;
					const there = files.find(({ Ref_Key }) => Ref_Key === key);
					if (there) return json({ ...describeFile(there), result: 'unchanged' });
					const file: MockFile = {
						owner: `${type}/${id}`,
						type: FILE_CATALOG,
						Ref_Key: key ?? randomUUID(),
						name: fileName,
						content: entry.body,
					};
					files.push(file);
					return json({ ...describeFile(file), ...(isNew() ? { result: 'created' } : {}) });
				}
			}
		}
		return refuse(
			404,
			'unknown_action',
			`The extension has no action "${name}". Update the extension in 1C.`,
		);
	}

	function answer(entry: ExtensionLog, authorized: boolean): Answer {
		const plain = (status: number, body: unknown, type = 'text/plain; charset=UTF-8'): Answer => ({
			status,
			body: Buffer.isBuffer(body) ? body : Buffer.from(String(body)),
			headers: type ? { 'Content-Type': type } : {},
		});
		if (settings.failNext) {
			const { status, body = '', headers, times = 1 } = settings.failNext;
			settings.failNext = times > 1 ? { ...settings.failNext, times: times - 1 } : undefined;
			const raw = typeof body === 'string' || Buffer.isBuffer(body);
			const failed = raw ? plain(status, body) : json(body, status);
			return { ...failed, headers: headers ?? failed.headers };
		}
		if (!authorized) return plain(401, '');
		if (settings.service === 'missing') return plain(404, '', '');
		if (settings.service === 'unpublished') {
			return plain(404, '<!DOCTYPE html><html><body><h1>Not Found</h1></body></html>', 'text/html');
		}
		if (settings.service === 'noRole') {
			return plain(403, '\uFEFFНедостаточно прав для использования ресурса с данным HTTP методом');
		}
		if (entry.method !== 'GET' && entry.method !== 'POST') {
			return plain(405, '\uFEFFИспользованный HTTP метод запрещен в данном контексте');
		}
		try {
			return act(entry);
		} catch (error) {
			if (!(error instanceof Refusal)) throw error;
			return json(errorBody(error.code, error.message, error.messages), error.status);
		}
	}

	const expected = `Basic ${Buffer.from('n8n:secret').toString('base64')}`;
	const server = http.createServer((req, res) => {
		const url = new URL(req.url ?? '/', 'http://1c');
		if (!url.pathname.startsWith(SERVICE)) {
			const { method, headers } = req;
			const onward = http.request(
				odata.url + req.url,
				{ method, headers, agent: false },
				(from) => {
					res.writeHead(from.statusCode ?? 502, from.headers);
					from.pipe(res);
				},
			);
			onward.on('error', () => res.destroy());
			req.pipe(onward);
			return;
		}
		const chunks: Buffer[] = [];
		req.on('data', (chunk: Buffer) => chunks.push(chunk));
		req.on('end', () => {
			const entry: ExtensionLog = {
				method: req.method ?? '',
				action: url.pathname.slice(SERVICE.length),
				url: req.url ?? '',
				query: Object.fromEntries(url.searchParams),
				headers: req.headers,
				body: Buffer.concat(chunks),
			};
			log.push(entry);
			if (settings.dropNext) {
				settings.dropNext = false;
				res.destroy();
				return;
			}
			const { status, body, headers } = answer(entry, req.headers.authorization === expected);
			setTimeout(() => {
				res.writeHead(status, headers);
				res.end(body);
			}, settings.slowMs ?? 0);
		});
	});
	await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));

	return {
		url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
		close: async () => {
			server.closeAllConnections();
			await new Promise((resolve) => server.close(resolve));
			await odata.close();
		},
		log,
		odata,
		files,
		saved,
		set: (changes) => {
			Object.assign(settings, changes);
		},
		refuseNext: (status, code, message, messages) => {
			settings.failNext = { status, body: errorBody(code, message, messages) };
		},
	};
}
