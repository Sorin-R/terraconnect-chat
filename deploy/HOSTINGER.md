# Terra Connect's own server (chat.terraconnect.co.uk)

For everyone else, the install guide is [INSTALL.md](../INSTALL.md). This page only covers Terra Connect's Hostinger VPS, which also runs other sites behind an existing Traefik.

- Folder: `/opt/terraconnect-chat` (code copied in, not a git clone), compose project `terraconnect-chat`.
- Traefik routes `chat.terraconnect.co.uk` to the `web` container by labels (`docker-compose.traefik.yml`); the chat opens no ports of its own.
- `.env` holds `CHAT_DOMAIN`, the secrets and `TRAEFIK_NETWORK`, `TRAEFIK_ENTRYPOINT`, `TRAEFIK_CERTRESOLVER`. `ENCRYPTION_KEY` must never change. Keep a copy of `.env` off the server.
- Leave the other services on the server (Traefik and other sites) alone.

## Update

Back up first, then copy the new code in (keep `.env`) and rebuild:

```bash
cd /opt/terraconnect-chat
docker compose -p terraconnect-chat exec -T db pg_dump -U tc_chat -d tc_chat --format=custom > backups/pre-update-$(date +%Y%m%d-%H%M%S).dump
# copy the code (from a clone: git archive HEAD | ssh root@server "tar -x -C /opt/terraconnect-chat")
docker compose -p terraconnect-chat -f docker-compose.yml -f docker-compose.traefik.yml up -d --build
```

Database migrations run automatically when the server starts.

## Backups and restore

Same as [INSTALL.md section 9](../INSTALL.md#9-backups); add `-p terraconnect-chat` to each `docker compose` command.
Never run `docker compose down -v`: it deletes the database and the backups volume.
