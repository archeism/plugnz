# Antigravity 2.0 Host Adapter

- Host id: `antigravity`
- CLI target flag: `--target antigravity`
- Global plugins root: `~/.gemini/config/plugins/<name>/` (`OPEN_PLUGIN_ANTIGRAVITY_ROOT/plugins/`)
- Workspace plugins root (manifest context `{ workspace: "<abs>" }`): `<workspace>/.agents/plugins/<name>/`
- CLI probe: `agy --version` (`1.1.10`) or Desktop `2.39.0` or directory surface (`directory`)

## Delivered Native Shape

- `plugin.json`: filtered strictly to Antigravity's 10 supported top-level fields (`name`, `description`, `displayName`, `version`, `author`, `homepage`, `repository`, `disabled`, `logo`, `suggestedPrompts`).
- `skills/<skill>/SKILL.md` plus `scripts/`, `references/`, `examples/`, `resources/`, `assets/`. Because Antigravity collapses plugin skill names into a flat bare namespace (`collapsesSkillNamespace: true`), passing `--namespace-skills` (`auto` or `always`) renames each staged skill directory to `skills/<plugin>-<skill>/` and rewrites only the top-level frontmatter `name:` field (idempotently, without double-prefixing).
- `agents/<agent>.md`: native markdown agents.
- `rules/AGENTS.md`: plain markdown rules with any leading YAML frontmatter stripped.
- `mcp_config.json`: `{ "mcpServers": { "<name>": { "command", "args", "env" } | { "url" } } }`; legacy HTTP+SSE (`type: "sse"`) is refused loudly.
- `hooks.json` at plugin root: preserves native Antigravity camelCase protojson hooks or compiles `plugnz.hooks.json` into `hooks.json`, `hooks/plugnz-antigravity.mjs`, and `hook-runtime.mjs`.
- Sibling settings/config (`~/.gemini/config/config.json`) and unmanaged/symlinked plugins (such as `agent-bridge`) are never modified or deleted.
