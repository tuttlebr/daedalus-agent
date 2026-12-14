---
name: unifi-network-setup
description: Configure or troubleshoot the UniFi MCP connector, controller access, bearer authentication, TLS and endpoint reachability.
metadata:
  author: Brandon Tuttle <tuttlebr@duck.com>
  version: 2.0.0
---

# UniFi connection setup

Diagnose the connection from Daedalus to the UniFi integration API. For a
configuration review, use the supplied settings and keep changes proposed.
For a repair, trace the first failing connection before changing either side.

## Establish the failing boundary

1. Reuse the endpoint/site context and error already observed. Inspect the
   registered `unifi_mcp_server` schema when available; an absent tool is not
   proof that the controller is down.
   Daedalus exposes UniFi reads only; connector repairs require an operator
   environment. Prepare a source diff without treating the sandbox as that host.
2. If only connection discovery is offered, use it first. Reuse or attempt
   one bounded `getInfo` read, then `listSites` on success. Keep the site
   UUIDs. If both passed, proceed to the requested site read before proposing
   changes to a working connection.
3. Distinguish MCP connection/authentication, controller authentication/TLS,
   controller reachability, and unsupported API/version errors. Do not retry
   unchanged access failures or ask for a token in chat.

For configuration work, inspect these owner surfaces through repository tools
or an available operator checkout:

| Boundary                               | Source of truth                                                                                        |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| Daedalus endpoint and MCP bearer token | `UNIFI_MCP_SERVER`, `UNIFI_MCP_TOKEN`; `backend/tool-calling-config.yaml` and deployment Secret wiring |
| Remote server/chart                    | daedalus-context `unifi-network-mcp/` and `helm/unifi-network-mcp-server/`                             |
| Controller integration API             | server-side `UNIFI_BASE_URL`, `UNIFI_API_KEY`; base path `/proxy/network/integration`                  |
| Controller/credential lock             | `UNIFI_FIXED_CONTROLLER=true` in the server deployment                                                 |
| TLS and reachability                   | trusted CA, server egress, Service/EndpointSlices, caller network policy                               |

Never print Secret data, read private environment files into model context, or
put credentials in commands, tool arguments, generated files, or memory.
Operators provision values through the existing Secret-backed deployment path.
Ask only for nonsecret missing context, such as the intended endpoint or site.

## Prepare and verify the repair

Use [devops-engineer](../devops-engineer/SKILL.md) for delivery/configuration
changes and [kubernetes-specialist](../kubernetes-specialist/SKILL.md) for
Service or policy diagnosis. Select the owning repository's documented deploy
command after inspecting it; do not invent a script path or reinstall a desktop
client. Keep TLS verification enabled. For a private CA verify the hostname
and the operator's `UNIFI_CONTROLLER_CA_FILE` trust configuration.

Prepare the exact endpoint, Secret-reference or network-policy diff. Check
affected consumers first and retain a backup and rollback. Preserve working
client access. Get explicit approval before breaking compatibility. Apply
authorized fixes in the durable source as well as the running system. Verify
changed LAN paths from an ordinary non-node client through the application.

The server's `/livez` and `/readyz` prove local process health.
`/dependencyz` checks the controller; an authenticated `getInfo` tool result
proves the application path. Finish with `listSites`, then hand off to
[unifi-network](../unifi-network/SKILL.md) or
[network-health-check](../network-health-check/SKILL.md) using the confirmed
site. Report source validation, rollout, and successful reads separately.
