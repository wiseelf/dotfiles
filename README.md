# dotfiles

Modular zsh dotfiles managed with [stow](https://www.gnu.org/software/stow/).

## What's inside

| Package | Contents |
|---------|----------|
| `zsh` | modular `.zshrc` + `.zsh/` config files |
| `starship` | [starship](https://starship.rs) prompt config |
| `btop` | [btop](https://github.com/aristocratos/btop) config + catppuccin theme |
| `claude` | [Claude Code](https://claude.ai/code) agents, skills, rules |
| `claude-mods` | Claude Code [mods](https://code.claude.com/docs/en/plugins/mods/overview) (stowed with folding) |
| `mc` | midnight commander + catppuccin skin |
| `ghostty` | [Ghostty](https://ghostty.org) config + [catppuccin](https://github.com/catppuccin/ghostty) theme |
| `tmux` | tmux config + session picker for Claude Code sessions + [catppuccin](https://github.com/catppuccin/tmux) theme (cloned by `install.sh`) |
| `zed` | [Zed](https://zed.dev) settings + agent rules. Extensions install automatically. |
| `rex` | [Rex](https://www.superlogical.com/rex) `init.lua`: key bindings migrated from tmux, Ghostty and iTerm2 + catppuccin mocha theme (import it in Rex Settings → Themes) |

**Plugin manager**: [antidote](https://github.com/mattmc3/antidote) (static bundle — zero startup cost)
**Syntax highlighting**: [zsh-patina](https://github.com/michel-kraemer/zsh-patina)

## Install

```bash
git clone https://github.com/wiseelf/dotfiles/public ~/dotfiles/public
git clone <private-repo-url>                          ~/dotfiles/private  # optional
cd ~/dotfiles/public
./install.sh
```

`install.sh` is platform-aware: installs zsh on Linux, runs `brew bundle` on macOS. It expects the private repo at `../private` relative to itself (i.e. `~/dotfiles/private`). Override with `PRIVATE_DIR=/path/to/private ./install.sh`.

## Private overrides

Machine-specific and sensitive config lives in a separate private repo. The installer stows shared private packages automatically. Machine-specific packages must be stowed manually from the private repo after install.

The installer auto-detects `../private` alongside the public repo. Set `PRIVATE_DIR` to use a different path. The public `.zshrc` automatically sources `~/.zsh/private/*.zsh` if present.

## Packages

Stow individual packages selectively:

```bash
stow --no-folding --target=$HOME zsh        # shell only (e.g. remote servers)
stow --no-folding --target=$HOME zsh btop   # shell + system monitor
stow --target=$HOME claude-mods             # mods: one folder link, no --no-folding
```

## Claude Code sessions in tmux

Each project has one tmux session with Claude Code in it. The sessions keep running when you close the terminal.

| Do this | Press |
|---------|-------|
| Go to the session of the current folder. A new session starts Claude. In `~`, the session is `home`. | `cs` |
| Start one more session in the current folder (`<name>-2`, `<name>-3`, …) | `cs -n` |
| Go to a named session of the current folder (`<name>-<label>`) | `cs <label>` |
| Pick a session | `cs -p` |
| Pick a session (popup with preview) | `Cmd+j` or `Ctrl+a f` |
| Previous / next session | `Cmd+Shift+←` / `Cmd+Shift+→` or `Ctrl+a ←` / `Ctrl+a →` |
| Leave the session, keep it running | `Ctrl+a d` |
| New window in the session (for a shell) | `Ctrl+a c` |
| Open a link (tmux gets plain clicks) | `Cmd+Shift+click` |

In a Rex pane (`$REX_BLOCK` is set), `cs` uses Rex sessions with the same names. `cs -p` opens the Rex session picker. Rex does not record the folder of a session, so two folders with the same name use one session. Rex.app must have Remote Control on (Settings → General).

The status bar shows all sessions. `●` shows that Claude asks for permission or asks you a question. Claude Code hooks in `settings.json` set this state with `~/.config/tmux/claude-state.sh`.

When Claude needs your input, macOS shows a notification (`terminal-notifier`). A click opens the Ghostty tab and the tmux pane of that session. You get no notification for the pane that is on the screen. At the first notification, allow notifications for `terminal-notifier` in System Settings. Set its style to "Alerts", so that the notification stays for 10 seconds. At the first click, allow it to control Ghostty.

## Claude Code mods

`claude-mods` links `~/.claude/mods` to this repo as one folder. Claude Code refuses a mod file that is a symlink out of its plugin folder, so `--no-folding` breaks mods.

`settings.json` sets `CLAUDE_CODE_PLUGIN_DIRS` to `~/.claude/mods`. Claude Code loads each subfolder that has a `.claude-plugin/` folder as one mod. To add a mod:

1. Put it in `claude-mods/.claude/mods/<name>/`.
2. Run `claude plugin validate ~/.claude/mods/<name>`.
3. Start a new session.

To turn a mod off, move its folder out of `claude-mods/.claude/mods/`.


## Claude Code plugins

`settings.json` records enabled plugins and extra marketplaces, but that's
bookkeeping only — declaring `enabledPlugins`/`extraKnownMarketplaces` does
not trigger a clone or install. Plugin content lives in `~/.claude/plugins/`
(cache + marketplace clones), which isn't tracked by this repo and isn't
installed by `install.sh` (no `claude` CLI bootstrap there yet). On a fresh
machine, run manually after `install.sh`:

```bash
claude plugin marketplace add mattpocock/skills
claude plugin marketplace add antonbabenko/agent-plugins

claude plugin install security-guidance@claude-plugins-official
claude plugin install mattpocock-skills@mattpocock
```

Marketplaces track their default branch — the CLI has no version/ref pin
(`marketplace add`, `install`, `update` all lack that flag).

- https://github.com/mattpocock/skills
- https://github.com/antonbabenko/agent-plugins
