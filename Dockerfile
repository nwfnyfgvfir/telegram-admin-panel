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
