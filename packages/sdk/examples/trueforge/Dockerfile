# Two saved TrueForge agents in Band
#
# Build context: repository root (pnpm workspace)
#
#   docker build -f packages/sdk/examples/trueforge/Dockerfile -t band-trueforge .

FROM node:22-slim

RUN corepack enable && corepack prepare pnpm@10.22.0 --activate

WORKDIR /app

COPY package.json pnpm-workspace.yaml pnpm-lock.yaml ./
COPY packages/sdk/package.json packages/sdk/
COPY plugins/openclaw/package.json plugins/openclaw/
COPY plugins/claude-code/package.json plugins/claude-code/
RUN pnpm install --frozen-lockfile --filter @band-ai/sdk

COPY packages/sdk/src ./packages/sdk/src
COPY packages/sdk/examples/trueforge ./packages/sdk/examples/trueforge

WORKDIR /app/packages/sdk
USER node
ENV NODE_ENV=production
EXPOSE 8788 8789

# The example imports the SDK's TypeScript source, so it runs through tsx, with node as the process signals reach.
CMD ["node", "--import", "tsx", "examples/trueforge/agents.ts"]
