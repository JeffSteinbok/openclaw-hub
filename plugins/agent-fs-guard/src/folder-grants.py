#!/usr/bin/python3 -IB
"""Manage live folder grants from the trusted operator account."""
import argparse
import json
import os
from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parent))
from folders import LIMIT, REGISTRY, STATE, directory, registry, replace_file, require, root_parts, validate


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("list")
    for command in ("add-folder", "remove"):
        sub = commands.add_parser(command)
        sub.add_argument("path", type=Path)
        sub.add_argument("--agent", action="append", required=True)
        if command == "add-folder":
            sub.add_argument("--write", action="store_true")
    args = parser.parse_args()
    home = Path.home().resolve()
    (home / STATE).mkdir(mode=0o700, exist_ok=True)
    with registry(home, exclusive=args.command != "list") as (fd, grants):
        if args.command == "list":
            print(json.dumps(grants, indent=2))
            return
        adding = args.command == "add-folder"
        path = args.path.expanduser()

        # A missing or replaced directory must still be removable by its recorded path.
        agents = sorted(set(args.agent))
        if not adding and any(g["path"] == str(path) and g["agent"] in agents for g in grants):
            root = str(path)
        else:
            root = str(path.resolve(strict=adding))
        updated = [g for g in grants if g["agent"] not in agents or g["path"] != root]
        if adding:
            with directory(home, root_parts(home, root)):
                pass
            for agent in agents:
                updated.append({"agent": agent, "path": root, "mode": "write" if args.write else "read"})
        elif len(updated) == len(grants):
            parser.error("No matching grant")
        validate(home, updated)
        data = (json.dumps(updated, indent=2) + "\n").encode()
        require(len(data) <= LIMIT)
        replace_file(fd, REGISTRY, data)
        os.fsync(fd)
        print(data.decode(), end="")


if __name__ == "__main__":
    try:
        main()
    except (ValueError, TypeError, OSError, RuntimeError) as error:
        sys.exit(str(error))
