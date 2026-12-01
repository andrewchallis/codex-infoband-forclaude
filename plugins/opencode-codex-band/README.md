# codex-band for OpenCode Desktop

The OpenCode Desktop version of the codex band. It adds a pill to the row above the message box while a Codex job runs, for example "Codex review running, 12 min" with a pulsing dot. When a job ends, the pill shows the result for 10 minutes ("Codex rescue failed, 5 min ago", in red), then goes. Clicking it lists the last six Codex jobs with their status.

It reads the same job records as the Claude Code mod, under `~/.claude/plugins/data/<codex plugin>/state/*/state.json`, every 15 seconds. Codex jobs are started from Claude Code through the Codex plugin, so the pill shows those jobs. OpenCode can't start them.

It only shows status. Unlike the Claude Code mod, it has no Requests page, Stop button, Hide button or pop-up notifications.

OpenCode marks desktop plugins as experimental, so an OpenCode update can change or break this.

## Install

```
opencode plugin add 'github:andrewchallis/codex-infoband-forclaude#main::path:plugins/opencode-codex-band'
```

This adds it to your global OpenCode config, where the desktop app looks for plugins. It then appears under Settings > Extensions > Plugins as `codex-band`.

## Test

```
node --test plugins/opencode-codex-band/tests/gui.test.cjs
```
