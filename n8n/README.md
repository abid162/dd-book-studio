# n8n: DD shop orders

`dd-shop-orders.workflow.json` sits between the shop website and the studio server:

```
shop ──POST /webhook/dd-order──▶ n8n ──save──▶ Supabase shop_orders
                                   └──POST {STUDIO_URL}/api/orders──▶ studio
shop ──GET /webhook/dd-order-status?ref=──▶ n8n ──▶ studio (or the saved row)
every 10 min: rows in status received/retry ──▶ studio again
```

- Checks the shop's secret (n8n answers 403 without it) and the fields, so bad input gets a 400 at once.
- Base64 photos go to the private `shop-orders` bucket and reach the studio as 30-day signed links, so
  every saved order can be replayed.
- Saves the order (upsert on `order_ref`) **before** calling the studio, then answers the shop with the
  studio's own answer (201 / 200 duplicate / 400), or 202 `queued` when the studio doesn't answer.
- Retries `queued` orders every 10 minutes, up to 30 tries (5 hours), then marks them `gave_up`.
- **Config** node = the only place with the studio address. Switching droplets is a one-field change.

Spec for the shop team: [docs/ORDER_WEBHOOK.md](../docs/ORDER_WEBHOOK.md).

## Setup (once)

1. **Supabase**: run [`shop-orders.sql`](shop-orders.sql) in the SQL editor of project
   `gssqvpaechyhqojmvzob`. It creates table `shop_orders` and the private bucket `shop-orders`.
2. **n8n > Workflows > Import from file**: pick `dd-shop-orders.workflow.json`.
3. Create 3 credentials and pick them on the nodes that show a red warning:
   - **DD shop -> n8n secret** (Header Auth): Name `X-DD-Order-Secret`, Value = a new secret
     (`openssl rand -hex 32`). This is the one you give the shop team. Used by both webhook nodes.
   - **DD studio order secret** (Header Auth): Name `X-DD-Order-Secret`, Value = `ORDER_API_SECRET`
     from `/etc/dd-book-studio.env` on the studio server. Used by **Forward to studio** and **Ask studio**.
   - **DD Supabase (service key)** (Supabase API): Host `https://gssqvpaechyhqojmvzob.supabase.co`,
     Service Role Secret = the service key. Used by every node that talks to Supabase.
4. **Config** node: set `STUDIO_URL` (no trailing slash). Today `http://161.35.163.169:8090`; once the
   studio has HTTPS, `https://studio.<domain>`.
5. **Publish/activate** the workflow. Give the shop team the production URL
   `https://cleartwo.app.n8n.cloud/webhook/dd-order` (not the `/webhook-test/` one).

## Day to day

- See every order in Supabase table `shop_orders` (`status`, `attempts`, `last_code`, `last_error`).
- Resend an order by hand: `update public.shop_orders set status = 'retry', attempts = 0 where order_ref = '...';`
  The next 10-minute run sends it.
- `rejected` = the studio refused the input (dead photo link, unsupported file). The shop has to send a
  new photo with the same `order_ref`.

## Tested

Run against a local n8n 2.50 with the studio in mock mode and a stand-in for Supabase: wrong secret
(403), invalid fields (400), order with a photo link (201), order with a base64 photo (uploaded, signed,
201), dead photo link (400, saved as `rejected`), studio down (202 `queued`, saved as `retry`), the timer
resending it once the studio was back (201, `accepted`), and the status webhook for each case.
