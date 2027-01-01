"""Only expose named parameters for operations that have an active connection."""

from .contract import require

FIELDS = {
    "github.read_commit": "base",
    "github.create_branch": "base branch",
    "github.push_files": "base branch files",
    "kubernetes.status": "",
    "kubernetes.logs": "container seconds lines",
    "kubernetes.scale": "uid resource_version replicas rollback_replicas",
    "sandbox.capabilities": "",
    "sandbox.check": "source",
    "sandbox.status": "runId",
    "sandbox.execute": "program files timeoutSeconds",
    "sandbox.create": "idempotencyKey",
    "sandbox.write": "sessionId generation path idempotencyKey text",
    "sandbox.submit": "sessionId generation path idempotencyKey timeoutSeconds",
    "sandbox.publish": "path size sha256 contentBase64",
    "context.search_curated": "query",
    "context.search_private": "query",
    "context.ingest_upload": "upload_id sha256 collection retention_days",
    "hindsight.recall": "query",
    "hindsight.retain_fact": "fact",
}


def describe(operation, resource, decision, scope):
    item = {"operation": operation, "resource": resource, "decision": decision}
    if operation not in FIELDS:
        require(decision == "Grant")
        return item
    fields = FIELDS[operation].split()
    props = {}
    for key in fields:
        param = {"type": "string"}
        if key in (
            "seconds",
            "lines",
            "replicas",
            "rollback_replicas",
            "generation",
            "timeoutSeconds",
            "size",
            "retention_days",
        ):
            param = {"type": "integer"}
        if key == "files":
            param = {"type": "object", "additionalProperties": {"type": "string"}}
            if operation == "sandbox.execute":
                param = {
                    "type": "array",
                    "items": {
                        "type": "object",
                        "properties": {
                            "path": {"type": "string"},
                            "content": {"type": "string"},
                        },
                        "required": ["path", "content"],
                        "additionalProperties": False,
                    },
                }
        if key in scope and key in (
            "branch",
            "base",
            "container",
            "uid",
            "program",
            "path",
            "collection",
            "retention_days",
            "generation",
            "sessionId",
            "runId",
        ):
            param["enum"] = [scope[key]]
        props[key] = param
    return {
        **item,
        "description": f"{operation} on {resource}. "
        + (
            "Requires separate owner approval."
            if decision == "Ask"
            else "Restricted to this connection."
        ),
        "parameters": {
            "type": "object",
            "properties": props,
            "required": fields,
            "additionalProperties": False,
        },
    }
