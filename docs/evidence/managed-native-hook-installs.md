# Managed native command hooks on Codex and Claude Code

On November 30, 2026, the managed local-source installer loaded the hosted
Omakase candidate on Linux in separate disposable homes for Codex CLI 0.166.0
and Claude Code 2.1.246. The standalone 0.0.13 archive came from
[Omakase #51](https://github.com/archeism/omakase/pull/51) at `9dfcd25`.
Its SHA-256 was `65ed3f9136048c944518a4e4b5a45817b498b83a2eb95fea4a2172a97111984a`.

| Native readback | Codex 0.166.0 | Claude Code 2.1.246 |
| --- | --- | --- |
| MCP | `codex mcp get omakase --json` resolved the installed client to `omakase-mcp-client` | `claude plugin details omakase@local` listed one MCP server named `omakase` |
| Skills | App-server `skills/list` returned three enabled Omakase skills | The native component inventory listed the same three |
| Hook declarations | App-server `hooks/list` returned `UserPromptSubmit`, `PreToolUse` and `PostToolUse` from the selected version of `hooks/codex.json` | The native inventory listed the same events plus `SessionStart` |
| Hook trust | All three commands carried the fresh profile's `untrusted` status, an eight-second timeout and the declared tool matcher on `PreToolUse` | Inventory inspected without starting a model turn |

The skills were `omakase-codemode`, `route` and `trajectories`. The test covered
native registration. It supplied no production credential and granted no hook trust.

## Install, upgrade and rollback

1. Run `plugnz sync <unpacked-candidate> --target <target> --json` against an
   empty home, then repeat with `--dry-run`. Each target reported an active
   installation followed by an unchanged result.
2. In a disposable copy, bump the manifest versions to 0.0.14 and edit one
   skill. This version is a test fixture. For Codex, also register an explicit
   user-level HTTP server named `omakase` with the hosted URL and a private
   helper path.
3. Fail the first write to the Claude registry or Codex config after the
   0.0.14 cache marker appears. A one-shot Node preload wrapped the filesystem
   write/rename calls. Both syncs returned the injected error and restored
   the prior cache content and config bytes. Neither had a pending recovery.
4. Retry without the injection. Both syncs upgraded to 0.0.14. Another sync
   returned unchanged. The installed `skills/`, `hooks/` and `session/` trees
   matched the updated source by relative path and file digest. Both native
   inventories resolved the upgraded plugin. Codex still selected the direct
   HTTP server, and the helper setting was byte-preserved.

Two controls matter for reproducing the result. With the root `plugin.json`
left at its original path, Codex found the skills and MCP but returned zero
hooks. Moving the metadata-only manifest to `.plugin/plugin.json` in the staged
copy let the native loader read `.codex-plugin/plugin.json`. In Claude's old
error path, deleting the new slot before lifecycle rollback converted the
injected registry failure to `recovery.required`; retry then stopped. The
regression tests cover that write failure and a genuinely missing slot separately.

Run the compact public CLI and rollback regressions with
`bun test test/native-command-hook-install.test.ts test/claude-code-lifecycle-route.test.ts`.
The native profiles cover managed local installs and updates for the two exact
versions above. The tests retain the independent capability checks for sibling
manifests, handler dialects and other package components.

## Shared SDK qualification

A local mixed plugin containing a skill, a stdio MCP declaration and portable
`prompt.submit`, `tool.before` and `tool.after` handlers installed through managed
sync on Codex 0.166.0 and Claude Code 2.1.246. Both upgraded the fixture from
1.0.0 to 1.0.1 and reported an unchanged result on repeated sync.
Codex app-server listed three enabled, untrusted command hooks and the skill.
Claude's native component inventory listed the skill, server and four events,
including its post-tool failure event. These exact local install/update profiles
admit the three portable events. The native wrappers and SDK contract are
exercised by `bun test test/shared-hook-sdk.test.ts`. This coverage distinguishes
native registration and wrapper execution from a model-driven permission turn.
