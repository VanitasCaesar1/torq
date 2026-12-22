# torq-sim, the image of a sim host: the gate and the slots run it (docs/designs/sim-host.md, "The image"). No Google
# file is in it: `docker compose run --rm sdk` downloads the emulator into a volume.
# The context is packages/torq-cli, after `bun run build` there:
#   docker build -f docker/sim/Dockerfile -t torq-sim .
# The exact Bun that CI tests, by digest, as packages/torq-server/Dockerfile. Bump them together.
FROM oven/bun:1.4.5-slim@sha256:b780593f3e10918cbdaec3d5a08d52224b9198069a65eb47812085c2ec007643 AS bun

# agent-device, at the version the gate's list of commands was made against, with the Node it needs. None of its
# install scripts runs.
FROM node:24-bookworm-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202 AS agent
WORKDIR /opt/agent-device
COPY docker/sim/agent-device/package.json docker/sim/agent-device/package-lock.json ./
RUN npm ci --ignore-scripts --omit=dev --no-audit --no-fund

# Ubuntu 24.04.
FROM ubuntu:24.04@sha256:541f4bc68ba6724c7bbf055e3f8e9fd1be134f690a5521a22e7904249ed82f09
# unzip is for the emulator's download, and the libraries are those the emulator needs that the base lacks. It loads
# some of them only once it draws, and ends without a word when one is missing.
RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates nftables util-linux unzip \
    libx11-6 libxext6 libxcb1 libxkbfile1 libxi6 libnss3 libpulse0 libdbus-1-3 libexpat1 libglib2.0-0t64 \
    libfontconfig1 libdrm2 \
  && rm -rf /var/lib/apt/lists/*
COPY --from=bun /usr/local/bin/bun /usr/local/bin/bun
COPY --from=agent /usr/local/bin/node /usr/local/bin/node
# Node's licence goes where Node goes, and the image shows that Debian's build of it starts on this base.
COPY --from=agent /usr/local/LICENSE /usr/local/share/doc/node/LICENSE
RUN node --version
COPY --from=agent /opt/agent-device /opt/agent-device

# The emulator runs as `emu`, the slot as `box`, and the compose file runs the gate as 2000. A new volume takes its
# owner from the folder here.
RUN useradd --uid 2001 --no-create-home --shell /usr/sbin/nologin emu \
  && useradd --uid 2002 --no-create-home --shell /usr/sbin/nologin box \
  && mkdir -p /gate /data/emu /data/box /data/share /sdk \
  && chown 2000:2000 /gate && chown 2001:2001 /data/emu && chown 2002:2002 /data/box /data/share \
  && chmod 700 /gate /data/emu /data/box && chmod 755 /data/share

WORKDIR /app
COPY dist/sim-host.js ./sim-host.js
COPY THIRD_PARTY_NOTICES.md ./THIRD_PARTY_NOTICES.md
COPY dist/scrcpy-server-v5.1 ./scrcpy-server-v5.1
# The live page.
COPY dist/sim-page/ ./sim-page/
# The local Torq server of a check.
COPY dist/server/bun.js ./server/bun.js
COPY dist/server/assets/ ./server/assets/
COPY dist/server/migrations/ ./server/migrations/
COPY --chmod=755 docker/sim/start.sh ./start.sh
COPY docker/sim/firewall.nft ./firewall.nft
RUN printf '#!/bin/sh\nexec bun /app/sim-host.js "$@"\n' >/usr/local/bin/torq-sim && chmod 755 /usr/local/bin/torq-sim
ENTRYPOINT ["/app/start.sh"]
