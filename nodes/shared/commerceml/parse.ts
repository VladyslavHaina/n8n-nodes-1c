import { CML_MAX_DESCRIPTION, CML_MAX_ITEMS } from '../constants';
import { oneCError } from '../odata/errors';
import type { CmlItem, CmlKind, CmlResult, OfferItem, ProductItem, XmlElement } from '../types';
import { parseXml } from '../xml/reader';

export type { CmlItem } from '../types';

export interface CmlParseResult extends CmlResult {
	/** Документ elements under the root (orders), counted but not emitted as items. */
	documentCount: number;
}

type Base = Pick<CmlItem, 'fileName' | 'generatedAt' | 'isFullExport'>;
type Add = (item: CmlItem) => void;
type Reader = (el: XmlElement, base: Base, add: Add) => void;

interface FileFacts {
	kind?: CmlKind;
	hasClassifier: boolean;
	changesOnly: boolean | null;
	documentCount: number;
}

const ROOT = 'КоммерческаяИнформация';
const FLAG = 'СодержитТолькоИзменения';
const FLAG_SECTIONS = new Set(['Каталог', 'ПакетПредложений', 'ИзмененияПакетаПредложений']);
const KIND_BY_SECTION = new Map<string, CmlKind>([
	['Каталог', 'catalog'],
	['ПакетПредложений', 'offers'],
	['ИзмененияПакетаПредложений', 'offerChanges'],
	['Документ', 'documents'],
]);
const DECIMAL = /^[+-]?\d+(?:[.,]\d+)?$/;

function clean(text: string): string {
	return text.replace(/\p{Cc}/gu, '').trim();
}

function attr(attrs: Record<string, string>, name: string): string | null {
	const value = attrs[name] as string | undefined;
	return value === undefined ? null : clean(value) || null;
}

function childrenNamed(el: XmlElement, name: string): XmlElement[] {
	return el.children.filter((child) => child.name === name);
}

function grandchildren(el: XmlElement, list: string, name: string): XmlElement[] {
	return childrenNamed(el, list).flatMap((child) => childrenNamed(child, name));
}

function firstChild(el: XmlElement, name: string): XmlElement | undefined {
	return el.children.find((child) => child.name === name);
}

function childText(el: XmlElement, name: string): string | null {
	const child = firstChild(el, name);
	return child ? clean(child.text) || null : null;
}

function textsOf(elements: XmlElement[]): string[] {
	return elements.map((el) => clean(el.text)).filter((text) => text !== '');
}

function toNumber(text: string | null): number | null {
	return text !== null && DECIMAL.test(text) ? Number(text.replace(',', '.')) : null;
}

function toBoolean(text: string | null): boolean | null {
	const value = text?.toLowerCase();
	if (value === 'true' || value === '1') return true;
	if (value === 'false' || value === '0') return false;
	return null;
}

function splitId(id: string): [string, string | null] {
	const hash = id.indexOf('#');
	return hash === -1 ? [id, null] : [id.slice(0, hash), id.slice(hash + 1) || null];
}

function isDeleted(el: XmlElement): boolean {
	return (
		attr(el.attrs, 'Статус') === 'Удален' || toBoolean(childText(el, 'ПометкаУдаления')) === true
	);
}

function readDescription(el: XmlElement | undefined): string | null {
	if (!el) return null;
	// Line breaks and tabs are content in a description; removing them would glue words together.
	const text = el.text
		.replace(/\r\n?/g, '\n')
		.replace(/(?![\t\n])\p{Cc}/gu, '')
		.trim();
	return (
		text
			.slice(0, CML_MAX_DESCRIPTION)
			.replace(/[\uD800-\uDBFF]$/, '')
			.trimEnd() || null
	);
}

function readUnit(el: XmlElement | undefined): ProductItem['unit'] {
	if (!el) return null;
	const code = attr(el.attrs, 'Код');
	const name = attr(el.attrs, 'НаименованиеПолное');
	const short = clean(el.text) || attr(el.attrs, 'МеждународноеСокращение');
	return code || name || short ? { code, name, short } : null;
}

