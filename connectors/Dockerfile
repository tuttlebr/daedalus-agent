FROM python:3.12-alpine@sha256:3ed2b2d6f92e4b4fce1ae0ea0e6759f05799626387ec288962e947565ab7d3dc
RUN apk upgrade --no-cache && apk add --no-cache "busybox>=1.38.0-r12" "sqlite-libs>=3.54.1-r2"
WORKDIR /srv/connectors
WORKDIR /srv
COPY --chmod=0444 requirements.txt /srv/connectors/requirements.txt
RUN python -m pip install --no-cache-dir --disable-pip-version-check --only-binary=:all: --require-hashes -r connectors/requirements.txt
COPY --chmod=0444 *.py /srv/connectors/
USER 65532:65532
ENV PYTHONDONTWRITEBYTECODE=1
ENTRYPOINT ["python","-m","connectors"]
