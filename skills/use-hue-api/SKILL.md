---
name: use-hue-api
description: Control Philips Hue lights, rooms and scenes. Explain lighting, REST v2 and RGB/xy conversion.
---

# Philips Hue CLIP v2

Answer examples and API questions from supplied state and this contract.
For actual devices or changes use authorized `hue_mcp_server` reads. Prefer
a matching convenience tool and discover the advertised schema as needed.
Daedalus handles credentials and gates. Never pair, ask for keys or bypass
the connector via sandbox HTTP. Respect background action limits.

## Resolve and verify

1. Resolve names to fresh `id` and `type`. Traverse `owner`, `services`,
   `children` and `{rid,rtype}`. Clarify collisions. For a room or zone use
   its **grouped_light service ID** for native lighting commands. Check
   scene group and targets. Recover compacted rows before claiming absence.
2. Check actual `color.gamut`, effects, gradients and
   `color_temperature.mirek_schema`. Check sensor validity and measurement
   time. Send only requested fields supported by the device and method schema.
   Omit unused fields, including power or brightness for color alone.
   Never echo GET bodies, guess writable fields or add incidental changes.
3. After transitions compare requested fields to fresh state, including each
   member for group claims. Bridge state cannot prove physical effects.
   Separate accepted, verified, partial, failed and unknown outcomes.
   Reconcile uncertain writes before retrying. Never blindly repeat creation,
   deletion, recall or deltas. Stop if still uncertain. Honor Retry-After
   with bounded backoff for transient reads. Correct auth, IDs or input first.

## Convenience tools

Use `get_bridge_status`, `list_resources` (e.g.
`{"resource_type":"light","query":"desk","fresh":true}`) and `get_resource`.
After resolving UUIDs use `set_light_state`, `set_group_state`,
`recall_scene`, `create_scene`, `update_scene`, `delete_scene`, `update_room`
or `update_zone` as advertised. Creation saves a scene without activating it.
Convenience membership replaces the full device ID list. Keep unaffected members.

Example `set_light_state` arguments are
`{"light_id":"<UUID>","state":{"on":true,"brightness_percent":35}}`.
State can include `transition_ms` and either `color_xy` (object with x and y)
or `color_temperature_kelvin`. Unsupported values are rejected. xy requires a
valid reported gamut. Verification tolerates 0.005 per xy coordinate and one
brightness percentage point. Check MCP `status`, `data`, `meta`, `warnings`
and `errors` even on transport success. `ok` covers reads, `accepted` only
acknowledges submission and `unknown` may mean the change went through.

## Native MCP and REST

| REST operation                 | Native MCP tool          | Arguments                                                          |
| ------------------------------ | ------------------------ | ------------------------------------------------------------------ |
| `GET /resource`                | `hue_list_resource`      | Optional `type` comma-separated filter; optional `limit`, `cursor` |
| `GET /resource/{type}`         | `hue_list_{type}`        | Optional `limit`, `cursor`                                         |
| `GET /resource/{type}/{id}`    | `hue_get_{type}`         | `resource_id`                                                      |
| `POST /resource/{type}`        | `hue_create_{type}`      | `body`; optional `read_back`                                       |
| `PUT /resource/{type}/{id}`    | `hue_update_{type}`      | `resource_id`, `body`; optional `read_back`                        |
| `DELETE /resource/{type}/{id}` | `hue_delete_{type}`      | `resource_id`; optional `read_back`                                |
| `PUT /resource/light`          | `hue_update_batch_light` | Array `body`; optional `read_back`                                 |

MCP collections return `data.resources`, `data.returned_count` and
`data.next_cursor`. Continue to null with unchanged filters and tool for
complete results. `limit` is 1–200, default 50. REST supports
`GET /resource?type=light,room,zone,scene` without MCP pagination.
Native writes use raw Hue fields and default `read_back=true`.
`observation_only` returns observed state without checking it against the
request. Compare each affected light yourself. Inspect REST HTTP status,
`errors` and `data` arrays (also for one item). HTTP 207 is partial.
HTTP 200 with errors or only references cannot prove completion.

All 45 types support collection and item GET under `/resource/{type}`.
POST and batch PUT target collections. Other PUT and DELETE target
`/resource/{type}/{id}`. With root GET the map covers all 155 operations.

