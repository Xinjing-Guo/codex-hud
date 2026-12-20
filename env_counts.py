"""Read config metadata. No token material or command text leaves this process."""
import json
import os
import sys
import tomllib
from pathlib import Path


def read(file):
    try:
        if file.stat().st_size > 2**20 or not file.is_file():
            return {}
        data = file.read_text()
        obj = tomllib.loads(data) if file.suffix == ".toml" else json.loads(data)
        return obj if isinstance(obj, dict) else {}
    except (OSError, ValueError):
        return {}


def count(home, cwd):
    parents = [cwd]
    for p in cwd.parents:
        if (parents[-1] / ".git").exists():
            break
        parents.append(p)
    if not (parents[-1] / ".git").exists():
        parents = [cwd]
    docs = rules = hooks = 0
    servers = {}
    visited = set()
    for folder in dict.fromkeys([home, *reversed(parents)]):
        docs += int(any((folder / n).is_file() for n in ("AGENTS.override.md", "AGENTS.md")))
        cfg = folder if folder == home else folder / ".codex"
        if cfg in visited:
            continue
        visited.add(cfg)
        rules += sum(1 for p in (cfg / "rules").glob("*.rules") if p.is_file())
        settings = read(cfg / "config.toml")
        for k, v in settings.get("mcp_servers", {}).items():
            if isinstance(v, dict):
                servers[k] = v.get("enabled", True)
        for src in (settings, read(cfg / "hooks.json")):
            for group in src.get("hooks", {}).values():
                if isinstance(group, list):
                    hooks += sum(len(g.get("hooks", [])) for g in group if isinstance(g, dict))
    return dict(claudeMdCount=docs, rulesCount=rules, mcpCount=sum(bool(v) for v in servers.values()), hooksCount=hooks)


if __name__ == "__main__":
    home, cwd = map(Path, sys.argv[1:3])
    data = count(home, cwd)
    if "--startup" in sys.argv[3:]:
        config = read(home / "config.toml")
        prefs = {}
        for name in ("config.json", "override.json"):
            display = read(home / "hud" / name).get("display")
            if isinstance(display, dict):
                prefs.update(display)
        # Only the global defaults. No history, credentials, account or other sessions.
        data.update(model=config.get("model") if prefs.get("showModel", True) else None,
                    effort=config.get("model_reasoning_effort") if prefs.get("showEffortLevel", True) else None,
                    window=config.get("model_context_window"), counts=prefs.get("showConfigCounts", True),
                    earlyUsage=config.get("model_provider", "openai") == "openai"
                    and not config.get("profile") and prefs.get("showUsage", True)
                    and not prefs.get("externalUsagePath") and not os.environ.get("OPENAI_API_KEY"))
    print(json.dumps(data))
