FROM node:24.21.0-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY src ./src
RUN npm run build:gateway

FROM node:24.21.0-bookworm-slim
WORKDIR /app
ENV NODE_ENV=production
COPY --from=build --chown=node:node /app/dist/gateway.mjs ./gateway.mjs
RUN mkdir /state && chown node:node /state
USER node
EXPOSE 8080
CMD ["node", "gateway.mjs"]
