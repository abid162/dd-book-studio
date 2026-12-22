# n8n: DD shop orders

`dd-shop-orders.workflow.json` sits between the shop website and the studio server:

```
website ──POST /webhook/dd-order (open, CORS)──▶ n8n ──save──▶ Supabase shop_orders
                                                 └──POST {STUDIO_URL}/api/orders (secret)──▶ studio
website ──POST /webhook/dd-order {action:"status"} (or GET dd-order-status)──▶ n8n ──▶ studio (avatar, cover)
website ──POST /webhook/dd-order {action:"details"}──▶ n8n ──save──▶ shop_orders.details
every 10 min: rows in status received/retry ──▶ studio again
```

- Open webhooks (the form can post from the browser). Abuse limits instead of a secret: field and size
  checks, at most `MAX_NEW_ORDERS_PER_IP_PER_HOUR` (3) new orders per IP and `MAX_NEW_ORDERS_PER_HOUR`
  (30) in total (429 after that). Repeats of a known `order_ref` are never limited.
- Each new order gets a private status token; the status webhook answers only with it, and never shows
  internal ids. The studio answer carries `avatar_url`, `character_url` and `cover_url` (signed links).
- Base64 photos go to the private `shop-orders` bucket and reach the studio as 30-day signed links, so
  every saved order can be replayed.
- Saves the order (upsert on `order_ref`) **before** calling the studio, then answers the shop with the
  studio's own answer (201 / 200 duplicate / 400), or 202 `queued` when the studio doesn't answer.
- Retries `queued` orders every 10 minutes, up to 30 tries (5 hours), then marks them `gave_up`.
- **Config** node = the only place with the studio address. Switching droplets is a one-field change.

Spec for the shop team: [docs/ORDER_WEBHOOK.md](../docs/ORDER_WEBHOOK.md).

## Setup (once)

1. **Supabase**: run [`shop-orders.sql`](shop-orders.sql) in the SQL editor of project
   `gssqvpaechyhqojmvzob`. It creates table `shop_orders` and the private bucket `shop-orders`, and
   adds the v3/v4 columns (`status_token`, `client_ip`, `details`, `shop_order_id`, `details_at`). Safe to run again.
2. **n8n > Workflows > Import from file**: pick `dd-shop-orders.workflow.json`.
3. Credentials (already in the file as **DD StoryBook** for Supabase and **DD studio order secret**
   for the studio; pick them again if n8n shows a red warning):
   - **DD studio order secret** (Header Auth): Name `X-DD-Order-Secret`, Value = `ORDER_API_SECRET`
     from `/etc/dd-book-studio.env`. Used by **Forward to studio** and **Ask studio**.
   - **DD StoryBook** (Supabase API): the project's URL and service key. Used by every Supabase node.
   The shop needs no credential any more.
4. **Config** node: `STUDIO_URL` (no trailing slash; today `http://161.35.163.169:8090`, later
   `https://studio.<domain>`), `N8N_WEBHOOK_BASE` (used to build the status link), and the two limits.
   On the **Shop order** and **Order status** webhooks, set Options > Allowed Origins to the shop's
   domain (`*` until you know it).
5. **Publish/activate** the workflow. The shop uses `https://cleartwo.app.n8n.cloud/webhook/dd-order`.

## Day to day

- See every order in Supabase table `shop_orders` (`status`, `attempts`, `last_code`, `last_error`).
- Resend an order by hand: `update public.shop_orders set status = 'retry', attempts = 0 where order_ref = '...';`
  The next 10-minute run sends it.
- `rejected` = the studio refused the input (dead photo link, unsupported file). The shop has to send a
  new photo with the same `order_ref`.

## Tested

Local n8n 2.50 with the studio in mock mode and a stand-in for Supabase: CORS preflight from another
origin (204 + Allow-Origin), open order with a photo link (201 + status link), base64 photo, repeat
(200 duplicate, no token), wrong token (404), polling until `avatar_url` then `cover_url` appeared,
4th new order from one IP (429) while another IP still gets 201, studio down (202 queued with a status
link, status says queued), invalid fields (400). v4: status and details on the same POST URL (wrong
token 404, non-object details 400, details and shop_order_id saved on the row).
