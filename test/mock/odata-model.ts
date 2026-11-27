// Metadata model and seed data of the mock 1C base: Trade Management shapes (section 12), Moldovan data.

export type Row = Record<string, unknown>;

export interface MockProperty {
	name: string;
	type: string;
	nullable: boolean;
	/** The entity type a `<X>_Key` field refers to; it gives the navigation property `<X>`. */
	target?: string;
	/** A text of unlimited length: 1C cannot compare it or sort by it, and $metadata does not say so. */
	unlimited?: boolean;
	/** The decimal places 1C keeps: it rounds a longer number without an error, and $metadata does not say so. */
	scale?: number;
}

export interface MockType {
	name: string;
	keys: string[];
	properties: MockProperty[];
	openType: boolean;
	complex: boolean;
}

export interface MockFunction {
	name: string;
	/** The binding type, which is also the name of the set the function is called on. */
	binding: string;
	/** Element type of the returned collection; absent for actions. */
	returnType?: string;
	params: Array<{ name: string; type: string }>;
	sideEffecting: boolean;
}

export type SetKind =
	| 'catalog'
	| 'document'
	| 'chartOfAccounts'
	| 'tabular'
	| 'recordSet'
	| 'records';

export interface MockSet {
	name: string;
	kind: SetKind;
	/** Tabular sections: the parent set and its table property. */
	parent?: string;
	table?: string;
	/** recordSet and records: the register set. */
	register?: string;
}

export type RegisterKind = 'accumulation' | 'turnovers' | 'information' | 'accounting';

export interface MockRegister {
	set: string;
	kind: RegisterKind;
	/** The set that stores the records: `<set>_RecordType` when recorder-subordinate, else the set itself. */
	records: string;
	/** Record field names: `Номенклатура_Key`, `Штрихкод`. */
	dimensions: string[];
	resources: string[];
}

export interface MockModel {
	types: Map<string, MockType>;
	sets: Map<string, MockSet>;
	enums: Array<{ name: string; members: string[] }>;
	functions: MockFunction[];
	registers: Map<string, MockRegister>;
}

export const EMPTY_GUID = '00000000-0000-0000-0000-000000000000';
export const EMPTY_DATE = '0001-01-01T00:00:00';

/** [name, type]: an Edm type, 'composite' (`X` + `X_Type`), 'unlimited' text, 'number.N' (N decimal places), or the target type of a reference (`X_Key`). */
type Spec = [string, string];

const REFERENCE = /^(Catalog|Document|ChartOfAccounts)_/;
const STRING = 'Edm.String';
const GUID = 'Edm.Guid';
const DATE = 'Edm.DateTime';
const BOOL = 'Edm.Boolean';
const DOUBLE = 'Edm.Double';
const INT64 = 'Edm.Int64';
const PERIODS = ['Period', 'SecondPeriod', 'MinutePeriod', 'HourPeriod', 'DayPeriod', 'WeekPeriod']
	.concat(['TenDaysPeriod', 'MonthPeriod', 'QuarterPeriod', 'HalfYearPeriod', 'YearPeriod'])
	.map((name): Spec => [name, DATE]);

function properties(specs: Spec[]): MockProperty[] {
	const list: MockProperty[] = [];
	const typeFields: MockProperty[] = [];
	for (const [name, type] of specs) {
		if (REFERENCE.test(type)) {
			list.push({ name: `${name}_Key`, type: GUID, nullable: true, target: type });
		} else if (type === 'composite') {
			// Real metadata lists the `_Type` companions after all other fields.
			list.push({ name, type: STRING, nullable: true });
			typeFields.push({ name: `${name}_Type`, type: STRING, nullable: true });
		} else if (type === 'unlimited') {
			list.push({ name, type: STRING, nullable: true, unlimited: true });
		} else if (type.startsWith('number.')) {
			list.push({ name, type: DOUBLE, nullable: true, scale: Number(type.slice(7)) });
		} else {
			list.push({ name, type, nullable: true });
		}
	}
	return list.concat(typeFields);
}

function entity(name: string, keys: string[], specs: Spec[], openType = false): MockType {
	const props = properties(specs).map((p) =>
		keys.includes(p.name) ? { ...p, nullable: false } : p,
	);
	return { name, keys, properties: props, openType, complex: false };
}

function complex(name: string, props: MockProperty[]): MockType {
	const plain = props.map((p): MockProperty => {
		const prop = { name: p.name, type: p.type, nullable: true };
		return p.scale === undefined ? prop : { ...prop, scale: p.scale };
	});
	return { name, keys: [], properties: plain, openType: false, complex: true };
}

function fn(
	name: string,
	binding: string,
	params: string[],
	returnType?: string,
	sideEffecting = false,
): MockFunction {
	const types: Record<string, string> = {
		Period: DATE,
		StartPeriod: DATE,
		EndPeriod: DATE,
		PostingModeOperational: BOOL,
	};
	const list = params.map((p) => ({ name: p, type: types[p] ?? STRING }));
	return { name, binding, returnType, params: list, sideEffecting };
}

