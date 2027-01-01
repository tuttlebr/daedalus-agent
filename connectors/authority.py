"""Server-side proposal, grant, approval, dispatch and recovery state machine."""

import re
import secrets
import sqlite3
import time
from dataclasses import asdict, dataclass

from .catalog import describe
from .contract import Denied, Request, encode, identifier, require
from .policy import ADAPTERS, caller, classify, decision
from .transport import LIMIT, transmit


@dataclass(frozen=True)
class Principal:
    """Resolved exclusively from a trusted client's credential."""

    owner: str
    role: str
    identity: str
    expires: int
    rule: str = ""
    revision: str = ""
    facts: dict | None = None


class Authority:
    def __init__(self, release, store):
        self.release = release
        self.store = store
        self.verify_actor = lambda actor: require(actor.expires > time.time())

    def log(self, db, who, event, **kwargs):
        self.store.log(db, self.release.version, who, event, **kwargs)

    def call(self, who, action, params):
        handlers = {
            "connect": self.connect,
            "disconnect": self.disconnect,
            "grant": self.grant,
            "revoke": self.revoke,
            "propose": self.propose,
            "preview": self.preview,
            "decide": self.decide,
            "dispatch": self.dispatch,
            "receipt": self.receipt,
            "cancel": self.cancel,
            "catalog": self.catalog,
            "reconcile": self.reconcile,
            "retention_status": self.retention_status,
        }
        try:
            self.release.current()
            require(
                who.expires > time.time()
                and action in handlers
                and type(params) is dict
            )
            identifier(who.owner)
            return handlers[action](who, **params)
        except (
            Denied,
            KeyError,
            ValueError,
            TypeError,
            AttributeError,
            IndexError,
            sqlite3.IntegrityError,
        ):
            # Never reflect raw exception text (it may contain arguments).
            with self.store.transaction() as db:
                self.log(db, who, "denied", digest=self.store.tag(action, params))
            raise Denied() from None

    def binding(self, who, operation, resource):
        key = (who.owner, operation, resource)
        return self.store.tag("binding", key), self.release.bindings[key]

    def connect(self, who, operation, resource, expires, credential=None):
        require(
            who.role == "enrollment" and type(expires) is int and expires > time.time()
        )
        key, b = self.binding(who, operation, resource)
        if b["peer"] == {"local": "run-document"}:
            require(credential is None)
        else:
            require(
                isinstance(credential, str)
                and re.fullmatch(r"[!-~]{12,8192}", credential)
            )
        version = secrets.token_hex(24)
        secret = self.store.seal(
            who.owner,
            "credential",
            key + version,
            [self.release.version, b["credential_version"], credential],
        )
        with self.store.transaction() as db:
            db.execute("DELETE FROM grants WHERE binding=?", (key,))
            db.execute(
                "INSERT OR REPLACE INTO connections VALUES(?,?,?,?,?)",
                (key, version, self.release.version, secret, expires),
            )
            self.log(
                db,
                who,
                "enrolled",
                row=classify(operation),
                target=key,
                digest=self.store.tag(version),
            )
        return {"connected": True}

    def disconnect(self, who, operation, resource):
        require(who.role in ("enrollment", "settings"))
        key, _ = self.binding(who, operation, resource)
        with self.store.transaction() as db:
            db.execute("DELETE FROM connections WHERE binding=?", (key,))
            db.execute("DELETE FROM grants WHERE binding=?", (key,))
            self.log(db, who, "disconnected", row=classify(operation), target=key)
        return {"connected": False}

    def source_versions(self, db, who, b, rule, revision):
        if classify(b["operation"]) != "S5":
            return ""
        # A renderer may only reuse inputs from the same rule's live read
        # grants. Replacing an input grant also invalidates the render grant.
        resources = b["scope"]["source_grants"]
        require(
            type(resources) is list
            and 1 <= len(resources) <= 128
            and len(set(resources)) == len(resources)
        )
        versions = []
        for resource in resources:
            matches = [
                op
                for owner, op, name in self.release.bindings
                if owner == who.owner
                and name == resource
                and classify(op) in {"G1", "K1", "S1", "C1", "H1"}
            ]
            require(len(matches) == 1)
            key, _ = self.binding(who, matches[0], identifier(resource))
            conn = self.connection(db, key)
            source = self.lookup_grant(db, key, rule, revision)
            versions.append((key, conn["version"], source["generation"]))
        return self.store.tag(versions)

    def lookup_grant(self, db, key, rule, revision):
        grant = db.execute(
            "SELECT * FROM grants WHERE binding=? AND rule=? AND revision=? AND expires>?",
            (key, self.store.tag(rule), self.store.tag(revision), time.time()),
        ).fetchone()
        require(grant)
        return grant

    def active_grant(self, db, who, key, b):
        grant = self.lookup_grant(db, key, who.rule, who.revision)
        require(
            grant["sources"] == self.source_versions(db, who, b, who.rule, who.revision)
        )
        return grant

    def grant(self, who, operation, resource, rule, revision, expires):
        require(who.role == "settings" and decision(operation, "unattended") == "Grant")
        key, b = self.binding(who, operation, resource)
        require(type(expires) is int and time.time() < expires)
        require(
            b["scope"].get("rule", rule) == rule
            and b["scope"].get("revision", revision) == revision
        )
        generation = secrets.token_hex(24)
        with self.store.transaction() as db:
            self.connection(db, key)
            db.execute(
                "INSERT OR REPLACE INTO grants VALUES(?,?,?,?,?,?,?)",
                (
                    key,
                    self.store.tag(identifier(rule)),
                    self.store.tag(identifier(revision)),
                    generation,
                    self.source_versions(db, who, b, rule, revision),
                    time.time_ns() // 1_000_000,
                    expires,
                ),
            )
            self.log(
                db,
                who,
                "granted",
                row=classify(operation),
                target=key,
                digest=self.store.tag(rule, revision, expires, generation),
            )
        return {"granted": True, "expires": expires}

    def revoke(self, who, operation, resource, rule):
        require(who.role == "settings")
        key, _ = self.binding(who, operation, resource)
        with self.store.transaction() as db:
            db.execute(
                "DELETE FROM grants WHERE binding=? AND rule=?",
                (key, self.store.tag(identifier(rule))),
            )
            self.log(
                db,
                who,
                "revoked",
                row=classify(operation),
                target=key,
                digest=self.store.tag(rule),
            )
        return {"granted": False}

    def connection(self, db, key):
        row = db.execute("SELECT * FROM connections WHERE binding=?", (key,)).fetchone()
        require(
            row
            and row["expires"] > time.time()
            and row["release"] == self.release.version
        )
        return row

    def resolved(self, who, req, b):
        if not req.operation.startswith("sandbox."):
            return b
        scope = dict(b["scope"])
        for key, value in scope.items():
            if value == "$run" and key in ("run", "attempt"):
                scope[key] = req.run
            elif value == "$conversation" and key == "conversation":
                scope[key] = req.conversation
            elif value == "$verified" and key in (
                "writer_receipt",
                "collector_receipt",
                "attempt",
                "validated_sha256",
            ):
                require(
                    who.role == "report" and who.facts and who.facts["run"] == req.run
                )
                scope[key] = who.facts[key]
        return {**b, "scope": scope}

    def authorize(self, db, who, req):
        req.check()
        require(req.owner == who.owner and who.expires > time.time())
        key, b = self.binding(who, req.operation, req.resource)
        conn = self.connection(db, key)
        result = decision(req.operation, req.mode)
        require(result != "Deny")
        grant_version = ""
        if result == "Grant":
            grant = self.active_grant(db, who, key, b)
            if classify(req.operation) == "H4":
                # A new grant cannot authorize a turn finished while opted out.
                finalized = req.args["finalized_at_ms"]
                require(
                    type(finalized) is int
                    and grant["issued_ms"] <= finalized <= time.time_ns() // 1_000_000
                )
            grant_version = grant["generation"]
        b = self.resolved(who, req, b)
        ADAPTERS[req.operation].validate(req, b["scope"])
        generation = self.store.tag(
            self.release.version, b, conn["version"], grant_version
        )
        return b, conn, generation

    def catalog(self, who):
        mode = "interactive" if who.role == "host" else "unattended"
        entries = []
        with self.store.transaction() as db:
            for owner, op, resource in self.release.bindings:
                if (
                    owner != who.owner
                    or decision(op, mode) == "Deny"
                    or caller(op, mode) != who.role
                ):
                    continue
                key, binding = self.binding(who, op, resource)
                try:
                    self.connection(db, key)
                    if mode == "unattended":
                        self.active_grant(db, who, key, binding)
                except Denied:
                    continue
                entries.append(
                    describe(
                        op,
                        resource,
                        decision(op, mode),
                        self.release.bindings[(owner, op, resource)]["scope"],
                    )
                )
            self.log(db, who, "discovery", digest=self.store.tag(entries))
        return {"operations": entries}

    def propose(self, who, operation, resource, args, run, conversation=""):
        mode = "interactive" if who.role == "host" else "unattended"
        require(caller(operation, mode) == who.role)
        req = Request(
            who.owner,
            run,
            conversation,
            who.rule,
            who.revision,
            mode,
            operation,
            resource,
            args,
        )
        key, _ = self.binding(who, operation, resource)
        row = classify(operation)
        state = "pending" if decision(operation, mode) == "Ask" else "ready"
        ticket = secrets.token_urlsafe(32)
        expires = int(time.time()) + (300 if mode == "interactive" else 86400)
        with self.store.transaction() as db:
            _, _, generation = self.authorize(db, who, req)
            # The same turn cannot be replayed under a different job or payload.
            if row in ("H4", "H5"):
                dedup = self.store.tag(
                    who.owner, row, args["turn_id"] if row == "H4" else run
                )
            elif operation in ("sandbox.render", "sandbox.deliver"):
                dedup = self.store.tag(who.owner, who.rule, run, "S5-delivery")
            elif row in ("K5", "S5"):
                dedup = self.store.tag(who.owner, who.rule, run, operation, resource)
            else:
                dedup = self.store.tag("intent", asdict(req))
            if row == "H4":
                prior = db.execute(
                    "SELECT * FROM actions WHERE dedup=? ORDER BY rowid DESC LIMIT 1",
                    (dedup,),
                ).fetchone()
                if prior:
                    require(
                        prior["expires"] > time.time()
                        and prior["generation"] == generation
                    )
                    require(prior["actor"] == self.store.tag(who.identity, who.role))
                    require(
                        prior["digest"]
                        == self.store.tag(
                            prior["ticket"], generation, prior["expires"], asdict(req)
                        )
                    )
                    require(
                        prior["state"] in ("ready", "sending", "completed", "uncertain")
                    )
                    return {
                        "ticket": prior["ticket"],
                        "state": prior["state"],
                        "expires": prior["expires"],
                    }
            self.clear_expired(db, who, dedup)
            require(
                not db.execute(
                    "SELECT 1 FROM actions WHERE binding=? AND state IN ('sending','uncertain')",
                    (key,),
                ).fetchone()
            )
            scope = self.store.tag(req.run, req.conversation, req.rule, req.revision)
            digest = self.store.tag(ticket, generation, expires, asdict(req))
            sealed = self.store.seal(
                who.owner, "request", ticket, [asdict(req), asdict(who)]
            )
            db.execute(
                "INSERT INTO actions VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,NULL)",
                (
                    ticket,
                    self.store.tag(who.owner),
                    self.store.tag(who.identity, who.role),
                    key,
                    row,
                    mode,
                    scope,
                    digest,
                    dedup,
                    generation,
                    state,
                    expires,
                    sealed,
                ),
            )
            self.log(
                db,
                who,
                state,
                ticket=ticket,
                row=row,
                mode=mode,
                digest=digest,
                target=key,
            )
        return {"state": state, "ticket": ticket, "expires": expires}

    def clear_expired(self, db, who, dedup):
        for item in db.execute(
            "SELECT ticket FROM actions WHERE dedup=? AND state IN ('ready','pending') AND expires<=?",
            (dedup, time.time()),
        ):
            db.execute(
                "UPDATE actions SET state='expired',request=NULL WHERE ticket=?",
                (item["ticket"],),
            )
            self.log(db, who, "expired", ticket=item["ticket"])

    def lookup(self, db, who, ticket):
        item = db.execute(
            "SELECT * FROM actions WHERE ticket=? AND subject=?",
            (ticket, self.store.tag(who.owner)),
        ).fetchone()
        require(item)
        if who.role not in ("approver", "reconciler"):
            require(item["actor"] == self.store.tag(who.identity, who.role))
        return item

    def validate(self, db, who, ticket, state):
        item = self.lookup(db, who, ticket)
        require(item["state"] == state and item["expires"] > time.time())
        payload, principal = self.store.unseal(
            who.owner, "request", ticket, item["request"]
        )
        req = Request(**payload)
        # Approval cannot keep a revoked or expired host credential alive.
        proposer = Principal(**principal)
        require(item["actor"] == self.store.tag(proposer.identity, proposer.role))
        self.verify_actor(proposer)
        if who.role != "approver":
            require(
                who.role == caller(req.operation, req.mode)
                and (who.rule, who.revision) == (req.rule, req.revision)
            )
        else:
            require(
                req.mode == "interactive" and decision(req.operation, req.mode) == "Ask"
            )
        b, conn, generation = self.authorize(db, who, req)
        require(
            generation == item["generation"]
            and item["digest"]
            == self.store.tag(ticket, generation, item["expires"], asdict(req))
        )
        return item, req, b, conn

    def preview(self, who, ticket):
        require(who.role == "approver")
        with self.store.transaction() as db:
            item, req, b, _ = self.validate(db, who, ticket, "pending")
            require(
                req.mode == "interactive" and decision(req.operation, req.mode) == "Ask"
            )
            self.log(db, who, "preview", ticket=ticket, digest=item["digest"])
            return {
                "request": asdict(req),
                "account": b["account"],
                "target": b["peer"]["host"],
                "scope": b["scope"],
                "expires": item["expires"],
                "digest": item["digest"],
            }

    def decide(self, who, ticket, digest, approve):
        require(who.role == "approver" and type(approve) is bool)
        with self.store.transaction() as db:
            item, req, _, _ = self.validate(db, who, ticket, "pending")
            require(
                req.mode == "interactive" and decision(req.operation, req.mode) == "Ask"
            )
            require(secrets.compare_digest(item["digest"], digest))
            state = "ready" if approve else "denied"
            db.execute(
                "UPDATE actions SET state=?,request=? WHERE ticket=?",
                (state, item["request"] if approve else None, ticket),
            )
            self.log(
                db,
                who,
                "approved" if approve else "denied",
                ticket=ticket,
                digest=digest,
            )
        return {"state": state}

    def cancel(self, who, ticket):
        with self.store.transaction() as db:
            item = self.lookup(db, who, ticket)
            require(item["state"] in ("ready", "pending", "sending"))
            state = "uncertain" if item["state"] == "sending" else "cancelled"
            db.execute(
                "UPDATE actions SET state=?,request=NULL WHERE ticket=?",
                (state, ticket),
            )
            self.log(db, who, state, ticket=ticket, digest=item["digest"])
        return {"state": state}

    def dispatch(self, who, ticket):
        require(who.role != "reconciler")
        with self.store.transaction() as db:
            item, req, b, _ = self.validate(db, who, ticket, "ready")
            require(
                not db.execute(
                    "SELECT 1 FROM actions WHERE binding=? AND state IN ('sending','uncertain')",
                    (item["binding"],),
                ).fetchone()
            )
            db.execute("UPDATE actions SET state='sending' WHERE ticket=?", (ticket,))
            self.log(
                db,
                who,
                "intent",
                ticket=ticket,
                row=item["row_id"],
                mode=req.mode,
                digest=item["digest"],
                target=item["binding"],
            )
        transport = Outbound(self, who, ticket)
        try:
            result = ADAPTERS[req.operation].execute(req, b["scope"], transport)
            require(type(result) is dict and len(encode(result)) <= LIMIT)
            with self.store.transaction() as db:
                self.release.current()
                self.verify_actor(who)
                self.validate(db, who, ticket, "sending")
                # Retain only the coordinates needed to verify a later read.
                sealed = self.store.seal(
                    who.owner,
                    "receipt",
                    ticket,
                    [req.operation, req.resource, req.run, req.conversation, result],
                )
                db.execute(
                    "UPDATE actions SET state='completed',result=?,request=NULL WHERE ticket=?",
                    (sealed, ticket),
                )
                self.log(
                    db, who, "completed", ticket=ticket, digest=self.store.tag(result)
                )
            return {"state": "completed", "result": result}
        except Exception:
            # K5 uses only GET until one conditional PUT. A failed readiness
            # check must not permanently disable the next scheduled check.
            # Never infer non-delivery after a write or a process crash.
            state = (
                "not_applied"
                if item["row_id"] == "K5" and not transport.write_started
                else "uncertain"
            )
            with self.store.transaction() as db:
                cursor = db.execute(
                    "UPDATE actions SET state=?,request=NULL WHERE ticket=? AND state='sending'",
                    (state, ticket),
                )
                if cursor.rowcount:
                    self.log(db, who, state, ticket=ticket, digest=item["digest"])
                else:
                    state = self.lookup(db, who, ticket)["state"]
            return {"state": state}

    def saved_result(self, db, who, item):
        require(item["expires"] > time.time() and item["state"] == "completed")
        op, resource, run, conversation, result = self.store.unseal(
            who.owner, "receipt", item["ticket"], item["result"]
        )
        key, b = self.binding(who, op, resource)
        require(key == item["binding"] and caller(op, item["mode"]) == who.role)
        req = Request(
            who.owner,
            run,
            conversation,
            who.rule,
            who.revision,
            item["mode"],
            op,
            resource,
            {},
        )
        b = self.resolved(who, req, b)
        conn = self.connection(db, key)
        generation = ""
        if item["mode"] == "unattended":
            generation = self.active_grant(db, who, key, b)["generation"]
        require(
            self.store.tag(self.release.version, b, conn["version"], generation)
            == item["generation"]
        )
        return result, b, conn

    def retention_status(self, who, ticket):
        from .knowledge import _bank

        require(who.role == "finalizer" and time.time() < who.expires)
        self.verify_actor(who)
        with self.store.transaction() as db:
            item = self.lookup(db, who, ticket)
            require(
                item["state"] == "completed"
                and item["row_id"] == "H4"
                and item["expires"] > time.time()
            )
            result, b, conn = self.saved_result(db, who, item)
            op = identifier(result["operation_id"])
            path = f"/v1/default/banks/{_bank(who.owner)}/operations/{op}"
            self.log(
                db, who, "retention_status", ticket=ticket, digest=self.store.tag(path)
            )
        reply = Outbound(self, who, ticket).send(item, b, conn, "GET", path, None)
        status = reply["status"]
        require(
            reply.get("operation_id") == op
            and status
            in {
                "pending",
                "processing",
                "completed",
                "failed",
                "cancelled",
                "not_found",
            }
        )
        meta = reply.get("result_metadata") or {}
        counts = {
            key: meta.get(key, 0)
            for key in ("unit_ids_count", "extraction_errors_count")
        }
        counts["retry_count"] = reply.get("retry_count", 0)
        for key, value in counts.items():
            if isinstance(value, str) and re.fullmatch(r"[0-9]{1,16}", value):
                value = int(value)
            require(type(value) is int and 0 <= value <= 2**53 - 1)
            counts[key] = value
        if status == "completed" and counts["unit_ids_count"] == 0:
            status = "zero_fact"
        return {"operation_id": op, "status": status, **counts}

    def reconcile(self, who, ticket, evidence, applied):
        # Reconciliation never reissues the affected request or restores approval.
        require(who.role == "reconciler" and type(applied) is bool)
        identifier(evidence)
        with self.store.transaction() as db:
            item = self.lookup(db, who, ticket)
            require(item["state"] == "uncertain")
            state = "completed" if applied else "not_applied"
            db.execute(
                "UPDATE actions SET state=?,request=NULL WHERE ticket=?",
                (state, ticket),
            )
            self.log(
                db,
                who,
                "reconciled_" + state,
                ticket=ticket,
                digest=self.store.tag(evidence),
            )
        return {"state": state}

    def receipt(self, who, ticket):
        with self.store.transaction() as db:
            item = self.lookup(db, who, ticket)
            result = {"state": item["state"]}
            if item["result"] and who.role not in ("approver", "reconciler"):
                result["result"], _, _ = self.saved_result(db, who, item)
            self.log(db, who, "receipt", ticket=ticket)
            return result


