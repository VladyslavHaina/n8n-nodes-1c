// $filter and literal parser of the mock 1C server. It is the independent oracle, so it imports nothing from nodes/.

export type Kind = 'string' | 'guid' | 'datetime' | 'number' | 'boolean' | 'ref' | 'null';

export interface Value {
	kind: Kind;
	value: string | number | boolean | null;
	/** For kind 'ref' (a composite field or cast()): the type name without the StandardODATA. prefix. */
	refType?: string;
}

type Expr =
	| { op: 'literal'; value: Value }
	| { op: 'field'; name: string }
	| { op: 'not'; arg: Expr }
	| { op: 'and' | 'or' | 'eq' | 'ne' | 'gt' | 'ge' | 'lt' | 'le'; left: Expr; right: Expr }
	| { op: 'call'; name: string; args: Expr[] };

type Row = Record<string, unknown>;

/**
 * A parse or check failure with the 1C error code the mock answers with: 14 syntax, 6 unknown name,
 * 21 a function 1C lacks or wrong function arguments (likely, not seen live).
 */
export class FilterError extends Error {
	constructor(
		readonly code: '6' | '14' | '21',
		message: string,
	) {
		super(message);
	}
}

export interface CompiledFilter {
	test(row: Row): boolean;
	/** Alternatives in the longest OR chain (1 when there is no OR). */
	longestOr: number;
	/** Fields that eq, ne, gt, ge, lt or le compare, also inside cast(). */
	compared: Set<string>;
}

type Token =
	| { t: 'ident'; v: string }
	| { t: 'literal'; v: Value }
	| { t: 'punct'; v: string }
	| { t: 'end' };

const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATETIME = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})$/;
const IDENT = /[\p{L}_][\p{L}\p{N}_]*/uy;
const NUMBER = /-?\d+(?:\.\d+)?/y;
const COMPARE = new Set(['eq', 'ne', 'gt', 'ge', 'lt', 'le']);
const KEYWORDS = new Set(['and', 'or', 'not', ...COMPARE]);
const FUNCTIONS = new Set(['like', 'substringof', 'startswith', 'endswith', 'cast', 'isof']);
const KIND_BY_EDM: Record<string, Kind> = {
	'Edm.String': 'string',
	'Edm.Guid': 'guid',
	'Edm.DateTime': 'datetime',
	'Edm.Boolean': 'boolean',
	'Edm.Int16': 'number',
	'Edm.Int32': 'number',
	'Edm.Int64': 'number',
	'Edm.Double': 'number',
	'Edm.Decimal': 'number',
	'Edm.Single': 'number',
	'Edm.Byte': 'number',
	'Edm.SByte': 'number',
};

function syntax(message: string): FilterError {
	return new FilterError('14', message);
}

export function isValidDateTime(text: string): boolean {
	const m = DATETIME.exec(text);
	if (!m) return false;
	const [year, month, day, hour, minute, second] = m.slice(1).map(Number);
	const date = new Date(0);
	date.setUTCFullYear(year, month - 1, day);
	return (
		year >= 1 &&
		date.getUTCMonth() === month - 1 &&
		date.getUTCDate() === day &&
		hour < 24 &&
		minute < 60 &&
		second < 60
	);
}

export function isGuid(text: string): boolean {
	return GUID.test(text);
}

function readQuoted(text: string, start: number): [string, number] {
	let out = '';
	let i = start + 1;
	while (i < text.length) {
		if (text[i] === "'") {
			if (text[i + 1] !== "'") return [out, i + 1];
			out += "'";
			i += 2;
		} else {
			out += text[i];
			i += 1;
		}
	}
	throw syntax(`Unterminated string literal at ${start}`);
}

function typedLiteral(prefix: string, text: string): Value {
	if (prefix === 'guid') {
		if (!GUID.test(text)) throw syntax(`Bad GUID literal guid'${text}'`);
		return { kind: 'guid', value: text.toLowerCase() };
	}
	if (prefix === 'datetime') {
		if (!isValidDateTime(text)) throw syntax(`Bad datetime literal datetime'${text}'`);
		return { kind: 'datetime', value: text };
	}
	throw syntax(`Unsupported literal ${prefix}'...'`);
}

