# Pi Substrate

Pi Substrate is a work-in-progress delegation runtime for Pi 1.12. It schedules batches across local and cloud models. Limits apply within one parent runtime, not across independent Pi processes.

The TypeScript runtime defaults to isolated workspaces. A batch captures current working files in a private Git repository, including eligible untracked files. Each worker gets a separate checkout without parent VCS metadata. Explicit `workspace: "shared"` skips the copy for cooperative read-only scouting. Neither mode is a security sandbox.

Start at the project root. Snapshot options accept a `stateDir` outside the project, exact prerequisite file paths in `include`, and paths or directory prefixes in `exclude`. Common secret filenames are omitted, but this is not secret detection. External symlinks and submodules are unsupported.

Changed runs retain a private repository under the platform state directory (`pi-substrate/`), including changes from failed workers. Inspect a result with `git --git-dir="$runDir/repository.git" show "$patchId"`. After reviewing **all** results in the batch, remove its run directory to discard it. The installable extension is planned.

## Integration

`await runtime.integrate(ids)` accepts completed changesets from one batch. Git merges them against the current parent files using the original baseline (`git merge-tree --write-tree --merge-base`, tested with Git 2.53). A conflict leaves the parent untouched. If any selected patch was already integrated, the entire request is a no-op; submit just the remaining IDs.

Publication edits working files, not the parent index or history. Review and test before committing. New Git files are untracked. Avoid editing affected paths during publication: Pi's file queues coordinate cooperating tools, not external writers. Multi-file publication is not atomic. On a `partial` result, inspect the parent and `backupPath` before making further changes. The batch is blocked from automatic retries.

## Development

Use Node.js 24 and run `npm ci`, `npm run check`, and `npm test`. The deterministic tests do not call a model.

`npm run smoke` runs two live tasks using `basalt/qwen4` and `openai-codex/gpt-6-luna` and checks the resulting Pi transcripts. It requires those models and the local codemode and Codex patch extensions.

On cancellation, Pi receives an abort request before shutdown. On Linux, WSL2 and macOS, forced shutdown targets the worker process group and uses `ps` to find direct child groups such as Pi's Bash tool. Already orphaned or independently daemonized processes may survive. Interrupted usage is best effort: `partial` covers recorded entries only; `unavailable` does not mean zero.
