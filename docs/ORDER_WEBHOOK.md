# Order webhook (for the shop website)

Everything goes to **one URL**, always `POST` with JSON:

`https://cleartwo.app.n8n.cloud/webhook/dd-order`

| Step | Send | You get back |
|---|---|---|
| 1. The customer submits the photo | name, kind, photo, consent | a private `status_token` (and `status_url`) |
| 2. Wait and show the results | `{"action": "status", "order_ref", "status_token"}` every 10 s | first `avatar_url`, then `cover_url` |
| 3. The customer completes the order | `{"action": "details", "order_ref", "status_token", "shop_order_id", "details"}` | `details_saved: true` |

So the customer sees their child drawn in the book's style first, then the cover with their child on
it, and the order details are attached to the same order afterwards. The rest of the book is made in
the studio. No secret or special header is needed, so the form can post straight from the browser.

## 1. Submit the order

`POST https://cleartwo.app.n8n.cloud/webhook/dd-order` with `Content-Type: application/json`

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
| `order_ref` | string | **Required.** Your id for this book, made by the website before the real shop order exists (for example a UUID or `DD-<timestamp>-<random>`). Unique per book. 1 to 80 characters: letters, digits, `_ . - #`. |
| `child_name` | string | **Required.** The name printed in the book. 1 to 24 characters: letters (any language), spaces, `'` and `-`. |
| `kind` | string | **Required.** `"boy"`, `"girl"` or `"girl_hijab"`. The customer picks it; it is never guessed from the photo. |
| `photo_urls` | string[] | Public **https** links to the photo files, downloaded once on arrival. A link valid for 1 hour is enough. |
| `photos` | string[] | Or the files themselves as base64 (`data:image/jpeg;base64,...` is fine). |
| `consent` | `true` | **Required.** The customer agreed that the photo is used to make the book. |

Send **1 or 2 photos in total**. Formats: JPEG, PNG, HEIC/HEIF, WebP or AVIF, up to 15 MB each (keep
the whole request under 10 MB, so use `photo_urls` for big phone photos), and at least 150 px on the
short side. The best photo shows one child, with the face sharp, well lit and looking at the camera.
Any other fields you send (email, price...) are stored with the order.

### Answers

| Status | Meaning | What the website does |
|---|---|---|
| `201` | Order accepted. Generation started. | Save `status_url` and start polling it. |
| `202` with `"status": "queued"` | Order saved. The studio is busy or restarting, so it starts automatically within minutes. | Same as 201: poll `status_url`. |
| `200` with `"duplicate": true` | This `order_ref` was already sent. Nothing new started. There's no `status_url` in this answer. | Use the `status_url` from the first answer. |
| `400` | Something in the input is wrong, or the photo file can't be used: `{ "error": "...", "issues": [...] }`. | Show the message and let the customer fix it. |
| `429` | Too many new orders from this connection, or in total, this hour. | Ask the customer to try later. |

Answer to a new order (201 or 202):

```json
{
  "order_ref": "WEB-10045",
  "status": "running",
  "stage": "avatar",
  "needs_new_photo": false,
  "message": null,
  "avatar_url": null,
  "character_url": null,
  "cover_url": null,
  "book_status": null,
  "duplicate": false,
  "status_token": "c0353b9206596cb9485f2efb394c66a054d91aba859a1d02",
  "status_url": "https://cleartwo.app.n8n.cloud/webhook/dd-order-status?ref=WEB-10045&token=c0353b..."
}
```

