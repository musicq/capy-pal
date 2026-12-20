# The assistant: the gateway, the agent and the scheduler in one process. Node runs the .ts files directly.
FROM node:26-bookworm-slim
WORKDIR /app
RUN npm install -g pnpm@12.18.0
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile --prod
COPY drizzle ./drizzle
COPY src ./src
RUN mkdir -p /data && chown node:node /data
USER node
ENV DATA_DIR=/data/pglite
CMD ["node", "src/main.ts"]
