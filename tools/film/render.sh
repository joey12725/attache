#!/usr/bin/env bash
# Build the film: python needs numpy, scipy, fonttools and brotli. Run `npm run demo && npm run morning` first.
set -euo pipefail
cd "$(dirname "$0")"; mkdir -p build
PY=${PYTHON:-python3}; F=6336
$PY fonts.py; $PY captions.py; node capture.mjs
# MUSIC=song.wav replaces the bundled score; edit "bpm" in timeline.json and the cue times to match it.
$PY audio.py
ffmpeg -y -v error -i build/mix_raw.wav -af "loudnorm=I=-15:TP=-1.5:LRA=9" -ar 48000 build/mix.wav
pids=(); for i in 0 1 2 3; do node film.mjs render build/seg$i.mp4 $((F*i/4)) $((F*(i+1)/4)) & pids+=($!); done
for p in "${pids[@]}"; do wait "$p"; done
printf "file seg%d.mp4\n" 0 1 2 3 > build/list.txt
ffmpeg -y -v error -f concat -i build/list.txt -i build/mix.wav -i build/captions.srt -map 0:v -map 1:a -map 2:s \
  -c:v libx264 -crf 19 -maxrate 14M -bufsize 28M -pix_fmt yuv420p -c:a aac -b:a 256k -c:s mov_text -t 105.6 -movflags +faststart build/attache-demo.mp4
