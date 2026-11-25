import assert from 'node:assert/strict';
import { test } from 'node:test';
import { uuidFromKey } from '../../nodes/shared/uuid';

test('uuidFromKey gives the golden values', () => {
	assert.equal(uuidFromKey(''), 'e3b0c442-98fc-1c14-9afb-f4c8996fb924');
	assert.equal(uuidFromKey('abc'), 'ba7816bf-8f01-1fea-8141-40de5dae2223');
	assert.equal(
		uuidFromKey('Document_ЗаказКлиента\nshop-1001'),
		'5c0f5475-c995-1e80-9ae0-bcc0b4c388ec',
	);
});

test('uuidFromKey sets version 1 and the RFC 4122 variant', () => {
	for (let i = 0; i < 256; i++) {
		assert.match(
			uuidFromKey(`key-${i}`),
			/^[0-9a-f]{8}-[0-9a-f]{4}-1[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
		);
	}
});
