import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
	DEFAULT_XML_LIMITS,
	parseXml,
	XmlError,
	type XmlElement,
	type XmlHandlers,
	type XmlLimits,
} from '../../nodes/shared/xml/reader';

interface PlainElement {
	name: string;
	attrs: Record<string, string>;
	text: string;
	children: PlainElement[];
}

// Attribute maps have no prototype, so copy them before deepEqual.
function plain(el: XmlElement): PlainElement {
	return { name: el.name, attrs: { ...el.attrs }, text: el.text, children: el.children.map(plain) };
}

function tree(xml: string, limits?: Partial<XmlLimits>): XmlElement {
	let root: XmlElement | undefined;
	parseXml(xml, { collect: () => true, onElement: (el) => (root = el) }, limits);
	assert.ok(root);
	return root;
}

function collectNamed(xml: string, name: string): Array<{ el: XmlElement; path: string[] }> {
	const found: Array<{ el: XmlElement; path: string[] }> = [];
	parseXml(xml, {
		collect: (candidate) => candidate === name,
		onElement: (el, path) => found.push({ el, path: [...path] }),
	});
	return found;
}

function rejects(
	xml: string,
	message: RegExp,
	position: number,
	limits?: Partial<XmlLimits>,
	handlers: XmlHandlers = {},
): void {
	assert.throws(
		() => parseXml(xml, handlers, limits),
		(err: unknown) => {
			assert.ok(err instanceof XmlError, `expected an XmlError, got ${String(err)}`);
			assert.match(err.message, message);
			assert.equal(err.position, position);
			return true;
		},
	);
}

test('events come in the documented order with the documented paths', () => {
	const events: string[] = [];
	parseXml('<a><b x="1"/><c><d/></c></a>', {
		onOpen: (name, _attrs, path) => events.push(`open ${name} [${path.join('/')}]`),
		collect: (name, path) => {
			events.push(`collect ${name} [${path.join('/')}]`);
			return name === 'c';
		},
		onElement: (el, path) => events.push(`element ${el.name} [${path.join('/')}]`),
	});
	assert.deepEqual(events, [
		'collect a []',
		'open a [a]',
		'collect b [a]',
		'open b [a/b]',
		'collect c [a]',
		'open c [a/c]',
		'open d [a/c/d]',
		'element c [a/c]',
	]);
});

test('builds only the subtrees that collect asks for', () => {
	const xml =
		'<root><skip><item id="1">one<sub k="v">two</sub>three</item></skip><item id="2"/></root>';
	const found = collectNamed(xml, 'item');
	assert.deepEqual(
		found.map(({ el, path }) => ({ el: plain(el), path })),
		[
			{
				path: ['root', 'skip', 'item'],
				el: {
					name: 'item',
					attrs: { id: '1' },
					text: 'onethree',
					children: [{ name: 'sub', attrs: { k: 'v' }, text: 'two', children: [] }],
				},
			},
			{ path: ['root', 'item'], el: { name: 'item', attrs: { id: '2' }, text: '', children: [] } },
		],
	);

	let elementCalls = 0;
	parseXml(xml, { onElement: () => elementCalls++ });
	assert.equal(elementCalls, 0);

	const whole = tree(xml);
	assert.equal(whole.name, 'root');
	assert.equal(whole.children[0].children[0].children[0].text, 'two');
});

test('names are local names and namespace declarations are skipped', () => {
	const root = tree(
		'<edmx:Edmx xmlns:edmx="urn:edmx" Version="1.0">' +
			'<edmx:DataServices xmlns:m="urn:m" m:DataServiceVersion="3.0">' +
			'<Schema xmlns="urn:edm" Namespace="StandardODATA"/>' +
			'</edmx:DataServices></edmx:Edmx>',
	);
	assert.deepEqual(plain(root), {
		name: 'Edmx',
		attrs: { Version: '1.0' },
		text: '',
		children: [
			{
				name: 'DataServices',
				attrs: { DataServiceVersion: '3.0' },
				text: '',
				children: [
					{ name: 'Schema', attrs: { Namespace: 'StandardODATA' }, text: '', children: [] },
				],
			},
		],
	});
});

