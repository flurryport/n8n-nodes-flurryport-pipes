import test from 'node:test';
import assert from 'node:assert/strict';

const { headersOf, queryOf, bodyOf, receivedAtMs, receivedAtIso, eventItem, accepted } = await import('../dist/nodes/FlurryPortPipes/events.js');

test('headers come out as the Webhook trigger gives them: lower-case names, one string each', () => {
  const stored = JSON.stringify({ 'Content-Type': ['application/json'], 'X-Shopify-Hmac-Sha256': ['abc'], Accept: ['a', 'b'] });
  assert.deepEqual(headersOf(stored), { 'content-type': 'application/json', 'x-shopify-hmac-sha256': 'abc', accept: 'a, b' });
});

test('headers that cannot be read give an empty object', () => {
  assert.deepEqual(headersOf(null), {});
  assert.deepEqual(headersOf('not json'), {});
  assert.deepEqual(headersOf('[1,2]'), {});
});

test('the query string is an object, with or without its question mark; a repeated name is a list', () => {
  assert.deepEqual(queryOf('?a=1&b=two%20words'), { a: '1', b: 'two words' });
  assert.deepEqual(queryOf('tag=x&tag=y'), { tag: ['x', 'y'] });
  assert.deepEqual(queryOf(null), {});
  assert.deepEqual(queryOf(''), {});
});

test('a JSON body is parsed, a form is an object, other text is text', () => {
  assert.deepEqual(bodyOf(Buffer.from('{"id":7,"lines":[1,2]}'), 'application/json; charset=utf-8'), { id: 7, lines: [1, 2] });
  assert.deepEqual(bodyOf(Buffer.from('a=1&b=2'), 'application/x-www-form-urlencoded'), { a: '1', b: '2' });
  assert.equal(bodyOf(Buffer.from('hello'), 'text/plain'), 'hello');
  assert.deepEqual(bodyOf(Buffer.from('{"id":7}'), null), { id: 7 }, 'JSON sent without a content type is still parsed');
  assert.equal(bodyOf(Buffer.from('{not json'), 'application/json'), '{not json', 'what says JSON and is not stays text');
});

test('an empty body and bytes that are not text give an empty object', () => {
  assert.deepEqual(bodyOf(Buffer.alloc(0), 'application/json'), {});
  assert.deepEqual(bodyOf(Buffer.from([0xff, 0xfe, 0x00, 0x80]), 'application/octet-stream'), {});
});

test('a time with no zone mark is read as UTC, not as local time', () => {
  const utc = Date.UTC(2026, 11, 8, 12, 0, 0, 123);
  assert.equal(receivedAtMs('2026-12-08T12:00:00.123'), utc);
  assert.equal(receivedAtMs('2026-12-08T12:00:00.123Z'), utc);
  assert.equal(receivedAtMs('2026-12-08T05:00:00.123-07:00'), utc);
  assert.equal(receivedAtIso('2026-12-08T12:00:00.1234567'), '2026-12-08T12:00:00.123Z');
});

test('an event item has the Webhook trigger shape and says how long it waited', () => {
  const now = Date.UTC(2026, 11, 8, 12, 30, 0);
  const detail = {
    Id: '00000000-0000-0000-0000-000000000001',
    HttpMethod: 'POST',
    Headers: JSON.stringify({ 'Stripe-Signature': ['t=1,v1=abc'] }),
    QueryString: '?source=shop',
    ContentType: 'application/json',
    CreatedAt: '2026-12-08T12:00:00',
    ProviderHint: 'stripe',
    ProviderEventType: 'invoice.paid',
    BodyBytes: Buffer.from('{"type":"invoice.paid"}').toString('base64'),
  };

  const item = eventItem(detail, now, 15 * 60_000);

  assert.deepEqual(item.headers, { 'stripe-signature': 't=1,v1=abc' });
  assert.deepEqual(item.params, {});
  assert.deepEqual(item.query, { source: 'shop' });
  assert.deepEqual(item.body, { type: 'invoice.paid' });
  assert.deepEqual(item.flurryport, {
    captureId: '1szWVIyZES2MJoAMUmjwW',
    receivedAt: '2026-12-08T12:00:00.000Z',
    method: 'POST',
    contentType: 'application/json',
    provider: 'stripe',
    eventType: 'invoice.paid',
    waitedSeconds: 1800,
    heldWhileAway: true,
  });
  assert.equal(eventItem(detail, now, 60 * 60_000).flurryport.heldWhileAway, false, 'under the threshold it was not held');
});

test('rows FlurryPORT refused are not handed to a workflow', () => {
  const rows = [{ Id: 'a', CreatedAt: 'x' }, { Id: 'b', CreatedAt: 'x', RejectionReason: 'rate_limited' }, { Id: 'c', CreatedAt: 'x', RejectionReason: null }];
  assert.deepEqual(accepted(rows).map((r) => r.Id), ['a', 'c']);
});
