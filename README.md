# Terraconnect Chat

Free, self-hosted live chat for your website, with an AI assistant that answers from your own knowledge and hands chats to your team. Made by Terra Connect LTD.

- **One line of code** on any website (WordPress, Shopify, Wix, custom).
- **Your choice of AI**: OpenAI, Claude, DeepSeek, Qwen, GLM, Kimi, OpenRouter, Perplexity or any OpenAI-compatible API. Name the assistant and teach it from your sitemap, pages and Q&As.
- **Human handover** to a web inbox and the **Terraconnect Support** phone app (iOS and Android) with push notifications.
- **Your data stays on your server**, with nightly backups you can download.

**Install it:** follow [INSTALL.md](INSTALL.md). On a fresh Ubuntu server it's three commands:

```bash
git clone https://github.com/Sorin-R/terraconnect-chat.git /opt/terraconnect-chat
cd /opt/terraconnect-chat
sudo ./install.sh
```

Update later with `sudo ./update.sh`.

---

The rest of this page is for developers.

## What is in this repo

| Path | What it is |
| --- | --- |
| `apps/server` | Chat backend: Fastify REST API, Socket.IO real-time chat, PostgreSQL |
| `apps/admin` | Admin console (React): inbox, websites, team. Served at `/app` |
| `packages/widget` | The website chat widget, built to one `widget.js` the server serves |
| `packages/shared` | Types, validation schemas and event names shared by every app |
| `apps/mobile` | Terraconnect Support phone app (Expo, iOS and Android) |
| `deploy/` | Caddy config and notes for the Terra Connect server |
| `install.sh`, `update.sh` | Self-hosting installer and updater (see INSTALL.md) |

## Status: phase 1 (foundations)

- Accounts with refresh-token rotation; roles owner, admin and agent.
- Workspaces, websites with site keys and allowed-domain checks, team management.
- Visitor sessions, conversations and messages; duplicate-safe sends (`clientId`).
- Real-time: new messages both ways, typing indicators, read receipts.
- With no AI provider configured, new chats go straight to the human queue.

## Status: phase 2 (widget and AI)

- Website widget: one script tag, Shadow DOM, streaming AI replies, read ticks, "Talk to a person", works on mobile.
- LLM providers: OpenAI, Claude, DeepSeek, Qwen, GLM, Kimi, OpenRouter, Perplexity and any OpenAI-compatible API. Keys are encrypted with `ENCRYPTION_KEY`. No default provider: AI stays off per site until configured.
- Fallback chain, monthly token budget, usage log, lead capture.
- Answering skill per website (Markdown, versioned) with handoff rules.
- Knowledge base: whole site from a sitemap, single pages, text and Q&A pairs; hybrid keyword + embedding search.
- Admin console: AI assistant page (providers, settings, skill, knowledge, test chat, leads and usage); inbox shows AI handoff summaries, take over and hand back.

## Run it locally

Needs Node 22, pnpm 10 and PostgreSQL 16 with the `vector` extension.

```bash
pnpm install
pnpm --filter @tc/shared build
cp apps/server/.env.example apps/server/.env   # then edit DATABASE_URL
pnpm dev:server                                # API on http://localhost:4000
pnpm dev:admin                                 # console on http://localhost:5173/app
```

The first account you register creates the workspace and becomes its owner. After that, sign-up is closed and people are added from the Team page.

## Tests

```bash
TEST_DATABASE_URL=postgres://postgres@localhost:5432/tc_test pnpm test
```

The tests wipe and rebuild that database, so never point them at real data.

## API at a glance

Agent API (Bearer access token): `/auth/*`, `/me`, `/workspaces/:id/members`, `/workspaces/:id/sites`, `/sites/:id`, `/workspaces/:id/conversations`, `/conversations/:id`, `/conversations/:id/messages`.

Widget API (public, checked against the site's allowed domains): `GET /widget/:siteKey/config`, `POST /widget/:siteKey/session`, `POST /widget/:siteKey/messages`.

Socket.IO namespaces: `/agent` (auth `{ token }`) and `/visitor` (auth `{ siteKey, token }`). Events are listed in `packages/shared/src/index.ts` (`EVENTS`).
