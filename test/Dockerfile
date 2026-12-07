# Test image: builds the fixture app with this package's output target and runs the generated
# hydrate server. Used by scripts/docker-loadtest.sh; build context is the repository root.
FROM node:24-alpine AS build
WORKDIR /repo
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts --no-audit --no-fund
# DIST_DIR selects the package version: dist for this checkout, test/.baseline/dist for 2.0.0
ARG DIST_DIR=dist
COPY ${DIST_DIR} ./dist
COPY test/fixture ./test/fixture
RUN cd test/fixture && npx stencil build && test -s dist/ssr-server/index.js

FROM node:24-alpine
WORKDIR /app
COPY --from=build /repo/test/fixture/dist/ssr-server/index.js ./
USER node
ENV PORT=8080
EXPOSE 8080
# busybox wget instead of a second node process: the probe runs inside the memory limit, too
HEALTHCHECK --interval=5s --timeout=2s --start-period=15s --retries=3 \
  CMD wget -qO- http://127.0.0.1:8080/healthz >/dev/null || exit 1
CMD ["node", "index.js"]
