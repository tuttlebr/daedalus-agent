#!/usr/bin/env python3
"""Check all shipped image references and optionally scan the upstream images.

Rendered Compose/Helm configs are compared with deployment-images.json, so a new
service or changed upstream digest cannot silently fall outside the scan gate.
No service is started, no .env is loaded, and no cluster context is consulted.
"""

import argparse
import itertools
import json
import os
import re
import shutil

# local operator tools; argv calls never use a shell
import subprocess  # nosec B404
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


def output(*command, env=None):
    executable = shutil.which(command[0])
    if executable is None:
        raise FileNotFoundError(f"Required executable not found: {command[0]}")
    # Callers supply fixed Docker/Helm operations and repository-owned paths.
    # resolved executable and shell-free argv
    return subprocess.check_output(  # nosec B603
        (str(Path(executable).resolve()), *command[1:]),
        cwd=ROOT,
        env=env,
        text=True,
        timeout=60,
        shell=False,
    )


def render_compose(source):
    """Render Compose without requiring or reading the operator's .env file."""
    with tempfile.TemporaryDirectory(prefix="daedalus-inventory-") as temp:
        env_file = Path(temp) / ".env"
        env_file.write_text("", encoding="utf-8")
        env = os.environ.copy()
        env["DAEDALUS_COMPOSE_ENV_FILE"] = str(env_file)
        return json.loads(
            output(
                "docker",
                "compose",
                # Profiled services, such as release-only builds, must not
                # hide from the inventory.
                "--profile",
                "*",
                "--env-file",
                ".env.template",
                "-f",
                source,
                "config",
                "--no-env-resolution",
                "--format",
                "json",
                env=env,
            )
        )


def check_refs(mode, actual, declared):
    def immutable_ref(reference):
        if "@" not in reference:
            return reference
        repository, digest = reference.split("@", 1)
        prefix, _, name = repository.rpartition("/")
        repository = (prefix + "/" if prefix else "") + name.split(":", 1)[0]
        return repository + "@" + digest

    actual = {immutable_ref(ref) for ref in actual}
    declared = {immutable_ref(ref) for ref in declared}
    if actual != declared:
        raise ValueError(
            f"{mode} inventory mismatch: unlisted={sorted(actual - declared)}, "
            f"unused={sorted(declared - actual)}"
        )


def validate(inventory):
    if set(inventory.get("platforms", [])) != {"linux/amd64", "linux/arm64"}:
        raise ValueError("Inventory must cover both supported runtime platforms")
    upstream = inventory["upstream"]
    for item in upstream:
        if not re.fullmatch(r"[^\s@]+@sha256:[a-f0-9]{64}", item["image"]):
            raise ValueError(f"Upstream image must be digest pinned: {item['id']}")
    built = inventory["builtServices"]
    helm_images = [item["helmImage"] for item in built.values()]
    if len(set(helm_images)) != len(helm_images):
        raise ValueError("Built services must map to distinct Helm images")

    def declared(mode):
        return {item["image"] for item in upstream if mode in item["modes"]}

    for mode, source in (
        ("compose", "docker-compose.yaml"),
        ("e2e", "frontend/e2e/docker-compose.yml"),
    ):
        config = render_compose(source)
        services = config["services"]
        derived_services = set()
        for item in inventory.get("derived", []):
            names = item["services"].get(mode, [])
            if not names:
                continue
            builds = []
            for name in names:
                service = services.get(name, {})
                if service.get("image") != item["image"]:
                    raise ValueError(f"Derived image mismatch: {mode}/{name}")
                if "build" in service:
                    build = service["build"]
                    context = (ROOT / Path(source).parent / build["context"]).resolve()
                    if (
                        context != (ROOT / item["context"]).resolve()
                        or build.get("dockerfile", "Dockerfile") != "Dockerfile"
                    ):
                        raise ValueError(f"Derived build mismatch: {mode}/{name}")
                    builds.append(name)
                derived_services.add(name)
            if not builds:
                raise ValueError(f"Derived image has no build: {mode}/{item['id']}")
        built_refs = {value["image"] for value in services.values() if "build" in value}
        if mode == "compose":
            actual_built = {
                name
                for name, value in services.items()
                if "build" in value
                and value["build"].get("target") != "base"
                and name not in derived_services
            }
            check_refs("built services", actual_built, set(built))
            for name, item in built.items():
                if "context" not in item:
                    continue
                build = services[name]["build"]
                context = (ROOT / Path(source).parent / build["context"]).resolve()
                if (
                    context != (ROOT / item["context"]).resolve()
                    or build.get("dockerfile", "Dockerfile") != "Dockerfile"
                ):
                    raise ValueError(f"Built service context mismatch: {name}")
        actual = {value["image"] for value in services.values()} - built_refs
        check_refs(mode, actual, declared(mode))

    built_refs = {f"inventory.invalid/daedalus:{name}" for name in built}
    for mode, values in (
        ("helm-default", []),
        ("helm-custom", ["-f", "custom-values.yaml"]),
    ):
        overrides = []
        for name, item in built.items():
            key = f"images.{item['helmImage']}"
            overrides += [
                "--set-string",
                f"{key}.repository=inventory.invalid/daedalus,{key}.tag={name},{key}.digest=",
            ]
        rendered = output(
            "helm", "template", "inventory", "helm/daedalus", *values, *overrides
        )
        # Helm's image helper emits one quoted scalar per Pod image field.
        refs = set(
            re.findall(r"^\s+image:\s*[\"\']?([^\s\"\']+)", rendered, re.MULTILINE)
        )
        if not refs:
            raise ValueError(f"No workload image fields found in {mode}")
        check_refs(mode, refs - built_refs, declared(mode))
    print(
        "PASS image inventory: Compose, browser fixtures, default/custom Helm",
        flush=True,
    )


