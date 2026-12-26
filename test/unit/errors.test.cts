import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { inspect } from 'node:util';
import type { IHttpRequestOptions, INode, JsonObject } from 'n8n-workflow';
import { ExpressionError, NodeApiError, NodeOperationError } from 'n8n-workflow';
import { unanswered } from '../../nodes/OneC/actions/record';
import { normalizeCredentials } from '../../nodes/shared/credentials';
import { odataRequest } from '../../nodes/shared/odata/client';
import {
	MESSAGES,
	OneCError,
	mapConnectorError,
	mapHttpError,
	mapNetworkError,
	oneCError,
	parseODataError,
	toNodeError,
	toToolResult,
} from '../../nodes/shared/odata/errors';
import type { ClientContext, OneCErrorCode, RequestKind } from '../../nodes/shared/types';
import { createExecuteContext } from '../helpers/fake-context.cjs';

const NODE: INode = {
	id: 'node-1',
	name: '1C',
	type: '@polidataverse/n8n-nodes-1c.oneC',
	typeVersion: 1,
	position: [0, 0],
	parameters: {},
};
const fn = { getNode: () => NODE };

function odataBody(code: string | number, value = 'Текст ошибки 1С'): string {
	return JSON.stringify({ 'odata.error': { code, message: { lang: 'ru', value } } });
}

// What 1C 8.3.27 answers to a create with a key that exists.
const DUPLICATE_KEY =
	'Ошибка при попытке вставки записи с неуникальным значением ссылки.\nтаблица Reference57.';

// The Training version of 1C 8.3.27 refuses a second session and a password in this body, under HTTP 400.
const SESSION_LIMIT =
	'Достигнуто ограничение учебной версии\nДостигнуто предельное количество подключений к ИБ';
const EMPTY_PASSWORDS =
	'При используемой лицензии допустимы только пустые пароли и аутентификация 1С:Предприятия.';

function platformBody(descr: string): string {
	const exception = { clsid: 'a01f465c-ed70-442e-ada5-847668d7a41c', descr, data: '77u/ew0K' };
	return JSON.stringify({ '#exception': '{http://v8.1c.ru/8.1/data/core}Exception', exception });
}

test('each word of the connector has its code, and only a lost answer leaves a write unknown', () => {
	const say = (word: string | undefined, message = '') =>
		mapConnectorError(
			word === undefined ? {} : { 'x-1c-connector': word },
			JSON.stringify({ message }),
			'data',
		) as OneCError;
	assert.equal(say('answer'), undefined);
	const cases: Array<[word: string | undefined, OneCErrorCode, RegExp, retry?: true]> = [
		[undefined, 'NOT_PUBLISHED', /^No 1C Connector answers at this address\. Publish/],
		['offline', 'BUSY', /^1C is not connected: it has not called n8n yet\. The request did not/],
		['busy', 'BUSY', /this one did not reach it/, true],
		['full', 'BUSY', /this one did not reach it/, true],
		['unanswered', 'TIMEOUT', /^1C took the request but did not answer in time\./, true],
		['lost', 'TIMEOUT', /^n8n was restarted while 1C worked on the request\./, true],
		['failed', 'UNREACHABLE', /^1C is connected but could not run the request\.$/],
		['no-web', 'NOT_SUPPORTED', /^This 1C has no web server.*Connection to n8n\.$/],
		['too-large', 'RESPONSE_TOO_LARGE', /larger than this node accepts/],
		['key', 'AUTH_FAILED', /refused the connection key/],
		['https', 'AUTH_FAILED', /plain http only inside your own network/],
		['test-address', 'BAD_RESPONSE', /refused the request \(test-address\)/],
	];
	for (const [word, code, message, retry = false] of cases) {
		const error = say(word);
		assert.deepEqual([error.code, error.retryable, error.httpStatus], [code, retry, undefined]);
		assert.match(error.message, message);
		assert.throws(
			() => unanswered(error),
			(thrown: OneCError) =>
				/It is not known whether 1C did this/.test(thrown.message) ===
				['unanswered', 'lost', 'failed'].includes(word ?? ''),
			word,
		);
	}
	assert.match(
		say('offline', '2026-12-25 10:00 UTC').message,
		/last called n8n at 2026-12-25 10:00/,
	);
	assert.equal(say('failed', 'Нет сервера').oneCMessage, 'Нет сервера');
	assert.equal(say('refused', 'Put the user into it').message, 'Put the user into it');
});

test('parseODataError reads the JSON and XML error bodies of 1C', () => {
	assert.deepEqual(parseODataError(odataBody('9', 'Объект не найден')), {
		oneCCode: '9',
		oneCMessage: 'Объект не найден',
		isOData: true,
	});
	assert.deepEqual(parseODataError('{"odata.error":{"code":14,"message":"Syntax error"}}'), {
		oneCCode: '14',
		oneCMessage: 'Syntax error',
		isOData: true,
	});
	const xml =
		'<?xml version="1.0" encoding="utf-8"?><m:error xmlns:m="http://schemas.microsoft.com/ado/2007/08/dataservices/metadata">' +
		'<m:code>6</m:code><m:message xml:lang="ru-RU">Поле &quot;Цена&quot; &lt;нет&gt; &amp; всё</m:message></m:error>';
	assert.deepEqual(parseODataError(xml), {
		oneCCode: '6',
		oneCMessage: 'Поле "Цена" <нет> & всё',
		isOData: true,
	});
	for (const text of [
		undefined,
		'',
		'<html><body>Not Found</body></html>',
		'Not Found',
		'{"error":"x"}',
	]) {
		assert.deepEqual(parseODataError(text), { isOData: false }, String(text));
	}
});

