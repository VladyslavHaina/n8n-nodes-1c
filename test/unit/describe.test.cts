import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { test } from 'node:test';
import type { ObjectInfo } from '../../nodes/shared/describe';
import { describeList, describeObject, objectInfo, titleOf } from '../../nodes/shared/describe';
import { forgetModel } from '../../nodes/shared/odata/metadata';
import { createActionContext } from '../helpers/action-context.cjs';
import type { ExtensionSettings } from '../mock/extension-server.cjs';
import { startMockExtension } from '../mock/extension-server.cjs';
import { TRADE_BASE } from '../mock/odata-server.cjs';

const T = { timeout: 15_000 };
const ORDER = 'Document_ЗаказКлиента';
const CLIENT = 'Catalog_Контрагенты';
const ITEMS = 'Catalog_Номенклатура';
const RATES = 'InformationRegister_КурсыВалют';

async function setup(t: TestContext, settings: ExtensionSettings = {}, toolMode = false) {
	const mock = await startMockExtension({ version: '1.2.0', safeMode: false, ...settings });
	t.after(() => mock.close());
	const oneCODataApi = { baseUrl: `${mock.url}${TRADE_BASE}`, username: 'n8n', password: 'secret' };
	const { ctx } = createActionContext({ credentials: { oneCODataApi }, toolMode });
	const info = async (set: string) => await objectInfo(ctx.client, await ctx.model(), set);
	const asked = () => mock.log.filter(({ action }) => action === 'describe').length;
	return { mock, ctx, client: ctx.client, info, asked };
}

const fieldOf = ({ fields }: Pick<ObjectInfo, 'fields'>, name: string) => {
	const found = fields.find((field) => field.name === name);
	assert.ok(found, name);
	return found;
};

test('a name without a title is split into words, and words in capitals stay', () => {
	const names = {
		Catalog_ВидЦены: 'Вид цены',
		СчетНаОплатуПокупателю: 'Счет на оплату покупателю',
		СчетВБанке: 'Счет в банке',
		НДСВключен: 'НДС включен',
		СуммаНДС: 'Сумма НДС',
		Контрагент_Key: 'Контрагент',
		Catalog__DemoCounterparties: 'Demo counterparties',
		Main_Account: 'Main account',
	};
	for (const [name, title] of Object.entries(names)) assert.equal(titleOf(name), title);
});

test(
	'$metadata gives the fields, and the extension their titles, kinds and rules',
	T,
	async (t) => {
		const { info } = await setup(t);
		const order = await info(ORDER);
		assert.deepEqual(
			[order.title, order.described, order.create, order.update, order.search, order.basedOn],
			['Заказ клиента', true, true, true, ['Number'], [ORDER, CLIENT]],
		);
		const client = fieldOf(order, 'Контрагент');
		assert.deepEqual(
			[client.field, client.type, client.label, client.kinds, client.mixed, client.required],
			['Контрагент_Key', 'Edm.Guid', 'Клиент', [CLIENT], false, true],
		);
		const basis = fieldOf(order, 'ДокументОснование');
		assert.deepEqual([basis.label, basis.kinds, basis.mixed], ['Основание', [ORDER], true]);
		assert.equal(fieldOf(order, 'Комментарий').length, 0);
		assert.deepEqual(
			['Контрагент', 'Склад', 'Posted'].map((name) => fieldOf(order, name).off),
			// What the extension does not describe is not lost: OData may read it, so it only goes last.
			[false, true, true],
		);
		assert.ok(
			!order.fields.some(({ name }) => name === 'ДокументОснование_Type' || name === 'Товары'),
		);
		const [goods, ...others] = order.tables;
		assert.deepEqual([goods.name, goods.label, others.length], ['Товары', 'Товары', 0]);
		assert.deepEqual(fieldOf(goods, 'Номенклатура').kinds, [ITEMS]);

		const kind = fieldOf(await info(ITEMS), 'ВидНоменклатуры');
		assert.deepEqual(
			[kind.values?.map(({ value }) => value), kind.kinds],
			[['Товар', 'Услуга', 'Работа'], undefined],
		);
		const about = await info(CLIENT);
		assert.deepEqual(
			[about.added.length, about.search],
			[2, ['Description', 'Code', 'КодФискальный']],
		);
		const agent = await setup(t, {}, true);
		assert.deepEqual((await agent.info(CLIENT)).search, ['Description', 'Code']);
	},
);

test(
	'a register shows the fields of its rows, and only an independent one can be changed',
	T,
	async (t) => {
		const { info, mock } = await setup(t);
		const stock = await info('AccumulationRegister_ТоварыНаСкладах');
		assert.equal(fieldOf(stock, 'Номенклатура').role, 'dimension');
		assert.deepEqual([stock.create, stock.update], [false, false]);
		assert.equal((await info(RATES)).update, true);
		mock.set({ service: 'missing' });
		const { info: poorer } = await setup(t, { service: 'missing' });
		assert.equal((await poorer(RATES)).update, true);
		assert.equal((await poorer('AccumulationRegister_ТоварыНаСкладах')).update, false);
	},
);

test('without the extension the same comes from $metadata alone', T, async (t) => {
	const { info } = await setup(t, { service: 'missing' });
	const order = await info(ORDER);
	assert.deepEqual(
		[order.title, order.described, order.create, order.search, order.basedOn, order.added],
		['Заказ клиента', false, true, ['Number'], [], []],
	);
	const client = fieldOf(order, 'Контрагент');
	assert.deepEqual(
		[client.label, client.kinds, client.required, client.off],
		['Контрагент', [CLIENT], false, false],
	);
	const basis = fieldOf(order, 'ДокументОснование');
	assert.deepEqual([basis.kinds, basis.mixed], [undefined, true]);
	assert.deepEqual((await info(ITEMS)).search, ['Description', 'Code']);
});

test('descriptions are kept with the metadata and read again with it', T, async (t) => {
	const { ctx, client, info, asked } = await setup(t);
	const model = await ctx.model();
	const [list, again] = await Promise.all([
		describeList(client, model),
		describeList(client, model),
	]);
	assert.deepEqual(list, again);
	assert.equal(list?.get(CLIENT)?.create, true);
	await info(ORDER);
	await info(ORDER);
	// 1C has no such object for this user, which is no reason to ask twice.
	assert.equal(await describeObject(client, model, 'Catalog_Нет'), undefined);
	assert.equal(await describeObject(client, model, 'Catalog_Нет'), undefined);
	assert.equal(asked(), 3);
	forgetModel(client);
	await info(ORDER);
	assert.equal(asked(), 4);
});

test('a missing or old extension is asked again after five minutes', T, async (t) => {
	for (const settings of [{ service: 'missing' }, { service: 'noRole' }, { version: '1.1.0' }]) {
		const { mock, info, asked } = await setup(t, settings as ExtensionSettings);
		t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
		await info(ORDER);
		await info(CLIENT);
		assert.equal(asked(), 1);
		mock.set({ service: 'ready', version: '1.2.0' });
		t.mock.timers.tick(5 * 60_000 + 1);
		assert.equal((await info(ORDER)).described, true);
		assert.equal(asked(), 2);
		t.mock.timers.reset();
	}
});

test('another failure of the extension is no error, and is not remembered', T, async (t) => {
	const { mock, info } = await setup(t, { failNext: { status: 500, body: 'x' } });
	assert.equal((await info(ORDER)).described, false);
	assert.equal(mock.log.length, 1);
	assert.equal((await info(ORDER)).described, true);
});
