# Pi 1.9.0 packages, portable hooks, ignored agents and legacy cleanup

## Owned Pi Packages (Pi 1.9.0)

On Pi 1.9.0 (`@earendil-works/pi-coding-agent@1.9.0`), `plugnz` compiles any
non-empty combination of `{skills, mcp, portableHooks}` into one owned Pi
Package directory under `~/.pi/agent/.plgnz/packages/<sha256-32>` and registers
that directory in `~/.pi/agent/settings.json` under `"packages"`. Pi is wired
into the authoritative lifecycle SPI (`piTargetProfile` / `piLifecycle`),
supporting `sync`, `sync --manifest`, `--dry-run`, converged readback, updates,
omission pruning, source-free `retire-source`, `remove`, `list`, and `doctor`.

Pi root resolution checks `OPEN_PLUGIN_PI_ROOT`, then `PI_CODING_AGENT_DIR`
(when `OPEN_PLUGIN_HOME` is unset), then `OPEN_PLUGIN_HOME/.pi/agent`, then
`$HOME/.pi/agent`.

Pi binary discovery checks:
1. `OPEN_PLUGIN_PI_BIN` (exclusive when set — missing or non-executable overrides do not fall back),
2. `pi` on `PATH`,
3. the highest-version executable matching `<home>/.local/share/t3-pi/*/node_modules/.bin/pi`.

### Package projection

- **Manifest (`package.json`)**: emits `"pi": { "extensions": ["./extension.mjs"], "skills": ["./skills"] }` (omitting `"extensions"` when neither hooks nor MCP servers are present, and omitting `"skills"` when no skills are present). When the source already ships a Node `package.json` without a `"pi"` field (e.g. `"type": "module"`, `"dependencies"`), existing fields are preserved and `"pi"` is added; an authored `"pi"` field is refused.
- **Skills (`skills/`)**: preserves companion directories (`references/`, `scripts/`, `assets/`) and executable file modes. Namespaces each skill as `<plugin>-<skill>` (lowercase-hyphenated, max 64 chars) without double-prefixing when the skill name already matches `<plugin>` or `<plugin>-*`. Preserves `disable-model-invocation: true` and projects Codex sidecar `policy.allow_implicit_invocation: false` to `disable-model-invocation: true`.
- **MCP servers (`.mcp.json` / `mcp.json`)**: emits `pi.registerMcpServer(name, config)` in `extension.mjs` for both `stdio` (`command`, `args`, `env`, `cwd`) and `http` / `streamable-http` (`url`, `headers`, `oauth`, `auth`, `timeout`, `description`, `enabled`, `exposure`, `toolExposure`, `protocol`). Expands `${PLUGIN_ROOT}` across stdio `command`, `args`, `env`, and `cwd`, resolves `./`-relative commands against `pluginRoot`, and resolves packaged bare stdio commands found in `node_modules/.bin/` or `bin/` (while prepending those packaged bin directories to `env.PATH`). Legacy `type: "sse"` and `-`/`_` server name collisions are refused. `pi.mcpEntries()` reads both `~/.pi/agent/mcp.json` and installed owned Pi Packages so `plugnz doctor --target pi` validates commands and catches user-config shadowing. Note that Pi 1.9.0's `pi mcp` shell subcommands read only `mcp.json` and do not load extensions; Pi sessions connect `pi.registerMcpServer()` servers and report them via `/mcp`.
- **Portable hooks (`plugnz.hooks.json`)**: supports `session.start`, `prompt.submit` (`context` + `deny`), `tool.before` (`context` + `deny`), `tool.after` (`context`, preserving `structuredContent`), and `turn.stop` (`context` + `continue`). Multi-harness plugins shipping sibling host hook manifests (`.claude-plugin/plugin.json`, `.codex-plugin/plugin.json`, `.zcode-plugin/plugin.json`) alongside `plugnz.hooks.json` are admitted; native-only hooks without `plugnz.hooks.json` are refused.
- **Runtime files & integrity**: copies runtime directories (`hooks/`, `session/`, `bin/`, `node_modules/`, etc., excluding `.git` and reserved ownership markers), preserves executable file modes, and records a `payloadFingerprint` in `.plgnz-install.json` so tampered managed packages are refused on update or removal.
- **Settings preservation**: updating an owned package whose `"packages"` registration membership is unchanged preserves its position and exact `settings.json` bytes (including filtered `{ source, ... }` entries and unrelated `"extensions"`).
- **Commands (`commands/` / `prompts/`)**: remain refused (`capability.unsupported`).
- **Pi 1.1.0 compatibility**: Pi 1.1.0 remains qualified for portable hooks only (`session.start`, `tool.before` context, `tool.after` context, `turn.stop` context+continue) and refuses skills, MCP, `prompt.submit`, and `deny`.

Real Pi 1.9.0 verification receipt:
[`docs/evidence/pi-1.9.0-packages-and-hooks-20261210.json`](../evidence/pi-1.9.0-packages-and-hooks-20261210.json).

## Portable agents: warn and skip

The owner [deferred native Pi agents](https://github.com/archeism/plugnz/issues/101#issuecomment-6346092250).
Valid agent-only packages produce a loud stderr warning (including `--json`)
and a successful `skipped` result with `ignoredComponents: ["agents"]`.
No native agent files, extension, dependency or installation record is created.
This is not native agent support.

Mixed packages combining `agents` (portable or bare Markdown) with any supported
component (`skills`, `mcp`, `portableHooks`) install the supported components and
prune `agents/`, `.claude/agents/`, and `plugnz.agents.json`, with the same
warning and explicit reporting. Unsupported `commands` and malformed definitions
still fail; ignoring agents never suppresses unrelated errors.

## Legacy `"extensions"` hook-packages and standalone-skill store

- Prior plugnz installs stored under `~/.pi/agent/.plgnz/hook-packages/<hash>`
  and registered in `settings.json` `"extensions"` are listed by `list`,
  migrated cleanly to `.plgnz/packages/<hash>` + `settings.json` `"packages"`
  on `install` or `update` (removing only the migrated `"extensions"` entry),
  and removed cleanly by `remove`.
- Historical owned standalone installs under `~/.pi/agent/skills/<marketplace>___<plugin>`
  (measured against Pi 0.80.10 in [`docs/evidence/pi-native-loader-20260922.json`](../evidence/pi-native-loader-20260922.json))
  remain refused on fresh `add`/`install` to avoid silently clobbering unrecorded
  standalone skills, are migrated cleanly on `update` when the ownership marker
  and ledger match, and are removed safely by `remove`.
