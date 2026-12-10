#!/usr/bin/env python3
"""
Switch a running Claude Code background session's permission mode, as if Menawer pressed
Shift+Tab in its terminal: `claude attach <id>` in a hidden pseudo-terminal, press Shift+Tab until
its status bar shows the mode asked for, then let go. Same session, same id, nothing restarts.

Why not `claude --bg --resume <id> --permission-mode X`: since Claude Code 2.1.3xx a background
session keeps its own saved options, and passing flags starts a *copy* under a new id instead
(checked 2026-11-03; that is how fannan-orchestrator ended up running twice).

  python3 -I bin/set-session-mode.py <short id> <default|acceptEdits|plan|auto>

Prints one JSON line: {"ok": true, "mode": "<mode>", "from": "<mode it was in>"} or
{"ok": false, "why": "dialog" | "no_status" | "not_in_cycle" | "attach_failed" | "usage", "screen": "…"}.
It never presses anything over a permission prompt or question: those show as a dialog and it gives up.
The transcript records the new mode only with his next message, so the bridge remembers it until then.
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

DIALOG = re.compile(r'Do you want to|Would you like to|Esc to cancel|Enter to confirm|Enter to select|❯\s*1\.', re.I)
ANSI = re.compile(r'\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(\x07|\x1b\\)|\x1b[()][0-9A-B]|\x1b[=>]|[\x00-\x08\x0e-\x1f\x7f]')
# What its status bar says in each mode (Claude Code 2.1.317: "⏵⏵ auto mode on (shift+tab to cycle)").
LABELS = [
    ('default', re.compile(r'(manual|default) mode on', re.I)),
    ('acceptEdits', re.compile(r'accept edits on', re.I)),
    ('plan', re.compile(r'plan mode on', re.I)),
    ('auto', re.compile(r'auto mode on', re.I)),
    ('bypassPermissions', re.compile(r'bypass permissions on', re.I)),
    ('dontAsk', re.compile(r"don'?t ask (mode )?on", re.I)),
]
WANTED = {'default', 'acceptEdits', 'plan', 'auto'}
SHIFT_TAB = b'\x1b[Z'


def plain(b: bytes) -> str:
    return ANSI.sub('', b.decode('utf-8', 'replace'))


def mode_on_screen(screen: str) -> str | None:
    """The mode its status bar shows last on this screen, or None."""
    best, at = None, -1
    for mode, rx in LABELS:
        for m in rx.finditer(screen):
            if m.start() > at:
                best, at = mode, m.start()
    return best


def main() -> int:
    if len(sys.argv) != 3 or sys.argv[2] not in WANTED:
        print(json.dumps({'ok': False, 'why': 'usage'}))
        return 2
    sid, target = sys.argv[1], sys.argv[2]
    claude = os.environ.get('CLAUDE_BIN') or 'claude'
    pid, fd = pty.fork()
    if pid == 0:
        for k in ('CLAUDE_CODE_CHILD_SESSION', 'CLAUDECODE'):
            os.environ.pop(k, None)
        os.environ['TERM'] = 'xterm-256color'
        try:
            os.execvp(claude, [claude, 'attach', sid])
        finally:
            os._exit(127)
    fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack('HHHH', 40, 140, 0, 0))
    out = bytearray()

    def pump(seconds: float, until=None) -> None:
        end = time.time() + seconds
        while time.time() < end:
            r, _, _ = select.select([fd], [], [], 0.2)
            if r:
                try:
                    chunk = os.read(fd, 65536)
                except OSError:
                    return
                if not chunk:
                    return
                out.extend(chunk)
                if until and until(plain(bytes(out))):
                    return

    def result(obj) -> int:
        try:
            os.kill(pid, signal.SIGHUP)  # let go: the background session keeps running
            time.sleep(0.5)
            os.kill(pid, signal.SIGKILL)
        except OSError:
            pass
        print(json.dumps(obj, ensure_ascii=False))
        return 0 if obj.get('ok') else 1

    # Its screen is drawn once attached: the input box (❯) and the status bar with the mode.
    pump(12, until=lambda s: '❯' in s and mode_on_screen(s) is not None)
    pump(0.8)
    screen = plain(bytes(out))
    tail = screen[-1500:]
    if not screen.strip():
        return result({'ok': False, 'why': 'attach_failed'})
    if DIALOG.search(tail):
        return result({'ok': False, 'why': 'dialog', 'screen': tail[-400:]})
    start = mode_on_screen(screen)
    if start is None:
        return result({'ok': False, 'why': 'no_status', 'screen': tail[-400:]})
    if start == target:
        return result({'ok': True, 'mode': target, 'from': start})
    # One full turn of the cycle at most (manual → accept edits → plan → auto, plus bypass if allowed).
    now = start
    for _ in range(6):
        del out[:]
        os.write(fd, SHIFT_TAB)
        pump(2.5, until=lambda s: mode_on_screen(s) not in (None, now))
        pump(0.4)
        seen = mode_on_screen(plain(bytes(out)))
        if seen is None:
            return result({'ok': False, 'why': 'no_status', 'screen': plain(bytes(out))[-400:]})
        if DIALOG.search(plain(bytes(out))[-1500:]):
            return result({'ok': False, 'why': 'dialog', 'screen': plain(bytes(out))[-400:]})
        now = seen
        if now == target:
            pump(0.8)  # let it settle before letting go
            return result({'ok': True, 'mode': target, 'from': start})
        if now == start:
            break  # went all the way round: the target isn't offered in this session
    return result({'ok': False, 'why': 'not_in_cycle', 'mode': now, 'from': start})


if __name__ == '__main__':
    sys.exit(main())
