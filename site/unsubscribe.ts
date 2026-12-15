import { escapeHtml, page } from "./layout";

// The pages of the unsubscribe link in an alert mail (TCS-126). GET shows the
// confirm page and writes nothing; only the form POST sets the list to poll.

export function renderUnsubscribeConfirmPage(list: string, token: string): string {
  return page(
    "Stop Tocsin alert emails",
    `<h1>Stop Tocsin alert emails</h1>
<p>Press Confirm to stop alert emails for this watchlist. The list stays, and you can still poll it.</p>
<form method="post" action="/v1/unsubscribe">
<input type="hidden" name="list" value="${escapeHtml(list)}">
<input type="hidden" name="token" value="${escapeHtml(token)}">
<button type="submit" class="primary">Confirm</button>
</form>
<p class="muted">If you did not ask for this, close this page. Nothing changes until you press Confirm.</p>`,
  );
}

export function renderUnsubscribedPage(): string {
  return page(
    "Unsubscribed",
    `<h1>Unsubscribed</h1>
<p>This watchlist sends no more alert emails. Its delivery is now <code>poll</code>.</p>
<p>To turn emails on again, send <code>PATCH /v1/watchlists/&lt;id&gt;</code> with <code>{"delivery": "email"}</code>. See <a href="/docs">the docs</a>.</p>`,
  );
}

export function renderUnsubscribeBadLinkPage(): string {
  return page("Unsubscribe link", `<h1>Unsubscribe link</h1>\n<p>This link is not valid.</p>`);
}
