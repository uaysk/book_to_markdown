FROM node:22-slim AS builder
WORKDIR /app
ARG NPM_VERSION=11.11.0
ENV PRISMA_CLI_QUERY_ENGINE_TYPE=binary
ENV PRISMA_CLIENT_ENGINE_TYPE=binary
ENV PRISMA_GENERATE_SKIP_AUTOINSTALL=1
RUN apt-get update && apt-get install -y --no-install-recommends openssl && rm -rf /var/lib/apt/lists/*
RUN set -eux; \
  tmp="$(mktemp -d)"; \
  i=0; \
  until [ "$i" -ge 3 ]; do \
    node -e "const fs=require('fs'); const https=require('https'); const out=process.argv[1]; const version=process.argv[2]; const url='https://registry.npmjs.org/npm/-/npm-'+version+'.tgz'; const file=fs.createWriteStream(out); https.get(url, (res) => { if (res.statusCode !== 200) { console.error('download failed', res.statusCode); process.exit(1); } res.pipe(file); file.on('finish', () => file.close()); }).on('error', (err) => { console.error(err); process.exit(1); });" "$tmp/npm.tgz" "$NPM_VERSION" && break; \
    i=$((i+1)); \
    echo "retrying npm tarball download ($i/3)"; \
    rm -f "$tmp/npm.tgz"; \
    sleep 2; \
  done; \
  [ "$i" -lt 3 ]; \
  tar -xzf "$tmp/npm.tgz" -C "$tmp"; \
  npm_root="$(npm root -g)"; \
  npm_bin_dir="$(dirname "$(command -v npm)")"; \
  rm -rf "${npm_root}/npm"; \
  mv "$tmp/package" "${npm_root}/npm"; \
  ln -sf "${npm_root}/npm/bin/npm-cli.js" "${npm_bin_dir}/npm"; \
  ln -sf "${npm_root}/npm/bin/npx-cli.js" "${npm_bin_dir}/npx"; \
  npm --version | grep -Fx "$NPM_VERSION"; \
  rm -rf "$tmp" /root/.npm

COPY package.json package-lock.json ./
COPY apps/api/package.json apps/api/package.json
COPY apps/worker/package.json apps/worker/package.json
COPY apps/web/package.json apps/web/package.json
COPY packages/database/package.json packages/database/package.json
COPY packages/shared/package.json packages/shared/package.json
COPY packages/ui/package.json packages/ui/package.json
RUN i=0; until [ "$i" -ge 3 ]; do npm ci && break; i=$((i+1)); echo "retrying npm ci ($i/3)"; npm cache clean --force; rm -rf /root/.npm/_cacache; sleep 2; done; [ "$i" -lt 3 ]

COPY . .
RUN i=0; until [ "$i" -ge 5 ]; do npm run prisma:generate && break; i=$((i+1)); echo "retrying prisma generate ($i/5)"; sleep 2; done; [ "$i" -lt 5 ]
RUN npm run build -w @book2md/shared
RUN i=0; until [ "$i" -ge 5 ]; do npm run build -w @book2md/api && break; i=$((i+1)); echo "retrying api build ($i/5)"; sleep 2; done; [ "$i" -lt 5 ]

FROM node:22-slim AS prod-deps
WORKDIR /app
ARG NPM_VERSION=11.11.0
ENV PRISMA_CLI_QUERY_ENGINE_TYPE=binary
ENV PRISMA_CLIENT_ENGINE_TYPE=binary
ENV PRISMA_GENERATE_SKIP_AUTOINSTALL=1
RUN apt-get update && apt-get install -y --no-install-recommends openssl && rm -rf /var/lib/apt/lists/*
RUN set -eux; \
  tmp="$(mktemp -d)"; \
  i=0; \
  until [ "$i" -ge 3 ]; do \
    node -e "const fs=require('fs'); const https=require('https'); const out=process.argv[1]; const version=process.argv[2]; const url='https://registry.npmjs.org/npm/-/npm-'+version+'.tgz'; const file=fs.createWriteStream(out); https.get(url, (res) => { if (res.statusCode !== 200) { console.error('download failed', res.statusCode); process.exit(1); } res.pipe(file); file.on('finish', () => file.close()); }).on('error', (err) => { console.error(err); process.exit(1); });" "$tmp/npm.tgz" "$NPM_VERSION" && break; \
    i=$((i+1)); \
    echo "retrying npm tarball download ($i/3)"; \
    rm -f "$tmp/npm.tgz"; \
    sleep 2; \
  done; \
  [ "$i" -lt 3 ]; \
  tar -xzf "$tmp/npm.tgz" -C "$tmp"; \
  npm_root="$(npm root -g)"; \
  npm_bin_dir="$(dirname "$(command -v npm)")"; \
  rm -rf "${npm_root}/npm"; \
  mv "$tmp/package" "${npm_root}/npm"; \
  ln -sf "${npm_root}/npm/bin/npm-cli.js" "${npm_bin_dir}/npm"; \
  ln -sf "${npm_root}/npm/bin/npx-cli.js" "${npm_bin_dir}/npx"; \
  npm --version | grep -Fx "$NPM_VERSION"; \
  rm -rf "$tmp" /root/.npm

COPY package.json package-lock.json ./
COPY apps/api/package.json apps/api/package.json
COPY apps/worker/package.json apps/worker/package.json
COPY apps/web/package.json apps/web/package.json
COPY packages/database/package.json packages/database/package.json
COPY packages/shared/package.json packages/shared/package.json
COPY packages/ui/package.json packages/ui/package.json
RUN i=0; until [ "$i" -ge 3 ]; do npm ci --omit=dev --workspace @book2md/api --workspace @book2md/database --workspace @book2md/shared --include-workspace-root=false \
  && break; i=$((i+1)); echo "retrying npm ci prod deps ($i/3)"; npm cache clean --force; rm -rf /root/.npm/_cacache; sleep 2; done; [ "$i" -lt 3 ] \
  && rm -rf /app/node_modules/prisma /app/node_modules/.bin /app/node_modules/typescript /app/node_modules/@types /root/.npm

FROM node:22-slim AS runner
WORKDIR /app
ENV NODE_ENV=production
ENV NODE_PATH=/app/node_modules:/app/apps/api/node_modules
RUN apt-get update && apt-get install -y --no-install-recommends openssl && rm -rf /var/lib/apt/lists/*

COPY --from=prod-deps /app/node_modules ./node_modules
COPY --from=builder /app/apps/api/package.json ./apps/api/package.json
COPY --from=builder /app/apps/api/node_modules ./apps/api/node_modules
COPY --from=builder /app/apps/api/dist ./apps/api/dist
COPY --from=builder /app/packages/database/package.json ./packages/database/package.json
COPY --from=builder /app/packages/database/dist ./packages/database/dist
COPY --from=builder /app/packages/shared/package.json ./packages/shared/package.json
COPY --from=builder /app/packages/shared/dist ./packages/shared/dist
COPY --from=builder /app/prisma ./prisma

CMD ["node", "apps/api/dist/main.js"]
