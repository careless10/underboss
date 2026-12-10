#!/usr/bin/env python3
"""
Answer a background session's computer-use access request ("Claude wants to use Unity": Deny / Allow for
this session) from the Voice app, as if Menawer pressed the keys in its terminal: `claude attach <id>` in a
hidden pseudo-terminal, check that this exact dialog is on screen, press the keys, let go.

Why a dialog and not a hook: `mcp__computer-use__request_access` opens Claude Code's own
`computer_use_approval` dialog (checked in 2.1.337). It never goes through the PermissionRequest hook that
brings normal prompts to the app, so the bridge finds it in the session's transcript
(server/app/services/computer_access.ts) and this script answers it.

The dialog (2.1.337): two rows, no numbers, typed letters ignored; "Deny, and tell Claude what to do
differently (esc)" is focused first, "Allow for this session (N apps)" below it. Esc denies; ↓ then Enter
allows. It ignores keys for a moment after it is drawn, so this waits before pressing anything.

After a key, Claude Code redraws only the characters that changed, so the focus can't be read from that
output. Attaching again draws the whole screen: Allow presses ↓, lets go, attaches again and presses Enter
only if that full screen shows "❯ Allow for this session".

  python3 -I bin/answer-computer-use.py <short id> <allow|deny|look|allow-dry>

`look` only reports whether the dialog is on screen; `allow-dry` moves to Allow and back to Deny without
choosing (for testing). Prints one JSON line: {"ok": true, "pressed": "allow"|"deny"|"none"} or
{"ok": false, "why": "no_dialog" | "focus_unclear" | "attach_failed" | "usage", "screen": "…"}.
It never presses anything unless the computer-use dialog's own words are on screen, and never Enter unless
Allow is the focused row. Whether the answer took is checked by the bridge (the request's result appears in
the transcript), not here.

Python, not Node: Node has no pseudo-terminal without the native node-pty module, and macOS `script`
refuses a non-terminal stdin ("tcgetattr/ioctl: Operation not supported on socket", checked 2026-12-05).
"""
from __future__ import annotations

import fcntl
import json
import os
import pty
import re
import select
import signal
import struct
import sys
import termios
import time

ANSI = re.compile(r'\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(\x07|\x1b\\)|\x1b[()][0-9A-B]|\x1b[=>]|[\x00-\x08\x0e-\x1f\x7f]')
# The computer-use dialog: its title, both rows, and the ❯ on one of them (attaching draws "❯", a cursor
# jump, then the row's words: stripped, "❯Allow for this session"). Checked 2026-12-05 on a live two-option
# question dialog (the same list component): a fresh attach shows the focused row, ↓/↑ pressed after the
# guard move it, and it stays focused across attaches. The words below are from the 2.1.337 binary.
TITLE = re.compile(r'Claude\s*wants\s*(to\s*use|these\s*permissions)', re.I)
DENY_ROW = re.compile(r'Deny,\s*and\s*tell\s*Claude\s*what\s*to\s*do\s*differently', re.I)
ALLOW_ROW = re.compile(r'Allow\s*for\s*this\s*session', re.I)
ALLOW_FOCUSED = re.compile(r'❯\s*Allow\s*for\s*this\s*session', re.I)
DENY_FOCUSED = re.compile(r'❯\s*Deny,\s*and\s*tell', re.I)
DOWN, UP, ENTER, ESC = b'\x1b[B', b'\x1b[A', b'\r', b'\x1b'
GUARD_S = 1.5  # the dialog refuses keys pressed right after it is drawn


def plain(b: bytes) -> str:
    return ANSI.sub('', b.decode('utf-8', 'replace'))


def has_dialog(s: str) -> bool:
    return bool(TITLE.search(s) and DENY_ROW.search(s) and ALLOW_ROW.search(s) and (DENY_FOCUSED.search(s) or ALLOW_FOCUSED.search(s)))