test('parseODataError reads the exception body of the 1C platform, in JSON and in XML', () => {
	assert.deepEqual(parseODataError(platformBody(SESSION_LIMIT)), {
		oneCMessage: SESSION_LIMIT.replace('\n', ' '),
		isOData: false,
		isPlatform: true,
	});
	// The form 1C sends when the request has no Accept header.
	const xml =
		'<?xml version="1.0" encoding="UTF-8"?><?xml-stylesheet type="text/xsl" href="http://127.0.0.1:18080/sales/e1csys/vrscore/exception.xslt?sysver=8.3.27.1688"?>' +
		'<exception xmlns="http://v8.1c.ru/8.2/virtual-resource-system" xmlns:d1p1="http://v8.1c.ru/8.1/data/core" xsi:type="d1p1:Exception" clsid="be9c2204-e2a3-4ece-b334-7022e56e7876">' +
		`<d1p1:descr>${EMPTY_PASSWORDS}</d1p1:descr><d1p1:data>77u/ew0K</d1p1:data></exception>`;
	assert.deepEqual(parseODataError(xml), {
		oneCMessage: EMPTY_PASSWORDS,
		isOData: false,
		isPlatform: true,
	});
	// Where the outer text only repeats the request, the reason is in the inner one.
	const nested =
		'<exception xmlns="http://v8.1c.ru/8.2/virtual-resource-system" reason="403"><descr xmlns="http://v8.1c.ru/8.1/data/core">HTTP: Forbidden\nОшибка при выполнении запроса GET к ресурсу /odata/standard.odata/$metadata:</descr>' +
		'<inner xmlns="http://v8.1c.ru/8.1/data/core"><descr>Начало сеанса с информационной базой запрещено.\nОбновление</descr><inner reason="1"><descr>Обновление</descr></inner></inner></exception>';
	assert.equal(
		parseODataError(nested).oneCMessage,
		'Начало сеанса с информационной базой запрещено. Обновление',
	);
	// A service's own JSON with an "exception" key is not the platform's.
	assert.deepEqual(parseODataError('{"exception":{"descr":"x"}}'), { isOData: false });
});

test('a refusal by the 1C platform is busy, a refused sign-in or unavailable, with its text', () => {
	const busy = mapHttpError(400, platformBody(SESSION_LIMIT), {}, 'data', 'GET');
	assert.deepEqual(
		[busy.code, busy.retryable, busy.message, busy.oneCMessage],
		['BUSY', true, MESSAGES.BUSY, SESSION_LIMIT.replace('\n', ' ')],
	);

	const signIn = mapHttpError(400, platformBody(EMPTY_PASSWORDS), {}, 'data', 'GET');
	assert.deepEqual([signIn.code, signIn.retryable], ['AUTH_FAILED', false]);
	assert.equal(
		signIn.message,
		'1C refused the sign-in: this 1C licence allows only an empty password.',
	);
	assert.equal(toNodeError(fn, signIn, 0, false).description, EMPTY_PASSWORDS);
	assert.deepEqual(toToolResult(signIn), { error: 'AUTH_FAILED', message: MESSAGES.UNAVAILABLE });
	// An HTTP service gets the same sentence as plain text under 500.
	const service = mapHttpError(500, EMPTY_PASSWORDS, {}, 'hs', 'POST');
	assert.deepEqual([service.code, service.message], ['AUTH_FAILED', signIn.message]);

	// Any other text of the platform.
	const locked = 'Другая причина';
	for (const [status, kind] of [[400, 'data'] as const, [500, 'hs'] as const]) {
		const other = mapHttpError(status, platformBody(locked), {}, kind, 'GET');
		assert.deepEqual(
			[other.code, other.retryable, other.message, other.oneCMessage],
			['UNAVAILABLE', true, MESSAGES.UNAVAILABLE, locked],
		);
	}
});

