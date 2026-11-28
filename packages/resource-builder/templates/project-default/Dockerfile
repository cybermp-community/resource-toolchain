# Builds the project, then hands its resources to the official server image.
FROM --platform=linux/amd64 node:22-slim AS builder

RUN corepack enable

WORKDIR /app

COPY . .
RUN __PACKAGE_MANAGER__ install
RUN __PACKAGE_MANAGER__ run build

FROM --platform=linux/amd64 ghcr.io/cyber-mp/server:latest

WORKDIR /cybermp

COPY --from=builder /app/resources /cybermp/resources
COPY server.toml /cybermp/server.toml
