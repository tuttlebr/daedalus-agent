# Identify a connected client

## Match the record

Follow [site and pagination rules](network-tools.md). Filter
`listConnectedClients` when supported. Normalize dotted or hyphenated MACs
to lowercase colon form and match all 48 bits. IPs and names can change
or collide. Use the returned UUID for `getConnectedClientDetails`.
Record site, time, UUID, name, MAC, IP, connection type and `connectedAt`
where supplied. Retrieve details only to close gaps.

A complete connected list excludes offline devices. Check adopted inventory
for infrastructure. Qualify absence by site, time and complete coverage.
Never merge distinct interfaces, private addresses or hub accessories
without a verified link.

Join `uplinkDeviceId` to `listAdoptedDevices` in the same site. Inspect
`getAdoptedDeviceDetails` only if needed. The upstream model describes
the AP or switch. Report a port, SSID or VLAN only when explicitly linked.
Roaming and downstream switches make AP names and signal strength unreliable
room evidence.

## Identify the product

- **Confirmed** requires a label, app or self-reported model tied to this
  client, or explicit user confirmation. A family alone cannot establish
  a specific revision.
- **Likely** requires a specific clue with corroboration. Treat fingerprints,
  DHCP names, aliases and service descriptions as candidates. Display names
  may be manual. Use existing nonsecret exports or connected evidence from
  the same observation period. No DPI changes, LAN scans or guessed calls.
- **Unresolved** applies to conflicting clues, generic categories and vendor
  information alone. Ask for the smallest missing link such as a matching
  model and MAC in the device app. Continue with supported results.

If the U/L bit is set (`first_octet & 0x02`), skip prefix attribution.
The I/G bit (`0x01`) marks group addresses. A local address alone
indicates no threat. Otherwise use the longest IEEE MA-L, MA-M or MA-S
assignment. An assignee can be a radio supplier. Search public product tokens
or registry prefixes only. Keep full MACs, IPs, serials, hostnames, locations
and exports private. Cite inspected vendor pages, manuals or filings for
product facts. They cannot prove which client owns the product.

## Name and report

Use the user's convention or lowercase `<room>-<role>-<product>-<index>`.
Omit unknown segments. For unresolved clients use only `unknown-<mac-tail>`
after checking collisions. Avoid IPs and connection order. Private MACs rotate.
Keep current and proposed names separate. Report site, as-of time and gaps.
For inventories tabulate MAC/IP, identity, confidence and evidence, upstream
attachment, verified room and names. No renames, reservations, DNS edits
or memory writes during research.

## Source contracts

- [UniFi client details API](https://developer.ui.com/network/v10.4.57/getconnectedclientdetails)
  documents the pinned integration response. The maintainer snapshot cited in
  [network-tools](network-tools.md) includes its wired/wireless schemas; actual
  connected responses determine what is available on a newer controller.
- [UniFi Traffic and Device Identification](https://help.ui.com/hc/en-us/articles/12570783535383-UniFi-Gateway-Traffic-and-Device-Identification)
  describes manufacturer, model, and OS in the Client Devices UI, with gateway
  and feature prerequisites. UI availability does not imply API exposure.
- [IEEE MAC address registries](https://standards.ieee.org/products-programs/regauth/mac/)
  explain the assignment sizes, and
  [IEEE EUI/OUI/CID guidelines](https://standards.ieee.org/wp-content/uploads/import/documents/tutorials/eui.pdf)
  describe organizational identifiers and local addressing. These establish
  address allocation semantics, not the retail product containing an interface.