test('reads Cyrillic element and attribute names in a CommerceML namespace', () => {
	const xml =
		'<?xml version="1.0" encoding="UTF-8"?>\n' +
		'<КоммерческаяИнформация xmlns="urn:1C.ru:commerceml_2" xmlns:xs="http://www.w3.org/2001/XMLSchema"' +
		' ВерсияСхемы="2.05" ДатаФормирования="2026-11-24T10:00:00">\n' +
		'<Каталог СодержитТолькоИзменения="false"><Товары>' +
		'<Товар><Ид>abc#1</Ид><Наименование>Mașină &amp; Ко</Наименование></Товар>' +
		'</Товары></Каталог></КоммерческаяИнформация>';
	let rootAttrs: Record<string, string> = {};
	const products: PlainElement[] = [];
	const paths: string[][] = [];
	parseXml(xml, {
		onOpen: (name, attrs) => {
			if (name === 'КоммерческаяИнформация') rootAttrs = { ...attrs };
		},
		collect: (name) => name === 'Товар',
		onElement: (el, path) => {
			products.push(plain(el));
			paths.push([...path]);
		},
	});
	assert.deepEqual(rootAttrs, { ВерсияСхемы: '2.05', ДатаФормирования: '2026-11-24T10:00:00' });
	assert.deepEqual(paths, [['КоммерческаяИнформация', 'Каталог', 'Товары', 'Товар']]);
	assert.deepEqual(products, [
		{
			name: 'Товар',
			attrs: {},
			text: '',
			children: [
				{ name: 'Ид', attrs: {}, text: 'abc#1', children: [] },
				{ name: 'Наименование', attrs: {}, text: 'Mașină & Ко', children: [] },
			],
		},
	]);
});

test('attribute maps have no prototype and never hold __proto__, constructor or prototype', () => {
	let attrs: Record<string, string> | undefined;
	parseXml('<a __proto__="x" constructor="y" prototype="z" p:__proto__="w" toString="t" ok="1"/>', {
		onOpen: (_name, map) => (attrs = map),
	});
	assert.ok(attrs);
	assert.equal(Object.getPrototypeOf(attrs), null);
	assert.deepEqual(Object.keys(attrs), ['toString', 'ok']);
	assert.equal(attrs.toString, 't');
	assert.equal(Object.prototype.hasOwnProperty.call(attrs, '__proto__'), false);
});

test('element text is its own text, concatenated, decoded and not trimmed', () => {
	const root = tree('<a> x &amp; <b>y</b> z <![CDATA[ <c>&amp; ]]>\n</a>');
	assert.equal(root.text, ' x &  z  <c>&amp; \n');
	assert.equal(root.children[0].text, 'y');
});

test('supports the declaration, comments, processing instructions, CDATA, self-closing tags, both quotes and whitespace', () => {
	const xml =
		'<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<!-- head -->\n<?app data?>\n' +
		'<a\n\tone="1"\r\n\ttwo = \'say "hi"\'\n>t<!-- inside -->e<?pi x?>x<![CDATA[t]]>' +
		'<b/><c /><d\t></d\n></a>\n<!-- tail --><?tail?>\n';
	assert.deepEqual(plain(tree(xml)), {
		name: 'a',
		attrs: { one: '1', two: 'say "hi"' },
		text: 'text',
		children: [
			{ name: 'b', attrs: {}, text: '', children: [] },
			{ name: 'c', attrs: {}, text: '', children: [] },
			{ name: 'd', attrs: {}, text: '', children: [] },
		],
	});
});

test('accepts a leading byte order mark', () => {
	assert.equal(tree('\ufeff<?xml version="1.0"?><a/>').name, 'a');
});

test('rejects DOCTYPE and ENTITY anywhere', () => {
	const laughs =
		'<?xml version="1.0"?><!DOCTYPE lolz [<!ENTITY lol "lol"><!ENTITY lol2 "&lol;&lol;">]>' +
		'<lolz>&lol2;</lolz>';
	for (const xml of [
		laughs,
		'<!DOCTYPE a SYSTEM "file:///etc/passwd"><a/>',
		'<a><!ENTITY x "y"></a>',
		'<a/><!DOCTYPE a>',
		'<a><!-- <!DOCTYPE a> --></a>',
		'<a><![CDATA[<!ENTITY x "y">]]></a>',
		'<a b="<!DOCTYPE"/>',
	]) {
		rejects(
			xml,
			/DOCTYPE and ENTITY declarations are not allowed/,
			xml.search(/<!(DOCTYPE|ENTITY)/),
		);
	}
});

