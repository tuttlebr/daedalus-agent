"""Verify a release, export an inventory, run the authority or issue a local call."""

import argparse
import sys
from pathlib import Path

from .client import Client
from .contract import decode, encode
from .policy import CEILING
from .release import Release, inventory
from .server import serve


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(required=True, dest="command")
    start = commands.add_parser("serve")
    for name in ("socket", "clients", "release", "trust", "key", "database"):
        start.add_argument("--" + name, required=True)
    export = commands.add_parser("inventory")
    export.add_argument("directory", type=Path)
    verify = commands.add_parser("verify", help="Verify a signed release offline")
    verify.add_argument("directory", type=Path)
    verify.add_argument("--trust", type=Path, required=True)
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
    elif args.command == "verify":
        try:
            release = Release(args.directory, args.trust)
        except Exception:
            raise SystemExit("Connector release verification failed.") from None
        # Verification requires exactly the current policy decisions. Avoid
        # rereading mutable input files after the release has been verified.
        result = {
            "release_sha256": release.version,
            "decisions": sum(len(modes) for modes in CEILING.values()),
            "bindings": len(release.bindings),
        }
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
