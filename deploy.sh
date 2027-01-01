#!/usr/bin/env bash
# Update this checkout, rebuild the image from it and restart the viewer:
#   ./deploy.sh
# Needs .env with APP_PASSWORD and the `proxy` Docker network (see README).
set -euo pipefail

# A function, so bash has read the whole script before `git pull` can replace it.
deploy() {
  cd "$(dirname "${BASH_SOURCE[0]}")"

  echo "==> Pulling the latest code"
  git pull --ff-only

  # Stops here, before the build, when .env has no APP_PASSWORD.
  docker compose config --quiet

  echo "==> Building the image"
  docker compose build --pull

  echo "==> Starting the container"
  if ! docker compose up -d --wait --wait-timeout 90; then
    echo "==> The viewer did not become healthy. Last log lines:" >&2
    docker compose logs --tail 50 usdz-viewer >&2
    exit 1
  fi

  echo "==> Deployed $(git log -1 --format='%h %s')"
}

deploy
exit
