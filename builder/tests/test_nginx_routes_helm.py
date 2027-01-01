"""Exercise optional gateway targets and differing Service/container ports."""

import re
import subprocess
from pathlib import Path

import pytest
import yaml

ROOT = Path(__file__).resolve().parents[2]
pytestmark = pytest.mark.requires_helm


def render(*values):
    command = ["helm", "template", "fixture", "helm/daedalus"]
    for value in values:
        command += ["--set", value]
    result = subprocess.run(command, cwd=ROOT, capture_output=True, text=True)
    assert result.returncode == 0, result.stderr
    return [item for item in yaml.safe_load_all(result.stdout) if item]


def test_nginx_uses_service_ports_for_both_http_upstreams():
    resources = render(
        "frontend.port=5000",
        "frontend.service.port=8085",
        "backend.default.port=8001",
        "backend.default.service.port=8086",
        "nginx.config.restrictedMode=false",
    )
    config = next(
        r
        for r in resources
        if r["kind"] == "ConfigMap" and "frontend.conf" in r.get("data", {})
    )["data"]["frontend.conf"]
    upstreams = set(re.findall(r"\bproxy_pass\s+(http://[^/;\s]+)", config))
    assert {
        "http://fixture-daedalus-frontend.default.svc.cluster.local:8085",
        "http://fixture-daedalus-backend-default.default.svc.cluster.local:8086",
        "http://fixture-daedalus-frontend.default.svc.cluster.local:3001",
    } <= upstreams
    assert ":3000" not in config
    assert ":8001" not in config


@pytest.mark.parametrize("enabled", [False, True])
def test_standard_nginx_policy_scopes_optional_voice_target(enabled):
    resources = render(
        f"nginx.config.voiceStudioProxy.enabled={str(enabled).lower()}",
        "nginx.config.voiceStudioProxy.serviceNamespace=voice-fixture",
        "nginx.config.voiceStudioProxy.servicePort=8090",
    )
    policy = next(
        r
        for r in resources
        if r["kind"] == "NetworkPolicy" and r["metadata"]["name"].endswith("-nginx")
    )
    voice = [
        rule
        for rule in policy["spec"]["egress"]
        if any(
            peer.get("namespaceSelector", {})
            .get("matchLabels", {})
            .get("kubernetes.io/metadata.name")
            == "voice-fixture"
            for peer in rule["to"]
        )
    ]
    assert voice == (
        [
            {
                "to": [
                    {
                        "namespaceSelector": {
                            "matchLabels": {
                                "kubernetes.io/metadata.name": "voice-fixture"
                            }
                        },
                        "podSelector": {
                            "matchLabels": {
                                "app.kubernetes.io/name": "voice-studio",
                                "app.kubernetes.io/component": "app",
                            }
                        },
                    }
                ],
                "ports": [{"protocol": "TCP", "port": 8090}],
            }
        ]
        if enabled
        else []
    )


@pytest.mark.parametrize("cilium", [False, True])
def test_workloads_and_policies_use_the_port_for_the_actual_destination(cilium):
    resources = render(
        "frontend.port=5000",
        "frontend.service.port=8085",
        "backend.default.port=8001",
        "backend.default.service.port=8086",
        f"backend.networkPolicy.cilium.enabled={str(cilium).lower()}",
        "documentObjectStorage.enabled=true",
        "documentObjectStorage.endpoint=http://object-store:9000",
        "documentObjectStorage.auth.existingSecret=fixture-objects",
    )
    deployments = {
        r["spec"]["template"]["metadata"]["labels"]["app.kubernetes.io/component"]: r
        for r in resources
        if r["kind"] == "Deployment"
    }
    backend_env = deployments["backend-default"]["spec"]["template"]["spec"][
        "containers"
    ][0]["env"]
    assert [
        entry["value"]
        for entry in backend_env
        if entry["name"] == "DAEDALUS_ARTIFACT_PUBLISH_URL"
    ] == [
        "http://fixture-daedalus-frontend.default.svc.cluster.local:8085"
        "/api/internal/sandboxArtifacts"
    ]
    for component in ["frontend", "frontend-stream-worker"]:
        env = {
            e["name"]: e.get("value")
            for e in deployments[component]["spec"]["template"]["spec"]["containers"][
                0
            ]["env"]
        }
        assert env.get("BACKEND_PORT") == "8086"
        assert env.get("BACKEND_POD_PORT") == "8001"
        if component == "frontend":
            assert env.get("PORT") == "5000"
    worker = deployments["autonomous-agent"]
    for container in (
        worker["spec"]["template"]["spec"]["initContainers"]
        + worker["spec"]["template"]["spec"]["containers"]
    ):
        urls = [
            e["value"]
            for e in container.get("env", [])
            if e["name"] == "BACKEND_BASE_URL"
        ]
        assert urls == ["http://fixture-daedalus-backend-default:8086"]
    policy = next(
        r
        for r in resources
        if r["kind"] == ("CiliumNetworkPolicy" if cilium else "NetworkPolicy")
        and r["metadata"]["name"].endswith(
            "-backend-default" + ("-cilium" if cilium else "")
        )
    )
    artifact = [
        rule
        for rule in policy["spec"]["egress"]
        if any(
            (peer if cilium else peer.get("podSelector", {}))
            .get("matchLabels", {})
            .get("app.kubernetes.io/component")
            == "frontend"
            for peer in rule.get("toEndpoints" if cilium else "to", [])
        )
    ]
    ports = artifact[0]["toPorts"][0]["ports"] if cilium else artifact[0]["ports"]
    assert ports == [{"protocol": "TCP", "port": "5000" if cilium else 5000}]


