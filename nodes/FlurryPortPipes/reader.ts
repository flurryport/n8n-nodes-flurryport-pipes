import type { IDataObject, IExecuteFunctions, INodeExecutionData, IPollFunctions } from 'n8n-workflow';
import { listAfter, MAX_PAGE, readCapture, type HttpOutcome } from './api';
import { guidToBase62 } from './base62';
import { accepted, bytesOf, eventItem, receivedAtIso, receivedAtMs, type CapturePage, type CaptureRow } from './events';

type Caller = IPollFunctions | IExecuteFunctions;

/** The most pages one count reads: 2,000 rows. Past that the count says it is not complete. */
const SURVEY_PAGES = 20;

/** The name of the file a raw body is carried in, as the Webhook trigger names it. */
const RAW_BODY_PROPERTY = 'data';

export interface Where {
  baseUrl: string;
  endpointId: string;
  /** The URL the sender posts to, when the node has settled it. It rides on each item. */
  captureUrl?: string;
}

/** What waited longer than the person's own threshold: how many, from when to when, and where it ends. */
export interface Held {
  count: number;
  /** False when the count stopped at the page limit and more are waiting behind it. */
  complete: boolean;
  firstReceivedAt?: string;
  lastReceivedAt?: string;
  lastReceivedMs?: number;
  /** The cursor of the last held row, so a reader can resume just past what was held. */
  untilCursor?: string;
  /** The answer that stopped the count early, when one did. */
  stopped?: HttpOutcome<CapturePage>;
}

/**
 * Counts what has been waiting longer than the threshold, reading the list only. The list is in
 * arrival order, so the first row that has not waited that long ends the count: it and what
 * follows are ordinary traffic.
 */
export async function countHeld(caller: Caller, where: Where, fromCursor: string, nowMs: number, heldAfterMs: number, settleSeconds: number): Promise<Held> {
  const held: Held = { count: 0, complete: false };
  let cursor = fromCursor;
  for (let page = 0; page < SURVEY_PAGES; page++) {
    const answer = await listAfter(caller, where.baseUrl, where.endpointId, cursor, MAX_PAGE, settleSeconds);
    if (answer.status !== 200) {
      held.stopped = answer;
      return held;
    }
    const rows = answer.body?.Requests ?? [];
    for (const row of rows) {
      const ms = receivedAtMs(row.CreatedAt);
      if (nowMs - ms <= heldAfterMs) {
        held.complete = true;
        return held;
      }
      if (row.Cursor) held.untilCursor = row.Cursor;
      if (row.RejectionReason) continue;
      held.count++;
      held.firstReceivedAt ??= receivedAtIso(row.CreatedAt);
      held.lastReceivedAt = receivedAtIso(row.CreatedAt);
      held.lastReceivedMs = ms;
    }
    if (rows.length < MAX_PAGE) {
      held.complete = true;
      return held;
    }
    cursor = answer.body?.NextCursor ?? cursor;
  }
  return held;
}

export interface Delivery {
  items: INodeExecutionData[];
  /** The cursor just past the last row dealt with, or undefined when not one row was. */
  cursor?: string;
  /** The answer that stopped the hand-over before the end of the rows, when one did. */
  stopped?: HttpOutcome<unknown>;
}

/**
 * Reads each accepted row by id, in order, and makes one item of it. A row that is gone by the
 * time it is read (its retention ended) is passed. Any other answer stops the hand-over there,
 * so nothing is delivered out of order: the cursor stays before the row that could not be read.
 */
export async function deliver(
  caller: Caller,
  where: Where,
  rows: CaptureRow[],
  options: { nowMs: number; heldAfterMs: number; rawBody: boolean; pairedItem?: number },
): Promise<Delivery> {
  const delivery: Delivery = { items: [] };
  for (const row of rows) {
    if (row.RejectionReason) {
      if (row.Cursor) delivery.cursor = row.Cursor;
      continue;
    }
    const answer = await readCapture(caller, where.baseUrl, where.endpointId, guidToBase62(row.Id));
    if (answer.status === 404) {
      if (row.Cursor) delivery.cursor = row.Cursor;
      continue;
    }
    if (answer.status !== 200 || !answer.body) {
      delivery.stopped = answer;
      return delivery;
    }
    const item: INodeExecutionData = { json: eventItem(answer.body, options.nowMs, options.heldAfterMs, where.captureUrl) };
    if (options.rawBody) {
      const bytes = bytesOf(answer.body);
      item.binary = { [RAW_BODY_PROPERTY]: await caller.helpers.prepareBinaryData(bytes, 'body', answer.body.ContentType ?? undefined) };
    }
    if (options.pairedItem !== undefined) item.pairedItem = { item: options.pairedItem };
    delivery.items.push(item);
    if (row.Cursor) delivery.cursor = row.Cursor;
  }
  return delivery;
}

/** The item that says events were held: the count, the span, and the two cursors that bound it. */
export function heldItem(held: Held, fromCursor: string, delivering: boolean, allowance: IDataObject | undefined): IDataObject {
  const json: IDataObject = {
    held: held.count,
    countIsComplete: held.complete,
    firstReceivedAt: held.firstReceivedAt ?? '',
    lastReceivedAt: held.lastReceivedAt ?? '',
    delivering,
    fromCursor,
    untilCursor: held.untilCursor ?? '',
  };
  if (allowance) json.allowance = allowance;
  return json;
}

export { accepted };
