import type { IDataObject, IExecuteFunctions, INode, INodeExecutionData } from 'n8n-workflow';
import { TOOL_DEFAULT_LIMIT, TOOL_MAX_LIMIT, TOOL_MAX_OUTPUT_CHARS } from './constants';
import { invalid, isRow, oneCError, toToolResult } from './odata/errors';

const RECORD = ['resource', 'operation', 'entitySet'];
const RECORD_READ = [...RECORD, 'fields', 'tabularSections'];
const ROW_QUERY = ['filters', 'combine', 'rawFilter', 'orderBy', 'returnAll'];
const REGISTER = ['resource', 'operation', 'register', 'fields'];
const REGISTER_TOTALS = [...REGISTER, 'conditions', 'dimensions', 'accountCodes'];

// Parameters the AI must never choose, per `${resource}.${operation}` (section 8.2).
export const STRUCTURAL: Record<string, string[]> = {
	'record.get': RECORD_READ,
	'record.getMany': [...RECORD_READ, ...ROW_QUERY, 'includeDeleted'],
	'record.search': [
		...RECORD_READ,
		'searchFields',
		'ignoreDiacritics',
		'includeFolders',
		'includeDeleted',
	],
	'register.getRecords': [...REGISTER, ...ROW_QUERY],
	'register.sliceLast': [...REGISTER, 'conditions'],
	'register.sliceFirst': [...REGISTER, 'conditions'],
	'register.balance': REGISTER_TOTALS,
	'register.turnovers': REGISTER_TOTALS,
	'register.balanceAndTurnovers': REGISTER_TOTALS,
	'product.checkAvailability': [
		'resource',
		'operation',
		'itemsCatalog',
		'searchFields',
		'ignoreDiacritics',
		'stockSource',
		'stockRegister',
		'stockItemDimension',
		'stockWarehouseDimension',
		'stockQuantityField',
		'stockSubtractFields',
		'stockItemTypeField',
		'warehouses',
		'accountingRegister',
		'chartOfAccounts',
		'stockAccounts',
		'itemExtDimension',
		'accountingQuantityField',
		'accountingItemTypeField',
		'priceSource',
		'priceRegister',
		'priceItemDimension',
		'priceTypeDimension',
		'priceType',
		'priceField',
		'currency',
		'pricesIncludeVat',
		'stockDisplay',
		'lowStockThreshold',
	],
	'query.run': ['resource', 'operation', 'queryText', 'queryParameters'],
	'report.run': [
		'resource',
		'operation',
		'report',
		'reportVariant',
		'reportFormat',
		'reportFilters',
		'reportParameters',
	],
};

export const TOOL_OPERATIONS = new Set([
	'record.get',
	'record.getMany',
	'record.search',
	'register.getRecords',
	'register.sliceLast',
	'register.sliceFirst',
	'register.balance',
	'register.turnovers',
	'register.balanceAndTurnovers',
	'product.checkAvailability',
	'query.run',
	'report.run',
]);

// The operations of version 3 that an AI agent may use.
const FORM_OPERATIONS = new Set([
	'product.getMany',
	'record.get',
	'record.getMany',
	'register.getRows',
	'report.run',
	'system.runQuery',
]);

// All an AI agent may fill in version 3, besides the values of rows. Every other field is typed in the node, so a field
// that is added later is closed.
const AI_VALUES = new Set([
	'record',
	'searchText',
	'limit',
	'period',
	'start',
	'end',
	// n8n's own fields of a tool.
	'descriptionType',
	'toolDescription',
]);

const ROW_PARAMETERS = new Set([
	'filters',
	'conditions',
	'queryParameters',
	'reportFilters',
	'reportParameters',
	'parameters',
]);

const FROM_AI = /\$fromai/i;

// n8n-workflow 2.48 resolves $data, $item, $items() and $thisItem to the same input item as $json and $input.
const INPUT_ITEM = /\$(?:json|input)|\$(?:data|items?|thisItem)\b/;

const INPUT_ITEM_MESSAGE =
	"In AI tool mode use $fromAI() for model input and $('<node>').first().json for values from the workflow, not $json.";

