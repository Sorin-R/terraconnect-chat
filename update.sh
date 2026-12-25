#!/usr/bin/env bash
# Updates Terraconnect Chat to the latest version, with a database backup first.
#
#   cd /opt/terraconnect-chat && sudo ./update.sh
#
# Your .env, messages, settings and backups are kept. Database changes run automatically on start.
set -Eeuo pipefail
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$DIR"

ok()  { printf '  \033[32m✓\033[0m %s\n' "$*"; }
die() { printf '\n\033[31mStopped:\033[0m %s\n' "$*" >&2; exit 1; }
trap 'die "line $LINENO failed. Your data was not changed; the old version may still be running (docker compose ps)."' ERR

[[ $EUID -eq 0 ]] || die "run it as root: sudo ./update.sh"
[[ -f .env ]] || die "no .env here. Run ./install.sh first."
[[ -d .git ]] || die "this folder isn't a git clone, so it can't update itself. See INSTALL.md, \"Updating\"."

printf '\n\033[1mUpdating Terraconnect Chat\033[0m\n'

# 1. Backup into ./backups on the host (outside Docker, so even "docker compose down -v" can't remove it).
mkdir -p backups && chmod 700 backups
file="backups/pre-update-$(date +%Y%m%d-%H%M%S).dump"
# Not "ps | grep -q": when grep stops reading early, pipefail would call that a failure and skip the backup.
running=$(docker compose ps --status running --services 2>/dev/null || true)
if grep -qx db <<<"$running"; then
  # Only root may read the backup. (Not for the whole script: the new code must stay readable for the image build.)
  (umask 077; docker compose exec -T db pg_dump -U tc_chat -d tc_chat --format=custom --no-owner --no-privileges > "$file")
  [[ -s $file ]] || die "the backup came out empty, so nothing was updated."
  ok "backup saved: $DIR/$file ($(du -h "$file" | cut -f1))"
  ls -1t backups/pre-update-*.dump 2>/dev/null | tail -n +6 | xargs -r rm -f   # keep the last 5
else
  ok "database not running: skipping the backup"
fi

# 2. Get the new version.
before=$(git rev-parse --short HEAD)
git pull --ff-only || die "git pull failed. If you changed files in this folder, undo them (git status) and run again."
after=$(git rev-parse --short HEAD)
if [[ $before == "$after" ]]; then ok "already on the latest version ($after); rebuilding anyway"; else ok "code updated $before → $after"; fi

# 3. Rebuild and restart.
docker compose up -d --build --remove-orphans
for _ in $(seq 1 90); do
  if [[ $(docker compose exec -T server wget -qO- http://127.0.0.1:4000/health 2>/dev/null || true) == *'"ok":true'* ]]; then healthy=1; break; fi
  sleep 2
done
[[ ${healthy:-0} == 1 ]] || die "the new version didn't start. Logs: docker compose logs server --tail 50. To go back: git checkout $before && docker compose up -d --build"
ok "running version $after"
docker image prune -f >/dev/null 2>&1 || true
echo
