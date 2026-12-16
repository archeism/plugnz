# Portable context hooks

One definition can supply startup context, match a user prompt and run a passive Stop check across Claude Code, Codex, OMP, Pi, OpenCode, ZCode CLI, Antigravity and interactive Cursor Agent. The handlers receive the same JSON envelope. Each adapter maps that contract onto native events. Cursor needs [explicit registration](#cursor-agent) for all three events.

`plugnz install` detects `plugnz.hooks.json`, compiles the package for the selected harnesses, and registers the generated files with their native plugin or extension loaders. The authored package remains the recorded source for future updates. Native version, capability, and trust checks still apply; the installer reports a capability it cannot activate.

## Qualified Claude reflection packages

On Claude Code 2.1.285, the portable-hook install profile also admits ordinary
skills combined with native Markdown agents under `agents/` whose model is
`inherit` and whose tools are exactly `Read, Write`. Every agent must qualify;
omitting `tools` does not inherit an unrestricted grant through this profile.
Skill permission fields, shell preprocessing and other agent grants remain
unsupported on this narrow route. Other host/version profiles are unchanged.
Evidence: `docs/evidence/claude-code-2.1.285-reflection-20261016.json`.

## Author one hook package

Create `plugin.json` with a plugin identity:

```json
{ "name": "my-context-hooks", "version": "0.0.1", "description": "Context for coding agents" }
```

Create `plugnz.hooks.json` beside it:

```json
{
  "version": 2,
  "hooks": {
    "session.start": [{ "command": ["node", "${PLUGIN_ROOT}/context.mjs"], "requires": { "context": true } }],
    "prompt.submit": [{ "command": ["node", "${PLUGIN_ROOT}/context.mjs"], "requires": { "context": true } }],
    "turn.stop": [{ "command": ["node", "${PLUGIN_ROOT}/context.mjs"] }]
  }
}
```

Create `context.mjs`:

```js
let raw = "";
for await (const chunk of process.stdin) raw += chunk;
const event = JSON.parse(raw);

let context;
if (event.event === "session.start") {
  context = "Available services include Cloudflare, Exa and the skills catalog.";
} else if (event.event === "prompt.submit" && /\bworkers?\b/i.test(event.prompt)) {
  context = "Check Cloudflare Workers for this request.";
} else if (event.event === "turn.stop") {
  // A real handler could enqueue a review keyed by event.sessionId here.
}

console.log(JSON.stringify(context ? { context } : {}));
```

Each command is an executable plus literal arguments, not a shell command. `${PLUGIN_ROOT}` is expanded in each argument to the generated package’s directory. The working directory is the agent’s project directory. Commands may run a check, gather information, or do both; write one JSON result to stdout and diagnostics to stderr. Empty stdout means `{}`. Nonzero exit status, malformed output, timeout, and unsupported result fields are reported as errors.

Use `tools: ["Read", "read"]` on a tool handler to select exact native tool names. Omit `tools` to match every tool delivered by that harness. Names and tool argument/result schemas stay native; the runtime does not guess equivalence between tools.

The default command timeout is 10 seconds. `timeoutMs` accepts 1–60,000 milliseconds. Combined stdout and stderr are bounded to 1 MiB per handler. Matching handlers run in declaration order and their context is joined with blank lines. The POSIX runtime terminates a timed-out handler’s process group.

## Declare required effects (configuration version 2)

Use configuration `version: 2` to declare the context effects each handler may return. The installer compares these requirements against the selected adapter's version-specific evidence **before activating that package on that target**. The explicit `hooks build` command uses the same effect comparison and refuses unsupported output rather than publishing a partial build.

| Handler declaration | Contract |
| --- | --- |
| No `requires`, or `{}` | Checks only; no nonblank context, deny, or continuation result. |
| `"requires": { "context": true }` | Context may be returned on startup, prompt, or tool events. |
| `"requires": { "deny": true }` | Prompt submission (`prompt.submit`) or tool call (`tool.before`) may be blocked with a nonblank reason string. |
| `"requires": { "context": true, "continue": true }` at `turn.stop` | Feedback may request one more native pass. |

`false` is equivalent to not declaring that effect. A declaration requires the **ability** to use an effect, not a nonempty result on every invocation: a context-capable handler may always return `{}` when there is nothing to add. Requirements are checked for each handler; one handler cannot borrow another's declaration. In version 2, an undeclared effect is rejected at runtime before it is delivered, even on a capable target. The handler itself has already run, so this is not an operating-system sandbox or a rollback of its side effects.

Stop context and continuation must be declared together, because the portable contract has no passive Stop context slot. Continuation is invalid on all other events. Unknown effect keys, nonboolean values, and unknown configuration versions are rejected. The existing context/continuation output validation, timeouts, and Stop recursion guard still apply.

For example:

```json
{
  "version": 2,
  "hooks": {
    "turn.stop": [{
      "command": ["node", "${PLUGIN_ROOT}/check.mjs"],
      "requires": { "context": true, "continue": true }
    }]
  }
}
```

This package is supported by the evidenced Claude Code, Codex, OMP, Pi, Antigravity and ZCode routes. OpenCode and Cursor support only a passive Stop handler returning `{}`. Unsupported combinations report `capability.unsupported`; an unknown runtime or missing effect evidence reports `capability.unverified`. Refusal does not disable or replace a previously active package. Independent target routes may still succeed; use the complete per-target report rather than interpreting a nonzero exit as "nothing changed."

### Version 1 compatibility

Existing `version: 1` packages retain their behavior and still reject the new `requires` field. They do not receive static per-handler effect guarantees: the existing native output checks apply when they execute. To migrate, change the configuration version to 2 and add declarations for every effect a handler can return. No handler rewrite is required. The command's **stdin protocol remains `HookInput.version: 1`** and its result remains `{context?, continue?, deny?}`; configuration and event-protocol versions are independent.

These are capability requirements, not a guarantee that failing context retrieval will stop the harness. Native approval, execution permissions, failure handling, request timing, and subagent scope remain as documented below.

## Install

Inside the authored package, run:

```sh
npx plugnz install
```

The current directory is the default source. Without `--target`, installation uses the existing detection of active native writers. A detected target that cannot consume the package receives an explicit unsupported or unverified result; the installer does not silently narrow selection to targets that accept portable hooks. To install another local package or a supported repository source, supply it explicitly. Use `--target` to choose harnesses:

```sh
npx plugnz install ./my-hook-package --target claude-code --target pi
```

`install <source>` uses the same lifecycle as `add <source>`. Compilation happens in the target's staging area before activation. Handlers run when the harness emits their events; installation does not execute them. Updates start from the recorded authored source and compile again. Updating a Pi package preserves an existing extension registration's position and exact settings bytes when its membership is unchanged. Native enablement and hook trust remain native decisions.

Claude Code, Codex, OMP, Antigravity and ZCode use their native plugin stores. Pi receives an owned Pi Package (`package.json` + `extension.mjs`, plus optional `skills/` and `pi.registerMcpServer(...)` registrations) registered in `settings.json` `"packages"` (see [`docs/hosts/pi.md`](hosts/pi.md)) and supports full lifecycle `sync` / `sync --manifest` / `retire-source` alongside `install`, `update`, and `remove`. OpenCode receives an owned package and a native plugin loader file; OpenCode supports `install`, `update`, and `remove` while its `sync` route remains unsupported.

For OMP 18.8.7 and 19.7.0 and OpenCode 1.19.0 and 1.19.6, the verified managed route covers portable hook packages. The newer versions do not extend qualification to agent packages. Cursor hook packages use the explicit build route below.

### Inspect compatibility without claiming runtime proof

```sh
npx plugnz install --dry-run --json
```

The existing lifecycle report now includes an optional, separately versioned `verification` envelope, also emitted after an actual install. Each row references a reported desired operation by `operationId`:

```json
{
  "verification": {
    "schemaVersion": 1,
    "operations": [{
      "operationId": "<operation from the lifecycle report>",
      "compatibility": "admitted",
      "registration": "not-checked",
      "executionApproval": "not-checked",
      "delivery": "not-observed"
    }]
  }
}
```

The facts are deliberately separate:

- `compatibility`: `admitted` for an operation that passes its checks; explicit capability refusal is `unsupported` or `unverified`; other failures are `unknown`.
- `registration`: `not-checked` in a dry run, `verified` after successful native installation/readback, and `unknown` on a failed or unattempted operation. `unknown` does not mean that an existing registration was removed.
- `executionApproval`: always `not-checked` here. Registration does not prove native hook trust, and install does not create an approval decision.
- `delivery`: always `not-observed` here. Only a separate native runtime probe can establish that context reached a model request. This is not a claim that delivery failed or that the adapter has never been tested.

Native version queries during preflight can create housekeeping paths: the tested Codex creates temporary launch helpers, and OpenCode creates empty data/configuration directories even for `--version`. Dry-run does not activate hook registrations or alter an existing active configuration; it is not a claim of zero filesystem activity from native executables.

The envelope describes **this command's evidence**, not a runtime-health monitor. Command-global failures with no planned operation remain in the normal report summary. It adds no handler execution, model requests, or additional source/configuration mutation. Human output includes the same status distinctions.

The lifecycle report remains schema version 1 with this additive optional envelope. Readers using strict validation must update to the parser that understands it; older reports without the envelope still validate. The explicit `--legacy-json` compatibility output is unchanged. The validator rejects duplicate/missing verification rows or claims inconsistent with the actual reported outcomes, including invented approval or delivery results.

## Build and load explicitly

`hooks build` remains available when you want to inspect or distribute the generated native artifacts. From a checkout:

```sh
bun bin/plugnz.mjs hooks build ./my-hook-package \
  --target claude-code --target codex --target omp \
  --target pi --target opencode --target zcode-cli --target antigravity --target cursor \
  --out ./generated-hooks

bun bin/plugnz.mjs hooks targets
```

The installed CLI uses the same commands without `bun bin/plugnz.mjs`: `plugnz hooks build …` and `plugnz hooks targets`. Both return JSON. The output directory must be absent or empty and outside the source tree. The portable manifest must be a regular file; readable and dangling manifest symlinks are rejected before reading. Each target gets its own subdirectory. The compiler preserves the authored source, checks collisions before publishing, and includes a standalone `hook-runtime.mjs`; generated hooks do not call a globally installed plugnz binary.

Load generated output through the native harness:

| Target | Native entry point |
| --- | --- |
| Claude Code | `claude --plugin-dir /absolute/generated-hooks/claude-code` |
| Codex | Generated `.codex-plugin/plugin.json` and `hooks/hooks.json`; use the native plugin registration and exact hook trust review. |
| Cursor Agent | [Render hook registration](#cursor-agent) for the interactive CLI. |
| Antigravity | Generated `hooks.json` in the native plugin root. |
| OMP | `omp --extension /absolute/generated-hooks/omp/extension.mjs` |
| Pi | `pi --extension /absolute/generated-hooks/pi/extension.mjs` |
| OpenCode | Add the absolute file URL of `opencode/plugin.mjs` to the native config’s `plugin` array. |
| ZCode CLI | Generated `.zcode-plugin/plugin.json` and `hooks/hooks.json`; load through the official CLI’s native plugin route. |

For command-hook harnesses, Node must be available to the native hook process. Handler executables must also resolve in that process’s environment. Native enablement, trust, and permissions still apply.

The compiler translates a root `plugin.json` containing `name`, `version`, and `description` into native command-hook metadata. Root manifest fields beyond those identity fields are refused, even when a native manifest also exists. Move other declarations into the appropriate native manifest and remove the unsupported root fields before compiling. Codex’s competing root manifest is removed only in the generated package so its native hook loader is selected. Authored custom hook routes and generated-file collisions are refused.

### Cursor Agent

After placing the generated directory at its final path, print the registration for the interactive CLI.

```sh
node ./generated-hooks/cursor/hooks/plugnz-cursor.mjs --config
```

Merge the printed `hooks` entries into the project's `.cursor/hooks.json` or the user's `~/.cursor/hooks.json`. Preserve existing entries. The command only prints JSON and uses absolute paths. Regenerate it after moving the package. Choose one registration per handler to avoid duplicate calls.

On the [tested Cursor CLI builds](evidence/portable-prompt-hooks-20261216.md), loading a plugin alone only delivered startup. Fresh `--print` runs skipped prompt and Stop even with direct project registration. The tested `--print --resume` also skipped startup. A supervisor using print mode must handle the missing events itself. `sessionEnd` is a session boundary and cannot stand in for per-turn Stop. The managed Cursor installer does not register portable hooks.

## Contract

```ts
type HookEvent = "session.start" | "prompt.submit" | "turn.stop" | "tool.before" | "tool.after";

interface HookInput {
  version: 1;
  event: HookEvent;
  harness: string;
  cwd: string;
  sessionId?: string;
  reason?: string;
  prompt?: string;
  tool?: {
    name: string;
    id?: string;
    input?: unknown;
    output?: unknown;
    isError?: boolean;
  };
  stop?: { active: boolean };
}

interface HookResult {
  context?: string;
  continue?: boolean;
  deny?: string;
}
```

`session.start` means the adapter can supply context before the next agent prompt. Startup/resume/new-session distinctions are reported in `reason` only when available. OpenCode initializes lazily before the first model request and caches by session ID within the plugin instance; it does not treat plugin factory creation as a session.

Tool handlers execute at the native before/after boundary. Context is consumed by a later model request; returning pre-tool context does not cause the model to reconsider an already selected call before that call executes. Post-tool failure coverage differs by harness and is listed below. The tool error flag follows the native harness's interpretation; a tool may return a failed shell command's output without marking the tool invocation itself as an error. Inspect the native result when that distinction matters. Missing native identifiers and native metadata remain absent.

### Prompt submission

`prompt.submit` exposes the prompt text available at the native boundary. A handler can return context for the upcoming model request. The text may have been resolved or batched by the host. A prompt hook cannot replace user input. Native coverage varies. For example, Claude Code can fire `UserPromptSubmit` on turns it starts on its own.

| Harness | Native boundary |
| --- | --- |
| Claude Code, Codex, ZCode CLI | `UserPromptSubmit` exposes the prompt string and supports returning additional context (`deny` is unsupported on these command-hook adapters). |
| Pi 1.9.0 | `input` sees raw non-extension input and supports `deny` (UI notify + `handled`); `context` is delivered via `before_agent_start` (or `steer`/`followUp` while streaming). Pi 1.1.0 refuses `prompt.submit` and `deny`. |
| OMP | `before_agent_start` prepares resolved text. `context` delivers one hint when that submission reaches the model. A queued batch joins user messages with two newlines. File contents, hidden companions and repeated preparations are excluded. |
| OpenCode | `chat.message` joins visible text parts with LF, excluding files, synthetic and ignored parts. `experimental.chat.messages.transform` adds a transient hint after the matching user message. The hint stays out of stored history and title requests. |
| Cursor Agent | Interactive CLI with direct registration uses `beforeSubmitPrompt` and returns `additional_context`. See [Cursor Agent](#cursor-agent). |
| Antigravity | `PreInvocation` on invocation zero supports context or `deny`. |

Only Pi 1.9.0 and Antigravity support prompt denial in these adapters. See the [OMP, OpenCode and Cursor verification](evidence/portable-prompt-hooks-20261216.md).

[Claude Code](https://code.claude.com/docs/en/hooks.md#userpromptsubmit) · [Codex](https://github.com/openai/codex/blob/979011409de0a60b52f179721948e65531d26144/codex-rs/hooks/src/events/user_prompt_submit.rs) · [ZCode](https://github.com/zai-org/ZCode/blob/aac4755666d09fdcd70272fcf063c077a639015f/apps/zcode-cli/packages/contracts/src/hooks/index.ts) · [Pi](https://github.com/earendil-works/pi/blob/abe508e1b89912adde45528136c3221eb69acdd7/packages/coding-agent/src/core/agent-session.ts#L1918-L2110) · [Oh My Pi](https://github.com/can1357/oh-my-pi/blob/v18.8.7/packages/coding-agent/src/session/agent-session.ts#L7635-L7680) · [OpenCode](https://github.com/anomalyco/opencode/blob/733b2c627e5aec39cb33cc22373bdce33053ef2c/packages/opencode/src/session/prompt.ts#L994-L1067)

The native loopback probe checks that the handler sees the exact prompt once and that the first model request includes the hook's context. Claude Code 2.1.246 and ZCode CLI 0.16.9 passed. The Codex 0.166.0 run used an isolated, untrusted hook definition. Codex sent the model request without invoking that hook, so trusted native delivery remains unverified. Pi 1.9.0 prompt context and deny delivery are verified against the real Pi runtime in `test/pi-1.9-real-runtime.test.ts` (`docs/evidence/pi-1.9.0-packages-and-hooks-20261210.json`). These probes use a local synthetic provider. [Probe source](../test/native-hook-probe-commands.py)

```sh
python3 test/native-hook-probe-commands.py claude-code --prompt-submit --worktree "$PWD" --evidence /path/to/evidence
unshare --net python3 test/native-hook-probe-commands.py zcode-cli --prompt-submit --worktree "$PWD" --evidence /path/to/evidence
```

### Stop is explicit

Returning `{}` runs the check and lets the turn settle. Feedback at stop must request continuation:

```js
const result = event.stop.active
  ? {}
  : { context: "Additional context for a final pass.", continue: true };
console.log(JSON.stringify(result));
```

The portable contract requires nonblank context and `continue: true` together at `turn.stop`. It rejects passive stop context, continuation without feedback, continuation from another event, and a repeated continuation when `stop.active` is already true. This limits the adapter to one feedback continuation per chain. A handler should return `{}` when no further work is needed.

`continue: false` means this handler does not request continuation; it does not veto another handler or native queued work. Input replacement, permission changes, and configured subagents are outside this result contract.

OpenCode supports an asynchronous stop check returning `{}`. Its idle notification cannot deliver stop feedback or hold the current turn open. Returning feedback/continuation there produces a diagnostic. It is not a synchronous completion gate, and process shutdown may interrupt asynchronous checks.

## Native map

`plugnz hooks targets` exposes supported configuration versions (`configVersions: [1, 2]`), the native event, baseline version, context/continuation capabilities, and delivery timing from the adapter registry.

| Harness baseline | `session.start` | `prompt.submit` | `tool.before` | `tool.after` | `turn.stop` |
| --- | --- | --- | --- | --- | --- |
| Claude Code 2.1.285 | `SessionStart` → additional context | `UserPromptSubmit` → additional context | `PreToolUse` → additional context | `PostToolUse`, `PostToolUseFailure` → additional context | `Stop` → block with feedback and continue |
| Codex 0.161.0 | `SessionStart` → developer context | `UserPromptSubmit` → additional context | `PreToolUse` → additional context | `PostToolUse` → additional context on success | `Stop` → block with feedback and continue |
| Cursor Agent 2026.12.15-99da7c2, [interactive registration](#cursor-agent) | `sessionStart` → additional context | `beforeSubmitPrompt` → additional context | unsupported | unsupported | `stop` → check only |
| Antigravity 1.1.10 | `SessionStart` → system message | `PreInvocation` → context or denial | `PreToolUse` → decision only | `PostToolUse` → observation only | `Stop` → continuation with feedback |
| OMP 18.8.7, 19.7.0 | `session_start` → context-only custom message | `before_agent_start` + `context` → first request | `tool_call` → native additional context after the batch | `tool_result` → native additional context after the batch | `session_stop` → native continuation with context |
| Pi 1.9.0 | `session_start` → context-only custom message | `input` → `before_agent_start` custom message (or steer/followUp while streaming); `deny` → UI notify + `handled` | `tool_call` → queued custom message after the batch; `deny` → `{ block: true, reason }` | `tool_result` → appended text; original structured content preserved | `agent_before_settle` → message draft plus native continuation |
| OpenCode 1.19.0, 1.19.6 | `experimental.chat.system.transform` → per-session startup context | `chat.message` + `experimental.chat.messages.transform` → matching request | `tool.execute.before` → context delivered with the result or next request | `tool.execute.after` → append to built-in or MCP result on success | `session.idle` → asynchronous check only |
| ZCode CLI 0.16.9 | `SessionStart` → additional context | `UserPromptSubmit` → additional context | `PreToolUse` → context appended with tool results | `PostToolUse`, `PostToolUseFailure` → additional context | `Stop` → native continuation with context |

These are explicit implementation baselines, not a promise that every earlier/later version or desktop surface has identical behavior. Native hooks that are skipped by the harness cannot be manufactured by this layer. In Claude Code, `EndConversation` bypasses pre/post tool hooks. Hook propagation into subagents remains a native harness policy; this layer does not promise identical child-agent scope.

## Evidence and implementation

- Runtime and schema: `src/hooks.ts`.
- Compiler and public map: `src/hook-build.ts`, `src/hook-cli.ts`.
- Native translation: `src/hosts/*-hooks.ts`.
- Contract and generated-wrapper checks: `test/hooks.test.ts`, `test/hook-build.test.ts`, `test/command-hooks.test.ts`, `test/{omp,pi,opencode}-hooks.test.ts`.
- Version-2 admission, reporting, and native regression results: [effect requirement verification](hooks-requirements-verification.md).
- [Startup, prompt and passive Stop verification for OMP, OpenCode and Cursor](evidence/portable-prompt-hooks-20261216.md).
- Initial native runtime receipts and exact commands: [hooks verification](hooks-verification.md).
- Automatic installation and real Gemini runs in fresh Docker containers: [live verification](hooks-live-verification.md).
- Reproduction helpers and image recipes: [real-model cleanroom](../test/cleanroom/README.md).

Primary native contracts:

- [Claude Code hooks](https://code.claude.com/docs/en/hooks).
- [Codex released hook engine](https://github.com/openai/codex/tree/979011409de0a60b52f179721948e65531d26144/codex-rs/hooks) and [current plugin loader](https://github.com/openai/codex/blob/0c7362d121d1c7f69540262425fd4e2209fd8e8d/codex-rs/core-plugins/src/loader.rs).
- [OMP shared events](https://github.com/can1357/oh-my-pi/blob/f261ed9faf16b61880b544f599876bface4ded0d/packages/coding-agent/src/extensibility/shared-events.ts).
- [Pi v1.1.0 extension types](https://github.com/earendil-works/pi/blob/abe508e1b89912adde45528136c3221eb69acdd7/packages/coding-agent/src/core/extensions/types.ts) and [boundary consumer](https://github.com/earendil-works/pi/blob/abe508e1b89912adde45528136c3221eb69acdd7/packages/coding-agent/src/core/agent-session.ts).
- [OpenCode plugin API](https://github.com/anomalyco/opencode/blob/733b2c627e5aec39cb33cc22373bdce33053ef2c/packages/plugin/src/index.ts) and [tool dispatch](https://github.com/anomalyco/opencode/blob/733b2c627e5aec39cb33cc22373bdce33053ef2c/packages/opencode/src/session/tools.ts).
- [ZCode hook contracts](https://github.com/zai-org/ZCode/blob/aac4755666d09fdcd70272fcf063c077a639015f/apps/zcode-cli/packages/contracts/src/hooks/index.ts) and [stop consumer](https://github.com/zai-org/ZCode/blob/aac4755666d09fdcd70272fcf063c077a639015f/apps/zcode-cli/packages/core/src/runtime/methods/turn-stop.ts).
