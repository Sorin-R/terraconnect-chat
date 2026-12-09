# Deploying to the Hostinger VPS

The website stays on Hostinger shared hosting. The chat runs on a Hostinger VPS at `chat.terraconnect.co.uk`.

## One-time setup

1. **VPS**: Ubuntu 24.04 with Docker (Hostinger offers a Docker template). 2 vCPU and 8 GB RAM is enough to start.
2. **DNS**: in Hostinger DNS for terraconnect.co.uk add an `A` record `chat` pointing to the VPS IP address.
3. **Firewall**: allow ports 22, 80 and 443 only.
4. **Code**: on the VPS,
   ```bash
   git clone https://github.com/Sorin-R/terraconnect-chat.git /opt/terraconnect-chat
   cd /opt/terraconnect-chat
   cp .env.example .env
   nano .env    # set POSTGRES_PASSWORD and JWT_SECRET (openssl rand -base64 48)
   docker compose up -d --build
   ```
5. Open `https://chat.terraconnect.co.uk`. Caddy gets the HTTPS certificate on its own. Register the first account: it becomes the owner of the Terra Connect LTD workspace.

## On a VPS that already runs Traefik

Sorin's VPS already has Traefik on ports 80 and 443 serving other sites. There, the chat opens no ports and Traefik routes `chat.terraconnect.co.uk` to it by labels:

1. Read the existing Traefik settings from another app: `docker inspect <app container> --format '{{json .Config.Labels}}'` and `docker inspect <app container> --format '{{json .NetworkSettings.Networks}}'`.
2. Put the network name, entrypoint and certresolver into `.env` (`TRAEFIK_NETWORK`, `TRAEFIK_ENTRYPOINT`, `TRAEFIK_CERTRESOLVER`).
3. Start with both files:
   ```bash
   docker compose -p terraconnect-chat -f docker-compose.yml -f docker-compose.traefik.yml up -d --build
   ```

Nothing else on the server is touched: own folder, own containers, own database.

## Updating

```bash
cd /opt/terraconnect-chat && git pull && docker compose up -d --build
```

Database migrations run automatically when the server starts.

## Backups

```bash
docker compose exec -T db pg_dump -U tc_chat tc_chat | gzip > /root/backups/chat-$(date +%F).sql.gz
```

Run it nightly from cron and copy the files off the VPS. Keep 14 days.

## Backups and restore

The server makes a full database backup every night after 02:00 London time (kept 14 days, plus any made with
"Back up now"). They live in the `backups` Docker volume and can be downloaded from the console under **Backups**
(owner only). Keep a downloaded copy off the VPS.

Restore (replaces ALL current data; take a fresh backup first):

```bash
cd /opt/terraconnect-chat
docker compose -p terraconnect-chat cp ./tc-chat-manual-YYYYMMDD-HHMMSS.dump db:/tmp/restore.dump
docker compose -p terraconnect-chat stop server
docker compose -p terraconnect-chat exec db pg_restore -U tc_chat -d tc_chat --clean --if-exists --no-owner /tmp/restore.dump
docker compose -p terraconnect-chat start server
```

The `.env` file (especially `ENCRYPTION_KEY`) must be the same one the backup was made with, or saved AI provider keys can't be decrypted.
