import test from 'node:test';
import assert from 'node:assert/strict';
import { FakeFlurryPort, pollContext, executeContext, ENDPOINT, PROJECT, BASE } from './fake.mjs';

const { FlurryPortPipesTrigger } = await import('../dist/nodes/FlurryPortPipes/FlurryPortPipesTrigger.node.js');
const { FlurryPortPipes } = await import('../dist/nodes/FlurryPortPipes/FlurryPortPipes.node.js');
const { slugOf, captureUrlOf } = await import('../dist/nodes/FlurryPortPipes/endpoint.js');
const { searchEndpoints } = await import('../dist/nodes/FlurryPortPipes/listing.js');

const trigger = new FlurryPortPipesTrigger();
const pipes = new FlurryPortPipes();
const poll = (api, opts) => trigger.poll.call(pollContext(api, opts));
const creates = (api) => api.calls.filter((c) => c.method === 'POST');
const ORDERS_URL = `${BASE}/api/v1/capture/${PROJECT}/orders`;
const named = (value) => ({ endpoint: { __rl: true, mode: 'name', value } });

test('every call says whether it comes from a workflow that is switched on or from the editor', async () => {
  const RUN = 'X-FlurryPort-Pipes-Node-Run';
  const runs = (api) => [...new Set(api.calls.map((c) => c.headers[RUN]))];

  const live = new FakeFlurryPort();
  await poll(live, { state: {} });
  assert.deepEqual(runs(live), ['live'], 'the trigger polling for a workflow that is on');

  const tested = new FakeFlurryPort();
  await poll(tested, { mode: 'manual' });
  assert.deepEqual(runs(tested), ['editor'], 'the test button');

  const listed = new FakeFlurryPort();
  const { getMode: _none, ...loadOptions } = pollContext(listed);
  await searchEndpoints.call({ ...loadOptions, getCurrentNodeParameter: () => PROJECT });
  assert.deepEqual(runs(listed), ['editor'], 'a list being filled has no run mode at all');

  for (const api of [live, tested, listed]) {
    assert.ok(api.calls.length > 0);
    assert.ok(api.calls.every((c) => /^\d+\.\d+\.\d+/.test(c.headers['X-FlurryPort-Pipes-Node-Version'])));
  }
});

test('a name becomes the URL form the API takes', () => {
  assert.equal(slugOf('Stripe orders'), 'stripe-orders');
  assert.equal(slugOf('  Shopify / Orders (EU)  '), 'shopify-orders-eu');
  assert.equal(slugOf('!!!'), 'endpoint');
  assert.equal(slugOf('a'.repeat(49) + ' b'), 'a'.repeat(49), 'cut at 50 with no hyphen left at the end');
  assert.equal(captureUrlOf(BASE, PROJECT, 'orders'), ORDERS_URL);
});

test('each line of the endpoint list shows the webhook URL, and the daily figure after it', async () => {
  const api = new FakeFlurryPort();
  const context = { ...pollContext(api), getCurrentNodeParameter: () => PROJECT };
  const { results } = await searchEndpoints.call(context);
  assert.equal(results.length, 1);
  assert.equal(results[0].name, 'Orders');
  assert.equal(results[0].value, 'orders', 'the URL name, not the id: n8n carries the value into By Name when the mode is switched');
  assert.equal(results[0].description, `Webhook URL: ${ORDERS_URL} (this plan records up to 8 requests a day)`);
  assert.equal(results[0].url, undefined, 'no link: a visit to the webhook URL would be recorded as an event');

  assert.equal((await searchEndpoints.call(context, 'ord')).results.length, 1);
  assert.equal((await searchEndpoints.call(context, 'refund')).results.length, 0);
});

test('the endpoint is one field with two modes, from the list or by name; only the trigger says it creates', () => {
  const field = (node) => node.description.properties.find((p) => p.name === 'endpoint');
  for (const node of [trigger, pipes]) {
    assert.equal(field(node).type, 'resourceLocator');
    assert.equal(field(node).displayName, 'Endpoint');
    assert.deepEqual(field(node).modes.map((m) => [m.displayName, m.name, m.type]), [['From List', 'list', 'list'], ['By Name', 'name', 'string']]);
    assert.deepEqual(field(node).default, { mode: 'list', value: '' });
    assert.ok(node.methods.listSearch.searchEndpoints);
    assert.equal(node.description.properties.filter((p) => /endpoint/i.test(p.name)).length, 1);
  }
  assert.match(field(trigger).modes[1].hint, /it is created when you fetch a test event or switch the workflow on/);
  assert.doesNotMatch(field(pipes).modes[1].hint, /created/);
});

