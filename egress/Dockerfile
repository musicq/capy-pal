# The computers' way out (DESIGN.md §6): a forward proxy to the public internet and nothing else (proxy.mjs), and the
# door from this host to the first computer for an assistant run outside compose (door.mjs). No secrets go in here.
FROM node:26-bookworm-slim
COPY proxy.mjs door.mjs /opt/egress/
USER node
ENV PORT=3128
EXPOSE 3128
CMD ["node", "/opt/egress/proxy.mjs"]
