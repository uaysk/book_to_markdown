FROM node:22-slim AS builder
WORKDIR /app
ENV PRISMA_CLI_QUERY_ENGINE_TYPE=binary
ENV PRISMA_CLIENT_ENGINE_TYPE=binary
ENV PRISMA_GENERATE_SKIP_AUTOINSTALL=1
RUN apt-get update && apt-get install -y openssl && rm -rf /var/lib/apt/lists/*
RUN npm install -g npm@11.11.0

COPY package.json package-lock.json ./
COPY apps/api/package.json apps/api/package.json
COPY apps/worker/package.json apps/worker/package.json
COPY apps/web/package.json apps/web/package.json
COPY packages/database/package.json packages/database/package.json
COPY packages/shared/package.json packages/shared/package.json
COPY packages/ui/package.json packages/ui/package.json
RUN npm ci

COPY . .
RUN i=0; until [ "$i" -ge 5 ]; do npm run prisma:generate && break; i=$((i+1)); echo "retrying prisma generate ($i/5)"; sleep 2; done; [ "$i" -lt 5 ]
RUN i=0; until [ "$i" -ge 5 ]; do npm run build -w @book2md/api && break; i=$((i+1)); echo "retrying api build ($i/5)"; sleep 2; done; [ "$i" -lt 5 ]
RUN npm prune --omit=dev && rm -rf /app/node_modules/prisma /app/node_modules/.bin/prisma

FROM node:22-slim AS runner
WORKDIR /app
ENV NODE_ENV=production
ENV NODE_PATH=/app/node_modules:/app/apps/api/node_modules
RUN apt-get update && apt-get install -y openssl && rm -rf /var/lib/apt/lists/*

COPY --from=builder /app/package.json ./
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/apps/api/package.json ./apps/api/package.json
COPY --from=builder /app/apps/api/node_modules ./apps/api/node_modules
COPY --from=builder /app/apps/api/dist ./apps/api/dist
COPY --from=builder /app/packages/database ./packages/database
COPY --from=builder /app/packages/shared ./packages/shared
COPY --from=builder /app/prisma ./prisma

CMD ["node", "apps/api/dist/main.js"]
