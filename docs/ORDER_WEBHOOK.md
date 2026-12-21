# Order webhook (for the shop website)

When a customer submits the order form, the website sends the order to the DD order webhook. It
answers at once with a private **status link**. The website polls that link and shows the customer,
in this order:

1. **the avatar**: their child drawn in the book's style (a few minutes after the order),
2. **the book cover** with their child on it (a few minutes later),
3. then the rest of the book is made in the studio.

No secret or special header is needed, so the form can post straight from the browser.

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
| `order_ref` | string | **Required.** The shop's order id, unique per book. 1 to 80 characters: letters, digits, `_ . - #`. |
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

`status_url` is private: only the browser that placed the order gets it. Keep it with the order (for
example in your order record or the customer's session). Without the token, the status answers 404.

## 2. Poll the status link

`GET <status_url>` every **10 seconds** while the customer is on the page. Every answer has the shape
above (without `status_token` / `status_url`). Watch `stage`:

| `stage` | Show the customer | New fields |
|---|---|---|
| `avatar` | "We're drawing your child..." (spinner) | none yet |
| `cover` | **The avatar.** "Now making the cover..." | `avatar_url` (head and shoulders), `character_url` (full body) |
| `book` | Avatar **and the cover**. "Your book is being made." Stop polling. | `cover_url` |
| `complete` | All pages are done (this takes longer; you don't need to wait for it). | `book_status: "done"` |
| `failed` | `message`. If `needs_new_photo` is `true`, ask for a new photo (see below). | `message`, `needs_new_photo` |

The image links are ready-to-use `https` image URLs (PNG) that stay valid for **7 days**. Use them
directly in an `<img>` tag, or copy the files to your own storage if you need them for longer.

Timing: the avatar usually takes 3 to 10 minutes and the cover a few minutes more. While the studio
team still checks each avatar by hand, it can take longer, so a "we'll email you" fallback after about
15 minutes is a good idea.

## 3. Asking for a new photo

The AI checks the photo after the order arrives (no face visible, more than one child, too blurry, a
watermark...). If it fails, `stage` becomes `failed` with `needs_new_photo: true` and a `message`
written for the customer, for example: *"The photo is very blurry, so we can't see the face clearly
enough to draw it accurately..."*. To send a new photo, **POST again with the same `order_ref`** and
the new photo. You get a new `status_url` and the old one stops working.

## Example (browser)

```js
const res = await fetch("https://cleartwo.app.n8n.cloud/webhook/dd-order", {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ order_ref, child_name, kind, photo_urls: [photoUrl], consent: true }),
});
const order = await res.json();
if (!res.ok) return showError(order.error);   // 201 and 202 are both ok

const timer = setInterval(async () => {
  const s = await (await fetch(order.status_url)).json();
  if (s.avatar_url) showAvatar(s.avatar_url);
  if (s.cover_url) { showCover(s.cover_url); clearInterval(timer); }
  if (s.stage === "failed") { clearInterval(timer); showError(s.message, s.needs_new_photo); }
}, 10000);
```

Use a `TEST-` prefix on `order_ref` for test orders. Each one still makes a real character and cover
and uses credits.

## Operator notes (not for the shop team)

- Setup of the n8n workflow, Supabase table and limits: [n8n/README.md](../n8n/README.md).
- Path: website → n8n `dd-order` (open, with CORS) → studio `POST /api/orders` (header
  `X-DD-Order-Secret` = the studio's `ORDER_API_SECRET`; this secret stays between n8n and the
  studio). The studio address is one field in the workflow's **Config** node.
- No secret in the browser means anyone can post an order. Protection: field and size checks, max 3
  new orders per IP and 30 in total per hour (Config node), private status tokens, and studio review
  (while it's on, nothing goes into a book until you approve the character).
- The studio needs HTTPS on a domain before real orders (the order secret travels from n8n to it).
