---
name: network-health-check
description: Diagnose UniFi health, outages, WAN, Wi-Fi, device and client issues read-only.
metadata:
  author: Brandon Tuttle <tuttlebr@duck.com>
  version: 2.0.0
---

# UniFi health

Use exposed `unifi_mcp_server` reads. Reuse fresh observations. Verify access
with `getInfo` and resolve the site UUID with `listSites` as needed. Report
access failures separately from outages. Never request credentials or retry
an unchanged denial.

- Start with the affected device or survey via `listAdoptedDevices(siteId=...)`.
  Page by actual `count` to `totalCount`. Stop on stalled pages, duplicate IDs
  or inconsistent totals. Recover compacted rows before exact or absence claims.
  Use `listPendingDevices` only for adoption questions.
- Batch `getAdoptedDeviceDetails` and `getAdoptedDeviceLatestStatistics`.
  Trace affected clients with `listConnectedClients` and `getConnectedClientDetails`.
  Reuse shared uplink reads. Check timestamps and actual device states.
- Test suspected paths against interface statistics and client impact.
  Configuration alone cannot establish connectivity. Firmware updates,
  uptime and historical alarms alone cannot establish current failure.

A repeated inventory page limits coverage. `ONLINE` confirms only the
controller's view. Neither signal establishes traffic health or a cause.

For unfamiliar evidence load only the relevant [states](references/device-states.md),
[paths](references/health-subsystems.md) or [alarms](references/alarm-types.md)
with `agent_skills_tool(operation=load_skill, skill_name=network-health-check,
resource=references/<file>.md)`.

Report site, time, impact and distinct observed/total counts directly.
Omit derived fractions. Alarm history is unavailable through these tools.
Classify checked paths as healthy, degraded or inconclusive. Separate likely causes from observations
and identify the next discriminating check. Never infer an all-clear for
unobserved WAN, VPN or alarms. Keep repairs proposed.
