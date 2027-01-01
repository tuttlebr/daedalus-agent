"""Wire format shared by the authority and its typed adapters."""

import json
import re
from dataclasses import dataclass


class Denied(Exception):
    """No authority to perform an operation. Do not disclose private state."""


def require(condition):
    if not condition:
        raise Denied()


def unique(pairs):
    result = {}
    for key, value in pairs:
        require(key not in result)
        result[key] = value
    return result


def decode(raw):
    return json.loads(
        raw, object_pairs_hook=unique, parse_constant=lambda _: require(False)
    )


def encode(data):
    return json.dumps(
        data, sort_keys=True, separators=(",", ":"), allow_nan=False, ensure_ascii=False
    ).encode()


def identifier(value):
    require(
        isinstance(value, str)
        and re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9._:@-]{0,191}", value)
    )
    return value


@dataclass(frozen=True)
class Request:
    owner: str
    run: str
    conversation: str
    rule: str
    revision: str
    mode: str
    operation: str
    resource: str
    args: dict

    def check(self):
        for field in (self.owner, self.run, self.operation, self.resource):
            identifier(field)
        require(type(self.args) is dict)
        if self.mode == "interactive":
            identifier(self.conversation)
            require(self.rule == self.revision == "")
        else:
            require(self.mode == "unattended" and self.conversation == "")
            identifier(self.rule)
            identifier(self.revision)
