FROM node:22-slim AS builder
WORKDIR /app
ARG NPM_VERSION=11.11.0
ENV NEXT_TELEMETRY_DISABLED=1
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
RUN npm run build -w @book2md/shared
RUN i=0; until [ "$i" -ge 3 ]; do npm run build -w @book2md/web && break; i=$((i+1)); echo "retrying next build ($i/3)"; done; [ "$i" -lt 3 ]

FROM node:22-slim AS runner
WORKDIR /app
ENV NODE_ENV=production
ENV NEXT_TELEMETRY_DISABLED=1

COPY --from=builder /app/apps/web/.next/standalone ./
COPY --from=builder /app/apps/web/.next/static ./apps/web/.next/static
COPY --from=builder /app/apps/web/public ./apps/web/public
RUN rm -rf /app/node_modules/typescript /app/node_modules/@types

CMD ["node", "apps/web/server.js"]
