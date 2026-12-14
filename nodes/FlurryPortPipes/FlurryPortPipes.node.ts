import type { IExecuteFunctions, INodeExecutionData, INodeType, INodeTypeDescription, JsonObject } from 'n8n-workflow';
import { NodeApiError, NodeConnectionType, NodeOperationError } from 'n8n-workflow';
import { baseUrlOf, describe, FROM_THE_BEGINNING, listAfter, MAX_PAGE } from './api';
import { choiceKey, resolveEndpoint, type Resolution } from './endpoint';
import type { CaptureRow } from './events';
import { endpointChoiceOf, getProjects, searchEndpoints, whereProperties } from './listing';
import { deliver, type Where } from './reader';

/** The most events one input item fetches, whatever is asked: a bound on one execution's memory. */
const MOST_AT_ONCE = 5000;

/**
 * The FlurryPORT Pipes node: fetches events the trigger left in FlurryPORT. The trigger's second
 * output says how many were held and gives the two cursors that bound them; wired into this
 * node after a look, an approval or a wait, they come out here oldest first, in the same shape
 * the trigger hands over.
 */
export class FlurryPortPipes implements INodeType {
  description: INodeTypeDescription = {
    displayName: 'FlurryPORT Pipes',
    name: 'flurryPortPipes',
    icon: { light: 'file:flurryport-pipes.svg', dark: 'file:flurryport-pipes.dark.svg' },
    group: ['input'],
    version: 1,
    subtitle: '={{$parameter["operation"]}}',
    description: 'Fetch the webhooks FlurryPORT held while n8n was away, in the order they arrived',
    defaults: { name: 'FlurryPORT Pipes' },
    inputs: [NodeConnectionType.Main],
    outputs: [NodeConnectionType.Main],
    usableAsTool: true,
    credentials: [{ name: 'flurryPortPipesApi', required: true }],
    properties: [
      {
        displayName: 'Resource',
        name: 'resource',
        type: 'options',
        noDataExpression: true,
        options: [{ name: 'Held Event', value: 'heldEvent' }],
        default: 'heldEvent',
      },
      {
        displayName: 'Operation',
        name: 'operation',
        type: 'options',
        noDataExpression: true,
        displayOptions: { show: { resource: ['heldEvent'] } },
        options: [{ name: 'Get Many', value: 'getAll', action: 'Get many held events', description: 'Fetch held events, oldest first' }],
        default: 'getAll',
      },
      ...whereProperties(false),
      {
        displayName: 'Return All',
        name: 'returnAll',
        type: 'boolean',
        default: false,
        description: 'Whether to return all results or only up to a given limit',
      },
      {
        displayName: 'Limit',
        name: 'limit',
        type: 'number',
        typeOptions: { minValue: 1 },
        default: 50,
        displayOptions: { show: { returnAll: [false] } },
        description: 'Max number of results to return',
      },
      {
        // The two cursors and the raw body may each be left out, so n8n's rules put them in a
        // collection (2026-12-14, before the first release: where a saved workflow keeps a
        // field cannot move afterwards). The cursors are filled in from the start, so a wire
        // from the trigger's second output works untouched.
        displayName: 'Options',
        name: 'options',
        type: 'collection',
        placeholder: 'Add option',
        default: { fromCursor: '={{ $json.fromCursor }}', untilCursor: '={{ $json.untilCursor }}' },
        options: [
          {
            displayName: 'From Cursor',
            name: 'fromCursor',
            type: 'string',
            default: '={{ $json.fromCursor }}',
            description: 'Where the held events begin. The trigger gives this on its second output. Leave empty to begin at the first event the endpoint holds.',
          },
          {
            displayName: 'Raw Body',
            name: 'rawBody',
            type: 'boolean',
            default: false,
            description: 'Whether to attach the body exactly as it was received, as a file, for checking a signature',
          },
          {
            displayName: 'Until Cursor',
            name: 'untilCursor',
            type: 'string',
            default: '={{ $json.untilCursor }}',
            description: 'Where the held events end. The trigger gives this on its second output. Leave empty to fetch everything that arrived after the first cursor.',
          },
        ],
      },
    ],
  };

