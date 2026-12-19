# Changelog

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
