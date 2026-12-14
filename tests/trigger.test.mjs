import test from 'node:test';
import assert from 'node:assert/strict';
import { FakeFlurryPort, pollContext, ENDPOINT, PROJECT } from './fake.mjs';

const { FlurryPortPipesTrigger } = await import('../dist/nodes/FlurryPortPipes/FlurryPortPipesTrigger.node.js');

const node = new FlurryPortPipesTrigger();
const poll = (api, opts) => node.poll.call(pollContext(api, opts));
const bodies = (items) => items.map((i) => i.json.body.n);
const HOUR = 3600;

/** A trigger that has already made its first poll, so the next one reads what arrives. */
async function started(api, params = {}) {
  const state = {};
  assert.equal(await poll(api, { state, params }), null);
  return state;
}

test('the node declares a polling trigger with two named outputs and no inputs', () => {
  const d = node.description;
  assert.equal(d.polling, true);
  assert.deepEqual(d.inputs, []);
  assert.equal(d.outputs.length, 2);
  assert.deepEqual(d.outputNames, ['Events', 'Held While Away']);
  assert.match(d.name, /Trigger$/);
  assert.equal(d.usableAsTool, undefined);
});

test('the first poll starts from now: what the endpoint already holds is not replayed', async () => {
  const api = new FakeFlurryPort();
  api.add();
  api.add();
  const state = {};

  assert.equal(await poll(api, { state }), null);
  assert.equal(state.cursor, 'c2');
  assert.equal(state.endpointId, ENDPOINT);
  assert.equal(await poll(api, { state }), null, 'and the next poll has nothing new');
});

test('the first poll on an endpoint that holds nothing reads from its first capture afterwards', async () => {
  const api = new FakeFlurryPort();
  const state = await started(api);
  assert.equal(state.cursor, 'start');

  api.add();
  const [events] = await poll(api, { state });
  assert.deepEqual(bodies(events), [1]);
});

test('what arrives is handed over oldest first, in the Webhook trigger shape, once', async () => {
  const api = new FakeFlurryPort();
  const state = await started(api);
  api.add({ body: { n: 1 }, headers: { 'X-Shop': ['a'] }, query: '?x=1', agoSeconds: 30 });
  api.add({ body: { n: 2 }, agoSeconds: 20 });
  api.add({ body: { n: 3 }, agoSeconds: 10 });

  const [events, held] = await poll(api, { state });

  assert.deepEqual(bodies(events), [1, 2, 3]);
  assert.deepEqual(events[0].json.headers, { 'x-shop': 'a' });
  assert.deepEqual(events[0].json.query, { x: '1' });
  assert.deepEqual(events[0].json.params, {});
  assert.equal(events[0].json.flurryport.heldWhileAway, false);
  assert.equal(events[0].binary, undefined);
  assert.deepEqual(held, [], 'nothing waited long enough to be called held');
  assert.equal(state.cursor, 'c3');
  assert.equal(await poll(api, { state }), null, 'the same events are not handed over twice');
});

test('the list is asked with the cursor, the page size and the settle time, and says which node version asked', async () => {
  const api = new FakeFlurryPort();
  const state = await started(api, { options: { eventsPerPoll: 7, settleSeconds: 12 } });
  api.add();
  api.calls.length = 0;

  await poll(api, { state, params: { options: { eventsPerPoll: 7, settleSeconds: 12 } } });

  const list = api.calls[0];
  assert.equal(list.path, `/api/v1/endpoints/${ENDPOINT}/captured-requests`);
  assert.deepEqual(list.qs, { after: 'start', take: 7, settleSeconds: 12 });
  assert.match(list.headers['X-FlurryPort-Pipes-Node-Version'], /^\d+\.\d+\.\d+$/);
});

test('an event younger than the settle time waits for the next poll', async () => {
  const api = new FakeFlurryPort();
  const state = await started(api);
  api.add({ agoSeconds: 30 });
  api.add({ agoSeconds: 1 });

  const [events] = await poll(api, { state });
  assert.deepEqual(bodies(events), [1]);

  api.now += 10_000;
  const [later] = await poll(api, { state });
  assert.deepEqual(bodies(later), [2]);
});

