"""List saved Claude Desktop session families for the active Herdr space."""

import json
import os
import re
import sys
from pathlib import Path
from uuid import UUID


def read_json(path):
    try:
        value = json.loads(path.read_text(encoding="utf-8"))
        return value if isinstance(value, dict) else {}
    except (OSError, ValueError):
        return {}


def session_uuid(value):
    try:
        return str(UUID(value))
    except (ValueError, AttributeError, TypeError):
        return None


def local_path(value):
    return Path(value) if isinstance(value, str) and Path(value).is_absolute() else None


def records_under(directory):
    records = {}
    for file in directory.glob("*/*/local_*.json"):
        value = read_json(file)
        local_id = value.get("sessionId")
        folder = local_path(value.get("worktreePath")) or local_path(value.get("cwd"))
        if local_id != file.stem or not folder or value.get("isArchived"):
            continue
        origin = local_path(value.get("originCwd")) or folder
        link = value.get("spawnedFrom")
        title = value.get("title")
        parent = link.get("sessionId") if isinstance(link, dict) else None
        activity = value.get("lastActivityAt") or value.get("createdAt")
        records[local_id] = {
            "id": local_id,
            "cliId": session_uuid(value.get("cliSessionId")),
            "title": title.strip() if isinstance(title, str) and title.strip() else folder.name,
            "folder": folder,
            "origin": origin,
            "parent": parent if isinstance(parent, str) else None,
            "activity": activity if isinstance(activity, (int, float)) else 0,
        }
    return records


def live_sessions(processes, config):
    live = {}
    for process in processes:
        address, pid = process.get("address"), process.get("pid")
        if not isinstance(address, str) or not isinstance(pid, int) or pid <= 0:
            continue
        session = read_json(config / "sessions" / f"{pid}.json")
        cli_id = session_uuid(session.get("sessionId"))
        if cli_id:
            live[address] = cli_id
    return live

def families_for(records, folders, focused, live, projects):
    children = {}
    for record in records.values():
        parent = record["parent"]
        if parent in records and parent != record["id"]:
            children.setdefault(parent, []).append(record)
    live_by_id = {cli_id: address for address, cli_id in live.items()}
    if focused in live:
        live_by_id[live[focused]] = focused

    def is_here(record):
        return any(record["origin"] == cwd or record["origin"] in cwd.parents for cwd in folders)

    def item(record, visited):
        cli_id = record["cliId"]
        folder = record["folder"]
        terminal = live_by_id.get(cli_id)
        available = False
        if cli_id and folder.is_dir():
            key = re.sub(r"[^A-Za-z0-9]", "-", str(folder))
            available = (projects / key / f"{cli_id}.jsonl").is_file()
            if not available:
                # Claude hashes long project paths. An exact ID resolves those as well.
                available = sum(1 for p in projects.glob(f"*/{cli_id}.jsonl") if p.is_file()) == 1
        visited = visited | {record["id"]}
        return {
            "id": record["id"],
            "title": record["title"],
            "cliId": cli_id,
            "folder": str(folder),
            "available": available,
            "terminal": terminal,
            "active": terminal is not None and terminal == focused,
            "children": [
                item(child, visited)
                for child in sorted(children.get(record["id"], []), key=lambda c: c["activity"], reverse=True)
                if child["id"] not in visited
            ],
        }

    active_parents = set()
    current_id = live.get(focused)
    current = next((record for record in records.values() if current_id and record["cliId"] == current_id), None)
    while current and current["id"] not in active_parents:
        active_parents.add(current["id"])
        current = records.get(current["parent"])

    roots = [
        record for record in records.values()
        if record["id"] in children and record["parent"] not in records
        and (is_here(record) or record["id"] in active_parents)
    ]
    return [item(root, set()) for root in sorted(roots, key=lambda r: r["activity"], reverse=True)]


def main():
    request = json.loads(sys.argv[1])
    home = Path.home()
    config = Path(os.environ.get("CLAUDE_CONFIG_DIR") or home / ".claude")
    records = records_under(home / "Library/Application Support/Claude/claude-code-sessions")
    folders = [path for path in map(local_path, request["folders"]) if path]
    live = live_sessions(request["live"], config)
    families = families_for(records, folders, request["focused"], live, config / "projects")
    print(json.dumps(families, ensure_ascii=False))


if __name__ == "__main__":
    main()
