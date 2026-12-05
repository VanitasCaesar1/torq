# The Docker entry: one Bun process over SQLite and a folder (see docs/designs/dashboard.md, "Docker").
# The context is this folder, after `bun run build` here: `dist/bun.js` and `dist/console/` must exist.
FROM oven/bun:1.4-slim
WORKDIR /app
COPY dist/bun.js ./bun.js
COPY dist/console/ ./console/
COPY migrations/ ./migrations/
RUN mkdir -p /data && chown bun:bun /data
USER bun
ENV TORQ_DATA=/data PORT=8787
VOLUME /data
EXPOSE 8787
HEALTHCHECK CMD ["bun", "-e", "fetch('http://127.0.0.1:8787/v1/health').then(r => process.exit(r.ok ? 0 : 1))"]
CMD ["bun", "bun.js"]