test('rejects other markup declarations', () => {
	rejects('<a><!ELEMENT a ANY></a>', /Unsupported markup declaration/, 3);
	rejects('<!doctype html><a/>', /Unsupported markup declaration/, 0);
	rejects('<a><![INCLUDE[x]]></a>', /Unsupported markup declaration/, 3);
});

test('expands the five XML entities and numeric references in text and attributes', () => {
	const root = tree(
		'<a v="&lt;&gt;&amp;&quot;&apos;&#65;&#x42;&#x0043;&#0000068;">' +
			'&lt;&gt;&amp;&quot;&apos; &#1058;&#x43e; &#x1F600; &amp;lt; &#0; &#x10FFFF;</a>',
	);
	assert.equal(root.attrs.v, '<>&"\'ABCD');
	assert.equal(root.text, '<>&"\' То \u{1F600} &lt; \u0000 \u{10FFFF}');
});

test('rejects every other entity or character reference at its position', () => {
	for (const ref of [
		'&nbsp;',
		'&foo;',
		'&LT;',
		'&constructor;',
		'&__proto__;',
		'&#xD800;',
		'&#xDFFF;',
		'&#x110000;',
		'&#1114112;',
		'&#X41;',
		'&#;',
		'&#x;',
		'&#-1;',
		'&#12a;',
		'& ;',
		'&lt',
		'&',
	]) {
		rejects(`<a>ok${ref}</a>`, /Unknown entity or malformed character reference/, 5);
		rejects(`<a v="ok${ref}"/>`, /Unknown entity or malformed character reference/, 8);
	}
});

test('default limits are those of section 11.2', () => {
	assert.deepEqual(DEFAULT_XML_LIMITS, {
		maxDepth: 64,
		maxAttrs: 64,
		maxNameLength: 256,
		maxTextLength: 4 * 1024 * 1024,
		maxElements: 10000000,
	});
});

test('caps the depth', () => {
	const nested = (depth: number) => '<e>'.repeat(depth) + '</e>'.repeat(depth);
	parseXml(nested(64), {});
	rejects(nested(65), /Elements are nested deeper than 64 levels/, 64 * 3);
	rejects(nested(3), /Elements are nested deeper than 2 levels/, 2 * 3, { maxDepth: 2 });
});

test('a partial limits object keeps the other defaults', () => {
	const nested = (depth: number) => '<e>'.repeat(depth) + '</e>'.repeat(depth);
	parseXml(nested(64), {}, { maxDepth: undefined, maxAttrs: 1 });
	rejects(nested(65), /nested deeper than 64/, 64 * 3, { maxAttrs: 1 });
	rejects(`<${'n'.repeat(257)}/>`, /Name is longer than 256 characters/, 1, { maxDepth: 2 });
});

test('caps the attributes of one element', () => {
	const tag = (count: number) =>
		`<a${Array.from({ length: count }, (_, i) => ` a${i}="${i}"`).join('')}/>`;
	parseXml(tag(64), {});
	rejects(tag(65), /More than 64 attributes on one element/, tag(65).indexOf(' a64=') + 1);
	rejects(tag(3), /More than 2 attributes/, tag(3).indexOf(' a2=') + 1, { maxAttrs: 2 });
});

test('caps the length of element and attribute names', () => {
	const name = 'n'.repeat(256);
	parseXml(`<${name} ${name}="1"></${name}>`, {});
	rejects(`<${name}x/>`, /Name is longer than 256 characters/, 1);
	rejects(`<a ${name}x="1"/>`, /Name is longer than 256 characters/, 3);
	rejects(`<a></${name}x>`, /Name is longer than 256 characters/, 5);
	rejects('<abcd/>', /Name is longer than 3 characters/, 1, { maxNameLength: 3 });
});

test('caps each text node and each attribute value', () => {
	const max = 4 * 1024 * 1024;
	assert.equal(tree(`<a>${'x'.repeat(max)}</a>`).text.length, max);
	rejects(`<a>${'x'.repeat(max + 1)}</a>`, /Text is longer than 4194304 characters/, 3);
	rejects('<a>abcdef</a>', /Text is longer than 5 characters/, 3, { maxTextLength: 5 });
	rejects('<a><![CDATA[abcdef]]></a>', /Text is longer than 5 characters/, 12, {
		maxTextLength: 5,
	});
	rejects('<a v="abcdef"/>', /Attribute value is longer than 5 characters/, 6, {
		maxTextLength: 5,
	});
	parseXml('<a v="abcde">abcde<![CDATA[abcde]]>abcde</a>', {}, { maxTextLength: 5 });
});

