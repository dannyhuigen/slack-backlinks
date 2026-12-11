# Slack Backlinks

Slack Backlinks shows the backlinks of each Slack thread in the Slack desktop app on macOS. A backlink is a message that contains a link to the thread or to a reply in the thread.

![A thread with a "Mentioned in 4 places" block and four backlink dividers between the replies](docs/screenshots/thread.png)

<sub>Screenshots use a demo thread with invented data. The UI is the real `page/backlinks.js`.</sub>

## What it shows

- **Top block.** "Mentioned in N places" lists all backlinks of the thread.
- **Dividers.** Each backlink also shows as a divider between the replies, at the time of the backlink.
- **Toggles.** "Root links" shows links to the thread. "Reply links" shows links to a reply in the thread.
- **Jump.** Click a backlink to open the message that contains it.

| Reply links off | Block collapsed |
| --- | --- |
| ![Only the links to the thread are shown](docs/screenshots/root-links-only.png) | ![The top block is collapsed](docs/screenshots/collapsed.png) |

## How it works

1. The menu bar app starts a Node process, the injector.
2. The injector starts Slack in a separate profile with `--remote-debugging-pipe`. This flag opens the Chrome DevTools Protocol (CDP) on a pipe, not on a network port.
3. The injector adds `page/backlinks.js` to the Slack page through CDP.
4. The page uses the Slack session to search for message links.
5. The injector keeps all backlinks in a local SQLite database.

The database contains backlinks for all threads, not only the threads that you open:

- On the first start, the injector searches the full message history.
- After that, it searches for new messages every 15 minutes.
- When you open a thread, it searches again for that thread.

No data leaves your computer. The data is in `~/Library/Application Support/SlackBacklinks/`.

## Requirements

- macOS 13 or later
- Slack desktop app in `/Applications/Slack.app`
- Node 22.5 or later. The app finds Node with `zsh -ilc 'command -v node'`, so nvm is supported.
- Xcode Command Line Tools (`swiftc`)

## Install

1. Build and install the app:
   ```sh
   ./build.sh --install
   ```
2. Quit Slack.
3. Start the app:
   ```sh
   open "/Applications/Slack Backlinks.app"
   ```
4. Sign in to your workspace in the Slack window that opens.
5. In the menu bar, click the link icon and select **Open at Login**.
6. Remove Slack from your macOS login items.

If the browser sign-in opens the wrong Slack window, quit all Slack windows and do step 3 again.

## Menu bar

<img src="docs/screenshots/menu.png" alt="The menu of the menu bar app: status, last search, database size and actions" width="335">

| Icon | Meaning |
| --- | --- |
| Link | The injector is connected. |
| Link with a dot | A search for backlinks is in progress. |
| Warning triangle | Slack is not running, the injector is not connected, a search failed, or the UI does not match the Slack page. |

The menu shows the status, the search progress and the database size. Use the menu to search now, restart Slack, open the database folder or open the log.

## Development

| Command | Result |
| --- | --- |
| `npm test` | Runs the tests for the link parser and the database. |
| `SBL_DEV_EVAL=1 node injector/main.mjs` | Starts the injector without the app, with a socket for JavaScript evaluation. |
| `node scripts/dev-eval.mjs 'location.href'` | Runs JavaScript in the Slack page. |
| `node scripts/screenshots.mjs` | Makes the README screenshots from `docs/demo/` (needs Google Chrome). |

[PLAN.md](PLAN.md) gives the design decisions.

## Limits

- Slack can change its page structure in an update. If this occurs, the UI stops and the menu bar shows a warning. The search and the database continue to operate.
- If you start the usual Slack app at the same time, you get two notifications for each message.
- The database contains IDs, channel names, user names and the first 200 characters of each backlink message. This includes direct messages. The file permission is `600`. Keep FileVault on.
