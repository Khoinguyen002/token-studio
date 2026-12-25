FROM node:22-bookworm-slim
RUN npm install -g pnpm@10.6.3 && npm cache clean --force
ENV COREPACK_ENABLE_STRICT=0 \
    COREPACK_ENABLE_DOWNLOAD_PROMPT=0 \
    COREPACK_ENABLE_NETWORK=0 \
    NPM_CONFIG_UPDATE_NOTIFIER=false \
    CI=true
WORKDIR /workspace
