---
name: uninstall
description: Remove Underboss from this computer (stops its background services and deletes ~/.voice). Use for /underboss:uninstall or "remove voice". Asks first.
disable-model-invocation: true
---

# Remove Underboss

Ask them to confirm first, in one line: this stops Underboss, removes its background services and deletes `~/.voice` (its settings, keys and sign-ins); the phone app stops working with this computer. Only after they say yes, run with Bash:

```
sh "${CLAUDE_PLUGIN_ROOT}/scripts/voice.sh" uninstall
```

Then tell them that the plugin itself is removed under **/plugin** (in the desktop app: + › Plugins › Manage plugins).