function tokenize(text: string): Token[] {
	const tokens: Token[] = [];
	let i = 0;
	while (i < text.length) {
		const c = text[i];
		if (c === ' ' || c === '\t' || c === '\r' || c === '\n') {
			i += 1;
		} else if (c === '(' || c === ')' || c === ',') {
			tokens.push({ t: 'punct', v: c });
			i += 1;
		} else if (c === "'") {
			const [value, end] = readQuoted(text, i);
			tokens.push({ t: 'literal', v: { kind: 'string', value } });
			i = end;
		} else {
			NUMBER.lastIndex = i;
			const number = NUMBER.exec(text);
			IDENT.lastIndex = i;
			const ident = number ? null : IDENT.exec(text);
			if (number) {
				i += number[0].length;
				// Exponents, type suffixes (10M, 10L) and a second dot are not OData v3 literals 1C takes.
				if (i < text.length && /[\p{L}\p{N}_.]/u.test(text[i])) throw syntax(`Bad number at ${i}`);
				tokens.push({ t: 'literal', v: { kind: 'number', value: Number(number[0]) } });
			} else if (ident) {
				const word = ident[0];
				i += word.length;
				if (text[i] === "'") {
					const [value, end] = readQuoted(text, i);
					tokens.push({ t: 'literal', v: typedLiteral(word, value) });
					i = end;
				} else if (word === 'true' || word === 'false') {
					tokens.push({ t: 'literal', v: { kind: 'boolean', value: word === 'true' } });
				} else if (word === 'null') {
					tokens.push({ t: 'literal', v: { kind: 'null', value: null } });
				} else {
					tokens.push({ t: 'ident', v: word });
				}
			} else {
				throw syntax(`Unexpected character '${c}' at ${i}`);
			}
		}
	}
	tokens.push({ t: 'end' });
	return tokens;
}

class Parser {
	private i = 0;

	constructor(private readonly tokens: Token[]) {}

	parse(): Expr {
		const expr = this.or();
		if (this.peek().t !== 'end') throw syntax('Unexpected text after the expression');
		return expr;
	}

	private peek(): Token {
		return this.tokens[this.i];
	}

	private isWord(word: string): boolean {
		const token = this.peek();
		return token.t === 'ident' && token.v === word;
	}

	private isPunct(p: string): boolean {
		const token = this.peek();
		return token.t === 'punct' && token.v === p;
	}

	private expect(p: string): void {
		if (!this.isPunct(p)) throw syntax(`Expected '${p}'`);
		this.i += 1;
	}

	private or(): Expr {
		let left = this.and();
		while (this.isWord('or')) {
			this.i += 1;
			left = { op: 'or', left, right: this.and() };
		}
		return left;
	}

	private and(): Expr {
		let left = this.compare();
		while (this.isWord('and')) {
			this.i += 1;
			left = { op: 'and', left, right: this.compare() };
		}
		return left;
	}

	private compare(): Expr {
		const left = this.unary();
		const token = this.peek();
		if (token.t === 'ident' && COMPARE.has(token.v)) {
			this.i += 1;
			const op = token.v as 'eq' | 'ne' | 'gt' | 'ge' | 'lt' | 'le';
			return { op, left, right: this.unary() };
		}
		return left;
	}

	private unary(): Expr {
		if (this.isWord('not')) {
			this.i += 1;
			return { op: 'not', arg: this.unary() };
		}
		return this.primary();
	}

	private primary(): Expr {
		const token = this.peek();
		this.i += 1;
		if (token.t === 'punct' && token.v === '(') {
			const inner = this.or();
			this.expect(')');
			return inner;
		}
		if (token.t === 'literal') return { op: 'literal', value: token.v };
		if (token.t === 'ident' && !KEYWORDS.has(token.v)) {
			if (!this.isPunct('(')) return { op: 'field', name: token.v };
			this.i += 1;
			const args: Expr[] = [];
			if (!this.isPunct(')')) {
				args.push(this.or());
				while (this.isPunct(',')) {
					this.i += 1;
					args.push(this.or());
				}
			}
			this.expect(')');
			return { op: 'call', name: token.v, args };
		}
		throw syntax('Expected a field, a literal or a parenthesis');
	}
}

function parseFilter(text: string): Expr {
	return new Parser(tokenize(text)).parse();
}

/** One literal on its own, as in function arguments and keys: datetime'…', guid'…', 'text', 5, true. */
export function parseLiteral(text: string): Value {
	const expr = parseFilter(text);
	if (expr.op !== 'literal') throw syntax(`Expected a literal: ${text}`);
	return expr.value;
}

function fieldKind(name: string, fields: Map<string, string>): Kind {
	const type = fields.get(name);
	if (type === undefined) throw new FilterError('6', `Unknown field ${name}`);
	if (type === 'Edm.String' && fields.has(`${name}_Type`)) return 'ref';
	const kind = KIND_BY_EDM[type];
	if (kind === undefined) throw syntax(`The field ${name} cannot be used in a condition`);
	return kind;
}

