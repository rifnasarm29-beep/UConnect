FROM node:22-alpine AS builder

WORKDIR /app

COPY package.json ./
RUN npm install --no-audit --no-fund

COPY . .
RUN npm run build

FROM node:22-alpine AS runner

WORKDIR /app

ENV NODE_ENV=production \
    PORT=3000 \
    SERVE_STATIC=true \
    AWS_ACCOUNT_ID=767274018938 \
    AWS_REGION=ap-south-1 \
    RDS_CLUSTER_ARN=arn:aws:rds:ap-south-1:767274018938:cluster:database-1 \
    RDS_CLUSTER_ID=database-1 \
    PGSSLMODE=require \
    PORTAL_DATA_DIR=/data/portal

COPY package.json ./
RUN npm install --omit=dev --no-audit --no-fund \
  && mkdir -p /data/portal \
  && chown -R node:node /app /data/portal

COPY --from=builder --chown=node:node /app/dist ./dist
COPY --from=builder --chown=node:node /app/server.ts ./server.ts
COPY --from=builder --chown=node:node /app/server ./server
COPY --from=builder --chown=node:node /app/src/lib/orderDocBuilder.ts ./src/lib/orderDocBuilder.ts
COPY --from=builder --chown=node:node /app/src/types.ts ./src/types.ts

USER node

EXPOSE 3000
VOLUME ["/data/portal"]

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 3000) + '/api/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "server.ts"]
