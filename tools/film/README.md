# The demo film

A 1:45 film comparing Attaché with Hermes Agent. The 13,400 dots are the tokens each harness sends for one short question: 1,966 for Attaché and 11,434 for Hermes. Run `npm run demo` and `npm run morning`, then `bash tools/film/render.sh`. The result is `build/attache-demo.mp4`. Set `MUSIC=/path/song.wav` (and `MUSIC_START` in seconds) to replace the score. `tts.py <voice id> <model>` regenerates the narration with `ELEVENLABS_API_KEY`.

## What was measured

December 25, 2026, one 4-core Linux container. `hermes-agent` 0.19.0 from PyPI in its default setup, against the Attaché fixture. Both called the same local stand-in model (`bench/mock.mjs`), so these figures describe the harness and not a model.

| | Attaché | Hermes Agent |
| --- | --- | --- |
| Tokens in the first request (o200k_base) | 1,966, 11 tools | 11,434, 27 tools |
| Cold start to answer, median of 10 | 0.70 s | 2.25 s |
| Processor time, same runs | 0.97 s | 2.21 s |
| Own source lines | 76,065 | 643,096 |
| Peak memory, same runs | 140 MB | 114 MB |
| Installed size with dependencies | 168 MB | 140 MB |

Attaché uses more memory and disk here, so the film does not claim otherwise. Once both were running, turn times (roughly 14 ms and 21 ms) and the delay before a correction reached the model (tens of milliseconds for both) were too close to call. The interruption scene shows what a correction does, not a speed win. Refusal rates were not measured. The fixture exposes fewer tools than a connected installation, whose chat prompt and tools are capped at 23,000 bytes. Hermes reported 51,458 bytes from its `prompt-size` command.
