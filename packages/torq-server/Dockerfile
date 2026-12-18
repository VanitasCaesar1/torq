# The Docker entry: one Bun process over SQLite and a folder (see docs/designs/dashboard.md, "Docker").
# The context is this folder, after `bun run build` here: `dist/bun.js` and `dist/console/` must exist.
# The exact Bun that CI tests (`bun-version` in the workflows), by digest, for amd64 and arm64. Bump both together.
FROM oven/bun:1.4.5-slim@sha256:b780593f3e10918cbdaec3d5a08d52224b9198069a65eb47812085c2ec007643
WORKDIR /app
COPY dist/bun.js ./bun.js
COPY dist/console/ ./console/
COPY migrations/ ./migrations/
RUN mkdir -p /data && chown bun:bun /data
USER bun
ENV TORQ_DATA=/data PORT=8787
VOLUME /data
EXPOSE 8787
HEALTHCHECK CMD ["bun", "-e", "fetch('http://127.0.0.1:' + (process.env.PORT || 8787) + '/v1/health').then(r => process.exit(r.ok ? 0 : 1))"]
CMD ["bun", "bun.js"]
