---
name: pair
description: Sign a phone in to Underboss (a new phone, a reinstalled app, or the Underboss app signed out). Use for /underboss:pair, "show my Underboss code", "show the pairing QR", "pair my phone", "connect another phone to Underboss".
---

# Connect a phone to Underboss

Run with Bash:

```
sh "${CLAUDE_PLUGIN_ROOT}/scripts/voice.sh" page --open --pair
```

Then tell them: the Underboss page is open in the browser (http://127.0.0.1:4777/?pair=1) with a QR code and a 5-letter code. On the phone, open the Underboss app and tap **Scan QR code**, or type the 5 letters. The code works once and stays valid while that page is open. Never show or repeat the code in this chat.