| Additional methods | Resource types                                                                          |
| ------------------ | --------------------------------------------------------------------------------------- |
| POST PUT DELETE    | `behavior_instance`, `entertainment_configuration`, `geofence_client`                   |
| POST PUT DELETE    | `motion_area_configuration`, `room`, `scene`, `service_group`, `smart_scene`, `zone`    |
| POST DELETE        | `behavior_script_formula`                                                               |
| PUT DELETE         | `device`                                                                                |
| DELETE             | `matter_fabric`                                                                         |
| PUT and batch PUT  | `light`                                                                                 |
| PUT                | `bell_button`, `bridge`, `button`, `camera_motion`, `clip`, `contact`                   |
| PUT                | `convenience_area_motion`, `device_power`, `device_software_update`                     |
| PUT                | `entertainment`, `geolocation`, `grouped_light`, `grouped_light_level`                  |
| PUT                | `grouped_motion`, `homekit`, `light_level`, `matter`, `motion`, `motion_area_candidate` |
| PUT                | `power_output_configuration`, `relative_rotary`, `security_area_motion`, `speaker`      |
| PUT                | `switch_input_configuration`, `tamper`, `temperature`, `wifi_connectivity`              |
| PUT                | `zgp_connectivity`, `zigbee_connectivity`, `zigbee_device_discovery`                    |
| Read only          | `behavior_script`, `bridge_home`                                                        |

### Raw writes

- Light PUT `{"on":{"on":true},"dimming":{"brightness":35}}`. Zero means
  minimum brightness. For off use `{"on":{"on":false}}` on light or
  grouped_light. Add `"dynamics":{"duration":1000}` for one second.
- Use `{"color":{"xy":{"x":0.3,"y":0.3}}}` only within gamut or
  `{"color_temperature":{"mirek":250}}`. Check positive Kelvin converted
  via `round(1000000/K)` against `mirek_minimum` and `mirek_maximum`.
  Native MCP takes `resource_id` and raw `body`. Batch light PUT takes an
  array of updates each with `id`, no wrapper. Check each outcome.
- For effects check `effects_v2.action.effect` and parameters. Write at
  least two `gradient.points` containing `color.xy`. Respect device and
  method limits, which can differ for scenes.
- Room or zone PUT `{"metadata":{"name":"Office"}}`. On POST include
  `metadata` (1–32 character name and valid archetype such as `office`)
  and `children`. Replace membership with the complete list of typed
  references. Rooms typically use devices, zones lights. DELETE only an
  explicitly requested supported item without a body.
- Scene POST requires group, metadata and light actions. Resolve placeholders.

```json
{
  "metadata": { "name": "Reading" },
  "group": { "rid": "<room UUID>", "rtype": "room" },
  "actions": [
    {
      "target": { "rid": "<light UUID>", "rtype": "light" },
      "action": { "on": { "on": true }, "dimming": { "brightness": 35 } }
    }
  ]
}
```

Recall via scene PUT `{"recall":{"action":"active"}}`. Check support for
`static` and `dynamic_palette`. Optional `recall.duration` and
`recall.dimming.brightness` belong under recall.

### Operator transport

Direct REST requires a separate authorized operator environment. Append
`/clip/v2` once to the configured HTTPS bridge origin (`HUE_BRIDGE_URL`).
Send JSON with `hue-application-key` from `HUE_APPLICATION_KEY` or
`HUE_APPLICATION_KEY_FILE`. Parse settings as data with environment precedence.
Keep keys out of chat, arguments, URLs and logs. Use bounded timeouts and no
cross-origin redirects. Validate chain and identity with `HUE_CA_BUNDLE_FILE`
and `HUE_BRIDGE_ID` where needed. For HTTPX to an IP use a trusted SSL
context and `{"sni_hostname":bridge_id}`. Have the operator provision missing
trust or credentials.

Remote MCP uses Streamable HTTP at `/mcp` over HTTPS or an authenticated
loopback tunnel with a separate bearer token. Initialize and discover
`tools/list`. Native clients omit Origin. Browsers require an allowed origin.

## Color conversion

