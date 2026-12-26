import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { IDataObject, INodeExecutionData } from 'n8n-workflow';
import {
	TOOL_DEFAULT_LIMIT,
	TOOL_MAX_LIMIT,
	TOOL_MAX_OUTPUT_CHARS,
} from '../../nodes/shared/constants';
import { OneCError } from '../../nodes/shared/odata/errors';
import {
	assertNoAiStructure,
	assertToolAllowed,
	assertToolForm,
	capProductOutput,
	capToolOutput,
	isToolMode,
	toolLimit,
} from '../../nodes/shared/toolMode';
import { createExecuteContext } from '../helpers/fake-context.cjs';

const INPUT_ITEM_MESSAGE =
	"In AI tool mode use $fromAI() for model input and $('<node>').first().json for values from the workflow, not $json.";

const GET_MANY = { resource: 'record', operation: 'getMany', entitySet: 'Catalog_Номенклатура' };
const SEARCH = { resource: 'record', operation: 'search', entitySet: 'Catalog_Номенклатура' };

function refused(message?: string) {
	return (err: unknown) =>
		err instanceof OneCError &&
		err.code === 'TOOL_REFUSED' &&
		(message === undefined || err.message === message);
}

// Runs the check on the raw parameters of a tool node, as the router does.
function check(parameters: IDataObject): void {
	const node = createExecuteContext({ nodeType: 'oneCTool', parameters }).getNode();
	assertNoAiStructure(node, String(parameters.resource), String(parameters.operation));
}

function filterRow(row: IDataObject): IDataObject {
	return {
		...GET_MANY,
		filters: { conditions: [{ field: 'Description', operator: 'eq', value: 'x', ...row }] },
	};
}

test('tool mode is detected from the oneCTool type while isToolExecution() is false', () => {
	const agentRun = createExecuteContext({ nodeType: 'oneCTool', isToolExecution: false });
	assert.equal(agentRun.isToolExecution(), false);
	assert.equal(isToolMode(agentRun), true);
	assert.equal(isToolMode(createExecuteContext({ nodeType: 'oneC', isToolExecution: true })), true);
	assert.equal(isToolMode(createExecuteContext({ nodeType: 'oneC' })), false);
});

test('$fromAI in any spelling in a structural parameter is refused', () => {
	for (const call of ["$fromAI('fields')", "$fromAi('fields')", "$fromai ('fields')"]) {
		assert.throws(() => check({ ...GET_MANY, fields: `={{ ${call} }}` }), refused());
	}
	const marked =
		"={{ /*n8n-auto-generated-fromAI-override*/ $fromAI('Entity_Set', ``, 'string') }}";
	assert.throws(() => check({ ...GET_MANY, entitySet: marked }), refused());
	assert.throws(
		() => check({ resource: 'record', operation: 'get', entitySet: "={{ $fromAI('set') }}" }),
		refused(),
	);
	assert.throws(
		() =>
			check({
				resource: 'product',
				operation: 'checkAvailability',
				stockRegister: "={{ $fromAI('register') }}",
			}),
		refused(),
	);
	assert.throws(
		() =>
			check({
				resource: 'register',
				operation: 'balance',
				register: 'AccumulationRegister_ТоварыНаСкладах',
				dimensions: "={{ $fromAI('dimensions') }}",
			}),
		refused(),
	);
});

test('$fromAI in Account Codes is refused, so the model cannot choose which accounts it reads', () => {
	for (const operation of ['balance', 'turnovers', 'balanceAndTurnovers']) {
		assert.throws(
			() =>
				check({
					resource: 'register',
					operation,
					register: 'AccountingRegister_Хозрасчетный',
					fields: ['СуммаBalanceDr'],
					accountCodes: "={{ $fromAI('accounts', 'Stock account: 211 or 217', 'string') }}",
				}),
			refused(),
			operation,
		);
	}
});