test('an id given bare, by an expression or an earlier draft, is read as a choice from the list', async () => {
  const api = new FakeFlurryPort();
  const state = {};
  assert.equal(await poll(api, { state, params: { endpoint: ENDPOINT } }), null);
  assert.equal(state.endpointId, ENDPOINT);
  assert.equal(await poll(api, { state: {}, params: { endpoint: { __rl: true, mode: 'list', value: ENDPOINT } } }), null);
});

test('the test button on a new name makes the endpoint and hands over its URL as a placeholder, not a problem', async () => {
  const api = new FakeFlurryPort();
  const [events, held] = await poll(api, { mode: 'manual', params: named('Stripe orders') });
  assert.equal(events.length, 1);
  assert.deepEqual(held, []);
  const item = events[0].json;
  assert.equal(item.webhookUrl, `${BASE}/api/v1/capture/${PROJECT}/stripe-orders`);
  assert.deepEqual([item.headers, item.params, item.query, item.body], [{}, {}, {}, {}]);
  assert.equal(item.flurryport.placeholder, true);
  assert.equal(item.flurryport.endpointCreated, true);
  assert.match(item.flurryport.note, /created the endpoint "Stripe orders"\. This is a placeholder, not an event\./);
  assert.equal(creates(api).length, 1);
  assert.deepEqual(creates(api)[0].body, { Name: 'Stripe orders', Slug: 'stripe-orders' });

  // A second press finds it: it is not made twice.
  const [again] = await poll(api, { mode: 'manual', params: named('Stripe orders') });
  assert.equal(again[0].json.flurryport.endpointCreated, false);
  assert.match(again[0].json.flurryport.note, /^No request has reached this endpoint yet\./);
  assert.equal(creates(api).length, 1);
  assert.equal(api.endpoints.length, 2);
});

test('a placeholder has every key an event has, so what is built on it reads a real event the same way', async () => {
  const api = new FakeFlurryPort();
  const [[placeholder]] = await poll(api, { mode: 'manual' });
  api.add();
  const [[event]] = await poll(api, { mode: 'manual' });
  assert.deepEqual(Object.keys(event.json), Object.keys(placeholder.json));
  for (const key of Object.keys(event.json.flurryport)) assert.ok(key in placeholder.json.flurryport, key);
  assert.equal(event.json.flurryport.placeholder, undefined);
});

test('an id left in the By Name field by switching modes is that endpoint, never a new one named after the id', async () => {
  const api = new FakeFlurryPort();
  api.add({ body: { n: 1 } });
  const [[item]] = await poll(api, { mode: 'manual', params: named(ENDPOINT) });
  assert.equal(item.json.webhookUrl, ORDERS_URL);
  assert.equal(item.json.body.n, 1);
  assert.equal(creates(api).length, 0);

  const state = {};
  assert.equal(await poll(api, { state, params: named(ENDPOINT) }), null);
  assert.equal(state.endpointId, ENDPOINT);
  assert.equal(creates(api).length, 0);
});

test('the URL is the first key of an event and of a placeholder, so it is the first column in n8n', async () => {
  const api = new FakeFlurryPort();
  const [[placeholder]] = await poll(api, { mode: 'manual' });
  api.add();
  const [[event]] = await poll(api, { mode: 'manual' });
  assert.equal(Object.keys(placeholder.json)[0], 'webhookUrl');
  assert.equal(Object.keys(event.json)[0], 'webhookUrl');
});

