#!/usr/bin/env python3
"""Claim one reminder per session/tool/repository during overlapping registration.

Only a hash is stored in the hook cache. Missing IDs or cache failures retain
legacy behavior. A bounded scan expires old claims after seven days.
"""
import hashlib
import json
import os
import re
import sys
import time


def claim():
    payload = json.load(sys.stdin)
    session = payload.get("session_id")
    tool = payload.get("tool_use_id")
    if not isinstance(session, str) or not session or not isinstance(tool, str) or not tool:
        return True
    key = hashlib.sha256(json.dumps([session, tool, *sys.argv[1:]]).encode()).hexdigest()
    base = os.environ.get("XDG_CACHE_HOME") or os.path.join(os.environ["HOME"], ".cache")
    directory = os.path.join(base, "claude-hooks", "brain-reminder-seen")
    os.makedirs(directory, exist_ok=True)
    cutoff = time.time() - 7 * 86400
    with os.scandir(directory) as entries:
        for index, entry in enumerate(entries):
            if index >= 128:
                break
            try:
                if re.fullmatch(r"[0-9a-f]{64}", entry.name) and entry.is_file(follow_symlinks=False):
                    if entry.stat(follow_symlinks=False).st_mtime < cutoff:
                        os.unlink(entry.path)
            except OSError:
                pass
    try:
        with open(os.path.join(directory, key), "x", encoding="utf-8"):
            pass
    except FileExistsError:
        return False
    return True


try:
    print("new" if claim() else "duplicate")
except Exception:
    print("new")