// Stems of names that hold personal data or cost; each matches only where a word starts, see words().
const PRIVATE = [
	'Телефон Telefon Telephone Phone Email Mail Почт Адрес Adres Address Контактн Contact',
	'Паспорт Pasaport Passport Buletin Личност Рождени Nasteri Birth СНИЛС ПФР CPAS',
	// Only the fiscal code, in both word orders: a fiscal receipt or cash register is ordinary shop data.
	'ИНН TIN IDNP ФискальныйКод КодФискальный CodFiscal CodulFiscal FiscalCode',
	'Банковск Bancar BankAccount IBAN',
	'ФизическиеЛица ФизическихЛиц ФизическоеЛицо ФизическогоЛица ФизЛиц Individuals People Persons',
	'Фамили Отчеств Surname LastName Patronymic MiddleName',
	'Себестоимост Наценк Закуп Achizit Purchase Марж Margin Markup Adaos Cost',
	'Поставщик Furnizor Supplier Vendor Приобретени ЦеныНоменклатурыКонтрагентов',
	'Зарплат Заработн Оклад Salar Salary Wage Payroll PayRate Сотрудник Employee Staff Angaja Парол Password Parol Токен Token Секрет Secret',
]
	.join(' ')
	.split(' ')
	// A stem of two words also counts written as one, such as Lastname or FISCALCODE.
	.flatMap((stem) => [words(stem), words(stem.toLowerCase())]);

const MARKER_CHARS = ',"truncated":true'.length;

export function isToolMode(fn: IExecuteFunctions): boolean {
	return fn.getNode().type.endsWith('Tool') || fn.isToolExecution?.() === true;
}

export function assertToolAllowed(resource: string, operation: string): void {
	if (!TOOL_OPERATIONS.has(`${resource}.${operation}`)) throw oneCError('TOOL_REFUSED');
}

export function assertNoAiStructure(node: INode, resource: string, operation: string): void {
	const structural = STRUCTURAL[`${resource}.${operation}`];
	if (structural === undefined) throw oneCError('TOOL_REFUSED');
	const { parameters } = node;
	const inOptions = optionsOf(node);
	// Everything in the Options list of version 2 is structure, whether it is named above or not.
	for (const name of new Set([...structural, ...Object.keys(inOptions)])) {
		assertTyped(name, inOptions[name] ?? parameters[name]);
	}
	assertNoInputItem(node);
}

/** The same for version 3, by the list of what is open instead of what is closed. */
export function assertToolForm(node: INode, key: string): void {
	if (!FORM_OPERATIONS.has(key)) throw oneCError('TOOL_REFUSED');
	const form: Record<string, unknown> = { ...node.parameters, options: undefined };
	for (const [name, value] of [...Object.entries(form), ...Object.entries(optionsOf(node))]) {
		if (!AI_VALUES.has(name)) assertTyped(name, value);
	}
	assertNoInputItem(node);
}

function optionsOf({ parameters: { options } }: INode): Record<string, unknown> {
	// n8n itself empties an Options list that is one expression; this does not rely on it.
	if (typeof options === 'string') throw oneCError('TOOL_REFUSED');
	return isRow(options) ? options : {};
}

/** Refuses a parameter that the AI or an expression fills, or that names personal data or cost. */
function assertTyped(name: string, value: unknown): void {
	const texts = strings(structuralPart(name, value));
	if (texts.some((text) => FROM_AI.test(text))) {
		throw oneCError('TOOL_REFUSED', {
			message: `The parameter "${name}" must be set in the node, not by the AI. Use $fromAI() only for values such as the search text, a key, the limit or a filter value.`,
		});
	}
	// $parameter, $evaluateExpression or another node's data can carry model or chat text past any pattern.
	if (texts.some((text) => text.startsWith('='))) {
		throw oneCError('TOOL_REFUSED', {
			message: `In AI tool mode the parameter "${name}" must be typed in the node, not built by an expression. Use expressions only for values such as the search text, a key, the limit or a filter value.`,
		});
	}
	// A raw filter is refused as a tool anyway, and this message would show the agent its values.
	const found =
		name === 'rawFilter' ? undefined : texts.flatMap((text) => namesIn(name, text)).find(isPrivate);
	if (found !== undefined) {
		throw oneCError('TOOL_REFUSED', {
			message: `In AI tool mode the parameter "${name}" may not name "${found}": it looks like personal data or cost. Remove it. For such data, call a sub-workflow with a 1C node (Call n8n Workflow Tool): there the node runs in normal mode, and you decide what the agent gets.`,
		});
	}
}

