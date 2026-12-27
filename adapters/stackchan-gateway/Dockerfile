FROM node:22-alpine

ENV NODE_ENV=production \
    STACKCHAN_HOST=0.0.0.0 \
    STACKCHAN_PORT=18790

WORKDIR /app

RUN apk add --no-cache ffmpeg

COPY package.json ./
COPY src ./src

RUN mkdir -p /data && chown -R node:node /app /data

USER node

EXPOSE 18790

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.STACKCHAN_PORT || process.env.PORT || 18790) + '/healthz').then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "src/index.mjs"]