test('a plain 404, 405, 401 or 403 that 1C words as a platform exception keeps its meaning', () => {
	// What 1C 8.3.27 answers to /trade/ru_RU/odata/standard.odata/, an address with one part too many.
	const body = (reason: number, descr: string) => {
		const type = '{http://v8.1c.ru/8.2/virtual-resource-system}Exception';
		return JSON.stringify({ '#exception': type, exception: { reason, descr } });
	};
	const notFound =
		'HTTP: Not found\nОшибка при выполнении запроса GET к ресурсу /ru_RU/odata/standard.odata:';
	const wrongAddress = mapHttpError(404, body(404, notFound), {}, 'metadata', 'GET');
	assert.deepEqual(
		[wrongAddress.code, wrongAddress.retryable, wrongAddress.oneCMessage],
		['NOT_PUBLISHED', false, notFound.replace('\n', ' ')],
	);
	// 1C 8.3.27 answers so too where OData is off in the publication; a wrong name is refused by the web server.
	assert.match(wrongAddress.message, /^1C answered, but OData is off at this address\./);
	assert.match(MESSAGES.NOT_PUBLISHED, /no 1C publication with this name.*capital letters count/);
	const service = mapHttpError(404, body(404, notFound), {}, 'hs', 'GET');
	assert.deepEqual([service.retryable, service.message], [false, 'The HTTP service answered 404.']);
	for (const [status, code] of [
		[405, 'NOT_SUPPORTED'],
		[401, 'AUTH_FAILED'],
		[403, 'ACCESS_DENIED'],
	] as const) {
		const error = mapHttpError(status, body(status, 'Другая причина'), {}, 'data', 'GET');
		assert.deepEqual([error.code, error.retryable], [code, false], String(status));
	}
});

// How 1C 8.3.27 refuses an OData request before OData runs; `level` is the one exception inside the other.
function platformRefusal(status: number, title: string, reason: string): string {
	const level = (descr: string, inner?: object) => ({ clsid: '580392e6', descr, inner });
	const outer = `${title}\nОшибка при выполнении запроса GET к ресурсу /odata/standard.odata:`;
	const deepest = level(reason.split('\n').pop() ?? '');
	const exception = { ...level(outer, level(reason, deepest)), reason: status };
	const type = '{http://v8.1c.ru/8.2/virtual-resource-system}Exception';
	return JSON.stringify({ '#exception': type, exception });
}

test("the platform's refusals are told apart, on a Russian, an English and a Romanian server", () => {
	const until = 'Base is being updated until 23:00';
	const file = "'/bases/trade/1Cv8.1CD'";
	const cases: Array<[number, OneCErrorCode, boolean, RegExp, string[]]> = [
		[
			403,
			'UNAVAILABLE',
			true,
			/^1C is closed for other users right now/,
			[
				`Начало сеанса с информационной базой запрещено.\n${until}`,
				`Startup of infobase session is not allowed.\n${until}`,
				`Lansarea sesiunii cu baza informațională este interzisă.\n${until}`,
				'Ошибка разделенного доступа к базе данных\nБаза данных заблокирована:\nпользователь: admin',
				'Database shared access error',
				'Eroare a accesului separat la baza de date',
			],
		],
		[
			402,
			'AUTH_FAILED',
			false,
			/^The password of the 1C user has expired/,
			[
				'Истек срок действия пароля. Обратитесь к техническому специалисту',
				'Your password has expired. Please contact technical support',
				'Termenul de valabilitate a parolei a expirat. Adresați-vă specialistului tehnician',
			],
		],
		[
			404,
			'NOT_PUBLISHED',
			false,
			/^1C answered, but it cannot find the base of this publication\./,
			[
				`Информационная база не обнаружена\nОтсутствует файл базы данных ${file}`,
				`Infobase not found\nDatabase file is missing ${file}`,
				`Baza informațională n-a fost găsită\nLipsește fișierul bazei de date ${file}`,
			],
		],
		[
			400,
			'BUSY',
			true,
			/^1C is busy/,
			[
				'Достигнуто предельное количество подключений к ИБ',
				'Infobase connections limitation reached',
				'S-a ajuns la un număr de conexiuni la BD',
			],
		],
		[
			400,
			'AUTH_FAILED',
			false,
			/allows only an empty password/,
			[
				EMPTY_PASSWORDS,
				'If the license is already in use, only empty 1C:Enterprise authentication and passwords allowed.',
				'Cu licența utilizată sunt admise doar parole goale și autentificarea 1C:Enterprise.',
			],
		],
	];
	for (const [status, code, retryable, message, reasons] of cases) {
		for (const reason of reasons) {
			const odata = platformRefusal(status, 'HTTP: Forbidden', reason);
			// In front of an HTTP service the same sentence comes as plain text.
			for (const error of [
				mapHttpError(status, odata, {}, 'data', 'GET'),
				mapHttpError(500, reason, {}, 'hs', 'POST'),
				// The connector hands it over for an OData request too.
				mapHttpError(500, reason, {}, 'data', 'GET'),
				mapHttpError(500, reason, {}, 'metadata', 'GET'),
			]) {
				assert.deepEqual([error.code, error.retryable], [code, retryable], reason);
				assert.match(error.message, message);
				assert.equal(error.oneCMessage, reason.replace(/\n/g, ' '));
				assert.ok(!JSON.stringify(toToolResult(error)).includes(reason.slice(0, 20)));
			}
		}
	}
	// In a language the node does not know, the status still says that the password is the matter.
	const other = platformRefusal(402, 'x', 'Термін дії пароля минув');
	assert.equal(mapHttpError(402, other, {}, 'data', 'GET').code, 'AUTH_FAILED');
});