test('caps the number of elements', () => {
	parseXml('<a><b/><c/></a>', {}, { maxElements: 3 });
	rejects('<a><b/><c/><d/></a>', /More than 3 elements/, 11, { maxElements: 3 });
});

test('caps the elements of one collected subtree at 100000', () => {
	const collectA: XmlHandlers = { collect: (name) => name === 'a' };
	const subtree = (children: number) => `<a>${'<x/>'.repeat(children)}</a>`;
	parseXml(`<r>${subtree(99999)}</r>`, collectA);
	rejects(
		`<r>${subtree(100000)}</r>`,
		/More than 100000 elements in one a/,
		6 + 4 * 99999,
		undefined,
		collectA,
	);
	// Each subtree counts on its own, and elements outside a collected one do not count.
	parseXml(`<r>${subtree(99999)}${subtree(99999)}${'<x/>'.repeat(100000)}</r>`, collectA);
});

test('the collected subtree cap counts nested descendants, not only children', () => {
	const collectA: XmlHandlers = { collect: (name) => name === 'a' };
	// a, w and 99999 grandchildren: element 100001 is the last <x/>.
	rejects(
		`<r><a><w>${'<x/>'.repeat(99999)}</w></a></r>`,
		/More than 100000 elements in one a/,
		9 + 4 * 99998,
		undefined,
		collectA,
	);
});

test('caps the text of one collected element across its text nodes', () => {
	const max = 4 * 1024 * 1024;
	const all: XmlHandlers = { collect: () => true };
	rejects(
		`<a>${'x'.repeat(max)}<!---->x</a>`,
		/Text is longer than 4194304 characters/,
		3 + max + 7,
		undefined,
		all,
	);
	assert.equal(tree('<a>ab<!---->c<![CDATA[de]]></a>', { maxTextLength: 5 }).text, 'abcde');
	rejects(
		'<a>abc<!---->def</a>',
		/Text is longer than 5 characters/,
		13,
		{ maxTextLength: 5 },
		all,
	);
	rejects(
		'<a>abc<![CDATA[def]]></a>',
		/Text is longer than 5 characters/,
		15,
		{ maxTextLength: 5 },
		all,
	);
});

test('rejects mismatched, unclosed and stray tags with the position', () => {
	rejects('<a><b></a>', /Closing tag does not match the open element/, 6);
	rejects('<x:a></y:a>', /Closing tag does not match the open element/, 5);
	rejects('<a><b>', /Unclosed element/, 3);
	rejects('<a>text', /Unclosed element/, 0);
	rejects('</a>', /Closing tag without an open element/, 0);
	rejects('<a/></a>', /Closing tag without an open element/, 4);
	rejects('<a', /Unclosed start tag/, 0);
	rejects('<a><b c="1"', /Unclosed start tag/, 3);
	rejects('<a></a', /Malformed closing tag/, 3);
	rejects('<a></a b>', /Malformed closing tag/, 3);
});

test('needs exactly one root element and no text outside it', () => {
	const commentOnly = '<?xml version="1.0"?><!-- only a comment -->';
	rejects('', /No root element/, 0);
	rejects(' \n\t', /No root element/, 3);
	rejects(commentOnly, /No root element/, commentOnly.length);
	rejects('<a/><b/>', /More than one root element/, 4);
	rejects('<a/>tail', /Text outside the root element/, 4);
	rejects('  lead<a/>', /Text outside the root element/, 2);
	rejects('<a/><![CDATA[x]]>', /Text outside the root element/, 4);
	parseXml(' \r\n<a/>\n<!-- c --><?pi?>\t', {});
});

test('rejects malformed start tags and attributes with the position', () => {
	rejects('< a/>', /Malformed start tag/, 0);
	rejects('<a:/>', /Malformed start tag/, 0);
	rejects('<a>1 < 2</a>', /Malformed start tag/, 5);
	rejects('<a b="1"c="2"/>', /Malformed start tag/, 8);
	rejects('<a b/>', /Malformed attribute/, 4);
	rejects('<a b=1/>', /Malformed attribute/, 5);
	rejects('<a b:="1"/>', /Malformed attribute/, 3);
	rejects('<a ="1"/>', /Malformed attribute/, 3);
	rejects('<a b="1/>', /Unterminated attribute value/, 5);
});

