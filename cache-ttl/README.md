# Cache TTL

[![License](https://img.shields.io/github/license/HidekiMorisaki/kanawish-claude-mods)](https://github.com/HidekiMorisaki/kanawish-claude-mods/blob/main/LICENSE)

Cache TTL opens a pane that counts down the prompt-cache deadline for the main conversation and each running subagent. It can also keep the 1-hour caches you choose warm by sending a short request shortly before they expire.

- Time left on the prompt cache for the main conversation and every live subagent
- Other local sessions that load the same mod, listed in the same pane
- `Keep warm` buttons in the pane for 1-hour caches, in this session or another one
- A `Cache TTL` row above the prompt in Claude Desktop, with a `Details` button that opens the pane
- Works in the terminal and in local sessions in the Code tab of Claude Desktop

## Install

Add the marketplace once, then install the mod:

```bash
claude plugin marketplace add HidekiMorisaki/kanawish-claude-mods
claude plugin install cache-ttl@kanawish-mods
```

Restart the session or enter `/reload-plugins` after installation. Run `/plugin` to confirm it is enabled. In Claude Desktop, a mod installed at user scope from a terminal also loads in local Code tab sessions; you can also click + beside the prompt, choose Plugins, and add it there.

Cache TTL targets Claude Code 2.1.335 or newer. Older versions reject the mod's `session.stop` hook.

## How it works

The main conversation's deadline comes from `$.session.usage().promptCache`. A subagent's deadline is its last request time plus its cache TTL, read from `$.agent.list()`. Values Claude Code does not report, such as teammates running in another process, show as `not observed`.

In Claude Desktop, Cache TTL adds a row to the band above the prompt: the `Cache TTL` title, the time left on the cache of the transcript in view, then a `Details` button. The time is the main conversation's (`3:42`), or, while a subagent's transcript is open from the tasks list, that subagent's (`general-purpose a1b2c3d4 2:15`). It turns yellow in the last 30 seconds. Other sessions show in the pane, not in the band. Click the button to open the pane in the dock, and click it again to close the pane.

In the terminal, each row has a block-character bar. In Claude Desktop, the pane draws each row on one line: a progress bar, then the label and time left, the last refresh result when there is one, and the `Keep warm` button for a 1-hour cache. A row turns yellow in the last 30 seconds and grey once the cache has expired.

Sessions that load the same mod share a small snapshot through the mod store: the session ID, row keys (`main` or an agent ID), agent types, states, TTLs, which rows are kept warm, and display-only refresh results. A snapshot that has not been updated for 30 seconds drops out of the list.

## Keep warm

Nothing is kept warm until you choose it. Each row with a 1-hour cache has a `Keep warm` button; rows with a 5-minute cache have none, since keeping one warm would take about 13 requests an hour. Select `Keep warm` on the rows you still need, in this session or in another session listed in the pane, and `Stop keeping` to let a row go. A kept row says so in the session's heading (`keeping 1 warm`) and, for the transcript in view, in the band (`41:10 (kept warm)`).

Marks are saved per session in the mod store, and the session that owns a row does the refreshing. It waits until a kept cache has between 4 and 30 seconds left and then sends one request at a time:

- **Main conversation, idle**: `$.model.fork()` asks for a short reply that reuses the latest request's prefix. If the reply reads at least as many cached tokens as before and writes none, the pane extends the deadline and marks it with `~` (approximate), timed from the start of the call.
- **Idle subagent**: `$.session.send()` sends a short message into the subagent's conversation. The message is queued, so the hit is confirmed from the usage of the subagent's next reply. A message already queued can still be handled after you select `Stop keeping`.

Cache TTL skips a refresh while the main conversation is working, while a subagent is running or finished, while Claude Code waits for input or permission, and when it sees more than one TTL in a request. A 429, 401, or 403 on a main-conversation refresh releases every kept row in that session.

A session's marks are released after 4 hours without a prompt in that session; each prompt you send starts the 4 hours again. Ending the session, starting a new one with `/clear`, or entering `/cache-ttl off` also releases them. Moving to another session with `--resume` leaves the old session's marks in the mod store, but nothing refreshes them any longer. Pressing Stop cancels a refresh under way and keeps the marks.

Cache reads and short replies are billed and count toward your usage limits. A conversation whose cache has expired can still be resumed with `--resume`.

## Commands

| Command | Action |
| --- | --- |
| `/cache-ttl show` | Open the TTL pane |
| `/cache-ttl on` | Keep this session's main conversation warm (1-hour caches only) |
| `/cache-ttl off` | Stop keeping any row of this session warm |

Only your own input marks a row: a line typed at the terminal or sent from the Code tab of Claude Desktop, or a click in the pane. Refreshes run in local sessions only.

## Test Cache TTL

1. Install and load `cache-ttl`.
2. Do some normal work so the conversation builds enough context to be cached.
3. Enter `/cache-ttl show` and confirm the pane shows the time left for the main conversation.
4. In Claude Desktop, click `Details` in the `Cache TTL` row above the prompt and confirm the pane opens in the dock with a progress bar. `/cache-ttl` also appears in the slash menu.
5. On a row with a 1-hour cache, select `Keep warm`, or enter `/cache-ttl on`.
6. Leave the conversation until the last 30 seconds of the hour and confirm the pane shows `Hit` and the countdown starts over.
7. Select `Stop keeping` or enter `/cache-ttl off` when you are done.

Caching rules and minimum token counts differ by provider and model. If the API returns no cache usage, or every normal request ran before the mod loaded, wait for the next normal request.

## Uninstall

```bash
claude plugin uninstall cache-ttl@kanawish-mods
```

## Source

[`hooks/register.mjs`](./hooks/register.mjs)

- [Create a Claude Code mod](https://code.claude.com/docs/en/plugins/mods/create)
- [Prompt caching in Claude Code](https://code.claude.com/docs/en/prompt-caching)
- [Prompt caching in the Claude API](https://platform.claude.com/docs/en/build-with-claude/prompt-caching)

[Back to the mod index](../README.md#included-mods)
