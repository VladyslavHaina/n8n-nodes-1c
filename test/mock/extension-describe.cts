// What the extension 1.2.0 says about the objects of the simulator (GET describe): titles, kinds of links, rules. The
// fields come from the simulator's metadata, and OBJECTS adds what $metadata does not have.

import type { MockProperty, Row } from './odata-model.cjs';
import { MODEL } from './odata-model.cjs';

/** In 1C, but not published for OData, so $metadata lacks them. */
const UNPUBLISHED: Record<string, string> = {
	Document_СчетНаОплатуПокупателю: 'Счет на оплату покупателю',
	Catalog_ДоговорыКонтрагентов: 'Договоры контрагентов',
};

interface Extra extends Row {
	/** What is added to a field, by its name without _Key. */
	about?: Record<string, Row>;
}

export const CREDIT_DAYS = '87ae1167-00a8-11f2-9b19-0242ac1ff00a';
export const EMAIL = '24b248b4-008e-11f2-8fb4-4e4d135e1f8e';

const OBJECTS: Record<string, Extra> = {
	Catalog_Контрагенты: {
		title: 'Контрагенты',
		search: ['Description', 'Code', 'КодФискальный'],
		about: {
			Description: { title: 'Наименование', required: true },
			КодФискальный: { title: 'Фискальный код', hint: 'IDNO или IDNP' },
			НаименованиеПолное: { title: 'Полное наименование' },
		},
		added: [
			{
				key: CREDIT_DAYS,
				title: 'Credit days (Main)',
				in: 'AdditionalAttributes',
				by: 'Property',
				value: 'Value',
				types: ['number'],
			},
			{
				key: EMAIL,
				title: 'Email',
				in: 'ContactInformation',
				by: 'KindForList',
				value: 'Presentation',
				contact: true,
				types: ['text'],
			},
		],
	},
	Catalog_Номенклатура: {
		title: 'Номенклатура',
		search: ['Description', 'Code', 'Артикул'],
		about: {
			Code: { title: 'Код' },
			Description: { title: 'Наименование', required: true },
			ЕдиницаИзмерения: { title: 'Единица измерения', required: true },
			ВидНоменклатуры: {
				title: 'Вид номенклатуры',
				types: ['Enum_ТипыНоменклатуры'],
				values: [
					{ value: 'Товар', title: 'Товар' },
					{ value: 'Услуга', title: 'Услуга' },
					{ value: 'Работа', title: 'Работа' },
				],
			},
		},
	},
	Catalog_ХарактеристикиНоменклатуры: { title: 'Характеристики номенклатуры', off: true },
	// Not in the simulator: owners.test adds these two.
	Catalog_БанковскиеСчета: {
		title: 'Банковские счета',
		about: { Owner: { types: ['Catalog_Организации', 'Catalog_Контрагенты'] } },
	},
	Catalog_Варианты: {
		title: 'Варианты',
		about: { Owner: { types: ['Catalog_Номенклатура', 'Catalog_Категории'] } },
	},
	Document_ЗаказКлиента: {
		title: 'Заказ клиента',
		search: ['Number'],
		basedOn: ['Document_ЗаказКлиента', 'Catalog_Контрагенты'],
		about: {
			Number: { title: 'Номер' },
			Date: { title: 'Дата', required: true },
			Контрагент: { title: 'Клиент', required: true, hint: 'Кто заказал' },
			Склад: { title: 'Склад', off: true },
			СуммаДокумента: { title: 'Сумма документа' },
			ДокументОснование: { title: 'Основание', types: ['Document_ЗаказКлиента'] },
		},
		tables: { Товары: { title: 'Товары', required: true } },
	},
	// Not in the simulator: v3-gaps.test adds it.
	Document_Накладная: {
		title: 'Накладная',
		about: { Склад: { title: 'Склад', required: true } },
		tables: { Товары: { title: 'Товары', about: { Номенклатура: { required: true } } } },
	},
	InformationRegister_пр_Очередь_11_0: { title: 'Очередь', technical: true, readOnly: true },
};

