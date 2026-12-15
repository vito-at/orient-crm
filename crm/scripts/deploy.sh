#!/usr/bin/env bash
# Обновление CRM на сервере. Запускается из ~/orient-deploy.sh (после git pull) — его вызывает workflow CRM Deploy
# по SSH-ключу github_deploy, — или вручную из папки crm:
#   bash scripts/deploy.sh КОММИТ  — скачать готовый образ ghcr.io/vito-at/orient-crm:КОММИТ, собранный и проверенный
#                                    в GitHub (CRM CI). Сервер ничего не собирает: не тратит память и диск.
#                                    Пароль реестра (одноразовый токен GitHub Actions, действует, пока идёт обновление)
#                                    приходит на стандартный ввод и нигде на сервере не сохраняется.
#   bash scripts/deploy.sh         — без коммита: собрать образ на сервере, как раньше (запасной путь).
# Порядок: образ → копия базы (scripts/backup.sh --before-update) → перезапуск. Если образ не скачался или копия
# не получилась, CRM продолжает работать на старой версии.
set -euo pipefail
cd "$(dirname "$0")/.."
REPO_IMAGE=ghcr.io/vito-at/orient-crm
LOCAL_IMAGE=orient-crm   # имя образа app и worker в docker-compose.yml
SHA=${1:-}

if [ -n "$SHA" ]; then
  if ! printf '%s' "$SHA" | grep -Eq '^[0-9a-f]{40}$'; then
    echo "Неверный коммит: $SHA" >&2
    exit 2
  fi
  TOKEN=
  [ -t 0 ] || TOKEN=$(head -c 4096 | tr -d '\r\n')
  # вход в реестр — во временной папке, чтобы токен не остался в /root/.docker
  CFG=$(mktemp -d)
  trap 'rm -rf "$CFG"' EXIT
  [ -f ~/.docker/config.json ] && [ -z "$TOKEN" ] && cp ~/.docker/config.json "$CFG/"   # свой вход в ghcr.io, если есть
  if [ -n "$TOKEN" ]; then
    printf '%s' "$TOKEN" | DOCKER_CONFIG=$CFG docker login ghcr.io -u github-actions --password-stdin >/dev/null
  fi
  echo "Скачиваю образ $REPO_IMAGE:$SHA"
  DOCKER_CONFIG=$CFG docker pull -q "$REPO_IMAGE:$SHA"
  rm -rf "$CFG"
  bash scripts/backup.sh --before-update
  docker tag "$REPO_IMAGE:$SHA" "$LOCAL_IMAGE"
  docker image rm "$REPO_IMAGE:$SHA" >/dev/null   # сам образ остаётся под именем orient-crm
  # сайт проверки по QR собирается из своего репозитория, как и раньше (маленький, из кэша)
  docker compose --profile https build -q qr-code-app
  docker compose --profile https up -d --no-build
else
  bash scripts/backup.sh --before-update
  docker compose --profile https build
  docker compose --profile https up -d --no-build
fi

# образы, собранные на сервере до перехода на GitHub (до 12.2026), больше не нужны
docker image rm crm-app crm-worker >/dev/null 2>&1 || true
docker image prune -f >/dev/null
echo "CRM обновлена"
