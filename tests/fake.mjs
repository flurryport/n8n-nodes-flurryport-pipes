// A FlurryPORT that lives in memory: one endpoint's captures, the list in both of its modes and
// the read by id, answered the way the API answers them (PascalCase, ids as GUIDs, routes in
// Base62, a cursor on every row). The nodes are run against it through a fake n8n context.

const { guidToBase62 } = await import('../dist/nodes/FlurryPortPipes/base62.js');

export const ENDPOINT_GUID = '11111111-2222-3333-4444-555555555555';
export const ENDPOINT = guidToBase62(ENDPOINT_GUID);
export const PROJECT = guidToBase62('aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee');
export const BASE = 'https://api.test';

const guidOf = (n) => `00000000-0000-0000-0000-${String(n).padStart(12, '0')}`;

/** The API's own time format: UTC with no zone mark. */
const stamp = (ms) => new Date(ms).toISOString().replace('Z', '');

export class FakeFlurryPort {
  constructor() {
    this.captures = [];
    this.calls = [];
    /** captureId (Base62) -> status to answer a read by id with, once or always. */
    this.readFaults = new Map();
    /** A status every list call answers with, while set. */
    this.listFault = undefined;
    // The nodes read the real clock, so the fake's captures are placed against it.
    this.now = Date.now();
    this.plan = { Caps: { State: 'under', DailyLimit: 8, DailyUsed: 3, MonthlyLimit: 250, MonthlyUsed: 40 } };
    /** The project's endpoints. A POST adds to it, the way the API makes one. */
    this.endpoints = [{ Id: ENDPOINT_GUID, Name: 'Orders', Slug: 'orders', Suspended: false }];
    /** The most active endpoints the plan allows; a create past it is refused as the API refuses it. */
    this.maxEndpoints = 2;
    /** True when the token may only read: a create answers 403. */
    this.readOnlyToken = false;
  }

  /** Adds a capture received `agoSeconds` before now. Returns its Base62 id. */
  add({ body = { n: this.captures.length + 1 }, headers = { 'Content-Type': ['application/json'] }, query = null, contentType = 'application/json', agoSeconds = 60, rejected = null, raw = undefined } = {}) {
    const n = this.captures.length + 1;
    const bytes = raw ?? Buffer.from(typeof body === 'string' ? body : JSON.stringify(body), 'utf8');
    const capture = {
      Id: guidOf(n),
      EndpointId: ENDPOINT_GUID,
      HttpMethod: 'POST',
      Headers: JSON.stringify(headers),
      QueryString: query,
      ContentType: contentType,
      CreatedAt: stamp(this.now - agoSeconds * 1000),
      ProviderHint: null,
      ProviderEventType: null,
      RejectionReason: rejected,
      Cursor: `c${n}`,
      bytes,
    };
    this.captures.push(capture);
    return guidToBase62(capture.Id);
  }

  row(c) {
    const { bytes, ...row } = c;
    void bytes;
    return row;
  }