interface TableSpec {
	name: string;
	fields: Spec[];
}

interface RegisterSpec {
	set: string;
	kind: RegisterKind;
	periodic: boolean;
	subordinate: boolean;
	dimensions: Spec[];
	resources: Spec[];
}

const OBJECT: Spec[] = [
	['Ref_Key', GUID],
	['DataVersion', STRING],
	['DeletionMark', BOOL],
	['Predefined', BOOL],
	['PredefinedDataName', STRING],
];

// A catalog folder has a value in these standard attributes only.
const CATALOG_STANDARD = new Set(['Parent_Key', 'IsFolder', 'Code', 'Description']);
for (const [name] of OBJECT) CATALOG_STANDARD.add(name);

function catalogSpecs(name: string, hierarchical: boolean, fields: Spec[]): Spec[] {
	const tree: Spec[] = hierarchical
		? [
				['Parent', name],
				['IsFolder', BOOL],
			]
		: [];
	return [...OBJECT, ...tree, ['Code', STRING], ['Description', STRING], ...fields];
}

function buildModel(): MockModel {
	const types: MockType[] = [];
	const sets: MockSet[] = [];
	const functions: MockFunction[] = [];
	const registers: MockRegister[] = [];

	const addObject = (
		kind: SetKind,
		name: string,
		specs: Spec[],
		tables: TableSpec[] = [],
		open = false,
	) => {
		const tableSpecs = tables.map(
			(table): Spec => [table.name, `Collection(StandardODATA.${name}_${table.name}_RowType)`],
		);
		types.push(entity(name, ['Ref_Key'], [...specs, ...tableSpecs], open));
		sets.push({ name, kind });
		for (const table of tables) {
			const rowName = `${name}_${table.name}`;
			const row = entity(
				rowName,
				['Ref_Key', 'LineNumber'],
				[['Ref_Key', GUID], ['LineNumber', INT64], ...table.fields],
			);
			types.push(row, complex(`${rowName}_RowType`, row.properties));
			sets.push({ name: rowName, kind: 'tabular', parent: name, table: table.name });
		}
		if (kind === 'document') {
			functions.push(fn('Post', name, ['PostingModeOperational'], undefined, true));
			functions.push(fn('Unpost', name, ['PostingModeOperational'], undefined, true));
		}
	};

	const addRegister = (spec: RegisterSpec) => {
		const { set, kind } = spec;
		const dims = properties(spec.dimensions).filter((p) => !p.name.endsWith('_Type'));
		const resources = properties(spec.resources).map((p) => p.name);
		const head: Spec[] = spec.subordinate
			? [
					['Recorder', 'composite'],
					['Period', DATE],
					['LineNumber', INT64],
					['Active', BOOL],
				]
			: spec.periodic
				? [['Period', DATE]]
				: [];
		const recordType = kind === 'accumulation' ? [['RecordType', STRING] as Spec] : [];
		const recordSpecs = [...head, ...recordType, ...spec.dimensions, ...spec.resources];
		const records = spec.subordinate ? `${set}_RecordType` : set;
		const keyFields = [...(spec.periodic ? ['Period'] : []), ...dims.map((p) => p.name)];
		if (spec.subordinate) {
			const recorderKeys = ['Recorder', 'LineNumber', 'Recorder_Type'];
			const recordKeys = kind === 'information' ? keyFields : recorderKeys;
			const recordEntity = entity(records, recordKeys, recordSpecs, true);
			types.push(
				entity(
					set,
					['Recorder', 'Recorder_Type'],
					[
						['Recorder', STRING],
						['RecordSet', `Collection(StandardODATA.${set}_RowType)`],
						['Recorder_Type', STRING],
					],
					true,
				),
				recordEntity,
				complex(`${set}_RowType`, recordEntity.properties),
			);
			sets.push(
				{ name: set, kind: 'recordSet', register: set },
				{ name: records, kind: 'records', register: set },
			);
		} else {
			types.push(entity(set, keyFields, recordSpecs));
			sets.push({ name: set, kind: 'records', register: set });
		}
		const resultType = (suffix: string, outputs: Spec[], withPeriods: boolean) => {
			const recorder: Spec[] = withPeriods
				? [...PERIODS, ['Recorder', 'composite'], ['LineNumber', INT64]]
				: [];
			types.push(
				complex(`${set}_${suffix}`, properties([...spec.dimensions, ...recorder, ...outputs])),
			);
			return `${set}_${suffix}`;
		};
		const outputs = (suffixes: string[]) =>
			spec.resources.flatMap(([name, type]) =>
				suffixes.map((suffix): Spec => [name + suffix, type]),
			);
		const turnoverParams = ['Condition', 'Dimensions', 'EndPeriod', 'StartPeriod'];
		if (kind === 'accumulation') {
			functions.push(
				fn(
					'Balance',
					set,
					['Condition', 'Dimensions', 'Period'],
					resultType('Balance', outputs(['Balance']), false),
				),
				fn(
					'Turnovers',
					set,
					turnoverParams,
					resultType('Turnover', outputs(['Turnover', 'Receipt', 'Expense']), true),
				),
				fn(
					'BalanceAndTurnovers',
					set,
					turnoverParams,
					resultType(
						'BalanceAndTurnover',
						outputs(['OpeningBalance', 'Turnover', 'Receipt', 'Expense', 'ClosingBalance']),
						true,
					),
				),
			);
		} else if (kind === 'turnovers') {
			functions.push(
				fn('Turnovers', set, turnoverParams, resultType('Turnover', outputs(['Turnover']), true)),
			);
		} else if (kind === 'information') {
			// Real 1C declares the slices on every information register, and answers them only on a periodic one.
			functions.push(
				fn('SliceLast', records, ['Condition', 'Period'], records),
				fn('SliceFirst', records, ['Condition', 'Period'], records),
			);
		}
		registers.push({
			set,
			kind,
			records,
			dimensions: dims.map((p) => p.name),
			resources,
		});
	};

	addObject(
		'catalog',
		'Catalog_ЕдиницыИзмерения',
		catalogSpecs('Catalog_ЕдиницыИзмерения', false, []),
	);
	addObject(
		'catalog',
		'Catalog_Номенклатура',
		catalogSpecs('Catalog_Номенклатура', true, [
			['Артикул', STRING],
			['ЕдиницаИзмерения', 'Catalog_ЕдиницыИзмерения'],
			['ВидНоменклатуры', STRING],
			['Комментарий', STRING],
		]),
	);
	addObject(
		'catalog',
		'Catalog_ХарактеристикиНоменклатуры',
		catalogSpecs('Catalog_ХарактеристикиНоменклатуры', false, []),
	);
	addObject('catalog', 'Catalog_Склады', catalogSpecs('Catalog_Склады', false, []));
	addObject('catalog', 'Catalog_ВидыЦен', catalogSpecs('Catalog_ВидыЦен', false, []));
	addObject(
		'catalog',
		'Catalog_Валюты',
		catalogSpecs('Catalog_Валюты', false, [['НаименованиеПолное', STRING]]),
	);
	addObject(
		'catalog',
		'Catalog_Контрагенты',
		catalogSpecs('Catalog_Контрагенты', false, [
			['НаименованиеПолное', STRING],
			['КодФискальный', STRING],
		]),
	);
	addObject('chartOfAccounts', 'ChartOfAccounts_Хозрасчетный', [
		...OBJECT,
		['Parent', 'ChartOfAccounts_Хозрасчетный'],
		['Code', STRING],
		['Description', STRING],
		['Order', STRING],
		['Type', STRING],
		['OffBalance', BOOL],
	]);
	addObject(
		'document',
		'Document_ЗаказКлиента',
		[
			['Ref_Key', GUID],
			['DataVersion', STRING],
			['Number', STRING],
			['Date', DATE],
			['DeletionMark', BOOL],
			['Posted', BOOL],
			['Контрагент', 'Catalog_Контрагенты'],
			['Склад', 'Catalog_Склады'],
			['СуммаДокумента', 'number.2'],
			['Комментарий', 'unlimited'],
			['ДокументОснование', 'composite'],
		],
		[
			{
				name: 'Товары',
				fields: [
					['Номенклатура', 'Catalog_Номенклатура'],
					['Количество', 'number.3'],
					['Цена', 'number.2'],
					['Сумма', 'number.2'],
				],
			},
		],
		true,
	);

	addRegister({
		set: 'AccumulationRegister_ТоварыНаСкладах',
		kind: 'accumulation',
		periodic: true,
		subordinate: true,
		dimensions: [
			['Номенклатура', 'Catalog_Номенклатура'],
			['Склад', 'Catalog_Склады'],
		],
		resources: [['ВНаличии', DOUBLE]],
	});
	addRegister({
		set: 'AccumulationRegister_Продажи',
		kind: 'turnovers',
		periodic: true,
		subordinate: true,
		dimensions: [
			['Номенклатура', 'Catalog_Номенклатура'],
			['Контрагент', 'Catalog_Контрагенты'],
		],
		resources: [
			['Количество', DOUBLE],
			['Сумма', DOUBLE],
		],
	});
	addRegister({
		set: 'InformationRegister_ЦеныНоменклатуры',
		kind: 'information',
		periodic: true,
		subordinate: true,
		dimensions: [
			['Номенклатура', 'Catalog_Номенклатура'],
			['ВидЦены', 'Catalog_ВидыЦен'],
			['Характеристика', 'Catalog_ХарактеристикиНоменклатуры'],
		],
		resources: [['Цена', DOUBLE]],
	});
	addRegister({
		set: 'InformationRegister_Штрихкоды',
		kind: 'information',
		periodic: false,
		subordinate: false,
		dimensions: [['Штрихкод', STRING]],
		resources: [['Номенклатура', 'Catalog_Номенклатура']],
	});
	addRegister({
		set: 'InformationRegister_КурсыВалют',
		kind: 'information',
		periodic: true,
		subordinate: false,
		dimensions: [['Валюта', 'Catalog_Валюты']],
		resources: [
			['Курс', DOUBLE],
			['Кратность', INT64],
		],
	});
	addRegister({
		set: 'InformationRegister_пр_Очередь_11_0',
		kind: 'information',
		periodic: false,
		subordinate: false,
		dimensions: [['Идентификатор', STRING]],
		resources: [
			['Состояние', STRING],
			['Попытки', INT64],
		],
	});

	// The accounting register: Dr and Cr sides in its records, ExtDimension values in its Balance result.
	const accounting = 'AccountingRegister_Хозрасчетный';
	const accountingRecords = entity(
		`${accounting}_RecordType`,
		['Recorder', 'LineNumber', 'Recorder_Type'],
		[
			['Recorder', 'composite'],
			['Period', DATE],
			['LineNumber', INT64],
			['Active', BOOL],
			['AccountDr', 'ChartOfAccounts_Хозрасчетный'],
			['AccountCr', 'ChartOfAccounts_Хозрасчетный'],
			['ExtDimensionDr1', 'composite'],
			['ExtDimensionDr2', 'composite'],
			['ExtDimensionCr1', 'composite'],
			['ExtDimensionCr2', 'composite'],
			['Сумма', DOUBLE],
			['КоличествоDr', DOUBLE],
			['КоличествоCr', DOUBLE],
			['Содержание', STRING],
		],
		true,
	);
	types.push(
		entity(
			accounting,
			['Recorder', 'Recorder_Type'],
			[
				['Recorder', STRING],
				['RecordSet', `Collection(StandardODATA.${accounting}_RowType)`],
				['Recorder_Type', STRING],
			],
			true,
		),
		accountingRecords,
		complex(`${accounting}_RowType`, accountingRecords.properties),
		complex(
			`${accounting}_Balance`,
			properties([
				['Account', 'ChartOfAccounts_Хозрасчетный'],
				['ExtDimension1', 'composite'],
				['ExtDimension2', 'composite'],
				...['Сумма', 'Количество'].flatMap((r) =>
					['Balance', 'BalanceDr', 'BalanceCr'].map((s): Spec => [r + s, DOUBLE]),
				),
			]),
		),
		// The turnover table also names the corresponding account and its analytics, which are no dimensions.
		complex(
			`${accounting}_Turnover`,
			properties([
				...PERIODS,
				['Recorder', 'composite'],
				['LineNumber', INT64],
				['Account', 'ChartOfAccounts_Хозрасчетный'],
				['ExtDimension1', 'composite'],
				['ExtDimension2', 'composite'],
				['BalancedAccount', 'ChartOfAccounts_Хозрасчетный'],
				['BalancedExtDimension1', 'composite'],
				['BalancedExtDimension2', 'composite'],
				...['Сумма', 'Количество'].flatMap((r) =>
					['Turnover', 'TurnoverDr', 'TurnoverCr'].map((s): Spec => [r + s, DOUBLE]),
				),
			]),
		),
	);
	sets.push(
		{ name: accounting, kind: 'recordSet', register: accounting },
		{ name: `${accounting}_RecordType`, kind: 'records', register: accounting },
	);
	const turnoverArgs = ['Condition', 'Dimensions', 'EndPeriod', 'ExtraDimensions', 'StartPeriod'];
	functions.push(
		fn(
			'Balance',
			accounting,
			['AccountCondition', 'Condition', 'Dimensions', 'ExtraDimensions', 'Period'],
			`${accounting}_Balance`,
		),
		fn(
			'Turnovers',
			accounting,
			['AccountCondition', 'BalancedAccountCondition', 'BalancedExtraDimensions', ...turnoverArgs],
			`${accounting}_Turnover`,
		),
	);
	registers.push({
		set: accounting,
		kind: 'accounting',
		records: `${accounting}_RecordType`,
		dimensions: [],
		resources: ['Сумма', 'Количество'],
	});

	return {
		types: new Map(types.map((t) => [t.name, t])),
		sets: new Map(sets.map((s) => [s.name, s])),
		enums: [
			{ name: 'ТипыНоменклатуры', members: ['Товар', 'Услуга', 'Работа'] },
			{ name: 'AccumulationRecordType', members: ['Receipt', 'Expense'] },
			{ name: 'AccountType', members: ['Active', 'Passive', 'ActivePassive'] },
			// Real 1C publishes this platform enum twice.
			{ name: 'AllowedLength', members: ['Fixed', 'Variable'] },
			{ name: 'AllowedLength', members: ['Fixed', 'Variable'] },
		],
		functions,
		registers: new Map(registers.map((r) => [r.set, r])),
	};
}

