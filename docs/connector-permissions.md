# Connector permissions

The optional permission service owns the connector credentials, policy and
dispatch journal. It runs as a separate Python process with a private Unix
socket. Before enrolling credentials or enabling discovery or dispatch,
verify the release owner's signature on the complete [monorepo matrix](https://github.com/tuttlebr/daedalus-monorepo/blob/main/docs/service-connections.md#draft-approval-matrix).

## Trace an operation

The trusted host authenticates to [the socket](../connectors/server.py).
Its identity fixes the owner and caller role. A scheduled identity also
fixes the rule and revision. The client names an operation and resource.
[Policy](../connectors/policy.py) determines the row and mode. The client
cannot supply a URL, headers, policy decision or adapter code.

[The authority](../connectors/authority.py) resolves the signed binding,
checks the connection and validates the arguments with the adapter.
It stores an encrypted proposal and returns a ticket.

- **Allow** returns a ready ticket. Only the proposing caller can spend it.
- **Ask** waits up to five minutes. The owner uses a separate approval
  credential to preview the saved request, account, target, scope and expiry.
  A decision covers exactly the displayed digest. The host or approver may
  dispatch an approved ticket once. The interactive run stops at the ticket.
  The existing MCP card cannot approve or resume it.
- **Grant** requires a live unattended grant for that owner, operation,
  resource, rule and revision. Each grant replacement invalidates queued work.
- **Deny** and unknown operations cannot dispatch. The catalog exposes only
  connected operations for the caller's role.

A transaction reserves the action and records intent before outbound I/O.
The adapter constructs the method, path and body. Each send rechecks the
release, callers, connection and grants. [Transport](../connectors/transport.py)
connects to the approved IP, verifies TLS against the approved host, rejects
redirects and bounds responses. Service tokens stay outside the model loop.

A lost response permits a receipt read. An unresolved effect blocks another
dispatch on the binding. Reconciliation requires independent evidence.
A confirmed K5 failure before the first write permits a later maintenance
cycle. A crash during dispatch always requires reconciliation.

## Prepare a candidate release

Use Python 3.12 in the Agent checkout. No credentials, service calls or
signing keys are required for the offline suite.

```sh
uv run --no-project --python 3.12 --with-requirements connectors/requirements.txt python -m unittest discover -s connector_tests
docker build -t daedalus-authority:review connectors
```

Prepare a private release directory with these files.

1. Copy the exact monorepo `docs/service-connections.md` to `service-connections.md`.
2. In `builds.json`, map `authority_image`, `runtime`, `worker`, `frontend`,
   `scheduler` and `egress` to lowercase 64-character SHA-256 digests of the
   candidate images and egress configuration. Deployment admission must
   independently match the artifacts to those digests.
3. In `bindings.json`, list each permitted owner, operation and resource
   once. Use the real provider account ID and a credential version identifier.
   Store no tokens. See the [infrastructure](../connector_tests/test_infrastructure.py),
   [Sandbox](../connector_tests/test_sandbox.py) and [knowledge](../connector_tests/test_knowledge.py)
   fixtures for the exact scope and argument shapes. One synthetic entry
   for an existing memory bank looks like this.

```json
{
  "owner": "alice",
  "resource": "chat-memory",
  "operation": "hindsight.retain_turn",
  "account": "test-account",
  "credential_version": "v1",
  "peer": {
    "host": "memory.example.test",
    "address": "192.0.2.1",
    "port": 443
  },
  "scope": {
    "owner": "alice",
    "rule": "chat-memory",
    "revision": "v1",
    "source": "chat",
    "retention_days": 30,
    "enabled": true,
    "bank_exists": true
  }
}
```

Generate the candidate inventory from these files. The command adds the
digest of the authority source and dependency lock. It cannot approve a release.

```sh
uv run --no-project --python 3.12 --with-requirements connectors/requirements.txt python -m connectors inventory "$release" > "$release/inventory.json"
```

### Sign a release

The release owner signs the entire review once. This signature covers all
five connectors and all 44 decisions, including denials. The manifest,
resource bindings and builds are covered through the inventory digest.
A release signature cannot approve an individual action or grant a job access.

From the monorepo root, generate a new private template for the exact
inventory. Set `release` to the absolute path of the candidate directory.

```bash
(umask 077 && set -C && python3 scripts/connector_audit.py "$release/inventory.json" --template > "$release/review.json")
```

