"""Private state for the single permission service. No Agent or worker mounts."""

import hashlib
import hmac
import os
import secrets
import sqlite3
import time
from contextlib import contextmanager
from pathlib import Path

from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.hashes import SHA256
from cryptography.hazmat.primitives.kdf.hkdf import HKDF

from .contract import decode, encode, require

SCHEMA = """
CREATE TABLE IF NOT EXISTS metadata(check_key TEXT PRIMARY KEY);
CREATE TABLE IF NOT EXISTS connections(
    binding TEXT PRIMARY KEY, version TEXT NOT NULL, release TEXT NOT NULL, encrypted BLOB NOT NULL, expires INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS grants(
    binding TEXT, rule TEXT, revision TEXT, generation TEXT, sources TEXT, issued_ms INTEGER, expires INTEGER,
    PRIMARY KEY(binding,rule)
);
CREATE TABLE IF NOT EXISTS actions(
    ticket TEXT PRIMARY KEY, subject TEXT, actor TEXT, binding TEXT, row_id TEXT, mode TEXT,
    scope TEXT, digest TEXT, dedup TEXT, generation TEXT, state TEXT, expires INTEGER,
    request BLOB, result BLOB
);
CREATE UNIQUE INDEX IF NOT EXISTS once_only ON actions(dedup)
    WHERE state IN ('pending','ready','sending','uncertain','completed');
CREATE INDEX IF NOT EXISTS in_flight ON actions(binding,state);
CREATE TABLE IF NOT EXISTS audit(
    seq INTEGER PRIMARY KEY, at INTEGER, subject TEXT, release TEXT, ticket TEXT,
    row_id TEXT, mode TEXT, event TEXT, digest TEXT, target TEXT, actor TEXT
);
CREATE TRIGGER IF NOT EXISTS immutable_event BEFORE UPDATE ON audit
BEGIN SELECT RAISE(ABORT, 'journal is append only'); END;
CREATE TRIGGER IF NOT EXISTS retain_event BEFORE DELETE ON audit
BEGIN SELECT RAISE(ABORT, 'journal is append only'); END;
CREATE TABLE IF NOT EXISTS backups(
    ticket TEXT PRIMARY KEY, subject TEXT, digest TEXT, encrypted BLOB
);
"""


class Store:
    def __init__(self, path, key):
        require(len(key) == 32)
        self.key = key
        self.path = Path(path)
        require(
            not self.path.is_symlink() and self.path.parent.stat().st_mode & 0o077 == 0
        )
        fd = os.open(self.path, os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
        os.close(fd)
        require(self.path.stat().st_mode & 0o077 == 0)
        db = self.open()
        try:
            db.executescript(SCHEMA)
            with self.transaction() as tx:
                proof = self.tag("database")
                rows = tx.execute("SELECT check_key FROM metadata").fetchall()
                if rows:
                    require(len(rows) == 1 and hmac.compare_digest(rows[0][0], proof))
                else:
                    tx.execute("INSERT INTO metadata VALUES (?)", (proof,))
        finally:
            db.close()

    def open(self):
        db = sqlite3.connect(self.path, timeout=5, isolation_level=None)
        db.row_factory = sqlite3.Row
        db.execute("PRAGMA synchronous=FULL")
        db.execute("PRAGMA recursive_triggers=ON")
        return db

    @contextmanager
    def transaction(self):
        db = self.open()
        try:
            db.execute("BEGIN IMMEDIATE")
            yield db
            db.commit()
        finally:
            db.close()

    def tag(self, *parts):
        return hmac.new(self.key, encode(parts), hashlib.sha256).hexdigest()

    def cipher(self, owner, kind):
        key = HKDF(
            algorithm=SHA256(),
            length=32,
            salt=None,
            info=encode(["daedalus-connectors-v1", owner, kind]),
        ).derive(self.key)
        return AESGCM(key)

    def seal(self, owner, kind, key, data):
        nonce = secrets.token_bytes(12)
        return nonce + self.cipher(owner, kind).encrypt(
            nonce, encode(data), key.encode()
        )

    def unseal(self, owner, kind, key, blob):
        return decode(
            self.cipher(owner, kind).decrypt(blob[:12], blob[12:], key.encode())
        )

    def quarantine(self, release):
        # Only the process holding the exclusive service lock can recover.
        with self.transaction() as db:
            db.execute(
                """INSERT INTO audit(at,subject,release,ticket,row_id,mode,event,digest,target,actor)
                SELECT ?,subject,?,ticket,row_id,mode,'uncertain',digest,binding,actor
                FROM actions WHERE state='sending'""",
                (int(time.time()), release),
            )
            db.execute("UPDATE actions SET state='uncertain' WHERE state='sending'")

    def backup(self, ticket, owner, snapshot):
        sealed = self.seal(owner, "backup", ticket, snapshot)
        with self.transaction() as db:
            db.execute(
                "INSERT INTO backups VALUES(?,?,?,?)",
                (ticket, self.tag(owner), self.tag(snapshot), sealed),
            )
        with self.transaction() as db:
            row = db.execute(
                "SELECT * FROM backups WHERE ticket=? AND subject=?",
                (ticket, self.tag(owner)),
            ).fetchone()
            copy = self.unseal(owner, "backup", ticket, row["encrypted"])
            require(self.tag(copy) == row["digest"] == self.tag(snapshot))
            return copy

    def log(
        self,
        db,
        version,
        principal,
        event,
        ticket="",
        row="",
        mode="",
        digest="",
        target="",
    ):
        db.execute(
            "INSERT INTO audit(at,subject,release,ticket,row_id,mode,event,digest,target,actor) VALUES(?,?,?,?,?,?,?,?,?,?)",
            (
                int(time.time()),
                self.tag(principal.owner),
                version,
                ticket,
                row,
                mode,
                event,
                digest,
                target,
                self.tag(principal.role, principal.identity),
            ),
        )
