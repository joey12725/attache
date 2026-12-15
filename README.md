# Attaché

**Under active development.** Attaché is a TypeScript runtime for a personal assistant that can pick up an interrupted task, use tools and show what actually happened. The included sandbox works offline with fictional accounts, devices and conversations. Interfaces and stored data can change between commits.

## Try it in a minute

Use Node.js 24.3 or newer and npm. From the root of a fresh clone, run

```sh
npm ci --ignore-scripts
npm run try
```

Ask these two questions in the same session.

```text
Who’s coming to Open Studio?
How many tacos if I plan two per guest?
```

The first answer lists the guests and outstanding invitations. The second uses the confirmed head count, including plus-ones.

```text
For the confirmed guests, 10 tacos (5 × 2).
3 yes replies and 2 plus-ones.
```

Try `/morning` to open a briefing, `/work` to inspect outstanding work, `/help` for more examples and `/quit` to exit. The built-in provider is scripted. It exercises the runtime without sending your prompts anywhere and has a limited vocabulary.

## Three experiments

| Run | What to look for |
| --- | --- |
| `npm run demo` | Correct Saturday to Sunday while a job is running. The test simulates a lost acknowledgement and two restarts, then checks that one page was delivered. Open `runs/demo/sunday.html`. |
| `npm run morning` | Open `runs/demo/morning.html` or `morning-mobile.html`. Follow a source link, inspect the captions and compare the player with `morning.md` and `brief.json`. The artwork is generated locally. |
| `npm run replay` | Exercise the same services over a simulated week and check the resulting state. Try `npm run replay -- --daily` for a second scenario. |

Use `npm start` to return to the same sandbox between sessions. Each `npm run try` creates a new one. A real language provider is optional. With a signed-in Codex CLI, `npm run models` inspects the account catalog and `npm run chat` sends requests to Codex while keeping the sandbox integrations. Check [configuration and privacy](docs/configuration.md) first.

## What you can build with it

- **Conversations across devices.** The terminal, Discord, voice transports and an HTTP interface share the same turn handler. Corrections can supersede work that is already in flight.
- **Tools with explicit permissions.** Define the input, result, permitted audiences, deadline and side effects. Keep credentials inside the adapter. Inspect the receipt when an external write has an uncertain result.
- **Background work.** Persist queues, reminders and delivery state in SQLite. Run jobs against a controlled clock in tests. Adapters cover calendars, email, task boards, search and home automation.
- **Briefings.** Turn source records into a dated, linked report with a presenter, mobile player and text export. Bring your own artwork and optional narration.

The sandbox demonstrates the workflow. A real integration requires its own credentials, permissions and acceptance tests. The connected service and migration utilities are experimental. Keep them off public networks and away from production accounts until you have verified the effects and recovery behavior for your installation.

## Make a change

1. Read the [runtime walkthrough](docs/architecture.md).
2. Follow [add a tool](docs/writing-a-tool.md) or [connect an API](docs/writing-an-adapter.md). Both guides use runnable integration tests.
3. Run `npm run verify` for repository checks, sandbox scenarios, TypeScript and the full test suite. On Linux with rootless Podman, `npm run container-check` also builds and restarts a network-isolated fixture.

See [contributing](CONTRIBUTING.md) for test expectations and [security](SECURITY.md) for handling sensitive data.

## License

[MIT](LICENSE)