`status_token` is private: only the browser that submitted the photo gets it. Keep it with the
`order_ref` (for example in the customer's session) for steps 2 and 3. Without it, the order answers 404.

## 2. Ask for the status

`POST` to the same URL every **10 seconds** while the customer is on the page:

```json
{ "action": "status", "order_ref": "WEB-10045", "status_token": "c0353b..." }
```

(`GET <status_url>` gives exactly the same answer, if a plain link is easier.) Every answer has the
shape above, without `status_token` / `status_url`. Watch `stage`:

| `stage` | Show the customer | New fields |
|---|---|---|
| `avatar` | "We're drawing your child..." (spinner) | none yet |
| `cover` | **The avatar.** "Now making the cover..." | `avatar_url` (head and shoulders), `character_url` (full body) |
| `book` | Avatar **and the cover**. "Your book is being made." Stop polling. | `cover_url` |
| `complete` | All pages are done (this takes longer; you don't need to wait for it). | `book_status: "done"` |
| `failed` | `message`. If `needs_new_photo` is `true`, ask for a new photo (see below). | `message`, `needs_new_photo` |

The image links are ready-to-use `https` image URLs (PNG) that stay valid for **7 days**. Use them
directly in an `<img>` tag, or copy the files to your own storage if you need them for longer.

Timing: for now the studio team checks each avatar by hand before it is shown, so the avatar takes
**about 10 to 25 minutes** (around 15 on average), and the cover a few minutes more. Design for the
customer leaving the page: keep `order_ref` and `status_token`, let them come back to it, or email
them the avatar and cover when they're ready. This gets much faster once the hand check is switched off.

## 3. Send the order details

When the customer completes the order (after seeing the avatar and cover, or whenever they check out),
send the details to the same URL:

```json
{
  "action": "details",
  "order_ref": "WEB-10045",
  "status_token": "c0353b...",
  "shop_order_id": "SHOP-55821",
  "details": {
    "customer": { "name": "Aisha Khan", "email": "aisha@example.com", "phone": "+44 ..." },
    "shipping": { "address": "...", "city": "Leeds", "postcode": "LS1 1AA", "country": "GB" },
    "product": "Hardcover", "total": "24.99 GBP", "paid": true
  }
}
```

| Field | Rules |
|---|---|
| `order_ref`, `status_token` | **Required.** From step 1. |
| `shop_order_id` | Optional. The shop's own order number, once it exists (1 to 100 characters). |
| `details` | **Required.** Any JSON object with the customer and order data (up to 20 KB). Use whatever fields your checkout has. |

Answer: `200 {"order_ref": "WEB-10045", "details_saved": true, "shop_order_id": "SHOP-55821", "saved_at": "..."}`.
Sending details again replaces the earlier ones. Details never start or change the book; a wrong
`order_ref` or `status_token` answers 404.

## 4. Asking for a new photo

The AI checks the photo after the order arrives (no face visible, more than one child, too blurry, a
watermark...). If it fails, `stage` becomes `failed` with `needs_new_photo: true` and a `message`
written for the customer, for example: *"The photo is very blurry, so we can't see the face clearly
enough to draw it accurately..."*. To send a new photo, **POST again with the same `order_ref`** and
the new photo. You get a new `status_url` and the old one stops working.

## Example (browser)

```js
const URL = "https://cleartwo.app.n8n.cloud/webhook/dd-order";
const post = async (body) => {
  const r = await fetch(URL, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  return { ok: r.ok, data: await r.json() };
};

// 1. photo
const order_ref = "DD-" + crypto.randomUUID();
const created = await post({ order_ref, child_name, kind, photo_urls: [photoUrl], consent: true });
if (!created.ok) return showError(created.data.error);          // 201 and 202 are both ok
const { status_token } = created.data;                           // keep with order_ref

// 2. avatar, then cover
const timer = setInterval(async () => {
  const { data: s } = await post({ action: "status", order_ref, status_token });
  if (s.avatar_url) showAvatar(s.avatar_url);
  if (s.cover_url) { showCover(s.cover_url); clearInterval(timer); }
  if (s.stage === "failed") { clearInterval(timer); showError(s.message, s.needs_new_photo); }
}, 10000);

// 3. at checkout
await post({ action: "details", order_ref, status_token, shop_order_id, details: { customer, shipping, total } });
```

Use a `TEST-` prefix on `order_ref` for test orders. Each one still makes a real character and cover
and uses credits.

## Operator notes (not for the shop team)

- Setup of the n8n workflow, Supabase table and limits: [n8n/README.md](../n8n/README.md).
- Customer details land in Supabase `shop_orders` (`details`, `shop_order_id`, `details_at`).
- Path: website → n8n `dd-order` (open, with CORS) → studio `POST /api/orders` (header
  `X-DD-Order-Secret` = the studio's `ORDER_API_SECRET`; this secret stays between n8n and the
  studio). The studio address is one field in the workflow's **Config** node.
- No secret in the browser means anyone can post an order. Protection: field and size checks, max 3
  new orders per IP and 30 in total per hour (Config node), private status tokens, and studio review
  (while it's on, nothing goes into a book until you approve the character).
- The studio needs HTTPS on a domain before real orders (the order secret travels from n8n to it).
