# Order webhook (for the shop website)

When a customer submits the order form, the **shop's server** sends one request to DD Book Studio.
The studio checks the photo, builds the child's character, and starts the book. Nothing else is needed
from the shop to start generation.

> Call this from your **backend** (server, serverless function, Shopify/WooCommerce webhook handler),
> never from the browser. The request carries a secret, and the endpoint sends no CORS headers, so a
> browser call is refused anyway.

## Endpoint

| | |
|---|---|
| URL | `https://<studio-domain>/api/orders` (today, until the domain exists: `http://161.35.163.169:8090/api/orders`, testing only) |
| Method | `POST` (create) and `GET ?ref=<order_ref>` (status) |
| Content type | `application/json` |
| Auth | header `X-DD-Order-Secret: <shared secret>` (the studio's `ORDER_API_SECRET`) |
| Max body | 45 MB (enough for two phone photos as base64) |

`/.netlify/functions/orders` is the same handler and keeps working.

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
| `400` | Invalid input or unusable photo file: `{ "error": "...", "issues": [...] }`. | Don't retry the same body. Fix it or ask the customer for another photo. |
| `401` | Missing or wrong secret. | Fix the config. |
| `5xx`, timeout, connection error | Studio is down or busy. | Retry (see below). |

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

`status` is `running`, `done` or `failed` (`step` is internal progress, for logs only). `run_id` is set once the book run has started.

## Retries and idempotency

- Retry on timeouts, connection errors and `5xx`, with backoff (for example 30 s, 2 min, 10 min,
  1 h). Use a 60 s client timeout: photo links are downloaded before the answer.
- Always resend the **same `order_ref`**. A retry for an order that is already running or done returns
  `200` with `duplicate: true` and never starts a second book, even when two deliveries arrive at the
  same moment.
- Never retry a `400` or `401` unchanged.

## Checking status, and asking for a new photo

`GET /api/orders?ref=WEB-10045` with the same header returns the body above.

The photo is checked by AI a minute or two after the order arrives (no face, several children, too
blurry...). If it fails, status becomes `failed` with `needs_new_photo: true` and a `message` written for
the customer. To send a new photo, POST again with the **same `order_ref`** and the new photo: a failed
order is replaced by a new build.

Polling is optional (for example every 10 minutes while `running`). The studio does not call the shop
back yet, and the finished book is delivered from the studio dashboard, not through this API.

## Test call

```bash
curl -X POST https://<studio-domain>/api/orders \
  -H "X-DD-Order-Secret: $DD_ORDER_SECRET" \
  -H "Content-Type: application/json" \
  -d '{"order_ref":"TEST-1","child_name":"Yusuf","kind":"boy","photo_urls":["https://.../kid.jpg"],"consent":true}'
```

Use a `TEST-` prefix for test orders, so the studio can tell them apart (each one still starts a real
build and uses credits).

## Studio side (operator notes)

- Set `ORDER_API_SECRET` in `/etc/dd-book-studio.env` (`openssl rand -hex 32`), then
  `systemctl restart dd-book-studio`. Empty = the endpoint answers `503`. Share the value with the shop
  team over a private channel.
- While **Settings > studio review** is on, every order waits on the From photos page until you approve
  the character, then the book starts. Turn it off for fully automatic orders.
- HTTPS: point a DNS A record (for example `studio.<domain>`) at the server, then an nginx site:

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

  then `certbot --nginx -d studio.example.com` (adds port 443 and the certificate) and set
  `PUBLIC_URL=https://studio.example.com`. Keep `client_max_body_size` at 50m or base64 photos get 413.