test('a call that the administrator ended is not a refusal of the data', () => {
	for (const said of [
		'Сеанс работы завершен администратором.',
		'Ваш сеанс был завершен администратором',
		'Your session was closed by the administrator',
		'Sesiunea de lucru a fost încheiată de administrator.',
	]) {
		for (const error of [
			mapHttpError(500, odataBody('-1', said), {}, 'data', 'PATCH'),
			mapHttpError(500, said, {}, 'hs', 'POST'),
		]) {
			assert.deepEqual([error.code, error.oneCMessage], ['UNAVAILABLE', said]);
			assert.match(error.message, /^An administrator ended the 1C session/);
		}
	}
});

test('a lock of another user or job is a conflict that a later run may solve', () => {
	for (const said of [
		'Конфликт блокировок при выполнении транзакции:',
		'Не удалось заблокировать таблицу _Reference60',
		'Ошибка блокировки объекта. Объект уже заблокирован:\nпользователь: Мария, сеанс: 7',
		'Превышено максимальное время ожидания предоставления блокировки',
		'Операция не может быть выполнена из-за несоответствия версии или отсутствия записи базы данных',
		'Lock conflict during the transaction:',
		'Object lock error. Object already locked:\nuser: Maria, session: 7',
		'Could not lock record. Action (modify, delete, or lock record) has not been performed',
		'Conflictul blocărilor la executarea tranzacției:',
		'Eroare de blocare obiect. Obiectul este blocat deja:\nutilizator: Maria, sesiune: 7',
		'Eșec la blocarea înregistrării.',
		'40P01: ERROR: deadlock detected DETAIL: Process 212 waits for ShareLock',
	]) {
		const error = mapHttpError(500, odataBody('-1', said), {}, 'data', 'PATCH');
		const message = 'Another user or job holds this record. Nothing was saved. Run it again.';
		assert.deepEqual([error.code, error.retryable, error.message], ['CONFLICT', true, message]);
		assert.deepEqual(toToolResult(error), { error: 'CONFLICT', message });
		// A handler of an HTTP service may have saved something before.
		assert.equal(mapHttpError(500, said, {}, 'hs', 'POST').code, 'SERVER_ERROR');
		assert.equal(mapHttpError(500, odataBody('-1', said), {}, 'hs', 'POST').retryable, false);
	}
	// The configuration's own code refuses with such words too, and there the data is the reason.
	for (const said of [
		'Клиент уже заблокирован: долг больше 90 дней',
		'Не удалось заблокировать скидку',
		'Cannot lock the discount of this client',
		'Contul clientului este blocat deja',
		'Not enough "Yale deadlock PM552" in the warehouse',
	]) {
		const { code } = mapHttpError(500, odataBody('-1', said), {}, 'data', 'PATCH');
		assert.equal(code, 'REFUSED_BY_1C', said);
	}
});

test('a missing right, a double key and a query it cannot run are known in English and Romanian', () => {
	const cases: Array<[string, string, OneCErrorCode, RegExp]> = [
		['POST', 'Access violation!', 'ACCESS_DENIED', /no right/],
		['GET', 'Încălcarea drepturilor de acces!', 'ACCESS_DENIED', /no right/],
		[
			'POST',
			'Cannot insert a record with a nonunique reference value.',
			'ALREADY_EXISTS',
			/exists/,
		],
		[
			'POST',
			'Eroare la încercarea de inserare a înregistrării cu valoarea non-unică a referinței.',
			'ALREADY_EXISTS',
			/exists/,
		],
		['GET', '{(1, 30)}: Field may not be ordered "Комментарий"', 'BAD_QUERY', /cannot sort/],
		[
			'GET',
			'{(1, 30)}: Aranjarea în acest câmp este interzisă "Комментарий"',
			'BAD_QUERY',
			/cannot sort/,
		],
		[
			'GET',
			'Wrong parameters of comparison operation. Cannot compare fields of\n unbounded length and fields of incompatible types.',
			'BAD_QUERY',
			/cannot compare/,
		],
		[
			'GET',
			'Parametri greșiți pentru operația de comparare. Câmpurile cu lungime nelimitată și cele de tipuri incompatibile\n nu pot fi obiectul comparației.',
			'BAD_QUERY',
			/cannot compare/,
		],
	];
	for (const [method, said, code, message] of cases) {
		const error = mapHttpError(500, odataBody('-1', said), {}, 'data', method);
		assert.equal(error.code, code, said);
		assert.match(error.message, message);
	}
});

