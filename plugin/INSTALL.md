# What installing Underboss does

Underboss lets the Underboss app on your phone talk to your own Claude Code sessions on this computer: you speak or
type on the phone, and the sessions here do the work. This page says, in plain words, everything the install does, so
you (or Claude, before running it) can check it first. The code is all in this repository.

## What it installs, and where

Everything goes in your own user folder. No admin password is asked for, and no system settings are changed.

1. **Node.js** into `~/.voice/node`, downloaded from nodejs.org and checked against nodejs.org's published checksums.
   Underboss's small server runs on it.
2. **cloudflared** (Cloudflare's tunnel program) into `~/.voice/bin`, downloaded from Cloudflare's own releases on
   GitHub.
3. **Claude Code's command-line tool**, only if this computer doesn't have it yet, from Anthropic (claude.ai). Underboss
   uses it to talk to your sessions.
4. **Underboss itself**: this repository's server code is copied into `~/.voice/bridge` and built there.
5. **A folder for your work**, `~/Underboss` (Mac), where new sessions you start from the phone are kept.
6. **Two background services for your user only**, so Underboss keeps running while you're signed in: on a Mac the
   LaunchAgents `app.voice.bridge` (the server) and `app.voice.tunnel` (the tunnel); on Windows a small starter for each in
   your Startup folder, plus a Task Scheduler task of yours to start them straight away.

The first install takes about 5 minutes. A local page, http://127.0.0.1:4777, then opens to connect your phone.

## What goes over the internet

- **The tunnel** gives this computer one address, `<your name>.underbossai.com`. It reaches only Underboss's own server
  on this computer, nothing else: no files, no other programs, no other ports.
- **Only your phone can use it.** It signs in once with a short code shown on the local page (scan or type it), and
  every request after that carries the phone's own key.
- **Your voice** goes through Underboss's voice service, paid from your Underboss credit, or straight to Google and
  OpenAI with your own keys if you set them.
- **Updates:** about every 12 hours it checks this repository for a new version and updates itself. Turn that off with
  `"autoUpdate": false` in `~/.voice/config.json`.

## How it works with Claude

- When a session asks permission for something (a command, a file change), the question can also show on your phone,
  and you answer there. If the phone doesn't answer in about 5 minutes, the question stays on the computer as usual.
- The phone talks to your sessions through one helper Claude session that Underboss starts and keeps running. It uses
  your Claude plan, like any session you start yourself.

## How to remove it

Type `/underboss:uninstall` in Claude Code. It stops and removes the background services, the tunnel and `~/.voice`.
Your `~/Underboss` folder and your Claude sessions stay. You can also uninstall the Underboss plugin in Claude's plugin
settings.

## Running it again

Running the install again is safe: it checks what is there, repairs or updates it, and keeps its settings and your
phone's connection.
