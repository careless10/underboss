---
name: pair
description: Sign a phone in to Underboss (a new phone, a reinstalled app, or the Underboss app signed out). Use for /underboss:pair, "show my Underboss code", "show the pairing QR", "pair my phone", "connect another phone to Underboss".
---

# Connect a phone to Underboss

Run with Bash:

```
sh "${CLAUDE_PLUGIN_ROOT}/scripts/voice.sh" page --open
```

Then tell them: on the Underboss page (http://127.0.0.1:4777, or the desktop app's Browser pane, Cmd+Shift+B on a Mac) click **Connect another phone**, scan the QR code with the phone's camera and tap **Open in Underboss**. The code works once, for 10 minutes. Never show or repeat the code in this chat.
