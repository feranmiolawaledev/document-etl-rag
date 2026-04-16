# ── Stage: Runtime ────────────────────────────────────────────────────────────
FROM python:3.11-slim

# Prevent .pyc files; force unbuffered stdout so Cloud Run logs appear instantly
ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1

WORKDIR /app

# System dependencies:
#   build-essential  → required to compile packages with C extensions (e.g. tiktoken, psycopg2)
#   libpq-dev        → PostgreSQL client headers required by psycopg2
#   libmagic1        → required by python-magic (used by llama-index file readers)
# Clean up apt cache in the same layer to keep the image lean.
RUN apt-get update \
    && apt-get install -y --no-install-recommends \
        build-essential \
        libpq-dev \
        libmagic1 \
    && rm -rf /var/lib/apt/lists/*

# Install Python dependencies first — separate layer for Docker cache efficiency.
# Rebuilding only triggers a full pip install when requirements.txt changes.
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt

# Copy application code after dependencies to preserve cache on code-only changes.
COPY . .

# Cloud Run injects PORT at runtime; default to 8080 for local docker run.
EXPOSE 8080

# Run as non-root for Cloud Run security best practices.
RUN adduser --disabled-password --gecos "" appuser
USER appuser

# Use shell form so Cloud Run's $PORT injection is evaluated at runtime.
CMD ["sh", "-c", "uvicorn main:app --host 0.0.0.0 --port ${PORT:-8080}"]
