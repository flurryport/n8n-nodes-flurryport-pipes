import test from 'node:test';
import assert from 'node:assert/strict';
import { FakeFlurryPort, pollContext, executeContext } from './fake.mjs';

const { FlurryPortPipesTrigger } = await import('../dist/nodes/FlurryPortPipes/FlurryPortPipesTrigger.node.js');
const { FlurryPortPipes } = await import('../dist/nodes/FlurryPortPipes/FlurryPortPipes.node.js');

const trigger = new FlurryPortPipesTrigger();
const node = new FlurryPortPipes();
const run = async (api, opts) => (await node.execute.call(executeContext(api, opts)))[0];
const bodies = (items) => items.map((i) => i.json.body.n);
const HOUR = 3600;

test('what the trigger left in FlurryPORT comes out of the Pipes node in order, and only that', async () => {
  const api = new FakeFlurryPort();
  const params = { whenHeld: 'hold' };
  const state = {};
  api.add({ body: { n: 0 }, agoSeconds: 5 * HOUR });
  await trigger.poll.call(pollContext(api, { state, params }));
  api.add({ body: { n: 1 }, agoSeconds: 3 * HOUR });
  api.add({ agoSeconds: 3 * HOUR - 1, rejected: 'daily_cap' });
  api.add({ body: { n: 3 }, agoSeconds: 2 * HOUR });
  api.add({ body: { n: 4 }, agoSeconds: 20 });
  const [, held] = await trigger.poll.call(pollContext(api, { state, params }));

  const out = await run(api, {
    items: held,
    params: { options: { fromCursor: (item) => item.json.fromCursor, untilCursor: (item) => item.json.untilCursor } },
  });

  assert.deepEqual(bodies(out), [1, 3], 'not the one before the trigger started, not the refused one, not the one that arrived since');
  assert.deepEqual(out[0].pairedItem, { item: 0 });
  assert.equal(out[0].json.flurryport.heldWhileAway, true);
  assert.deepEqual(Object.keys(out[0].json), ['webhookUrl', 'headers', 'params', 'query', 'body', 'flurryport'], 'the same shape the trigger hands over');
});

test('with no cursors it reads everything the endpoint holds, page after page', async () => {
  const api = new FakeFlurryPort();
  for (let i = 0; i < 230; i++) api.add({ body: { n: i + 1 }, agoSeconds: 1000 - i });

  const out = await run(api);

  assert.equal(out.length, 230);
  assert.deepEqual(bodies(out).slice(0, 3), [1, 2, 3]);
  assert.equal(out[229].json.body.n, 230);
  const lists = api.calls.filter((c) => c.qs.after !== undefined);
  assert.deepEqual(lists.map((c) => c.qs.after), ['start', 'c100', 'c200']);
  assert.equal(lists[0].qs.settleSeconds, 0);
});

test('a limit stops the fetch at that many events', async () => {
  const api = new FakeFlurryPort();
  for (let i = 0; i < 10; i++) api.add({ body: { n: i + 1 } });

  const out = await run(api, { params: { returnAll: false, limit: 4 } });

  assert.deepEqual(bodies(out), [1, 2, 3, 4]);
});

test('each input item is fetched on its own and its events are paired with it', async () => {
  const api = new FakeFlurryPort();
  for (let i = 0; i < 4; i++) api.add({ body: { n: i + 1 } });
  const items = [{ json: { fromCursor: 'start', untilCursor: 'c2' } }, { json: { fromCursor: 'c2', untilCursor: 'c4' } }];

  const out = await run(api, { items, params: { options: { fromCursor: (item) => item.json.fromCursor, untilCursor: (item) => item.json.untilCursor } } });

  assert.deepEqual(bodies(out), [1, 2, 3, 4]);
  assert.deepEqual(out.map((o) => o.pairedItem.item), [0, 0, 1, 1]);
});

test('raw body rides along as a file', async () => {
  const api = new FakeFlurryPort();
  api.add({ raw: Buffer.from('{"a": 1}') });

  const out = await run(api, { params: { options: { rawBody: true } } });

  assert.equal(Buffer.from(out[0].binary.data.data, 'base64').toString(), '{"a": 1}');
});

test('a token that is not accepted says what to fix; with continue on fail it is written on an item', async () => {
  const api = new FakeFlurryPort();
  api.add();
  api.listFault = 401;

  await assert.rejects(() => run(api), /did not accept the access token/);

  const out = await run(api, { continueOnFail: true });
  assert.equal(out.length, 1);
  assert.match(out[0].json.error, /did not accept the access token/);
  assert.deepEqual(out[0].pairedItem, { item: 0 });
});

test('a capture that cannot be read stops the fetch there, so nothing comes out of order', async () => {
  const api = new FakeFlurryPort();
  api.add();
  const second = api.add();
  api.add();
  api.readFaults.set(second, { status: 500 });

  await assert.rejects(() => run(api), /could not answer just now/);

  const out = await run(api, { continueOnFail: true });
  assert.deepEqual(out.map((o) => o.json.body?.n ?? 'stopped'), [1, 'stopped']);
});

test('the node can be used as a tool and is not a trigger', () => {
  assert.equal(node.description.usableAsTool, true);
  assert.equal(node.description.polling, undefined);
  assert.equal(node.description.inputs.length, 1);
});
