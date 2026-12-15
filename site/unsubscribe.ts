import { escapeHtml, page } from "./layout";

// TCS-126: the pages of the unsubscribe link in an alert mail. GET shows the
// Confirm page and writes nothing; only the form POST turns email alerts off.

export function renderUnsubscribeConfirmPage(listId: string, token: string): string {
  return page(
    "Stop Tocsin email alerts",
    `<h1>Stop Tocsin email alerts</h1>
<p>Press Confirm to stop the alert emails of this watch list. The list stays. You can still read its matches with <code>GET /v1/watchlists/&lt;id&gt;/events</code>.</p>
<form method="post" action="/v1/unsubscribe">
<input type="hidden" name="list" value="${escapeHtml(listId)}">
<input type="hidden" name="token" value="${escapeHtml(token)}">
<button type="submit" class="primary">Confirm</button>
</form>
<p class="muted">If you opened this link by mistake, close this page. Nothing changes until you press Confirm.</p>`,
  );
}

// Same page for every list once the POST is done, whatever the list's state,
// so the answer tells a stranger nothing about the list.
export function renderUnsubscribeDonePage(): string {
  return page(
    "Tocsin email alerts off",
    `<h1>Email alerts are off</h1>
<p>This watch list sends no more alert emails. To turn them on again, run <code>tocsin watch --email</code> or send <code>PATCH /v1/watchlists/&lt;id&gt;</code> with <code>{"delivery": "email"}</code>. See <a href="/docs">the docs</a>.</p>`,
  );
}

// One page for a link that cannot be checked: wrong, changed or cut short.
export function renderUnsubscribeBadLinkPage(): string {
  return page(
    "Tocsin unsubscribe link",
    `<h1>Tocsin unsubscribe link</h1>
<p>This link is not valid. Use the full link from the alert email, or send <code>PATCH /v1/watchlists/&lt;id&gt;</code> with <code>{"delivery": "poll"}</code>. See <a href="/docs">the docs</a>.</p>`,
  );
}

// The Worker cannot check links right now (no unsubscribe key).
export function renderUnsubscribeUnavailablePage(): string {
  return page(
    "Tocsin unsubscribe link",
    `<h1>Tocsin unsubscribe link</h1>
<p>We cannot check this link right now. Try again later, or send <code>PATCH /v1/watchlists/&lt;id&gt;</code> with <code>{"delivery": "poll"}</code>.</p>`,
  );
}
