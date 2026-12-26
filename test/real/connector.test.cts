import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import type { ICredentialDataDecryptedObject, IHttpRequestMethods } from 'n8n-workflow';
import { sleep } from 'n8n-workflow';
import { normalizeCredentials } from '../../nodes/shared/credentials';
import { hsRequest, odataRequest } from '../../nodes/shared/odata/client';
import { OneCError } from '../../nodes/shared/odata/errors';
import type { ClientContext } from '../../nodes/shared/types';
import { pressTest } from '../helpers/credential-test.cjs';
import { createExecuteContext } from '../helpers/fake-context.cjs';

// The credential of the 1C node through a real connector: a published 1C:Enterprise Connector Trigger in a real n8n and
// a real test base of 1C with Connection to n8n switched on. The base may have a web server or none.
const CREDENTIAL = {
	connection: 'connector',
	access: 'readWrite',
	baseUrl: process.env.ONEC_CONNECTOR_URL ?? '',
	connectorSecret: process.env.ONEC_CONNECTOR_KEY ?? '',
	username: process.env.ONEC_CONNECTOR_USER ?? '',
	password: process.env.ONEC_CONNECTOR_PASSWORD ?? '',
};
const T = {
	skip: CREDENTIAL.baseUrl === '' ? 'set ONEC_CONNECTOR_URL, _KEY, _USER and _PASSWORD' : false,
	timeout: 120_000,
};
// An HTTP service of the test base that runs the 1C code it gets and answers with the text in A. It adds records.
const CODE = process.env.ONEC_CONNECTOR_CODE ?? '';
const WITH_CODE = { ...T, skip: T.skip || (CODE === '' && 'set ONEC_CONNECTOR_CODE') };

function client(extra: ICredentialDataDecryptedObject = {}): ClientContext {
	const raw = { ...CREDENTIAL, ...extra };
	const fn = createExecuteContext({ credentials: { oneCODataApi: raw } });
	return { fn, creds: normalizeCredentials(raw), toolMode: false };
}

const extension = async (
	ctx: ClientContext,
	method: IHttpRequestMethods,
	action: string,
	body?: object,
) => {
	const answer = await hsRequest(ctx, { method, path: `n8n-polidataverse/v1/${action}`, body });
	return JSON.parse(answer.body.toString('utf8')) as Record<string, unknown>;
};

async function run(code: string): Promise<string> {
	const { body } = await hsRequest(client(), {
		method: 'POST',
		path: CODE,
		body: Buffer.from(code, 'utf8'),
	});
	return body.toString('utf8').replace(/^\uFEFF/, '');
}

const failure = async (attempt: Promise<unknown>): Promise<OneCError> => {
	const error: unknown = await attempt.then(
		() => assert.fail('the request did not fail'),
		(e: unknown) => e,
	);
	assert.ok(error instanceof OneCError, String(error));
	return error;
};

test('Test of the credential is green and the extension runs a query', T, async () => {
	assert.equal((await pressTest(CREDENTIAL)).shown, 'Connection successful!');
	const { version } = await extension(client(), 'GET', 'info');
	assert.match(String(version), /^\d+\.\d+\.\d+$/);
	const queryText = 'ВЫБРАТЬ 1 КАК Число';
	const answer = await extension(client(), 'POST', 'query', {
		text: queryText,
		limit: 1,
		parameters: [],
	});
	assert.deepEqual(answer.rows, [[1]]);
});

test('records are read with a web server, and refused with the reason without one', T, async () => {
	const read = odataRequest(client(), { method: 'GET', path: '', kind: 'data' });
	const answer = await read.catch((error: unknown) => error);
	if (answer instanceof OneCError) {
		assert.equal(answer.code, 'NOT_SUPPORTED');
		assert.match(answer.message, /^This 1C has no web server/);
	} else {
		assert.ok(Array.isArray(((await read).json as { value: unknown }).value));
	}
});

test('a wrong key, a wrong user and a wrong address each have their sentence', T, async () => {
	const info = (extra: ICredentialDataDecryptedObject) =>
		failure(extension(client(extra), 'GET', 'info'));
	const key = await info({ connectorSecret: 'x'.repeat(64) });
	assert.match(key.message, /refused the connection key/);
	const user = await info({ username: 'Nobody' });
	assert.equal(user.code, 'AUTH_FAILED');
	assert.match(user.message, /rejected the user name|has no web server, so everything runs as/);
	const address = await info({
		baseUrl: CREDENTIAL.baseUrl.replace(/[^/]+(?=\/1c-connector)/, 'none'),
	});
	assert.match(address.message, /^No 1C Connector answers at this address/);
});

