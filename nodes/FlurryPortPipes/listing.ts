import type { ILoadOptionsFunctions, INodeListSearchResult, INodeProperties } from 'n8n-workflow';
import { NodeOperationError } from 'n8n-workflow';
import { baseUrlOf, describe, get } from './api';
import { guidToBase62 } from './base62';
import { captureUrlOf, type EndpointChoice, type EndpointsAnswer } from './endpoint';

interface ProjectsAnswer {
  Projects?: Array<{ Id: string; Name: string; Suspended?: boolean }>;
}

export interface PlanCaps {
  State?: string;
  DailyLimit?: number;
  DailyUsed?: number;
  MonthlyLimit?: number;
  MonthlyUsed?: number;
}

export interface PlanAnswer {
  Caps?: PlanCaps | null;
}

/**
 * The project and the endpoint. The project is chosen from a list read with the credential, or
 * given by its id. The endpoint is chosen from a list or named; the trigger makes a named
 * endpoint that does not exist yet (`mayCreate`), the Pipes node only looks it up. Shared by
 * both nodes.
 */
export function whereProperties(mayCreate: boolean): INodeProperties[] {
  return [
    {
      // n8n's own switch, as on the endpoint: it saves the name beside the id, so a past run
      // shows the project by name. A plain list saved the id alone, and a past run's panel,
      // which reads no list, showed the bare id with a warning.
      displayName: 'Project',
      name: 'project',
      type: 'resourceLocator',
      default: { mode: 'list', value: '' },
      required: true,
      description: 'The FlurryPORT project the endpoint is in',
      modes: [
        {
          displayName: 'From List',
          name: 'list',
          type: 'list',
          placeholder: 'Select a project...',
          typeOptions: { searchListMethod: 'searchProjects', searchable: true },
        },
        {
          displayName: 'By ID',
          name: 'id',
          type: 'string',
          placeholder: 'e.g. 5vK2mQ8xRt3LpZ7aWc1NdB',
        },
      ],
    },
    {
      // One field with n8n's own switch inside it: from the list, or by name.
      displayName: 'Endpoint',
      name: 'endpoint',
      type: 'resourceLocator',
      default: { mode: 'list', value: '' },
      required: true,
      typeOptions: { loadOptionsDependsOn: ['project.value'] },
      description: 'An endpoint is a webhook URL that FlurryPORT keeps for you. The sender posts to it, and it stays the same when n8n restarts or moves.',
      modes: [
        {
          displayName: 'From List',
          name: 'list',
          type: 'list',
          placeholder: 'Select an endpoint...',
          // n8n draws the names only in this list, so the URL is pointed to from here.
          hint: mayCreate ? "Fetch a test event to see this endpoint's webhook URL" : undefined,
          typeOptions: { searchListMethod: 'searchEndpoints', searchable: true },
        },
        {
          displayName: 'By Name',
          name: 'name',
          type: 'string',
          placeholder: 'e.g. Stripe orders',
          hint: mayCreate
            ? 'If the project has no endpoint by this name, it is created when you fetch a test event or switch the workflow on. Creating needs an access token that can write.'
            : 'The name of an endpoint in the project',
        },
      ],
    },
  ];
}

/**
 * The endpoint as the person set it on the node: n8n hands the field over as its mode and its
 * value. A bare string is an id (an expression, or a workflow saved by an earlier draft).
 */
export function endpointChoiceOf(raw: unknown): EndpointChoice {
  if (raw && typeof raw === 'object') {
    const set = raw as { mode?: string; value?: unknown };
    const value = String(set.value ?? '');
    return set.mode === 'name' ? { by: 'name', endpoint: '', name: value } : { by: 'list', endpoint: value, name: '' };
  }
  return { by: 'list', endpoint: String(raw ?? ''), name: '' };
}

/**
 * The project as the person set it on the node: n8n hands the field over as its mode and its
 * value. A bare string is an id (an expression, or a workflow saved by 0.1.1 or earlier, where
 * the field was a plain list).
 */
export function projectOf(raw: unknown): string {
  if (raw && typeof raw === 'object') return String((raw as { value?: unknown }).value ?? '').trim();
  return String(raw ?? '').trim();
}

/** The account's projects, by name, for the Project field's list. */
export async function searchProjects(this: ILoadOptionsFunctions, filter?: string): Promise<INodeListSearchResult> {
  const baseUrl = await baseUrlOf(this);
  const answer = await get<ProjectsAnswer>(this, `${baseUrl}/api/v1/projects`);
  if (answer.status !== 200) throw new NodeOperationError(this.getNode(), describe(answer.status, answer.body));
  const wanted = (filter ?? '').trim().toLowerCase();
  const results = (answer.body?.Projects ?? [])
    .filter((p) => !p.Suspended && (!wanted || p.Name.toLowerCase().includes(wanted)))
    .map((p) => ({ name: p.Name, value: guidToBase62(p.Id) }))
    .sort((a, b) => a.name.localeCompare(b.name));
  return { results };
}

/**
 * The project's endpoints, by name, for the Endpoint field's list. Each line carries the webhook
 * URL to give the sender and, where the plan has a daily limit, the figure, so both are in
 * front of the person as they choose. A line has no link of its own: the webhook URL records
 * whatever is sent to it, a browser's visit included.
 */
export async function searchEndpoints(this: ILoadOptionsFunctions, filter?: string): Promise<INodeListSearchResult> {
  const project = projectOf(this.getCurrentNodeParameter('project'));
  if (!project) return { results: [] };
  const baseUrl = await baseUrlOf(this);
  const answer = await get<EndpointsAnswer>(this, `${baseUrl}/api/v1/projects/${project}/endpoints`);
  if (answer.status !== 200) throw new NodeOperationError(this.getNode(), describe(answer.status, answer.body));

  const plan = await get<PlanAnswer>(this, `${baseUrl}/api/v1/projects/${project}/plan`);
  const daily = plan.status === 200 ? Number(plan.body?.Caps?.DailyLimit ?? 0) : 0;
  // No full stop after the URL: it would be copied with it.
  const limit = daily > 0 ? ` (this plan records up to ${daily.toLocaleString('en-US')} requests a day)` : '';

  const wanted = (filter ?? '').trim().toLowerCase();
  const results = (answer.body?.Endpoints ?? [])
    .filter((e) => !e.Suspended && (!wanted || e.Name.toLowerCase().includes(wanted) || e.Slug.includes(wanted)))
    // The value is the slug, not the id: n8n keeps it when the mode is switched, and an id in
    // the By Name box reads as noise.
    .map((e) => ({ name: e.Name, value: e.Slug, description: `Webhook URL: ${captureUrlOf(baseUrl, project, e.Slug)}${limit}` }))
    .sort((a, b) => a.name.localeCompare(b.name));
  return { results };
}

/** The plan's limits as the node writes them on an item, or undefined when the plan could not be read. */
export function allowanceOf(caps: PlanCaps | null | undefined) {
  if (!caps) return undefined;
  return {
    state: caps.State ?? '',
    dailyLimit: caps.DailyLimit ?? 0,
    dailyUsed: caps.DailyUsed ?? 0,
    monthlyLimit: caps.MonthlyLimit ?? 0,
    monthlyUsed: caps.MonthlyUsed ?? 0,
  };
}
