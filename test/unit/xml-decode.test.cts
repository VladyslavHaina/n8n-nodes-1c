import assert from 'node:assert/strict';
import { test } from 'node:test';
import { decodeXmlBuffer } from '../../nodes/shared/xml/decode';
import { parseXml, XmlError, type XmlElement } from '../../nodes/shared/xml/reader';

const BOM = Buffer.from([0xef, 0xbb, 0xbf]);

// Test-only windows-1251 encoder for ASCII and Russian letters.
function cp1251(text: string): Buffer {
	return Buffer.from(
		Array.from(text, (char) => {
			const code = char.charCodeAt(0);
			if (code < 0x80) return code;
			if (code >= 0x410 && code <= 0x44f) return code - 0x350;
			if (char === 'Ё') return 0xa8;
			if (char === 'ё') return 0xb8;
			throw new Error(`No windows-1251 byte for ${char}`);
		}),
	);
}

function rejects(buf: Buffer, message: RegExp, position: number): void {
	assert.throws(
		() => decodeXmlBuffer(buf),
		(err: unknown) => {
			assert.ok(err instanceof XmlError, `expected an XmlError, got ${String(err)}`);
			assert.match(err.message, message);
			assert.equal(err.position, position);
			return true;
		},
	);
}

test('a UTF-8 BOM means UTF-8 and is stripped, whatever the declaration says', () => {
	for (const xml of [
		'<?xml version="1.0" encoding="UTF-8"?><Товар/>',
		'<?xml version="1.0" encoding="windows-1251"?><Товар/>',
		'<Товар/>',
	]) {
		assert.equal(decodeXmlBuffer(Buffer.concat([BOM, Buffer.from(xml)])), xml);
	}
});

test('a UTF-16 BOM is an error', () => {
	rejects(Buffer.from('﻿<a/>', 'utf16le'), /UTF-16 XML is not supported/, 0);
	rejects(Buffer.from([0xfe, 0xff, 0x00, 0x3c, 0x00, 0x61, 0x00, 0x2f, 0x00, 0x3e]), /UTF-16/, 0);
});

test('no declaration, or one without encoding, means UTF-8', () => {
	for (const xml of [
		'<Товар/>',
		'<?xml version="1.0"?><Товар/>',
		'<?xml version="1.0" standalone="yes"?><Товар/>',
		'',
	]) {
		assert.equal(decodeXmlBuffer(Buffer.from(xml)), xml);
	}
});

test('utf-8 in any case and with either quote means UTF-8', () => {
	for (const declaration of [
		'<?xml version="1.0" encoding="utf-8"?>',
		"<?xml version='1.0' encoding='UTF-8'?>",
		'<?xml version="1.0"\n  encoding = "Utf-8" ?>',
	]) {
		const xml = `${declaration}<Товар/>`;
		assert.equal(decodeXmlBuffer(Buffer.from(xml)), xml);
	}
});

test('windows-1251 and cp1251 in any case decode as windows-1251', () => {
	for (const declaration of [
		'<?xml version="1.0" encoding="windows-1251"?>',
		"<?xml version='1.0' encoding='WINDOWS-1251'?>",
		'<?xml version="1.0" encoding="cp1251"?>',
		'<?xml version="1.0" encoding="CP1251" standalone="yes"?>',
	]) {
		const xml = `${declaration}<Товар Наименование="Ёлка ёлочная"/>`;
		assert.equal(decodeXmlBuffer(cp1251(xml)), xml);
	}
});

test('a windows-1251 CommerceML file decodes and parses with Cyrillic names and a namespace', () => {
	const xml =
		'<?xml version="1.0" encoding="windows-1251"?>\n' +
		'<КоммерческаяИнформация xmlns="urn:1C.ru:commerceml_2" ВерсияСхемы="2.05">' +
		'<Каталог><Товары><Товар><Наименование>Стол ёлочный</Наименование></Товар></Товары></Каталог>' +
		'</КоммерческаяИнформация>';
	const products: XmlElement[] = [];
	parseXml(decodeXmlBuffer(cp1251(xml)), {
		collect: (name) => name === 'Товар',
		onElement: (el) => products.push(el),
	});
	assert.equal(products.length, 1);
	assert.equal(products[0].children[0].name, 'Наименование');
	assert.equal(products[0].children[0].text, 'Стол ёлочный');
});

test('any other declared encoding is an error at the position of its name', () => {
	for (const name of ['koi8-r', 'utf-16', 'ISO-8859-1', 'utf8', 'windows-1252', '']) {
		const declaration = `<?xml version="1.0" encoding="${name}"?>`;
		rejects(
			Buffer.from(`${declaration}<a/>`),
			/Unsupported XML encoding; use UTF-8 or windows-1251/,
			declaration.indexOf(`"${name}"`) + 1,
		);
	}
});

test('only a declaration at the start, within the first 256 bytes, sets the encoding', () => {
	for (const xml of [
		`<?xml version="1.0"${' '.repeat(256)} encoding="windows-1251"?><Товар/>`,
		' <?xml version="1.0" encoding="koi8-r"?><Товар/>',
		'<Товар encoding="koi8-r"/>',
	]) {
		assert.equal(decodeXmlBuffer(Buffer.from(xml)), xml);
	}
});
