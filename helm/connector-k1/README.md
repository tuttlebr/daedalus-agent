# Kubernetes status connector

This standalone Helm release serves a single `kubernetes.status` binding
through a Unix socket. The [permission service](../../docs/connector-permissions.md)
verifies the signed release at startup and before use. The chart runs one
writer for the SQLite journal. Keep the claim and key across upgrades.

## Prepare the release

Verify the signed inventory and all 44 decisions with the pinned image.
Check the binding against the Deployment UID, API Service, trusted CA and
caller registry. Use a separate values file with `enabled: true`, the
digest-pinned `image` and the verifier's `release_sha256` as `reviewSha256`.
The chart derives the suffix below from its first 16 hex characters.

Create the following Secrets outside Helm. Keep credential contents, private
release data and client tokens out of the values file and source control.

| Secret name                              | Required files                                                                                                                       |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `daedalus-connector-k1-release-<suffix>` | The signed release directory, including the exact design, inventory, builds, bindings, review and signature files                    |
| `daedalus-connector-k1-trust-<suffix>`   | Separately provisioned `trust.json` and the reviewed API server `ca.crt`                                                             |
| `daedalus-connector-k1-store`            | An owner-protected 32-byte random database key named `key`                                                                           |
| `daedalus-connector-k1-clients`          | `clients.json` matching the [caller contract](../../docs/connector-permissions.md#provision-trusted-clients) for host and enrollment |

Keep the signing key on the owner's machine. Make the release, trust and
store Secrets immutable. Generate distinct caller credentials and store
only their hashes and registration metadata in the client registry. Rotate
the registry before the caller expiry, after settling outstanding tickets.

## Deploy in two stages

Set `context` explicitly. Run from this chart directory. Render first and
compare both network policies, the ServiceAccount and the two RBAC objects
with the reviewed boundary. Check that the image, CA and boundary digests
match the release inputs. Verify the claim's storage class supports local
file locking. Create the claim only at initial installation.

```bash
helm template daedalus-connector-k1 . -n daedalus -f "$values"
kubectl --context "$context" -n daedalus create -f claim.yaml
helm --kube-context "$context" -n daedalus install daedalus-connector-k1 . --atomic
```

The first stage installs only access rules. Check the effective permissions
and Cilium policy before enabling the workload. The service account must be
able to get only the named Deployment among application resources. Check
that the workload selector does not match any Service.

```bash
helm --kube-context "$context" -n daedalus upgrade daedalus-connector-k1 . \
  -f "$values" --atomic --wait
```

Verify the live image digest and TLS peer, then exercise the
[status command](https://github.com/tuttlebr/daedalus-monorepo/blob/main/docs/service-integration.md#verify-a-connector-status-read).
Keep this release separate from the application chart. A status request
does not change chat, scheduler or retention routing.

To roll back, pause calls and resolve outstanding receipts. Save a consistent
database backup and preserve the separate key. Use Helm history to find
the access-only revision and roll back to that revision. Confirm the Pod
has stopped and the claim is bound. Recheck client paths and verify the
journal before resuming. Never discard the journal to retry a request.
