FROM docker.io/library/node:24-bookworm-slim@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8 AS core
WORKDIR /opt/attache
ENV NODE_ENV=production ATTACHE_HOME=/data ATTACHE_DEVICE_FILE=/data/device ATTACHE_URL=http://127.0.0.1:7437 ATTACHE_SESSIONS=/data/pi ATTACHE_DEMO_DIR=/data/examples
RUN apt-get update && apt-get install -y --no-install-recommends util-linux \
    && rm -rf /var/lib/apt/lists/*
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-fund --no-audit && npm cache clean --force && install -d -m 0700 -o node -g node /data
COPY src/ ./src/
COPY bin/fixture-api bin/attache-pi bin/attache-pi.ts bin/attache-input bin/attache-input.ts bin/attache-heartbeat ./bin/
COPY config/example.json config/guard.example.json config/observer.example.json ./config/
COPY config/assistant/profile.json config/assistant/manuals.json config/assistant/soul.md config/assistant/judgment.md ./config/assistant/
COPY config/assistant/studio/ ./config/assistant/studio/
COPY tools/init.ts tools/state.ts tools/doctor.ts tools/morning.ts tools/live-narration.ts tools/demo.ts ./tools/
COPY tools/handover.ts tools/site-example.ts tools/shadow.ts tools/replay.ts tools/guard.ts tools/ready.ts ./tools/
COPY tools/replay/ ./tools/replay/
COPY spec/contracts.ts ./spec/contracts.ts
# Restrictive checkout permissions must still allow the unprivileged runtime to read the image.
RUN chmod -R a+rX src bin config tools spec package.json package-lock.json
ENV PATH=/opt/attache/bin:$PATH
USER node
HEALTHCHECK --interval=10s --timeout=3s --retries=3 --start-period=5s CMD ["node","tools/ready.ts"]
CMD ["bin/fixture-api"]

FROM core AS studio
USER root
RUN apt-get update && apt-get install -y --no-install-recommends chromium ffmpeg fonts-liberation ca-certificates \
    && rm -rf /var/lib/apt/lists/*
ENV CHROMIUM_PATH=/usr/bin/chromium
USER node

FROM core AS runtime