test('$fromAI in the field or operator of a row is refused, in its value it is allowed', () => {
	assert.throws(() => check(filterRow({ field: "={{ $fromAI('field') }}" })), refused());
	assert.throws(() => check(filterRow({ operator: "={{ $fromAI('operator') }}" })), refused());
	assert.throws(() => check({ ...GET_MANY, filters: "={{ $fromAI('filters') }}" }), refused());
	assert.throws(
		() =>
			check({
				...GET_MANY,
				orderBy: { rules: [{ field: 'Description', direction: "={{ $fromAI('direction') }}" }] },
			}),
		refused(),
	);
	assert.throws(
		() =>
			check({
				resource: 'register',
				operation: 'sliceLast',
				register: 'InformationRegister_ЦеныНоменклатуры',
				fields: ['Цена'],
				conditions: { conditions: [{ field: "={{ $fromAI('f') }}", operator: 'eq', value: '1' }] },
			}),
		refused(),
	);
	assert.doesNotThrow(() => check(filterRow({ value: "={{ $fromAI('value') }}" })));
	assert.doesNotThrow(() =>
		check({
			resource: 'register',
			operation: 'sliceLast',
			register: 'InformationRegister_ЦеныНоменклатуры',
			fields: ['Цена'],
			conditions: {
				conditions: [{ field: 'Номенклатура', operator: 'eq', value: "={{ $fromAI('v') }}" }],
			},
		}),
	);
});

test('an expression in a structural parameter is refused, also in rows and lists; values keep expressions', () => {
	const typed = (name: string) =>
		refused(
			`In AI tool mode the parameter "${name}" must be typed in the node, not built by an expression. Use expressions only for values such as the search text, a key, the limit or a filter value.`,
		);
	const fromAi = refused(
		'The parameter "entitySet" must be set in the node, not by the AI. Use $fromAI() only for values such as the search text, a key, the limit or a filter value.',
	);
	for (const hidden of [
		"={{ $fromAI/**/('set') }}",
		"={{ $fromAI.call(null, 'set') }}",
		"={{ this['$fromAI']('set') }}",
	]) {
		assert.throws(() => check({ ...GET_MANY, entitySet: hidden }), fromAi, hidden);
	}
	for (const indirect of [
		"={{ this['$from' + 'AI']('set') }}",
		'={{ $parameter.searchText }}',
		"={{ $node['1C'].parameter.searchText }}",
		"={{ $evaluateExpression('{{ $fro' + 'mAI(\"set\") }}') }}",
		"={{ $('When chat message received').first().json.chatInput }}",
		'={{ $tool.parameters.set }}',
		'=Catalog_Контрагенты',
	]) {
		assert.throws(() => check({ ...GET_MANY, entitySet: indirect }), typed('entitySet'), indirect);
	}
	const reference = '={{ $parameter.searchText }}';
	assert.throws(() => check({ ...GET_MANY, fields: ['Code', reference] }), typed('fields'));
	assert.throws(() => check(filterRow({ field: reference })), typed('filters'));
	assert.throws(() => check(filterRow({ operator: reference })), typed('filters'));
	assert.throws(
		() => check({ ...GET_MANY, orderBy: { rules: [{ field: reference, direction: 'asc' }] } }),
		typed('orderBy'),
	);
	assert.doesNotThrow(() => check(filterRow({ value: reference })));
	assert.doesNotThrow(() =>
		check({
			...SEARCH,
			searchText: "={{ $('When chat message received').first().json.chatInput }}",
			limit: '={{ 5 }}',
		}),
	);
});

test('$fromAI in a value parameter is allowed', () => {
	assert.doesNotThrow(() =>
		check({
			...SEARCH,
			searchFields: ['Description'],
			searchText: "={{ $fromAI('query', 'What the customer looks for', 'string') }}",
			limit: "={{ $fromAI('limit', '', 'number') }}",
		}),
	);
	assert.doesNotThrow(() =>
		check({
			resource: 'record',
			operation: 'get',
			entitySet: 'Catalog_X',
			key: "={{ $fromAI('key') }}",
		}),
	);
	assert.doesNotThrow(() =>
		check({
			resource: 'register',
			operation: 'balance',
			register: 'AccumulationRegister_ТоварыНаСкладах',
			fields: ['ВНаличииBalance'],
			period: "={{ $fromAI('period') }}",
		}),
	);
	assert.doesNotThrow(() =>
		check({
			resource: 'product',
			operation: 'checkAvailability',
			searchText: "={{ $fromAI('product') }}",
			limit: "={{ $fromAI('limit', '', 'number') }}",
		}),
	);
});

