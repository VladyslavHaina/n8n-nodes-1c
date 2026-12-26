import { MAX_SANITIZE_CHARS, TOOL_MAX_TEXT_LENGTH } from './constants';
import { isRow, UNSAFE_KEYS } from './odata/errors';
import { EMPTY_DATE, EMPTY_GUID } from './odata/literals';

/** The rows of a table as the document has them. A 1C server can give those of a changed document in any order. */
export function inOrder(lines: unknown[]): unknown[] {
	const numberOf = (line: unknown) => Number(isRow(line) ? line.LineNumber : 0);
	return [...lines].sort((a, b) => numberOf(a) - numberOf(b));
}

// `types` maps the record's own property names to Edm types, and `rows` each tabular section to the types of its
// rows; other nested rows are cleaned without types, which leaves their Int64 numbers as text.
export function cleanRecord(
	obj: Record<string, unknown>,
	opts: { toolMode: boolean; types?: Map<string, string>; rows?: Map<string, Map<string, string>> },
): Record<string, unknown> {
	const { toolMode } = opts;
	const result: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(obj)) {
		if (UNSAFE_KEYS.has(key) || key.startsWith('odata.') || key.includes('@')) continue;
		if (toolMode && key === 'DataVersion') continue;
		const types = opts.rows?.get(key);
		result[key] =
			types && Array.isArray(value)
				? inOrder(value).map((line) =>
						isRow(line) ? cleanRecord(line, { toolMode, types }) : cleanValue(line, toolMode),
					)
				: cleanValue(value, toolMode, opts.types?.get(key));
	}
	return result;
}

export function sanitizeText(s: string, max: number): string {
	// Line breaks end words and links, so they become spaces; other controls and hidden format characters go.
	const text = s
		// The output keeps only the start, and the link rule below takes seconds on megabytes of crafted text.
		.slice(0, MAX_SANITIZE_CHARS)
		// Fullwidth letters would hide a link from the pattern below; NFKC would also turn № into No.
		.replace(/[\uFF01-\uFF5E]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0))
		// A browser reads these ideographic full stops in a host as dots.
		.replace(/[\u3002\uFF61]/g, '.')
		.replace(/[\t\n\v\f\r]/g, ' ')
		.replace(/[\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Default_Ignorable_Code_Point}]/gu, '')
		.replace(/<[a-z/!?][^<>]*>/gi, ' ')
		// A scheme without // counts only when no Latin letter comes before it, so a word like Hotel:Ritz stays, and
		// data: only as a data URI, so a date label like Data:12.03 stays.
		// A host starts only where a run of Latin letters, digits and dashes starts: a glued link goes with its word.
		// Telegram shows an @name and an e-mail address as links, so both go from the @ on.
		.replace(
			/(?:[a-z][a-z0-9+.-]{0,31}:\/\/|(?<![a-z])(?:mailto|tg|tel|sms|javascript|data(?=:(?:(?:x-)?[a-z]+\/[a-z0-9.+-]+)?[;,])|viber|whatsapp):(?=\S)|www\.|(?<![a-z0-9-])[a-z0-9-]+(?:\.[a-z0-9-]{1,63}){0,9}\.[a-z]{2,63}(?::\d+)?\/|(?<![a-z0-9_])@[a-z][a-z0-9_]{4}|@(?:[a-z0-9_-]+\.)+[a-z]{2})\S*/gi,
			'[link]',
		)
		.replace(/\s+/g, ' ')
		.trim();
	if (text.length <= max) return text;
	// A cut between the halves of a surrogate pair would leave a broken character.
	const cut = text.slice(0, max - 1).replace(/[\uD800-\uDBFF]$/, '');
	return cut.trimEnd() + '…';
}

function cleanValue(value: unknown, toolMode: boolean, type?: string): unknown {
	if (typeof value === 'string') {
		if (value === EMPTY_GUID || value === EMPTY_DATE) return null;
		if (type === 'Edm.Int64' && /^-?\d+$/.test(value) && Number.isSafeInteger(Number(value))) {
			return Number(value);
		}
		return toolMode ? sanitizeText(value, TOOL_MAX_TEXT_LENGTH) : value;
	}
	if (Array.isArray(value)) return value.map((item) => cleanValue(item, toolMode));
	if (value !== null && typeof value === 'object') {
		return cleanRecord(value as Record<string, unknown>, { toolMode });
	}
	return value;
}
