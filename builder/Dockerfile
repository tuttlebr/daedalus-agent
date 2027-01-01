ARG BASE_IMAGE_URL=ubuntu
ARG BASE_IMAGE_TAG=24.04
ARG BASE_IMAGE_DIGEST=sha256:4fbb8e6a8395de5a7550b33509421a2bafbc0aab6c06ba2cef9ebffbc7092d90
ARG PYTHON_VERSION=3.12
ARG UV_VERSION=0.9.15
ARG UV_IMAGE_DIGEST=sha256:4c1ad814fe658851f50ff95ecd6948673fffddb0d7994bdb019dcb58227abd52

FROM ghcr.io/astral-sh/uv:${UV_VERSION}@${UV_IMAGE_DIGEST} AS uv_base

FROM rust:1.101.0-slim-bookworm@sha256:caa025454039d15b7ee1b7b546feda744fd691614fb9a9299c92b33459e0d7de AS rust_build
WORKDIR /runtime
COPY runtime/Cargo.toml runtime/Cargo.lock ./
COPY runtime/src ./src
COPY runtime/resources ./resources
COPY runtime/tests ./tests
# Match the checkout layout for the page rules shared with the Python adapter.
COPY nat_helpers/src/nat_helpers/hindsight_page_rules.json /nat_helpers/src/nat_helpers/hindsight_page_rules.json
# A different checkout can have older source timestamps than the cached
# executable. Rebuild this package in both profiles, retaining dependencies.
RUN --mount=type=cache,target=/usr/local/cargo/registry,sharing=locked \
    --mount=type=cache,target=/runtime/target,sharing=locked \
    cargo clean --locked -p daedalus-runtime && \
    cargo clean --release --locked -p daedalus-runtime && \
    cargo test --locked && cargo build --release --locked && \
    cp target/release/daedalus-runtime /daedalus-runtime