test('a comparison or a sort that 1C cannot run on a field gets an explanation', () => {
	const compare =
		'{(3, 31)}: Неверные параметры в операции сравнения. Нельзя сравнивать поля\n неограниченной длины и поля несовместимых типов.\n( sourceAlias.Комментарий )  <<?>>=  ( &fc_param0 )';
	const sort =
		'{(1, 97)}: Недопустимое поле для упорядочивания "Комментарий"\nSELECT sourceAlias.Number FROM Document.ЗаказКлиента AS sourceAlias ORDER BY <<?>>sourceAlias.Комментарий asc AUTOORDER';
	const compared = mapHttpError(500, odataBody('-1', compare), {}, 'data', 'GET');
	assert.equal(compared.code, 'BAD_QUERY');
	assert.match(
		compared.message,
		/^1C cannot compare this field that way\. .*Contains or Starts With/,
	);
	assert.match(compared.message, /cast\(\)/);
	const sorted = mapHttpError(500, odataBody('-1', sort), {}, 'data', 'GET');
	assert.equal(sorted.code, 'BAD_QUERY');
	assert.match(sorted.message, /^1C cannot sort by this field: it is a text of unlimited length\./);
	const like =
		'{(3, 1)}: Неверные параметры "ПОДОБНО"\n<<?>>sourceAlias.ВидНоменклатуры LIKE &fc_param0';
	const contains = mapHttpError(500, odataBody('-1', like), {}, 'data', 'GET');
	assert.deepEqual(
		[contains.code, contains.message],
		['BAD_QUERY', 'This field takes one value of a list. Use Equals with one of its values.'],
	);
	// The model gets the explanation, never the query text of 1C.
	assert.doesNotMatch(JSON.stringify(toToolResult(compared)), /sourceAlias|Комментарий/);
});

test('an error page is a web page, not data, from the web server or from 1C itself', () => {
	for (const status of [400, 403, 500]) {
		const page = `<!DOCTYPE html><html><head><title>${status}</title></head><body>nginx</body></html>`;
		const error = mapHttpError(status, page, {}, 'data', 'POST');
		assert.equal(error.code, 'UNEXPECTED_HTML', String(status));
		// 1C 8.3.27 sends such a page itself, for /ws/x under 500, so the message blames neither.
		assert.match(error.message, /^A web page with an error came back instead of data\. It is from/);
		assert.equal(toToolResult(error).message, MESSAGES.UNAVAILABLE);
		// A handler of an HTTP service may answer with a page of its own.
		assert.notEqual(mapHttpError(status, page, {}, 'hs', 'POST').code, 'UNEXPECTED_HTML');
	}
});

test('parseODataError reads 1 MB of unclosed <code and <message tags in well under a second', () => {
	const text = '<error>' + '<code<message'.repeat(80_000);
	const started = process.hrtime.bigint();
	const parsed = parseODataError(text);
	const ms = Number(process.hrtime.bigint() - started) / 1e6;
	assert.ok(ms < 1000, `a ${text.length}-character body took ${ms} ms`);
	assert.deepEqual(parsed, { oneCCode: undefined, oneCMessage: undefined, isOData: true });
});

test('oneCMessage is sanitised: control characters out, whitespace collapsed, at most 300 characters', () => {
	const messy = parseODataError(odataBody(-1, ' a\u0000b\r\n\t  c\u0007' + 'x'.repeat(400)));
	assert.equal(messy.oneCCode, '-1');
	assert.equal(messy.oneCMessage?.length, 300);
	assert.ok(messy.oneCMessage?.startsWith('a b c x'));

	const cut = parseODataError(odataBody(-1, 'x'.repeat(299) + '\u{1F600}tail'));
	assert.equal(cut.oneCMessage, 'x'.repeat(299), 'no half surrogate pair is left at the cut');
});

