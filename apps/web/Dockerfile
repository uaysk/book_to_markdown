FROM node:22-slim AS builder
WORKDIR /app
ENV NEXT_TELEMETRY_DISABLED=1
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
RUN i=0; until [ "$i" -ge 3 ]; do npm run build -w @book2md/web && break; i=$((i+1)); echo "retrying next build ($i/3)"; done; [ "$i" -lt 3 ]
RUN npm prune --omit=dev && rm -rf /app/node_modules/prisma /app/node_modules/.bin/prisma

FROM node:22-slim AS runner
WORKDIR /app
ENV NODE_ENV=production

COPY --from=builder /app/package.json ./
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/apps/web/.next ./apps/web/.next
COPY --from=builder /app/apps/web/public ./apps/web/public
COPY --from=builder /app/apps/web/next.config.ts ./apps/web/next.config.ts
COPY --from=builder /app/apps/web/package.json ./apps/web/package.json
COPY --from=builder /app/packages/ui ./packages/ui

WORKDIR /app
CMD ["npm", "run", "start", "-w", "@book2md/web"]
