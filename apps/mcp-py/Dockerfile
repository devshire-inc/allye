FROM python:3.11-slim

WORKDIR /app

# Install system dependencies
RUN apt-get update && apt-get install -y --no-install-recommends \
    gcc \
    && rm -rf /var/lib/apt/lists/*

# Copy project files
COPY pyproject.toml .
COPY allye_mcp/ allye_mcp/

# Install Python dependencies
RUN pip install --no-cache-dir -e .

# Non-secret listener defaults. HTTP startup additionally requires the OAuth
# issuer, JWKS URL, public/internal resources, internal client credentials,
# private API URL, and allowed browser origins to be supplied at runtime.
ENV ALLYE_TRANSPORT_MODE=http
ENV ALLYE_HTTP_HOST=0.0.0.0
ENV ALLYE_HTTP_PORT=3000
ENV ALLYE_LOG_LEVEL=INFO
# No PAT is configured in the image. HTTP clients authenticate natively with
# OAuth; PAT authentication remains available only to an explicit STDIO side.

# Expose port
EXPOSE 3000

# Health check
HEALTHCHECK --interval=30s --timeout=10s --start-period=5s --retries=3 \
    CMD python -c "import urllib.request; urllib.request.urlopen('http://localhost:3000/health')" || exit 1

# Run the MCP server
CMD ["allye-mcp"]