function assertNoInputItem(node: INode): void {
	if (strings(node.parameters).some((text) => text.startsWith('=') && INPUT_ITEM.test(text))) {
		throw oneCError('TOOL_REFUSED', { message: INPUT_ITEM_MESSAGE });
	}
}

// An unset limit is '', null or undefined, which Number() turns into 0 or NaN.
export function toolLimit(value: unknown): number {
	const limit = Number(value);
	return Number.isFinite(limit) && limit >= 1
		? Math.min(Math.floor(limit), TOOL_MAX_LIMIT)
		: TOOL_DEFAULT_LIMIT;
}

export function limitOf(toolMode: boolean, value: unknown, max: number): number {
	if (toolMode) return Math.min(toolLimit(value), max);
	const limit = Number(value);
	if (!Number.isInteger(limit) || limit < 1 || limit > max) {
		throw invalid(`Limit must be a whole number from 1 to ${max}.`);
	}
	return limit;
}

export function capToolOutput(items: INodeExecutionData[]): INodeExecutionData[] {
	// Each item adds its JSON and a comma or the closing bracket; the 1 is the opening bracket.
	const sizes = items.map((item) => JSON.stringify(item.json).length + 1);
	let total = sizes.reduce((sum, size) => sum + size, 1);
	if (total <= TOOL_MAX_OUTPUT_CHARS) return items;
	let kept = items.length;
	while (kept > 0 && total + MARKER_CHARS > TOOL_MAX_OUTPUT_CHARS) {
		kept--;
		total -= sizes[kept];
	}
	if (kept === 0) {
		const error = oneCError('RESPONSE_TOO_LARGE', {
			message: 'The result is too large for an AI agent. Choose fewer fields.',
		});
		return [{ ...items[0], json: toToolResult(error) }];
	}
	const last = items[kept - 1];
	return [...items.slice(0, kept - 1), { ...last, json: { ...last.json, truncated: true } }];
}

// The product result is one item: its trailing products are dropped instead, measured as capToolOutput does.
export function capProductOutput(result: IDataObject & { items: IDataObject[] }): IDataObject {
	if (JSON.stringify([result]).length <= TOOL_MAX_OUTPUT_CHARS) return result;
	const capped = { ...result, items: [...result.items], more: true, truncated: true };
	while (capped.items.length > 0 && JSON.stringify([capped]).length > TOOL_MAX_OUTPUT_CHARS) {
		capped.items.pop();
	}
	return capped;
}

/** Whether a name looks like personal data or cost. */
export function isPrivate(name: string): boolean {
	return PRIVATE.some((stem) => words(name).includes(stem));
}

// A query or a product setting (JSON) holds many names, and a refusal must show the one it is about.
function namesIn(parameter: string, text: string): string[] {
	const many = parameter === 'queryText' || text.startsWith('{');
	return many ? text.split(/[^\p{L}\p{N}_]+/u) : [text];
}

// In filter and condition rows everything except `value` is structural.
function structuralPart(name: string, raw: unknown): unknown {
	if (!ROW_PARAMETERS.has(name) || !isRow(raw)) return raw;
	return Object.values(raw).map((rows) =>
		(Array.isArray(rows) ? rows : [rows]).map((row: unknown) =>
			isRow(row)
				? Object.entries(row)
						.filter(([key]) => key !== 'value')
						.map(([, value]) => value)
				: row,
		),
	);
}

function strings(value: unknown): string[] {
	if (typeof value === 'string') return [value];
	if (value === null || typeof value !== 'object') return [];
	// Of a picker or a form of fields only the value counts; the rest are titles that n8n keeps for the screen.
	if ('__rl' in value || 'mappingMode' in value)
		return strings((value as { value?: unknown }).value);
	return Object.values(value).flatMap(strings);
}

// 'НомерТелефона' becomes ' номер телефона' and 'IDNPКлиента' ' idnp клиента'.
function words(name: string): string {
	// Diacritics go first, so that DataNașterii matches Nasteri and a mark never splits a word.
	return (
		` ${name
			.normalize('NFD')
			.replace(/\p{M}/gu, '')
			// A query text holds many names, so everything between them counts as a space too.
			.replace(
				/[^\p{L}\p{N}]+|(?<=[\p{Ll}\d])(?=\p{Lu})|(?<=\p{Lu})(?=\p{Lu}\p{Ll})/gu,
				' ',
			)}`.toLowerCase()
	);
}