export const MODEL: MockModel = buildModel();

/** The second publication: OData is on but publishes no objects. */
export const EMPTY_MODEL: MockModel = {
	types: new Map(),
	sets: new Map(),
	enums: [],
	functions: [],
	registers: new Map(),
};

function defaultValue(prop: MockProperty, siblings: MockProperty[]): unknown {
	if (prop.type.startsWith('Collection(')) return [];
	if (prop.type === GUID) return EMPTY_GUID;
	if (prop.type === DATE) return EMPTY_DATE;
	if (prop.type === BOOL) return false;
	if (prop.type === STRING) {
		const composite =
			prop.name.endsWith('_Type') && siblings.some((p) => `${p.name}_Type` === prop.name);
		return composite ? 'StandardODATA.Undefined' : '';
	}
	return 0;
}

export function rowTypeOf(prop: MockProperty): string | undefined {
	return /^Collection\(StandardODATA\.(.+)\)$/.exec(prop.type)?.[1];
}

/** Fills every property the partial row lacks with the 1C empty value of its type, tables included. */
export function completeRow(model: MockModel, typeName: string, partial: Row): Row {
	const type = model.types.get(typeName);
	if (!type) throw new Error(`Unknown type ${typeName}`);
	const row: Row = {};
	for (const prop of type.properties) {
		const value = partial[prop.name];
		const rowType = rowTypeOf(prop);
		if (rowType && Array.isArray(value)) {
			row[prop.name] = value.map((line: Row, i) =>
				completeRow(model, rowType, {
					...line,
					Ref_Key: partial.Ref_Key,
					LineNumber: line.LineNumber ?? i + 1,
				}),
			);
		} else if (partial.IsFolder === true && !CATALOG_STANDARD.has(prop.name)) {
			// A folder has no value in the attributes that only items have.
			row[prop.name] = null;
		} else {
			row[prop.name] = value ?? defaultValue(prop, type.properties);
		}
	}
	return row;
}

