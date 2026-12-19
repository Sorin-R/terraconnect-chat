# Terraconnect Chat

Free, open-source, self-hosted live chat for your website, with an AI assistant that answers from your own knowledge, collects quote requests, and hands chats to your team. Made by [Terra Connect LTD](https://terraconnect.co.uk).

![The chat on a website, with the AI assistant answering](docs/images/widget-chat.webp)

- **One line of code** on any website (WordPress, Shopify, Wix, Webflow, custom).
- **Your choice of AI**: OpenAI, Claude, DeepSeek, Qwen, GLM, Kimi, OpenRouter, Perplexity or any OpenAI-compatible API, with fallbacks and a monthly budget. Name the assistant and teach it from your sitemap, pages, files and Q&As.
- **Human handover** to a web inbox with real-time replies, and push notifications on the phone.
- **Forms in the chat**: the assistant collects a quote request and the visitor confirms it before it's sent to you (EmailJS or Terra Forms).
- **Analytics**: chats per day, AI-only vs. handed over, reply times, ratings, leads, topics and unanswered questions.
- **Your data stays on your server**, with nightly backups you can download.

**Documentation and install guide with screenshots:** [docs](https://sorin-r.github.io/terra-chat/) (also in [INSTALL.md](INSTALL.md)). On a fresh Ubuntu server it's three commands:

```bash
git clone https://github.com/Sorin-R/terra-chat.git /opt/terraconnect-chat
cd /opt/terraconnect-chat
sudo ./install.sh
```

Update later with `sudo ./update.sh`.

> **Phone app:** the Terraconnect Support app (iOS and Android) is in `apps/mobile` but is not in the App Store or Google Play yet. Until it is, use the web console, which works on phones too.

## Licence

Terraconnect Chat is free software under the [GNU Affero General Public License v3.0](LICENSE) (AGPL-3.0). You can use, change and self-host it, including for your business. If you change it and let people use it over a network, you must share your changed source code under the same licence. Contributions are welcome: read [CONTRIBUTING.md](CONTRIBUTING.md). To report a security problem privately, see [SECURITY.md](SECURITY.md).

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

## How it works

- **Server** (`apps/server`): Fastify REST API, Socket.IO for real-time chat, PostgreSQL 16 with pgvector, plain SQL migrations that run on start. AI providers are called through an OpenAI-compatible or Anthropic client with tool calling (knowledge search, handover, lead capture, forms). API keys are encrypted at rest with `ENCRYPTION_KEY`.
- **Widget** (`packages/widget`): one `widget.js` in a Shadow DOM, so the website's CSS can't break it. Streams AI replies, matches the site's light or dark mode, and only works on the domains you allow.
- **Console** (`apps/admin`): React app served at `/app` by Caddy, which also gets the HTTPS certificate.
- **Phone app** (`apps/mobile`): Expo (iOS and Android). If you build your own copy, replace `extra.eas.projectId`, `owner`, the bundle id and the package name in `apps/mobile/app.json` with your own Expo project's.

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
