---
name: unifi-network
description: Inspect UniFi inventory, identify clients by MAC or IP, trace attachments, propose device names and naming rules or plan configuration changes.
metadata:
  author: Brandon Tuttle <tuttlebr@duck.com>
  version: 2.1.0
---

# UniFi Network

Use the registered `unifi_mcp_server` reads after discovery. For an example
using supplied inventory, answer from that evidence. A product lookup, a
health check and a proposed change need different evidence.

## Resolve the target

1. Inspect the exposed tool schemas. Use their exact names and fields, including
   any host prefix. `getInfo` verifies an authenticated controller read.
2. Use `listSites` and retain the returned site UUID. Reuse a confirmed site;
   ask only if several sites match and the request does not identify one.
3. Carry `siteId` through every scoped call. Resolve device, client, network,
   Wi-Fi, and policy IDs from current responses; names, MACs, and UUIDs are
   different identifiers.
4. For unfamiliar operations or response limits, load [network-tools](references/network-tools.md) through
   `agent_skills_tool(operation=load_skill, skill_name=unifi-network,
resource=references/network-tools.md)` for the operation families.

## Read efficiently

Start with the narrowest useful list or detail call. Page lists using the
returned `offset`, `count` and `totalCount`. Advance by the actual count.
Stop on an empty or repeated page before the total and report partial results.
Use supported filters. Parallelize independent reads once site and IDs are known.
A capped page, failed call, or compacted result cannot establish an exact count
or absence; retrieve missing rows with `tool_output_retriever_tool` when needed.

The response body is the integration API's JSON, with MCP errors on failures.
Check the actual response; do not require a legacy `success` envelope.
Use the schema's state, feature, interface, and firmware fields. Do not invent
device categories, traffic-flow history, alarms, or dashboard summaries that
this server does not expose.

For a health report, hand off to
[network-health-check](../network-health-check/SKILL.md) with the site and
completed reads. For a connector failure, use
[unifi-network-setup](../unifi-network-setup/SKILL.md).

## Identify connected products and locations

For a MAC/IP lookup, unknown client, device inventory, or naming convention,
load [client-identification](references/client-identification.md) with
`agent_skills_tool(operation=load_skill, skill_name=unifi-network,
resource=references/client-identification.md)`.

Join `uplinkDeviceId` to an adopted device in the same site. Reuse that
inventory across clients. For product research use `perplexity_search_tool`
and `webscrape_tool` with public model clues only. Keep full MACs, IPs,
hostnames and room labels private. Skip vendor attribution for locally
administered addresses. An address-block
vendor can be the radio/module supplier; it does not identify the finished
product. Distinguish confirmed identity, likely matches, and unresolved devices.
Report network attachment separately from a confirmed physical room. Propose
names from supported facts; applying them follows the write boundary below.

## Prepare a requested change

Read the target through the available tools and prepare the intended change,
affected IDs, and verification read. When current reads omit the needed
configuration, obtain a supplied nonsecret export or explain the evidence gap.
Do not invent firewall, VPN-session, detail, or mutation tools from the remote
server's documentation. Execution requires a separately available authorized
write capability; provide the proposal and say which action remains unexecuted.

If such a capability is explicitly supplied, inspect its actual mutation schema
and honor the existing task scope and runtime gate. Calling a mutation is an
execution attempt, not a preview. The integration server does not supply the
legacy plugin's `confirm=true` protocol or category policy flags.

For PATCH, send only intended fields. For PUT, preserve required unchanged
fields according to its full replacement schema. Never copy a redacted secret
placeholder into a write. If a required secret is unavailable, report the
specific configuration boundary rather than fetching credentials into chat.

Before a change, inventory dependencies and preserve ordinary LAN clients,
fixed ports, ingress routes and service connections. Back up the working
configuration and keep a rollback ready. Get explicit approval for any
compatibility break. Verify the actual application path from a non-node LAN
client and update the durable configuration alongside a live fix.
If the write times out, inspect current state before considering a retry.
Return the verified result or the concrete proposal and unexecuted step.

## Authentication and limits

Daedalus supplies the MCP bearer token; the server supplies the controller's
integration API key. In fixed-controller mode, connection overrides are absent
and rejected. Do not ask for credentials or pass `apiKey`, `baseUrl`, or TLS
overrides as a workaround. A 401/403 is an access failure, not network health
evidence. Report the failing boundary once.

Supported operations depend on the connected server and controller version.
Firewall work belongs here when its operations are advertised; no separate
firewall skill is installed. Advice and health checks do not authorize network
changes.
