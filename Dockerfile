# Single public image: nginx serves games/ on :80, Node runs the lobby on loopback :8080.
FROM node:22-alpine AS lobby-deps
WORKDIR /app
COPY lobby/package.json lobby/package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

FROM nginx:1.30-alpine
RUN apk add --no-cache nodejs su-exec
WORKDIR /app/lobby
COPY --from=lobby-deps /app/node_modules ./node_modules
COPY lobby/server.mjs lobby/relay.mjs lobby/words.mjs ./
COPY lobby/public ./public
COPY games /usr/share/nginx/html
COPY version.txt /usr/share/nginx/html/version.txt
COPY games/nginx.conf /etc/nginx/conf.d/default.conf
COPY docker-entrypoint.sh /docker-entrypoint.sh

ENV NODE_ENV=production
EXPOSE 80
HEALTHCHECK --interval=30s --timeout=3s CMD node -e "fetch('http://127.0.0.1/lobby/healthz').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
ENTRYPOINT ["/bin/sh", "/docker-entrypoint.sh"]