test('mapHttpError follows the 4.3 table row by row', () => {
	const cf = 'https://team.cloudflareaccess.com/cdn-cgi/access/login/1c.example.md?kid=1';
	const rows: Array<
		[
			number,
			string | undefined,
			OneCErrorCode,
			boolean,
			Record<string, string>?,
			RequestKind?,
			string?,
		]
	> = [
		[302, undefined, 'ACCESS_TOKEN_REJECTED', false, { location: cf }],
		[302, undefined, 'ACCESS_TOKEN_REJECTED', false, { location: '/cdn-cgi/access/login/x' }],
		[302, undefined, 'REDIRECT_BLOCKED', false, { location: 'https://other.example.md/trade' }],
		[301, undefined, 'REDIRECT_BLOCKED', false],
		[307, undefined, 'REDIRECT_BLOCKED', false],
		...['6', '8', '10', '11'].map((c): [number, string, OneCErrorCode, boolean] => [
			400,
			odataBody(c),
			'NAME_NOT_FOUND',
			false,
		]),
		[400, odataBody('14'), 'BAD_QUERY', false],
		...['1', '4', '5', '7', '16'].map((c): [number, string, OneCErrorCode, boolean] => [
			400,
			odataBody(c),
			'INVALID_VALUE',
			false,
		]),
		[400, odataBody('15'), 'ALREADY_EXISTS', false],
		...['0', '13', '17', '19', '21'].map((c): [number, string, OneCErrorCode, boolean] => [
			400,
			odataBody(c),
			'NOT_SUPPORTED',
			false,
		]),
		[400, odataBody('99'), 'BAD_QUERY', false],
		[400, 'Bad Request', 'BAD_QUERY', false],
		[401, odataBody('20'), 'ACCESS_DENIED', false],
		[401, '', 'AUTH_FAILED', false],
		[403, '', 'ACCESS_DENIED', false],
		[404, odataBody('9'), 'NOT_FOUND', false],
		[404, odataBody('6'), 'NAME_NOT_FOUND', false],
		[404, odataBody('8'), 'NAME_NOT_FOUND', false],
		[404, '<html>Not Found</html>', 'NOT_PUBLISHED', false],
		[404, undefined, 'NOT_PUBLISHED', false],
		// 1C answers an action on a key that is not there with an empty 404.
		[404, '', 'NOT_FOUND', false, {}, 'action', 'POST'],
		[404, '<html>Not Found</html>', 'NOT_PUBLISHED', false, {}, 'action', 'POST'],
		[405, '', 'NOT_SUPPORTED', false],
		[406, '', 'BUSY', true],
		[409, '', 'CONFLICT', false],
		[412, '', 'CONFLICT', false],
		[413, '', 'REQUEST_TOO_LARGE', false],
		[414, '', 'REQUEST_TOO_LARGE', false],
		[431, '', 'REQUEST_TOO_LARGE', false],
		[429, '', 'RATE_LIMITED', true],
		[500, odataBody('-1'), 'REFUSED_BY_1C', false, {}, 'data', 'POST'],
		[500, odataBody('-1'), 'REFUSED_BY_1C', false, {}, 'action', 'POST'],
		[500, odataBody('-1'), 'REFUSED_BY_1C', false, {}, 'data', 'PATCH'],
		// Nothing can have been written by a read, so it is the query that failed.
		[500, odataBody('-1'), 'BAD_QUERY', false],
		[500, odataBody('-1'), 'BAD_QUERY', false, {}, 'virtualTable'],
		[500, odataBody('-1', 'Нарушение прав доступа!'), 'ACCESS_DENIED', false],
		[500, odataBody('-1', 'Нарушение прав доступа!'), 'ACCESS_DENIED', false, {}, 'data', 'POST'],
		[500, odataBody('-1', DUPLICATE_KEY), 'ALREADY_EXISTS', false, {}, 'data', 'POST'],
		[500, odataBody('3'), 'SERVER_ERROR', false],
		[500, '', 'SERVER_ERROR', false],
		[501, '', 'NOT_SUPPORTED', false],
		[502, '', 'UNAVAILABLE', true],
		[503, '', 'UNAVAILABLE', true],
		[504, '', 'UNAVAILABLE', true, {}, 'data'],
		[504, '', 'UNAVAILABLE', false, {}, 'virtualTable'],
		[504, '', 'UNAVAILABLE', false, {}, 'metadata'],
	];
	for (const [status, body, code, retryable, headers, kind, method] of rows) {
		const label = `${status} ${body ?? ''} ${kind ?? ''} ${method ?? ''}`;
		const error = mapHttpError(status, body, headers ?? {}, kind ?? 'data', method ?? 'GET');
		assert.ok(error instanceof OneCError, label);
		assert.equal(error.code, code, label);
		assert.equal(error.retryable, retryable, label);
		assert.equal(error.httpStatus, status, label);
		assert.equal(error.message, MESSAGES[code], label);
	}

	const detailed = mapHttpError(400, odataBody('14', 'Ошибка синтаксиса'), {}, 'data', 'GET');
	assert.equal(detailed.oneCCode, '14');
	assert.equal(detailed.oneCMessage, 'Ошибка синтаксиса');
	const service = mapHttpError(500, 'Ошибка в модуле\r\nстрока 5', {}, 'hs', 'POST');
	assert.equal(
		service.oneCMessage,
		'Ошибка в модуле строка 5',
		'HTTP-service text kept as oneCMessage',
	);
});

function wrapped(code: string | undefined, message: string, name = 'Error'): NodeApiError {
	const original = Object.assign(new Error(message), code === undefined ? {} : { code });
	original.name = name;
	return new NodeApiError(NODE, original as unknown as JsonObject);
}

test('mapNetworkError reads the error n8n wraps in cause and follows the 4.3 table', () => {
	const rows: Array<[NodeApiError | Error, OneCErrorCode, boolean, RequestKind?]> = [
		[wrapped('ETIMEDOUT', 'connect ETIMEDOUT 10.0.0.1:443'), 'TIMEOUT', true],
		[wrapped('ETIMEDOUT', 'connect ETIMEDOUT 10.0.0.1:443'), 'TIMEOUT', false, 'virtualTable'],
		[wrapped('ETIMEDOUT', 'connect ETIMEDOUT 10.0.0.1:443'), 'TIMEOUT', false, 'metadata'],
		[wrapped('ESOCKETTIMEDOUT', 'socket hang'), 'TIMEOUT', true],
		[wrapped('ECONNABORTED', 'timeout of 60000ms exceeded'), 'TIMEOUT', true],
		[wrapped('ECONNABORTED', 'timeout of 180000ms exceeded'), 'TIMEOUT', false, 'virtualTable'],
		[wrapped('ECONNABORTED', 'aborted'), 'UNREACHABLE', false],
		[wrapped('ERR_BAD_RESPONSE', 'stream has been aborted'), 'UNREACHABLE', true],
		[wrapped('ERR_BAD_RESPONSE', 'maxContentLength size of 9 exceeded'), 'UNREACHABLE', false],
		[wrapped('ERR_CANCELED', 'canceled', 'CanceledError'), 'CANCELLED', false],
		[wrapped(undefined, 'blocked', 'SsrfBlockedIpError'), 'BLOCKED_BY_N8N', false],
		[wrapped(undefined, 'blocked', 'SsrfBlockedHostnameError'), 'BLOCKED_BY_N8N', false],
		...['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'ECONNRESET', 'EPIPE'].map(
			(code): [NodeApiError, OneCErrorCode, boolean] => [wrapped(code, code), 'UNREACHABLE', true],
		),
		...[
			'DEPTH_ZERO_SELF_SIGNED_CERT',
			'SELF_SIGNED_CERT_IN_CHAIN',
			'CERT_HAS_EXPIRED',
			'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
			'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
			'ERR_TLS_CERT_ALTNAME_INVALID',
		].map((code): [NodeApiError, OneCErrorCode, boolean] => [
			wrapped(code, code),
			'TLS_ERROR',
			false,
		]),
		[wrapped('ERR_RESPONSE_TOO_LARGE', 'Response body exceeded'), 'RESPONSE_TOO_LARGE', false],
		[wrapped('EHOSTUNREACH', 'connect EHOSTUNREACH'), 'UNREACHABLE', false],
		[wrapped(undefined, 'something else'), 'UNREACHABLE', false],
		[
			Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }),
			'UNREACHABLE',
			true,
		],
	];
	for (const [err, code, retryable, kind] of rows) {
		const label = `${String((err.cause as Error | undefined)?.message ?? err.message)} ${kind ?? ''}`;
		const error = mapNetworkError(err, kind ?? 'data');
		assert.equal(error.code, code, label);
		assert.equal(error.retryable, retryable, label);
		assert.equal(error.httpStatus, undefined, label);
	}
});

