import { html } from "../http/html.ts";

/** Shared top navigation used by firm workspace routes.
 *  Built through the app's trusted html template so it renders as markup —
 *  a raw string would be escaped. */
export const NAV = html`<nav><a href="/">Home</a><a href="/switch">Switch context</a></nav>`;
