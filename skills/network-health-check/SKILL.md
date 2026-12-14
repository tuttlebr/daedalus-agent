---
name: network-health-check
description: Check UniFi network health and investigate outages, client and device status, WAN and Wi-Fi symptoms with read-only evidence.
metadata:
  author: Brandon Tuttle <tuttlebr@duck.com>
  version: 2.0.0
---

# Network health check

Produce an evidence-backed network status for the requested site. During a
Daily Daedalus briefing, return findings to the calling skill; it owns the
edition's output, cadence, and read-only boundary.

## Collect current evidence

1. Use registered `unifi_mcp_server` leaf tools and their schemas. Reuse
   successful reads from the caller. If needed, call `getInfo` and
   `listSites` to verify access and resolve the site UUID.
2. For a site survey call `listAdoptedDevices(siteId=...)`. For one known
   device start with that device. For counts, advance by returned `count`
   until `totalCount` is reached. Stop on stalled pages, repeated IDs or
   inconsistent totals and qualify the scope. Use `listPendingDevices`
   only when adoption is relevant.
3. After IDs are known, parallelize `getAdoptedDeviceDetails` and
   `getAdoptedDeviceLatestStatistics` for affected devices. Use
   `listConnectedClients` and `getConnectedClientDetails` when client impact
   or an uplink relationship needs evidence. Reuse shared uplink reads.
   Check the observation time before attributing a current incident to
   returned statistics.
4. Inspect configured networks, Wi-Fi broadcasts, or WAN interfaces only to
   explain a specific anomaly. Configuration existence alone does not prove
   traffic health. Recover omitted compacted rows before exact/absence claims.

Load these references only for the returned evidence, using
`agent_skills_tool(operation=load_skill, skill_name=network-health-check,
resource=references/<file>.md)`:

- [device-states](references/device-states.md): integration-API states,
  firmware, uptime, and resource utilization.
- [health-subsystems](references/health-subsystems.md): WAN, LAN, Wi-Fi, VPN
  evidence and caller-path verification.
- [alarm-types](references/alarm-types.md): unavailable alarm feeds and
  active-versus-historical event handling.

## Interpret and report

Report as-of time, site, observed device states, affected users/paths, and the
smallest useful next check. State the denominator and missing pages for partial
inventories. Distinguish `healthy on checked surfaces`, `degraded`, and
`unavailable/inconclusive`; missing data cannot justify an all-clear.

Only call a device offline when its returned state supports that classification.
Firmware availability is maintenance information, not an outage. Uptime alone
does not prove instability; correlate restarts and impact. Never claim that
there are no alarms or healthy WAN/VPN sessions from tools that do not expose
those observations.

Keep healthy reports short. For a failure, lead with impact and current
evidence, then give an actionable next check and explain what it would resolve.
Separate observed device state from causal interpretation and customer reports.
Describe uncertainty through its effect on the conclusion, and label proposed
owners or dates without implying an agreed maintenance commitment.
Keep the check read-only. Use
[unifi-network](../unifi-network/SKILL.md) for a requested repair and
[unifi-network-setup](../unifi-network-setup/SKILL.md) for access failures.
