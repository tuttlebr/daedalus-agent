# Keep the Redis server and module versions byte-compatible with the persisted
# 7.4.0-v8 dataset while applying the fixed Ubuntu security packages that the
# upstream image no longer refreshes.
FROM redis/redis-stack-server:7.4.0-v8@sha256:798ab84d9f266936b034ab11c4d04a2b8e4b441884c5aa7d17ac951eefdf742a

USER root

COPY --chmod=755 compose-entrypoint.sh /usr/local/bin/redis-compose-entrypoint

# Disable retries while patching APT's vulnerable download path (USN-8996-1).
RUN apt-get -o Acquire::Retries=0 update \
    && DEBIAN_FRONTEND=noninteractive apt-get -o Acquire::Retries=0 install -y --no-install-recommends --only-upgrade \
        apt \
        gpgv \
        libc-bin \
        libc6 \
        libssl-dev \
        libssl3 \
    && dpkg --compare-versions "$(dpkg-query -W -f='${Version}' apt)" ge 2.4.15ubuntu0.1 \
    && dpkg --compare-versions "$(dpkg-query -W -f='${Version}' libc-bin)" ge 2.35-0ubuntu3.19 \
    && dpkg --compare-versions "$(dpkg-query -W -f='${Version}' libc6)" ge 2.35-0ubuntu3.19 \
    && rm -rf /var/lib/apt/lists/* \
    && install -d -o 977 -g 988 /data

# Match the repository's local persistent-data ownership. Kubernetes can still
# override this numeric identity through its pod security context.
USER 977:988
