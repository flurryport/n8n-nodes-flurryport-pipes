import type { IExecuteFunctions, ILoadOptionsFunctions, IPollFunctions } from 'n8n-workflow';
import { describe, get, post, type HttpOutcome } from './api';
import { guidToBase62 } from './base62';

type Caller = IPollFunctions | IExecuteFunctions | ILoadOptionsFunctions;

export interface EndpointRow {
  Id: string;
  Name: string;
  Slug: string;
  Suspended?: boolean;
}

export interface EndpointsAnswer {
  Endpoints?: EndpointRow[];
}

/** How the person said which endpoint: one from the list, or one they named. */
export interface EndpointChoice {
  by: 'list' | 'name';
  /** The endpoint's URL name (slug) when chosen from the list, or its Base62 id. */
  endpoint: string;
  /** The name, when named. */
  name: string;
}

export interface ResolvedEndpoint {
  endpointId: string;
  name: string;
  /** The URL the sender posts to. It stays the same for as long as the endpoint exists. */
  captureUrl: string;
  /** True when this call made the endpoint. */
  created: boolean;
}

/** An endpoint that could not be settled on: the API's answer, and what to tell the person. */
export interface Unresolved {
  answer: HttpOutcome<unknown>;
  message: string;
}

export type Resolution = { endpoint: ResolvedEndpoint } | { unresolved: Unresolved };

/** The URL a sender is given for an endpoint. */
export function captureUrlOf(baseUrl: string, project: string, slug: string): string {
  return `${baseUrl}/api/v1/capture/${project}/${slug}`;
}

/** A name as the API takes it in a URL: lower case letters, digits and hyphens, 50 at most. */
export function slugOf(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .substring(0, 50)
    .replace(/-+$/g, '');
  return slug || 'endpoint';
}

/** What separates one saved choice from another, so the trigger knows when to settle it again. */
export function choiceKey(project: string, choice: EndpointChoice): string {
  return choice.by === 'name' ? `${project}|name|${choice.name.trim().toLowerCase()}` : `${project}|list|${choice.endpoint}`;
}

/**
 * Settles which endpoint the node reads. One chosen from the list is taken as it is. One that
 * was named is looked up by its name (or the URL form of the name) and, when the project has
 * none and `mayCreate` is set, made. Looking first means a second call never makes a second
 * endpoint.
 */
export async function resolveEndpoint(caller: Caller, baseUrl: string, project: string, choice: EndpointChoice, mayCreate: boolean): Promise<Resolution> {
  const listUrl = `${baseUrl}/api/v1/projects/${project}/endpoints`;
  const refused = (answer: HttpOutcome<unknown>, message: string): Resolution => ({ unresolved: { answer, message } });
  const settled = (row: EndpointRow, created: boolean): Resolution => ({
    endpoint: { endpointId: guidToBase62(row.Id), name: row.Name, captureUrl: captureUrlOf(baseUrl, project, row.Slug), created },
  });

  const wantedName = choice.name.trim();
  if (choice.by === 'name' && !wantedName) {
    return refused({ status: 400, body: undefined, headers: {} }, 'The endpoint has no name yet. Type a name, or choose an endpoint from the list.');
  }

  const list = await get<EndpointsAnswer>(caller, listUrl);
  if (list.status !== 200) return refused(list, describe(list.status, list.body));
  const rows = list.body?.Endpoints ?? [];

  if (choice.by === 'list') {
    // A pick from the list holds the endpoint's URL name (its slug): it is what the sender's
    // URL ends in, and it reads sensibly when n8n carries it into the By Name mode. An id is
    // taken too, for an expression or a workflow saved by an earlier draft.
    const row = rows.find((e) => e.Slug === choice.endpoint) ?? rows.find((e) => guidToBase62(e.Id) === choice.endpoint);
    return row ? settled(row, false) : refused({ status: 404, body: undefined, headers: {} }, describe(404, undefined));
  }

  const slug = slugOf(wantedName);
  // n8n keeps the field's value when the person switches from the list to a name, so the id of
  // the endpoint they had chosen arrives here as if it were a name. It is that endpoint, and
  // must never become a new one named after an id.
  const row =
    rows.find((e) => guidToBase62(e.Id) === wantedName) ??
    rows.find((e) => e.Name.trim().toLowerCase() === wantedName.toLowerCase()) ??
    rows.find((e) => e.Slug === slug);
  if (row) {
    if (row.Suspended) {
      return refused({ status: 409, body: undefined, headers: {} }, `The endpoint "${row.Name}" is suspended. Activate it in FlurryPORT, then try again.`);
    }
    return settled(row, false);
  }

  if (!mayCreate) {
    return refused({ status: 404, body: undefined, headers: {} }, `This project has no endpoint named "${wantedName}". Check the name, or choose an endpoint from the list.`);
  }

  const made = await post<EndpointRow>(caller, listUrl, { Name: wantedName.substring(0, 100), Slug: slug });
  if ((made.status === 200 || made.status === 201) && made.body?.Id) return settled(made.body, true);
  if (made.status === 403) {
    return refused(made, 'This access token can read but cannot create an endpoint. Use a token that can write, or create the endpoint in FlurryPORT and choose it from the list.');
  }
  if (made.status === undefined || made.status === 401 || made.status === 429 || made.status >= 500) return refused(made, describe(made.status, made.body));
  const problem = (made.body ?? {}) as { title?: string; detail?: string };
  if (problem.title === 'endpoint_limit_exceeded') {
    return refused(made, `This plan has no room for another endpoint, so "${wantedName}" was not created. Suspend an endpoint in FlurryPORT or change the plan, or choose an endpoint from the list.`);
  }
  return refused(made, `FlurryPORT did not create the endpoint "${wantedName}". ${String(problem.detail ?? '').trim()}`.trim());
}