  methods = { loadOptions: { getProjects }, listSearch: { searchEndpoints } };

  async execute(this: IExecuteFunctions): Promise<INodeExecutionData[][]> {
    const inputs = this.getInputData();
    const baseUrl = await baseUrlOf(this);
    const out: INodeExecutionData[] = [];

    // Each endpoint is settled once for the execution, however many items name it.
    const settledBy = new Map<string, Resolution>();

    for (let i = 0; i < inputs.length; i++) {
      const project = String(this.getNodeParameter('project', i, '') ?? '');
      const choice = endpointChoiceOf(this.getNodeParameter('endpoint', i, ''));
      const key = choiceKey(project, choice);
      let settled = settledBy.get(key);
      if (!settled) {
        // This node never makes an endpoint: there is nothing held on one that did not exist.
        settled = await resolveEndpoint(this, baseUrl, project, choice, false);
        settledBy.set(key, settled);
      }
      if ('unresolved' in settled) {
        const { answer, message } = settled.unresolved;
        if (this.continueOnFail()) {
          out.push({ json: { error: message }, pairedItem: { item: i } });
          continue;
        }
        if (answer.status === undefined) throw new NodeOperationError(this.getNode(), message, { itemIndex: i });
        throw new NodeApiError(this.getNode(), (answer.body ?? {}) as JsonObject, { message, httpCode: String(answer.status), itemIndex: i });
      }
      const where: Where = { baseUrl, endpointId: settled.endpoint.endpointId, captureUrl: settled.endpoint.captureUrl };
      // An option taken out of the collection reads as its fallback: no cursor, no raw body.
      const untilCursor = String(this.getNodeParameter('options.untilCursor', i, '') ?? '');
      const returnAll = this.getNodeParameter('returnAll', i, false) as boolean;
      const most = returnAll ? MOST_AT_ONCE : Math.min(Math.max(1, Number(this.getNodeParameter('limit', i, 50))), MOST_AT_ONCE);
      const rawBody = this.getNodeParameter('options.rawBody', i, false) === true;
      let cursor = String(this.getNodeParameter('options.fromCursor', i, '') ?? '') || FROM_THE_BEGINNING;
      let fetched = 0;
      let reachedEnd = false;

      while (!reachedEnd && fetched < most) {
        const asked = Math.min(MAX_PAGE, most - fetched);
        const page = await listAfter(this, baseUrl, where.endpointId, cursor, asked, 0);
        if (page.status !== 200) {
          const message = describe(page.status, page.body);
          if (this.continueOnFail()) {
            out.push({ json: { error: message }, pairedItem: { item: i } });
            break;
          }
          if (page.status === undefined) throw new NodeOperationError(this.getNode(), message, { itemIndex: i });
          throw new NodeApiError(this.getNode(), (page.body ?? {}) as JsonObject, { message, httpCode: String(page.status), itemIndex: i });
        }

        const rows: CaptureRow[] = [];
        for (const row of page.body?.Requests ?? []) {
          rows.push(row);
          if (untilCursor && row.Cursor === untilCursor) {
            reachedEnd = true;
            break;
          }
        }
        if (rows.length === 0) break;

        const delivery = await deliver(this, where, rows, { nowMs: Date.now(), heldAfterMs: 0, rawBody, pairedItem: i });
        out.push(...delivery.items);
        fetched += delivery.items.length;
        if (delivery.stopped) {
          const message = describe(delivery.stopped.status, delivery.stopped.body);
          if (this.continueOnFail()) {
            out.push({ json: { error: message }, pairedItem: { item: i } });
            break;
          }
          if (delivery.stopped.status === undefined) throw new NodeOperationError(this.getNode(), message, { itemIndex: i });
          throw new NodeApiError(this.getNode(), (delivery.stopped.body ?? {}) as JsonObject, { message, httpCode: String(delivery.stopped.status), itemIndex: i });
        }
        // A page shorter than was asked for is the last one.
        if ((page.body?.Requests ?? []).length < asked) reachedEnd = true;
        cursor = rows[rows.length - 1].Cursor ?? page.body?.NextCursor ?? cursor;
      }
    }

    return [out];
  }
}
