import type { IDataObject, IExecuteFunctions, IHttpRequestOptions, ILoadOptionsFunctions, IPollFunctions } from 'n8n-workflow';
import { version as packageVersion } from '../../package.json';
import type { CaptureDetail, CapturePage, CaptureRow } from './events';

export const CREDENTIAL = 'flurryPortPipesApi';

/** The most rows the capture list hands over in one page. */
export const MAX_PAGE = 100;

/** A cursor the API cannot read, which it answers from the first capture the endpoint holds. */
export const FROM_THE_BEGINNING = 'start';

type Caller = IPollFunctions | IExecuteFunctions | ILoadOptionsFunctions;

export interface HttpOutcome<T> {
  status: number | undefined;
  body: T | undefined;
  headers: Record<string, string>;
}

/** The ProblemDetails shape the API answers with; the code rides in `title`. */
interface ProblemDetails {
  title?: string;
  detail?: string;
  Error?: string;
}

/** The API base from the credential, without a trailing slash. */
export async function baseUrlOf(caller: Caller): Promise<string> {
  const credentials = await caller.getCredentials(CREDENTIAL);
  return String(credentials.baseUrl ?? 'https://api.flurryport.io').replace(/\/+$/, '');
}

/** One GET with the credential. Never throws: a request that did not arrive has no status. */
export function get<T>(caller: Caller, url: string, qs?: IDataObject): Promise<HttpOutcome<T>> {
  return request<T>(caller, 'GET', url, qs);
}

/** One POST with the credential. The node writes one thing only: an endpoint the person named. */
export function post<T>(caller: Caller, url: string, body: IDataObject): Promise<HttpOutcome<T>> {
  return request<T>(caller, 'POST', url, undefined, body);
}

/**
 * Whether the call comes from a workflow that is switched on (`live`) or from the n8n editor
 * (`editor`: a list being filled, the test button, a manual run). FlurryPORT keeps one note a
 * day per account of each, to tell a workflow in use from a look around. It changes no answer.
 */
export function runOf(caller: Caller): 'live' | 'editor' {
  const getMode = (caller as { getMode?: () => string }).getMode;
  if (typeof getMode !== 'function') return 'editor';
  return getMode.call(caller) === 'manual' ? 'editor' : 'live';
}

async function request<T>(caller: Caller, method: 'GET' | 'POST', url: string, qs?: IDataObject, body?: IDataObject): Promise<HttpOutcome<T>> {
  const options: IHttpRequestOptions = {
    method,
    url,
    headers: {
      Accept: 'application/json',
      'X-FlurryPort-Pipes-Node-Version': packageVersion,
      'X-FlurryPort-Pipes-Node-Run': runOf(caller),
    },
    json: true,
    returnFullResponse: true,
    ignoreHttpStatusErrors: true,
  };
  if (qs) options.qs = qs;
  if (body) options.body = body;
  try {
    const response = (await caller.helpers.httpRequestWithAuthentication.call(caller, CREDENTIAL, options)) as {
      statusCode?: number;
      body?: unknown;
      headers?: Record<string, string>;
    };
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(response.headers ?? {})) headers[k.toLowerCase()] = String(v);
    return { status: response.statusCode, body: response.body as T | undefined, headers };
  } catch {
    return { status: undefined, body: undefined, headers: {} };
  }
}

/** What landed on the endpoint after the cursor, oldest first. */
export function listAfter(caller: Caller, baseUrl: string, endpointId: string, cursor: string, take: number, settleSeconds: number) {
  return get<CapturePage>(caller, `${baseUrl}/api/v1/endpoints/${endpointId}/captured-requests`, {
    after: cursor,
    take: Math.min(Math.max(1, take), MAX_PAGE),
    settleSeconds,
  });
}

/** The newest captures first, which is how the endpoint is read when there is no cursor yet. */
export function listNewest(caller: Caller, baseUrl: string, endpointId: string, take: number) {
  return get<CapturePage>(caller, `${baseUrl}/api/v1/endpoints/${endpointId}/captured-requests`, { skip: 0, take });
}

/** One capture with its headers and bytes. The list carries a preview only, so each is read by id. */
export function readCapture(caller: Caller, baseUrl: string, endpointId: string, captureId: string) {
  return get<CaptureDetail>(caller, `${baseUrl}/api/v1/endpoints/${endpointId}/captured-requests/${captureId}`);
}

/** Whether a status is worth another try on the next poll without telling anyone. */
export function isPassing(status: number | undefined): boolean {
  return status === undefined || status === 429 || status >= 500;
}

/**
 * What to tell the person, per the n8n UX guidelines: what happened, then how to fix it, with
 * no "error", "problem" or "failure".
 */
export function describe(status: number | undefined, body: unknown): string {
  const problem = (body ?? {}) as ProblemDetails;
  const detail = problem.detail ?? '';
  switch (status) {
    case 401:
    case 403:
      return 'FlurryPORT did not accept the access token. In FlurryPORT, open Settings, choose Generate token and paste the new token into the credential.';
    case 404:
      return 'FlurryPORT did not find this endpoint for this token. Choose the project and the endpoint again.';
    case 429:
      return 'FlurryPORT is pacing these reads. The next poll collects what is waiting; nothing is lost.';
    case undefined:
      return 'FlurryPORT could not be reached. Check the API base URL in the credential and the network. Events are held until the next poll.';
    default:
      return status >= 500
        ? 'FlurryPORT could not answer just now. Events are held until the next poll.'
        : `FlurryPORT answered ${status}. ${detail}`.trim();
  }
}

export type { CaptureRow };
