# Retain the release's filesystem and entrypoint with targeted security updates.
FROM --platform=$BUILDPLATFORM mirror.gcr.io/library/golang:1.26.12-alpine@sha256:d8fb4fff81351d1107e8cf6e1e542e556dcb78bb55e70631c65813e4a4e685dd AS builder
ENV GOTOOLCHAIN=local
ADD --checksum=sha256:2e042bfe3e0be78c97af2cd3f5502bdf0b204bfc110b68f719e1b5557ea5a1e0 https://codeload.github.com/seaweedfs/seaweedfs/tar.gz/d997fba1575583a89cf0cc50dc0150642286c86d /tmp/source.tar.gz
RUN mkdir /source && tar -xzf /tmp/source.tar.gz --strip-components=1 -C /source
WORKDIR /source
COPY go.mod go.sum ./
# Reject any v1 fallback introduced by future transitive dependencies.
RUN go mod download && \
    go list -mod=readonly -m all > /tmp/modules && \
    ! grep -q '^github.com/grpc-ecosystem/grpc-gateway ' /tmp/modules
ARG TARGETOS TARGETARCH
RUN CGO_ENABLED=0 GOOS=$TARGETOS GOARCH=$TARGETARCH go build -mod=readonly -trimpath -buildvcs=false -ldflags '-extldflags -static -X github.com/seaweedfs/seaweedfs/weed/util/version.COMMIT=d997fba-security' -o /weed ./weed

FROM mirror.gcr.io/chrislusf/seaweedfs:4.46@sha256:08d516132314207d10c8e37cbffc1f32b147d870169688734cc61c6231625b62
RUN apk add --no-cache 'brotli-libs=1.2.1-r0' 'curl=8.23.0-r0' 'libcurl=8.23.0-r0' 'busybox=1.37.0-r35' 'busybox-binsh=1.37.0-r35' 'libcrypto3=3.5.10-r0' 'libssl3=3.5.10-r0' 'musl=1.2.6-r3' 'musl-utils=1.2.6-r3' 'ssl_client=1.37.0-r35' 'zlib=1.4-r0'
COPY --from=builder /weed /usr/bin/weed
