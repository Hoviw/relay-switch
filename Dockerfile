FROM node:22-alpine
WORKDIR /app
COPY server.mjs store.mjs proxy.mjs ccswitch.mjs codex-control.mjs ./
COPY public ./public
RUN mkdir -p /app/data && chown node:node /app/data
USER node
EXPOSE 8787
CMD ["node", "server.mjs"]