test('an answer of 31 MB arrives whole', WITH_CODE, async () => {
	const code =
		'М = "a"; Для К = 1 По 20 Цикл М = М + М; КонецЦикла; Ч = Новый Массив; Для К = 1 По 31 Цикл Ч.Добавить(М); КонецЦикла; A = СтрСоединить(Ч);';
	assert.equal(await run(code), 'a'.repeat(31 * 2 ** 20));
});

test('forty writes at once are saved once each', WITH_CODE, async () => {
	const name = randomUUID().slice(0, 8);
	const write = (i: number) =>
		run(
			`О = Справочники.Контрагенты.СоздатьЭлемент(); О.Наименование = "${name} ${i}"; О.Записать(); A = "saved";`,
		);
	const answers = await Promise.all(Array.from({ length: 40 }, (_, i) => write(i)));
	assert.deepEqual(new Set(answers), new Set(['saved']));
	const count = `З = Новый Запрос("ВЫБРАТЬ КОЛИЧЕСТВО(*) КАК Всего, КОЛИЧЕСТВО(РАЗЛИЧНЫЕ Т.Наименование) КАК Разных ИЗ Справочник.Контрагенты КАК Т ГДЕ Т.Наименование ПОДОБНО ""${name} %"""); В = З.Выполнить().Выбрать(); В.Следующий(); A = "" + В.Всего + " " + В.Разных;`;
	assert.equal(await run(count), '40 40');
});

test(
	'a background job of the firm is done within 5 s while n8n keeps asking',
	WITH_CODE,
	async (t) => {
		let on = true;
		t.after(() => (on = false));
		const asking = (async () => {
			while (on) await extension(client(), 'GET', 'info');
		})();
		const id = await run(
			'A = "" + ФоновыеЗадания.Выполнить("n8n_Соединитель.Настройки").УникальныйИдентификатор;',
		);
		const state = `З = ФоновыеЗадания.НайтиПоУникальномуИдентификатору(Новый УникальныйИдентификатор("${id}")); A = ?(З.Состояние = СостояниеФоновогоЗадания.Активно, "active", "done");`;
		const start = Date.now();
		while ((await run(state)) === 'active' && Date.now() - start < 5000) await sleep(200);
		on = false;
		await asking;
		assert.equal(await run(state), 'done');
	},
);

test(
	'a web address that is not proved to be this base gets only the question for that',
	WITH_CODE,
	async (t) => {
		const asked = new Set<string>();
		const server = createServer((req, res) => {
			const [path] = String(req.url).split('?');
			asked.add(path);
			res.writeHead(path.endsWith('/mark') ? 503 : 200, { 'Content-Type': 'application/json' });
			res.end('{"value": []}');
		}).listen(0);
		t.after(() => server.close());
		await once(server, 'listening');
		const { port } = server.address() as AddressInfo;
		// The test runs beside n8n. As long as this call works, the other loops of 1C ask the server of the test.
		const away = run(
			`Н = n8n_Соединитель.Настройки(); Б = Н.ЛокальныйАдрес; Н.ЛокальныйАдрес = "http://" + СтрРазделить(СтрРазделить(Н.Адрес, "/")[2], ":")[0] + ":${port}/x"; n8n_Соединитель.Включить(Н); К = ТекущаяУниверсальнаяДата() + 12; Пока ТекущаяУниверсальнаяДата() < К Цикл КонецЦикла; Н.ЛокальныйАдрес = Б; n8n_Соединитель.Включить(Н); A = "back";`,
		);
		await sleep(1000);
		for (let i = 0; i < 20 && asked.size < 2; i++) {
			await odataRequest(client(), { method: 'GET', path: '', kind: 'data' }).catch(
				() => undefined,
			);
			await sleep(200);
		}
		assert.equal(await away, 'back');
		assert.deepEqual([...asked], ['/x/hs/n8n-polidataverse/v1/mark']);
	},
);

// The last test: it leaves the connector switched off.
test('Switch off ends the work of 1C while n8n keeps asking', WITH_CODE, async () => {
	assert.equal(await run('n8n_Соединитель.Выключить(); A = "off";'), 'off');
	const ask = async () =>
		await extension(client(), 'GET', 'info').then(
			() => true,
			(error: OneCError) => error.code !== 'BUSY',
		);
	let answered = 0;
	while (await ask()) assert.ok(++answered <= 4, 'more answers than 1C has loops');
});