def build_derived_image(item, platform):
    """Scan the exact locally built platform image, including retained base files."""
    docker = shutil.which("docker")
    if docker is None:
        raise FileNotFoundError("Required executable not found: docker")
    # A release tag can already use all 128 characters Docker permits.
    tag = f"inventory.invalid/daedalus:{item['id']}-scan-{platform.split('/')[1]}"
    print(f"Building derived image {tag} from {item['context']}", flush=True)
    # Tracked build context and image name, resolved executable, no shell.
    subprocess.run(  # nosec B603
        [
            str(Path(docker).resolve()),
            "buildx",
            "build",
            "--load",
            "--platform",
            platform,
            "--provenance=false",
            "--tag",
            tag,
            str(ROOT / item["context"]),
        ],
        check=True,
        shell=False,
        timeout=1800,
    )
    metadata = json.loads(output("docker", "image", "inspect", tag))[0]
    if metadata["Os"] + "/" + metadata["Architecture"] != platform:
        raise ValueError(f"Derived image architecture mismatch: {tag}")
    return metadata["Id"]


def load_inventory():
    return json.loads((ROOT / "deployment-images.json").read_text())


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--scan-upstream", action="store_true")
    parser.add_argument("--trivy", default=os.environ.get("TRIVY", "trivy"))
    parser.add_argument("--platform", choices=("linux/amd64", "linux/arm64"))
    args = parser.parse_args()
    inventory = load_inventory()
    validate(inventory)
    failures = []
    if args.scan_upstream:
        trivy = shutil.which(args.trivy)
        if trivy is None:
            raise FileNotFoundError(
                f"Required scanner executable not found: {args.trivy}"
            )
        trivy = str(Path(trivy).resolve())
        platforms = [args.platform] if args.platform else inventory["platforms"]
        # Built services with a declared context are small vendor rebuilds;
        # scan every inventory platform like the Compose-only rebuilds, in
        # addition to the release gates that scan the published image.
        built_rebuilds = [
            {
                "id": name,
                "image": f"inventory.invalid/daedalus:{name}",
                "context": item["context"],
            }
            for name, item in inventory["builtServices"].items()
            if "context" in item
        ]
        for item, platform in itertools.product(
            inventory["upstream"] + inventory.get("derived", []) + built_rebuilds,
            platforms,
        ):
            image = (
                build_derived_image(item, platform)
                if "context" in item
                else item["image"]
            )
            print(f"Scanning {item['id']} ({platform}): {image}", flush=True)
            with tempfile.TemporaryDirectory(prefix="daedalus-image-scan-") as temp:
                report = Path(temp) / "raw.json"
                # The scanner override is an operator-selected executable;
                # image references come from the validated, tracked inventory.
                # resolved scanner, shell-free argv
                result = subprocess.run(  # nosec B603
                    [
                        trivy,
                        "image",
                        "--image-src",
                        "docker" if "context" in item else "remote",
                        "--scanners",
                        "vuln,secret",
                        "--severity",
                        "CRITICAL,HIGH",
                        "--exit-code",
                        "1",
                        "--format",
                        "json",
                        "--output",
                        str(report),
                        "--platform",
                        platform,
                        image,
                    ],
                    cwd=ROOT,
                    check=False,
                    shell=False,
                )
                if not report.exists():
                    raise SystemExit(f"Scanner produced no report for {item['id']}")
                data = json.loads(report.read_text())
                # Keep the scanner's unadjudicated exit/findings visible without
                # printing detected secret values or the entire package SBOM.
                summary = {
                    "image": image,
                    "declared_image": item["image"],
                    "platform": platform,
                    "actual_architecture": data.get("Metadata", {})
                    .get("ImageConfig", {})
                    .get("architecture"),
                    "raw_scan_exit": result.returncode,
                    "results": [
                        {
                            "target": target.get("Target"),
                            "vulnerabilities": target.get("Vulnerabilities", []),
                            "secrets": [
                                {
                                    key: secret.get(key)
                                    for key in (
                                        "RuleID",
                                        "Severity",
                                        "StartLine",
                                        "EndLine",
                                    )
                                }
                                for secret in target.get("Secrets", [])
                            ],
                        }
                        for target in data.get("Results", [])
                    ],
                }
                print(json.dumps(summary), flush=True)
                if (
                    result.returncode not in (0, 1)
                    or data.get("SchemaVersion") != 2
                    or summary["actual_architecture"] != platform.split("/")[1]
                    or not any(
                        target.get("Packages") for target in data.get("Results", [])
                    )
                ):
                    raise SystemExit(f"Scanner failed for {item['id']}")
                # Every CRITICAL/HIGH finding fails the scan. Fix findings in
                # the vendor rebuilds under vendor-images/ rather than carrying
                # exceptions here.
                unresolved, count = [], 0
                for target in data.get("Results", []):
                    unresolved.extend(target.get("Secrets", []))
                    for finding in target.get("Vulnerabilities", []):
                        count += 1
                        unresolved.append(finding)
                if unresolved or (result.returncode and not count):
                    failures.append(f"{item['id']} ({platform})")
    if failures:
        raise SystemExit(f"Image scan failed: {', '.join(failures)}")


if __name__ == "__main__":
    main()
