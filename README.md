# Pi Substrate

Run a batch of Pi agents on different models, then choose which edits to bring back. Implementation tasks get private copies of the same working files. Shared scouts skip the copy. Neither mode is a security sandbox.

## Try it

Use the Node.js distribution of **Pi 1.12.0**, **Node.js 24**, and **Git 2.40+** (`merge-tree --merge-base`). For jj projects, install jj (tested with 0.43). Start Pi at the project root on Linux, WSL2 or macOS.

```sh
# One session, without changing Pi settings
pi -e /absolute/path/to/pi-substrate

# Or install the local checkout for future sessions
pi install /absolute/path/to/pi-substrate
```

Pi supplies the dependencies. For evaluation, disable `pi-subagents-lite` in `pi config` to avoid competing delegation tools. No configuration is required. Try asking:

> Use agents_run to send two shared scouts to review error handling and test coverage respectively. Use basalt/qwen4 and openai-codex/gpt-6-luna. Summarize their findings.

Use models configured in your Pi installation. To uninstall, run `pi remove /absolute/path/to/pi-substrate`.

## Delegate and review

The six ordinary Pi tools also work in codemode (`return await api("agents")`). For example:

```js
const results = await tools.agents_run({ tasks: [
  { model: "basalt/qwen4", prompt: "Fix inventory preview validation." },
  { model: "openai-codex/gpt-6-luna", thinking: "low", prompt: "Fix progression persistence." }
] });
return results.map(({ id, status, output, changedFiles }) => ({ id, status, output, changedFiles }));
```

| Tool | Behavior |
|---|---|
| `agents_run({tasks, background?})` | Returns results in input order. `background: true` returns initial states and IDs without waiting. Tasks accept `prompt`, `model`, `thinking`, `label` and `workspace`. |
| `agents_wait({ids, mode?, timeoutMs?})` | Returns `{results, timedOut}`. Wait for `"all"` (default) or `"any"`. Timeout or interrupt stops the wait, not the agents. |
| `agents_message({id, text})` | Adds instructions before startup or steers an active session. Does not reopen a finished one. |
| `agents_cancel({ids})` | Cancels selected work and waits for teardown. |
| `agents_list({})` | Shows states, changed files and inspection paths. IDs are scoped to this live parent session. |
| `agents_integrate({ids})` | Applies completed changesets from **one batch**. Never stages or commits parent files. |

`completed` means execution finished, not that a fix is correct. Review the results, select agent IDs, integrate, then test and commit as usual. Git shows new files as untracked. If any selected patch was already integrated, the entire request is a no-op. Submit just the remaining IDs.

## Configuration

Optional user settings: `<agent-dir>/agents.json` (normally `~/.pi/agent/agents.json`). Example:

```json
{
  "defaultModel": "openai-codex/gpt-6-luna",
  "defaultThinking": "low",
  "concurrency": {
    "total": 4,
    "default": 2,
    "providers": { "basalt": 1 },
    "models": {}
  }
}
```

Task overrides win, then trusted project defaults, then user defaults. Without a model default, the current parent model is used. Pi supplies and clamps unset thinking levels. Use exact `provider/model` IDs, not routing aliases. Limits apply simultaneously within this parent runtime: four total and two per model by default. `models` overrides the per-model default, not the provider ceiling. Set the Basalt cap explicitly to serialize local work.

Trusted projects can set defaults and snapshot paths in `.pi/agents.json`:

```json
{
  "snapshot": {
    "include": ["generated/schema.json"],
    "exclude": ["fixtures/private", "local-notes.txt"]
  }
}
```

`include` adds exact prerequisite files, even if ignored. `exclude` takes file or directory paths, not globs. Only user settings can set concurrency or `snapshot.stateDir` (an absolute directory outside the project). Restart or reload Pi to pick up changes.

## Files, trust and cleanup

While agents are queued or running, Substrate shows a live activity widget. Use
`Ctrl+Shift+A` or `/agents` to inspect an agent, send a cooperative instruction,
or cancel that agent after confirmation. Instructions are delivered through Pi
steering and may wait until the child's current tool call finishes.

- **`isolated` (default):** captures working files, not HEAD, including eligible untracked files. Workers have no parent VCS metadata. Ignored dependencies are not copied automatically. Common secret filenames are excluded, but this is not secret detection. Untracked nested repositories are omitted from snapshots; their contents and metadata are never copied. Submodules and escaping symlinks are unsupported.
- **`shared`:** works in the actual project. The child is instructed not to write, but retains normal tool access. Use only for cooperative investigation.
- Children start native Pi RPC sessions with the parent's project trust decision. Their own cwd determines resource discovery. Relative package paths, ancestor instructions and parent-only CLI overrides may not carry over. Interactive permission requests fail rather than being approved automatically. Do not rely on this extension to isolate untrusted tasks.
- Interrupting a foreground run cancels its outstanding agents. Reloading or leaving the parent stops background jobs too. Workers have a 30-minute deadline. Forced termination targets the worker group and direct child groups such as Bash. Orphaned or daemonized processes can survive.
- Preflight conflicts leave the parent untouched. Avoid concurrent external edits during publication. Pi's mutation queues coordinate cooperating tools, but publication is **not atomic**. On `partial`, inspect the parent and `backupPath` before continuing. Affected batches block retries and discard.

Worker directories are removed after capture. Changed batches retain private Git objects, including failed edits, under `$XDG_STATE_HOME/pi-substrate` (default `~/.local/state/pi-substrate` on Linux or `~/Library/Application Support/pi-substrate` on macOS). Inspect with `git --git-dir="$runDir/repository.git" show "$patchId"`. Use `/agents-discard <agent-id>` after isolated work settles to delete **the entire batch**, including unapplied changes. After restart, review and remove individual run directories manually. Discard does not undo parent edits or delete Pi transcripts.

Persistent child sessions link to the parent file. Parent `agents.*` entries record delegation and integration; `subagent` usage entries are rollups keyed by task ID. Count the rollups **or** the original child entries, not both. Interrupted usage may be `partial` or `unavailable`, not necessarily zero. Ephemeral Pi sessions do not save transcripts; private changesets still persist.

## Development

Run `npm ci`, `npm run check`, and `npm test`. Tests use temporary repositories and scripted provider responses over loopback, without model inference. `npm run smoke` makes real calls to Qwen4 and Luna and expects codemode and the Codex patch extension.