FROM ${BASE_IMAGE_URL}:${BASE_IMAGE_TAG}@${BASE_IMAGE_DIGEST} AS rust_base
# Patch APT from the pinned base before further installs (USN-8996-1).
# Disable retries while upgrading the vulnerable HTTP download implementation.
RUN apt-get -o Acquire::Retries=0 update && \
    apt-get -o Acquire::Retries=0 install --no-install-recommends --only-upgrade -y apt && \
    dpkg --compare-versions "$(dpkg-query -W -f='${Version}' apt)" ge 2.8.4ubuntu0.1 && \
    apt-get install --no-install-recommends -y ca-certificates tzdata && \
    rm -rf /var/lib/apt/lists/*

# Offline model loop. OpenShell invokes just the Rust binary over stdin/stdout.
# No service config, Python tools, skills, or broker credentials are installed.
FROM rust_base AS openshell-worker
RUN apt-get update \
    && DEBIAN_FRONTEND=noninteractive apt-get install --only-upgrade --no-install-recommends -y libc6 libc-bin \
    && rm -rf /var/lib/apt/lists/* \
    && sed -i 's/^ubuntu:/sandbox:/' /etc/passwd /etc/group \
    && dpkg --purge --force-remove-essential login passwd \
    && test "$(id -u sandbox)" = 1000 && test "$(id -g sandbox)" = 1000 \
    && mkdir -p /sandbox && chown 1000:1000 /sandbox
COPY --from=rust_build /daedalus-runtime /workspace/daedalus-runtime
COPY runtime/notices /workspace/runtime-notices
USER 1000:1000
WORKDIR /sandbox
RUN --network=none test "$(echo DAEDALUS-WORKER/1 | /workspace/daedalus-runtime --openshell-worker)" = DAEDALUS-WORKER/1
CMD ["/bin/sleep", "infinity"]

# Standalone Rust profile for configurations using only native tools.
# The full backend below retains Python for the other supported tools and worker.
FROM rust_base AS rust-minimal
WORKDIR /workspace
COPY --from=rust_build /daedalus-runtime /workspace/daedalus-runtime
COPY runtime/resources/exploration.json /workspace/daedalus_runtime/exploration.json
COPY runtime/notices /workspace/runtime-notices
COPY runtime/resources/public-ca.pem /workspace/runtime-public-ca.pem
COPY --from=skills --chown=65532:65532 . /skills
ENV DAEDALUS_PREPARATION=rust DAEDALUS_TOOL_EXECUTOR=disabled TZ=America/New_York
USER 65532:65532
EXPOSE 8000
ENTRYPOINT ["/workspace/daedalus-runtime"]

FROM ${BASE_IMAGE_URL}:${BASE_IMAGE_TAG}@${BASE_IMAGE_DIGEST} AS runtime_base

ENV TZ=America/New_York
ENV PYTHONDONTWRITEBYTECODE=1
ENV REQUESTS_CA_BUNDLE=/etc/ssl/certs/ca-certificates.crt
ENV SSL_CERT_FILE=/etc/ssl/certs/ca-certificates.crt
ENV PATH="/workspace/.venv/bin:$PATH"
# Token counting must not fetch encodings from a third-party store at request
# time; the build stage below bakes the one the tools use into this directory.
ENV TIKTOKEN_CACHE_DIR=/workspace/.cache/tiktoken

# Keep only binaries used by the application here. Build and development tools
# live in the build stage and cannot be copied into the runtime image.
RUN export DEBIAN_FRONTEND=noninteractive && \
    apt-get -o Acquire::Retries=0 update && \
    apt-get -o Acquire::Retries=0 install --no-install-recommends --only-upgrade -y apt && \
    dpkg --compare-versions "$(dpkg-query -W -f='${Version}' apt)" ge 2.8.4ubuntu0.1 && \
    apt-get install --no-install-recommends -y \
    ca-certificates \
    ffmpeg \
    libavif16 \
    libfreetype6 \
    libjpeg-turbo8 \
    liblcms2-2 \
    libopenjp2-7 \
    libraqm0 \
    libtiff6 \
    libwebp7 \
    libwebpdemux2 \
    libwebpmux3 \
    zlib1g \
    python3.12 \
    tzdata && \
    ln -snf /usr/share/zoneinfo/$TZ /etc/localtime && \
    echo $TZ > /etc/timezone && \
    update-ca-certificates && \
    rm -rf /var/lib/apt/lists/*

WORKDIR /workspace

FROM runtime_base AS build
ARG PYTHON_VERSION=3.12
ARG TARGETARCH

COPY --from=uv_base /uv /uvx /bin/

ENV UV_HTTP_TIMEOUT=300
ENV UV_CONCURRENT_BUILDS=4
ENV UV_CONCURRENT_INSTALLS=4
ENV UV_CONCURRENT_DOWNLOADS=4

RUN export DEBIAN_FRONTEND=noninteractive && \
    apt-get update && \
    apt-get install --no-install-recommends -y \
    build-essential \
    clang \
    curl \
    git \
    jq \
    libavif-dev \
    libfreetype-dev \
    libjpeg-dev \
    liblcms2-dev \
    libopenjp2-7-dev \
    libraqm-dev \
    libtiff-dev \
    libwebp-dev \
    pkg-config \
    python3.12-dev \
    zlib1g-dev && \
    rm -rf /var/lib/apt/lists/*

SHELL ["/bin/bash", "-c"]
WORKDIR /workspace

ARG BUILDER_PACKAGES="autonomous_agent nat_helpers visual_media nat_nv_ingest smart_milvus webscrape rss_feed agent_skills perplexity_search source_verifier user_interaction llm_sandbox"

COPY requirements-runtime.in /workspace/requirements-runtime.in
COPY verify_uv_pip_check.py /workspace/verify_uv_pip_check.py
COPY pylock.runtime-linux-amd64.toml /workspace/pylock.runtime-linux-amd64.toml
COPY pylock.runtime-linux-arm64.toml /workspace/pylock.runtime-linux-arm64.toml

# Copy dependency metadata first so source-only edits retain the expensive
# hash-verified dependency installation layer.
COPY autonomous_agent/pyproject.toml /workspace/autonomous_agent/
COPY nat_helpers/pyproject.toml /workspace/nat_helpers/
COPY visual_media/pyproject.toml /workspace/visual_media/
COPY nat_nv_ingest/pyproject.toml /workspace/nat_nv_ingest/
COPY smart_milvus/pyproject.toml /workspace/smart_milvus/
COPY webscrape/pyproject.toml /workspace/webscrape/
COPY rss_feed/pyproject.toml /workspace/rss_feed/
COPY agent_skills/pyproject.toml /workspace/agent_skills/
COPY perplexity_search/pyproject.toml /workspace/perplexity_search/
COPY source_verifier/pyproject.toml /workspace/source_verifier/
COPY user_interaction/pyproject.toml /workspace/user_interaction/
COPY llm_sandbox/pyproject.toml /workspace/llm_sandbox/

RUN for package in ${BUILDER_PACKAGES}; do \
    mkdir -p "/workspace/${package}/src/${package}" && \
    touch "/workspace/${package}/src/${package}/__init__.py"; \
    done

# PEP 751 locks verify registry artifacts and the pinned Pillow source archive.
# Fail closed on unsupported targets.
RUN --mount=type=cache,id=uv_cache,target=/root/.cache/uv,sharing=locked \
    case "${TARGETARCH}" in \
      amd64) runtime_lock=/workspace/pylock.runtime-linux-amd64.toml ;; \
      arm64) runtime_lock=/workspace/pylock.runtime-linux-arm64.toml ;; \
      *) echo "Unsupported TARGETARCH: ${TARGETARCH}" >&2; exit 1 ;; \
    esac && \
    uv venv --python "${PYTHON_VERSION}" /workspace/.venv && \
    uv pip install --python /workspace/.venv/bin/python \
      --require-hashes -r "${runtime_lock}"

# NV-Ingest pins an older urllib3. Permit only that documented metadata
# boundary and reject every other dependency conflict.
RUN set +e; \
    pip_check_output="$(uv pip check --python /workspace/.venv/bin/python 2>&1)"; \
    pip_check_status=$?; \
    set -e; \
    printf '%s\n' "${pip_check_output}"; \
    printf '%s\n' "${pip_check_output}" \
      | python /workspace/verify_uv_pip_check.py "${pip_check_status}"

COPY autonomous_agent /workspace/autonomous_agent
COPY nat_helpers /workspace/nat_helpers
COPY visual_media /workspace/visual_media
COPY nat_nv_ingest /workspace/nat_nv_ingest
COPY smart_milvus /workspace/smart_milvus
COPY webscrape /workspace/webscrape
COPY rss_feed /workspace/rss_feed
COPY agent_skills /workspace/agent_skills
COPY perplexity_search /workspace/perplexity_search
COPY source_verifier /workspace/source_verifier
COPY user_interaction /workspace/user_interaction
COPY llm_sandbox /workspace/llm_sandbox

# Setuptools creates source-tree metadata while preparing editable installs.
# The virtual environment already owns the authoritative dist-info records.
RUN find /workspace -mindepth 3 -maxdepth 3 -type d -name '*.egg-info' \
    -exec rm -rf -- {} +

COPY --from=rust_build /daedalus-runtime /workspace/daedalus-runtime
COPY runtime/resources/exploration.json /workspace/daedalus_runtime/exploration.json
COPY daedalus_runtime /workspace/daedalus_runtime
COPY runtime/notices /workspace/runtime-notices
COPY runtime/resources/public-ca.pem /workspace/runtime-public-ca.pem
COPY runtime/resources/tool-policy.json /workspace/daedalus_runtime/tool-policy.json
COPY entrypoint.py /workspace/entrypoint.py
COPY runtime_contract_check.py /workspace/runtime_contract_check.py
COPY tool_catalog_contract_check.py /workspace/tool_catalog_contract_check.py
COPY milvus_collection_migration.py /workspace/milvus_collection_migration.py
COPY image_api.py /workspace/image_api.py
COPY collection_metadata_api.py /workspace/collection_metadata_api.py
COPY document_ingest_api.py /workspace/document_ingest_api.py
COPY memory_api.py /workspace/memory_api.py
COPY mcp_approval_api.py /workspace/mcp_approval_api.py
COPY profile_import_api.py /workspace/profile_import_api.py

# tiktoken verifies the pinned SHA-256 of the encoding it downloads here.
RUN python -c "import tiktoken; tiktoken.get_encoding('cl100k_base')" && \
    test -n "$(ls -A "$TIKTOKEN_CACHE_DIR")"

# Verify the installed tool registry, security floors, and the absence of NAT.
RUN --mount=type=bind,from=skills,target=/skills,readonly \
    python /workspace/runtime_contract_check.py

# Preserve the existing Compose development target while keeping its build
# toolchain out of the backend stage below.
FROM build AS base

# Strip build-only inputs from the snapshot copied into the runtime image. The
# development target above keeps them for diagnostics and lock maintenance.
FROM build AS runtime_payload
RUN runtime_site_packages=/workspace/.venv/lib/python3.12/site-packages && \
    rm -rf \
    "$runtime_site_packages/pip" \
    "$runtime_site_packages"/pip-*.dist-info \
    "$runtime_site_packages/setuptools" \
    "$runtime_site_packages"/setuptools-*.dist-info \
    /workspace/.venv/bin/pip \
    /workspace/.venv/bin/pip3 \
    /workspace/.venv/bin/pip3.12 && \
    rm -f \
    /workspace/requirements-runtime.in \
    /workspace/verify_uv_pip_check.py \
    /workspace/pylock.runtime-linux-amd64.toml \
    /workspace/pylock.runtime-linux-arm64.toml \
    /workspace/runtime_contract_check.py \
    /workspace/tool_catalog_contract_check.py && \
    test ! -e "$runtime_site_packages/pip" && \
    test ! -e "$runtime_site_packages/setuptools"

FROM runtime_base AS backend
WORKDIR /workspace

COPY --from=runtime_payload --chown=1000:1000 /workspace /workspace
COPY --from=skills --chown=1000:1000 . /skills

# Build-context modes depend on the checkout umask, while Kubernetes may run
# the image under a storage-compatible UID/GID that differs from 1000:1000.
# Make packaged code readable and directories/existing executables traversable
# without granting write access or recursively making every file executable.
RUN find /workspace /skills ! -type l -exec chmod a+rX {} +

# Apply Ubuntu security updates to the shipped image even when the build
# toolchain and Python dependency layers come from cache.
RUN apt-get update && \
    DEBIAN_FRONTEND=noninteractive apt-get install --no-install-recommends --only-upgrade -y \
        libc6 libc-bin libdbus-1-3 && \
    dpkg --compare-versions "$(dpkg-query -W -f='${Version}' libc6)" ge 2.39-0ubuntu8.13 && \
    dpkg --compare-versions "$(dpkg-query -W -f='${Version}' libc-bin)" ge 2.39-0ubuntu8.13 && \
    dpkg --compare-versions "$(dpkg-query -W -f='${Version}' libdbus-1-3)" ge 1.14.10-4ubuntu4.2 && \
    rm -rf /var/lib/apt/lists/*

# The Agent and its worker run with fixed identities. This final service
# image needs name lookup, but has no OS login or account provisioning.
# Ubuntu marks login essential for a general-purpose system. Remove only
# these two packages after all package installation has finished.
RUN accounts="$(sha256sum /etc/passwd /etc/group /etc/shadow)" && \
    dpkg --purge --force-remove-essential login passwd && \
    test "$accounts" = "$(sha256sum /etc/passwd /etc/group /etc/shadow)" && \
    getent passwd 1000 >/dev/null && apt-get check

USER 1000:1000
ENTRYPOINT ["python", "entrypoint.py"]