function likeRegExp(pattern: string): RegExp {
	let source = '';
	for (let i = 0; i < pattern.length; i += 1) {
		const c = pattern[i];
		if (c === '%') {
			source += '.*';
		} else if (c === '_') {
			source += '.';
		} else if (c === '[') {
			const end = pattern.indexOf(']', i + 1);
			if (end < 0) throw syntax('Unclosed [ in a like pattern');
			let body = pattern.slice(i + 1, end);
			const negate = body.startsWith('^');
			if (negate) body = body.slice(1);
			if (body === '') throw syntax('Empty [] in a like pattern');
			source += `[${negate ? '^' : ''}${body.replace(/[\\[\]^]/g, '\\$&')}]`;
			i = end;
		} else {
			source += c.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
		}
	}
	try {
		return new RegExp(`^${source}$`, 'isu');
	} catch {
		throw syntax(`Bad like pattern '${pattern}'`);
	}
}

function expectKind(expr: Expr, fields: Map<string, string>, kinds: Kind[], what: string): Kind {
	const kind = kindOf(expr, fields);
	if (!kinds.includes(kind)) throw syntax(`${what}: ${kind} is not allowed here`);
	return kind;
}

function comparable(a: Kind, b: Kind): boolean {
	if (a === b || a === 'null' || b === 'null') return true;
	// A plain guid or text against a composite field is allowed and never matches (1C behaviour).
	return (
		(a === 'ref' && (b === 'guid' || b === 'string')) ||
		(b === 'ref' && (a === 'guid' || a === 'string'))
	);
}

function kindOf(expr: Expr, fields: Map<string, string>): Kind {
	switch (expr.op) {
		case 'literal':
			return expr.value.kind;
		case 'field':
			return fieldKind(expr.name, fields);
		case 'not':
			expectKind(expr.arg, fields, ['boolean'], 'not');
			return 'boolean';
		case 'and':
		case 'or':
			expectKind(expr.left, fields, ['boolean'], expr.op);
			expectKind(expr.right, fields, ['boolean'], expr.op);
			return 'boolean';
		case 'eq':
		case 'ne': {
			const left = kindOf(expr.left, fields);
			const right = kindOf(expr.right, fields);
			if (!comparable(left, right)) throw syntax(`Type mismatch: ${left} ${expr.op} ${right}`);
			return 'boolean';
		}
		case 'call':
			return callKind(expr.name, expr.args, fields);
		default: {
			const left = expectKind(expr.left, fields, ['string', 'number', 'datetime'], expr.op);
			const right = kindOf(expr.right, fields);
			if (right !== left) throw syntax(`Type mismatch: ${left} ${expr.op} ${right}`);
			return 'boolean';
		}
	}
}

function callKind(name: string, args: Expr[], fields: Map<string, string>): Kind {
	const unsupported = (why: string) => new FilterError('21', `${name}: ${why}`);
	if (!FUNCTIONS.has(name)) throw unsupported('the function is not supported');
	if (args.length !== 2) throw unsupported('it takes 2 arguments');
	if (name === 'cast') {
		const [value, type] = args;
		const literals = value.op === 'literal' && type.op === 'literal';
		if (!literals || value.value.kind !== 'guid' || type.value.kind !== 'string') {
			throw unsupported('it takes a guid literal and a type name');
		}
		return 'ref';
	}
	if (name === 'isof') {
		const [value, type] = args;
		if (kindOf(value, fields) !== 'ref' || kindOf(type, fields) !== 'string') {
			throw unsupported('it takes a field of several types and a type name');
		}
		return 'boolean';
	}
	if (args.some((arg) => kindOf(arg, fields) !== 'string')) throw unsupported('it takes strings');
	const pattern = args[1];
	if (name === 'like' && pattern.op === 'literal') likeRegExp(String(pattern.value.value));
	return 'boolean';
}

function stripNamespace(type: string): string {
	return type.replace(/^StandardODATA\./, '');
}

function fieldValue(name: string, row: Row, fields: Map<string, string>): Value {
	const raw = row[name];
	const kind = fieldKind(name, fields);
	if (raw === undefined || raw === null) return { kind: 'null', value: null };
	switch (kind) {
		case 'ref': {
			const refType = stripNamespace(String(row[`${name}_Type`] ?? ''));
			if (raw === '' || refType === '' || refType === 'Undefined')
				return { kind: 'null', value: null };
			return { kind: 'ref', value: String(raw).toLowerCase(), refType };
		}
		case 'guid':
			return { kind, value: String(raw).toLowerCase() };
		case 'number':
			return { kind, value: Number(raw) };
		case 'boolean':
			return { kind, value: raw === true };
		default:
			return { kind, value: String(raw) };
	}
}

function lower(value: Value): string {
	return String(value.value).toLowerCase();
}

