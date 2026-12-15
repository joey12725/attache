# Follow a request

Start with [the terminal](../src/main.ts) and the [fixture factory](../src/fixture/app.ts). The factory connects the same runtime to a simulated world and a scripted provider. It lets tests inspect both what the assistant said and what changed.

1. [Runtime](../src/core/runtime.ts) accepts a turn, checks its identity and tracks revisions. A correction can invalidate an earlier response while a worker is still running.
2. [Fast controls](../src/core/fast.ts) handle supported direct requests. Other turns can go through the [agent](../src/providers/agent.ts). A provider can propose a tool call.
3. [Registry](../src/tools/registry.ts) checks the call against a typed contract and permission scope. An adapter owns the transport, authentication and result parsing.
4. [Store](../src/core/store.ts) holds durable state. Read [the restart demo](../tools/demo.ts) to see a dropped acknowledgement and a correction exercised against persistent state.
5. [Report compiler](../src/reports/compiler.ts) turns source items into a briefing. [The renderer](../src/reports/show.ts) and [text export](../src/reports/output.ts) use that shared result.

## Where to start debugging

For a missing answer, check the current turn revision and the tool observation before changing the prompt. For a duplicate action, compare the destination state with the stored receipt. For a briefing discrepancy, compare the item in `brief.json` with its linked source before editing the renderer.

The [connected installation](../src/connected.ts) replaces the simulated services with configured adapters. Keep credentials on that side of the boundary.
