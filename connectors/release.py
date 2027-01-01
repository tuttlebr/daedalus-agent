"""Bind the running authority to the audited matrix, code and active profiles."""

import base64
import hashlib
import re
import time
from pathlib import Path

from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey

from .contract import decode, encode, identifier, require
from .policy import ADAPTERS, CEILING, CONNECTORS, classify
from .transport import validate_peer


def sha(data):
    return hashlib.sha256(data).hexdigest()


def fingerprint(value):
    return sha(encode(value))


def sources():
    root = Path(__file__).parent
    return {
        f.name: sha(f.read_bytes())
        for f in [*sorted(root.glob("*.py")), root / "requirements.txt"]
    }


def binding_id(binding):
    return (binding["owner"], binding["operation"], binding["resource"])


def inventory(design, bindings, builds):
    """Generate a candidate, never a verdict. Every operation has a fixed scope."""
    require(
        set(builds)
        == {"runtime", "worker", "frontend", "scheduler", "egress", "authority_image"}
    )
    require(
        all(type(d) is str and re.fullmatch("[a-f0-9]{64}", d) for d in builds.values())
    )
    require(type(bindings) is list and bindings)
    code = sources()
    registered = set()
    for b in bindings:
        require(
            set(b)
            == {
                "owner",
                "resource",
                "operation",
                "peer",
                "scope",
                "account",
                "credential_version",
            }
        )
        for key in ("owner", "resource", "operation", "account", "credential_version"):
            identifier(b[key])
        if b["peer"] == {"local": "run-document"}:
            require(
                b["operation"] == "sandbox.render"
                and b["scope"].get("profile") == "run-document"
            )
        else:
            validate_peer(b["peer"])
            require(b["scope"].get("profile") != "run-document")
        require(
            type(b["scope"]) is dict
            and b["scope"].get("owner", b["owner"]) == b["owner"]
        )
        require(binding_id(b) not in registered)
        registered.add(binding_id(b))
        require(set(CEILING[classify(b["operation"])].values()) != {"Deny"})
    rows = {}
    lines = design.decode().splitlines()
    start = "## Draft approval matrix"
    header = "| ID | Connector | Action and maximum scope | Interactive | Unattended |"
    end = "### Preserve unattended workflows"
    require(all(lines.count(marker) == 1 for marker in (start, header, end)))
    begin, offset, stop = map(lines.index, (start, header, end))
    require(
        begin < offset < stop
        and not any("|" in line for line in lines[begin + 1 : offset])
    )
    require(lines[offset + 1] == "| --- | --- | --- | --- | --- |")
    for line in "\n".join(lines[offset + 2 : stop]).rstrip().splitlines():
        require(line.startswith("|") and line.endswith("|") and line.count("|") == 6)
        row, service, description, interactive, unattended = map(
            str.strip, line[1:-1].split("|")
        )
        require(
            row in CEILING
            and row not in rows
            and description
            and service == CONNECTORS[row[0]]
        )
        rows[row] = {"interactive": interactive, "unattended": unattended}
    require(rows == CEILING)
    versions = {}
    for prefix, service in CONNECTORS.items():
        operations = {n: classify(n) for n in ADAPTERS if classify(n)[0] == prefix}
        selected = [b for b in bindings if b["operation"] in operations]
        versions[service] = {
            "manifest_sha256": fingerprint(operations),
            "schema_sha256": fingerprint(
                {
                    n: code[ADAPTERS[n].__name__.split(".")[-1] + ".py"]
                    for n in operations
                }
            ),
            "destinations_sha256": fingerprint([b["peer"] for b in selected]),
            "scopes_sha256": fingerprint(selected),
        }
    return {
        "policy_sha256": fingerprint(CEILING),
        "builds": {"authority": fingerprint(code), **builds},
        "connectors": versions,
    }


def check_reviews(index, design, bundle):
    require(
        index["design_sha256"] == sha(design) and index["bundle_sha256"] == sha(bundle)
    )
    expected = {
        f"{row}.{mode}": choice
        for row, modes in CEILING.items()
        for mode, choice in modes.items()
    }
    records = index["records"]
    require(type(records) is dict and records.keys() == expected.keys())
    for key, decision in expected.items():
        record = records[key]
        require(record["verdict"] == "pass" and record["decision"] == decision)
        refs = []
        for field in ("report", "owner_review", "security_review"):
            ref = record[field]
            require(isinstance(ref, str))
            ref = ref.strip().casefold()
            require(
                ref
                not in {
                    "",
                    "none",
                    "null",
                    "todo",
                    "tbd",
                    "pending",
                    "blocked",
                    "absent",
                    "n/a",
                }
            )
            refs.append(ref)
        require(refs[1] != refs[2])


class Release:
    """Read a read-only release and separately provisioned public trust roots."""

    def __init__(self, directory, trust):
        self.directory = Path(directory)
        self.trust = Path(trust)
        self.bindings = {}
        self.version = self.verify()

    def verify(self):
        d = self.directory
        design = (d / "service-connections.md").read_bytes()
        profiles = decode((d / "bindings.json").read_bytes())
        raw = (d / "inventory.json").read_bytes()
        require(
            decode(raw)
            == inventory(design, profiles, decode((d / "builds.json").read_bytes()))
        )
        signed = (d / "review.json").read_bytes()
        trust = decode(self.trust.read_bytes())
        signatures = decode((d / "signatures.json").read_bytes())
        require(set(trust) == {"security", *CONNECTORS.values()})
        keys = {
            name: base64.b64decode(value, validate=True)
            for name, value in trust.items()
        }
        require(
            signatures.keys() == keys.keys() and len(set(keys.values())) == len(keys)
        )
        for name, key in keys.items():
            Ed25519PublicKey.from_public_bytes(key).verify(
                base64.b64decode(signatures[name], validate=True), signed
            )
        index = decode(signed)
        check_reviews(index, design, raw)
        require(type(index["expires"]) is int and time.time() < index["expires"])
        if not hasattr(self, "version"):
            self.bindings = {binding_id(b): b for b in profiles}
        return sha(signed)

    def current(self):
        require(self.version == self.verify())
