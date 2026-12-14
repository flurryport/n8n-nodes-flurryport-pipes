import test from 'node:test';
import assert from 'node:assert/strict';

const { guidToBase62 } = await import('../dist/nodes/FlurryPortPipes/base62.js');

// The pairs were written by the FlurryPORT CLI's own encoder, which mirrors the API's.
const pairs = [
  ['11111111-2222-3333-4444-555555555555', '2b1LP5S1oowPKbttuW20rB'],
  ['aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', '7GrMjRfHVQP3QUBZdzBR1e'],
  ['00000000-0000-0000-0000-000000000001', '1szWVIyZES2MJoAMUmjwW'],
  ['00000000-0000-0000-0000-000000000000', '0'],
  ['ffffffff-ffff-ffff-ffff-ffffffffffff', '7n42DGM5Tflk9n8mt7Fhc7'],
  ['3f2504e0-4f89-11d3-9a0c-0305e82c3301', '2GNX169hmf5Mb3wVhAfiK'],
];

test('an id is written for a URL the way the API reads it', () => {
  for (const [guid, base62] of pairs) assert.equal(guidToBase62(guid), base62, guid);
});

test('upper case and no dashes are the same id', () => {
  assert.equal(guidToBase62('3F2504E04F8911D39A0C0305E82C3301'), '2GNX169hmf5Mb3wVhAfiK');
});

test('what is not a GUID is refused', () => {
  assert.throws(() => guidToBase62('not-a-guid'), /Not a GUID/);
  assert.throws(() => guidToBase62('1234'), /Not a GUID/);
});
