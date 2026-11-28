# Image unique Kerno (bus, control, worker, site, migrations) : TypeScript exécuté par tsx, console
# compilée par esbuild et site vitrine construit à l'étape de build. Le service est choisi par
# KERNO_APP (bus, control, worker, site, migrate).
# SITE_STRICT=1 construit le site de production (indexable) et fait échouer l'image tant qu'une
# information légale manque (pnpm site:build --strict) ; sans lui, site de préproduction en noindex.
#   docker build -f docker/Dockerfile -t kerno .
#   docker run -e KERNO_APP=control kerno
FROM node:24-alpine AS deps
WORKDIR /app
RUN corepack enable
COPY package.json pnpm-lock.yaml ./
RUN pnpm install --frozen-lockfile

# Étape locale « deps », pas une image distante (Semgrep missing-image-version).
# nosemgrep
FROM deps AS build
ARG SITE_STRICT=""
COPY tsconfig.json ./
COPY packages ./packages
COPY apps ./apps
RUN pnpm run console:build && pnpm run site:build ${SITE_STRICT:+--strict} && pnpm prune --prod

FROM node:24-alpine AS runtime
ARG VERSION=dev
LABEL org.opencontainers.image.title="kerno" org.opencontainers.image.version="${VERSION}" \
      org.opencontainers.image.source="kerno" org.opencontainers.image.licenses="Proprietary"
WORKDIR /app
ENV NODE_ENV=production KERNO_VERSION=${VERSION} CONSOLE_DIR=/app/apps/console/dist \
    NODE_OPTIONS="--enable-source-maps --max-old-space-size=384"
COPY --from=build --chown=root:root /app/node_modules ./node_modules
COPY --from=build --chown=root:root /app/package.json /app/tsconfig.json ./
COPY --from=build --chown=root:root /app/packages ./packages
COPY --from=build --chown=root:root /app/apps ./apps
COPY --chown=root:root db ./db
COPY --chown=root:root docker/start.sh /usr/local/bin/kerno-start
# Utilisateur non root ; tsx écrit son cache dans /tmp.
USER 65532:65532
ENV TSX_TSCONFIG_PATH=/app/tsconfig.json HOME=/tmp
EXPOSE 8080 8081 8082
ENTRYPOINT ["/usr/local/bin/kerno-start"]
