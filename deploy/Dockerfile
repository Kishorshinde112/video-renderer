FROM python:3.12-slim

WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends curl && rm -rf /var/lib/apt/lists/*
COPY pyproject.toml ./
RUN pip install --no-cache-dir fastapi uvicorn httpx pydantic pillow
COPY editor ./editor
COPY skills ./skills

RUN useradd -m -u 1000 editor && mkdir -p /app/data /app/logs && chown -R editor:editor /app
USER editor

ENV EDITOR_HOST=0.0.0.0
ENV EDITOR_PORT=8120
ENV EDITOR_DATA_DIR=/app/data
ENV EDITOR_LOGS_DIR=/app/logs
ENV SENSENOVA_ALLOW_LIVE_GPU_SWITCH=0
ENV SENSENOVA_ALLOW_CREATE_RUNTIME=0

EXPOSE 8120
HEALTHCHECK --interval=30s --timeout=5s --retries=3 CMD curl -sf http://127.0.0.1:8120/health || exit 1
CMD ["uvicorn", "editor.server:app", "--host", "0.0.0.0", "--port", "8120"]