test('an expression reading $json or $input is refused in any parameter', () => {
	const cases: IDataObject[] = [
		{ ...SEARCH, searchText: '={{ $json.chatInput }}' },
		{ ...SEARCH, searchText: '={{ $input.first().json.chatInput }}' },
		{
			resource: 'record',
			operation: 'get',
			entitySet: 'Catalog_X',
			key: '={{ $json["customer"] }}',
		},
		filterRow({ value: '={{ $json.code }}' }),
	];
	for (const parameters of cases) {
		assert.throws(() => check(parameters), refused(INPUT_ITEM_MESSAGE));
	}
	assert.doesNotThrow(() =>
		check({
			resource: 'record',
			operation: 'get',
			entitySet: 'Catalog_X',
			key: "={{ $('Chat Trigger').first().json.customerKey }}",
		}),
	);
	assert.doesNotThrow(() => check({ ...SEARCH, searchText: 'not an expression: $json' }));
});

test('the n8n aliases of $json and $input are refused too', () => {
	for (const expression of [
		'={{ $data.customer }}',
		'={{ $item.customer }}',
		'={{ $items()[0].json.customer }}',
		'={{ $thisItem.json.customer }}',
	]) {
		assert.throws(() => check({ ...SEARCH, searchText: expression }), refused(INPUT_ITEM_MESSAGE));
	}
	assert.doesNotThrow(() => check({ ...SEARCH, searchText: '={{ "item " + $itemIndex }}' }));
});

