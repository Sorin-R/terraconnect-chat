# Install Terraconnect Chat on your own server

Terraconnect Chat is a free, self-hosted live chat for your website, with an AI assistant that answers from your own knowledge and hands over to a person when needed. Your team answers from a web console and from the Terraconnect Support phone app (iOS and Android).

**Your data stays with you.** Conversations, contacts, settings, AI keys and backups are stored only on your server. Nobody else, including Terra Connect, can see them.

Time needed: about 20 minutes.

---

## Contents

1. [What you need](#1-what-you-need)
2. [Point a subdomain to your server](#2-point-a-subdomain-to-your-server)
3. [Run the installer](#3-run-the-installer)
4. [Create your owner account](#4-create-your-owner-account)
5. [Add the chat to your website](#5-add-the-chat-to-your-website)
6. [Turn on the AI assistant](#6-turn-on-the-ai-assistant)
7. [Add your team](#7-add-your-team)
8. [Use the phone app](#8-use-the-phone-app)
9. [Backups](#9-backups)
10. [Updating](#10-updating)
11. [Keep it safe](#11-keep-it-safe)
12. [Server already running other websites](#12-server-already-running-other-websites)
13. [Troubleshooting](#13-troubleshooting)

---

## 1. What you need

| | |
| --- | --- |
| **A server (VPS)** | Ubuntu 24.04 or 22.04, or Debian 12. At least **2 GB RAM**, 2 CPU cores and 20 GB disk. Any provider works (Hostinger, Hetzner, DigitalOcean, OVH and others), from about £5 a month. Use a fresh server if you can. |
| **A domain you control** | You'll create a subdomain for the chat, such as `chat.yourcompany.com`. |
| **SSH access as root** | Your provider shows the IP address and root password or SSH key. |
| **An AI key (optional)** | From OpenAI, Anthropic (Claude), DeepSeek, Qwen, GLM, Kimi, OpenRouter or Perplexity. Without one, every chat goes to a person. |

The server must have ports **80** and **443** free. If it already hosts websites, read [section 12](#12-server-already-running-other-websites) first.

## 2. Point a subdomain to your server

At the company where you manage your domain's DNS, add one record:

| Type | Name | Value | TTL |
| --- | --- | --- | --- |
| `A` | `chat` | your server's IP address, e.g. `203.0.113.10` | default |

This makes `chat.yourcompany.com` point to your server. It usually works within minutes but can take up to an hour.
If you use Cloudflare, set the record to **DNS only** (grey cloud) during installation.

## 3. Run the installer

Connect to the server (on Windows use PowerShell or Windows Terminal, on Mac use Terminal):

```bash
ssh root@203.0.113.10
```

Then run these three commands:

```bash
git clone https://github.com/Sorin-R/terraconnect-chat.git /opt/terraconnect-chat
cd /opt/terraconnect-chat
sudo ./install.sh
```

(If `git` isn't found, run `apt update && apt install -y git` first.)

The installer asks for your chat address and time zone, then:

- checks the server (system, memory, disk, free ports) and that your subdomain points to it;
- installs Docker if it's missing;
- creates the settings file `.env` with new random passwords and keys;
- opens ports 80 and 443 in the firewall if `ufw` is on;
- builds and starts the chat, and gets a free HTTPS certificate from Let's Encrypt.

The first run takes 3 to 10 minutes. At the end you'll see:

```
  Open your chat console:   https://chat.yourcompany.com/app
  Setup code (first visit): 3f9a1c7e20b4
```

Copy the setup code. If you lose it, show it again with `grep SETUP_CODE /opt/terraconnect-chat/.env`.

The installer never deletes anything and is safe to run again.

## 4. Create your owner account

1. Open `https://chat.yourcompany.com/app`.
2. The welcome screen asks for your name, email, a password (at least 10 characters), your company name and the **setup code**.
3. Select **Create workspace**.

You can change your password later by selecting your name at the bottom of the menu.

This first account is the owner: it can manage everything, including backups. After it's created, sign-up closes. Everyone else is added from the **Team** page.

## 5. Add the chat to your website

1. In the console, open **Websites** and add your website: a name and its domain(s), e.g. `yourcompany.com, www.yourcompany.com`. The chat only works on the domains you list here.
2. Copy the **install code**. It's one line:

   ```html
   <script src="https://chat.yourcompany.com/widget.js" data-site="tc_xxxxxxxxxxxx" async></script>
   ```

3. Paste it into your website just before `</body>`, on every page:

   | Website type | Where to paste it |
   | --- | --- |
   | WordPress | A plugin such as "WPCode" or "Insert Headers and Footers", in the **footer** box. |
   | Shopify | Online Store > Themes > Edit code > `theme.liquid`, before `</body>`. |
   | Wix / Squarespace | Settings > Custom code (Wix) or Code injection (Squarespace), **footer**. |
   | Webflow | Project settings > Custom code > Footer code. |
   | Your own HTML or PHP | Your shared footer file, before `</body>`. |

4. Under **Chat appearance** on the same page, set the chat title, greeting, **AI assistant name** (e.g. "Ava" or "Max"; if left empty it's "Assistant"), colour, light or dark theme, and left or right position.

> **Website has a Content Security Policy?** If the chat doesn't appear and the browser console mentions "Content Security Policy", add `https://chat.yourcompany.com` to `script-src` and `connect-src`, and `wss://chat.yourcompany.com` to `connect-src`.

## 6. Turn on the AI assistant

The AI is off until you add a key. Open **AI assistant** in the console:

1. **Providers**: add your AI provider and paste its API key. Select **Test** to check it. Keys are stored encrypted on your server.
2. **AI settings**: choose the website, turn the AI on, and pick the model. Optionally choose an embedding model (e.g. OpenAI `text-embedding-3-small`) for smarter knowledge search, and set a monthly token budget.
3. **Knowledge**: teach it about your business. The fastest way is your **sitemap** (`https://yourcompany.com/sitemap.xml`), which reads your whole site. You can also add single pages, text, and question-and-answer pairs (opening hours, prices, policies).
4. **Skill**: the rules for how the assistant talks and when it hands a chat to a person. The default works well; edit it to add your tone, what not to promise, and when to call a human.
5. **Forms** (optional): let the assistant fill in a form with the visitor, such as a quote request. Select **Add a quote request form** for a ready-made one and change the questions to match yours. The assistant asks the questions in the chat, then shows the visitor a summary with **Send request** and **Edit** buttons. Nothing is sent until the visitor presses Send request. Requests are listed under Forms and you get a phone notification.
   - With **Terra Desk**, choose **Terra Forms (Terra Desk)**. In Terra Desk, create a form from the **Website chat** template, publish it as **Private website chat API** and create its key. Paste the form address and key, select **Load questions from Terra Forms**, check them and save. Requests arrive in Terra Desk marked [Chat] with a link to the conversation.
   - To receive them by email, choose **Email, through EmailJS** and enter your EmailJS service ID, template ID and public key (the same ones your website form uses, so the email looks the same). In EmailJS, under **Account > Security > API Settings**, choose **Hybrid** and keep **Require Private Key for server-side requests** ticked (not Server-side, which would block website forms that send from the visitor's browser). Then copy the **Private Key** from **Account > General** and paste it here. Select **Send a test email** to check it.
   - Chat requests are easy to spot: the subject starts with `[Chat]`, the form type says "(via chat)", and the message ends with a link to the conversation.
   - For a copy to the visitor, create a second EmailJS template whose **To Email** is `{{to_email}}` and enter its ID. The assistant then asks visitors whether they'd like a copy.
   - If an email fails, the request is kept and tried again for about an hour; you can also press **Send now**.
6. **Test chat**: try it before visitors do.

**Analytics** (in the console menu) shows chats per day, how many the AI handled alone, handovers and why, first reply times, missed chats, ratings, leads, busiest hours, top topics, and the questions the AI couldn't answer. After each chat ends, the AI reads it once to note its topic, intent, outcome, mood and buying readiness ("chat insights"). This uses a few hundred tokens per chat, and you can switch it off in **AI settings**. Mention in your website's privacy notice that chats may be analysed by your AI provider.

When the AI can't help or a visitor asks for a person, the chat moves to **Needs you** in the inbox and your team gets a notification.

## 7. Add your team

Open **Team** and add each person with their email and a role:

- **Owner**: everything, including backups.
- **Admin**: websites, AI and team.
- **Agent**: answers chats.

## 8. Use the phone app

> **Not in the stores yet.** The Terraconnect Support app isn't in the App Store or Google Play yet. Until it is, use the web console on your phone (it works in any mobile browser). The steps below apply once it's published.

1. Install **Terraconnect Support** from the App Store or Google Play.
2. On the sign-in screen, enter your **chat server** address, e.g. `chat.yourcompany.com` (without `/app`), then your email and password.
3. Allow notifications. You'll be alerted about new chats and handovers, and you can reply straight from the notification.
4. Optional: in **Settings**, turn on Face ID or fingerprint lock and choose which notifications you get.

Each person signs in with their own account. The app only talks to your server. Notification text (the chat's title and the start of the message) is delivered through Expo, Apple and Google's push services, like any app's notifications.

## 9. Backups

- The server makes a full backup **every night at 02:00** (your time zone) and keeps 14 days.
- Owners can open **Backups** in the console to **Back up now**, download or delete backups.
- **Download a backup regularly and keep it off the server** (your computer or cloud storage). A backup on a server that's lost is no backup.
- Also keep a copy of the settings file `/opt/terraconnect-chat/.env` in a password manager. A backup can't be fully restored without the `ENCRYPTION_KEY` in it (your saved AI keys would be unreadable).

**Restore** (replaces all current data, so download a fresh backup first):

```bash
cd /opt/terraconnect-chat
docker compose cp ./tc-chat-manual-YYYYMMDD-HHMMSS.dump db:/tmp/restore.dump
docker compose stop server
docker compose exec db pg_restore -U tc_chat -d tc_chat --clean --if-exists --no-owner /tmp/restore.dump
docker compose start server
```

## 10. Updating

```bash
cd /opt/terraconnect-chat
sudo ./update.sh
```

It saves a database backup to `/opt/terraconnect-chat/backups/` first (the last 5 are kept), downloads the new version, rebuilds and restarts. Chats pause for about a minute. Your data and settings are kept.

## 11. Keep it safe

- **Never delete Docker volumes.** `docker compose down` is fine, but `docker compose down -v` **deletes all chats and the backups stored on the server**.
- **Never change `ENCRYPTION_KEY`** in `.env` after you've saved an AI key.
- Keep the server updated: `apt update && apt upgrade -y` monthly.
- Allow only ports 22, 80 and 443 in your firewall. Prefer SSH keys to passwords.
- Use a strong, unique password for the owner account.

Useful commands (run in `/opt/terraconnect-chat`):

| Command | What it does |
| --- | --- |
| `docker compose ps` | Shows whether everything is running |
| `docker compose logs server --tail 100` | Latest chat server messages |
| `docker compose logs web --tail 100` | Latest web and HTTPS messages |
| `docker compose restart` | Restarts the chat |

## 12. Server already running other websites

The simple installer needs ports 80 and 443. If something else uses them (Nginx, Apache, Traefik, a control panel), the installer stops without changing anything, so your sites keep working. You have two options:

**Easiest:** use a separate small VPS for the chat.

**Behind an existing Traefik:** the chat can run without its own ports, with Traefik sending `chat.yourcompany.com` to it.

1. Clone the code as in step 3, then create the settings file: `cp .env.example .env && chmod 600 .env`.
2. Fill in `.env`: `CHAT_DOMAIN`, `TIMEZONE`, and new values for `POSTGRES_PASSWORD`, `JWT_SECRET`, `ENCRYPTION_KEY` (`openssl rand -hex 32` for each) and `SETUP_CODE` (`openssl rand -hex 6`).
3. Find your Traefik settings from a site it already serves:
   `docker inspect <container> --format '{{json .Config.Labels}}'` shows the entrypoint and certresolver names;
   `docker network ls` shows the network Traefik uses.
4. In `.env`, uncomment `COMPOSE_FILE=docker-compose.yml:docker-compose.traefik.yml` and set `TRAEFIK_NETWORK`, `TRAEFIK_ENTRYPOINT` and `TRAEFIK_CERTRESOLVER`.
5. Run `sudo ./install.sh`. It sees the Traefik setting and skips the port check.

With Nginx or Apache, use a separate VPS, or a reverse proxy rule to the chat's web container if you know how to set one up.

## 13. Troubleshooting

| Problem | What to do |
| --- | --- |
| Installer: "ports 80/443 are already used" | Another web server runs on this machine. See [section 12](#12-server-already-running-other-websites). |
| Installer: domain "has no DNS A record" or "points to" another IP | Check the `A` record from step 2. Wait a few minutes and run `sudo ./install.sh` again. |
| HTTPS doesn't work / certificate error | DNS must point to this server and ports 80 and 443 must be open in your provider's firewall too. Check `docker compose logs web --tail 50`. Let's Encrypt retries automatically. |
| "Wrong setup code" | Run `grep SETUP_CODE /opt/terraconnect-chat/.env` and use that code. |
| The chat bubble doesn't appear on the website | Check the site's domain is in **Allowed domains** (with and without `www`), the code is on the page, and see the Content Security Policy note in step 5. |
| The AI doesn't answer | **AI assistant > Providers > Test**, check the AI is on for that website, and check your provider account has credit. |
| Phone app: "isn't a Terraconnect Chat server" | Enter only the address, e.g. `chat.yourcompany.com`, without `/app` or `https://`. |
| No notifications on the phone | Allow notifications for the app in the phone's settings, then check **Settings** in the app. |
| Forgot a password | On the server run `cd /opt/terraconnect-chat && docker compose exec server node dist/cli/reset-password.js you@example.com`. It prints a new password; sign in and change it under your name. |
| Something else | `docker compose ps` and `docker compose logs --tail 100`, then open an issue on GitHub with the output (remove any secrets first). |