const g = (n: number): string => `${n.toString(16).padStart(8, '0')}-1c4a-11ef-80c4-00155d0a0b00`;

/** Fixed keys of the seed data, for tests. */
export const IDS = {
	unitPiece: g(0x101),
	unitKg: g(0x102),
	folderPhones: g(0x201),
	folderAppliances: g(0x202),
	folderClothes: g(0x203),
	samsung: g(0x301),
	xiaomi: g(0x302),
	bosch: g(0x303),
	singer: g(0x304),
	adidas: g(0x305),
	winterBoots: g(0x306),
	oneill: g(0x307),
	lgTv: g(0x308),
	kettle: g(0x309),
	tshirt: g(0x30a),
	delivery: g(0x30b),
	sizeM: g(0x401),
	sizeXL: g(0x402),
	warehouseCentral: g(0x501),
	warehouseBalti: g(0x502),
	priceRetail: g(0x601),
	priceWholesale: g(0x602),
	mdl: g(0x701),
	eur: g(0x702),
	usd: g(0x703),
	alfaTrade: g(0x801),
	popescu: g(0x802),
	stefan: g(0x803),
	veter: g(0x804),
	orderDraft: g(0x901),
	orderPosted: g(0x902),
	orderMarked: g(0x903),
	receiptDoc: g(0xa01),
	saleDoc: g(0xa02),
	octoberSaleDoc: g(0xa03),
	oldPriceDoc: g(0xa04),
	priceDoc: g(0xa05),
	openingDoc: g(0xa06),
	accounts: {
		'211': g(0xb01),
		'2111': g(0xb02),
		'2112': g(0xb03),
		'2113': g(0xb04),
		'2114': g(0xb05),
		'2115': g(0xb06),
		'2116': g(0xb07),
		'2117': g(0xb08),
		'2118': g(0xb09),
		'2119': g(0xb0a),
		'216': g(0xb0b),
		'217': g(0xb0c),
		'2171': g(0xb0d),
		'2172': g(0xb0e),
		'221': g(0xb0f),
	} as Record<string, string>,
};

