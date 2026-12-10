FROM ghcr.io/sagernet/sing-box:v1.14.8@sha256:7dc4b49550831228d5160ead9acdff7833e5bc3c5ed843723b2adfa6147f765c AS proxy-core
FROM ghcr.io/xtls/xray-core:26.10.31@sha256:ceabeac03a89d991d2a247361825c1d1d2e9c91cd5dc010f298c7dc0c2f325c9 AS xray-core

FROM condaforge/miniforge3:latest AS build

WORKDIR /app
COPY environment.yml requirements.txt ./
RUN conda create --yes --file environment.yml --channel conda-forge --override-channels \
    && conda clean --all --yes
COPY frontend/package.json frontend/package-lock.json ./frontend/
RUN conda run --no-capture-output -n telegram-admin-panel npm ci --prefix frontend
COPY frontend ./frontend
RUN conda run --no-capture-output -n telegram-admin-panel npm --prefix frontend run build

FROM condaforge/miniforge3:latest

ENV PYTHONUNBUFFERED=1 PLAYWRIGHT_BROWSERS_PATH=/opt/playwright
WORKDIR /app
COPY --from=build /opt/conda/envs/telegram-admin-panel /opt/conda/envs/telegram-admin-panel
COPY --from=proxy-core /usr/local/bin/sing-box /usr/local/bin/sing-box
COPY --from=xray-core /usr/local/bin/xray /usr/local/bin/xray
COPY --from=xray-core /usr/local/share/xray/ /usr/local/share/xray/
RUN apt-get update && apt-get install -y --no-install-recommends libatomic1 nftables util-linux \
    && conda run --no-capture-output -n telegram-admin-panel python -m playwright install --with-deps chromium \
    && rm -rf /var/lib/apt/lists/* \
    && groupadd -g 10001 workspace && useradd -u 10001 -g 10001 -m workspace \
    && install -d -o 10001 -g 10001 -m 0700 /data/panel /data/tdlib /data/browser /data/auth
COPY panel ./panel
COPY --from=build /app/frontend/dist ./frontend/dist
COPY deploy/start.sh /usr/local/bin/start-workspace
RUN chmod 0755 /usr/local/bin/start-workspace
ENTRYPOINT ["/usr/local/bin/start-workspace"]
