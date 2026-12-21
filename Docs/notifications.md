# Web and Telegram notifications

Signed-in users can open **Alerts** from the main navigation on any project or account page. The center shows their 50 most recent accessible notifications, newest first. The badge counts unread entries in this window. Opening a link marks that entry read. Dismissing a banner leaves the entry unread.

## Delivery contract

1. A server-side producer calls `publishNotification` in the same transaction as the event. Supply a workspace, recipient, stable event type, idempotency key and source IDs. Store no prompts, output, session arguments or credentials. Register a source projection and translations in the notifications module. No browser endpoint can publish or choose a recipient.
2. Request a one-use ticket at `POST /api/v1/browser/notifications/socket-ticket`. Use the existing `/api/v1/browser/employee/socket` transport. Read `GET /api/v1/browser/notifications?locale=en` on ready, change and reconnect. Hints carry no notification content. The web client coalesces bursts and polls every ten seconds in the foreground if the socket fails. The API rechecks the source's current access on each read. The client discards state on logout, workspace change or denied access.
3. A visible, focused tab with activity in the last five minutes confirms rendered alerts with `POST /api/v1/browser/notifications/displayed`. Reading uses `POST /api/v1/browser/notifications/read`. Both accept `{ "ids": ["<uuid>"] }` for up to 50 entries, require the browser CSRF token and are idempotent. Neither extends the idle deadline. Reading also confirms delivery if still pending.
4. After 20 seconds without confirmation, the API process can claim Telegram delivery. The database arbitrates across tabs and replicas. A successful send leaves the web entry unread. A missing private link, revoked access or failed send never counts as successful Telegram delivery. An ambiguous send must not be replayed automatically.

The first producer is the owner's project agent. Links open the authorized run via `/projects/:projectId/employee?message=:messageId`. Scheduled reports, completed assignments, blockers and decisions are eligible. Routine chat, progress, automatic decisions and unchanged task checks stay quiet.

## Adding a producer

Follow `src/employees/employee-notifications.ts`. Register event titles and a projection in `src/notifications/notification-inbox.ts`. Return at most one authorized row with a subject, context, language and signed-in path. Return no row when the recipient no longer has access or the action is obsolete. Signal `probox_notifications` with the recipient ID when the source becomes stale. Project pages and the task list work directly. Add any new deep-link shape to the web allowlist in `notification-feed.ts` with a validation test.

## Rollout

1. Apply `20261221140000_notifications`, regenerate Prisma and update API instances before the employee workers and web client. Keep the existing browser session configuration and socket proxy. Set `BROWSER_EMPLOYEE_SOCKET_ORIGIN` if the socket uses a separate WSS origin.
2. Telegram requires `TELEGRAM_BOT_TOKEN` and a verified private chat linked to the recipient's own Telegram user ID. Only the localized event title and optional link go to Telegram. The button uses the first non-loopback HTTPS origin from `BROWSER_SESSION_ORIGINS` or the legacy `BROWSER_SESSION_ORIGIN`. Without one, the bot omits the button.
3. Configured API instances check for due rows every two seconds. Explicit 429 and 5xx rejections allow up to four attempts with backoff. A timeout or an unresolved five-minute claim records `OUTCOME_UNKNOWN` for investigation. Unlinked users retain their alerts on the web.

## Verification

Run `pnpm test:employee` against a disposable database with `EMPLOYEE_BROWSER_CHECKOUT` pointing to the built frontend. This exercises the browser and the delivery queue with a simulated bot. Run `node scripts/test-notifications-browser.mjs` in the built frontend to check the banner, center, keyboard access, narrow screens and all three locales.
