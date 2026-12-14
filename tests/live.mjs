// A run of the two nodes against a real FlurryPORT API, outside n8n. Not part of `npm test`.
//
//   FP_BASE      the API base, for example http://localhost:8083
//   FP_TOKEN     an access token (fp_...) that can read the endpoint
//   FP_PROJECT   the project id, Base62
//   FP_ENDPOINT  the endpoint id, Base62
//   FP_STATE     optional: a file the trigger's saved data is kept in between runs
//   FP_MODE      optional: trigger (default) or manual
//   FP_HELD      optional: deliver (default) or hold
//   FP_HELD_MIN  optional: minutes before an event counts as held (default 15)
//
// Each run is one poll. It prints what came out of both outputs and the saved data, never the
// token. With FP_FETCH=1 it then runs the Pipes node over the second output.

import { readFileSync, writeFileSync, existsSync } from 'node:fs';

const { FlurryPortPipesTrigger } = await import('../dist/nodes/FlurryPortPipes/FlurryPortPipesTrigger.node.js');
const { FlurryPortPipes } = await import('../dist/nodes/FlurryPortPipes/FlurryPortPipes.node.js');

const env = process.env;
for (const name of ['FP_BASE', 'FP_TOKEN', 'FP_PROJECT']) {
  if (!env[name]) {
    console.error(`Set ${name}.`);
    process.exit(2);
  }
}
// FP_ENDPOINT_NAME names the endpoint instead of FP_ENDPOINT; the trigger makes it if it is new
// (the token must be able to write).
if (!env.FP_ENDPOINT && !env.FP_ENDPOINT_NAME) {
  console.error('Set FP_ENDPOINT or FP_ENDPOINT_NAME.');
  process.exit(2);
}

const stateFile = env.FP_STATE;
const state = stateFile && existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, 'utf8')) : {};
const calls = [];

const helpers = {
  httpRequestWithAuthentication: async (_credential, options) => {
    const url = new URL(options.url);
    for (const [k, v] of Object.entries(options.qs ?? {})) url.searchParams.set(k, String(v));
    const sends = options.body !== undefined;
    const response = await fetch(url, {
      method: options.method,
      headers: { ...options.headers, ...(sends ? { 'Content-Type': 'application/json' } : {}), Authorization: `Bearer ${env.FP_TOKEN}` },
      ...(sends ? { body: JSON.stringify(options.body) } : {}),
    });
    const text = await response.text();
    let body;
    try {
      body = text ? JSON.parse(text) : undefined;
    } catch {
      body = text;
    }
    calls.push(`${options.method} ${response.status} ${url.pathname}${url.search}`);
    return { statusCode: response.status, body, headers: Object.fromEntries(response.headers) };
  },
  prepareBinaryData: async (buffer, fileName, mimeType) => ({ data: buffer.toString('base64'), fileName, mimeType }),
};

const params = {
  project: env.FP_PROJECT,
  endpoint: env.FP_ENDPOINT_NAME ? { __rl: true, mode: 'name', value: env.FP_ENDPOINT_NAME } : { __rl: true, mode: 'list', value: env.FP_ENDPOINT },
  whenHeld: env.FP_HELD ?? 'deliver',
  heldAfterMinutes: Number(env.FP_HELD_MIN ?? 15),
  options: { settleSeconds: Number(env.FP_SETTLE ?? 5) },
};
const common = {
  getCredentials: async () => ({ accessToken: env.FP_TOKEN, baseUrl: env.FP_BASE }),
  getNode: () => ({ name: 'live', type: 'live', typeVersion: 1 }),
  helpers,
};

let result = null;
try {
  result = await new FlurryPortPipesTrigger().poll.call({
    ...common,
    getNodeParameter: (name, fallback) => params[name] ?? fallback,
    getWorkflowStaticData: () => state,
    getMode: () => env.FP_MODE ?? 'trigger',
  });
} catch (e) {
  // What n8n would show the person in the node's panel.
  console.log(JSON.stringify({ calls, shown: e.message }, null, 2));
  process.exit(1);
}

if (stateFile && (env.FP_MODE ?? 'trigger') === 'trigger') writeFileSync(stateFile, JSON.stringify(state, null, 2));

// FP_FULL=1 prints each item whole, headers and query included.
const brief = (item) => (env.FP_FULL === '1' ? item.json : { body: item.json.body, flurryport: item.json.flurryport });
console.log(JSON.stringify({ calls, events: result ? result[0].map(brief) : null, held: result ? result[1].map((i) => i.json) : null, state }, null, 2));

if (env.FP_FETCH === '1' && result && result[1].length) {
  calls.length = 0;
  const items = result[1];
  const fetchParams = { ...params, resource: 'heldEvent', operation: 'getAll', returnAll: true };
  const out = await new FlurryPortPipes().execute.call({
    ...common,
    getInputData: () => items,
    getNodeParameter: (name, i, fallback) => (name === 'options.fromCursor' || name === 'options.untilCursor' ? items[i].json[name.slice('options.'.length)] : (fetchParams[name] ?? fallback)),
    continueOnFail: () => false,
  });
  console.log(JSON.stringify({ calls, fetched: out[0].map(brief) }, null, 2));
}