def test_explicit_backend_overrides_remain_single_port_by_default():
    resources = render("frontend.env.overrides.BACKEND_PORT=8123")
    for resource in resources:
        if resource["kind"] != "Deployment":
            continue
        spec = resource["spec"]["template"]
        if spec["metadata"]["labels"]["app.kubernetes.io/component"] not in {
            "frontend",
            "frontend-stream-worker",
        }:
            continue
        env = spec["spec"]["containers"][0]["env"]
        for name in ("BACKEND_PORT", "BACKEND_POD_PORT"):
            assert [entry["value"] for entry in env if entry["name"] == name] == [
                "8123"
            ]


FRONTEND = ROOT / "frontend"


def _frontend_budget_seconds(path: str, constant: str) -> int:
    source = (FRONTEND / path).read_text(encoding="utf-8")
    match = re.search(rf"{constant}\s*=\s*([0-9_]+)", source)
    assert match, f"{constant} not found in {path}"
    return int(match.group(1).replace("_", "")) // 1000


def _nginx_conf(*values):
    rendered = render(*values)
    for item in rendered:
        if item["kind"] != "ConfigMap":
            continue
        for value in (item.get("data") or {}).values():
            if "location /api/ {" in value:
                return value
    raise AssertionError("nginx configuration not rendered")


def _location(conf: str, location: str) -> str:
    block = re.search(rf"location {re.escape(location)} \{{(.*?)\n    \}}", conf, re.S)
    assert block, f"no nginx location block for {location}"
    return block.group(1)


def _location_read_timeout(conf: str, location: str) -> int:
    timeout = re.search(r"proxy_read_timeout (\d+)s;", _location(conf, location))
    assert timeout, f"no proxy_read_timeout in {location}"
    return int(timeout.group(1))


def test_apple_icon_names_revalidate_before_the_immutable_png_rule():
    for conf in (_nginx_conf(), (ROOT / "nginx/conf.d/frontend.conf").read_text()):
        rules = re.findall(r"location (~\*? \S+) \{", conf)
        for name in (
            "apple-touch-icon",
            "apple-touch-icon-dark",
            "apple-touch-icon-precomposed",
        ):
            first = next(
                rule for rule in rules if re.search(rule.split()[1], f"/{name}.png")
            )
            block = _location(conf, first)
            assert 'add_header Cache-Control "public, no-cache"' in block
            assert "immutable" not in block


@pytest.mark.parametrize("image_volume", [False, True])
def test_nginx_keeps_a_ready_gateway_unless_sharing_the_image_volume(image_volume):
    resources = render(f"nginx.imageVolume.enabled={str(image_volume).lower()}")
    gateway = next(
        r
        for r in resources
        if r["kind"] == "Deployment" and r["metadata"]["name"].endswith("-nginx")
    )
    strategy = gateway["spec"]["strategy"]
    if image_volume:
        assert strategy == {"type": "Recreate"}
    else:
        assert strategy == {
            "type": "RollingUpdate",
            "rollingUpdate": {"maxUnavailable": 0, "maxSurge": 1},
        }


