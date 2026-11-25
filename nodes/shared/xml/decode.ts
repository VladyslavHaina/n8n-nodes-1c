import { TextDecoder } from 'util';
import { XmlError } from './reader';

const DECLARED_ENCODING = /^<\?xml[^>]*?[ \t\r\n]encoding[ \t\r\n]*=[ \t\r\n]*(["'])([^"']*)\1/;

export function decodeXmlBuffer(buf: Buffer): string {
	if (buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) return buf.toString('utf8', 3);
	if ((buf[0] === 0xff && buf[1] === 0xfe) || (buf[0] === 0xfe && buf[1] === 0xff)) {
		throw new XmlError('UTF-16 XML is not supported; use UTF-8 or windows-1251', 0);
	}
	const declared = DECLARED_ENCODING.exec(buf.toString('latin1', 0, 256));
	const encoding = declared ? declared[2].toLowerCase() : 'utf-8';
	if (encoding === 'utf-8') return buf.toString('utf8');
	if (encoding === 'windows-1251' || encoding === 'cp1251') {
		return new TextDecoder('windows-1251').decode(buf);
	}
	const valueAt = declared ? declared[0].length - declared[2].length - 1 : 0;
	throw new XmlError('Unsupported XML encoding; use UTF-8 or windows-1251', valueAt);
}
