# Web and Telegram notifications

Signed-in users can open **Alerts** from the main navigation on any project or account page. The center shows their 50 most recent accessible notifications, newest first. The badge counts unread entries in this window. Opening a link marks that entry read. Dismissing a banner leaves the entry unread.

## Delivery contract

The opt-in [Telegram project agent conversation](project-employee.md#telegram-conversations) has its own delivery queue. Browser confirmation does not suppress a requested Telegram reply or an actionable prompt. The standard notification dispatcher skips the corresponding generic Telegram alert when the full result or matching request has already arrived. The web alert remains available.

1. A server-side producer calls `publishNotification` in the same transaction as the event. Supply a workspace, recipient, stable event type, idempotency key and source IDs. Store no prompts, output, session arguments or credentials. Register a source projection and translations in the notifications module. No browser endpoint can publish or choose a recipient.
2. Request a one-use ticket at `POST /api/v1/browser/notifications/socket-ticket`. Use the existing `/api/v1/browser/employee/socket` transport. Read `GET /api/v1/browser/notifications?locale=en` on ready, change and reconnect. Hints carry no notification content. The web client coalesces bursts and polls every ten seconds in the foreground if the socket fails. The API rechecks the source's current access on each read. The client discards state on logout, workspace change or denied access.
3. A visible, focused tab with activity in the last five minutes confirms rendered alerts with `POST /api/v1/browser/notifications/displayed`. Reading uses `POST /api/v1/browser/notifications/read`. Both accept `{ "ids": ["<uuid>"] }` for up to 50 entries, require the browser CSRF token and are idempotent. Neither extends the idle deadline. Reading also confirms delivery if still pending.
4. After 20 seconds without confirmation, the API process can claim Telegram delivery. The database arbitrates across tabs and replicas. A successful send leaves the web entry unread. A missing private link, revoked access or failed send never counts as successful Telegram delivery. An ambiguous send must not be replayed automatically.

Project agents link to the private message at `/projects/:projectId/employee?message=:messageId`. Scheduled reports, completed assignments, questions and decisions are eligible. Ordinary conversation, progress, successful automatic approvals and unchanged task checks stay quiet.

### Agent failures

The worker records the failure on the affected work and sends a private alert when attention is needed. The alert links to the original request or schedule. The inbox presents the reason and retry information as status. Only the model can write an agent reply.

- Blocked steps, automatic denials and failed replies can alert the owner. A human decline remains in the activity history.
- Short transient errors stay in work details. Longer delays, repeated failures and unavailable configuration or executors produce a deduplicated alert. Ordinary Session polls and export checkpoints stay quiet.
- Check the linked Session if a stop cannot be confirmed. A schedule that fails to start retains its previous comparison and pending occurrence.
- The inbox and Telegram dispatcher recheck the source before delivery. Resolved failures, replaced revisions and completed retries disappear from the active feed.

## Adding a producer

Follow `src/employees/employee-notifications.ts`. Register event titles and a projection in `src/notifications/notification-inbox.ts`. Return at most one authorized row with a subject, context, language and signed-in path. Return no row when the recipient no longer has access or the action is obsolete. Signal `probox_notifications` with the recipient ID when the source becomes stale. Project pages and the task list work directly. Add any new deep-link shape to the web allowlist in `notification-feed.ts` with a validation test.

## Rollout

1. Apply `20261221140000_notifications` followed by `20261222120000_agent_failure_alerts`, regenerate Prisma and update API instances before the employee workers and web client. Keep the existing browser session configuration and socket proxy. Set `BROWSER_EMPLOYEE_SOCKET_ORIGIN` if the socket uses a separate WSS origin.
2. Telegram requires `TELEGRAM_BOT_TOKEN` and a verified private chat linked to the recipient's own Telegram user ID. Standard alerts send only the localized event title and optional link. The button uses the first non-loopback HTTPS origin from `BROWSER_SESSION_ORIGINS` or the legacy `BROWSER_SESSION_ORIGIN`. Without one, the bot omits the button. Apply `20261229000000_telegram_project_agents` before upgrading the dispatcher.
3. Configured API instances check for due rows every two seconds. Explicit 429 and 5xx rejections allow up to four attempts with backoff. A timeout or an unresolved five-minute claim records `OUTCOME_UNKNOWN` for investigation. Unlinked users retain their alerts on the web.

## Verification

Run `pnpm test:employee` against a disposable database with `EMPLOYEE_BROWSER_CHECKOUT` pointing to the built frontend. This exercises the browser and the delivery queue with a simulated bot. Run `node scripts/test-notifications-browser.mjs` in the built frontend to check the banner, center, keyboard access, narrow screens and all three locales.
