# Kanawish Claude Mods

Two small Claude Code mods for long sessions: a telemetry strip above the prompt, and a pane that counts down prompt-cache deadlines. Both work in the terminal and in the Code tab of Claude Desktop.

```bash
claude plugin marketplace add HidekiMorisaki/kanawish-claude-mods
claude plugin install session-hud@kanawish-mods
```

> [!IMPORTANT]
> Mods run inside Claude Code with your user permissions. They can see session events, start processes, access files, and make network requests. Read the source before installing any mod, including these.

## Included mods

### [Session HUD](./session-hud/README.md)

A compact strip above the prompt with your Git branch, context usage against a target you choose, and weekly account usage. Select `Details` for a full context breakdown, five-hour and weekly limits, and session cost.

![Session HUD telemetry strip above the prompt](./docs/assets/session-hud.png)

The image shows Session HUD in Claude Desktop. Exact spacing and colors can vary by platform and Claude version.

```bash
claude plugin install session-hud@kanawish-mods
```

[Read the Session HUD guide](./session-hud/README.md)

### [Cache TTL](./cache-ttl/README.md)

A pane that counts down the prompt-cache deadline for the main conversation and each running subagent, and lists other local sessions that load the same mod. Display only by default. Select `Keep warm` on the 1-hour caches you still need, in this session or another, and Cache TTL sends a short request about 30 seconds before each expires, until 4 hours pass without a prompt in that session. In Claude Desktop, the `Details` button in its row above the prompt opens the pane.

| Command | Action |
| --- | --- |
| `/cache-ttl show` | Open the TTL pane |
| `/cache-ttl on` | Keep this session's main conversation warm (1-hour caches only) |
| `/cache-ttl off` | Stop keeping any row of this session warm |

```bash
claude plugin install cache-ttl@kanawish-mods
```

[Read the Cache TTL guide](./cache-ttl/README.md)

## What is a mod?

A mod is a Claude Code plugin with JavaScript or TypeScript event handlers. Claude Code calls those handlers when something happens, such as:

- A session starts
- Claude calls a tool
- A command is submitted
- Part of the interface is rendered
- Context usage changes

A handler can observe the event, change it, or handle it completely. That makes mods different from normal settings hooks. A mod can draw interface elements, replace existing tool rows, register slash commands, share state between handlers, and intercept a tool call before it runs.

These mods work in:

- Claude Code in a terminal
- Local sessions in the Code tab of the Claude Desktop app
- SSH sessions in the Code tab when plugins are available on the remote host

Visual elements do not appear in the VS Code chat panel, `claude -p`, Agent SDK sessions, or cloud sessions. Plugins are not available in WSL sessions opened through the desktop app.

## Requirements

- Claude Code 2.1.287 or newer for terminal use
- A desktop app version that includes Claude Code 2.1.286 or newer for the Code tab
- Claude Code 2.1.335 or newer for Cache TTL, in the terminal and in the Code tab
- Git, so Claude Code can clone this marketplace

Check your terminal version:

```bash
claude --version
```

In the desktop Code tab, enter `/status` and check the Claude Code version.

## Quick start

### 1. Add the marketplace

Run this in your shell:

```bash
claude plugin marketplace add HidekiMorisaki/kanawish-claude-mods
```

You can also enter this in a Claude Code session:

```text
/plugin marketplace add HidekiMorisaki/kanawish-claude-mods
```

### 2. Install the mods you want

```bash
claude plugin install session-hud@kanawish-mods
claude plugin install cache-ttl@kanawish-mods
```

Inside an interactive session, the same commands start with `/plugin install` instead of `claude plugin install`.

### 3. Load the mods

Start a new Claude Code session. If a session was already open when you installed or updated a mod, enter:

```text
/reload-plugins
```

Run `/plugin` and open the Installed tab to confirm that the mods are enabled.

## Use the same mods in terminal and desktop

Claude Code in the terminal and local sessions in the desktop Code tab share user-scoped plugin settings. Install a mod once at user scope and it is available in both places.

For the desktop app:

1. Open the Code tab.
2. Start a local session.
3. Enter `/reload-plugins`, or start a new session after installation.
4. Enter `/plugin` and confirm the mod is listed as active.

You can also use the desktop plugin manager. Click the plus button beside the prompt, choose Plugins, and use Manage plugins to enable or disable an installed mod.

## How the mods work together

Session HUD and Cache TTL each draw their own row in the band above the prompt: Session HUD its telemetry strip, Cache TTL (in Claude Desktop only) the time left on the cache and a `Details` button that opens its pane. Cache TTL also registers the `/cache-ttl` command. Neither touches the transcript, so the two can run side by side.

## Develop locally from scratch

You do not need Node.js, a bundler, or a dependency installation. Claude Code loads TypeScript mod files directly and supplies the test runner.

### 1. Clone the repository

```bash
git clone https://github.com/HidekiMorisaki/kanawish-claude-mods.git
cd kanawish-claude-mods
```

### 2. Validate the marketplace and the mods

```bash
claude plugin validate .
claude plugin validate ./session-hud
claude plugin validate ./cache-ttl
```

Validation reads the mod without executing it. Review the reported `hooks:` and `calls:` lines to see what it handles and which Claude Code APIs it uses.

