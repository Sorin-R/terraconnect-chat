#!/usr/bin/env bash
# Terraconnect Chat installer for a fresh Ubuntu or Debian server.
#
#   git clone https://github.com/Sorin-R/terraconnect-chat.git /opt/terraconnect-chat
#   cd /opt/terraconnect-chat && sudo ./install.sh
#
# Options (all optional; the script asks for anything missing):
#   --domain chat.example.com   the chat address (its DNS A record must point to this server)
#   --timezone Europe/London    time zone for the AI's date and the nightly backup
#   --yes                       don't ask questions; fail instead (for automation)
#   --skip-dns-check            install even if the domain doesn't point here yet
#
# Safe to run again: it never overwrites an existing .env, so secrets and data are kept.
set -Eeuo pipefail

REPO_URL="https://github.com/Sorin-R/terraconnect-chat.git"
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DOMAIN="" TZONE="" YES=0 SKIP_DNS=0

bold() { printf '\033[1m%s\033[0m\n' "$*"; }
ok()   { printf '  \033[32m✓\033[0m %s\n' "$*"; }
warn() { printf '  \033[33m!\033[0m %s\n' "$*"; }
die()  { printf '\n\033[31mStopped:\033[0m %s\n' "$*" >&2; exit 1; }
read_answer() { # -> REPLY; stops when nobody is there to answer (no terminal, or Ctrl+D)
  REPLY=""
  { : </dev/tty; } 2>/dev/null && read -r -p "  $1: " REPLY </dev/tty ||
    die "this question needs an answer: $1. Run ./install.sh in a terminal, or see --help for the options."
}
ask()  { # ask "Question" default -> REPLY
  if [[ $YES == 1 ]]; then REPLY="$2"; return; fi
  read_answer "$1${2:+ [$2]}"
  REPLY="${REPLY:-$2}"
}
confirm() { [[ $YES == 1 ]] && return 1; read_answer "$1 [y/N]"; [[ $REPLY =~ ^[Yy] ]]; }
valid_timezone() { [[ $1 =~ ^[A-Za-z0-9_+/-]+$ ]] && [[ ! -d /usr/share/zoneinfo || -f /usr/share/zoneinfo/$1 ]]; }

while [[ $# -gt 0 ]]; do
  case "$1" in
    --domain) DOMAIN="${2:-}"; shift 2 ;;
    --timezone) TZONE="${2:-}"; shift 2 ;;
    --yes|-y) YES=1; shift ;;
    --skip-dns-check) SKIP_DNS=1; shift ;;
    -h|--help) sed -n '2,14p' "$0"; exit 0 ;;
    *) die "Unknown option $1 (see --help)" ;;
  esac
done

trap 'die "line $LINENO failed. Nothing was deleted; fix the problem and run ./install.sh again."' ERR

echo
bold "Terraconnect Chat installer"
echo

# ---------------------------------------------------------------- 1. checks
bold "1/6 Checking this server"
[[ $EUID -eq 0 ]] || die "run it as root: sudo ./install.sh"
[[ -f "$DIR/docker-compose.yml" ]] || die "run it from the terraconnect-chat folder (git clone $REPO_URL first)."
cd "$DIR"

if [[ -r /etc/os-release ]]; then
  . /etc/os-release
  case "${ID:-}" in
    ubuntu|debian) ok "$PRETTY_NAME" ;;
    *) warn "$PRETTY_NAME is untested (Ubuntu 22.04/24.04 and Debian 12 are supported)." ;;
  esac
fi
mem_mb=$(awk '/MemTotal/ {print int($2/1024)}' /proc/meminfo)
if (( mem_mb < 1800 )); then
  warn "only ${mem_mb} MB RAM. 2 GB is the minimum; building may fail."
  confirm "Continue anyway?" || die "add more RAM (2 GB or more) and run again."
else ok "${mem_mb} MB RAM"; fi
disk_gb=$(df -Pk "$DIR" | awk 'NR==2 {print int($4/1048576)}')
if (( disk_gb < 8 )); then die "only ${disk_gb} GB free disk. At least 8 GB is needed."; else ok "${disk_gb} GB free disk"; fi

