# Pi Substrate

Pi Substrate is a work-in-progress delegation runtime for Pi 1.12. It schedules batches across local and cloud models. Limits apply within one parent runtime, not across independent Pi processes.

Only cooperative shared-workspace scouting is currently available. It asks the child not to edit files; it does not sandbox tools. Isolated implementation, changeset integration, and the installable extension are planned.

## Development

Use Node.js 24 and run `npm ci`, `npm run check`, and `npm test`. The deterministic tests do not call a model.
