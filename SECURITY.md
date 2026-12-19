# Security

## Reporting a problem

Please don't open a public issue for a security problem. Use GitHub's **Report a vulnerability** button on the repository's **Security** tab, which reaches the maintainers privately.

Include what you found, how to reproduce it and the version (commit) you tested. We aim to reply within 5 working days and will tell you when a fix is released.

## Supported versions

Only the latest version on the `main` branch gets security fixes. Self-hosters update with `sudo ./update.sh`.

## How your data is protected

- Everything (chats, contacts, AI keys, backups) stays on your own server.
- AI provider and form keys are encrypted at rest with the `ENCRYPTION_KEY` in your `.env`.
- Passwords are hashed with bcrypt; sessions use short-lived access tokens and rotating refresh tokens.
- The widget only works on the domains you allow for each website.
