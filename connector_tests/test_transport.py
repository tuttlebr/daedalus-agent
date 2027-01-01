"""Exercise real HTTP framing over fake sockets without contacting a peer."""

import http.client
import io
import ipaddress
import ssl
import unittest
from unittest.mock import MagicMock, patch

from connectors import transport
from connectors.contract import Denied, encode

PEER = {"host": "service.example", "address": "192.0.2.27", "port": 8443}
CREDENTIAL = "synthetic-transport-fixture"


class TransportTests(unittest.TestCase):
    def setUp(self):
        self.raw = MagicMock()
        self.raw.__enter__.return_value = self.raw
        self.raw.getpeername.return_value = (PEER["address"], PEER["port"])
        self.tls = MagicMock()
        self.dial = self.enterContext(
            patch.object(transport.socket, "create_connection", return_value=self.raw)
        )
        self.wrap = self.enterContext(
            patch.object(
                ssl.SSLContext, "wrap_socket", autospec=True, return_value=self.tls
            )
        )

    def reply(self, body=b"{}", mime="application/json", status=200, headers=()):
        self.dial.reset_mock()
        self.wrap.reset_mock()
        self.tls.reset_mock()
        lines = [f"HTTP/1.1 {status} Fixture", "Connection: close", *headers]
        if mime is not None:
            lines.append("Content-Type: " + mime)
        self.tls.makefile.return_value = io.BytesIO(
            ("\r\n".join(lines) + "\r\n\r\n").encode() + body
        )

    def get(self, peer=PEER):
        return transport.transmit(peer, "GET", "/v1/info", None, CREDENTIAL)

    def wire(self):
        return b"".join(call.args[0] for call in self.tls.sendall.call_args_list)

    def test_pinned_address_verified_name_and_exact_outbound_request(self):
        payload = {"query": "résumé", "limit": 2}
        self.reply(b'{"checked":true}', "application/vnd.example+json; charset=utf-8")
        result = transport.transmit(
            PEER, "POST", "/v1/check?limit=2", payload, CREDENTIAL
        )
        self.assertEqual(result, {"checked": True})
        self.dial.assert_called_once_with(("192.0.2.27", 8443), 20)
        self.wrap.assert_called_once()
        context, raw = self.wrap.call_args.args
        self.assertIs(raw, self.raw)
        self.assertEqual(context.verify_mode, ssl.CERT_REQUIRED)
        self.assertTrue(context.check_hostname)
        self.assertEqual(self.wrap.call_args.kwargs["server_hostname"], PEER["host"])
        head, data = self.wire().split(b"\r\n\r\n")
        self.assertTrue(head.startswith(b"POST /v1/check?limit=2 HTTP/1.1\r\n"))
        self.assertIn(b"Host: service.example:8443\r\n", head)
        self.assertIn(b"Authorization: Bearer " + CREDENTIAL.encode(), head)
        self.assertEqual(data, encode(payload))
        self.tls.close.assert_called_once()

    def test_unexpected_numeric_peer_stops_before_tls_or_headers(self):
        for actual in (("192.0.2.28", 8443), ("192.0.2.27", 443)):
            with self.subTest(peer=actual):
                self.reply()
                self.raw.getpeername.return_value = actual
                with self.assertRaises(Denied):
                    self.get()
                self.wrap.assert_not_called()
                self.tls.sendall.assert_not_called()
                self.raw.sendall.assert_not_called()

    def test_certificate_failure_stops_before_credentials(self):
        self.wrap.side_effect = ssl.SSLCertVerificationError(
            "fixture certificate mismatch"
        )
        with self.assertRaises(ssl.SSLCertVerificationError):
            self.get()
        self.dial.assert_called_once()
        self.raw.sendall.assert_not_called()
        self.tls.sendall.assert_not_called()

    def test_rejected_destinations_never_connect(self):
        for address in (
            "127.0.0.1",
            "169.254.169.254",
            "224.0.0.1",
            str(ipaddress.IPv4Address(0)),
            "0.0.0.1",
            "255.255.255.255",
            "240.0.0.1",
            "unresolved.example",
            "::1",
            "fe80::2",
            "ff02::1",
            "::",
            "::ffff:7f00:1",
            "::ffff:a9fe:a9fe",
            "::ffff:e000:1",
            "::ffff:0:0",
            "fe80::1%eth0",
        ):
            with self.subTest(address=address), self.assertRaises(Denied):
                self.get(dict(PEER, address=address))
        for port in (0, True, -1, 65536, "443"):
            with self.subTest(port=port), self.assertRaises(Denied):
                self.get(dict(PEER, port=port))
        self.dial.assert_not_called()

    def test_reviewed_lan_peers_are_supported(self):
        for address in ("10.24.1.2", "192.168.4.10", "fd00::2"):
            with self.subTest(address=address):
                self.reply()
                self.raw.getpeername.return_value = (address, 8443, 0, 0)
                self.assertEqual(self.get(dict(PEER, address=address)), {})
                self.dial.assert_called_once_with((address, 8443), 20)

    def test_no_redirects_or_retries_on_failed_writes(self):
        for status in (301, 302, 303, 307, 308, 401, 429, 503):
            with self.subTest(status=status):
                self.reply(
                    status=status,
                    headers=("Location: https://other.example/", "Retry-After: 0"),
                )
                with self.assertRaises(Denied):
                    transport.transmit(
                        PEER, "PATCH", "/v1/update", {"value": 1}, CREDENTIAL
                    )
                self.dial.assert_called_once()
                self.assertEqual(self.wire().count(b"PATCH /v1/update "), 1)
                self.tls.close.assert_called_once()
        self.reply()
        self.tls.makefile.side_effect = TimeoutError("lost reply")
        with self.assertRaises(TimeoutError):
            transport.transmit(PEER, "PUT", "/v1/update", {}, CREDENTIAL)
        self.dial.assert_called_once()
        self.assertEqual(self.wire().count(b"PUT /v1/update "), 1)
        self.tls.close.assert_called_once()

    def test_method_and_body_validation_precede_dial(self):
        for method, body in (
            ("GET", {}),
            ("POST", None),
            ("PATCH", []),
            ("CONNECT", {}),
            ("DELETE", {}),
        ):
            with self.subTest(method=method), self.assertRaises(Denied):
                transport.transmit(PEER, method, "/v1/action", body, CREDENTIAL)
        with self.assertRaises(Denied):
            transport.transmit(
                PEER, "GET", "/v1/info", None, CREDENTIAL + "\r\nX: value"
            )
        self.dial.assert_not_called()

    def test_limits_count_encoded_bytes_and_allow_exact_boundary(self):
        payload = {"key": "é" * 9}
        data = encode(payload)
        self.assertEqual(transport.LIMIT, 12 * 1024 * 1024)
        with patch.object(transport, "LIMIT", len(data)):
            self.reply(data)
            self.assertEqual(
                transport.transmit(PEER, "POST", "/v1/save", payload, CREDENTIAL),
                payload,
            )
            self.reply()
            with self.assertRaises(Denied):
                transport.transmit(
                    PEER, "POST", "/v1/save", {"key": payload["key"] + "x"}, CREDENTIAL
                )
            self.dial.assert_not_called()
            self.reply(data + b" ")
            with self.assertRaises(Denied):
                self.get()
            self.tls.close.assert_called_once()
        text = "é" * 8192
        self.reply(text.encode(), "text/plain; charset=utf-8")
        self.assertEqual(self.get(), {"text": text})
        self.reply(text.encode() + b"x", "text/plain")
        with self.assertRaises(Denied):
            self.get()

    def test_credential_echo_is_never_returned(self):
        encoded = encode({"nested": [{"field": CREDENTIAL}]})
        escaped = encoded.replace(b"synthetic", rb"\u0073ynthetic")
        for body, mime in (
            (encoded, "application/json"),
            (escaped, "application/json"),
            (
                encode({CREDENTIAL: 1}).replace(b"synthetic", rb"\u0073ynthetic"),
                "application/json",
            ),
            (CREDENTIAL.encode(), "text/plain"),
        ):
            with self.subTest(body=body):
                self.reply(body, mime)
                with self.assertRaises(Denied):
                    self.get()
                self.tls.close.assert_called_once()

    def test_disallowed_missing_or_ambiguous_media_type(self):
        for mime, headers in (
            ("text/html", ()),
            ("application/xml", ()),
            ("binary/data+json", ()),
            (None, ()),
            ("invalid", ()),
            ("application/json", ("Content-Type: text/plain",)),
        ):
            with self.subTest(mime=mime, headers=headers):
                self.reply(mime=mime, headers=headers)
                with self.assertRaises(Denied):
                    self.get()
                self.tls.close.assert_called_once()

    def test_invalid_or_incomplete_json_cannot_become_a_receipt(self):
        for raw in (b"[]", b'{"a":1,"a":2}', b'{"value":NaN}', b'{"x":'):
            with self.subTest(body=raw):
                self.reply(raw)
                with self.assertRaises((Denied, ValueError)):
                    self.get()
                self.tls.close.assert_called_once()
        for headers in (
            ("Content-Length: 3",),
            ("Content-Length: 2", "Content-Length: 3"),
            ("Content-Length: 2", "Content-Length: 2"),
            ("Content-Length: 2", "Transfer-Encoding: chunked"),
            ("Content-Length: unknown",),
        ):
            with self.subTest(headers=headers):
                self.reply(b"{}", headers=headers)
                with self.assertRaises((Denied, http.client.HTTPException)):
                    self.get()
                self.tls.close.assert_called_once()

    def test_complete_length_and_chunked_replies(self):
        self.reply(b"{}", headers=("Content-Length: 2",))
        self.assertEqual(self.get(), {})
        self.reply(b"2\r\n{}\r\n0\r\n\r\n", headers=("Transfer-Encoding: chunked",))
        self.assertEqual(self.get(), {})
        self.reply(b"short", "text/plain", headers=("Content-Length: 12",))
        with self.assertRaises(Denied):
            self.get()
