"""Send one adapter-constructed request to a reviewed TLS peer, with no redirects."""

import http.client
import ipaddress
import re
import socket
import ssl
from urllib.parse import unquote, urlsplit

from .contract import Denied, decode, encode, require

LIMIT = 12 * 1024 * 1024


def validate_peer(peer):
    require(type(peer) is dict and peer.keys() == {"host", "address", "port"})
    host = peer["host"]
    require(isinstance(host, str) and 0 < len(host) <= 253)
    require(
        all(
            re.fullmatch(r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?", label)
            for label in host.split(".")
        )
    )
    require(type(peer["port"]) is int and 1 <= peer["port"] <= 65535)
    require(isinstance(peer["address"], str))
    try:
        address = ipaddress.ip_address(peer["address"])
    except ValueError:
        raise Denied() from None
    # IPv4-mapped literals can reach a forbidden IPv4 peer even when the
    # corresponding IPv6 range checks are false. Require one canonical form.
    if isinstance(address, ipaddress.IPv6Address):
        require(address.ipv4_mapped is None)
    else:
        require(address.packed[0] != 0 and not address.is_reserved)
    require(
        str(address) == peer["address"]
        and not (
            address.is_link_local or address.is_multicast or address.is_unspecified
        )
    )
    require(not address.is_loopback and "%" not in peer["address"])


def validate_path(path):
    require(
        isinstance(path, str) and path.startswith("/") and not path.startswith("//")
    )
    parts = urlsplit(path)
    require(not (parts.netloc or parts.scheme or parts.fragment))
    require(all(32 < ord(c) < 127 and c != "\\" for c in path))
    for item in parts.path.split("/"):
        clean = unquote(item, errors="strict")
        require(
            clean not in (".", "..") and not any(c in clean for c in "\\/%?#\r\n\0")
        )


class PinnedConnection(http.client.HTTPSConnection):
    def __init__(self, peer):
        validate_peer(peer)
        super().__init__(
            peer["host"], peer["port"], timeout=20, context=ssl.create_default_context()
        )
        self.address = peer["address"]

    def connect(self):
        # Connect to the reviewed numeric address. Keep the DNS name for SNI,
        # certificate validation and Host. Never consult ambient proxy settings.
        with socket.create_connection((self.address, self.port), self.timeout) as raw:
            require(raw.getpeername()[:2] == (self.address, self.port))
            self.sock = self._context.wrap_socket(raw, server_hostname=self.host)


def _reject_echo(value, credential):
    # JSON escapes can hide a bearer in either a string value or a key.
    if isinstance(value, str):
        require(credential not in value)
    elif isinstance(value, list):
        for item in value:
            _reject_echo(item, credential)
    elif isinstance(value, dict):
        for key, item in value.items():
            require(credential not in key)
            _reject_echo(item, credential)


def _receipt(response, credential):
    require(200 <= response.status < 300)
    headers = response.headers
    # get_content_type() substitutes text/plain for absent or malformed types.
    types = headers.get_all("Content-Type", [])
    require(len(types) == 1)
    mime = types[0].partition(";")[0].strip().lower()
    text = mime == "text/plain"
    require(
        text or re.fullmatch(r"application/(?:[a-z0-9][a-z0-9!#$&^_.+-]*\+)?json", mime)
    )
    limit = 16384 if text else LIMIT
    lengths = headers.get_all("Content-Length", [])
    encodings = headers.get_all("Transfer-Encoding", [])
    require(not encodings or (not lengths and len(encodings) == 1 and response.chunked))
    if lengths:
        require(len(lengths) == 1 and re.fullmatch(r"[0-9]{1,12}", lengths[0]))
        require(int(lengths[0]) <= limit)
    # With a bounded read, http.client can return early at EOF even when
    # Content-Length promises more bytes. Never accept a partial receipt.
    raw = response.read(limit + 1)
    require(not lengths or len(raw) == int(lengths[0]))
    require(len(raw) <= limit and credential.encode() not in raw)
    if text:
        return {"text": raw.decode()}
    value = decode(raw.decode())
    require(type(value) is dict)
    _reject_echo(value, credential)
    return value


def transmit(peer, method, path, body, credential):
    validate_path(path)
    require(isinstance(credential, str) and re.fullmatch(r"[!-~]{12,8192}", credential))
    require(method in {"GET", "POST", "PUT", "PATCH"})
    require(
        (method == "GET" and body is None) or (method != "GET" and type(body) is dict)
    )
    data = None if body is None else encode(body)
    require(not data or len(data) <= LIMIT)
    conn = PinnedConnection(peer)
    try:
        conn.request(
            method,
            path,
            data,
            {
                "Authorization": "Bearer " + credential,
                "Content-Type": "application/json",
                "Accept": "application/json, text/plain",
                "Connection": "close",
            },
        )
        return _receipt(conn.getresponse(), credential)
    finally:
        conn.close()