test('a page larger than one poll is worked through in order over the next polls', async () => {
  const api = new FakeFlurryPort();
  const params = { options: { eventsPerPoll: 2 } };
  const state = await started(api, params);
  for (let i = 0; i < 5; i++) api.add({ agoSeconds: 50 - i });

  const seen = [];
  for (let i = 0; i < 3; i++) seen.push(bodies((await poll(api, { state, params }))[0]));

  assert.deepEqual(seen, [[1, 2], [3, 4], [5]]);
  assert.equal(await poll(api, { state, params }), null);
});

test('requests FlurryPORT refused are passed over, and the cursor moves past them', async () => {
  const api = new FakeFlurryPort();
  const state = await started(api);
  api.add({ rejected: 'daily_cap' });
  api.add({ body: { n: 2 } });
  api.add({ rejected: 'daily_cap' });

  const [events] = await poll(api, { state });
  assert.deepEqual(bodies(events), [2]);
  assert.equal(state.cursor, 'c3');

  api.add({ rejected: 'daily_cap' });
  assert.equal(await poll(api, { state }), null, 'a page of refusals alone starts no workflow');
  assert.equal(state.cursor, 'c4');
});

test('raw body: the bytes ride along as a file, exactly as received', async () => {
  const api = new FakeFlurryPort();
  const params = { options: { rawBody: true } };
  const state = await started(api, params);
  const raw = Buffer.from('{"a":1,  "b":2}');
  api.add({ raw });

  const [events] = await poll(api, { state, params });

  assert.deepEqual(events[0].json.body, { a: 1, b: 2 });
  assert.equal(Buffer.from(events[0].binary.data.data, 'base64').toString(), '{"a":1,  "b":2}');
  assert.equal(events[0].binary.data.mimeType, 'application/json');
});

test('held while away, deliver: the second output says how many waited, once, and they arrive in order', async () => {
  const api = new FakeFlurryPort();
  const params = { options: { eventsPerPoll: 2 } };
  const state = await started(api, params);
  for (let i = 0; i < 5; i++) api.add({ agoSeconds: 2 * HOUR - i });
  api.add({ body: { n: 6 }, agoSeconds: 30 });

  const [events, held] = await poll(api, { state, params });

  assert.deepEqual(bodies(events), [1, 2]);
  assert.equal(events[0].json.flurryport.heldWhileAway, true);
  assert.equal(held.length, 1);
  assert.equal(held[0].json.held, 5, 'the one that arrived half a minute ago was not held');
  assert.equal(held[0].json.countIsComplete, true);
  assert.equal(held[0].json.delivering, true);
  assert.equal(held[0].json.fromCursor, 'start');
  assert.equal(held[0].json.untilCursor, 'c5');
  assert.deepEqual(held[0].json.allowance, { state: 'under', dailyLimit: 8, dailyUsed: 3, monthlyLimit: 250, monthlyUsed: 40 });
  assert.ok(api.calls.some((c) => c.path === `/api/v1/projects/${PROJECT}/plan`));

  const second = await poll(api, { state, params });
  const third = await poll(api, { state, params });
  assert.deepEqual(bodies(second[0]), [3, 4]);
  assert.deepEqual(second[1], [], 'the same wait is not announced twice');
  assert.deepEqual(bodies(third[0]), [5, 6]);
  assert.deepEqual(third[1], []);
});

test('held while away, leave them: nothing is delivered, the count and its bounds are given, and new events carry on', async () => {
  const api = new FakeFlurryPort();
  const params = { whenHeld: 'hold' };
  const state = await started(api, params);
  api.add({ agoSeconds: 3 * HOUR });
  api.add({ agoSeconds: 2 * HOUR, rejected: 'daily_cap' });
  api.add({ agoSeconds: 2 * HOUR - 5 });
  api.add({ body: { n: 4 }, agoSeconds: 20 });

  const [events, held] = await poll(api, { state, params });

  assert.deepEqual(events, []);
  assert.equal(held[0].json.held, 2, 'the refused one is not counted');
  assert.equal(held[0].json.delivering, false);
  assert.equal(held[0].json.fromCursor, 'start');
  assert.equal(held[0].json.untilCursor, 'c3');
  assert.equal(state.cursor, 'c3');

  const [next, again] = await poll(api, { state, params });
  assert.deepEqual(bodies(next), [4], 'what arrived since is delivered on the next poll');
  assert.deepEqual(again, []);
});

