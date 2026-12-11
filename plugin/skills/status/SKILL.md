---
name: status
description: Check whether Underboss is working on this computer (the bridge, its address for the phone, Claude's helper, the phone sign-in) and open the Underboss status page. Use for /underboss:status, "is voice working", "voice isn't answering".
---

# Underboss status

Run with Bash:

```
sh "${CLAUDE_PLUGIN_ROOT}/scripts/voice.sh" status
```

Tell them in two or three plain sentences whether Underboss is working, and what isn't if something is off. Then open the status page:

```
sh "${CLAUDE_PLUGIN_ROOT}/scripts/voice.sh" page --open
```

It's http://127.0.0.1:4777 (in the desktop app also in the Browser pane, Cmd+Shift+B on a Mac). If Underboss isn't installed yet, offer `/underboss:setup`. If the bridge isn't answering, `sh "${CLAUDE_PLUGIN_ROOT}/scripts/voice.sh" start` starts it again. Don't edit Underboss's files by hand.
