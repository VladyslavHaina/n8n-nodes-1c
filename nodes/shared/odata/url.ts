import {
	MAX_LITERAL_LENGTH,
	MAX_OR_VALUES,
	MAX_PATH_SEGMENT_CHARS,
	MAX_SEARCH_LENGTH,
	MAX_SEARCH_WORDS,
	MIN_SEARCH_LENGTH,
	TOOL_MAX_LITERAL_LENGTH,
	TOOL_MIN_SEARCH_LENGTH,
} from '../constants';
import type { FunctionArg } from '../types';
import { invalid, oneCError } from './errors';
import { guidLiteral, stringLiteral } from './literals';

export const PATH_STYLE_HINT =
	'The 1C web server limits one URL segment (IIS UrlSegmentMaxLength, 260 by default); choose fewer values or switch the credential to Query string.';

const NAME_PATTERN = /^[\p{L}_][\p{L}\p{N}_]*$/u;
const MAX_NAME_LENGTH = 256;
const LITERAL_SHAPE =
	/^(?:'(?:[^']|'')*'|guid'[0-9a-f-]{36}'|datetime'[0-9T:-]{19}'|-?\d+(?:\.\d+)?|true|false)$/;
// е and ё get a class per case: 1C's like ignores case, and each Cyrillic letter costs 6 of IIS's 2048 bytes.
const DIACRITIC_GROUPS = ['aăâAĂÂ', 'iîIÎ', 'sșşSȘŞ', 'tțţTȚŢ', 'её', 'ЕЁ'];
const DIACRITIC_CLASS = new Map<string, string>();
for (const group of DIACRITIC_GROUPS) {
	for (const letter of group) DIACRITIC_CLASS.set(letter, `[${group}]`);
}

export function assertName(name: unknown): asserts name is string {
	if (typeof name !== 'string' || name.length > MAX_NAME_LENGTH || !NAME_PATTERN.test(name)) {
		throw invalid(
			`${JSON.stringify(String(name).slice(0, 80))} is not a valid 1C name. Names use letters, digits and _, start with a letter or _, and have at most ${MAX_NAME_LENGTH} characters.`,
		);
	}
}

export function entityPath(set: string): string {
	assertName(set);
	return encodeURIComponent(set);
}

export function keyPath(set: string, guid: string): string {
	return `${entityPath(set)}(${guidLiteral(guid)})`;
}

export function actionPath(set: string, guid: string, action: 'Post' | 'Unpost'): string {
	return `${keyPath(set, guid)}/${action}`;
}

export function selectList(names: string[]): string {
	for (const name of names) assertName(name);
	return [...new Set(names)].join(',');
}

function cleanSearchText(text: string, toolMode: boolean): string {
	if (typeof text !== 'string') throw invalid('Enter the search text as text.');
	const cleaned = text
		.replace(/\s/g, ' ')
		.replace(/[\^[\]\p{Cc}]/gu, '')
		.replace(/ {2,}/g, ' ')
		.trim();
	checkLength(cleaned, toolMode, ' (the characters [ ] ^ do not count)');
	return cleaned;
}

function checkLength(text: string, toolMode: boolean, note = ''): void {
	const min = toolMode ? TOOL_MIN_SEARCH_LENGTH : MIN_SEARCH_LENGTH;
	if (text.length < min) throw invalid(`Enter at least ${min} characters to search${note}.`);
	if (text.length > MAX_SEARCH_LENGTH) {
		throw invalid(`The search text can have at most ${MAX_SEARCH_LENGTH} characters.`);
	}
}

function patternFor(
	text: string,
	mode: 'contains' | 'startsWith',
	ignoreDiacritics: boolean,
): string {
	// In a class of their own, % _ and [ are plain characters to 1C's like. ] and ^ are so without one, and [^] fails.
	const body = [...text]
		.map((c) => ('%_['.includes(c) ? `[${c}]` : (ignoreDiacritics && DIACRITIC_CLASS.get(c)) || c))
		.join('');
	return mode === 'contains' ? `%${body}%` : `${body}%`;
}

