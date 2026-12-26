# Temporary patch of the retained Compose image until upstream rebuilds it.
FROM mirror.gcr.io/library/nginx:1.31.11-alpine-slim@sha256:16e1ee2677b0d3bd86f318c5d92e53e77fd84ee60a51313f712b805367059865
RUN apk add --no-cache 'busybox=1.37.0-r35' 'busybox-binsh=1.37.0-r35' 'libcrypto3=3.5.10-r0' 'libssl3=3.5.10-r0' 'musl=1.2.6-r3' 'musl-utils=1.2.6-r3' 'pcre2=10.49-r0' 'ssl_client=1.37.0-r35' 'zlib=1.4-r0'
