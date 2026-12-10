---
name: setup
description: Set up Underboss on this computer so the Underboss phone app can talk to this computer's Claude Code sessions. Use when someone says "set up underboss", "set up voice", "install voice", "connect my phone to voice", or runs /underboss:setup.
---

# Set up Underboss

Underboss lets the person talk to their Claude Code sessions from the Underboss app on their iPhone. Setting it up takes one command here, then a page in their browser where they paste their codes. Their invite code and keys never go through this chat.

1. Tell them in one line that you're setting Underboss up and the first time takes a few minutes. Then run this with Bash, with the Bash timeout set to 600000 ms, and wait for it to finish (it downloads Node.js and cloudflared into `~/.voice` and builds Underboss; no admin password is needed):

   ```
   sh "${CLAUDE_PLUGIN_ROOT}/scripts/voice.sh" install
   ```

2. It opens the Underboss page, http://127.0.0.1:4777, in their browser. In the Claude desktop app they can also open it in the Browser pane (Cmd+Shift+B). Tell them, in a few short lines:
   - **Invite code:** paste it on the page (it starts with `vbinv1.`).
   - **Gemini key:** the page links to aistudio.google.com/apikey; paste the key on the page.
   - **Phone:** the page then starts Underboss by itself and shows a QR code. They scan it with the iPhone's camera and tap **Open in Underboss** (the Underboss app comes from TestFlight).
   - When the phone has signed in, the page turns into Underboss's status page.

Rules:
- Never ask for the invite code or a key in this chat, and never read or repeat one. If they paste one here anyway, tell them to paste it on the page instead.
- If the command fails, show them its last lines and stop. Don't edit Underboss's files by hand.
- If it says Claude Code's command-line tool isn't signed in, the Underboss page has a **Sign in to Claude** button for that.
- Underboss runs on a Mac for now.