test('the list says where the URL is found, since n8n draws only the names in it', () => {
  const list = (node) => node.description.properties.find((p) => p.name === 'endpoint').modes[0];
  assert.match(list(trigger).hint, /Fetch a test event to see this endpoint's webhook URL/);
  assert.equal(list(pipes).hint, undefined);
});

test('a pick from the list, carried into By Name and back by a switch of mode, is the same endpoint each time', async () => {
  const api = new FakeFlurryPort();
  api.add({ body: { n: 1 } });
  const picked = { endpoint: { __rl: true, mode: 'list', value: 'orders', cachedResultName: 'Orders' } };
  const switched = { endpoint: { __rl: true, mode: 'name', value: 'orders' } };
  const back = { endpoint: { __rl: true, mode: 'list', value: 'orders' } };
  for (const params of [picked, switched, back]) {
    const state = {};
    assert.equal(await poll(api, { state, params }), null);
    assert.equal(state.endpointId, ENDPOINT);
    const [[item]] = await poll(api, { mode: 'manual', params });
    assert.equal(item.json.webhookUrl, ORDERS_URL);
  }
  assert.equal(creates(api).length, 0);
});

test('a list choice the project does not have is said so, and nothing is read', async () => {
  const api = new FakeFlurryPort();
  const params = { endpoint: { __rl: true, mode: 'list', value: 'gone' } };
  await assert.rejects(() => poll(api, { mode: 'manual', params }), /did not find this endpoint/);
  await assert.rejects(() => poll(api, { state: {}, params }), /did not find this endpoint/);
  assert.equal(api.calls.filter((c) => c.path.includes('captured-requests')).length, 0);
  assert.equal(creates(api).length, 0);
});

test('a live run never hands over a placeholder', async () => {
  const api = new FakeFlurryPort();
  const state = {};
  assert.equal(await poll(api, { state, params: named('Stripe orders') }), null);
  assert.equal(await poll(api, { state, params: named('Stripe orders') }), null);
});

test('a name the project already has is used as it is, whatever its case', async () => {
  const api = new FakeFlurryPort();
  api.add({ body: { n: 1 } });
  const [events] = await poll(api, { mode: 'manual', params: named('  orders ') });
  assert.equal(events.length, 1);
  assert.equal(events[0].json.webhookUrl, ORDERS_URL);
  assert.equal(creates(api).length, 0);
});

test('the test button on an empty endpoint from the list says where to send', async () => {
  const api = new FakeFlurryPort();
  const [[item]] = await poll(api, { mode: 'manual' });
  assert.equal(item.json.webhookUrl, ORDERS_URL);
  assert.equal(item.json.flurryport.placeholder, true);
  assert.equal(item.json.flurryport.endpointCreated, false);
  assert.equal(creates(api).length, 0);
});

test('switching the workflow on makes a named endpoint once, then polls it without looking it up again', async () => {
  const api = new FakeFlurryPort();
  const state = {};
  const params = named('Stripe orders');

  assert.equal(await poll(api, { state, params }), null);
  assert.equal(creates(api).length, 1);
  assert.equal(state.captureUrl, `${BASE}/api/v1/capture/${PROJECT}/stripe-orders`);
  assert.equal(state.cursor, 'start');

  const before = api.calls.length;
  assert.equal(await poll(api, { state, params }), null);
  assert.equal(api.calls.length - before, 1, 'one read of the capture list and nothing else');
  assert.equal(creates(api).length, 1);
});

test('a changed name is settled again, and the cursor starts again with it', async () => {
  const api = new FakeFlurryPort();
  api.add();
  const state = {};
  assert.equal(await poll(api, { state, params: named('Orders') }), null);
  assert.equal(state.endpointId, ENDPOINT);
  assert.equal(state.cursor, 'c1');

  assert.equal(await poll(api, { state, params: named('Refunds') }), null);
  assert.notEqual(state.endpointId, ENDPOINT);
  assert.equal(state.cursor, 'start');
  assert.equal(creates(api).length, 1);
});

test('a token that can only read is told so, and nothing is remembered', async () => {
  const api = new FakeFlurryPort();
  api.readOnlyToken = true;
  const state = {};
  await assert.rejects(() => poll(api, { state, params: named('Refunds') }), /can read but cannot create an endpoint/);
  assert.equal(state.settledEndpointId, undefined);

  // The same token reads an endpoint that exists, by name or from the list.
  assert.equal(await poll(api, { state, params: named('Orders') }), null);
  assert.equal(state.endpointId, ENDPOINT);
});

test('a plan with no room for another endpoint says so', async () => {
  const api = new FakeFlurryPort();
  api.maxEndpoints = 1;
  await assert.rejects(() => poll(api, { mode: 'manual', params: named('Refunds') }), /no room for another endpoint, so "Refunds" was not created/);
  assert.equal(api.endpoints.length, 1);
});

test('a suspended endpoint is not read and not made again under the same name', async () => {
  const api = new FakeFlurryPort();
  api.endpoints[0].Suspended = true;
  await assert.rejects(() => poll(api, { mode: 'manual', params: named('Orders') }), /"Orders" is suspended/);
  assert.equal(creates(api).length, 0);
});

test('an empty name asks for one', async () => {
  const api = new FakeFlurryPort();
  await assert.rejects(() => poll(api, { mode: 'manual', params: named('   ') }), /has no name yet/);
  assert.equal(api.calls.length, 0);
});

test('a name that cannot be settled because FlurryPORT is away waits for the next poll', async () => {
  const api = new FakeFlurryPort();
  const state = {};
  const answer = api.answer.bind(api);
  api.answer = (options) => (options.url.endsWith('/endpoints') ? { status: 503, body: {} } : answer(options));
  assert.equal(await poll(api, { state, params: named('Refunds') }), null);
  assert.equal(state.settledEndpointId, undefined);

  api.answer = answer;
  assert.equal(await poll(api, { state, params: named('Refunds') }), null);
  assert.equal(creates(api).length, 1);
});

test('events from the trigger carry the webhook URL when chosen from the list too', async () => {
  const api = new FakeFlurryPort();
  const state = {};
  assert.equal(await poll(api, { state }), null);
  api.add({ agoSeconds: 20 });
  const [events] = await poll(api, { state });
  assert.equal(events[0].json.webhookUrl, ORDERS_URL);
});

test('the Pipes node finds an endpoint by name and never makes one', async () => {
  const api = new FakeFlurryPort();
  api.add({ body: { n: 1 } });
  api.add({ body: { n: 2 } });

  const [found] = await pipes.execute.call(executeContext(api, { items: [{ json: {} }, { json: {} }], params: { ...named('orders'), returnAll: false, limit: 1 } }));
  assert.equal(found.length, 2);
  assert.equal(found[0].json.webhookUrl, ORDERS_URL);
  assert.equal(api.calls.filter((c) => c.path.endsWith('/endpoints')).length, 1, 'looked up once for both items');

  await assert.rejects(() => pipes.execute.call(executeContext(api, { params: named('Refunds') })), /has no endpoint named "Refunds"/);
  assert.equal(creates(api).length, 0);

  const [passed] = await pipes.execute.call(executeContext(api, { params: named('Refunds'), continueOnFail: true }));
  assert.match(passed[0].json.error, /has no endpoint named "Refunds"/);
});

const { searchProjects, projectOf } = await import('../dist/nodes/FlurryPortPipes/listing.js');

test('the project is one field with two modes, from the list or by id, and the list shows projects by name', async () => {
  for (const node of [trigger, pipes]) {
    const field = node.description.properties.find((p) => p.name === 'project');
    assert.equal(field.type, 'resourceLocator', 'n8n saves the name beside the id, so a past run shows the name');
    assert.deepEqual(field.modes.map((m) => m.name), ['list', 'id']);
    assert.equal(field.modes[0].typeOptions.searchListMethod, 'searchProjects');
    assert.ok(node.methods.listSearch.searchProjects);
    assert.equal(node.methods.loadOptions, undefined, 'no plain list is left that saves an id alone');
    const endpoint = node.description.properties.find((p) => p.name === 'endpoint');
    assert.deepEqual(endpoint.typeOptions.loadOptionsDependsOn, ['project.value'], 'the endpoint list is read again when the project changes');
  }

  const api = new FakeFlurryPort();
  const { results } = await searchProjects.call(pollContext(api));
  assert.deepEqual(results.map((r) => r.name), ['Shop']);
  assert.match(results[0].value, /^[0-9A-Za-z]+$/, 'the id in the form the API takes in a path');
  assert.equal((await searchProjects.call(pollContext(api), 'sho')).results.length, 1);
  assert.equal((await searchProjects.call(pollContext(api), 'refunds')).results.length, 0);
});

test('the project is read the same from the field and from a bare id saved by 0.1.1', async () => {
  const fromList = { __rl: true, mode: 'list', value: PROJECT, cachedResultName: 'Shop' };
  const byId = { __rl: true, mode: 'id', value: ` ${PROJECT} ` };
  assert.equal(projectOf(fromList), PROJECT);
  assert.equal(projectOf(byId), PROJECT);
  assert.equal(projectOf(PROJECT), PROJECT, 'a workflow saved before the field changed, or an expression');
  assert.equal(projectOf(undefined), '');

  const inProject = (api) => api.calls.filter((c) => c.path.startsWith('/api/v1/projects/'));
  for (const project of [PROJECT, fromList, byId]) {
    const polled = new FakeFlurryPort();
    await poll(polled, { state: {}, params: { project } });
    assert.ok(inProject(polled).length > 0);
    assert.ok(inProject(polled).every((c) => c.path.startsWith(`/api/v1/projects/${PROJECT}/`)));

    const fetched = new FakeFlurryPort();
    await pipes.execute.call(executeContext(fetched, { params: { project } }));
    assert.ok(inProject(fetched).length > 0);
    assert.ok(inProject(fetched).every((c) => c.path.startsWith(`/api/v1/projects/${PROJECT}/`)));

    const listed = new FakeFlurryPort();
    const { results } = await searchEndpoints.call({ ...pollContext(listed), getCurrentNodeParameter: () => project });
    assert.equal(results.length, 1);
  }
});