class Attached:
    """One `claude attach` in a hidden terminal: its output so far, keys, and letting go."""

    def __init__(self, sid: str):
        claude = os.environ.get('CLAUDE_BIN') or 'claude'
        self.pid, self.fd = pty.fork()
        if self.pid == 0:
            for k in ('CLAUDE_CODE_CHILD_SESSION', 'CLAUDECODE'):
                os.environ.pop(k, None)
            os.environ['TERM'] = 'xterm-256color'
            try:
                os.execvp(claude, [claude, 'attach', sid])
            finally:
                os._exit(127)
        # Tall enough for the dialog's list of apps and notes.
        fcntl.ioctl(self.fd, termios.TIOCSWINSZ, struct.pack('HHHH', 50, 140, 0, 0))
        self.out = bytearray()

    def pump(self, seconds: float, until=None) -> str:
        end = time.time() + seconds
        while time.time() < end:
            r, _, _ = select.select([self.fd], [], [], 0.2)
            if r:
                try:
                    chunk = os.read(self.fd, 65536)
                except OSError:
                    break
                if not chunk:
                    break
                self.out.extend(chunk)
                if until and until(plain(bytes(self.out))):
                    break
        return plain(bytes(self.out))

    def screen(self) -> str:
        """The whole screen, as attaching draws it."""
        self.pump(12, until=has_dialog)
        return self.pump(0.5)  # the rest of the screen

    def press(self, key: bytes, settle: float) -> None:
        os.write(self.fd, key)
        self.pump(settle)

    def let_go(self) -> None:
        try:
            os.kill(self.pid, signal.SIGHUP)  # the background session keeps running
            time.sleep(0.5)
            os.kill(self.pid, signal.SIGKILL)
        except OSError:
            pass
        try:
            os.close(self.fd)
        except OSError:
            pass


def done(obj) -> int:
    print(json.dumps(obj, ensure_ascii=False))
    return 0 if obj.get('ok') else 1


def main() -> int:
    if len(sys.argv) != 3 or sys.argv[2] not in ('allow', 'deny', 'look', 'allow-dry'):
        return done({'ok': False, 'why': 'usage'})
    sid, action = sys.argv[1], sys.argv[2]

    t = Attached(sid)
    screen = t.screen()
    if not screen.strip():
        t.let_go()
        return done({'ok': False, 'why': 'attach_failed'})
    if not has_dialog(screen):
        t.let_go()
        return done({'ok': False, 'why': 'no_dialog', 'screen': screen[-500:]})
    if action == 'look':
        t.let_go()
        return done({'ok': True, 'pressed': 'none', 'allow_focused': bool(ALLOW_FOCUSED.search(screen)), 'screen': screen[-900:]})
    t.pump(GUARD_S)
    if action == 'deny':
        t.press(ESC, 1.5)
        t.let_go()
        return done({'ok': True, 'pressed': 'deny'})

    for _ in range(2):
        if ALLOW_FOCUSED.search(screen):
            break
        t.press(DOWN, 1.0)
        t.let_go()
        t = Attached(sid)
        screen = t.screen()
        if not has_dialog(screen):
            t.let_go()  # answered at the Mac meanwhile
            return done({'ok': False, 'why': 'no_dialog', 'screen': screen[-500:]})
        t.pump(GUARD_S)
    if not ALLOW_FOCUSED.search(screen):
        # Nothing chosen: the dialog stays open at the Mac.
        t.let_go()
        return done({'ok': False, 'why': 'focus_unclear', 'screen': screen[-500:]})
    if action == 'allow-dry':
        t.press(UP, 1.0)
        t.let_go()
        t = Attached(sid)
        back = t.screen()
        t.let_go()
        return done({'ok': True, 'pressed': 'none', 'back_on_deny': bool(DENY_FOCUSED.search(back))})
    t.press(ENTER, 1.5)
    t.let_go()
    return done({'ok': True, 'pressed': 'allow'})


if __name__ == '__main__':
    sys.exit(main())
