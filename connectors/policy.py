"""The complete decision ceiling. Only the adapter can classify an operation."""

from . import infrastructure, knowledge, sandbox
from .contract import Denied, require

CONNECTORS = dict(G="GitHub", K="Kubernetes", S="Sandbox", C="Context", H="Hindsight")
CEILING = {
    key: {"interactive": interactive, "unattended": unattended}
    for (interactive, unattended), ids in {
        ("Allow", "Grant"): "G1 K1 S1 C1 H1",
        ("Ask", "Deny"): "G2 K2 K3 S2 S3 C3 H2",
        ("Deny", "Deny"): "G3 K4 S4 C4 H3",
        ("Deny", "Grant"): "K5 S5 H4 H5",
        ("Allow", "Deny"): "C2",
    }.items()
    for key in ids.split()
}
ADAPTERS = {}
for module in (infrastructure, knowledge, sandbox):
    for name, row in module.ROWS.items():
        require(name not in ADAPTERS and row in CEILING)
        require(name.startswith(CONNECTORS[row[0]].lower() + "."))
        ADAPTERS[name] = module


def classify(operation):
    adapter = ADAPTERS.get(operation)
    if not adapter:
        raise Denied()
    return adapter.ROWS[operation]


def decision(operation, mode):
    return CEILING[classify(operation)].get(mode, "Deny")


def caller(operation, mode):
    row = classify(operation)
    require(decision(operation, mode) != "Deny")
    if mode == "interactive":
        return "host"
    return {"H4": "finalizer", "K5": "repair", "S5": "report"}.get(row, "scheduler")
