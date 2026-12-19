# Stage 1: Build React + TypeScript frontend
FROM docker.io/library/node:20-slim AS frontend-builder

WORKDIR /build/frontend
COPY frontend/package.json frontend/package-lock.json* ./
RUN if [ -f package-lock.json ]; then npm ci; else npm install; fi

COPY frontend/ ./
RUN npm run typecheck && npm run build

# Stage 2: Python 3.11 FastAPI runtime serving API + compiled SPA
FROM docker.io/library/python:3.11-slim AS runtime

ARG UID=1000
ARG GID=1000

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1 \
    DB_PATH=/data/ledger.db \
    DATA_DIR=/data

WORKDIR /app

# Create dedicated non-root user with deterministic UID/GID for rootless Podman keep-id
RUN groupadd -g "${GID}" tjhelete \
    && useradd -u "${UID}" -g "${GID}" --create-home --home-dir /home/tjhelete --shell /usr/sbin/nologin tjhelete \
    && mkdir -p /data/receipts /data/statements \
    && chown -R tjhelete:tjhelete /data /app

COPY pyproject.toml ./
RUN pip install --upgrade pip \
    && pip install "fastapi>=0.115.0,<1.0.0" "uvicorn[standard]>=0.32.0,<1.0.0" "pydantic>=2.9.0,<3.0.0" "python-multipart>=0.0.12,<1.0.0" "httpx>=0.27.0,<1.0.0" "python-dotenv>=1.0.0,<2.0.0" "pypdfium2>=4.30.0,<6.0.0" "pillow>=10.4.0,<12.0.0"

COPY migrations/ ./migrations/
COPY app/ ./app/
COPY --from=frontend-builder /build/frontend/dist ./frontend/dist

RUN chown -R tjhelete:tjhelete /app

USER tjhelete

VOLUME ["/data"]
EXPOSE 5001

CMD ["uvicorn", "app.main:app", "--host", "0.0.0.0", "--port", "5001", "--proxy-headers", "--forwarded-allow-ips=*"]
