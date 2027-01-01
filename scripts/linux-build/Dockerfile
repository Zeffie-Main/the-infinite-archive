FROM ubuntu:22.04
ENV DEBIAN_FRONTEND=noninteractive
ARG NODE_VERSION=24.21.0
ARG PNPM_VERSION=11.19.0
RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates curl xz-utils git rsync python3 make g++ file \
    xvfb xauth x11-apps xdotool imagemagick dbus-x11 \
    libgtk-3-0 libnss3 libasound2 libxss1 libxtst6 libgbm1 libatk-bridge2.0-0 libatk1.0-0 libatspi2.0-0 \
    libdrm2 libxkbcommon0 libcups2 libfuse2 libxcomposite1 libxdamage1 libxrandr2 libxcursor1 libxi6 \
    libxfixes3 libxrender1 libxext6 libxshmfence1 libcairo2 libpango-1.0-0 libnspr4 libsecret-1-0 \
    fonts-dejavu-core \
    && rm -rf /var/lib/apt/lists/*
RUN curl -fsSLO https://nodejs.org/dist/v${NODE_VERSION}/node-v${NODE_VERSION}-linux-x64.tar.xz \
    && curl -fsSLO https://nodejs.org/dist/v${NODE_VERSION}/SHASUMS256.txt \
    && grep " node-v${NODE_VERSION}-linux-x64.tar.xz\$" SHASUMS256.txt | sha256sum -c - \
    && tar -xJf node-v${NODE_VERSION}-linux-x64.tar.xz -C /usr/local --strip-components=1 \
    && node -v \
    && rm node-v${NODE_VERSION}-linux-x64.tar.xz SHASUMS256.txt
RUN npm i -g pnpm@${PNPM_VERSION} && pnpm -v
ARG PLAYWRIGHT_VERSION=1.63.0
ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright
RUN npm i -g playwright@${PLAYWRIGHT_VERSION} \
    && playwright install --with-deps chromium \
    && rm -rf /var/lib/apt/lists/* \
    && chmod -R a+rX /ms-playwright
RUN useradd --create-home --uid 1000 --shell /bin/bash checker \
    && mkdir -p /data /readonly \
    && chown checker:checker /data
COPY build.sh /usr/local/bin/linux-build.sh
COPY installed-check.mjs /usr/local/bin/linux-installed-check.mjs
WORKDIR /work
