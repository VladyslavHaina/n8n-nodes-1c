import type { INodeProperties } from 'n8n-workflow';
import { PRODUCT_MAX_LIMIT } from '../../shared/constants';
import { optional } from './shared';

const show = (extra: Record<string, string[]> = {}) => ({
	show: { resource: ['product'], operation: ['checkAvailability'], ...extra },
});
const ACCUMULATION = { stockSource: ['accumulation'] };
const ACCOUNTING = { stockSource: ['accounting'] };
const PRICES = { priceSource: ['sliceLast'] };

// Version 1 has every field on the form, in this order; version 2 keeps the ones each base needs and lists the rest.
export const productProperties: INodeProperties[] = [
	{
		displayName: 'Operation',
		name: 'operation',
		type: 'options',
		noDataExpression: true,
		displayOptions: { show: { resource: ['product'] } },
		options: [
			{
				name: 'Check Availability',
				value: 'checkAvailability',
				description:
					'Find products by name, article or code and return their stock and price as of now. Now is the time in the 1C Time Zone of the credential.',
				action: 'Read stock and price of products',
			},
		],
		default: 'checkAvailability',
	},
	{
		displayName: 'Search Text',
		name: 'searchText',
		type: 'string',
		required: true,
		default: '',
		placeholder: 'e.g. masina de spalat Bosch',
		description:
			'Product name, article or code. Every word must appear in one of the search fields.',
		displayOptions: show(),
	},
	{
		displayName: 'Max Products',
		name: 'maxProducts',
		type: 'number',
		typeOptions: { minValue: 1, maxValue: PRODUCT_MAX_LIMIT },
		// Not named limit: n8n's linter wants a limit of 50, and a chat answer needs a few products (design 7.3).
		default: 5,
		description: 'Max number of products to return',
		displayOptions: show(),
	},
	{
		displayName: 'Stock Source',
		name: 'stockSource',
		type: 'options',
		options: [
			{
				name: 'Accounting Register',
				value: 'accounting',
				description: 'Balances of stock accounts, for accounting configurations',
			},
			{
				name: 'Accumulation Register',
				value: 'accumulation',
				description: 'Balance of a stock register, as in Trade Management',
			},
			{ name: 'None', value: 'none', description: 'Return prices only' },
		],
		default: 'accumulation',
		displayOptions: show(),
	},
	{
		displayName: 'Stock Register Name or ID',
		name: 'stockRegister',
		type: 'options',
		typeOptions: { loadOptionsMethod: 'getRegisterSets' },
		default: 'AccumulationRegister_ТоварыНаСкладах',
		description:
			'The accumulation register that holds the stock. Choose from the list, or specify an ID using an <a href="https://docs.n8n.io/code/expressions/">expression</a>.',
		displayOptions: show(ACCUMULATION),
	},
	{
		displayName: 'Accounting Register Name or ID',
		name: 'accountingRegister',
		type: 'options',
		typeOptions: { loadOptionsMethod: 'getRegisterSets' },
		default: 'AccountingRegister_Хозрасчетный',
		description:
			'The accounting register with the stock accounts. Choose from the list, or specify an ID using an <a href="https://docs.n8n.io/code/expressions/">expression</a>.',
		displayOptions: show(ACCOUNTING),
	},
	{
		displayName: 'Stock Accounts',
		name: 'stockAccounts',
		type: 'string',
		default: '211, 216, 217',
		description: 'Comma-separated account codes that hold stock. Subaccounts are included.',
		displayOptions: show(ACCOUNTING),
	},
	{
		displayName: 'Price Source',
		name: 'priceSource',
		type: 'options',
		options: [
			{
				name: 'Latest Price',
				value: 'sliceLast',
				description: 'The latest value of a price register',
			},
			{ name: 'None', value: 'none', description: 'Return stock only' },
		],
		default: 'sliceLast',
		displayOptions: show(),
	},
	{
		displayName: 'Price Register Name or ID',
		name: 'priceRegister',
		type: 'options',
		typeOptions: { loadOptionsMethod: 'getRegisterSets' },
		default: 'InformationRegister_ЦеныНоменклатуры',
		description:
			'The information register with the prices. Choose from the list, or specify an ID using an <a href="https://docs.n8n.io/code/expressions/">expression</a>.',
		displayOptions: show(PRICES),
	},
	{
		displayName: 'Price Type Name or ID',
		name: 'priceType',
		type: 'options',
		typeOptions: {
			loadOptionsMethod: 'getPriceTypes',
			loadOptionsDependsOn: ['priceRegister', 'priceTypeDimension', 'options.priceTypeDimension'],
		},
		default: '',
		description:
			'The price type to show, such as retail. Choose from the list, or specify an ID using an <a href="https://docs.n8n.io/code/expressions/">expression</a>.',
		displayOptions: show(PRICES),
	},
	...optional('product', [
		{
			displayName: 'Items Catalog Name or ID',
			name: 'itemsCatalog',
			type: 'options',
			typeOptions: { loadOptionsMethod: 'getObjectSets' },
			default: 'Catalog_Номенклатура',
			description:
				'The catalog of products. Choose from the list, or specify an ID using an <a href="https://docs.n8n.io/code/expressions/">expression</a>.',
			displayOptions: show(),
		},
		{
			displayName: 'Search Field Names or IDs',
			name: 'searchFields',
			type: 'multiOptions',
			typeOptions: {
				loadOptionsMethod: 'getStringFields',
				loadOptionsDependsOn: ['itemsCatalog', 'options.itemsCatalog'],
			},
			default: ['Description', 'Артикул', 'Code'],
			description:
				'Text fields to search; fields the catalog lacks are skipped. Choose from the list, or specify IDs using an <a href="https://docs.n8n.io/code/expressions/">expression</a>.',
			displayOptions: show(),
		},
		{
			displayName: 'Ignore Diacritics',
			name: 'ignoreDiacritics',
			type: 'boolean',
			default: true,
			description:
				'Whether masina also finds Mașină and Maşină, and мед also finds мёд (letters with or without marks)',
			displayOptions: show(),
		},
		{
			displayName: 'Stock Item Dimension',
			name: 'stockItemDimension',
			type: 'string',
			default: 'Номенклатура',
			description: 'The dimension of the stock register that holds the product',
			displayOptions: show(ACCUMULATION),
		},
		{
			displayName: 'Stock Warehouse Dimension',
			name: 'stockWarehouseDimension',
			type: 'string',
			default: 'Склад',
			description: 'The dimension that holds the warehouse. Leave empty if the register has none.',
			displayOptions: show(ACCUMULATION),
		},
		{
			displayName: 'Stock Quantity Field Name or ID',
			name: 'stockQuantityField',
			type: 'options',
			typeOptions: {
				loadOptionsMethod: 'getBalanceFields',
				loadOptionsDependsOn: ['stockRegister'],
			},
			default: 'ВНаличииBalance',
			description:
				'The balance field with the quantity. It sums all characteristics and series, and counts reserved stock unless Subtract Fields take it off. Choose from the list, or specify an ID using an <a href="https://docs.n8n.io/code/expressions/">expression</a>.',
			displayOptions: show(ACCUMULATION),
		},
		{
			displayName: 'Subtract Field Names or IDs',
			name: 'stockSubtractFields',
			type: 'multiOptions',
			typeOptions: {
				loadOptionsMethod: 'getBalanceFields',
				loadOptionsDependsOn: ['stockRegister'],
			},
			default: [],
			description:
				'Balance fields taken off the quantity, such as reserved stock. Choose from the list, or specify IDs using an <a href="https://docs.n8n.io/code/expressions/">expression</a>.',
			displayOptions: show(ACCUMULATION),
		},
		{
			displayName: 'Warehouse Names or IDs',
			name: 'warehouses',
			type: 'multiOptions',
			typeOptions: {
				loadOptionsMethod: 'getWarehouses',
				loadOptionsDependsOn: [
					'stockRegister',
					'stockWarehouseDimension',
					'options.stockWarehouseDimension',
				],
			},
			default: [],
			description:
				'Warehouses whose stock counts. Empty counts all. Choose from the list, or specify IDs using an <a href="https://docs.n8n.io/code/expressions/">expression</a>.',
			displayOptions: show(ACCUMULATION),
		},
		{
			displayName: 'Item Type Field',
			name: 'stockItemTypeField',
			type: 'string',
			default: 'ТипНоменклатуры',
			description:
				'The text field of the items catalog with the item type. Services, works and sets (Услуга, Работа, Набор, Service) show as not tracked instead of out of stock. If the catalog has no such field, they show as out of stock and the result says so in _warnings. Leave empty to turn this off.',
			displayOptions: show(ACCUMULATION),
		},
		{
			displayName: 'Chart of Accounts Name or ID',
			name: 'chartOfAccounts',
			type: 'options',
			typeOptions: { loadOptionsMethod: 'getObjectSets' },
			default: 'ChartOfAccounts_Хозрасчетный',
			description:
				'The chart of accounts of that register. Choose from the list, or specify an ID using an <a href="https://docs.n8n.io/code/expressions/">expression</a>.',
			displayOptions: show(ACCOUNTING),
		},
		{
			displayName: 'Item Ext Dimension',
			name: 'itemExtDimension',
			type: 'options',
			options: [
				{ name: 'Ext Dimension 1', value: 1 },
				{ name: 'Ext Dimension 2', value: 2 },
				{ name: 'Ext Dimension 3', value: 3 },
			],
			default: 1,
			description: 'The subconto of the stock accounts that holds the product',
			displayOptions: show(ACCOUNTING),
		},
		{
			displayName: 'Accounting Quantity Field Name or ID',
			name: 'accountingQuantityField',
			type: 'options',
			typeOptions: {
				loadOptionsMethod: 'getAccountingBalanceFields',
				loadOptionsDependsOn: ['accountingRegister'],
			},
			default: 'КоличествоBalanceDr',
			description:
				'The balance field with the quantity. Choose from the list, or specify an ID using an <a href="https://docs.n8n.io/code/expressions/">expression</a>.',
			displayOptions: show(ACCOUNTING),
		},
		{
			displayName: 'Item Type Field',
			name: 'accountingItemTypeField',
			type: 'string',
			default: 'Услуга',
			description:
				'The yes/no field of the items catalog that marks a service. Services show as not tracked instead of out of stock. If the catalog has no such field, they show as out of stock and the result says so in _warnings. Leave empty to turn this off.',
			displayOptions: show(ACCOUNTING),
		},
		{
			displayName: 'Stock Display',
			name: 'stockDisplay',
			type: 'options',
			options: [
				{ name: 'In Stock or Out of Stock', value: 'yesNo' },
				{ name: 'Exact Quantity', value: 'exact' },
				{ name: 'In Stock, Low or Out of Stock', value: 'bands' },
			],
			default: 'yesNo',
			description: 'How much of the stock the answer shows',
			displayOptions: show({ stockSource: ['accumulation', 'accounting'] }),
		},
		{
			displayName: 'Low Stock Threshold',
			name: 'lowStockThreshold',
			type: 'number',
			typeOptions: { minValue: 0 },
			default: 5,
			description: 'A quantity above zero and up to this number shows as low',
			displayOptions: show({
				stockSource: ['accumulation', 'accounting'],
				stockDisplay: ['bands'],
			}),
		},
		{
			displayName: 'Price Item Dimension',
			name: 'priceItemDimension',
			type: 'string',
			default: 'Номенклатура',
			description: 'The dimension of the price register that holds the product',
			displayOptions: show(PRICES),
		},
		{
			displayName: 'Price Type Dimension',
			name: 'priceTypeDimension',
			type: 'string',
			default: 'ВидЦены',
			description:
				'The dimension that holds the price type (ВидЦен in UNF). Leave empty only for a register with one price per product.',
			displayOptions: show(PRICES),
		},
		{
			displayName: 'Price Field',
			name: 'priceField',
			type: 'string',
			default: 'Цена',
			description: 'The resource of the price register that holds the price',
			displayOptions: show(PRICES),
		},
		{
			displayName: 'Currency',
			name: 'currency',
			type: 'string',
			default: 'MDL',
			description: 'Currency shown with the prices',
			displayOptions: show(PRICES),
		},
		{
			displayName: 'Prices Include VAT',
			name: 'pricesIncludeVat',
			type: 'boolean',
			default: true,
			description: 'Whether the prices in 1C include VAT',
			displayOptions: show(PRICES),
		},
	]),
];