function readStock(offer: XmlElement): OfferItem['stock'] {
	const stock: OfferItem['stock'] = [];
	// <Склад ИдСклада КоличествоНаСкладе/> in offer packages, <Склады .../> in change packets.
	for (const child of offer.children) {
		if (child.name !== 'Склад' && child.name !== 'Склады') continue;
		const warehouseId = attr(child.attrs, 'ИдСклада');
		if (warehouseId) {
			stock.push({ warehouseId, quantity: toNumber(attr(child.attrs, 'КоличествоНаСкладе')) });
		}
	}
	// Bitrix rests.xml: <Остатки><Остаток><Склад><Ид/><Количество/></Склад></Остаток></Остатки>.
	for (const rest of grandchildren(offer, 'Остатки', 'Остаток')) {
		for (const warehouse of childrenNamed(rest, 'Склад')) {
			const warehouseId = childText(warehouse, 'Ид');
			if (warehouseId) {
				stock.push({ warehouseId, quantity: toNumber(childText(warehouse, 'Количество')) });
			}
		}
	}
	return stock;
}

function readGroup(el: XmlElement, parentId: string | null, base: Base, add: Add): void {
	const id = childText(el, 'Ид');
	if (id) add({ kind: 'group', id, name: childText(el, 'Наименование') ?? '', parentId, ...base });
	for (const child of grandchildren(el, 'Группы', 'Группа')) {
		readGroup(child, id ?? parentId, base, add);
	}
}

const readProperty: Reader = (el, base, add) => {
	const id = childText(el, 'Ид');
	if (!id) return;
	const valueType = childText(el, 'ТипЗначений');
	add({
		kind: 'property',
		id,
		name: childText(el, 'Наименование') ?? '',
		...(valueType === null ? {} : { valueType }),
		values: grandchildren(el, 'ВариантыЗначений', 'Справочник').flatMap((option) => {
			const valueId = childText(option, 'ИдЗначения');
			return valueId ? [{ id: valueId, value: childText(option, 'Значение') ?? '' }] : [];
		}),
		...base,
	});
};

const readProduct: Reader = (el, base, add) => {
	const id = childText(el, 'Ид');
	if (!id) return;
	const [productId, variantId] = splitId(id);
	add({
		kind: 'product',
		id,
		productId,
		variantId,
		sku: childText(el, 'Артикул'),
		name: childText(el, 'Наименование') ?? '',
		description: readDescription(firstChild(el, 'Описание')),
		unit: readUnit(firstChild(el, 'БазоваяЕдиница')),
		groupIds: textsOf(grandchildren(el, 'Группы', 'Ид')),
		barcode: childText(el, 'Штрихкод'),
		images: textsOf(childrenNamed(el, 'Картинка')),
		properties: grandchildren(el, 'ЗначенияСвойств', 'ЗначенияСвойства').flatMap((entry) => {
			const propertyId = childText(entry, 'Ид');
			const values = childrenNamed(entry, 'Значение').map((value) => clean(value.text));
			return propertyId ? values.map((value) => ({ id: propertyId, value })) : [];
		}),
		requisites: grandchildren(el, 'ЗначенияРеквизитов', 'ЗначениеРеквизита').flatMap((entry) => {
			const name = childText(entry, 'Наименование');
			const values = childrenNamed(entry, 'Значение').map((value) => clean(value.text));
			return name ? values.map((value) => ({ name, value })) : [];
		}),
		taxes: grandchildren(el, 'СтавкиНалогов', 'СтавкаНалога').flatMap((entry) => {
			const name = childText(entry, 'Наименование');
			return name ? [{ name, rate: childText(entry, 'Ставка') ?? '' }] : [];
		}),
		deleted: isDeleted(el),
		...base,
	});
};

const readPriceType: Reader = (el, base, add) => {
	const id = childText(el, 'Ид');
	if (!id) return;
	add({
		kind: 'priceType',
		id,
		name: childText(el, 'Наименование') ?? '',
		currency: childText(el, 'Валюта'),
		...base,
	});
};

const readWarehouse: Reader = (el, base, add) => {
	const id = childText(el, 'Ид');
	if (id) add({ kind: 'warehouse', id, name: childText(el, 'Наименование') ?? '', ...base });
};

