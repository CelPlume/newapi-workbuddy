FROM node:24-slim
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund && npm cache clean --force
COPY server.mjs provider.mjs checkin.mjs ./
ENV HOST=0.0.0.0 PORT=8787 STATE_DIR=/state
USER node
EXPOSE 8787
HEALTHCHECK --interval=30s --timeout=5s CMD ["node","-e","fetch('http://127.0.0.1:8787/health').then(r=>process.exit(r.ok?0:1))"]
CMD ["node","server.mjs"]
