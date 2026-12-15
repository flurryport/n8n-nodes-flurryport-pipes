# n8n-nodes-flurryport-pipes

An n8n community node for [FlurryPORT](https://flurryport.io/docs) Pipes. It lets a self-hosted
n8n receive webhooks without a public address.

n8n's Webhook node works when the sender can reach n8n. A self-hosted n8n behind a router or a
firewall has no address the sender can reach, and a sender that calls while n8n is stopped gets
no answer. This node fills that gap. The sender posts to a FlurryPORT URL. FlurryPORT answers at
once and keeps the request. n8n collects what arrived, on its own poll times.

- **No public address for n8n.** n8n asks FlurryPORT. FlurryPORT never calls n8n, so there is
  no port to open and no tunnel to keep running.
- **Held while n8n is away.** What arrives while n8n is stopped or being upgraded waits in
  FlurryPORT, encrypted at rest, and is handed over in the order it arrived when n8n is back.
- **You are told, and you choose.** When events waited, a second output says how many. Deliver
  them in order, or leave them in FlurryPORT and fetch them after a look.
- **One URL that stays.** The webhook URL stays the same when n8n restarts or moves.

To use it you need a FlurryPORT account. [Create one free](https://flurryport.io/register?ref=n8n).

Help: [flurryport.io/docs/pipes/n8n](https://flurryport.io/docs/pipes/n8n).

## How it works

1. In FlurryPORT, an endpoint is a webhook URL that is kept for you. Give that URL to the
   service that sends the webhook.
2. The service posts to the URL. FlurryPORT answers it at once and stores the request.
3. The **FlurryPORT Pipes Trigger** asks FlurryPORT, on the poll times you set in n8n, what
   arrived after the last event it dealt with, and starts the workflow with those events,
   oldest first.

Each event is one item, with `headers`, `params`, `query` and `body` where n8n's own Webhook
trigger puts them. A workflow built on the Webhook trigger reads this one with the same
expressions.

```json
{
  "webhookUrl": "https://api.flurryport.io/api/v1/capture/…/orders",
  "headers": { "content-type": "application/json" },
  "params": {},
  "query": {},
  "body": { "orderId": "1001" },
  "flurryport": {
    "captureId": "2BsK…",
    "receivedAt": "2026-12-09T22:31:29.735Z",
    "method": "POST",
    "contentType": "application/json",
    "provider": "",
    "eventType": "",
    "waitedSeconds": 41,
    "heldWhileAway": false
  }
}
```

## What it is not

- **Not for a webhook that needs a reply your workflow computes.** FlurryPORT answers the
  sender itself, before n8n has seen the request. A service that expects a challenge answered,
  or data back in the response, cannot go through it.
- **Not instant.** An event reaches the workflow on the next poll. n8n's shortest poll time is
  one minute.
- **Not a change to n8n's own trigger nodes.** A trigger node for a service registers n8n's
  URL with that service. To receive through FlurryPORT, use this trigger and give the service
  the FlurryPORT URL yourself.
- **Not needed on n8n Cloud**, which already has a public address.

## What the node sends

The node reads from FlurryPORT. With your access token it reads your projects, the endpoints of
the project you chose, that project's plan limits, and the requests the endpoint received.

It writes one thing, and only when you ask: an endpoint you named that does not exist yet.

Every call carries two more headers: the version of this node, and whether the call came from
a workflow that is switched on or from the n8n editor. FlurryPORT notes, once a day for an
account, that the node called and which of the two it was. It uses that to count how many
people use the node.

The node does not send your workflow, its name or ID, execution data, n8n's logs or settings,
or anything that identifies your n8n instance.

## Install

This is a community node for self-hosted n8n. In n8n, open **Settings**, **Community nodes**,
**Install**, and enter `n8n-nodes-flurryport-pipes`.

n8n has not verified this node, so it is not offered in the nodes panel of n8n Cloud.

## Credential

**FlurryPORT Pipes API** takes two values:

- **Access Token**: it starts with `fp_`. In FlurryPORT, open **Settings** and choose
  **Generate token** under **Access tokens**. Read-only is enough, unless you want the trigger
  to create an endpoint you name, which needs a token that can write. Leave **Redact PII** off,
  or events arrive with personal data masked. The token is shown once.
- **API Base URL**: leave it as it is.

The credential test reads your projects.

## FlurryPORT Pipes Trigger

- **Project** and **Endpoint**: choose the endpoint from the list, where each line shows its
  webhook URL and your plan's daily limit, or name one. A named endpoint that the project does
  not have is created when you fetch a test event or switch the workflow on.
- **Events Held While Away**: **Deliver Them in Order** (the default) or **Leave Them in
  FlurryPORT**.
- **Counts as Held After (Minutes)**: an event that waited longer than this was held while n8n
  was away. Default 15. Set it above your longest poll time.
- Options: **Events per Poll** (default 50, at most 100; more wait for the next poll),
  **Raw Body** and **Settle Time (Seconds)** (default 5: an event rests that long before it is
  handed over, so two that arrive together keep their order).

**Fetch Test Event** hands over the latest real request the endpoint holds. If nothing has
arrived yet it hands over a placeholder that carries the webhook URL, so you can copy it.

When a workflow is switched on, the trigger starts from that moment. What the endpoint already
held is not delivered into the workflow.

## Held while away

The trigger has two outputs, **Events** and **Held While Away**. When the oldest waiting event
has waited longer than your threshold, the second output gives one item for that wait:

```json
{
  "held": 2,
  "countIsComplete": true,
  "firstReceivedAt": "2026-12-08T19:02:11.000Z",
  "lastReceivedAt": "2026-12-08T19:02:40.000Z",
  "delivering": false,
  "fromCursor": "…",
  "untilCursor": "…",
  "allowance": { "state": "open", "dailyLimit": 100, "dailyUsed": 5, "monthlyLimit": 3000, "monthlyUsed": 5 }
}
```

With **Deliver Them in Order** the held events also come out of the first output, oldest first,
each marked `heldWhileAway: true`. With **Leave Them in FlurryPORT** nothing is delivered and
the trigger carries on from now.

## FlurryPORT Pipes

The second node fetches events the trigger left in FlurryPORT. Wire the trigger's second output
through whatever should come first (a message to you, an approval, a wait) and then into this
node. It takes **From Cursor** and **Until Cursor** from that item and hands over the events
between them, oldest first, in the same shape the trigger gives.

- **Held Event**, **Get Many** (`Get many held events`): **Return All** or a **Limit**
  (default 50).
- Options: **From Cursor** and **Until Cursor**, both filled in from the start so a wire from
  the trigger's second output works as it is, and **Raw Body**. Take a cursor out to fetch
  from the first event the endpoint holds, or up to the newest.

## Checking a signature

A sender's signature is computed over the exact bytes it sent. FlurryPORT stores each request
byte for byte, and **Raw Body** attaches those bytes to the item as a file (binary property
`data`), next to the headers the sender sent. Check the signature against that, not against
the parsed `body`.

## Limits

- **Your plan's limits apply.** Each plan records up to a number of requests a day and a
  month. The endpoint list in the node shows the daily figure. What happens past a limit is on
  the [plans page](https://flurryport.io/docs/plans).
- **Requests are kept for your plan's retention period.** If n8n is away for longer than that,
  the oldest requests are gone when it comes back.
- **A poll has a time budget in n8n**, so one poll hands over 50 events by default. A larger
  backlog arrives over the next polls, still in order.

## Development

```bash
npm install --ignore-scripts
npm run lint    # n8n's linter, through @n8n/node-cli
npm test        # builds with n8n-node build, then node --test
npm run dev     # runs n8n with the node loaded
```

`--ignore-scripts` skips building a native part of the `n8n-workflow` peer dependency, which
the node does not use. n8n's own installer skips it too.

Tested against n8n 2.47.7: the nodes and the credential load, the credential test passes, events
sent while n8n ran arrived as one execution in order, and events sent while n8n was stopped were
handed over in order when it started again, with both settings of **Events Held While Away**.

## Releases

Releases are built and published to npm from this repository by a GitHub Action
(`.github/workflows/publish.yml`), on a version tag, with an npm provenance statement.

MIT licensed.