const ITEM = 'StandardODATA.Catalog_Номенклатура';
const WAREHOUSE = 'StandardODATA.Catalog_Склады';

function item(
	key: string,
	code: string,
	description: string,
	article: string,
	parent: string,
	extra: Row = {},
): Row {
	const base = {
		Ref_Key: key,
		Code: code,
		Description: description,
		Артикул: article,
		Parent_Key: parent || undefined,
	};
	return { ...base, ЕдиницаИзмерения_Key: IDS.unitPiece, ВидНоменклатуры: 'Товар', ...extra };
}

function folder(key: string, code: string, description: string): Row {
	return { Ref_Key: key, Code: code, Description: description, IsFolder: true };
}

function stock(
	line: number,
	type: 'Receipt' | 'Expense',
	itemKey: string,
	warehouse: string,
	quantity: number,
): Row {
	return {
		LineNumber: line,
		RecordType: type,
		Номенклатура_Key: itemKey,
		Склад_Key: warehouse,
		ВНаличии: quantity,
	};
}

function price(
	line: number,
	itemKey: string,
	priceType: string,
	value: number,
	characteristic = '',
): Row {
	return {
		LineNumber: line,
		Номенклатура_Key: itemKey,
		ВидЦены_Key: priceType,
		Характеристика_Key: characteristic || undefined,
		Цена: value,
	};
}

