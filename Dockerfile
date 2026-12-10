FROM node:24-bookworm-slim AS build

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci

# Compile ahead of time so the runtime doesn't load Node's TypeScript
# stripper (~14MiB resident).
COPY tsconfig.json tsconfig.build.json *.ts ./
RUN npm run build

FROM node:24-bookworm-slim

WORKDIR /app

# Keep V8's heap limit well below the container's memory limit so it
# collects garbage before the container is OOM-killed, and limit glibc's
# malloc arenas so freed native memory doesn't inflate the resident size.
ENV NODE_ENV=production \
    STORED_SETTINGS_FILE=/data/settings.json \
    NODE_OPTIONS=--max-old-space-size=96 \
    MALLOC_ARENA_MAX=2

COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force \
    && install -d -o node -g node /data

COPY --from=build /app/dist/ ./
COPY public/ ./public/

USER node
EXPOSE 3000

CMD ["node", "server.js"]
