"""Run the authority, export an inventory or issue one local authenticated call."""

import argparse
import sys
from pathlib import Path

from .client import Client
from .contract import decode, encode
from .release import inventory
from .server import serve


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(required=True, dest="command")
    start = commands.add_parser("serve")
    for name in ("socket", "clients", "release", "trust", "key", "database"):
        start.add_argument("--" + name, required=True)
    export = commands.add_parser("inventory")
    export.add_argument("directory", type=Path)
    invoke = commands.add_parser("call")
    for name in ("socket", "owner", "token-file"):
        invoke.add_argument("--" + name, required=True)
    invoke.add_argument("--rule")
    invoke.add_argument("--revision")
    invoke.add_argument("action")
    args = parser.parse_args()
    if args.command == "inventory":
        d = args.directory
        result = inventory(
            (d / "service-connections.md").read_bytes(),
            decode((d / "bindings.json").read_bytes()),
            decode((d / "builds.json").read_bytes()),
        )
    elif args.command == "serve":
        serve(args)
        return
    else:
        params = decode(sys.stdin.buffer.read())
        result = Client(
            args.socket,
            args.owner,
            args.token_file,
            rule=args.rule,
            revision=args.revision,
            limits=params.pop("limits", None),
        ).call(args.action, **params)
    sys.stdout.buffer.write(encode(result) + b"\n")


if __name__ == "__main__":
    try:
        main()
    except Exception:
        sys.exit(
            "Connector request rejected or unavailable. Check the private release and receipt."
        )
