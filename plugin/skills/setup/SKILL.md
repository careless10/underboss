---
name: setup
description: Set up Underboss on this computer so the Underboss phone app can talk to this computer's Claude Code sessions. Use when someone says "set up underboss", "set up voice", "install voice", "connect my phone to voice", or runs /underboss:setup (often with their invite code, like /underboss:setup K7P-4QX).
argument-hint: "[invite code, like K7P-4QX]"
---

# Set up Underboss

Underboss lets the person talk to their Claude Code sessions from the Underboss app on their phone. It runs on a Mac or a Windows PC. Setting it up takes one command here, then a page in their browser. Their keys never go through this chat.

The invite code they typed after the command, if any: `$ARGUMENTS`

1. **First, say plainly what it installs, before anything runs.** Nothing about it is hidden, and the person should hear all of it up front. This is the whole of it (`${CLAUDE_PLUGIN_ROOT}/INSTALL.md` says the same in more detail; read it, and the script `${CLAUDE_PLUGIN_ROOT}/scripts/voice.sh` and `voice.mjs` next to it if you want to check):
   - Node.js, cloudflared (Cloudflare's tunnel program) and, if missing, Claude Code's command-line tool, all inside `~/.voice` for their user only. No admin password, no system settings.
   - Two background services that start when they sign in and keep running: Underboss's small local server, and a tunnel that gives this computer one public address, `<their name>.underbossai.com`. The tunnel reaches only that server, and only their phone, after signing in with a code from the local setup page, can use it.
   - A helper Claude session that Underboss keeps running on their Claude plan, so the phone can talk to their sessions; permission questions from their sessions can also show on the phone.
   - Automatic updates from the public repository (github.com/careless10/underboss) about every 12 hours, which they can turn off.
   - Removing it all: `/underboss:uninstall`.

   Do these two things in one turn, in this order, and run no command before their answer (not even a check whether it's already installed: the installer handles that):

   a. **Write the list as a normal message**: five or six short lines, in their language, covering every point above. This always comes first. Without it, the question below asks them to agree to something they haven't been told.

   b. **Then ask with the AskUserQuestion tool**, so they click a button instead of typing: one question, "Install Underboss on this computer?" (header "Underboss"), with two options: "Yes, install it" (description: "Everything listed above. About 5 minutes.") and "Not now" (description: "Nothing is installed."). In their language too.

   Wait for the answer. If they pick "Not now", or write a question of their own, answer it and don't run anything.

2. When they say yes, tell them in one line that the first time takes a few minutes. Then run this with Bash, with the Bash timeout set to 600000 ms, and wait for it to finish (it downloads Node.js and cloudflared into `~/.voice` and builds Underboss; no admin password is needed, on a Mac or Windows). If they gave an invite code above (six letters and digits, like `K7P-4QX`), add `--code <that code>` at the end; otherwise leave it off:

   ```
   sh "${CLAUDE_PLUGIN_ROOT}/scripts/voice.sh" install
   ```

3. It opens the Underboss page, http://127.0.0.1:4777, in their browser. In the Claude desktop app they can also open it in the Browser pane (Cmd+Shift+B on a Mac). Tell them, in a few short lines:
   - **Invite code:** with `--code` the page fills it in and connects by itself; otherwise they type the code from their invite page (like `K7P-4QX`). Connecting gives this computer its own address, `<their name>.underbossai.com`.
   - **Gemini key:** usually not needed: when the Underboss server provides the voice, this step shows "Included" and the voice is billed to their Underboss voice credit (they see it on their invite page). Otherwise the page links to aistudio.google.com/apikey; paste the key on the page.
   - **Phone:** the page then starts Underboss by itself and shows a QR code. They scan it with the phone's camera and tap **Open in Underboss**, or scan it from the Underboss app's sign-in screen.
   - When the phone has signed in, the page turns into Underboss's status page.

Rules:
- **Buttons, not typing:** whenever you need an answer from them that has a few possible choices, use AskUserQuestion. If that tool isn't available here, or the call fails, ask in a normal message and take a typed answer. Only a clear yes from them, clicked or typed, starts the install; a card that was closed or not answered is not a yes.
- **Already set up?** Running the install again is how Underboss repairs and updates itself: it checks what's there, fixes or updates it, and keeps its settings and the phone's connection. If they say it's already here, tell them that, and ask "Repair and update Underboss?" instead ("Yes, go ahead" / "Not now"); there's no need to uninstall first. When it says Underboss is running, point them to the page, http://127.0.0.1:4777.
- What Underboss is, if they or you wonder: open source (github.com/careless10/underboss); `INSTALL.md` in the plugin says every step. Installed for their user only in `~/.voice` with no admin password; a local server plus a tunnel to their own `<name>.underbossai.com` address so their phone can reach their own sessions. `/underboss:uninstall` removes it.
- The short invite code is fine to see here. Never ask for a key in this chat, and never read or repeat one. If they paste one here anyway, tell them to paste it on the page instead.
- If the command fails, show them its last lines and stop. Don't edit Underboss's files by hand.
- If it says Claude Code's command-line tool isn't signed in, the Underboss page has a **Sign in to Claude** button for that.
- Underboss runs on a Mac or a Windows PC. On Windows it needs Git for Windows (Claude Code runs commands in its Git Bash): if `sh` isn't found (the command ran in PowerShell), tell them to install Git for Windows from https://git-scm.com/downloads/win, restart the Claude app, and run the setup again. Don't try to install it for them.