test('rejects unterminated comments, CDATA sections and processing instructions', () => {
	rejects('<a><!-- x</a>', /Unterminated comment/, 3);
	rejects('<a><![CDATA[x</a>', /Unterminated CDATA section/, 3);
	rejects('<?xml version="1.0"<a/>', /Unterminated processing instruction/, 0);
});

test('XmlError carries the position in the property and in the message', () => {
	assert.throws(
		() => parseXml('<a><b></a>', {}),
		(err: unknown) => {
			assert.ok(err instanceof XmlError);
			assert.ok(err instanceof Error);
			assert.equal(err.name, 'XmlError');
			assert.equal(err.position, 6);
			assert.equal(err.message, 'Closing tag does not match the open element (position 6)');
			return true;
		},
	);
});

// EDMX-shaped like a Trade Management $metadata; the only "&" is at the very end, so a search that
// is not bounded to the current text would scan the rest of the document for every text node.
function edmxLike(entityTypes: number): string {
	const parts = [
		'<?xml version="1.0" encoding="UTF-8"?>\n',
		'<edmx:Edmx xmlns:edmx="http://schemas.microsoft.com/ado/2007/06/edmx" Version="1.0">\n',
		'<edmx:DataServices xmlns:m="urn:m" m:DataServiceVersion="3.0">\n',
		'<Schema xmlns="http://schemas.microsoft.com/ado/2009/11/edm" Namespace="StandardODATA">\n',
	];
	for (let i = 0; i < entityTypes; i++) {
		parts.push(
			`\t<EntityType Name="Catalog_Товар${i}">\n\t\t<Key>\n\t\t\t<PropertyRef Name="Ref_Key"/>\n\t\t</Key>\n`,
		);
		for (let j = 0; j < 20; j++) {
			parts.push(`\t\t<Property Name="Реквизит${j}" Type="Edm.String" Nullable="true"/>\n`);
		}
		parts.push(`\t\t<!-- ${i} -->\n\t</EntityType>\n`);
	}
	parts.push(
		'\t<EntityType Name="Last" Note="a &amp; b"><Documentation>a &amp; b</Documentation></EntityType>\n',
		'</Schema>\n</edmx:DataServices>\n</edmx:Edmx>\n',
	);
	return parts.join('');
}

// A synchronous parse cannot be stopped by a test timeout, so the handlers enforce the deadline.
function fastestParseMs(xml: string, deadlineMs: number): number {
	let best = Infinity;
	for (let run = 0; run < 3; run++) {
		const started = process.hrtime.bigint();
		const elapsedMs = () => Number(process.hrtime.bigint() - started) / 1e6;
		let opened = 0;
		parseXml(xml, {
			onOpen: () => {
				if (++opened % 1000 === 0 && elapsedMs() > deadlineMs) {
					throw new Error(`parsing ${xml.length} characters took over ${deadlineMs} ms`);
				}
			},
			collect: (name) => name === 'EntityType',
		});
		best = Math.min(best, elapsedMs());
	}
	return best;
}

test('parses a large generated document in linear time', () => {
	const small = edmxLike(3000);
	const large = edmxLike(12000);
	assert.ok(Buffer.byteLength(large) > 16.8 * 1024 * 1024, 'the document is at least 16.8 MB');

	const smallMs = fastestParseMs(small, 5000);
	const largeMs = fastestParseMs(large, 10000);
	assert.ok(
		largeMs < 10 * Math.max(smallMs, 1),
		`4 times the input took ${largeMs} ms against ${smallMs} ms`,
	);

	let entityTypes = 0;
	let properties = 0;
	let lastNote = '';
	parseXml(large, {
		collect: (name) => name === 'EntityType',
		onElement: (el) => {
			entityTypes++;
			properties += el.children.filter((child) => child.name === 'Property').length;
			lastNote = el.attrs.Note ?? lastNote;
		},
	});
	assert.equal(entityTypes, 12001);
	assert.equal(properties, 12000 * 20);
	assert.equal(lastNote, 'a & b');
});
