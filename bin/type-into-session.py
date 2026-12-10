#!/usr/bin/env python3
"""
Type one line into a running Claude Code background session, as if Menawer typed it in its
terminal: `claude attach <id>` in a hidden pseudo-terminal, check its screen, type, press Enter,
then let go (the session keeps running). The Voice bridge uses it for the Compact button, so the
real `/brace-for-compact` and `/compact` run in the same session, with no restart and no copy.

  python3 -I bin/type-into-session.py <short id> <text> [<stay until regex> <max seconds>]

A local command like /compact only runs while a terminal is attached, so for those it stays
attached until the regex shows on the screen (e.g. "Compacted"), or the max seconds pass.

Prints one JSON line: {"ok": true} once the line was typed and shows on its screen (and, when
asked to stay, {"ok": true, "seen": true|false}), or
{"ok": false, "why": "dialog" | "no_prompt" | "not_echoed" | "attach_failed", "screen": "…"}.
It never types over a permission prompt or question: those show as a dialog and it gives up.

It never presses Ctrl+C (or Esc): in a session that has started working, that interrupts the turn.
Until 2026-11-08 it read "sent?" off the screen, where the submitted line stays visible above the new
box, wrongly saw it as unsent, and pressed Ctrl+C, cutting off /brace-for-compact five seconds in. Now
"sent" comes from the session's transcript (or the screen showing it working), and a line that
really didn't go in is taken back out with backspaces, which only edit the box.
"""
from __future__ import annotations

import fcntl
import glob
import json
import subprocess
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


def plain(b: bytes) -> str:
    return ANSI.sub('', b.decode('utf-8', 'replace'))


# The session is working on something: a sure sign the line went in.
WORKING = re.compile(r'esc to interrupt|Compacting|Compacted|Not enough messages', re.I)


def transcript_of(claude: str, sid: str) -> str | None:
    """The session's transcript file, from `claude agents --json` (its id → session id)."""
    try:
        agents = json.loads(subprocess.run([claude, 'agents', '--json'], capture_output=True, text=True, timeout=20).stdout)
    except Exception:
        return None
    for a in agents:
        if str(a.get('id', '')).startswith(sid) or str(a.get('sessionId', '')).startswith(sid):
            files = glob.glob(os.path.join(os.path.expanduser('~/.claude/projects'), '*', f"{a.get('sessionId')}.jsonl"))
            return files[0] if files else None
    return None


def size_of(path: str | None) -> int:
    try:
        return os.path.getsize(path) if path else 0
    except OSError:
        return 0


def landed(path: str | None, since: int, text: str) -> bool:
    """The transcript recorded the line after `since`: a slash command by its name, plain text by its start."""
    if not path:
        return False
    try:
        with open(path, 'rb') as f:
            f.seek(since)
            new = f.read().decode('utf-8', 'replace')
    except OSError:
        return False
    word = text.split()[0] if text.strip() else ''
    if word.startswith('/'):
        return f'<command-name>{word}</command-name>' in new or f'"{word}' in new
    probe = json.dumps(text[:24], ensure_ascii=False)[1:-1]
    return '"type":"user"' in new and probe in new


def main() -> int:
    if len(sys.argv) not in (3, 5):
        print(json.dumps({'ok': False, 'why': 'usage'}))
        return 2
    sid, text = sys.argv[1], sys.argv[2]
    stay = re.compile(sys.argv[3]) if len(sys.argv) == 5 else None
    stay_max = float(sys.argv[4]) if len(sys.argv) == 5 else 0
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
            r, _, _ = select.select([fd], [], [], 0.25)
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

    def input_box() -> str | None:
        """
        What is typed in its input box (after the last ❯, up to the rule under it), or None if it
        isn't drawn. Greyed-out text there is only Claude Code's suggestion, so it doesn't count.
        """
        raw = bytes(out)
        i = raw.rfind('❯'.encode())
        if i < 0:
            return None
        seg = raw[i + len('❯'.encode()):].decode('utf-8', 'replace')
        end = seg.find('─' * 4)
        seg = seg[:end] if end >= 0 else seg
        typed, dim, k = [], False, 0
        while k < len(seg):
            m = re.match(r'\x1b\[([0-9;]*)m', seg[k:])
            if m:
                codes = [c for c in m.group(1).split(';') if c] or ['0']
                if '2' in codes:
                    dim = True
                if '22' in codes or '0' in codes:
                    dim = False
                k += m.end()
                continue
            m = ANSI.match(seg, k)
            if m:
                k = m.end()
                continue
            if not dim:
                typed.append(seg[k])
            k += 1
        return re.sub(r'[\s\xa0]+', ' ', ''.join(typed)).strip()

    # Its screen is drawn once attached: the input box (❯) and the status bar under it.
    pump(12, until=lambda s: '❯' in s and ('shift+tab' in s or 'agents' in s))
    screen = plain(bytes(out))
    tail = screen[-1500:]
    if not screen.strip():
        return result({'ok': False, 'why': 'attach_failed'})
    if DIALOG.search(tail):
        return result({'ok': False, 'why': 'dialog', 'screen': tail[-400:]})
    if '❯' not in tail:
        return result({'ok': False, 'why': 'no_prompt', 'screen': tail[-400:]})
    pump(1.0)
    box = input_box()
    if box:
        # Something is already typed there. Only a line of ours (a slash command left from an
        # earlier try) is cleared; anything else could be his draft, so leave it alone.
        if not re.fullmatch(r'(/(compact|brace-for-compact)\b.*)', box, re.S):
            return result({'ok': False, 'why': 'draft', 'screen': box[:200]})
        os.write(fd, b'\x7f' * (len(box) + 8))  # backspaces clear it; Ctrl+C could interrupt a turn
        pump(1.0)
    transcript = transcript_of(claude, sid)
    before = size_of(transcript)
    del out[:]
    # Typed at a person's pace: a burst of characters counts as a paste, and Enter then only adds a line.
    for ch in text:
        os.write(fd, ch.encode('utf-8'))
        time.sleep(0.025)
    time.sleep(0.6)
    probe = re.sub(r'\s+', '', text)[:24]
    pump(2, until=lambda s: probe in re.sub(r'\s+', '', s))
    if probe not in re.sub(r'\s+', '', plain(bytes(out))):
        return result({'ok': False, 'why': 'not_echoed', 'screen': plain(bytes(out))[-400:]})
    sent = False
    for attempt in range(2):  # a second Enter only if it was held for review as a paste
        del out[:]
        os.write(fd, b'\r')
        end = time.time() + 6
        while time.time() < end:
            pump(0.5)
            if landed(transcript, before, text) or WORKING.search(plain(bytes(out))):
                sent = True
                break
        if sent:
            break
        # Not in the transcript yet. Our line has left the box: it went in (some commands are logged
        # late). Still in the box: press Enter once more, for a line held for review as a paste.
        if attempt == 0 and not (input_box() or '').startswith(text[:12]):
            sent = True
            break
    if not sent:
        # Never Ctrl+C here: if it did go in after all, that would interrupt the turn it started.
        if (input_box() or '').startswith(text[:12]):
            os.write(fd, b'\x7f' * (len(text) + 8))
            pump(0.5)
        return result({'ok': False, 'why': 'not_sent'})
    if stay:
        del out[:]
        pump(stay_max, until=lambda s: bool(stay.search(s)))
        return result({'ok': True, 'seen': bool(stay.search(plain(bytes(out))))})
    pump(1.5)  # let it take the line before letting go
    return result({'ok': True})


if __name__ == '__main__':
    sys.exit(main())
