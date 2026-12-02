#!/usr/bin/env bash
set -euo pipefail

echo "=== Kanboard Whiteboard Setup ==="
echo ""

# Check for docker
if ! command -v docker &>/dev/null; then
  echo "Error: docker is not installed." >&2
  exit 1
fi

# Prompt for brand name
read -rp "Brand name [Kanboard Whiteboard]: " BRAND_NAME
BRAND_NAME="${BRAND_NAME:-Kanboard Whiteboard}"

# Prompt for Kanboard API key
read -rp "Kanboard API key: " KANBOARD_KEY
if [ -z "$KANBOARD_KEY" ]; then
  echo "Error: Kanboard API key is required." >&2
  exit 1
fi

# Prompt for port
read -rp "Host port [3000]: " PORT
PORT="${PORT:-3000}"

# Generate .env
cat > .env <<EOF
BRAND_NAME=${BRAND_NAME}
KANBOARD_USER=jsonrpc
KANBOARD_KEY=${KANBOARD_KEY}
PORT=${PORT}
EOF

echo ""
echo "Configuration saved to .env (credentials are not printed)."
echo ""

# Build and start
echo "Starting containers..."
docker compose up -d --build

# Wait for ca-board to be healthy
echo "Waiting for ca-board to start..."
for i in $(seq 1 30); do
  if curl -sf "http://localhost:${PORT}/health" >/dev/null 2>&1; then
    echo "Kanboard Whiteboard is up!"
    break
  fi
  if [ "$i" -eq 30 ]; then
    echo "Warning: health check timed out after 30s. Check 'docker compose logs ca-board'."
  fi
  sleep 1
done

echo "Setup complete: open http://localhost:${PORT}/login and use your Kanboard username and password."
echo "For the default Kanboard Docker install, change the Kanboard admin password before exposing either service."
echo "Optional magic links can be generated later in the whiteboard Admin panel."