/** The pattern of 1C's like for a text as it is, with every sign and space in it. */
export function likePattern(
	text: string,
	opts: { mode: 'contains' | 'startsWith'; ignoreDiacritics: boolean; toolMode?: boolean },
): string {
	if (typeof text !== 'string') throw invalid('Enter the search text as text.');
	checkLength(text, opts.toolMode === true);
	return patternFor(text, opts.mode, opts.ignoreDiacritics);
}

/** A pattern of 1C's like for each word that must be found. */
export function searchPatterns(
	text: string,
	opts: { ignoreDiacritics: boolean; toolMode: boolean },
): string[] {
	const words = cleanSearchText(text, opts.toolMode)
		.split(' ')
		.filter((word) => word.length >= MIN_SEARCH_LENGTH)
		.slice(0, MAX_SEARCH_WORDS);
	if (words.length === 0) {
		throw invalid(`Enter at least one word of ${MIN_SEARCH_LENGTH} or more characters to search.`);
	}
	return words.map((word) => patternFor(word, 'contains', opts.ignoreDiacritics));
}

export function searchFilter(
	text: string,
	fields: string[],
	opts: { ignoreDiacritics: boolean; toolMode: boolean },
): string {
	const patterns = searchPatterns(text, opts);
	if (!Array.isArray(fields) || fields.length === 0 || fields.length > MAX_OR_VALUES) {
		throw invalid(`Choose 1 to ${MAX_OR_VALUES} search fields.`);
	}
	for (const field of fields) assertName(field);
	const maxLength = opts.toolMode ? TOOL_MAX_LITERAL_LENGTH : MAX_LITERAL_LENGTH;
	return patterns
		.map((pattern) => {
			const literal = stringLiteral(pattern, maxLength);
			return `(${fields.map((field) => `like(${field}, ${literal})`).join(' or ')})`;
		})
		.join(' and ');
}

const isCondition = (name: string) => name.endsWith('Condition');

function queryValue(arg: FunctionArg): string {
	if (!isCondition(arg.name) && arg.literal.startsWith("'")) {
		return arg.literal.slice(1, -1).replace(/''/g, "'");
	}
	return arg.literal;
}

function pathValue(arg: FunctionArg, style: 'path' | 'pathDoubled'): string {
	if (!isCondition(arg.name)) return arg.literal;
	return `'${style === 'pathDoubled' ? arg.literal.replace(/'/g, "''") : arg.literal}'`;
}

export function functionCall(
	set: string,
	fn: string,
	args: FunctionArg[],
	style: 'query' | 'path' | 'pathDoubled',
): { path: string; query: Array<[string, string]> } {
	assertName(fn);
	const base = `${entityPath(set)}/${encodeURIComponent(fn)}`;
	for (const arg of args) {
		assertName(arg.name);
		if (!isCondition(arg.name) && !LITERAL_SHAPE.test(arg.literal)) {
			throw oneCError('INTERNAL', {
				message: `The virtual-table argument ${arg.name} is not an OData literal.`,
			});
		}
	}
	if (style === 'query') {
		return { path: base, query: args.map((arg): [string, string] => [arg.name, queryValue(arg)]) };
	}
	if (args.length === 0) return { path: base, query: [] };
	const list = args.map((arg) => `${arg.name}=${pathValue(arg, style)}`).join(',');
	if (/[?+\\]/.test(list)) {
		throw invalid(
			`A virtual-table argument contains ?, + or \\, which break in a URL path behind the 1C web server. ${PATH_STYLE_HINT}`,
		);
	}
	if (fn.length + list.length + 2 > MAX_PATH_SEGMENT_CHARS) {
		throw oneCError('REQUEST_TOO_LARGE', {
			message: `The virtual-table call is too long for one URL segment. ${PATH_STYLE_HINT}`,
		});
	}
	// The slash of a path such as Номенклатура/Code: Apache answers %2F with 404.
	return { path: `${base}(${encodeURIComponent(list).replace(/%2F/g, '/')})`, query: [] };
}
