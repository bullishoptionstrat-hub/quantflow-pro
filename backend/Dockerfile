# QuantFlow Pro backend — Fly.io image. Build context is backend/.
# Node 22 matches CI (.github/workflows/verify.yml).

FROM node:22-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json ./
COPY src ./src
RUN npm run build

FROM node:22-slim AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

FROM node:22-slim
ENV NODE_ENV=production
WORKDIR /app
COPY --from=deps --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/dist ./dist
COPY --chown=node:node package.json ./
# Non-root: the official image ships a `node` user.
USER node
EXPOSE 8080
# Exec form so SIGTERM reaches node and lifecycle.ts can drain pending writes.
CMD ["node", "dist/server.js"]
