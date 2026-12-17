import type { IDataObject, INodeExecutionData, INodeType, INodeTypeDescription, IPollFunctions, JsonObject } from 'n8n-workflow';
import { NodeApiError, NodeConnectionType, NodeOperationError } from 'n8n-workflow';
import { baseUrlOf, describe, FROM_THE_BEGINNING, get, isPassing, listAfter, listNewest, MAX_PAGE, type HttpOutcome } from './api';
import { choiceKey, resolveEndpoint, type ResolvedEndpoint } from './endpoint';
import { placeholderItem, receivedAtMs } from './events';
import { allowanceOf, endpointChoiceOf, projectOf, searchEndpoints, searchProjects, whereProperties, type PlanAnswer } from './listing';
import { accepted, countHeld, deliver, heldItem, type Where } from './reader';

/** What the trigger keeps between polls, in n8n's saved data for this node. */
interface PollState extends IDataObject {
  /** The project and endpoint as set on the node when the endpoint was last settled. */
  choiceKey?: string;
  /** The endpoint that choice came to: the one picked, or the one found or made for a name. */
  settledEndpointId?: string;
  /** The URL the sender posts to for that endpoint. */
  captureUrl?: string;
  /** The endpoint the cursor belongs to; a different endpoint starts again. */
  endpointId?: string;
  /** Just past the last capture dealt with. */
  cursor?: string;
  /** Captures received up to this time were already announced as held; they are not announced twice. */
  announcedUntilMs?: number;
}

interface TriggerOptions {
  eventsPerPoll?: number;
  settleSeconds?: number;
  rawBody?: boolean;
}

/**
 * The FlurryPORT Pipes trigger. The sender posts to a FlurryPORT URL, which answers at once and
 * keeps the request. This node asks FlurryPORT, on n8n's own poll times, what arrived after the
 * last one it dealt with, and starts the workflow once per poll with those events in the order
 * they arrived. Nothing listens on the n8n side, so n8n needs no public URL and no tunnel, and
 * what arrives while n8n is stopped waits and is collected when it comes back.
 *
 * The second output says so when that happened: one item with the number that waited longer than
 * the person's threshold. They choose whether those are delivered in order or left in FlurryPORT
 * for the Pipes node to fetch after a look.
 */
export class FlurryPortPipesTrigger implements INodeType {
  description: INodeTypeDescription = {
    displayName: 'FlurryPORT Pipes Trigger',
    name: 'flurryPortPipesTrigger',
    icon: { light: 'file:flurryport-pipes.svg', dark: 'file:flurryport-pipes.dark.svg' },
    group: ['trigger'],
    version: 1,
    subtitle: '={{$parameter["whenHeld"] === "hold" ? "leaves held events in FlurryPORT" : "delivers held events in order"}}',
    description: 'Starts the workflow with the webhooks FlurryPORT received, in the order they arrived',
    defaults: { name: 'FlurryPORT Pipes Trigger' },
    polling: true,
    inputs: [],
    outputs: [NodeConnectionType.Main, NodeConnectionType.Main],
    outputNames: ['Events', 'Held While Away'],
    credentials: [{ name: 'flurryPortPipesApi', required: true }],
    properties: [
      ...whereProperties(true),
      {
        displayName: 'Events Held While Away',
        name: 'whenHeld',
        type: 'options',
        required: true,
        default: 'deliver',
        options: [
          {
            name: 'Deliver Them in Order',
            value: 'deliver',
            description: 'Hand over everything that waited, oldest first, then carry on',
          },
          {
            name: 'Leave Them in FlurryPORT',
            value: 'hold',
            description: 'Say how many waited on the second output and carry on from now. The Pipes node fetches them when you decide.',
          },
        ],
        description: 'What to do with events that waited longer than the time below, for example because n8n was stopped',
      },
      {
        displayName: 'Counts as Held After (Minutes)',
        name: 'heldAfterMinutes',
        type: 'number',
        required: true,
        typeOptions: { minValue: 1 },
        default: 15,
        description: 'An event that waited longer than this was held while n8n was away. Set it above your longest poll time.',
      },
      {
        displayName: 'Options',
        name: 'options',
        type: 'collection',
        placeholder: 'Add option',
        default: {},
        options: [
          {
            displayName: 'Events per Poll',
            name: 'eventsPerPoll',
            type: 'number',
            typeOptions: { minValue: 1, maxValue: MAX_PAGE },
            default: 50,
            description: 'The most events one poll hands to the workflow. More than this wait for the next poll.',
          },
          {
            displayName: 'Raw Body',
            name: 'rawBody',
            type: 'boolean',
            default: false,
            description: 'Whether to attach the body exactly as it was received, as a file, for checking a signature',
          },
          {
            displayName: 'Settle Time (Seconds)',
            name: 'settleSeconds',
            type: 'number',
            typeOptions: { minValue: 0, maxValue: 30 },
            default: 5,
            description: 'How long an event rests in FlurryPORT before it is handed over, so that two that arrive together are never handed over out of order',
          },
        ],
      },
    ],
  };

