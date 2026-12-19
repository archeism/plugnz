# plugnz

Open-source installer **and doctor** for agent plugins (Agent Plugins / OpenPlugin spec 1.0.0) and MCP configs — Claude Code, Codex, Cursor, Kimi, and more.

```
npx plugnz install                        # current directory; compiles portable hooks
npx plugnz add <plugin-dir-or-marketplace-or-git-url> [--namespace-skills[=auto|always|never]]  # native plugin stores
npx plugnz doctor                          # dead commands, shadowed entries, stale installs
npx plugnz pin                             # absolute command paths for GUI hosts
npx plugnz update [--namespace-skills[=auto|always|never]]  # re-add from the recorded source, re-pin
npx plugnz sync --manifest desired.json    # converge complete Desired sets; retire owned orphans
npx plugnz scopes --json                   # inspect recorded sources, scopes and retained history
```

**Skill namespacing (`--namespace-skills`):** Hosts whose native plugin loader collapses plugin skill names into a flat bare namespace (such as `antigravity`) can suffer name collisions across plugins. Pass `--namespace-skills` (shorthand for `--namespace-skills=auto`) on `add`, `install`, or `update` to prefix staged skill directories and `SKILL.md` frontmatter `name:` fields as `<plugin>-<skill>` on hosts with `collapsesSkillNamespace: true`, while leaving hosts that natively namespace `<plugin>:<skill>` (`claude-code`, `codex`) bare. Pass `--namespace-skills=always` to prefix on every target host, or `--namespace-skills=never` (default) to keep bare names. The recorded mode is preserved across `update` unless explicitly overridden.

`pin` rewrites a plugin's bare stdio `command` to the absolute path it resolves
to right now — a macOS GUI host like Cursor starts with no shell PATH, so a
spec-valid bare `command` never launches there. `update` is an idempotent
re-`add` from the source recorded in `state.json`, plus the pins that install
carried. Both refuse rather than guess, and neither will touch a plugin this
tool did not install. Details: `docs/pin-and-update.md`.

**Portable context hooks** let one package supply startup context, match prompts and run a passive Stop check. Use `npx plugnz install <source>` on qualified targets. Interactive Cursor Agent needs [explicit registration](docs/hooks.md#cursor-agent) and skips prompt and Stop in print mode. Run `plugnz hooks targets` for tool events, timing and continuation limits. See the [contract and native map](docs/hooks.md) and [runtime checks](docs/evidence/portable-prompt-hooks-20261216.md).

**Portable agents:** use `agents/*.md` plus `plugnz.agents.json` for shared model aliases such as `fast` and `smart`. Explicit per-agent destination mappings win; unmapped models are omitted. User aliases live in `~/.open-plugin/model-aliases.json`. Qualified targets include Claude Code, Codex, ZCode CLI, OMP 18.8.7, OpenCode 1.19.0 and Grok Build 1.0.46. Cursor, Kimi and Pi loudly warn and skip agents without failing; mixed packages remain eligible for their other supported components. This is not agent execution support. Hermes and DCode portable-agent support remains deferred. See [authoring, precedence and native limitations](docs/portable-agents.md).

Why another tool: `npx plugins` is closed-source and its Cursor target does not install into Cursor; nothing in the ecosystem checks that an installed plugin still *works*. See `docs/research/`.

The published CLI runs under Node.js 22 or newer; `npx` needs npm, not Bun. `bunx` also works. Bun is used for development and building. `add` accepts a local plugin or marketplace directory as well as a Git URL. Native plugin targets currently include Claude Code, Codex, Kimi, Cursor, OMP, Hermes, Grok, DCode, and ZCode CLI. Portable hook packages also have native Pi extension and OpenCode plugin routes for install, update, and remove. Run `plugnz targets --all` to see supported and unsupported capabilities for each host; standalone skill distribution is outside this CLI's scope.

`sync` tracks each Source and its complete Desired plugin set per host. It retires
owned plugins omitted from that set while retaining plugin data, inactive metadata
and lifecycle history. A missing or invalid Source is an error, never permission
to prune. Use an explicit `retire-source` manifest entry when the Source itself
is gone. See [the batch manifest](docs/sync-manifest.md).

General sync/update/retirement is supported for the established native plugin routes. The Pi and OpenCode portable-hook routes support install, update, and remove; `sync` is unsupported for those routes. Interrupted legacy installs needing
the unfinished fenced adoption transaction are refused loudly without writes;
successful legacy migration and stronger cross-process exclusion are follow-up
refinements, not delivered guarantees.

Published on npm as `plugnz`; source repository: `archeism/plugnz`.

Maintainers: see [publishing instructions](docs/publishing.md). Pushes to `main`
automatically publish the next patch after local verification.

### Inspect a local plugin from an application

The `plugnz` package exports two synchronous ESM functions for Node 22+ and Bun.
Pass a path to a single plugin directory containing a supported manifest. To
bind a registration to reviewed bytes, capture the directory first. Inspection
accepts root and `.plugin` manifests as well as Claude, Codex, and ZCode plugin
manifests. It recognizes both wrapped MCP server maps and the bare-map form
used by the [official Claude marketplace Playwright plugin](https://github.com/anthropics/claude-plugins-official/tree/0fbfda5a91f4adc311daca25acc99132f40f0b6e/external_plugins/playwright).

```js
import { capturePlugin, inspectPlugin } from 'plugnz';

const snapshot = capturePlugin('/projects/my-plugin');
const plugin = inspectPlugin(snapshot.directory);
if (snapshot.revision !== plugin.revision) throw new Error('Plugin snapshot changed');
```

`capturePlugin` uses plugnz's content-addressed local cache. The SHA-256
revision covers the file paths, bytes and executable bits, excluding Git
metadata. `inspectPlugin` only reads the supplied directory. It preserves skill
Markdown and reports stdio MCP declarations with their authored arguments and
environment. It never expands environment variables, runs a server or installs
hooks. Keep server declarations local since their environment can include secrets.

For skills with companion files, `skills[].files` lists their relative paths.
Use the captured directory and revision to read a listed file on demand. File
bodies stay out of inspection results. `SKILL.md` is already in `text`.
Native settings, hook and MCP declarations, and unrelated package resources
remain outside the companion list. Cursor and OMP metadata-only mirror
manifests are recognized; their additional behaviors are reported.

The returned `hooks`, `restrictions` and `unsupported` arrays identify source
declarations that have no equivalent in the plain skill/stdio projection. A
consumer must account for them before exposing the plugin to another harness.
Explicit native installation still uses `plugnz install --target <host>`.
Malformed or conflicting input throws an error. Supply stable source bytes
during inspection and use the revision to check any persisted registration.
