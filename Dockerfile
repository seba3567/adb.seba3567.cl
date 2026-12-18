FROM oven/bun:1.4-slim

RUN apt-get update \
	&& apt-get install -y --no-install-recommends adb ca-certificates \
	&& rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY package.json tsconfig.json biome.json ./
RUN bun install --production

COPY src ./src
COPY api.schema.json ./api.schema.json

RUN mkdir -p /app/public /app/var \
	&& chown -R bun:bun /app

USER bun

ENV ADB_HOST=0.0.0.0 \
	ADB_PORT=3002 \
	ADB_STATIC_DIR=/app/public \
	ADB_UPLOADS_DIR=/app/var/adb-uploads \
	ADB_CACHE_DIR=/app/var/cache

EXPOSE 3002

# ADB_ACCESS_TOKEN es obligatorio al escuchar en 0.0.0.0 (el daemon se
# niega a arrancar sin token salvo ADB_ALLOW_OPEN_CONTROL=1).
CMD ["bun", "run", "src/cli.ts"]
