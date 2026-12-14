import type { IDataObject } from 'n8n-workflow';
import { guidToBase62 } from './base62';

/** One row of the capture list, as the API spells it. Only what the node reads. */
export interface CaptureRow {
  Id: string;
  HttpMethod?: string;
  ContentType?: string | null;
  CreatedAt: string;
  RejectionReason?: string | null;
  Cursor?: string | null;
}

/** One capture read by id: the row plus the headers, the query string and the bytes. */
export interface CaptureDetail extends CaptureRow {
  Headers?: string | null;
  QueryString?: string | null;
  BodyBytes?: string | null;
  ProviderHint?: string | null;
  ProviderEventType?: string | null;
}

/** A page of the capture list. */
export interface CapturePage {
  Requests?: CaptureRow[];
  NextCursor?: string | null;
}

/**
 * The time a capture was received, in milliseconds. The API writes UTC without a zone mark,
 * and JavaScript would read that as local time, so the mark is added when it is missing.
 */
export function receivedAtMs(createdAt: string): number {
  const marked = /(Z|[+-]\d\d:?\d\d)$/.test(createdAt) ? createdAt : `${createdAt}Z`;
  return Date.parse(marked);
}

/** The time as n8n users see it elsewhere: ISO 8601 in UTC, to the millisecond. */
export function receivedAtIso(createdAt: string): string {
  const ms = receivedAtMs(createdAt);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : createdAt;
}

/**
 * The headers as n8n's own Webhook trigger hands them over: lower-case names, one string each.
 * FlurryPORT stores them as a JSON object of name to list of values.
 */
export function headersOf(stored: string | null | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!stored) return out;
  let parsed: unknown;
  try {
    parsed = JSON.parse(stored);
  } catch {
    return out;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return out;
  for (const [name, value] of Object.entries(parsed as Record<string, unknown>)) {
    out[name.toLowerCase()] = Array.isArray(value) ? value.map(String).join(', ') : String(value ?? '');
  }
  return out;
}

/** The query string as an object; a name that repeats becomes a list. */
export function queryOf(stored: string | null | undefined): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {};
  if (!stored) return out;
  const params = new URLSearchParams(stored.startsWith('?') ? stored.substring(1) : stored);
  for (const name of new Set(params.keys())) {
    const values = params.getAll(name);
    out[name] = values.length === 1 ? values[0] : values;
  }
  return out;
}

/** The bytes as text, or undefined when they are not UTF-8 text. */
export function textOf(bytes: Buffer): string | undefined {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return undefined;
  }
}

/**
 * The body as the Webhook trigger would hand it over: JSON parsed, a form as an object, other
 * text as a string. Bytes that are not text give an empty object; the raw body option carries
 * them as a file.
 */
export function bodyOf(bytes: Buffer, contentType: string | null | undefined): unknown {
  if (bytes.length === 0) return {};
  const text = textOf(bytes);
  if (text === undefined) return {};
  const type = (contentType ?? '').toLowerCase();
  if (type.includes('application/x-www-form-urlencoded')) return queryOf(text);
  if (type.includes('json') || /^\s*[[{]/.test(text)) {
    try {
      return JSON.parse(text);
    } catch {
      return text;
    }
  }
  return text;
}

/** The bytes of a capture read by id. The API sends them as Base64. */
export function bytesOf(detail: CaptureDetail): Buffer {
  return Buffer.from(detail.BodyBytes ?? '', 'base64');
}

/**
 * One n8n item for one captured request. headers, params, query and body sit where the Webhook
 * trigger puts them, so a workflow built on that trigger reads this one with the same
 * expressions. What FlurryPORT adds sits under `flurryport`.
 */
export function eventItem(detail: CaptureDetail, nowMs: number, heldAfterMs: number, webhookUrl?: string): IDataObject {
  const bytes = bytesOf(detail);
  const receivedMs = receivedAtMs(detail.CreatedAt);
  const waitedMs = Number.isFinite(receivedMs) ? Math.max(0, nowMs - receivedMs) : 0;
  return {
    // The URL the sender posts to. First, so it is the first column in n8n's table, where it
    // is seen and copied without scrolling; the order of the keys changes no expression.
    webhookUrl: webhookUrl ?? '',
    headers: headersOf(detail.Headers),
    params: {},
    query: queryOf(detail.QueryString),
    body: bodyOf(bytes, detail.ContentType) as IDataObject,
    flurryport: {
      captureId: guidToBase62(detail.Id),
      receivedAt: receivedAtIso(detail.CreatedAt),
      method: detail.HttpMethod ?? '',
      contentType: detail.ContentType ?? '',
      provider: detail.ProviderHint ?? '',
      eventType: detail.ProviderEventType ?? '',
      waitedSeconds: Math.round(waitedMs / 1000),
      heldWhileAway: waitedMs > heldAfterMs,
    },
  };
}

/**
 * What the test button hands over when the endpoint holds nothing yet: an item in the shape of
 * an event, empty, with the URL to send to and a line saying it is not an event. A live run
 * never makes one.
 */
export function placeholderItem(webhookUrl: string, endpointName: string, created: boolean): IDataObject {
  return {
    webhookUrl,
    headers: {},
    params: {},
    query: {},
    body: {},
    flurryport: {
      placeholder: true,
      endpointCreated: created,
      note: created
        ? `FlurryPORT created the endpoint "${endpointName}". This is a placeholder, not an event. Send a request to the webhook URL, then fetch again.`
        : 'No request has reached this endpoint yet. This is a placeholder, not an event. Send a request to the webhook URL, then fetch again.',
      captureId: '',
      receivedAt: '',
      method: '',
      contentType: '',
      provider: '',
      eventType: '',
      waitedSeconds: 0,
      heldWhileAway: false,
    },
  };
}

/** The rows a workflow is handed: FlurryPORT keeps a row for a request it refused, with no payload. */
export function accepted(rows: CaptureRow[]): CaptureRow[] {
  return rows.filter((r) => !r.RejectionReason);
}
