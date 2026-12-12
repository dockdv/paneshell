# Build stage: installs everything, builds the server and the web UI, then
# drops the dev dependencies. Build tools are here only in case
# better-sqlite3 has no prebuilt binary for the platform.
FROM node:22-bookworm-slim AS build
RUN apt-get update \
 && apt-get install -y --no-install-recommends python3 make g++ \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package.json package-lock.json* ./
RUN npm install --no-audit --no-fund
COPY . .
RUN npm run build && npm prune --omit=dev

# Runtime stage: only what the server needs. openssl makes the self-signed
# HTTPS certificate used when no certificate files are given. ping tells
# whether a host is awake, in the wake window.
FROM node:22-bookworm-slim
RUN apt-get update \
 && apt-get install -y --no-install-recommends openssl iputils-ping \
 && rm -rf /var/lib/apt/lists/*
# The release version, shown next to the app's name.
ARG APP_VERSION=""
# The name the UI shows. Empty means app.title from config/settings.json.
ARG APP_TITLE=""
ENV NODE_ENV=production \
    DATA_DIR=/data \
    APP_VERSION=$APP_VERSION \
    APP_TITLE=$APP_TITLE
WORKDIR /app
COPY --from=build /app/package.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY --from=build /app/config ./config
RUN mkdir -p /data && chown node:node /data
USER node
VOLUME ["/data"]
CMD ["node", "dist/server/main.js"]