class Outbound:
    """Only this object decrypts an enrolled service credential."""

    def __init__(self, authority, who, ticket):
        self.authority = authority
        self.who = who
        self.ticket = ticket
        self.write_started = False

    def check(self, method, path, body):
        authority = self.authority
        authority.release.current()
        authority.verify_actor(self.who)
        with authority.store.transaction() as db:
            item, req, b, conn = authority.validate(
                db, self.who, self.ticket, "sending"
            )
            authority.log(
                db,
                self.who,
                "send" if method != "backup" else "backup",
                ticket=self.ticket,
                row=item["row_id"],
                mode=req.mode,
                digest=authority.store.tag(method, path, body),
                target=item["binding"],
            )
        return item, b, conn

    def __call__(self, method, path, body):
        item, b, conn = self.check(method, path, body)
        return self.send(item, b, conn, method, path, body)

    def send(self, item, b, conn, method, path, body):
        release, version, credential = self.authority.store.unseal(
            self.who.owner,
            "credential",
            item["binding"] + conn["version"],
            conn["encrypted"],
        )
        require(
            release == self.authority.release.version
            and version == b["credential_version"]
        )
        self.write_started |= method != "GET"
        response = transmit(b["peer"], method, path, body, credential)
        require(credential.encode() not in encode(response))
        return response

    def backup(self, resource, policy_revision, captured):
        item, b, _ = self.check("backup", resource, captured)
        require(
            item["row_id"] == "K5"
            and b["resource"] == resource
            and b["scope"]["policy"] == policy_revision
        )
        return self.authority.store.backup(self.ticket, self.who.owner, captured)
