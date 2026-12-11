---
name: update
description: Update Underboss on this computer to the version that came with the newest plugin, keeping its settings and sign-ins. Use for /underboss:update or "update voice".
---

# Update Underboss

Run with Bash and wait (a few minutes). It fetches the newest Underboss from GitHub by itself; don't ask them to update anything first:

```
sh "${CLAUDE_PLUGIN_ROOT}/scripts/voice.sh" update
```

It copies and builds the new code, keeps the settings, codes and paired phones, and restarts Underboss. A call in progress on the phone drops for a few seconds. Tell them in one or two sentences how it went; if it failed, show the last lines.