test('a name that looks like personal data or cost is refused in every structural parameter', () => {
	const named = (parameter: string, name: string) =>
		refused(
			`In AI tool mode the parameter "${parameter}" may not name "${name}": it looks like personal data or cost. Remove it. For such data, call a sub-workflow with a 1C node (Call n8n Workflow Tool): there the node runs in normal mode, and you decide what the agent gets.`,
		);
	for (const name of [
		'Телефон',
		'НомерТелефона',
		'АдресЭП',
		'ЭлектроннаяПочта',
		'Email',
		'EMail',
		'ЮридическийАдрес',
		'Паспорт',
		'ДокументУдостоверяющийЛичность',
		'ДатаРождения',
		'СтраховойНомерПФР',
		'ИНН',
		'ИННФизЛица',
		'IDNP',
		'CodFiscal',
		'ФискальныйКод',
		'ОсновнойБанковскийСчет_Key',
		'IBAN',
		'КонтактнаяИнформация',
		'Себестоимость',
		'СебестоимостьBalance',
		'Наценка',
		'ЗакупочнаяЦена',
		'Telefon',
		'Adresa',
		'DataNasterii',
		'ContBancar',
		'PhoneNumber',
		'DateOfBirth',
		'Cost',
		'Фамилия',
		'Отчество',
		'ЦенаПоставщика',
		'DataNașterii',
		'Pașaport',
		'PrețAchiziție',
		'PrețFurnizor',
		'SupplierPrice',
		'Оклад',
		'СуммаЗарплаты',
		'Salariu',
		'WageRate',
		'НачисленияЗаработнойПлаты',
		'PayRate',
		'Staff',
		'Сотрудник_Key',
		'Employee',
		'Angajat',
		'Пароль',
		'Catalog_Пароли',
		'PasswordHash',
		'ApiToken',
		'СекретныйКлюч',
	]) {
		assert.throws(
			() => check({ ...GET_MANY, fields: ['Description', name] }),
			named('fields', name),
			name,
		);
	}
	const section = 'КонтактнаяИнформация';
	assert.throws(
		() => check({ ...GET_MANY, tabularSections: [section] }),
		named('tabularSections', section),
	);
	assert.throws(
		() => check({ ...SEARCH, searchFields: ['Description', 'НомерТелефона'] }),
		named('searchFields', 'НомерТелефона'),
	);
	assert.throws(() => check(filterRow({ field: 'АдресЭП' })), named('filters', 'АдресЭП'));
	for (const entitySet of ['Catalog_ФизическиеЛица', 'Document_ПриобретениеТоваровУслуг']) {
		assert.throws(() => check({ ...GET_MANY, entitySet }), named('entitySet', entitySet));
	}
	const prices = 'InformationRegister_ЦеныНоменклатурыПоставщиков';
	assert.throws(
		() => check({ resource: 'product', operation: 'checkAvailability', priceRegister: prices }),
		named('priceRegister', prices),
	);
	// A raw filter gets its own refusal later, which does not show its text to the agent.
	assert.doesNotThrow(() => check({ ...GET_MANY, rawFilter: "Телефон eq '+37369000000'" }));
	const register = 'InformationRegister_КонтактнаяИнформация';
	assert.throws(
		() => check({ resource: 'register', operation: 'sliceLast', register, fields: ['Вид'] }),
		named('register', register),
	);
	assert.throws(
		() =>
			check({ resource: 'product', operation: 'checkAvailability', priceField: 'Себестоимость' }),
		named('priceField', 'Себестоимость'),
	);

	const ordinary = [
		'Наименование',
		'НаименованиеПолное',
		'Артикул',
		'Код',
		'Цена',
		'Количество',
		'Склад',
		'ЕдиницаИзмерения',
		'Описание',
		'ВидНоменклатуры',
		'Комментарий',
		'Description',
		'Code',
		'Price',
		'Stock',
		'Ref_Key',
		'Number',
		'Контрагент_Key',
		'Contract',
		'ВидЦены',
		'ВНаличииBalance',
		'СтраховойЗапас',
		'ФискальныйРегистратор',
		'BonFiscal',
		'DataVersion',
		'DeletionMark',
	];
	const rules = ordinary.map((field) => ({ field, direction: 'asc' }));
	assert.doesNotThrow(() =>
		check({ ...GET_MANY, fields: ordinary, tabularSections: ['Товары'], orderBy: { rules } }),
	);
	assert.doesNotThrow(() => check({ ...SEARCH, searchFields: ordinary }));
	assert.doesNotThrow(() => check(filterRow({ field: 'Контрагент_Key', value: 'Телефон' })));
});

test('only record reads, register reads and product availability are open to an AI agent', () => {
	const allowed = [
		['record', 'get'],
		['record', 'getMany'],
		['record', 'search'],
		['register', 'getRecords'],
		['register', 'sliceLast'],
		['register', 'sliceFirst'],
		['register', 'balance'],
		['register', 'turnovers'],
		['register', 'balanceAndTurnovers'],
		['product', 'checkAvailability'],
	];
	for (const [resource, operation] of allowed) {
		assert.doesNotThrow(() => assertToolAllowed(resource, operation));
	}
	const refusedOperations = [
		['record', 'create'],
		['record', 'update'],
		['record', 'setDeletionMark'],
		['record', 'post'],
		['record', 'unpost'],
		['metadata', 'listEntitySets'],
		['metadata', 'describeEntitySet'],
		['httpService', 'call'],
		['record', 'delete'],
	];
	for (const [resource, operation] of refusedOperations) {
		assert.throws(
			() => assertToolAllowed(resource, operation),
			refused('This operation is not available to an AI agent.'),
		);
	}
	assert.throws(() => check({ resource: 'record', operation: 'delete' }), refused());
});

test('the tool limit is capped at TOOL_MAX_LIMIT and defaults when unset', () => {
	for (const unset of [undefined, null, '', 0, -3, 'many', Number.NaN, Number.POSITIVE_INFINITY]) {
		assert.equal(toolLimit(unset), TOOL_DEFAULT_LIMIT);
	}
	assert.equal(toolLimit(7), 7);
	assert.equal(toolLimit('7'), 7);
	assert.equal(toolLimit(7.9), 7);
	assert.equal(toolLimit(5000), TOOL_MAX_LIMIT);
});

