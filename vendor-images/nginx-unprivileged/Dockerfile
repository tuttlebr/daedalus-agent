# Temporary patch of the Helm nginx image until upstream rebuilds it.
FROM mirror.gcr.io/nginxinc/nginx-unprivileged:1.31.6-alpine-slim@sha256:ac4d9c7e457c6510b95ac72dd84b27f7cc68ecb9a83fbd44f05a6460cf08aba4
USER root
RUN apk add --no-cache 'busybox=1.37.0-r32' 'busybox-binsh=1.37.0-r32' 'libcrypto3=3.5.10-r0' 'libssl3=3.5.10-r0' 'musl=1.2.6-r3' 'musl-utils=1.2.6-r3' 'ssl_client=1.37.0-r32' 'zlib=1.4-r0'
# Restore the upstream unprivileged user; the entrypoint, command, stop signal,
# exposed port and configuration paths are inherited unchanged.
USER 101
