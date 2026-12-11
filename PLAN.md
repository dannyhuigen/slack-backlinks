# Slack Backlinks: plan

Show, inside the Slack desktop client, every place a thread got linked from. Store every backlink found in a local SQLite database so all threads have backlinks, not only the ones opened.

## Constraints found on Slack 4.53 (macOS)

- Electron fuses: `EnableEmbeddedAsarIntegrityValidation` and `OnlyLoadAppFromAsar` are on, so patching `app.asar` means re-signing and losing auto-update. Not an option.
- Packaged Slack refuses `--remote-debugging-port` / `--remote-debugging-pipe` unless `--user-data-dir` points outside the default profile. So the client runs in its own profile and needs one extra sign-in.
- `--remote-debugging-pipe` works (verified on 4.53.276, Electron 45, Chrome 156). No TCP debug port is opened.
- Slack search indexes link tokens: searching `p1700000000123456` finds messages linking to that message; searching `1700000000.123456` finds links carrying `thread_ts=1700000000.123456` (links to replies).

## Architecture

```
Slack Backlinks.app (Swift, menu bar, LSUIElement, login item)
  └─ node injector/main.mjs      (resolved via `zsh -ilc 'command -v node'` since nvm lives in .zshrc, Node >= 22.5)
       ├─ spawns Slack with --remote-debugging-pipe --user-data-dir=<data>/profile
       ├─ CDP over fds 3/4: injects page/backlinks.js on every load, Runtime binding for page <-> node
       ├─ owns <data>/backlinks.sqlite (node:sqlite)
       ├─ runs crawl (backfill + incremental) through the page's own API session
       └─ status as JSON lines on stdout -> Swift app
```

Data dir: `~/Library/Application Support/SlackBacklinks/` (dir 700, DB 600), with `profile/`, `backlinks.sqlite`, `logs/`.

Auth: the page's own session token (xoxc + `d` cookie) is reused from inside the page. No Slack app, no token stored by us.

## What counts as a backlink

- A message whose text links to the thread root (`/archives/<C>/p<ts>`) or to any reply in it (`thread_ts=<ts>`).
- Two toggles in the UI: Root links, Reply links. Both on by default, persisted in `localStorage`.
- Messages inside the thread itself are excluded. Bot messages are included. Links to other workspaces are ignored.
- Native "Share message" forwards: included only if search can see them; otherwise an accepted gap.

## UI

- Top of thread: collapsible "Mentioned in N places" block with both toggles and a refresh button.
- Inline dividers, sorted by time between replies: `🔗 Alice mentioned this in #channel · 10 Dec 08:01: "…"` (80 char snippet, click jumps to the message). Mentions newer than the last reply go at the bottom.
- Renders wherever Slack shows a thread's replies (side pane, threads view).
- Selectors prefer `data-qa` attributes. If anchors are missing, the UI does nothing and the menu bar warns "UI hook broken".

## Data

Table `backlink`: team_id, target channel_id + thread_ts (+ linked ts), source channel_id + ts (+ source thread_ts), user_id, channel name, user name, message time, snippet (max 200 chars), first_seen_at, gone_at. No full message text.

- Backfill: full history of `slack.com/archives`, walked in date windows (search paging stops at 100 pages), resumable from the last completed window, throttled for rate limits.
- Incremental: on start and every 15 min, `after:<last crawl - 1 day>`, deduped on insert.
- Thread open: stored rows render at once; a live search merges new rows and reconciles: rows it no longer returns and older than 1 day get `gone_at` (soft delete). 5 min in-memory cache, no polling.

## Menu bar

- Icon: normal / dot while crawling / warning (disconnected, Slack not running, auth or search errors, UI hook broken, Node missing or too old).
- Menu: inject status, crawl progress or last crawl, DB counts, Crawl now, Restart Slack with backlinks, Open DB folder, Open log, Quit.

## Known trade-offs

- One extra sign-in in the separate profile. Quit regular Slack while signing in so the `slack://` callback reaches this instance.
- Opening regular Slack.app runs the old profile without backlinks; running both gives double notifications.
- Pipe mode ties Slack to the injector: an injector crash restarts Slack.

## Build order

1. Verify pipe mode (done).
2. Link parser + DB layer with unit tests (done).
3. CDP pipe client, injection, page API primitive, crawl (done).
4. Page UI (top block, dividers, toggles) (done).
5. Swift menu bar app + `build.sh` (done).
6. End-to-end check on a thread with known mentions (done).

## Findings during the build

- The page must call the API same-origin (`/api/<method>`); `https://<workspace>.slack.com/api/` fails CORS from `app.slack.com`.
- Searching `slack.com/archives` returns every message with a Slack message link; a full-history backfill of a mid-size workspace took about 3 minutes.
- The thread pane URL does not keep `/thread/…`, so threads are found in the DOM by item ids: `<C>-<root ts>-thread-list-Thread_<ts>` (side pane) and `threads_view_root-<C>-<ts>` / `threads_view_<C>-<root>-<reply>` (Threads view).
- The virtual list re-measures items, so dividers are appended inside the message item they follow.
- Clicking a plain `<a href=permalink>` navigates in-app.
- The `Runtime` binding can be lost when attaching mid-navigation; each inject re-adds it and the page queues messages until it exists.