test('a second wait, later, is announced again', async () => {
  const api = new FakeFlurryPort();
  const state = await started(api);
  api.add({ agoSeconds: HOUR });
  const first = await poll(api, { state });
  assert.equal(first[1].length, 1);

  api.now += 4 * HOUR * 1000;
  const realNow = Date.now;
  Date.now = () => api.now;
  try {
    api.add({ body: { n: 2 }, agoSeconds: HOUR });
    const second = await poll(api, { state });
    assert.deepEqual(bodies(second[0]), [2]);
    assert.equal(second[1].length, 1);
    assert.equal(second[1][0].json.held, 1);
  } finally {
    Date.now = realNow;
  }
});

test('a capture that cannot be read stops the hand-over there, and the next poll resumes at it', async () => {
  const api = new FakeFlurryPort();
  const state = await started(api);
  api.add();
  const second = api.add();
  api.add();
  api.readFaults.set(second, { status: 500, once: true });

  const [events] = await poll(api, { state });
  assert.deepEqual(bodies(events), [1], 'nothing after the unread one is delivered ahead of it');
  assert.equal(state.cursor, 'c1');

  const [rest] = await poll(api, { state });
  assert.deepEqual(bodies(rest), [2, 3]);
});

test('a capture that is gone by the time it is read is passed', async () => {
  const api = new FakeFlurryPort();
  const state = await started(api);
  api.add();
  const second = api.add();
  api.add();
  api.readFaults.set(second, { status: 404 });

  const [events] = await poll(api, { state });
  assert.deepEqual(bodies(events), [1, 3]);
  assert.equal(state.cursor, 'c3');
});

test('a server condition, pacing or no network: the poll is quiet and nothing moves', async () => {
  for (const fault of [500, 503, 429, 'network']) {
    const api = new FakeFlurryPort();
    const state = await started(api);
    api.add();
    api.listFault = fault;

    assert.equal(await poll(api, { state }), null, String(fault));
    assert.equal(state.cursor, 'start', String(fault));

    api.listFault = undefined;
    const [events] = await poll(api, { state });
    assert.deepEqual(bodies(events), [1], `held and collected after ${fault}`);
  }
});

test('a token FlurryPORT does not accept, or an endpoint it does not find, says what to fix', async () => {
  const api = new FakeFlurryPort();
  const state = await started(api);
  api.listFault = 401;
  await assert.rejects(() => poll(api, { state }), (e) => /did not accept the access token/.test(e.message) && !/error|problem|failure/i.test(e.message));
  api.listFault = 404;
  await assert.rejects(() => poll(api, { state }), /did not find this endpoint/);
});

test('the first poll with a token that is not accepted fails, so the workflow is not switched on blind', async () => {
  const api = new FakeFlurryPort();
  api.listFault = 403;
  await assert.rejects(() => poll(api, { state: {} }), /did not accept the access token/);
});

test('a different endpoint starts again from now', async () => {
  const api = new FakeFlurryPort();
  const state = { endpointId: 'someOtherEndpoint', cursor: 'c9', announcedUntilMs: 5 };
  api.add();

  assert.equal(await poll(api, { state }), null);
  assert.equal(state.endpointId, ENDPOINT);
  assert.equal(state.cursor, 'c1');
  assert.equal(state.announcedUntilMs, undefined);
});

test('the test button hands over the latest real request and remembers nothing', async () => {
  const api = new FakeFlurryPort();
  api.add();
  api.add({ body: { n: 2 } });
  api.add({ rejected: 'daily_cap' });
  const state = {};

  const [events, held] = await poll(api, { state, mode: 'manual' });

  assert.deepEqual(bodies(events), [2], 'the newest one that was accepted');
  assert.deepEqual(held, []);
  assert.deepEqual(state, {});
});

test('the test button on an endpoint nothing has reached says how to send one', async () => {
  const api = new FakeFlurryPort();
  const [[item]] = await poll(api, { state: {}, mode: 'manual' });
  assert.match(item.json.flurryport.note, /^No request has reached this endpoint yet/);
  assert.ok(item.json.webhookUrl.endsWith('/orders'));
});
