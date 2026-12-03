# Temporary patch of the retained Compose image until upstream rebuilds it.
FROM mirror.gcr.io/library/nginx:1.31.5-alpine-slim@sha256:3b171d7224b669faa3cc2137fea0a65301791df1ec1f271ebd2a2b7461f7fade
RUN apk add --no-cache 'busybox=1.37.0-r32' 'busybox-binsh=1.37.0-r32' 'libcrypto3=3.5.10-r0' 'libssl3=3.5.10-r0' 'musl=1.2.6-r3' 'musl-utils=1.2.6-r3' 'pcre2=10.49-r0' 'ssl_client=1.37.0-r32' 'zlib=1.4-r0'
