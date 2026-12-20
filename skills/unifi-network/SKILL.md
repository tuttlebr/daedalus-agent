---
name: unifi-network
description: Inspect UniFi inventory, identify clients by MAC or IP, trace uplinks, propose names, naming rules and changes.
metadata:
  author: Brandon Tuttle <tuttlebr@duck.com>
  version: 2.1.0
---

# UniFi inventory and changes

Use supplied data for examples. For live work discover `unifi_mcp_server`
reads. Reuse confirmed IDs. Verify access with `getInfo` and resolve
`siteId` via `listSites` if needed. Clarify ambiguous sites. Resolve resource
UUIDs from the site's current responses. Distinguish MACs, names and IDs.

Start with filtered lists or known details. Parallelize independent reads.
Use the returned JSON directly. Advance `offset` by actual `count` until
`totalCount`. Stop on empty, inconsistent or repeated pages and report
partial results. Recover omitted rows with `tool_output_retriever_tool`
before exact counts or absence claims. See [available reads and limits](references/network-tools.md).

For identification or naming use
`agent_skills_tool(operation=load_skill, skill_name=unifi-network, resource=references/client-identification.md)`.
Match `uplinkDeviceId` to adopted devices in that site. Distinguish attachment
from room location. Search only public model clues with `perplexity_search_tool`
or `webscrape_tool`. Keep MACs, IPs, hostnames and locations private.
Skip vendor lookup for locally administered MACs. A vendor may supply
only a module. Omit unconfirmed room and product from even temporary names.
Label confirmed, likely and unresolved matches.

Treat 401/403 as access failures. Daedalus supplies the MCP token and the
server owns controller credentials. Never request secrets, override a fixed
controller or bypass TLS. For suspected outages correlate current device
state, statistics and client impact. Avoid claims about unobserved history.

## Changes

Daedalus exposes reads only. Give the proposed diff, affected IDs, verification
and unexecuted step. Request a nonsecret export if needed. Only use a separate
write capability when authorized and gated. No preview or `confirm=true`
protocol exists. PATCH only intended fields. Preserve required fields on PUT.
Never send redacted placeholders. Reconcile timeouts before retrying.

Inventory dependencies and back up working settings for rollback. Preserve
ordinary LAN access, ports, ingress and service connections. Obtain explicit
approval for compatibility breaks. Update durable and live configuration and
verify the application from a non-node LAN client.
