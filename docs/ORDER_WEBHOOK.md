# Order webhook (for the shop website)

When a customer submits the order form, the **shop's server** sends one request to the DD order
webhook (an n8n workflow). n8n saves the order, passes it to the studio server, and keeps retrying if
the studio is down or being moved. The studio checks the photo, builds the child's character, and starts
the book. Nothing else is needed from the shop to start generation.

> Call this from your **backend** (server, serverless function, Shopify/WooCommerce webhook handler),
> never from the browser. The request carries a secret, and a browser call would expose it.

## Endpoint

| | |
|---|---|
| URL | `https://cleartwo.app.n8n.cloud/webhook/dd-order` |
| Method | `POST` |
| Status URL | `GET https://cleartwo.app.n8n.cloud/webhook/dd-order-status?ref=<order_ref>` |
| Content type | `application/json` |
| Auth | header `X-DD-Order-Secret: <shared secret>` (we send you the value privately) |
| Max body | keep it under 10 MB. Prefer `photo_urls`; send base64 `photos` only for small files. |

## Request body (POST)

```json
{
  "order_ref": "WEB-10045",
  "child_name": "Yusuf",
  "kind": "boy",
  "photo_urls": ["https://cdn.example-shop.com/uploads/abc123.jpg"],
  "consent": true
}
```

| Field | Type | Rules |
|---|---|---|
| `order_ref` | string | **Required.** The shop's order id, unique per book. 1 to 80 chars: letters, digits, `_ . - #`. This is the idempotency key. |
| `child_name` | string | **Required.** Name printed in the book. 1 to 24 chars: letters (any language), spaces, `'` and `-`. |
| `kind` | string | **Required.** `"boy"`, `"girl"` or `"girl_hijab"`. Chosen by the customer; never guessed from the photo. |
| `photo_urls` | string[] | Public **https** links to the photo files, downloaded once on arrival (20 s timeout, redirects followed). A signed link valid for at least 1 hour is fine. |
| `photos` | string[] | Or the files themselves as base64 (a `data:image/...;base64,` prefix is allowed). |
| `consent` | `true` | **Required.** The customer agreed to the photo being used to make the book. Anything else is refused. |

Send **1 or 2 photos in total** across `photos` and `photo_urls`. Formats: JPEG, PNG, HEIC/HEIF, WebP
or AVIF, up to 15 MB each, at least 150 px on the short side (400 px or more is best). Best photo: one
child, face clearly visible and front-on. Other fields (email, address, price...) are ignored, so it is
fine to send the whole order.

## Responses

All responses are JSON.

| Status | Meaning | What the shop does |
|---|---|---|
| `201` | New order accepted, generation started. | Done. |
| `200` with `"duplicate": true` | This `order_ref` was already received and is running or done. Nothing new started. | Treat as success (it was a retry). |
| `202` with `"status": "queued"` | Order saved, but the studio server didn't answer. It is resent automatically every 10 minutes. | Treat as success. Don't resend. |
| `400` | Invalid input or the photo file can't be used: `{ "error": "...", "issues": [...] }`. | Don't retry the same body. Fix it or ask the customer for another photo. |
| `403` | Missing or wrong secret. | Fix the config. |
| `5xx`, timeout, connection error | Webhook itself is down. | Retry (see below). |

Success body:

```json
{
  "order_ref": "WEB-10045",
  "status": "running",
  "step": "enhance",
  "needs_new_photo": false,
  "message": null,
  "run_id": null,
  "duplicate": false
}
```

`status` is `running`, `done`, `failed` or `queued` (`step` is internal progress, for logs only).
`run_id` is set once the book run has started.

## Retries and idempotency

- Retry on timeouts, connection errors and `5xx`, with backoff (for example 30 s, 2 min, 10 min,
  1 h). Use a 90 s client timeout: photo links are downloaded before the answer.
- Always resend the **same `order_ref`**. A retry for an order that is already running or done returns
  `200` with `duplicate: true` and never starts a second book, even when two deliveries arrive at the
  same moment.
- Never retry a `400` or `401` unchanged.

## Checking status, and asking for a new photo

`GET .../webhook/dd-order-status?ref=WEB-10045` with the same header returns the body above
(`404` if the order was never received).

The photo is checked by AI a minute or two after the order arrives (no face, several children, too
blurry...). If it fails, status becomes `failed` with `needs_new_photo: true` and a `message` written for
the customer. To send a new photo, POST again with the **same `order_ref`** and the new photo: a failed
order is replaced by a new build.

Polling is optional (for example every 10 minutes while `running`). The studio does not call the shop
back yet, and the finished book is delivered from the studio dashboard, not through this API.

## Test call

```bash
curl -X POST https://cleartwo.app.n8n.cloud/webhook/dd-order \
  -H "X-DD-Order-Secret: $DD_ORDER_SECRET" \
  -H "Content-Type: application/json" \
  -d '{"order_ref":"TEST-1","child_name":"Yusuf","kind":"boy","photo_urls":["https://.../kid.jpg"],"consent":true}'
```

Use a `TEST-` prefix for test orders, so the studio can tell them apart (each one still starts a real
build and uses credits).

## Operator notes (not for the shop team)

- Setup of the n8n workflow, Supabase table and secrets: [n8n/README.md](../n8n/README.md).
- Path: shop → n8n `dd-order` → studio `POST /api/orders` (header `X-DD-Order-Secret` = the studio's
  `ORDER_API_SECRET`). The studio address is one field in the workflow's **Config** node, so moving to
  a new droplet is a one-line change. The shop's URL never changes.
- n8n reaches the studio over the internet, so the studio needs HTTPS on a domain before real orders
  (the order secret travels in that request). nginx block for that:

  ```nginx
  server {
      server_name studio.example.com;
      client_max_body_size 50m;
      location / {
          proxy_pass http://127.0.0.1:5176;
          proxy_set_header Host $host;
          proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
          proxy_set_header X-Forwarded-Proto $scheme;
          proxy_read_timeout 120s;
      }
      listen 80;
  }
  ```

  then `certbot --nginx -d studio.example.com` and set `PUBLIC_URL=https://studio.example.com`.
- While **Settings > studio review** is on, every order waits on the From photos page until you approve
  the character, then the book starts.
