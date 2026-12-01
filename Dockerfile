FROM oven/bun:1

WORKDIR /app

COPY package.json ./
# No external dependencies — nothing to install, but keep the step explicit.
RUN bun install

COPY server ./server
COPY public ./public

ENV NODE_ENV=production
# Render provides PORT at runtime; DATA_DIR should point at a persistent disk
# mount (e.g. /var/data) so the SQLite database survives deploys.
ENV DATA_DIR=/var/data

EXPOSE 3000
CMD ["bun", "run", "server/index.ts"]
