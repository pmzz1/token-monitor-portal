FROM node:22-alpine@sha256:4e5e4d771c83a7427bf92fa7706b43a3bb0e0374ff2583319a4af2e46e05e694

WORKDIR /app

# util-linux-misc / busybox flock is already built into Alpine (/usr/bin/flock)
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund && npm cache clean --force

COPY vendored ./vendored
COPY src ./src
COPY public ./public
COPY scripts ./scripts

RUN chown -R 1000:1000 /app

USER 1000:1000

ENV NODE_ENV=production
EXPOSE 17321

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:17322/portal/api/ready').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["sh", "-c", "PORTAL_FLOCK_HELD=1 exec flock -n /app/portal-data/.portal-instance.lock node src/server.js"]
