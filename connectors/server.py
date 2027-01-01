"""Local authenticated authority. One bounded request per Unix connection."""

import fcntl
import hashlib
import os
import socketserver
import stat
import time
from pathlib import Path

from .authority import Authority, Principal
from .contract import decode, encode, identifier, require
from .release import Release
from .store import Store
from .transport import LIMIT


def authenticate(path, owner, token):
    require(type(token) is str and 43 <= len(token) <= 128)
    identity = hashlib.sha256(token.encode()).hexdigest()
    record = decode(path.read_bytes())[identity]
    require(record["owner"] == identifier(owner))
    require(type(record["expires"]) is int and record["expires"] > time.time())
    role = record["role"]
    if role in ("scheduler", "repair", "report", "finalizer"):
        identifier(record["rule"])
        identifier(record["revision"])
    else:
        require(role in ("host", "settings", "enrollment", "approver", "reconciler"))
        require("rule" not in record and "revision" not in record)
    return Principal(identity=identity, **record)


class Handler(socketserver.StreamRequestHandler):
    timeout = 45

    def handle(self):
        actor = None
        try:
            raw = self.rfile.readline(LIMIT + 1)
            require(raw.endswith(b"\n") and len(raw) <= LIMIT)
            frame = decode(raw)
            actor = authenticate(self.server.clients, frame["owner"], frame["token"])
            expected = {"token", "owner", "action", "params"}
            if actor.role in ("repair", "report", "scheduler"):
                expected.update({"rule", "revision"})
                require(
                    frame["rule"] == actor.rule and frame["revision"] == actor.revision
                )
            if actor.role == "repair" and frame["action"] == "propose":
                expected.add("limits")
                params = frame["params"]
                _, binding = self.server.authority.binding(
                    actor, params["operation"], params["resource"]
                )
                require(
                    frame["limits"]
                    == {k: binding["scope"][k] for k in ("cluster", "namespace")}
                )
            require(set(frame) == expected)
            value = self.server.authority.call(actor, frame["action"], frame["params"])
            reply = encode({"ok": True, "value": value})
            require(len(reply) < LIMIT)
        except Exception:
            # Persist only a marker for unauthenticated or malformed frames.
            # Never record the token, owner claim or payload supplied by a peer.
            authority = self.server.authority
            with authority.store.transaction() as db:
                authority.log(
                    db,
                    actor or Principal("unknown", "unknown", "unknown", 0),
                    "rejected_frame",
                )
            # No payloads or internal diagnostics cross the trust boundary.
            reply = b'{"ok":false}'
        self.wfile.write(reply + b"\n")


class Server(socketserver.ThreadingUnixStreamServer):
    daemon_threads = False

    def __init__(self, path, authority, clients):
        # Never unlink an existing socket. It might still serve active clients.
        self.authority = authority
        self.clients = Path(clients)
        self.authority.verify_actor = self.verify_actor
        authority.release.current()
        super().__init__(str(path), Handler)
        # Only the authority and its dedicated client group can open the socket.
        os.chmod(path, 0o660)  # nosec B103

    def verify_actor(self, actor):
        record = decode(self.clients.read_bytes())[actor.identity]
        require(
            Principal(identity=actor.identity, **record) == actor
            and actor.expires > time.time()
        )

    def handle_error(self, request, client_address):
        # A peer disconnect does not cancel a committed intent.
        return


def serve(args):
    os.umask(0o077)
    auth = Release(args.release, args.trust)
    key = Path(args.key)
    info = key.stat()
    require(stat.S_ISREG(info.st_mode) and info.st_mode & 0o077 == 0)
    store = Store(args.database, key.read_bytes())
    lock = Path(args.database).with_suffix(".authority-lock").open("a")
    fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    authority = Authority(auth, store)
    store.quarantine(auth.version)
    path = Path(args.socket)
    require(path.parent.stat().st_mode & 0o022 == 0)
    with Server(path, authority, args.clients) as server:
        try:
            server.serve_forever()
        finally:
            path.unlink(missing_ok=True)
