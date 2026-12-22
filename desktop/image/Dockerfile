# Dependency-only context: docker build --platform linux/amd64 desktop/image
# Resolved from the official Debian image on 2026-11-10.
FROM debian:bookworm-slim@sha256:311f7a192fd9a92b165a86b32fa3aae9005b11849bfb1db2d4fd784559ee464f
COPY install.sh /tmp/render-bots-install.sh
COPY render-cli.ts /opt/render-cli.ts
RUN bash /tmp/render-bots-install.sh && rm /tmp/render-bots-install.sh
# The Workflow uploads the current bridge and per-bot files at allocation time.
# No browser, relay, model credential, workspace, or app server is baked in.
CMD ["sleep", "infinity"]