test('tool output over the size cap drops trailing rows and marks the last one', () => {
	// Each row serialises to exactly 1000 characters.
	const row = (id: number): INodeExecutionData => ({
		json: { id: String(id).padStart(3, '0'), text: 'x'.repeat(978) },
		pairedItem: { item: 0 },
	});
	assert.equal(JSON.stringify(row(1).json).length, 1000);
	const rows = Array.from({ length: 20 }, (_, i) => row(i));

	const capped = capToolOutput(rows);

	assert.equal(capped.length, 15);
	assert.ok(JSON.stringify(capped.map((item) => item.json)).length <= TOOL_MAX_OUTPUT_CHARS);
	assert.deepEqual(
		capped.map((item) => item.json.id),
		rows.slice(0, 15).map((item) => item.json.id),
	);
	assert.equal(capped[14].json.truncated, true);
	assert.deepEqual(capped[14].pairedItem, { item: 0 });
	assert.equal(
		capped.slice(0, 14).some((item) => 'truncated' in item.json),
		false,
	);
	const small = rows.slice(0, 3);
	assert.equal(capToolOutput(small), small);
});

test('a first row over the size cap is a RESPONSE_TOO_LARGE error, not an empty success', () => {
	const huge = { json: { text: 'x'.repeat(TOOL_MAX_OUTPUT_CHARS) }, pairedItem: { item: 0 } };
	const next = { json: { a: 1 }, pairedItem: { item: 0 } };
	assert.deepEqual(capToolOutput([huge, next]), [
		{
			json: {
				error: 'RESPONSE_TOO_LARGE',
				message: 'The result is too large for an AI agent. Choose fewer fields.',
			},
			pairedItem: { item: 0 },
		},
	]);
});

test('a product result over the size cap drops trailing products and is marked truncated', () => {
	const items = Array.from({ length: 10 }, (_, i) => ({ id: String(i), name: 'n'.repeat(2000) }));
	const result = {
		query: 'masina',
		found: 10,
		more: false,
		items,
		currency: 'MDL',
		asOf: '2026-11-24T10:00:00.000Z',
	};

	const capped = capProductOutput(result);

	assert.equal(capped.truncated, true);
	assert.equal(capped.more, true);
	assert.equal(capped.found, 10);
	assert.equal((capped.items as IDataObject[]).length, 7);
	assert.ok(JSON.stringify([capped]).length <= TOOL_MAX_OUTPUT_CHARS);
	assert.deepEqual(capToolOutput([{ json: capped }]), [{ json: capped }]);
	const small = { ...result, items: items.slice(0, 2) };
	assert.equal(capProductOutput(small), small);
});

test('each stem refuses a name of its own, also after a digit or an acronym and in any case', () => {
	for (const name of [
		'Telephone',
		'Address',
		'ContactPerson',
		'Passport',
		'BuletinSerie',
		'СНИЛС',
		'CPAS',
		'BankAccount',
		'ДанныеФизическихЛиц',
		'PurchasePrice',
		'Маржа',
		'Margin',
		'Markup',
		'AdaosComercial',
		'InformationRegister_ЦеныНоменклатурыКонтрагентов',
		'Контакт2Телефон',
		'SMSPhone',
		'КодИнн',
	]) {
		assert.throws(
			() => check({ ...GET_MANY, fields: [name] }),
			new RegExp(`may not name "${name}"`),
			name,
		);
	}
	// A stem matches only where a word starts.
	assert.doesNotThrow(() => check({ ...GET_MANY, fields: ['HasMicrophone'] }));
});

test('a fiscal code is refused in either word order; a fiscal receipt or cash register is not', () => {
	for (const name of ['КодФискальный', 'КодФискальныйКлиента', 'CodulFiscal', 'FiscalCode']) {
		assert.throws(
			() => check({ ...GET_MANY, fields: ['Description', name] }),
			new RegExp(`may not name "${name}"`),
			name,
		);
	}
	const receipts = ['ФискальныйРегистратор', 'НомерФискальногоЧека', 'BonFiscal', 'FiscalReceipt'];
	assert.doesNotThrow(() => check({ ...GET_MANY, fields: receipts }));
});

