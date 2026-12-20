"""Read one account snapshot from the existing local Codex service, if any."""
import json
import os
from pathlib import Path
import stat
import sys
import sysconfig
import time


def usage(result):
    snapshot = (result.get("rateLimitsByLimitId") or {}).get("codex") or result.get("rateLimits") or {}
    if snapshot.get("limitId") != "codex":
        return []
    windows = []
    for slot in ("primary", "secondary"):
        row = snapshot.get(slot) or {}
        mins, used, reset = (row.get(k) for k in ("windowDurationMins", "usedPercent", "resetsAt"))
        if mins in (300, 10080) and isinstance(used, (int, float)) and 0 <= used <= 100:
            if isinstance(reset, int) and reset > time.time():
                windows.append([mins, used, reset])
    return windows


def query(home):
    sock = (home / "app-server-control/app-server-control.sock").resolve(strict=True)
    parent, endpoint = sock.parent.lstat(), sock.lstat()
    if not (stat.S_ISDIR(parent.st_mode) and stat.S_ISSOCK(endpoint.st_mode)
            and parent.st_uid == endpoint.st_uid == os.getuid() and not parent.st_mode & 0o077):
        return []
    # Keep -I isolation from the project cwd, PYTHONPATH and user startup hooks.
    sys.path.append(sysconfig.get_path("purelib", scheme="posix_user"))
    from websockets.sync.client import unix_connect

    with unix_connect(str(sock), uri="ws://localhost/", open_timeout=0.6, close_timeout=0.2,
                      max_size=1024 * 1024) as conn:
        def request(seq, method, params):
            conn.send(json.dumps(dict(id=seq, method=method, params=params)))
            while True:
                reply = json.loads(conn.recv(timeout=3))
                if reply.get("id") == seq:
                    return reply.get("result") or {}

        if not request(1, "initialize", {"clientInfo": {"name": "codex_hud", "version": "1.0.0"}}):
            return []
        conn.send(json.dumps({"method": "initialized"}))
        return usage(request(2, "account/rateLimits/read", {}))


if __name__ == "__main__":
    try:
        print(json.dumps(query(Path(sys.argv[1]))))
    except Exception:
        # Missing service, optional library, deadline or an older protocol: use the live footer.
        print("[]")
