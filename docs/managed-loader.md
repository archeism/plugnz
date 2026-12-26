# Checking an unlisted plugin loader

Claude Code and Codex can accept a managed installation on a newly detected
release. Existing version-specific decisions take precedence. A missing CLI or
an unreadable version still prevents activation because the installer must be
able to detect a change of executable version before writing.

On the first package without a matching profile, plugnz creates a temporary
home and loads a built-in example with the installed executable. It supplies
the temporary home, working directory and CLI configuration explicitly. No
personal packages, credentials or user prompt go into the example. The CLI
gets a time limit and the temporary files are removed on exit. The result is
reused for that version within the command. A warning goes to stderr so JSON
reports remain parseable.

* Claude Code reads a local directory marketplace. Plugin details must list
  the example skill. The SDK control requests for initialization and context
  usage check that a manual skill appears in the user's commands and stays out
  of the model's skill list, with an ordinary skill as a control. This check
  precedes the MCP declaration. The inventory separately checks commands,
  native agents and MCP discovery. Checked releases use the command directory
  because Claude Code 2.1.347 silently omitted individual command file entries.
* Codex reads the example from its plugin cache. The local prompt preview must
  show the ordinary skill. A second preview after adding the manual-only
  sidecar must hide only the restricted skill. A sample role tests agent
  registration. The MCP listing must identify the disabled test server.

Discovery checks establish loader behavior only. They do not run plugin
agents, connect to the declared MCP servers or authorize native marketplace
updates. Hooks and other untested features still require their own evidence.
A missing capability holds the affected package, keeps the failure visible
and blocks pruning in that scope. Independent packages can proceed. Managed
writes still require ownership, staging, unchanged target state, installed
content verification and rollback on failure.

## Reproduction

Run `bun test test/managed-loader.test.ts test/native-command-hook-install.test.ts`
for the public command regressions. To check a real release, run
`plugnz sync <local-source> --target codex --dry-run --json` or use
`--target claude-code`. The dry run exercises loader discovery without
activating the requested package.

On 2026-12-26 the bundled CLI in isolated homes installed all twelve Personal
plugins on Codex 0.180.0 and Claude Code 2.1.347. Both discovered 181 skills
and five agents. Codex included the 130 ordinary skills in its prompt preview
and excluded all 51 manual-only skills. A separate Claude Code test with a
local synthetic provider verified that the model could call an ordinary
skill, the model's manual-only call was refused, and a user slash command
still worked. Same-version updates were checked on both CLIs.
