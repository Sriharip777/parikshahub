# One image for every Node component (services, workers, simulators, runner).
# Each compose service picks its own entrypoint, so every component still
# scales, restarts and gets killed on its own.
FROM node:22-alpine
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY . .
# Default: the single-container cloud platform (deploy/platform.ts).
# docker-compose overrides the command for every local service.
CMD ["node", "--import", "tsx", "deploy/platform.ts"]
