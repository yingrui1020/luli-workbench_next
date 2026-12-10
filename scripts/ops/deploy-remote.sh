#!/usr/bin/env bash
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
HOST="${LULI_DEPLOY_HOST:-}"
BARE_REPO="${LULI_DEPLOY_BARE:-luli-deploy.git}"
WORK_DIR="${LULI_DEPLOY_DIR:-luli-workbench-next}"
DATA_SERVICE="${LULI_DEPLOY_DATA_SERVICE:-luli-data.service}"
WORKBENCH_SERVICE="${LULI_DEPLOY_WORKBENCH_SERVICE:-luli-workbench.service}"
DATA_PORT="${LULI_DEPLOY_DATA_PORT:-55816}"
WORKBENCH_PORT="${LULI_DEPLOY_WORKBENCH_PORT:-55815}"

ALLOW_DIRTY=0
FORCE_PUSH=0
RESTART_ALL=0

for arg in "$@"; do
  case "$arg" in
    --allow-dirty) ALLOW_DIRTY=1 ;;
    --force) FORCE_PUSH=1 ;;
    --restart-all) RESTART_ALL=1 ;;
    -h|--help)
      echo "Usage: LULI_DEPLOY_HOST=<ssh-host> $0 [--allow-dirty] [--force] [--restart-all]"
      exit 0
      ;;
    *)
      echo "Unknown option: $arg" >&2
      exit 2
      ;;
  esac
done

if [[ -z "$HOST" ]]; then
  echo "Missing LULI_DEPLOY_HOST (SSH alias or user@host)" >&2
  exit 1
fi

cd "$REPO_ROOT"

if [[ "$ALLOW_DIRTY" -ne 1 ]] && [[ -n "$(git status --porcelain)" ]]; then
  echo "Working tree has uncommitted changes. Commit first or pass --allow-dirty to push HEAD." >&2
  exit 1
fi

LOCAL_HEAD="$(git rev-parse --short HEAD)"
echo "[1/4] Preparing bare deploy repository on ${HOST}..."
ssh -o BatchMode=yes "$HOST" "set -euo pipefail
  BARE_PATH=\"\$HOME/${BARE_REPO}\"
  WORK_PATH=\"\$HOME/${WORK_DIR}\"
  if [ ! -d \"\$BARE_PATH\" ]; then
    git init --bare \"\$BARE_PATH\" >/dev/null
  fi
  if [ -d \"\$WORK_PATH/.git\" ]; then
    if git -C \"\$WORK_PATH\" remote get-url deploy >/dev/null 2>&1; then
      git -C \"\$WORK_PATH\" remote set-url deploy \"\$BARE_PATH\"
    else
      git -C \"\$WORK_PATH\" remote add deploy \"\$BARE_PATH\"
    fi
  fi
"

echo "[2/4] Pushing commit ${LOCAL_HEAD} directly to ${HOST}:~/${BARE_REPO}..."
PUSH_ARGS=(push "ssh://${HOST}/~/${BARE_REPO}" "HEAD:refs/heads/main")
if [[ "$FORCE_PUSH" -eq 1 ]]; then
  PUSH_ARGS+=(--force)
fi
git "${PUSH_ARGS[@]}"

echo "[3/4] Checking out and restarting services on ${HOST}..."
ssh -o BatchMode=yes "$HOST" "set -euo pipefail
  export XDG_RUNTIME_DIR=\"/run/user/\$(id -u)\"
  BARE_PATH=\"\$HOME/${BARE_REPO}\"
  WORK_PATH=\"\$HOME/${WORK_DIR}\"
  PREV_COMMIT=''
  if [ -d \"\$WORK_PATH/.git\" ]; then
    PREV_COMMIT=\$(git -C \"\$WORK_PATH\" rev-parse HEAD)
    git -C \"\$WORK_PATH\" fetch deploy main --quiet
    git -C \"\$WORK_PATH\" reset --hard deploy/main --quiet
  else
    git clone \"\$BARE_PATH\" \"\$WORK_PATH\" --quiet
    git -C \"\$WORK_PATH\" remote rename origin deploy
  fi
  NEW_COMMIT=\$(git -C \"\$WORK_PATH\" rev-parse HEAD)
  echo \"Remote HEAD: \${PREV_COMMIT:0:7} -> \${NEW_COMMIT:0:7}\"

  rollback() {
    echo 'Deploy check failed! Rolling back to previous commit...' >&2
    if [ -n \"\$PREV_COMMIT\" ]; then
      git -C \"\$WORK_PATH\" reset --hard \"\$PREV_COMMIT\" --quiet
      systemctl --user restart \"${DATA_SERVICE}\" \"${WORKBENCH_SERVICE}\" || true
    fi
    exit 1
  }

  CHANGED_FILES=''
  if [ -n \"\$PREV_COMMIT\" ] && [ \"\$PREV_COMMIT\" != \"\$NEW_COMMIT\" ]; then
    CHANGED_FILES=\$(git -C \"\$WORK_PATH\" diff --name-only \"\$PREV_COMMIT\" \"\$NEW_COMMIT\")
  fi

  if echo \"\$CHANGED_FILES\" | grep -qx 'package-lock.json'; then
    echo 'package-lock.json changed; running npm ci...'
    (cd \"\$WORK_PATH\" && npm ci --no-audit --no-fund) || rollback
  fi

  (cd \"\$WORK_PATH\" && node scripts/checks/check-syntax.mjs) || rollback

  NEED_DATA_RESTART=${RESTART_ALL}
  if [ \"\$NEED_DATA_RESTART\" -ne 1 ]; then
    if echo \"\$CHANGED_FILES\" | grep -Eq '^(data-server\.mjs|package-lock\.json|src/(materials|people|runtime|shared)/|scripts/collectors/|public/(core|materials|people|styles)/)'; then
      NEED_DATA_RESTART=1
    fi
  fi

  if [ \"\$NEED_DATA_RESTART\" -eq 1 ]; then
    echo 'Restarting ${DATA_SERVICE}...'
    systemctl --user restart \"${DATA_SERVICE}\" || rollback
  fi
  echo 'Restarting ${WORKBENCH_SERVICE}...'
  systemctl --user restart \"${WORKBENCH_SERVICE}\" || rollback

  echo '[4/4] Verifying health endpoints...'
  OK=0
  for i in \$(seq 1 90); do
    if ! systemctl --user is-active --quiet \"${DATA_SERVICE}\" \
      || ! systemctl --user is-active --quiet \"${WORKBENCH_SERVICE}\"; then
      echo 'Service exited unexpectedly during startup!' >&2
      rollback
    fi
    if curl -fsS --max-time 2 \"http://127.0.0.1:${DATA_PORT}/health\" >/dev/null 2>&1 \
      && curl -fsS --max-time 2 \"http://127.0.0.1:${WORKBENCH_PORT}/api/health\" >/dev/null 2>&1; then
      OK=1
      break
    fi
    sleep 1
  done
  if [ \"\$OK\" -ne 1 ]; then
    rollback
  fi
  echo \"Deploy succeeded (\${NEW_COMMIT:0:7}).\"
"
