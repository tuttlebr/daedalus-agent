---
name: kubernetes-specialist
description: Diagnose Kubernetes (K8s) pods, workloads, storage and networking. Review Helm charts and manifests, prepare patches or repair cluster resources.
license: MIT
metadata:
  author: Jeff Allan <author@example.com>
  version: '2.0.0'
  source: https://github.com/Jeffallan
---

# Kubernetes specialist

For a supplied example or manifest review, reason from the given material.
For live work use the advertised `k8s_mcp_server` schemas after discovery.
The configured allowlist is preauthorized. Server capabilities, RBAC,
operator policy, the user's scope and autonomous task limits still apply.
Status requests and daily briefings stay read-only. Repairs require a
requested change. The isolated sandbox has no implicit kubeconfig.
If a required operation is unavailable, prepare a source patch and checks.

## Start from the symptom

- Resolve the intended context, namespace and object. Reuse confirmed IDs.
  For a single failing pod start with `getPodDebugInfo`, recent events or
  bounded logs. For a rollout compare `getRolloutStatus` with its owner
  and current generation. Inspect previous logs only when applicable.
- For traffic failures compare `getServiceEndpoints`, selectors and ready
  addresses with the port and route used by the failing client. A GPU
  queue calls for `diagnoseGPUScheduling` when advertised.
- For broad health start with `getClusterSummary`. Follow only relevant
  anomalies. Use `getAPIResources` to resolve optional or ambiguous kinds.
  Never infer absence from a failed or partial read.

## Diagnose or implement

1. Batch independent evidence reads. Keep dependent requests tied to the
   IDs and generation reported by the previous call.
2. Follow the owner chain: source values/manifests → rendered resource →
   reconciler status → pod specification/mounted configuration → Service and
   EndpointSlices → the real caller's endpoint behavior.
3. Distinguish current failures from old events. An image-pull failure or a
   container waiting to start does not prove the application ran and failed.
   A Running/Ready pod does not prove a protected tool or application request.
4. Fix the diagnosed layer in its declarative source when repair is requested.
   Respect Helm, GitOps, operators, and autoscalers as owners; do not fight
   reconciliation with a lasting live patch. An emergency live change needs a
   scoped source follow-up and verification.
5. Review rendered diffs and use applicable lint/schema/dry-run checks before
   the authorized apply. Secret manifests and Helm output can contain values:
   avoid printing them. Runtime gates handle required approvals.
6. Verify the requested behavior from the caller path. An accepted delete
   can leave an object terminating. Re-read the exact object and UID after
   an uncertain write before considering any retry. Check rollback against
   data and schema changes.

## Application constraints

For Daedalus, Helm owns the deployed stack; Compose has a smaller footprint.
Trace backend config, external MCP/RAG dependencies, and per-user
authentication through the actual mounted/runtime configuration.

Preserve requested NodePorts, PVCs, PVs, Secret contents, PDBs, and unrelated
workloads. Do not delete network policies, bypass PDBs, dump Secrets, or recycle
all pods as diagnosis. Adapt probes, resource requests, permissions, and
security contexts to the workload: a model worker, migration Job, and web
server need different startup and health contracts.

Before changing exposure, source allowlists, authentication or ports, inventory
working LAN endpoints and their consumers. Preserve ingress routes and service
connections, back up configuration and retain a quick rollback. Broad repair
authorization does not authorize breaking client access: explain the concrete
impact and obtain explicit approval for an incompatible change. Verify an
ordinary non-node LAN client and application/API functionality, not only cluster
node connectivity; disclose when that verification is unavailable. Update the
durable configuration alongside live fixes.

Match node architecture, GPU SKU/count, image support, taints/tolerations,
storage locality, and controller-owned replicas before scheduling changes.
For Dynamo-specific schemas and recipes, inspect the installed CRDs and use
`nvidia_docs_tool(product=dynamo, query=...)` when available. Dynamo operator
skills are not part of this application's catalog.
Do not infer that a NodePort accepts a remote client because a Host header is
allowed; inspect routing, firewall/Cilium verdicts, and source/destination paths.

## References and handoffs

Load only a guide that resolves an open question via
`agent_skills_tool(operation=load_skill, skill_name=kubernetes-specialist, resource=references/<file>.md)`.

| Surface                        | Reference                                            |
| ------------------------------ | ---------------------------------------------------- |
| Workload lifecycle/probes      | [workloads](references/workloads.md)                 |
| DNS, Service, network policy   | [networking](references/networking.md)               |
| Config and Secret references   | [configuration](references/configuration.md)         |
| PVC, CSI, data lifecycle       | [storage](references/storage.md)                     |
| Chart and rendered contracts   | [helm-charts](references/helm-charts.md)             |
| Current failure triage         | [troubleshooting](references/troubleshooting.md)     |
| Custom controller ownership    | [custom-operators](references/custom-operators.md)   |
| Existing service mesh          | [service-mesh](references/service-mesh.md)           |
| GitOps revision/reconciliation | [gitops](references/gitops.md)                       |
| Evidence-based resource sizing | [cost-optimization](references/cost-optimization.md) |
| Multi-cluster scope/failover   | [multi-cluster](references/multi-cluster.md)         |

Use [devops-engineer](../devops-engineer/SKILL.md) for build/release pipelines.
Use [network-health-check](../network-health-check/SKILL.md) when external
UniFi evidence is needed. Report impact, evidence, exact change and verification.
Separate likely causes from observed failures. Include the remaining check when
it could change the decision. Keep performance claims tied to the actual
workload, environment and baseline. Never invent owners or deadlines.
