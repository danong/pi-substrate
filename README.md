# Pi Substrate

Pi Substrate is a work-in-progress delegation runtime for Pi 1.12. It schedules batches across local and cloud models. Limits apply within one parent runtime, not across independent Pi processes.

Only cooperative shared-workspace scouting is currently available. It asks the child not to edit files; it does not sandbox tools. Isolated implementation, changeset integration, and the installable extension are planned.

## Development

Use Node.js 24 and run `npm ci`, `npm run check`, and `npm test`. The deterministic tests do not call a model.

`npm run smoke` runs two live tasks using `basalt/qwen4` and `openai-codex/gpt-6-luna` and checks the resulting Pi transcripts. It requires those models and the local codemode and Codex patch extensions.

On cancellation, Pi receives an abort request before shutdown. On Linux, WSL2 and macOS, forced shutdown targets the worker process group and uses `ps` to find direct child groups such as Pi's Bash tool. Already orphaned or independently daemonized processes may survive. Interrupted usage is best effort: `partial` covers recorded entries only; `unavailable` does not mean zero.
