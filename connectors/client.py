"""A trusted caller authenticates separately from the model and the adapters."""

import socket
from pathlib import Path

from .contract import decode, encode, require
from .transport import LIMIT


class Client:
    def __init__(
        self, path, owner, token_file, *, rule=None, revision=None, limits=None
    ):
        self.path = str(path)
        self.owner = owner
        self.token_file = Path(token_file)
        self.envelope = {} if rule is None else {"rule": rule, "revision": revision}
        self.limits = limits

    def call(self, action, **params):
        frame = dict(
            token=self.token_file.read_text().strip(),
            owner=self.owner,
            action=action,
            params=params,
            **self.envelope,
        )
        if self.limits is not None and action == "propose":
            frame["limits"] = self.limits
        packet = encode(frame) + b"\n"
        require(len(packet) <= LIMIT)
        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as conn:
            conn.settimeout(180)
            conn.connect(self.path)
            conn.sendall(packet)
            with conn.makefile("rb") as reader:
                raw = reader.readline(LIMIT + 1)
        require(raw.endswith(b"\n") and len(raw) <= LIMIT)
        response = decode(raw)
        require(response["ok"] is True)
        return response["value"]

    def invoke(self, operation, resource, run, args, conversation=""):
        proposed = self.call(
            "propose",
            operation=operation,
            resource=resource,
            run=run,
            conversation=conversation,
            args=args,
        )
        if proposed["state"] != "ready":
            return proposed
        ticket = proposed["ticket"]
        # Only the receipt can recover from a lost dispatch response.
        try:
            value = self.call("dispatch", ticket=ticket)
        except OSError:
            value = self.call("receipt", ticket=ticket)
        return {**value, "ticket": ticket}
