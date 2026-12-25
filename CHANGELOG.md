# Changelog

## 1.0.1 (25 December 2026)

A full audit of the code: bugs, security, error handling and tests. Update with `sudo ./update.sh`; settings and data stay as they are.

**Security**

- Behind another proxy (Traefik), every visitor shared one rate limit. Each visitor now has their own (`TRUSTED_PROXIES`).
- Changing a password, or removing someone from the team, now also ends their open live connections at once. A stolen sign-in token that is used again ends all sessions of that account.
- Addresses that the server opens for you (sitemaps, pages, forms, AI providers) can no longer reach private networks through redirects or changing DNS.
- The console is served with a Content Security Policy and can't be shown inside another website.
- Database backups are readable only by the chat server, and the password no longer appears in the process list.
- `ws` updated for a known denial-of-service problem.

**Chat window**

- A message is no longer lost when the first request fails, and a retry never arrives twice. If the live connection is down, messages go by a normal request.
- It reconnects by itself after the server restarts or the session runs out, and fetches what it missed.
- "Talk to a person" can be tried again when it fails. Half-written AI answers are cleared when another model takes over.

**AI**

- Newer reasoning models that refuse `temperature` or `max_tokens` work.
- Uploads and pages that were being read when the server restarted are finished afterwards.
- An empty answer or a crash hands the chat to a person instead of leaving the visitor waiting, and the AI stays quiet once a person has taken over.

**Console and phone app**

- Unsent replies are kept per chat, failed replies come back with the reason, and errors are shown instead of a page that never loads.
- Older messages can be loaded in the inbox. Signing in or out counts for all open tabs.
- Phone app (needs a new build): it starts without internet, signing out also stops notifications that were set up on an earlier day, chats catch up after a lost connection, and the app lock hides chats in the app switcher.

**Server and installer**

- Quote requests can't be sent twice by overlapping retries. The last owner of a team can't be removed by two people at once. Two servers starting together run the database changes once.
- `update.sh` no longer skips the backup in rare cases. `install.sh` stops with a clear message when it can't ask a question. Container logs are limited in size.
- Stricter TypeScript, a linter, and tests for the console, chat window and phone app. The whole suite went from 132 to 242 tests.

## 1.0.0 (19 December 2026)

First public release.

- **Website chat widget**: one line of code on any website. It matches the site's light or dark mode, shows answers as they are written, and only runs on the domains you allow.
- **AI assistant**: works with OpenAI, Anthropic (Claude), DeepSeek, Qwen, GLM, Kimi, OpenRouter, Perplexity or any OpenAI-compatible API, using your own key. You can add fallback models and set a monthly token budget. It answers from your knowledge (sitemap, pages, text, Q&As) and follows your rules for tone and handover.
- **Handover to people**: the team inbox updates live, and each handed-over chat comes with the AI's summary. Chats close by themselves when they go quiet.
- **Forms in the chat**: the assistant collects a quote request, and the visitor checks it before pressing Send request. Requests are delivered by EmailJS or Terra Forms (Terra Desk).
- **Analytics**: chats per day, chats the AI handled alone, handovers and their reasons, reply times, missed chats, ratings, leads, busiest hours, topics and unanswered questions. You can export them as CSV.
- **Team roles**: owner, admin and agent.
- **Backups**: a backup runs every night and is kept for 14 days. You can also back up now and download a backup.
- **Self-hosting**: a one-command installer for Ubuntu and Debian (Docker, automatic HTTPS) and `update.sh`, which backs up before it updates.
- **Phone app** (Expo, iOS and Android): included in `apps/mobile`, but not yet in the app stores.
