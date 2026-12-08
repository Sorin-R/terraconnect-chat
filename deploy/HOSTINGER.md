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