@pytest.mark.parametrize("restricted", ["true", "false"])
def test_private_browser_frames_do_not_consume_chat_starts(restricted):
    conf = _nginx_conf(
        f"nginx.config.restrictedMode={restricted}",
        "nginx.config.resourceLimits.apiRate=150r/m",
        "nginx.config.resourceLimits.apiBurst=23",
        "frontend.service.port=8085",
    )
    sign_in = _location(conf, "= /api/chat/website-sign-in")
    assert (
        "limit_req_zone $binary_remote_addr zone=website_sign_in_per_ip:10m rate=150r/m;"
        in conf
    )
    assert "limit_req zone=website_sign_in_per_ip burst=23 nodelay;" in sign_in
    assert "chat_starts_per_ip" not in sign_in
    assert "limit_conn executions_total " in sign_in
    assert (
        "proxy_pass http://fixture-daedalus-frontend.default.svc.cluster.local:8085;"
        in sign_in
    )
    assert "proxy_next_upstream off;" in sign_in
    assert "limit_req zone=chat_starts_per_ip " in _location(conf, "/api/chat")
    assert "limit_req zone=login_per_ip " in _location(conf, "= /api/auth/login")
    assert "limit_req zone=api_per_ip " in _location(conf, "/api/")


@pytest.mark.parametrize(
    "location,path,constant",
    [
        (
            "^~ /api/mcp-approvals/",
            "pages/api/mcp-approvals/[requestId].ts",
            "EXECUTION_START_TIMEOUT_MS",
        ),
        (
            "= /api/profile/import",
            "pages/api/profile/import.ts",
            "PROFILE_IMPORT_TIMEOUT_MS",
        ),
    ],
)
def test_long_frontend_route_budgets_fit_their_nginx_hop(location, path, constant):
    # The generic /api/ hop is 120s. A route whose handler waits longer needs
    # its own location, or nginx answers 504 while the handler still runs and
    # later persists an outcome the browser never sees.
    conf = _nginx_conf()
    budget = _frontend_budget_seconds(path, constant)
    assert budget > _location_read_timeout(conf, "/api/")
    assert _location_read_timeout(conf, location) >= budget


def _https_directives(*values):
    conf = next(
        value
        for item in render(
            "nginx.https.enabled=true",
            "nginx.https.tlsSecretName=fixture-tls",
            *values,
        )
        if item["kind"] == "ConfigMap"
        for value in (item.get("data") or {}).values()
        if "location /api/ {" in value
    )
    return dict(re.findall(r"^\s*(ssl_\w+(?: Ciphersuites)?) (.+);$", conf, re.M))


def test_https_listener_keeps_the_server_key_out_of_tls12_key_exchange():
    # A suite without ECDHE lets the certificate's RSA key decrypt the session,
    # so anyone who later obtains or derives that key can read recorded
    # traffic. CBC suites authenticate records with a separate HMAC.
    suites = _https_directives()["ssl_ciphers"].split(":")
    assert suites
    for suite in suites:
        assert suite.startswith(("ECDHE-RSA-", "ECDHE-ECDSA-")), suite
        assert "GCM" in suite or "CHACHA20-POLY1305" in suite, suite
    first_128 = min(i for i, suite in enumerate(suites) if "AES128" in suite)
    assert all("AES128" not in suite for suite in suites[:first_128])
    assert all("AES256" not in suite for suite in suites[first_128:])


def test_https_listener_prefers_hybrid_key_exchange_and_aes256():
    directives = _https_directives()
    assert directives["ssl_protocols"] == "TLSv1.2 TLSv1.3"
    # The first tier wins whenever a client supports it; a tier shared with a
    # classical group would let that client's key share choose instead.
    tiers = directives["ssl_ecdh_curve"].split("/")
    assert tiers[0] == "X25519MLKEM768"
    assert "X25519" in tiers[1].split(":")
    assert directives["ssl_conf_command Ciphersuites"].split(":")[0] == (
        "TLS_AES_256_GCM_SHA384"
    )
    assert directives["ssl_prefer_server_ciphers"] == "on"


def test_https_tls_policy_follows_values():
    directives = _https_directives(
        "nginx.https.tls.protocols=TLSv1.3",
        "nginx.https.tls.tls12Ciphers=ECDHE-RSA-AES256-GCM-SHA384",
        "nginx.https.tls.tls13Ciphersuites=TLS_AES_256_GCM_SHA384",
        "nginx.https.tls.groups=X25519MLKEM768",
    )
    assert directives["ssl_protocols"] == "TLSv1.3"
    assert directives["ssl_ciphers"] == "ECDHE-RSA-AES256-GCM-SHA384"
    assert directives["ssl_conf_command Ciphersuites"] == "TLS_AES_256_GCM_SHA384"
    assert directives["ssl_ecdh_curve"] == "X25519MLKEM768"

    library_defaults = _https_directives(
        "nginx.https.tls.tls13Ciphersuites=",
        "nginx.https.tls.groups=",
    )
    assert "ssl_conf_command Ciphersuites" not in library_defaults
    assert "ssl_ecdh_curve" not in library_defaults
    assert "ssl_ciphers" in library_defaults


def test_plain_http_listener_renders_no_tls_policy():
    assert "ssl_" not in _nginx_conf()