test('a too-large HTTP-service answer does not suggest a filter or fewer fields', () => {
	const big = () => wrapped('ERR_RESPONSE_TOO_LARGE', 'Response body exceeded');
	assert.match(mapNetworkError(big(), 'data').message, /filter or fewer fields/);
	const service = mapNetworkError(big(), 'hs');
	assert.equal(service.code, 'RESPONSE_TOO_LARGE');
	assert.doesNotMatch(service.message, /filter|fields/);
	assert.match(service.message, /HTTP service/);
});

test('toNodeError: NodeApiError with httpCode for HTTP and network codes, NodeOperationError for ours', () => {
	const operation = ['INVALID_INPUT', 'CONFIGURATION', 'READ_ONLY', 'TOOL_REFUSED', 'INTERNAL'];
	for (const code of Object.keys(MESSAGES) as OneCErrorCode[]) {
		const error = toNodeError(fn, oneCError(code), 3, false);
		if (operation.includes(code)) {
			assert.ok(error instanceof NodeOperationError, code);
		} else {
			assert.ok(error instanceof NodeApiError, code);
			assert.equal(error.httpCode, code, code);
		}
		assert.equal(error.message, MESSAGES[code], `${code}: n8n keeps our message`);
		assert.equal(error.context.itemIndex, 3);
	}
	const http401 = toNodeError(fn, oneCError('AUTH_FAILED', { httpStatus: 401 }), 0, false);
	assert.ok(http401 instanceof NodeApiError);
	assert.equal(http401.httpCode, '401');
	assert.equal(http401.message, MESSAGES.AUTH_FAILED);
});

test('1C code and text reach the description in normal mode only, never in tool mode', () => {
	const error = mapHttpError(
		400,
		odataBody('14', 'Синтаксическая ошибка в запросе'),
		{},
		'data',
		'GET',
	);

	const normal = toNodeError(fn, error, 0, false);
	assert.match(normal.description ?? '', /14/);
	assert.match(normal.description ?? '', /Синтаксическая ошибка в запросе/);

	const tool = toNodeError(fn, error, 0, true);
	assert.equal(tool.description ?? undefined, undefined);
	assert.doesNotMatch(inspect(tool, { showHidden: true, depth: Infinity }), /Синтаксическая/);
	assert.deepEqual(toToolResult(error), { error: 'BAD_QUERY', message: MESSAGES.BAD_QUERY });
	assert.doesNotMatch(JSON.stringify(toToolResult(error)), /Синтаксическая|14/);
});

test('a tool result keeps the code but not the operator hints of connection errors', () => {
	const operator: OneCErrorCode[] = [
		'AUTH_FAILED',
		'ACCESS_TOKEN_REJECTED',
		'BLOCKED_BY_N8N',
		'TLS_ERROR',
		'NOT_PUBLISHED',
		'UNEXPECTED_HTML',
		'REDIRECT_BLOCKED',
		'UNREACHABLE',
	];
	for (const code of Object.keys(MESSAGES) as OneCErrorCode[]) {
		const message = operator.includes(code) ? MESSAGES.UNAVAILABLE : MESSAGES[code];
		assert.deepEqual(toToolResult(oneCError(code)), { error: code, message }, code);
	}
	const access = mapHttpError(
		302,
		'',
		{ location: 'https://team.cloudflareaccess.com/cdn-cgi/access/login/x' },
		'data',
		'GET',
	);
	assert.deepEqual(toToolResult(access), {
		error: 'ACCESS_TOKEN_REJECTED',
		message: MESSAGES.UNAVAILABLE,
	});
});

