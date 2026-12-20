---
name: unifi-network-setup
description: Diagnose UniFi MCP connector, bearer authentication, TLS and controller access.
metadata:
  author: Brandon Tuttle <tuttlebr@duck.com>
  version: 2.0.0
---

# UniFi connection setup

Reuse observed errors. Discover `unifi_mcp_server` if needed. Try one bounded
`getInfo`, then `listSites` and the requested read using the returned site UUID.
A missing tool says nothing about controller health. A 401 alone cannot
identify which hop denied access. Check the error source before attributing
it to MCP or the controller. Stop unchanged failures.

Trace the first failed step before proposing a repair.

- Check `UNIFI_MCP_SERVER`, `UNIFI_MCP_TOKEN`, `backend/tool-calling-config.yaml`
  and Secret references for endpoint and MCP authentication.
- In daedalus-context inspect `unifi-network-mcp/` and its `chart/`.
  Check Service selectors, EndpointSlices,
  caller policy, DNS and server egress. `/livez` and `/readyz` check the process.
  `/dependencyz` checks controller access.
- Check server-side `UNIFI_BASE_URL`, `/proxy/network/integration`,
  `UNIFI_API_KEY`, supported API version, hostname and `UNIFI_CONTROLLER_CA_FILE`.
  Respect `UNIFI_FIXED_CONTROLLER=true` and TLS verification. Keep secrets in
  the deployment store, out of chat, commands, files and memory.

Daedalus exposes reads only. Provide an endpoint, Secret-reference or policy
diff for operator review. Apply only authorized repairs from the owning
checkout using its documented deployment path. Inventory consumers and back
up settings for rollback. Preserve LAN access, ports, ingress and service
connections. Get approval for any compatibility break. Update durable and
running settings. Verify changed paths from a non-node LAN client. Report
source validation, rollout and authenticated application reads separately.