### 3. Run the automated tests

```bash
claude plugin test ./session-hud
claude plugin test ./cache-ttl
```

The interface tests mount each mod on simulated terminal and desktop surfaces. Keep warm refreshes need a real session; check them by hand as described in the Cache TTL guide.

### 4. Load one mod for a development session

```bash
claude --plugin-dir ./session-hud
```

Claude Code watches a directory loaded with `--plugin-dir` and reloads the hooks module after changes. Run `/plugin` to confirm that the mod loaded.

### 5. Use the local checkout in terminal and desktop

Register the clone itself as a local marketplace:

```bash
claude plugin marketplace add /absolute/path/to/kanawish-claude-mods
```

Then install the mods from `kanawish-mods`. Claude Code runs a copy of each mod taken at install or update time, keyed by its `version`, not the folder itself. To load an edit, bump the mod's `version` in `.claude-plugin/plugin.json`, then run `claude plugin marketplace update kanawish-mods` and `claude plugin update <mod>@kanawish-mods`, and start a new session. For quick iteration without version bumps, use `--plugin-dir` as in step 4.

This is the easiest development setup for sharing the exact same working directory between terminal sessions and local desktop Code sessions.

## Anatomy of each mod

Each directory follows the same basic structure:

```text
mod-name/
├── .claude-plugin/
│   ├── plugin.json
│   └── types/
│       ├── .gitignore
│       └── tsconfig.json
├── hooks/
│   ├── hooks.json
│   ├── config.ts       # only when the mod has user-editable settings
│   └── register.tsx
├── tests/
│   └── mod-name.test.ts
└── tsconfig.json
```

Cache TTL is a smaller variant: its handlers live in a plain JavaScript `hooks/register.mjs`, and it has no `config.ts` or `tsconfig.json`.

### `plugin.json`

The plugin manifest provides the mod name, version, description, and author.

### `hooks.json`

This file points Claude Code to the TypeScript module that registers the event handlers.

### `register.tsx`

The module imports the `Register` type from `claude-code` and exports a `register` function:

```ts
import type { Register } from 'claude-code'

export const register: Register = on => {
  on('session.start', ($, event, next) => {
    return next(event)
  })
}
```

The `Register` type comes from declarations generated by Claude Code in `.claude-plugin/types/`. Those declarations also provide types for `$`, `event`, and `next`, which removes the red lines an editor would otherwise show for the `claude-code` import and handler parameters.

Do not install a package named `claude-code` from npm for these types. Load the mod once with `--plugin-dir`, and Claude Code writes declarations that match the version you are actually running.

### Tests

Tests import from `claude-code/testing`. They fire events without running a real tool, network request, or Claude session.

## Updating

Update one installed mod from the shell:

```bash
claude plugin update session-hud@kanawish-mods
```

Then restart the session or enter `/reload-plugins`.

A local marketplace needs the same update command after you pull, since the installed copy only changes when the mod's `version` does.

## Disable or uninstall a mod

Open `/plugin`, select the Installed tab, and disable or uninstall the mod.

From the shell:

```bash
claude plugin disable session-hud@kanawish-mods
claude plugin uninstall session-hud@kanawish-mods
```

## Troubleshooting

### The mod does not appear

- Check `claude --version` or `/status`.
- Run `/plugin` and confirm the mod is installed and enabled.
- Enter `/reload-plugins` after installing or editing it.
- Make sure the current workspace is trusted.
- Make sure Claude Code was not started with `--safe-mode` or `--bare`.
- Check that `disableAllHooks` is not enabled in your Claude Code settings.

### The editor shows red lines under `claude-code` or handler parameters

Load the mod once in an interactive session:

```bash
claude --plugin-dir ./path-to-mod
```

Claude Code generates `.claude-plugin/types/` and a compatible `tsconfig.json`. Make sure your editor has opened the mod directory or a parent workspace that includes it.

### A mod works in the terminal but not another surface

Mods can run hooks in more places than they can draw. Use a terminal or a local session in the desktop Code tab. The VS Code chat panel and non-interactive sessions do not display custom bands or replaced rows.

## Security notes

Claude Code mods are not sandboxed. Before loading a mod, run:

```bash
claude plugin validate ./path-to-mod
```

Read the reported handlers and API calls, then inspect the source. A mod can potentially read files and environment variables, start processes, make network requests, observe prompts and tool calls, alter session behavior, and spend model usage.

The mods are intentionally small enough to inspect directly. Session HUD runs Git in the session's repository to read the current branch. Cache TTL shares session IDs, agent IDs and types, TTL state, and which rows are kept warm with other local sessions through the mod store; for rows you mark Keep warm, it sends short model requests and messages to idle subagents, which use model usage.

## Documentation

- [Claude Code mods overview](https://code.claude.com/docs/en/plugins/mods/overview)
- [Create a mod](https://code.claude.com/docs/en/plugins/mods/create)
- [Test a mod](https://code.claude.com/docs/en/plugins/mods/test)
- [Create a plugin marketplace](https://code.claude.com/docs/en/plugins/create-marketplace)
- [Host and maintain a marketplace](https://code.claude.com/docs/en/plugins/host-marketplace)