function recorded(recorder: string, type: string, period: string, rows: Row[]): Row[] {
	return rows.map((row) => ({
		Recorder: recorder,
		Recorder_Type: `StandardODATA.${type}`,
		Period: period,
		Active: true,
		...row,
	}));
}

function entry(
	line: number,
	side: 'Dr' | 'Cr',
	account: string,
	itemKey: string,
	warehouse: string,
	quantity: number,
	amount: number,
): Row {
	return {
		LineNumber: line,
		[`Account${side}_Key`]: IDS.accounts[account],
		[`ExtDimension${side}1`]: itemKey,
		[`ExtDimension${side}1_Type`]: ITEM,
		[`ExtDimension${side}2`]: warehouse,
		[`ExtDimension${side}2_Type`]: WAREHOUSE,
		[`Количество${side}`]: quantity,
		Сумма: amount,
	};
}

/**
 * Partial rows by set; the server completes them. Romanian names come in both forms on purpose:
 * comma-below (U+0219, U+021B) and cedilla (U+015F, U+0163); check code points before editing them.
 */
export function seedData(): Record<string, Row[]> {
	const accounts: Array<[string, string, string]> = [
		['211', 'Материалы', ''],
		['2111', 'Сырье и материалы', '211'],
		['2112', 'Покупные полуфабрикаты', '211'],
		['2113', 'Топливо', '211'],
		['2114', 'Тара и тарные материалы', '211'],
		['2115', 'Запасные части', '211'],
		['2116', 'Прочие материалы', '211'],
		['2117', 'Материалы, переданные в переработку', '211'],
		['2118', 'Строительные материалы', '211'],
		['2119', 'Материалы в пути', '211'],
		['216', 'Товары', ''],
		['217', 'Товары отгруженные и на комиссии', ''],
		['2171', 'Товары отгруженные', '217'],
		['2172', 'Товары на комиссии', '217'],
		['221', 'Торговая дебиторская задолженность', ''],
	];
	return {
		Catalog_ЕдиницыИзмерения: [
			{ Ref_Key: IDS.unitPiece, Code: '796', Description: 'шт' },
			{ Ref_Key: IDS.unitKg, Code: '166', Description: 'кг' },
		],
		Catalog_Номенклатура: [
			folder(IDS.folderPhones, '000000001', 'Телефоны'),
			folder(IDS.folderAppliances, '000000002', 'Electrocasnice'),
			folder(IDS.folderClothes, '000000003', 'Îmbrăcăminte și încălțăminte'),
			item(IDS.samsung, '000000011', 'Смартфон Samsung Galaxy A15', 'SM-A155F', IDS.folderPhones),
			item(IDS.xiaomi, '000000012', 'Смартфон Xiaomi Redmi 13C', '23100RN82L', IDS.folderPhones),
			item(
				IDS.bosch,
				'000000013',
				'Mașină de spălat Bosch Serie 4',
				'WAN28263BY',
				IDS.folderAppliances,
			),
			item(
				IDS.singer,
				'000000014',
				'Maşină de cusut Singer Tradition',
				'SINGER-2259',
				IDS.folderAppliances,
			),
			item(
				IDS.adidas,
				'000000015',
				'Încălțăminte sport Adidas Runfalcon',
				'ID2289',
				IDS.folderClothes,
			),
			item(
				IDS.winterBoots,
				'000000016',
				'Încălţăminte de iarnă Ecco',
				'ECCO-21',
				IDS.folderClothes,
			),
			item(IDS.oneill, '000000017', "Geacă O'Neill Hybrid", '1500033', IDS.folderClothes),
			item(IDS.lgTv, '000000018', 'Телевизор LG 43UR78006LK', '43UR78006LK', IDS.folderAppliances),
			item(
				IDS.kettle,
				'000000019',
				'Чайник электрический Tefal',
				'KI700830',
				IDS.folderAppliances,
				{ DeletionMark: true },
			),
			item(IDS.tshirt, '000000020', 'Tricou din bumbac', 'TS-100', IDS.folderClothes, {
				Комментарий: 'Prețul depinde de mărime',
			}),
			item(IDS.delivery, '000000021', 'Livrare la domiciliu', '', '', {
				ВидНоменклатуры: 'Услуга',
			}),
		],
		Catalog_ХарактеристикиНоменклатуры: [
			{ Ref_Key: IDS.sizeM, Code: '000000001', Description: 'Mărimea M' },
			{ Ref_Key: IDS.sizeXL, Code: '000000002', Description: 'Mărimea XL' },
		],
		Catalog_Склады: [
			{
				Ref_Key: IDS.warehouseCentral,
				Code: '000000001',
				Description: 'Depozitul central Chișinău',
			},
			{ Ref_Key: IDS.warehouseBalti, Code: '000000002', Description: 'Magazinul Bălți' },
		],
		Catalog_ВидыЦен: [
			{ Ref_Key: IDS.priceRetail, Code: '000000001', Description: 'Розничная' },
			{ Ref_Key: IDS.priceWholesale, Code: '000000002', Description: 'Оптовая' },
		],
		Catalog_Валюты: [
			{ Ref_Key: IDS.mdl, Code: '498', Description: 'MDL', НаименованиеПолное: 'Leu moldovenesc' },
			{ Ref_Key: IDS.eur, Code: '978', Description: 'EUR', НаименованиеПолное: 'Euro' },
			{ Ref_Key: IDS.usd, Code: '840', Description: 'USD', НаименованиеПолное: 'Dolar american' },
		],
		Catalog_Контрагенты: [
			{
				Ref_Key: IDS.alfaTrade,
				Code: '000000001',
				Description: 'Alfa-Trade SRL',
				НаименованиеПолное: 'Societatea cu Răspundere Limitată Alfa-Trade',
				КодФискальный: '1003600012345',
			},
			{
				Ref_Key: IDS.popescu,
				Code: '000000002',
				Description: 'ÎI Popescu Ion',
				НаименованиеПолное: 'Întreprinderea Individuală Popescu Ion',
				КодФискальный: '1012600034567',
			},
			{
				Ref_Key: IDS.stefan,
				Code: '000000003',
				Description: 'Ştefan şi Fiii SRL',
				НаименованиеПолное: 'Ştefan şi Fiii SRL',
				КодФискальный: '1009600056789',
			},
			{
				Ref_Key: IDS.veter,
				Code: '000000004',
				Description: 'ООО «Северный ветер»',
				НаименованиеПолное: 'Общество с ограниченной ответственностью «Северный ветер»',
				КодФискальный: '1004600078901',
			},
		],
		ChartOfAccounts_Хозрасчетный: accounts.map(([code, description, parent]) => ({
			Ref_Key: IDS.accounts[code],
			Code: code,
			Description: description,
			Order: code,
			Type: 'Active',
			Parent_Key: parent ? IDS.accounts[parent] : undefined,
		})),
		Document_ЗаказКлиента: [
			{
				Ref_Key: IDS.orderDraft,
				Number: 'ЗК00-000001',
				Date: '2026-11-20T10:15:00',
				Контрагент_Key: IDS.alfaTrade,
				Склад_Key: IDS.warehouseCentral,
				СуммаДокумента: 5998,
				Комментарий: 'Comanda de pe site nr. 1042',
				Товары: [
					{ LineNumber: 1, Номенклатура_Key: IDS.samsung, Количество: 2, Цена: 2999, Сумма: 5998 },
				],
			},
			{
				Ref_Key: IDS.orderPosted,
				Number: 'ЗК00-000002',
				Date: '2026-11-21T14:30:00',
				Posted: true,
				Контрагент_Key: IDS.popescu,
				Склад_Key: IDS.warehouseCentral,
				СуммаДокумента: 7499,
				ДокументОснование: IDS.orderDraft,
				ДокументОснование_Type: 'StandardODATA.Document_ЗаказКлиента',
				Товары: [
					{ LineNumber: 1, Номенклатура_Key: IDS.bosch, Количество: 1, Цена: 7499, Сумма: 7499 },
				],
			},
			{
				Ref_Key: IDS.orderMarked,
				Number: 'ЗК00-000003',
				Date: '2026-11-22T09:00:00',
				DeletionMark: true,
				Контрагент_Key: IDS.stefan,
				Склад_Key: IDS.warehouseBalti,
				СуммаДокумента: 3299,
				Товары: [
					{ LineNumber: 1, Номенклатура_Key: IDS.singer, Количество: 1, Цена: 3299, Сумма: 3299 },
				],
			},
		],
		AccumulationRegister_ТоварыНаСкладах_RecordType: [
			...recorded(IDS.receiptDoc, 'Document_ПриобретениеТоваровУслуг', '2026-10-01T09:00:00', [
				stock(1, 'Receipt', IDS.samsung, IDS.warehouseCentral, 15),
				stock(2, 'Receipt', IDS.samsung, IDS.warehouseBalti, 3),
				stock(3, 'Receipt', IDS.xiaomi, IDS.warehouseCentral, 5),
				stock(4, 'Receipt', IDS.bosch, IDS.warehouseCentral, 4),
				stock(5, 'Receipt', IDS.singer, IDS.warehouseBalti, 2),
				stock(6, 'Receipt', IDS.adidas, IDS.warehouseCentral, 20),
				stock(7, 'Receipt', IDS.winterBoots, IDS.warehouseBalti, 6),
				stock(8, 'Receipt', IDS.oneill, IDS.warehouseCentral, 7),
				stock(9, 'Receipt', IDS.lgTv, IDS.warehouseCentral, 1),
				stock(10, 'Receipt', IDS.tshirt, IDS.warehouseCentral, 16),
			]),
			...recorded(IDS.saleDoc, 'Document_РеализацияТоваровУслуг', '2026-11-10T12:00:00', [
				stock(1, 'Expense', IDS.samsung, IDS.warehouseCentral, 3),
				stock(2, 'Expense', IDS.xiaomi, IDS.warehouseCentral, 5),
			]),
		],
		AccumulationRegister_Продажи_RecordType: [
			...recorded(IDS.octoberSaleDoc, 'Document_РеализацияТоваровУслуг', '2026-10-15T16:00:00', [
				{
					LineNumber: 1,
					Номенклатура_Key: IDS.bosch,
					Контрагент_Key: IDS.stefan,
					Количество: 1,
					Сумма: 7499,
				},
			]),
			...recorded(IDS.saleDoc, 'Document_РеализацияТоваровУслуг', '2026-11-10T12:00:00', [
				{
					LineNumber: 1,
					Номенклатура_Key: IDS.samsung,
					Контрагент_Key: IDS.alfaTrade,
					Количество: 3,
					Сумма: 8997,
				},
				{
					LineNumber: 2,
					Номенклатура_Key: IDS.xiaomi,
					Контрагент_Key: IDS.popescu,
					Количество: 5,
					Сумма: 9495,
				},
			]),
		],
		InformationRegister_ЦеныНоменклатуры_RecordType: [
			...recorded(IDS.oldPriceDoc, 'Document_УстановкаЦенНоменклатуры', '2026-09-01T00:00:00', [
				price(1, IDS.samsung, IDS.priceRetail, 3199),
			]),
			...recorded(IDS.priceDoc, 'Document_УстановкаЦенНоменклатуры', '2026-11-01T00:00:00', [
				price(1, IDS.samsung, IDS.priceRetail, 2999),
				price(2, IDS.samsung, IDS.priceWholesale, 2700),
				price(3, IDS.xiaomi, IDS.priceRetail, 1899),
				price(4, IDS.bosch, IDS.priceRetail, 7499),
				price(5, IDS.singer, IDS.priceRetail, 3299),
				price(6, IDS.adidas, IDS.priceRetail, 1299),
				price(7, IDS.winterBoots, IDS.priceRetail, 1899),
				price(8, IDS.oneill, IDS.priceRetail, 2499),
				price(9, IDS.lgTv, IDS.priceRetail, 5999),
				price(10, IDS.tshirt, IDS.priceRetail, 149, IDS.sizeM),
				price(11, IDS.tshirt, IDS.priceRetail, 169, IDS.sizeXL),
				price(12, IDS.delivery, IDS.priceRetail, 50),
				price(13, IDS.kettle, IDS.priceRetail, 599),
			]),
		],
		InformationRegister_Штрихкоды: [
			{ Штрихкод: '4840000000017', Номенклатура_Key: IDS.samsung },
			{ Штрихкод: '4840000000024', Номенклатура_Key: IDS.bosch },
			{ Штрихкод: '2000000000015', Номенклатура_Key: IDS.tshirt },
		],
		InformationRegister_КурсыВалют: [
			{ Period: '2026-11-01T00:00:00', Валюта_Key: IDS.eur, Курс: 19.35, Кратность: 1 },
			{ Period: '2026-11-01T00:00:00', Валюта_Key: IDS.usd, Курс: 17.8, Кратность: 1 },
			{ Period: '2026-11-20T00:00:00', Валюта_Key: IDS.eur, Курс: 19.4, Кратность: 1 },
			{ Period: '2026-11-20T00:00:00', Валюта_Key: IDS.usd, Курс: 17.95, Кратность: 1 },
		],
		InformationRegister_пр_Очередь_11_0: [
			{ Идентификатор: 'job-1', Состояние: 'Новое', Попытки: 0 },
			{ Идентификатор: 'job-2', Состояние: 'Ошибка', Попытки: 3 },
		],
		AccountingRegister_Хозрасчетный_RecordType: recorded(
			IDS.openingDoc,
			'Document_ВводОстатков',
			'2026-01-01T00:00:00',
			[
				entry(1, 'Dr', '216', IDS.samsung, IDS.warehouseCentral, 15, 37500),
				entry(2, 'Dr', '2171', IDS.samsung, IDS.warehouseBalti, 3, 7500),
				entry(3, 'Cr', '216', IDS.samsung, IDS.warehouseCentral, 3, 7500),
				entry(4, 'Dr', '216', IDS.bosch, IDS.warehouseCentral, 4, 22000),
				entry(5, 'Dr', '2171', IDS.singer, IDS.warehouseBalti, 2, 5000),
				entry(6, 'Dr', '216', IDS.lgTv, IDS.warehouseCentral, 1, 4500),
				{
					LineNumber: 7,
					AccountDr_Key: IDS.accounts['221'],
					ExtDimensionDr1: IDS.alfaTrade,
					ExtDimensionDr1_Type: 'StandardODATA.Catalog_Контрагенты',
					Сумма: 5998,
				},
			],
		),
	};
}
