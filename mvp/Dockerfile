# Heron MVP (DEV) probes, run as an Azure Container App with its system-assigned identity.
FROM node:22-bookworm-slim

LABEL org.opencontainers.image.source="https://github.com/cc-titans/heron-transfert" \
      org.opencontainers.image.title="heron-mvp" \
      org.opencontainers.image.description="Heron MVP (DEV) probes for the Architecture Under Fire mission" \
      org.opencontainers.image.licenses="MIT"

# curl and jq for the player's shell (az containerapp exec). getent comes with libc-bin:
# the build fails if any of the three is missing.
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates curl jq \
 && rm -rf /var/lib/apt/lists/* \
 && getent hosts localhost > /dev/null \
 && curl --version > /dev/null \
 && jq --version > /dev/null

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY src ./src

# No ENV and no wrapper script: the shell must keep seeing IDENTITY_ENDPOINT and IDENTITY_HEADER
# as Container Apps injects them.
USER node
EXPOSE 8080
CMD ["node", "src/server.js"]