test('a name of two words is refused also when it is written as one word', () => {
	for (const name of [
		'Lastname',
		'CLIENT_LASTNAME',
		'Middlename',
		'fiscalcode',
		'FISCALCODE',
		'Кодфискальный',
		'Codulfiscal',
		'CODFISCAL',
		'Bankaccount',
		'Физическиелица',
	]) {
		assert.throws(
			() => check({ ...GET_MANY, fields: [name] }),
			new RegExp(`may not name "${name}"`),
			name,
		);
	}
});

test('the English names for people, surnames, tax numbers and vendors are refused too', () => {
	for (const name of [
		'People',
		'Persons',
		'Surname',
		'LastName',
		'Patronymic',
		'MiddleName',
		'TIN',
		'CounterpartyTIN',
		'Vendor_Key',
		'VendorPrice',
	]) {
		assert.throws(
			() => check({ ...GET_MANY, fields: [name] }),
			new RegExp(`may not name "${name}"`),
			name,
		);
	}
	assert.throws(
		() => check({ ...GET_MANY, entitySet: 'Catalog_Individuals' }),
		/may not name "Catalog_Individuals"/,
	);
	// The names of 1C's English example base, and words that only start like a stem.
	const ordinary = ['Products', 'Manufacturer_Key', 'Warehouse_Key', 'Quantity', 'Kind'];
	const alike = ['IndividualDiscount', 'PersonalPrice', 'Continent', 'Vending'];
	assert.doesNotThrow(() => check({ ...GET_MANY, fields: [...ordinary, ...alike] }));
});

test('in version 3 only the value of a picker, a mapper or a row counts, not the titles beside it', () => {
	const picked = (value: string, title = 'Телефон') => ({
		__rl: true,
		mode: 'list',
		value,
		cachedResultName: title,
	});
	const form = (parameters: IDataObject, key = 'record.getMany') => {
		const node = createExecuteContext({ nodeType: 'oneCTool', parameters }).getNode();
		assertToolForm(node, key);
	};
	const row = (field: string, value = '1') => ({
		conditions: [{ field: picked(field), operator: 'eq', value }],
	});
	const object = picked('Catalog_Номенклатура');
	const ai = "={{ $fromAI('value') }}";
	assert.doesNotThrow(() =>
		form({ object, filters: row('Артикул', ai), limit: ai, toolDescription: 'Finds a Contact' }),
	);
	assert.doesNotThrow(() => form({ object, record: { ...picked(ai), mode: 'key' } }, 'record.get'));
	for (const [parameters, message] of [
		[{ object: picked(ai) }, /"object" must be set in the node, not by the AI/],
		[{ object: picked('=Catalog_Склады') }, /"object" must be typed in the node/],
		[{ object: picked('Catalog_ФизическиеЛица') }, /may not name "Catalog_ФизическиеЛица"/],
		[{ object, filters: row('Контрагент.ИНН') }, /"filters" may not name "Контрагент\.ИНН"/],
		[{ object, filters: row(ai) }, /"filters" must be set in the node, not by the AI/],
		[{ object, options: { fields: ['Телефон'] } }, /"fields" may not name "Телефон"/],
		[{ object, options: ai }, /This operation is not available to an AI agent\.$/],
		[{ object, searchText: '={{ $json.text }}' }, /not \$json\.$/],
	] as Array<[IDataObject, RegExp]>) {
		assert.throws(() => form(parameters), message);
	}
	const prices = JSON.stringify({ set: 'InformationRegister_Цены', price: 'Себестоимость' });
	const settings = { mappingMode: 'defineBelow', value: { prices }, schema: [{ id: 'Телефон' }] };
	assert.throws(() => form({ settings }, 'product.getMany'), /may not name "Себестоимость"/);
	assert.throws(() => form({}, 'record.create'), refused());
});