const isRecords = (name: string) => /^(Catalog|Document|ChartOfAccounts)_/.test(name);
// 1C sets these itself, and the extension leaves them out.
const OWN =
	/^(Ref_Key|DataVersion|DeletionMark|Predefined.*|Posted|IsFolder|LineNumber|Active|Recorder|RecordSet|RecordType|.+_Type)$/;

function titleAndFlags(name: string): Row {
	const {
		title = UNPUBLISHED[name] ?? name.slice(name.indexOf('_') + 1),
		technical,
		off,
		readOnly,
	} = OBJECTS[name] ?? {};
	const isOpenRegister = MODEL.registers.get(name)?.records === name;
	return {
		name,
		title,
		...(isRecords(name) ? { create: true, update: true } : {}),
		...(isOpenRegister && !readOnly ? { update: true } : {}),
		...(technical ? { technical } : {}),
		...(off ? { off } : {}),
	};
}

export function describedObjects(): Row[] {
	const sets = [...MODEL.sets.values()].filter(
		({ name, kind }) => kind !== 'tabular' && !name.endsWith('_RecordType'),
	);
	return [...sets.map(({ name }) => name), ...Object.keys(UNPUBLISHED)].map(titleAndFlags);
}

function typeOf({ type, target, unlimited }: MockProperty): Row {
	if (target !== undefined) return { types: [target] };
	if (type === 'Edm.Boolean') return { types: ['boolean'] };
	if (type === 'Edm.DateTime') return { types: ['dateTime'] };
	if (type !== 'Edm.String') return { types: ['number'] };
	return { types: ['text'], length: unlimited ? 0 : 100 };
}

function fieldsOf(
	set: string,
	about: Record<string, Row> = {},
	more: (name: string) => Row = () => ({}),
) {
	return (MODEL.types.get(set)?.properties ?? [])
		.filter(({ name, type }) => !OWN.test(name) && !type.startsWith('Collection('))
		.map((property) => {
			const name = property.name.replace(/_Key$/, '');
			return { name, title: name, ...typeOf(property), ...more(property.name), ...about[name] };
		});
}

/** undefined for a name that 1C does not have. */
export function describedObject(name: string): Row | undefined {
	if (!MODEL.sets.has(name) && !(name in UNPUBLISHED)) return undefined;
	const { about, tables, readOnly: _, ...extra } = OBJECTS[name] ?? {};
	const register = MODEL.registers.get(name);
	const role = (field: string): Row => {
		if (register?.dimensions.includes(field)) return { role: 'dimension' };
		return register?.resources.includes(field) ? { role: 'resource' } : {};
	};
	const own = [...MODEL.sets.values()].filter(({ parent }) => parent === name);
	return {
		...titleAndFlags(name),
		...(name.startsWith('Document_') ? { post: true } : {}),
		fields: fieldsOf(register?.records ?? name, about, role),
		...(own.length > 0
			? {
					tables: own.map((set) => {
						const { about: columns, ...more } =
							(tables as Record<string, Row> | undefined)?.[String(set.table)] ?? {};
						return {
							name: set.table,
							title: set.table,
							...more,
							fields: fieldsOf(set.name, columns as Record<string, Row> | undefined),
						};
					}),
				}
			: {}),
		...extra,
	};
}

/** What POST publish answers. The first unknown name comes back instead, and then nothing is saved. */
export function publish(objects: string[], published: Set<string>, dryRun: boolean): Row | string {
	const unknown = objects.find((name) => describedObject(name) === undefined);
	if (unknown !== undefined) return unknown;
	// A link goes one step further: an invoice brings the contracts it points to.
	const [invoice, contracts] = Object.keys(UNPUBLISHED);
	const wanted = new Set(objects.includes(invoice) ? [...objects, contracts] : objects);
	const added = [...wanted].filter((name) => name in UNPUBLISHED && !published.has(name));
	const named = (names: string[]) =>
		names.map((name) => ({ name, title: titleAndFlags(name).title }));
	const publishedTotal = MODEL.sets.size + published.size + added.length;
	if (!dryRun) added.forEach((name) => published.add(name));
	return {
		saved: !dryRun,
		added: named(added),
		already: named([...wanted].filter((name) => !added.includes(name))),
		linkedNotPublished: [],
		publishedTotal,
	};
}