need_pkgs=()
for c in curl openssl git; do command -v "$c" >/dev/null || need_pkgs+=("$c"); done
command -v getent >/dev/null || need_pkgs+=(libc-bin)
if (( ${#need_pkgs[@]} )); then
  apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq "${need_pkgs[@]}" ca-certificates >/dev/null
  ok "installed ${need_pkgs[*]}"
fi

# ---------------------------------------------------------------- 2. docker
bold "2/6 Docker"
if ! command -v docker >/dev/null; then
  echo "  Installing Docker (official script from get.docker.com)..."
  curl -fsSL https://get.docker.com | sh >/dev/null
fi
systemctl enable --now docker >/dev/null 2>&1 || true
docker compose version >/dev/null 2>&1 || die "Docker Compose v2 is missing. Install the docker-compose-plugin package and run again."
ok "$(docker --version | cut -d, -f1), $(docker compose version --short 2>/dev/null || echo compose v2)"

# ---------------------------------------------------------------- 3. settings
bold "3/6 Settings"
if [[ -f .env ]]; then
  ok ".env already exists: keeping it (your secrets and data are safe)"
  # shellcheck disable=SC1091
  set -a; . ./.env; set +a
  DOMAIN="${CHAT_DOMAIN:-$DOMAIN}"
  [[ -n $DOMAIN && $DOMAIN != chat.example.com ]] || die ".env has no CHAT_DOMAIN. Edit .env and set it."
  FRESH=0
else
  while [[ -z $DOMAIN ]]; do
    ask "Chat address (a subdomain, e.g. chat.yourcompany.com)" ""
    DOMAIN="$REPLY"
    [[ $YES == 1 && -z $DOMAIN ]] && die "pass --domain chat.yourcompany.com"
  done
  FRESH=1
fi
DOMAIN="${DOMAIN#http://}"; DOMAIN="${DOMAIN#https://}"; DOMAIN="${DOMAIN%%/*}"; DOMAIN="${DOMAIN,,}"
[[ $DOMAIN =~ ^([a-z0-9-]+\.)+[a-z]{2,}$ ]] || die "\"$DOMAIN\" doesn't look like a domain name."
ok "address: https://$DOMAIN"

# Ports 80/443: another web server or proxy here means the simple install would break other sites.
uses_traefik=0
[[ -f .env ]] && grep -Eq '^COMPOSE_FILE=.*traefik' .env && uses_traefik=1
if [[ $uses_traefik == 0 ]]; then
  busy=$(ss -Hltnp 2>/dev/null | awk '$4 ~ /:(80|443)$/ {print $4" "$6}' || true)
  ours=$(docker ps --filter "label=com.docker.compose.project=${COMPOSE_PROJECT_NAME:-terraconnect-chat}" --filter "label=com.docker.compose.service=web" -q 2>/dev/null || true)
  if [[ -n $busy && -z $ours ]]; then
    echo "$busy" | sed 's/^/    /'
    die "ports 80/443 are already used by another program (a website, Nginx, Apache or Traefik).
  This installer won't touch it, so your other sites keep working.
  Either use a fresh server, or follow \"Server already running other websites\" in INSTALL.md."
  fi
  ok "ports 80 and 443 are free"
else
  ok "behind an existing Traefik (COMPOSE_FILE in .env)"
fi

# DNS must point here, or the HTTPS certificate can't be issued.
if [[ $SKIP_DNS == 0 ]]; then
  my_ip=$(curl -4 -fsS --max-time 8 https://api.ipify.org 2>/dev/null || curl -4 -fsS --max-time 8 https://ifconfig.me 2>/dev/null || true)
  dns_ip=$(getent ahostsv4 "$DOMAIN" 2>/dev/null | awk 'NR==1 {print $1}' || true)
  if [[ -z $dns_ip ]]; then
    warn "$DOMAIN has no DNS A record yet. Add one pointing to ${my_ip:-the IP address of this server} at your domain provider."
    confirm "Continue anyway (HTTPS will start working once DNS is set)?" || die "add the DNS record, wait a few minutes, then run ./install.sh again."
  elif [[ -n $my_ip && $dns_ip != "$my_ip" ]]; then
    warn "$DOMAIN points to $dns_ip, but this server is $my_ip."
    confirm "Continue anyway (e.g. you use Cloudflare proxy)?" || die "point $DOMAIN to $my_ip, then run ./install.sh again."
  else
    ok "DNS: $DOMAIN → $dns_ip"
  fi
fi

if [[ $FRESH == 1 ]]; then
  if [[ -z $TZONE ]]; then
    guess=$(timedatectl show -p Timezone --value 2>/dev/null || true)
    [[ -z $guess || $guess == Etc/UTC || $guess == UTC ]] && guess="Europe/London"
    ask "Time zone" "$guess"; TZONE="$REPLY"
  fi
  valid_timezone "$TZONE" || die "\"$TZONE\" isn't a time zone. Use a name like Europe/London or America/New_York."
  SETUP_CODE=$(openssl rand -hex 6)
  umask 077
  sed -e "s|^CHAT_DOMAIN=.*|CHAT_DOMAIN=$DOMAIN|" \
      -e "s|^TIMEZONE=.*|TIMEZONE=$TZONE|" \
      -e "s|^POSTGRES_PASSWORD=.*|POSTGRES_PASSWORD=$(openssl rand -hex 32)|" \
      -e "s|^JWT_SECRET=.*|JWT_SECRET=$(openssl rand -hex 48)|" \
      -e "s|^ENCRYPTION_KEY=.*|ENCRYPTION_KEY=$(openssl rand -hex 32)|" \
      -e "s|^SETUP_CODE=.*|SETUP_CODE=$SETUP_CODE|" \
      .env.example > .env
  chmod 600 .env
  umask 022
  ok "created .env with new random secrets (only root can read it)"
fi

# ---------------------------------------------------------------- 4. firewall
bold "4/6 Firewall"
if command -v ufw >/dev/null && [[ $(ufw status 2>/dev/null || true) == *"Status: active"* ]]; then
  ufw allow 80/tcp >/dev/null; ufw allow 443/tcp >/dev/null; ufw allow 443/udp >/dev/null
  ok "ufw: allowed 80 and 443"
else
  ok "ufw not active: nothing to change (make sure your provider's firewall allows 80 and 443)"
fi

# ---------------------------------------------------------------- 5. start
bold "5/6 Building and starting (first time takes 3 to 10 minutes)"
docker compose up -d --build --remove-orphans
ok "containers started"

echo -n "  Waiting for the chat server"
for i in $(seq 1 90); do
  if [[ $(docker compose exec -T server wget -qO- http://127.0.0.1:4000/health 2>/dev/null || true) == *'"ok":true'* ]]; then healthy=1; break; fi
  echo -n "."; sleep 2
done
echo
[[ ${healthy:-0} == 1 ]] || die "the server didn't start. See what went wrong with: docker compose logs server --tail 50"
ok "chat server is running"

echo -n "  Waiting for HTTPS on $DOMAIN"
for i in $(seq 1 45); do
  if curl -fsS --max-time 5 "https://$DOMAIN/health" >/dev/null 2>&1; then https_ok=1; break; fi
  echo -n "."; sleep 4
done
echo
if [[ ${https_ok:-0} == 1 ]]; then ok "https://$DOMAIN works"
else warn "HTTPS isn't answering yet. If DNS was just set, give it a few minutes. Logs: docker compose logs web --tail 50"; fi

# ---------------------------------------------------------------- 6. done
bold "6/6 Done"
code=$(grep -E '^SETUP_CODE=' .env | cut -d= -f2-)
cat <<EOF

  Open your chat console:   https://$DOMAIN/app
EOF
if [[ -n $code ]]; then cat <<EOF
  Setup code (first visit): $code

  The first account you create becomes the owner. The setup code stops anyone
  else from claiming your server before you do.
EOF
fi
cat <<EOF

  Next: add your website, paste the one-line code into it, add an AI key.
  Full guide: INSTALL.md

  Keep a copy of $DIR/.env somewhere safe (password manager).
  Update later with:  sudo ./update.sh

EOF