Use the prose matrix for ordinary RGB and its derived inverse for preview.
Use the SDK pair only to reproduce the iOS example. Identify the convention.
Other color spaces need their own transforms. Keep floating point throughout.

Validate finite channels. Divide #RRGGBB bytes by 255 once. For HSV validate
S,V in [0,100] and use `colorsys.hsv_to_rgb((H%360)/360,S/100,V/100)`
directly. V differs from luminance and dimming. Linearize normalized channels
and multiply the chosen matrix by the linear RGB column.

```text
linear(c) = c / 12.92                         if c <= 0.04045
            ((c + 0.055) / 1.055) ** 2.4     otherwise
```

```text
Prose RGB -> XYZ (from the numbered RGB-to-xy section)
0.4124    0.3576    0.1805
0.2126    0.7152    0.0722
0.0193    0.1192    0.9505

SDK RGB -> XYZ (from calculateXY in the source's iOS example)
0.664511  0.154324  0.162028
0.283881  0.668433  0.047685
0.000088  0.072310  0.986039
```

For S=X+Y+Z positive, xy=(X/S,Y/S). Keep Y separately. For black, xy is
undefined. Use explicit off for black, leaving stored color untouched.
Before projection, #FF0000 gives xy=(0.6400745,0.3299705), Y=0.2126
with the default prose matrix or xy=(0.7006062,0.2993010), Y=0.283881
with the SDK matrix. Use explicit brightness first. Only for requested
relative luminance use `dimming.brightness=100*clamp(Y,0,1)`, never legacy bri.

### Gamut

Check each target's current red, green and blue vertices A,B,C. Never assume
a full or model-default gamut. Report missing or degenerate gamut as unverifiable.
For requested point P use `cross(u,v)=u.x*v.y-u.y*v.x`. Reject nonfinite values
and abs(D) below 1e-12 before division. Use epsilon=1e-9.

```text
D = cross(B-A, C-A)
s = cross(P-A, C-A) / D
t = cross(B-A, P-A) / D
inside = s >= -epsilon and t >= -epsilon and s+t <= 1+epsilon
```

Outside the triangle project onto each closed edge AB, BC and CA in turn.

```text
t = clamp(dot(P-A, B-A) / dot(B-A, B-A), 0, 1)
Q = A + t * (B-A)
```

Choose the nearest Q by squared distance. Keep boundary precision and Y.
Report requested and projected xy. Native and convenience calls do no
projection. Shared xy must fit every member. Individual projections can differ.
Verify against projected coordinates.

### RGB preview

Fit xy to the known gamut first. Approximate Y with brightness/100 in [0,1]
or use 1 for chromaticity alone. Off or mathematical Y=0 yields preview black.
For Y>0 require finite x≥0, y>0 and x+y≤1. Multiply XYZ by the matching inverse.

```text
X = (Y / y) * x
Z = (Y / y) * (1 - x - y)
```

Multiply `[X,Y,Z]` by the matching inverse to obtain linear `[r,g,b]`:

```text
Prose XYZ -> RGB (derived by inverting the prose matrix above)
 3.240625477  -1.537207972  -0.498628599
-0.968930715   1.875756061   0.041517524
 0.055710120  -0.204021051   1.056995942

SDK XYZ -> RGB (the source's published xy-to-RGB coefficients)
 1.656492  -0.354851  -0.255038
-0.707196   1.655397   0.036152
 0.051713  -0.121364   1.011530
```

Clip negative linear channels to zero. If the maximum exceeds one, divide
all channels by it. Encode each channel.

```text
encoded(c) = 12.92 * c                         if c <= 0.0031308
             1.055 * c ** (1 / 2.4) - 0.055   otherwise
```

Clamp to [0,1], multiply by 255 and round. Projection, normalization and
lamp response limit fidelity. This preview is approximate.

## Sources

Supplied September 2026 [Hue v2 routes](https://developers.meethue.com/develop/hue-api-v2/api-reference/)
and [color guidance](https://developers.meethue.com/develop/application-design-guidance/color-conversion-formulas-rgb-to-xy-and-back/).
For exact operation details operators can query `references/api-reference.json`
with `scripts/read_reference.py list` or `show ANCHOR`. See
[color notes](references/color-conversion.md) for source discrepancies.