Follow the [audit procedure](https://github.com/tuttlebr/daedalus-monorepo/blob/main/docs/service-connections.md#audit-and-release-evidence).
Each record starts blocked. Keep its `decision`, reference the evidence in
`report` and `owner_review`, and set `verdict` to `pass` only after the check
succeeds. Set `expires` to a future integer Unix timestamp in seconds.
Check the exact artifact digests and evidence before signing.

On the owner's workstation, set `key` to the private Ed25519 PEM file.
This Bash example requires OpenSSL 3 and jq. It refuses to overwrite an
existing signature.

```bash
(
  set -euo pipefail
  set -C
  umask 077
  cmp docs/service-connections.md "$release/service-connections.md"
  python3 scripts/connector_audit.py "$release/inventory.json" "$release/review.json"
  signature=$(openssl pkeyutl -sign -rawin -inkey "$key" -in "$release/review.json" | openssl base64 -A)
  jq -n --arg owner "$signature" '{owner: $owner}' > "$release/signatures.json"
)
```

The signature covers the exact bytes of `review.json`, including whitespace.
Both `signatures.json` and the separate read-only trust file have exactly one
key, `owner`. The signature value is the Base64 encoding of the 64-byte
signature. The trust value is the Base64 encoding of the 32-byte raw Ed25519
public key. Provision that key through the deployment configuration outside
the release. Never copy the private signing key to the service.
[Verification](../connectors/release.py) runs at startup and during use.

### Verify before stopping a workload

Run the following check with the candidate authority image pinned by digest.
Mount the release and trusted public keys separately and read-only. This
step needs no provider credentials, database or network.

```sh
docker run --rm --network none --read-only --cap-drop ALL \
  --mount "type=bind,src=$release,dst=/release,readonly" \
  --mount "type=bind,src=$trust,dst=/trust.json,readonly" \
  "$authority_image" verify /release --trust /trust.json
```

On success, compare the returned review digest and binding count with the
approved candidate. Expect 44 decisions even if the first rollout uses a
single binding. A failed check leaves the current workloads serving. Verify
the deployment digests, caller registrations, storage and approved egress
separately. The command has no deployment or enrollment capability.

## Provision trusted clients

Run one authority per private database with a dedicated UID and socket
group. Mount the reviewed release and client registry read-only. Keep the
database directory at mode 0700 on a persistent filesystem with SQLite
locking. Provide 32 random bytes in an owner-only key file on a separate
secret mount. Protect and back up the key and database separately. A
replacement key cannot open the existing database.

Use an independent random token per caller and owner, 43 to 128 printable
ASCII characters without spaces. In `clients.json`, map the lowercase SHA-256
hex digest of each token to an object with `owner`, `role` and integer
`expires` in Unix seconds. Add `rule` and `revision` only for scheduled
roles and the finalizer. Replace the registry atomically to revoke a caller.
Mount only that caller's token files alongside the socket in its own protected
directory. Use regular files without symlinks. Keep the directory unwritable
by clients. Give no mount to the OpenShell worker. Keep network policy,
storage and queues separate from the legacy deployments.

After the audit, the authority entry point takes these arguments in the
image or in a Python environment with the locked dependencies.

```sh
python -m connectors serve --socket "$run/authority.sock" --clients "$clients" \
  --release "$release" --trust "$trust" --key "$key" --database "$state/authority.db"
```

The service refuses an existing socket. After an unclean exit, verify the old
process is stopped before replacing the socket. Keep the database so startup
can quarantine incomplete sends.

### Caller roles

| Role                            | Contract                                                                                                                                                                                       |
| ------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `enrollment`                    | Connect a binding with `operation`, `resource`, Unix `expires` and a scoped bearer `credential` from protected stdin. Omit the credential for a local report. Rotation invalidates old grants. |
| `settings`                      | Grant with `operation`, `resource`, `rule`, `revision` and Unix `expires`. Revoke by operation, resource and rule. Either settings or enrollment can disconnect an operation and resource.     |
| `host`                          | Use the catalog and propose interactive requests for a trusted run and conversation. Read receipts using the original identity.                                                                |
| `approver`                      | Preview, decide, dispatch or cancel an owner's exact action. Protect the approval token separately from the host.                                                                              |
| `scheduler`, `repair`, `report` | Perform scoped reads and H5 observations, K5 repair or S5 reporting respectively. Pass the matching rule and revision. A repair proposal also requires cluster and namespace limits.           |
| `finalizer`                     | Submit eligible H4 turns and read their status. The token identifies the settings revision.                                                                                                    |
| `reconciler`                    | Resolve an uncertain ticket with an evidence reference and a boolean `applied`. This never reissues the operation.                                                                             |

Use the local client from an authenticated owner session. Send a single
JSON object on stdin. Use `{"ticket":"…"}` for preview, dispatch, cancellation
or receipt. For a decision supply `ticket`, the digest from that preview and
a boolean `approve`. Never take an approval digest from chat.

```sh
python -m connectors call --socket "$run/authority.sock" --owner "$owner" \
  --token-file "$approver_token_file" preview < "$ticket_file"
```

### Workload contracts

- [Interactive host](../builder/runtime/src/worker/connectors.rs) uses
  `DAEDALUS_CONNECTOR_AUTHORITY_DIR`, Rust preparation, authenticated internal
  requests and `DAEDALUS_AGENT_BOUNDARY=openshell`. Use a dedicated minimal
  configuration with one explicit HTTPS model endpoint ending in `/v1`.
  Enforce its destination at the gateway and in egress policy. The runtime
  disables the legacy tool executor, mixed routing alias and proxy routes.
- [Chat retention](../frontend/server/chat/retentionAuthority.ts) uses
  `DAEDALUS_RETENTION_AUTHORITY_DIR` and resource `chat-memory`. The host
  and finalizer each read `<sha256(owner)>.token` from their **own** directory.
  The separate retention queue records a reference, then a ticket. It reloads
  completed chat data from the trusted journal. A new grant cannot authorize
  a turn finalized during opt-out. Drain and reconcile the old queue first.
- [Jobs](../builder/autonomous_agent/src/autonomous_agent/connector_jobs.py)
  use `DAEDALUS_JOB_AUTHORITY_DIR`. Name owner-only plan files `<key>.json`
  and credentials `<key>.<role>.token`. The key is the lowercase SHA-256 hex
  digest of compact UTF-8 JSON `[owner,rule]`. Use the saved rule ID or
  `cluster@maintenance` for K5 and the charter's settings revision. A plan
  contains `owner`, `kind`, `rule`, `revision`, `operation`, `resource` and
  `args`. Repairs add `limits` with `cluster` and `namespace`. A separate
  `memory_resource` requires H5 permission and the saved memory tool.
- Sandbox scope may bind `run` and `attempt` to `$run` and `conversation` to
  `$conversation`. A report client can resolve `$verified` only for a digest,
  attempt or writer and collector receipts from its trusted run-specific
  `facts` record. Include `run` in those facts. Each `source_grants` entry
  must identify a unique connected read resource with a live grant for
  the same rule revision. Replacing a source grant invalidates the report grant.

## Limits before cutover

- GitHub reads a pinned commit. Branch creation and conditional file writes
  require an existing owner fork and provider-enforced protections.
- Kubernetes returns selected workload status and log counts. It supports
  bounded nonproduction scale and conditional CPU request reduction on a
  stalled Deployment. K5 verifies a stored backup, disruption budget, UID,
  resource version and subsequent service readiness. Separate prerequisite
  reads cannot guarantee continuous readiness. Test actual application and
  non-node LAN paths before rollout. No shell or arbitrary manifest is exposed.
- The Sandbox adapters cover static checks, offline execution, individual
  v2 operations and checked files. A v2 submission requires a later status
  check. Use `{"local":"run-document"}` as the peer and `run-document` as
  the profile for saved HTML. The scheduler verifies the exact rendered
  bytes before committing them to the owner's run. Dynamic text and custom
  writers need a trusted planner and verified receipts. Remote delivery needs
  an authenticated receiver for `/v1/publications/chat` or `/v1/publications/report`.
- Context requires a reviewed receiver for `/v1/context/search` and
  `/v1/context/ingest` with filtering before retrieval. Direct Milvus
  access cannot satisfy this contract. Hindsight requires an existing bank,
  an enforced retention lifecycle and reviewed background destinations.
  Implicit provisioning and preference correction remain blocked.
- Before production, integrate owner settings and approvals, provision the
  isolated workloads, enforce migration state in every consumer, and qualify
  redirects, provider failure, revocation, cleanup and rollback. Do not mix
  old and new consumers on a queue or switch individual flags on the site.

The [private store](../connectors/store.py) encrypts credentials, proposals,
receipts and backups by owner and purpose. Audit events use keyed identifiers
and digests. SQLite triggers reject journal edits through normal connections.
Restrict storage access and configure independent audit export, monitoring,
expiry and deletion before enabling production. On failure, stop admissions,
revoke affected grants, reconcile tickets and restore the last audited
configuration. Restoring an older database can re-enable a spent action.