  answer(options) {
    const url = new URL(options.url);
    const qs = options.qs ?? {};
    this.calls.push({ method: options.method ?? 'GET', path: url.pathname, qs, headers: options.headers, body: options.body });

    const endpointsPath = `/api/v1/projects/${PROJECT}/endpoints`;
    if (url.pathname === endpointsPath && options.method === 'POST') {
      if (this.readOnlyToken) return { status: 403, body: { title: 'forbidden' } };
      if (this.endpoints.filter((e) => !e.Suspended).length >= this.maxEndpoints) {
        return { status: 400, body: { title: 'endpoint_limit_exceeded', detail: `Endpoint limit reached (${this.maxEndpoints}).` } };
      }
      const made = { Id: guidOf(900 + this.endpoints.length), Name: options.body.Name, Slug: options.body.Slug, Suspended: false };
      this.endpoints.push(made);
      return { status: 201, body: { ...made, ProjectId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', Color: null, CreatedAt: stamp(this.now) } };
    }

    // An endpoint other than the first holds nothing yet.
    const other = this.endpoints.find((e) => e.Id !== ENDPOINT_GUID && url.pathname === `/api/v1/endpoints/${guidToBase62(e.Id)}/captured-requests`);
    if (other) return { status: 200, body: { Requests: [], TotalCount: 0, NextCursor: qs.after ?? null } };

    const list = `/api/v1/endpoints/${ENDPOINT}/captured-requests`;
    if (url.pathname === list) {
      if (this.listFault !== undefined) return this.listFault === 'network' ? new Error('ECONNREFUSED') : { status: this.listFault, body: { title: 'fault' } };
      const take = Number(qs.take ?? 50);
      if (qs.after !== undefined) {
        const from = /^c\d+$/.test(qs.after) ? Number(qs.after.substring(1)) : 0;
        const settledBefore = this.now - Number(qs.settleSeconds ?? 0) * 1000;
        const rows = this.captures.slice(from).filter((c) => Date.parse(`${c.CreatedAt}Z`) <= settledBefore).slice(0, take);
        return { status: 200, body: { Requests: rows.map((c) => this.row(c)), TotalCount: this.captures.length, NextCursor: rows.length ? rows[rows.length - 1].Cursor : qs.after } };
      }
      const newestFirst = [...this.captures].reverse().slice(Number(qs.skip ?? 0), Number(qs.skip ?? 0) + take);
      return { status: 200, body: { Requests: newestFirst.map((c) => this.row(c)), TotalCount: this.captures.length, NextCursor: newestFirst.length ? newestFirst[0].Cursor : null } };
    }

    if (url.pathname.startsWith(`${list}/`)) {
      const id = url.pathname.substring(list.length + 1);
      const fault = this.readFaults.get(id);
      if (fault) {
        if (fault.once) this.readFaults.delete(id);
        return { status: fault.status, body: { title: 'fault' } };
      }
      const capture = this.captures.find((c) => guidToBase62(c.Id) === id);
      if (!capture) return { status: 404, body: { title: 'not_found' } };
      return { status: 200, body: { ...this.row(capture), BodyBytes: capture.bytes.toString('base64') } };
    }

    if (url.pathname === `/api/v1/projects/${PROJECT}/plan`) return { status: 200, body: this.plan };
    if (url.pathname === '/api/v1/projects') return { status: 200, body: { Projects: [{ Id: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', Name: 'Shop', Suspended: false }] } };
    if (url.pathname === endpointsPath) return { status: 200, body: { Endpoints: this.endpoints } };
    return { status: 404, body: { title: 'not_found' } };
  }

  /** The helper n8n gives a node for an authenticated request. */
  helpers() {
    const api = this;
    return {
      httpRequestWithAuthentication: async function (credential, options) {
        const r = api.answer(options);
        if (r instanceof Error) throw r;
        return { statusCode: r.status, body: r.body, headers: r.headers ?? {} };
      },
      prepareBinaryData: async (buffer, fileName, mimeType) => ({ data: buffer.toString('base64'), fileName, mimeType: mimeType ?? 'application/octet-stream' }),
    };
  }
}

/** A fake IPollFunctions over one saved-data object, which the test keeps between polls. */
export function pollContext(api, { params = {}, state = {}, mode = 'trigger' } = {}) {
  const defaults = { project: PROJECT, endpoint: ENDPOINT, whenHeld: 'deliver', heldAfterMinutes: 15, options: {} };
  return {
    getNodeParameter: (name, fallback) => (name in params ? params[name] : name in defaults ? defaults[name] : fallback),
    getCredentials: async () => ({ accessToken: 'fp_test', baseUrl: `${BASE}/` }),
    getWorkflowStaticData: () => state,
    getMode: () => mode,
    getNode: () => ({ name: 'FlurryPORT Pipes Trigger', type: 'flurryPortPipesTrigger', typeVersion: 1 }),
    helpers: api.helpers(),
  };
}

/** A fake IExecuteFunctions for the Pipes node. */
export function executeContext(api, { items = [{ json: {} }], params = {}, continueOnFail = false } = {}) {
  const defaults = { resource: 'heldEvent', operation: 'getAll', project: PROJECT, endpoint: ENDPOINT, returnAll: true, limit: 50 };
  // The cursors and the raw body sit in the Options collection and are read by their path, as
  // n8n reads them ("options.fromCursor"). One that is not set reads as the fallback.
  const set = { ...defaults, ...params, options: { ...(params.options ?? {}) } };
  return {
    getInputData: () => items,
    getNodeParameter: (name, i, fallback) => {
      const found = name.split('.').reduce((at, key) => (at === undefined || at === null ? undefined : at[key]), set);
      const value = found === undefined ? fallback : found;
      return typeof value === 'function' ? value(items[i], i) : value;
    },
    getCredentials: async () => ({ accessToken: 'fp_test', baseUrl: BASE }),
    getNode: () => ({ name: 'FlurryPORT Pipes', type: 'flurryPortPipes', typeVersion: 1 }),
    continueOnFail: () => continueOnFail,
    helpers: api.helpers(),
  };
}