function equals(a: Value, b: Value): boolean {
	if (a.kind === 'null' || b.kind === 'null') return a.kind === b.kind;
	if (a.kind === 'ref' || b.kind === 'ref') {
		return a.kind === b.kind && a.value === b.value && a.refType === b.refType;
	}
	if (a.kind === 'string') return lower(a) === lower(b);
	return a.value === b.value;
}

function order(a: Value, b: Value): number {
	const x = a.kind === 'string' ? lower(a) : (a.value as string | number);
	const y = b.kind === 'string' ? lower(b) : (b.value as string | number);
	return x < y ? -1 : x > y ? 1 : 0;
}

function evaluate(expr: Expr, row: Row, fields: Map<string, string>): Value {
	const bool = (value: boolean): Value => ({ kind: 'boolean', value });
	const truthy = (e: Expr) => evaluate(e, row, fields).value === true;
	switch (expr.op) {
		case 'literal':
			return expr.value;
		case 'field':
			return fieldValue(expr.name, row, fields);
		case 'not':
			return bool(!truthy(expr.arg));
		case 'and':
			return bool(truthy(expr.left) && truthy(expr.right));
		case 'or':
			return bool(truthy(expr.left) || truthy(expr.right));
		case 'call':
			return callValue(
				expr.name,
				expr.args.map((arg) => evaluate(arg, row, fields)),
			);
		default: {
			const left = evaluate(expr.left, row, fields);
			const right = evaluate(expr.right, row, fields);
			if (expr.op === 'eq') return bool(equals(left, right));
			// A field without a value, as on a catalog folder, is not "not equal" to anything.
			const empty = (e: Expr) => e.op === 'field' && row[e.name] === null;
			if (expr.op === 'ne')
				return bool(!empty(expr.left) && !empty(expr.right) && !equals(left, right));
			if (left.kind === 'null' || right.kind === 'null') return bool(false);
			const sign = order(left, right);
			const results: Record<string, boolean> = {
				gt: sign > 0,
				ge: sign >= 0,
				lt: sign < 0,
				le: sign <= 0,
			};
			return bool(results[expr.op] === true);
		}
	}
}

function callValue(name: string, args: Value[]): Value {
	if (name === 'cast') {
		return {
			kind: 'ref',
			value: String(args[0].value),
			refType: stripNamespace(String(args[1].value)),
		};
	}
	if (args.some((arg) => arg.kind === 'null')) return { kind: 'boolean', value: false };
	if (name === 'isof') {
		return { kind: 'boolean', value: args[0].refType === stripNamespace(String(args[1].value)) };
	}
	const [first, second] = args.map(lower);
	const results: Record<string, () => boolean> = {
		like: () => likeRegExp(String(args[1].value)).test(String(args[0].value)),
		substringof: () => second.includes(first),
		startswith: () => first.startsWith(second),
		endswith: () => first.endsWith(second),
	};
	return { kind: 'boolean', value: results[name]() };
}

function collectOr(expr: Expr, leaves: Expr[]): void {
	if (expr.op === 'or') {
		collectOr(expr.left, leaves);
		collectOr(expr.right, leaves);
	} else {
		leaves.push(expr);
	}
}

function longestOrChain(expr: Expr): number {
	if (expr.op === 'or') {
		const leaves: Expr[] = [];
		collectOr(expr, leaves);
		return Math.max(leaves.length, ...leaves.map(longestOrChain));
	}
	if (expr.op === 'not') return longestOrChain(expr.arg);
	if (expr.op === 'call') return Math.max(1, ...expr.args.map(longestOrChain));
	if (expr.op === 'field' || expr.op === 'literal') return 1;
	return Math.max(longestOrChain(expr.left), longestOrChain(expr.right));
}

function fieldsIn(expr: Expr): string[] {
	if (expr.op === 'field') return [expr.name];
	return expr.op === 'call' && expr.name === 'cast' ? expr.args.flatMap(fieldsIn) : [];
}

function comparedFields(expr: Expr): string[] {
	switch (expr.op) {
		case 'literal':
		case 'field':
		case 'call':
			return [];
		case 'not':
			return comparedFields(expr.arg);
		case 'and':
		case 'or':
			return [...comparedFields(expr.left), ...comparedFields(expr.right)];
		default:
			return [...fieldsIn(expr.left), ...fieldsIn(expr.right)];
	}
}

/** Parses and type-checks a condition against the fields (name to Edm type) before any row is read. */
export function compileFilter(text: string, fields: Map<string, string>): CompiledFilter {
	const expr = parseFilter(text);
	if (kindOf(expr, fields) !== 'boolean') throw syntax('The expression is not a condition');
	return {
		test: (row) => evaluate(expr, row, fields).value === true,
		longestOr: longestOrChain(expr),
		compared: new Set(comparedFields(expr)),
	};
}
