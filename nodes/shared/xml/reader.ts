import { UNSAFE_KEYS } from '../odata/errors';
import type { XmlElement, XmlHandlers, XmlLimits } from '../types';

export type { XmlElement, XmlHandlers, XmlLimits } from '../types';

export const DEFAULT_XML_LIMITS: Readonly<XmlLimits> = {
	maxDepth: 64,
	maxAttrs: 64,
	maxNameLength: 256,
	maxTextLength: 4 * 1024 * 1024,
	maxElements: 10000000,
};

// A collected subtree is held in memory whole, so it gets a cap far below maxElements.
const MAX_COLLECTED_ELEMENTS = 100000;

export class XmlError extends Error {
	/** Offset of the problem: a string index for parseXml, a byte offset for decodeXmlBuffer. */
	position: number;

	constructor(message: string, position: number) {
		super(`${message} (position ${position})`);
		this.name = 'XmlError';
		this.position = position;
	}
}

const NAME = /[^ \t\r\n/>=<"']+/y;

function isSpace(code: number): boolean {
	return code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d;
}

function localName(qname: string): string {
	return qname.slice(qname.lastIndexOf(':') + 1);
}

function expandReference(ref: string): string | undefined {
	switch (ref) {
		case 'lt':
			return '<';
		case 'gt':
			return '>';
		case 'amp':
			return '&';
		case 'quot':
			return '"';
		case 'apos':
			return "'";
	}
	let code = NaN;
	if (/^#[0-9]+$/.test(ref)) code = parseInt(ref.slice(1), 10);
	else if (/^#x[0-9a-fA-F]+$/.test(ref)) code = parseInt(ref.slice(2), 16);
	// Unicode scalar values only: no surrogates, nothing above U+10FFFF.
	if (code <= 0x10ffff && (code < 0xd800 || code > 0xdfff)) return String.fromCodePoint(code);
	return undefined;
}

function decodeReferences(raw: string, offset: number): string {
	let amp = raw.indexOf('&');
	if (amp === -1) return raw;
	let out = '';
	let done = 0;
	while (amp !== -1) {
		const semicolon = raw.indexOf(';', amp);
		const char = semicolon === -1 ? undefined : expandReference(raw.slice(amp + 1, semicolon));
		if (char === undefined) {
			throw new XmlError('Unknown entity or malformed character reference', offset + amp);
		}
		out += raw.slice(done, amp) + char;
		done = semicolon + 1;
		amp = raw.indexOf('&', done);
	}
	return out + raw.slice(done);
}

/**
 * Event reader in linear time. `path` is the reader's live stack (copy it to keep it): it ends with the
 * element for onOpen and onElement, and holds only the ancestors for collect. At a start tag collect
 * runs before onOpen. collect is not asked inside a collected subtree, which arrives whole in one
 * onElement call. maxTextLength also caps attribute values.
 */
export function parseXml(xml: string, handlers: XmlHandlers, limits?: Partial<XmlLimits>): void {
	const maxDepth = limits?.maxDepth ?? DEFAULT_XML_LIMITS.maxDepth;
	const maxAttrs = limits?.maxAttrs ?? DEFAULT_XML_LIMITS.maxAttrs;
	const maxNameLength = limits?.maxNameLength ?? DEFAULT_XML_LIMITS.maxNameLength;
	const maxTextLength = limits?.maxTextLength ?? DEFAULT_XML_LIMITS.maxTextLength;
	const maxElements = limits?.maxElements ?? DEFAULT_XML_LIMITS.maxElements;

	const forbidden = xml.search(/<!(?:DOCTYPE|ENTITY)/);
	if (forbidden !== -1) {
		throw new XmlError('DOCTYPE and ENTITY declarations are not allowed', forbidden);
	}

	const path: string[] = [];
	const qnames: string[] = [];
	const starts: number[] = [];
	const collected: XmlElement[] = [];
	let elements = 0;
	let collectedElements = 0;
	let rootSeen = false;

	function readName(at: number): string {
		NAME.lastIndex = at;
		const match = NAME.exec(xml);
		const qname = match ? match[0] : '';
		if (qname.length > maxNameLength) {
			throw new XmlError(`Name is longer than ${maxNameLength} characters`, at);
		}
		return qname;
	}

	function addText(text: string, at: number): void {
		const top = collected[collected.length - 1];
		if (!top) return;
		if (top.text.length + text.length > maxTextLength) {
			throw new XmlError(`Text is longer than ${maxTextLength} characters`, at);
		}
		top.text += text;
	}

	function text(start: number, end: number): void {
		if (path.length === 0) {
			const offset = xml.slice(start, end).search(/[^ \t\r\n]/);
			if (offset !== -1) throw new XmlError('Text outside the root element', start + offset);
			return;
		}
		if (end - start > maxTextLength) {
			throw new XmlError(`Text is longer than ${maxTextLength} characters`, start);
		}
		addText(decodeReferences(xml.slice(start, end), start), start);
	}

	function cdata(lt: number): number {
		const start = lt + 9;
		const end = xml.indexOf(']]>', start);
		if (end === -1) throw new XmlError('Unterminated CDATA section', lt);
		if (path.length === 0) throw new XmlError('Text outside the root element', lt);
		if (end - start > maxTextLength) {
			throw new XmlError(`Text is longer than ${maxTextLength} characters`, start);
		}
		addText(xml.slice(start, end), start);
		return end + 3;
	}

	function skipPast(terminator: string, from: number, lt: number, what: string): number {
		const end = xml.indexOf(terminator, from);
		if (end === -1) throw new XmlError(`Unterminated ${what}`, lt);
		return end + terminator.length;
	}

	function close(): void {
		const el = collected.pop();
		if (el && collected.length === 0) handlers.onElement?.(el, path);
		path.pop();
		qnames.pop();
		starts.pop();
	}

	function startTag(lt: number): number {
		const qname = readName(lt + 1);
		const name = localName(qname);
		if (!name) throw new XmlError('Malformed start tag', lt);
		if (rootSeen && path.length === 0) throw new XmlError('More than one root element', lt);
		if (path.length >= maxDepth) {
			throw new XmlError(`Elements are nested deeper than ${maxDepth} levels`, lt);
		}
		if (++elements > maxElements) throw new XmlError(`More than ${maxElements} elements`, lt);

		const attrs: Record<string, string> = Object.create(null);
		let attrCount = 0;
		let selfClosing = false;
		let p = lt + 1 + qname.length;
		for (;;) {
			const gap = p;
			while (isSpace(xml.charCodeAt(p))) p++;
			if (p >= xml.length) throw new XmlError('Unclosed start tag', lt);
			if (xml[p] === '>') {
				p += 1;
				break;
			}
			if (xml.startsWith('/>', p)) {
				selfClosing = true;
				p += 2;
				break;
			}
			if (p === gap) throw new XmlError('Malformed start tag', p);
			if (++attrCount > maxAttrs) {
				throw new XmlError(`More than ${maxAttrs} attributes on one element`, p);
			}
			const attrName = readName(p);
			const local = localName(attrName);
			if (!local) throw new XmlError('Malformed attribute', p);
			p += attrName.length;
			while (isSpace(xml.charCodeAt(p))) p++;
			if (xml[p] !== '=') throw new XmlError('Malformed attribute', p);
			p += 1;
			while (isSpace(xml.charCodeAt(p))) p++;
			const quote = xml[p];
			if (quote !== '"' && quote !== "'") throw new XmlError('Malformed attribute', p);
			const end = xml.indexOf(quote, p + 1);
			if (end === -1) throw new XmlError('Unterminated attribute value', p);
			if (end - p - 1 > maxTextLength) {
				throw new XmlError(`Attribute value is longer than ${maxTextLength} characters`, p + 1);
			}
			const value = decodeReferences(xml.slice(p + 1, end), p + 1);
			p = end + 1;
			if (attrName === 'xmlns' || attrName.startsWith('xmlns:')) continue;
			// I12: these keys never land on an object, not even a null-prototype one.
			if (UNSAFE_KEYS.has(local)) continue;
			attrs[local] = value;
		}

		const inside = collected.length > 0;
		if (inside || handlers.collect?.(name, path)) {
			collectedElements = inside ? collectedElements + 1 : 1;
			if (collectedElements > MAX_COLLECTED_ELEMENTS) {
				throw new XmlError(
					`More than ${MAX_COLLECTED_ELEMENTS} elements in one ${collected[0].name}`,
					lt,
				);
			}
			const el: XmlElement = { name, attrs, children: [], text: '' };
			if (inside) collected[collected.length - 1].children.push(el);
			collected.push(el);
		}
		rootSeen = true;
		path.push(name);
		qnames.push(qname);
		starts.push(lt);
		handlers.onOpen?.(name, attrs, path);
		if (selfClosing) close();
		return p;
	}

	function endTag(lt: number): number {
		const qname = readName(lt + 2);
		let p = lt + 2 + qname.length;
		while (isSpace(xml.charCodeAt(p))) p++;
		if (!qname || xml[p] !== '>') throw new XmlError('Malformed closing tag', lt);
		if (path.length === 0) throw new XmlError('Closing tag without an open element', lt);
		if (qname !== qnames[qnames.length - 1]) {
			throw new XmlError('Closing tag does not match the open element', lt);
		}
		close();
		return p + 1;
	}

	let pos = xml.charCodeAt(0) === 0xfeff ? 1 : 0;
	while (pos < xml.length) {
		const lt = xml.indexOf('<', pos);
		const textEnd = lt === -1 ? xml.length : lt;
		if (textEnd > pos) text(pos, textEnd);
		if (lt === -1) break;
		if (xml.startsWith('</', lt)) pos = endTag(lt);
		else if (xml.startsWith('<?', lt)) pos = skipPast('?>', lt + 2, lt, 'processing instruction');
		else if (xml.startsWith('<!--', lt)) pos = skipPast('-->', lt + 4, lt, 'comment');
		else if (xml.startsWith('<![CDATA[', lt)) pos = cdata(lt);
		else if (xml.startsWith('<!', lt)) throw new XmlError('Unsupported markup declaration', lt);
		else pos = startTag(lt);
	}
	if (path.length > 0) throw new XmlError('Unclosed element', starts[starts.length - 1]);
	if (!rootSeen) throw new XmlError('No root element', xml.length);
}