const readOffer: Reader = (el, base, add) => {
	const fullId = childText(el, 'Ид');
	if (!fullId) return;
	const [productId, idVariant] = splitId(fullId);
	const characteristic = childText(el, 'ИдХарактеристики');
	// Change packets name the variant apart; joining it gives the id the same offer has in a full package.
	const id = idVariant === null && characteristic ? `${productId}#${characteristic}` : fullId;
	const sku = childText(el, 'Артикул');
	const name = childText(el, 'Наименование');
	add({
		kind: 'offer',
		id,
		productId,
		variantId: idVariant ?? characteristic,
		...(sku === null ? {} : { sku }),
		...(name === null ? {} : { name }),
		prices: grandchildren(el, 'Цены', 'Цена').flatMap((price) => {
			const priceTypeId = childText(price, 'ИдТипаЦены');
			if (!priceTypeId) return [];
			return [
				{
					priceTypeId,
					price: toNumber(childText(price, 'ЦенаЗаЕдиницу')),
					currency: childText(price, 'Валюта'),
					unit: childText(price, 'Единица'),
					coefficient: toNumber(childText(price, 'Коэффициент')),
				},
			];
		}),
		quantity: toNumber(childText(el, 'Количество')),
		stock: readStock(el),
		deleted: isDeleted(el),
		...base,
	});
};

// Keyed by section/list/item local names, so an order line (Документ/Товары/Товар) is never a product.
const READERS = new Map<string, Reader>([
	['Классификатор/Группы/Группа', (el, base, add) => readGroup(el, null, base, add)],
	['Классификатор/Свойства/Свойство', readProperty],
	['Классификатор/ТипыЦен/ТипЦены', readPriceType],
	['Классификатор/Склады/Склад', readWarehouse],
	['Каталог/Товары/Товар', readProduct],
	['ПакетПредложений/ТипыЦен/ТипЦены', readPriceType],
	['ПакетПредложений/Склады/Склад', readWarehouse],
	['ПакетПредложений/Предложения/Предложение', readOffer],
	['ИзмененияПакетаПредложений/Предложения/Предложение', readOffer],
]);

/**
 * Reads one CommerceML 2.x file (section 10.6) by local names, so any namespace works. Items without an Ид
 * are skipped. Throws XmlError for malformed or unsafe XML, and OneCError BAD_RESPONSE when the root is not
 * КоммерческаяИнформация or the file holds more than CML_MAX_ITEMS items.
 */
export function parseCommerceMl(xml: string, fileName: string): CmlParseResult {
	const items: CmlItem[] = [];
	const base: Base = { fileName, generatedAt: null, isFullExport: null };
	// An object, not lets: TypeScript would keep the initial values' types after the callbacks run.
	const file: FileFacts = {
		hasClassifier: false,
		changesOnly: null,
		documentCount: 0,
	};

	const add: Add = (item) => {
		if (items.length >= CML_MAX_ITEMS) {
			throw oneCError('BAD_RESPONSE', {
				message: `The CommerceML file has more than ${CML_MAX_ITEMS} items`,
			});
		}
		items.push(item);
	};

	parseXml(xml, {
		onOpen(name, attrs, path) {
			if (path.length === 1) {
				if (name !== ROOT) {
					throw oneCError('BAD_RESPONSE', { message: 'The file is not a CommerceML document' });
				}
				base.generatedAt = attr(attrs, 'ДатаФормирования');
			} else if (path.length === 2) {
				if (name === 'Классификатор') file.hasClassifier = true;
				if (name === 'Документ') file.documentCount++;
				file.kind = file.kind ?? KIND_BY_SECTION.get(name);
				if (file.changesOnly === null && FLAG_SECTIONS.has(name)) {
					file.changesOnly = toBoolean(attr(attrs, FLAG));
				}
			}
		},
		collect(name, ancestors) {
			if (ancestors.length === 3) return READERS.has(`${ancestors[1]}/${ancestors[2]}/${name}`);
			return ancestors.length === 2 && name === FLAG && FLAG_SECTIONS.has(ancestors[1]);
		},
		onElement(el, path) {
			if (path.length === 3) {
				// The child-element form of the flag; an attribute on the section wins.
				if (file.changesOnly === null) file.changesOnly = toBoolean(clean(el.text));
				return;
			}
			READERS.get(`${path[1]}/${path[2]}/${el.name}`)?.(el, base, add);
		},
	});

	const isFullExport = file.changesOnly === null ? null : !file.changesOnly;
	for (const item of items) item.isFullExport = isFullExport;
	return {
		kind: file.kind ?? (file.hasClassifier ? 'catalog' : 'unknown'),
		items,
		documentCount: file.documentCount,
	};
}