test('other errors become INTERNAL; n8n operation errors pass unchanged', () => {
	const own = new NodeOperationError(NODE, 'Node "1C" does not have any credentials set');
	assert.equal(toNodeError(fn, own, 0, false), own);

	const bug = new TypeError("Cannot read properties of undefined (reading 'value')");
	const normal = toNodeError(fn, bug, 1, false);
	assert.ok(normal instanceof NodeOperationError);
	assert.equal(normal.message, MESSAGES.INTERNAL);
	assert.match(normal.description ?? '', /reading 'value'/);
	assert.equal(toNodeError(fn, bug, 1, true).description ?? undefined, undefined);
	assert.deepEqual(toToolResult(bug), { error: 'INTERNAL', message: MESSAGES.INTERNAL });
	assert.deepEqual(toToolResult(oneCError('TOOL_REFUSED')), {
		error: 'TOOL_REFUSED',
		message: MESSAGES.TOOL_REFUSED,
	});
});

test('an expression error passes unchanged, so n8n still names its parameter', () => {
	const expression = new ExpressionError('invalid syntax', { description: 'Check the expression' });
	// As n8n-core's getNodeParameter does before it rethrows.
	expression.context.parameter = 'entitySet';
	assert.equal(toNodeError(fn, expression, 0, false), expression);
	assert.equal(toNodeError(fn, expression, 0, true), expression);
});

const PASSWORD = 'Sëcret-pass-42';
const BASIC_VALUE = Buffer.from(`n8n:${PASSWORD}`, 'utf8').toString('base64');

async function startServer(handler: http.RequestListener) {
	const server = http.createServer(handler);
	await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
	const { port } = server.address() as AddressInfo;
	return {
		base: `http://127.0.0.1:${port}`,
		close: async () => {
			server.closeAllConnections();
			await new Promise((resolve) => server.close(resolve));
		},
	};
}

function dump(value: unknown): string {
	return inspect(value, { showHidden: true, depth: Infinity }) + JSON.stringify(value);
}

test(
	'no error, node error or tool result carries the password, Authorization or cookie',
	{ timeout: 10000 },
	async (t) => {
		const server = await startServer((req, res) => {
			if (req.url?.includes('Catalog_Auth')) {
				res.writeHead(401, {
					'Content-Type': 'application/json',
					'Set-Cookie': 'ibsession=SESSION-77',
				});
				res.end(odataBody('20', 'Нет прав'));
			} else if (req.url?.includes('Catalog_Fail')) {
				res.writeHead(500, { 'Set-Cookie': 'ibsession=SESSION-77' });
				res.end(odataBody('-1', 'Ошибка проведения'));
			} else if (req.url?.includes('Catalog_Drop')) {
				req.socket.destroy();
			}
			// Catalog_Hang never answers.
		});
		t.after(server.close);
		const raw = {
			baseUrl: `${server.base}/trade`,
			username: 'n8n',
			password: PASSWORD,
			access: 'readWrite',
		};
		const run = async (path: string, method: 'GET' | 'POST', abortAfterMs?: number) => {
			const controller = new AbortController();
			const ctxFn = createExecuteContext({
				credentials: { oneCODataApi: raw },
				abortSignal: controller.signal,
			});
			const ctx: ClientContext = { fn: ctxFn, creds: normalizeCredentials(raw), toolMode: false };
			if (abortAfterMs !== undefined) void delay(abortAfterMs).then(() => controller.abort());
			return await odataRequest(ctx, {
				method,
				path,
				kind: 'data',
				body: method === 'POST' ? {} : undefined,
			}).then(
				() => assert.fail('the request should fail'),
				(e: unknown) => e,
			);
		};

		const failures = [
			await run('Catalog_Auth', 'GET'),
			await run('Catalog_Fail', 'POST'),
			await run('Catalog_Drop', 'POST'),
			await run('Catalog_Hang', 'GET', 50),
		];
		assert.deepEqual(
			failures.map((e) => (e as OneCError).code),
			['ACCESS_DENIED', 'REFUSED_BY_1C', 'UNREACHABLE', 'CANCELLED'],
		);
		for (const error of failures) {
			const outputs = [
				error,
				toNodeError(fn, error, 0, false),
				toNodeError(fn, error, 0, true),
				toToolResult(error),
			];
			for (const output of outputs) {
				const text = dump(output);
				assert.ok(!text.includes(PASSWORD), 'no password');
				assert.ok(!text.includes(BASIC_VALUE), 'no Authorization value');
				assert.ok(!text.includes('SESSION-77'), 'no cookie');
			}
		}

		// The search itself works: the helper's own error does hold the Authorization value.
		const helperCtx = createExecuteContext({ credentials: { oneCODataApi: raw } });
		const options: IHttpRequestOptions = {
			url: `${server.base}/trade/odata/standard.odata/Catalog_Drop`,
		};
		const helperError = await helperCtx.helpers.httpRequestWithAuthentication
			.call(helperCtx, 'oneCODataApi', options)
			.then(
				() => assert.fail('the request should fail'),
				(e: unknown) => e,
			);
		assert.ok(dump(helperError).includes(BASIC_VALUE));
	},
);