  methods = { listSearch: { searchProjects, searchEndpoints } };

  async poll(this: IPollFunctions): Promise<INodeExecutionData[][] | null> {
    const project = projectOf(this.getNodeParameter('project'));
    const baseUrl = await baseUrlOf(this);
    const choice = endpointChoiceOf(this.getNodeParameter('endpoint', ''));
    const whenHeld = this.getNodeParameter('whenHeld', 'deliver') as 'deliver' | 'hold';
    const heldAfterMs = Math.max(1, Number(this.getNodeParameter('heldAfterMinutes', 15))) * 60_000;
    const options = this.getNodeParameter('options', {}) as TriggerOptions;
    const perPoll = Math.min(Math.max(1, Number(options.eventsPerPoll ?? 50)), MAX_PAGE);
    const settleSeconds = Math.min(Math.max(0, Number(options.settleSeconds ?? 5)), 30);
    const rawBody = options.rawBody === true;
    const nowMs = Date.now();

    /** Says what to fix. With `quiet`, an answer the next poll can mend is waited out instead. */
    const stop = (answer: HttpOutcome<unknown>, message: string, quiet: boolean): null => {
      if (quiet && isPassing(answer.status)) return null;
      if (answer.status === undefined) throw new NodeOperationError(this.getNode(), message);
      throw new NodeApiError(this.getNode(), (answer.body ?? {}) as JsonObject, { message, httpCode: String(answer.status) });
    };
    /** A read that did not answer 200: wait for the next poll when that can mend it, otherwise say what to fix. */
    const notRead = (answer: HttpOutcome<unknown>): null => stop(answer, describe(answer.status, answer.body), true);

    // The test button: the latest real request the endpoint holds, and nothing is remembered.
    // It is also where a named endpoint is made, and where the person is handed its URL.
    if (this.getMode() === 'manual') {
      const settled = await resolveEndpoint(this, baseUrl, project, choice, true);
      if ('unresolved' in settled) return stop(settled.unresolved.answer, settled.unresolved.message, false);
      const target: ResolvedEndpoint = settled.endpoint;
      const where: Where = { baseUrl, endpointId: target.endpointId, captureUrl: target.captureUrl };
      const newest = await listNewest(this, where.baseUrl, where.endpointId, 10);
      if (newest.status !== 200) return stop(newest, describe(newest.status, newest.body), false);
      const latest = accepted(newest.body?.Requests ?? []).slice(0, 1);
      const sample = await deliver(this, where, latest, { nowMs, heldAfterMs, rawBody });
      if (sample.items.length === 0) {
        // Nothing has arrived yet. That is not something to fix, so nothing is raised: n8n
        // draws every raised message as a problem. The person gets an empty item with the URL.
        return [[{ json: placeholderItem(target.captureUrl, target.name, target.created) }], []];
      }
      return [sample.items, []];
    }

    const state = this.getWorkflowStaticData('node') as PollState;

    // The endpoint is settled once for a choice and remembered, so a poll costs no more than it
    // did. A named endpoint that does not exist is made here, on the poll n8n runs as the
    // workflow is switched on.
    const key = choiceKey(project, choice);
    if (state.choiceKey !== key || !state.settledEndpointId) {
      delete state.choiceKey;
      delete state.settledEndpointId;
      delete state.captureUrl;
      const settled = await resolveEndpoint(this, baseUrl, project, choice, true);
      if ('unresolved' in settled) return stop(settled.unresolved.answer, settled.unresolved.message, true);
      state.choiceKey = key;
      state.settledEndpointId = settled.endpoint.endpointId;
      state.captureUrl = settled.endpoint.captureUrl;
    }
    const where: Where = { baseUrl, endpointId: state.settledEndpointId, captureUrl: state.captureUrl };

    if (state.endpointId !== where.endpointId) {
      state.endpointId = where.endpointId;
      delete state.cursor;
      delete state.announcedUntilMs;
    }

    // First poll for this endpoint: start from now. What the endpoint already holds was there
    // before the workflow was switched on and is not replayed into it.
    if (!state.cursor) {
      const newest = await listNewest(this, where.baseUrl, where.endpointId, 1);
      if (newest.status !== 200) return notRead(newest);
      state.cursor = newest.body?.NextCursor || FROM_THE_BEGINNING;
      return null;
    }

    const fromCursor = state.cursor;
    const page = await listAfter(this, where.baseUrl, where.endpointId, fromCursor, perPoll, settleSeconds);
    if (page.status !== 200) return notRead(page);
    const rows = page.body?.Requests ?? [];
    if (rows.length === 0) return null;
    const wanted = accepted(rows);
    if (wanted.length === 0) {
      state.cursor = page.body?.NextCursor ?? rows[rows.length - 1].Cursor ?? fromCursor;
      return null;
    }

    // Held while away: the oldest one waiting has waited longer than the threshold, and it was
    // not part of a wait already announced.
    const oldestMs = receivedAtMs(wanted[0].CreatedAt);
    const announced = state.announcedUntilMs !== undefined && oldestMs <= state.announcedUntilMs;
    const notices: INodeExecutionData[] = [];
    if (nowMs - oldestMs > heldAfterMs && !announced) {
      const held = await countHeld(this, where, fromCursor, nowMs, heldAfterMs, settleSeconds);
      // A count that could not be finished is not acted on: nothing moves, and the next poll
      // counts again.
      if (held.stopped) return notRead(held.stopped);
      if (held.count > 0) {
        const plan = await get<PlanAnswer>(this, `${where.baseUrl}/api/v1/projects/${project}/plan`);
        const allowance = plan.status === 200 ? allowanceOf(plan.body?.Caps) : undefined;
        notices.push({ json: heldItem(held, fromCursor, whenHeld === 'deliver', allowance) });
        if (whenHeld === 'hold' && held.untilCursor) {
          // Step past what was held and leave it where it is. What arrived since is collected
          // on the next poll.
          state.cursor = held.untilCursor;
          state.announcedUntilMs = held.lastReceivedMs;
          return [[], notices];
        }
        state.announcedUntilMs = Math.max(held.lastReceivedMs ?? 0, nowMs);
      }
    } else if (announced && rows.length >= perPoll) {
      // Still working through a wait that was announced: what queued up behind it meanwhile
      // belongs to the same wait.
      state.announcedUntilMs = Math.max(state.announcedUntilMs ?? 0, nowMs);
    }

    const delivery = await deliver(this, where, rows, { nowMs, heldAfterMs, rawBody });
    if (delivery.cursor) state.cursor = delivery.cursor;
    if (!delivery.stopped) state.cursor = page.body?.NextCursor ?? state.cursor;
    if (delivery.items.length === 0 && notices.length === 0) {
      return delivery.stopped ? notRead(delivery.stopped) : null;
    }
    return [delivery.items, notices];
  }
}
