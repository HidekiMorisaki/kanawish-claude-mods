# Cache TTL

[![License](https://img.shields.io/github/license/HidekiMorisaki/kanawish-claude-mods)](https://github.com/HidekiMorisaki/kanawish-claude-mods/blob/main/LICENSE)

Cache TTL opens a pane that counts down the prompt-cache deadline for the main conversation and each running subagent. It can also keep a cache warm by sending a short request shortly before the cache expires.

- Time left on the prompt cache for the main conversation and every live subagent
- Other local sessions that load the same mod, listed in the same pane
- Optional keepalive requests, off by default and limited per activation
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

In the terminal, each row has a block-character bar. In Claude Desktop, the pane draws each row as a progress bar with the time left, followed by the TTL, the state, and the last keepalive result. A row turns yellow in the last 30 seconds and grey once the cache has expired.

Sessions that load the same mod share a small snapshot through the mod store: the session ID, short agent IDs, agent types, states, TTLs, and display-only keepalive results. A snapshot that has not been updated for 30 seconds drops out of the list.

Keepalive is off until you turn it on for a session. While it is on, Cache TTL waits until a cache has between 4 and 30 seconds left and then sends one request at a time:

- **Main conversation, idle**: `$.model.fork()` asks for a short reply that reuses the latest request's prefix. If the reply reads at least as many cached tokens as before and writes none, the pane extends the deadline and marks it with `~` (approximate), timed from the start of the call.
- **Idle subagent**: `$.session.send()` sends a short message into the subagent's conversation. The message is queued, so the hit is confirmed from the usage of the subagent's next reply. A message already queued can still be handled after you turn keepalive off.

Cache TTL skips a refresh while the main conversation is working, while a subagent is running or finished, while Claude Code waits for input or permission, and when it sees more than one TTL in a request. A 429, 401, or 403 on a main-conversation refresh turns keepalive off.

Each activation lasts 1 to 240 minutes (120 by default) and sends at most 24 requests. Ending or switching the session, pressing Stop, or entering `/cache-ttl off` also turns it off.

Cache reads and short replies are billed and count toward your usage limits. A conversation whose cache has expired can still be resumed with `--resume`.

## Commands

| Command | Action |
| --- | --- |
| `/cache-ttl show` | Open the TTL pane |
| `/cache-ttl on 120` | Turn keepalive on for 120 minutes in this session (1–240, default 120) |
| `/cache-ttl off` | Turn keepalive off in this session |

Only your own input turns keepalive on: a line typed at the terminal, or one sent from the Code tab of Claude Desktop. Keepalive runs in local sessions only.

## Test Cache TTL

1. Install and load `cache-ttl`.
2. Do some normal work so the conversation builds enough context to be cached.
3. Enter `/cache-ttl show` and confirm the pane shows the time left for the main conversation.
4. In Claude Desktop, confirm `/cache-ttl` appears in the slash menu of a local Code tab session and that the pane draws a progress bar.
5. Enter `/cache-ttl on 10`.
6. With a 5-minute TTL, wait for the last 30 seconds and confirm the pane shows `Hit` and the countdown starts over. To check a 1-hour TTL, turn keepalive on for longer than the deadline.
7. Enter `/cache-ttl off` when you are done.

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
