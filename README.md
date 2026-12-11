# Slack Backlinks

Shows, inside the Slack desktop app on macOS, every place a thread was linked from:

- a **"Mentioned in N places"** block at the top of each thread, with toggles for links to the root message and links to replies;
- **inline dividers** between the replies, at the moment each mention happened: `🔗 alice mentioned this in #ops · 10 Dec 08:01: "…"`. Click to jump.

Every backlink found is stored in a local SQLite database, filled by a full-history crawl of your workspace's message links, so all threads have backlinks, not only the ones you opened.

See [PLAN.md](PLAN.md) for the design and the reasoning behind it.

## How it works

Slack's Electron build blocks file patching (asar integrity fuses) and refuses remote debugging on its default profile. So a small menu bar app starts Slack in **its own profile** with `--remote-debugging-pipe` (no TCP port), and a Node process injects `page/backlinks.js` over the Chrome DevTools Protocol. The page reuses Slack's own session to call `search.messages`; nothing leaves your machine.

```
Slack Backlinks.app (menu bar) → node injector/main.mjs → Slack (own profile, CDP over pipe)
```

Data lives in `~/Library/Application Support/SlackBacklinks/` (`backlinks.sqlite`, `profile/`, `logs/`).

## Requirements

- macOS 13+, Slack desktop in `/Applications/Slack.app`
- Node 22.5+ available in your interactive login shell (`zsh -ilc 'command -v node'`; nvm works)
- Xcode command line tools (`swiftc`) to build

## Install

```sh
./build.sh --install
open "/Applications/Slack Backlinks.app"
```

First launch opens Slack's sign-in screen in the new profile. Quit your regular Slack while signing in so the browser hand-off reaches this instance. Then use **Open at Login** in the menu, and remove regular Slack from your login items.

## Menu bar

The icon is a link glyph. It shows a dot while crawling, and a warning triangle when Slack isn't running, the injector is disconnected, search fails, or Slack changed its DOM ("UI hook broken"). The menu shows injection status, crawl progress, DB counts, and has Crawl now, Restart Slack with backlinks, Open DB Folder and Open Log.

## Development

```sh
npm test                                     # parser + DB tests
SBL_DEV_EVAL=1 node injector/main.mjs        # run without the app, with a dev eval socket
node scripts/dev-eval.mjs 'location.href'    # evaluate JS in the Slack page
node scripts/dev-eval.mjs '!screenshot /tmp/s.png'
```

## Caveats

- Unofficial: it relies on Slack's DOM (`data-qa` attributes, thread item ids) and may break on Slack updates. The crawl and DB keep working when the UI hook breaks.
- Running regular Slack.app at the same time gives double notifications.
- The DB holds IDs, channel and user names and 200-character snippets of messages you can see, including DMs. It is created with `600` permissions; keep FileVault on.
