# Configuration and privacy

## Pick an execution mode

| Entry point | State | External traffic |
| --- | --- | --- |
| `npm run try` | Fresh directory under `.state/tours/` | No model or account calls |
| `npm start` | `.state/local/` | Same simulated services |
| `npm run chat` | `.state/codex/` | Prompts and selected context go to the signed-in Codex account |
| `npm run service` | Operator-supplied site | Can use real accounts and make changes |

Set `ATTACHE_HOME` to a private directory to relocate the terminal state. Use separate directories for different identities and execution modes. Only one terminal can own a given database at a time. Keep the directory mode at 0700 and credential files at 0600. Stop the process before moving or deleting its state.

## Change the assistant

Copy the sample profile outside Git. For example, in Bash run

```sh
umask 077
mkdir -p "$HOME/.config/attache/persona"
cp config/assistant/{profile.json,soul.md,judgment.md,manuals.json} "$HOME/.config/attache/persona/"
export ATTACHE_PERSONA_DIR="$HOME/.config/attache/persona"
```

Edit the display names, priorities and preferences in `profile.json`, then adjust the voice in `soul.md` and decision rules in `judgment.md`. A separate `chat.md` can add instructions for chat. Scripted responses may still use the sample data. The profile never grants a tool permission.

Set `ATTACHE_DEMO_DIR` to relocate generated reports. The sample in [placeholder-art.ts](../tools/placeholder-art.ts) documents the pose and expression files. Set `ATTACHE_STUDIO_ART` to use a different directory. The public sample has captions and no recorded voice. Video rendering needs Chromium and FFmpeg. Live narration needs a separately configured voice and can incur charges.

## Optional accounts

Use a signed-in Codex CLI for free-form chat. The runtime reads the account's model inventory. Leave `ATTACHE_CODEX_MODEL` unset to follow the account default. The connected lab can optionally load a separate router configuration from `ATTACHE_ROUTER_FILE`. That router can send context to an additional provider and incur charges.

Study the [site schema](../src/ops/site.ts) before using `ATTACHE_SITE_FILE`. Use [the lab example](../config/lab/site.example.json) only as a template. The lab and service have separate schemas. Start with a disposable account and one read permission. Check the result from the destination and exercise a failed request before enabling writes. Keep all real account mappings and secret files outside version control.
