"""Unit tests for webscrape utility functions.

Focuses on pure-Python helpers that don't require network access
or external library calls: URL validation, content detection,
token counting, and truncation.
"""

import asyncio
import socket
from unittest.mock import AsyncMock, MagicMock
from urllib.parse import urlparse

import pytest
import webscrape.webscrape_function as webscrape_mod
from nat_helpers.url_guard import UnsafeURLError
from webscrape.webscrape_function import (
    _count_tokens,
    _format_error,
    _get_following_safe_redirects,
    _is_challenge_page,
    _is_valid_content,
    _truncate_to_token_limit,
    _validate_url,
)


def _mk_response(
    status_code,
    *,
    location=None,
    text="",
    is_success=False,
    headers=None,
    content=None,
):
    """Build a mock HTTP response.

    ``httpx`` is a MagicMock in the test harness, so we construct responses
    explicitly with the attributes the code reads: ``is_redirect``,
    ``headers.get('location')``, ``status_code``, ``is_success``, ``text``.
    """
    resp = MagicMock()
    resp.status_code = status_code
    resp.is_redirect = location is not None
    resp.is_success = is_success
    resp.text = text
    resp.content = content if content is not None else text.encode()
    resp.headers = {"location": location} if location is not None else {}
    if headers:
        resp.headers.update(headers)
    return resp


@pytest.fixture
def public_dns(monkeypatch):
    """Resolve fixture hostnames to a public address without real DNS."""
    lookups = []

    def resolve(host, *_args, **_kwargs):
        lookups.append(host)
        return [(socket.AF_INET, None, None, "", ("93.184.216.34", 0))]

    monkeypatch.setattr(socket, "getaddrinfo", resolve)
    return lookups


class _QueuedClient:
    """Minimal async stand-in for httpx.AsyncClient that replays responses.

    Each ``get`` returns the next queued response regardless of URL, so tests
    can model a redirect chain ending at a private/metadata target.
    """

    def __init__(self, responses):
        self._responses = list(responses)
        self.requested_urls = []

    async def get(self, url, **_options):
        self.requested_urls.append(url)
        response = self._responses.pop(0)
        if isinstance(response, Exception):
            raise response
        return response


# ---------------------------------------------------------------------------
# _format_error
# ---------------------------------------------------------------------------


class TestFormatError:
    def test_includes_message(self):
        result = _format_error("Something went wrong")
        assert "Something went wrong" in result

    def test_includes_error_prefix(self):
        assert _format_error("oops").startswith("Error: ")

    def test_returns_string(self):
        assert isinstance(_format_error("x"), str)


# ---------------------------------------------------------------------------
# _validate_url
# ---------------------------------------------------------------------------


class TestValidateUrl:
    def test_valid_https(self):
        url, parsed = _validate_url("https://example.com/path", ["https", "http"])
        assert url == "https://example.com/path"
        assert parsed.scheme == "https"
        assert parsed.netloc == "example.com"

    def test_valid_http(self):
        url, parsed = _validate_url("http://example.com", ["https", "http"])
        assert parsed.scheme == "http"

    def test_adds_https_prefix_when_no_scheme(self):
        url, parsed = _validate_url("example.com", ["https", "http"])
        assert url.startswith("https://")

    def test_strips_whitespace(self):
        url, _ = _validate_url("  https://example.com  ", ["https", "http"])
        assert url == "https://example.com"

    def test_extracts_url_from_json_wrapper(self):
        url, parsed = _validate_url(
            '{"url": "https://example.com/article"}', ["https", "http"]
        )
        assert url == "https://example.com/article"
        assert parsed.netloc == "example.com"

    def test_extracts_url_from_markdown_link(self):
        url, parsed = _validate_url(
            "[Example](https://example.com/article)", ["https", "http"]
        )
        assert url == "https://example.com/article"
        assert parsed.scheme == "https"

    def test_adds_https_to_wrapped_bare_domain(self):
        url, parsed = _validate_url("<example.com/article>", ["https", "http"])
        assert url == "https://example.com/article"
        assert parsed.netloc == "example.com"

    def test_adds_https_to_scheme_relative_url(self):
        url, parsed = _validate_url("//example.com/article", ["https", "http"])
        assert url == "https://example.com/article"
        assert parsed.netloc == "example.com"

    def test_adds_https_when_path_contains_double_slash(self):
        url, parsed = _validate_url("example.com/path//section", ["https", "http"])
        assert url == "https://example.com/path//section"
        assert parsed.netloc == "example.com"

    def test_empty_url_raises(self):
        with pytest.raises(ValueError, match="No URL supplied"):
            _validate_url("", ["https", "http"])

    def test_whitespace_only_raises(self):
        # After strip, "   " → "" → gets https:// prefix → urlparse gives no netloc
        with pytest.raises(ValueError):
            _validate_url("   ", ["https", "http"])

    def test_invalid_scheme_raises(self):
        with pytest.raises(ValueError, match="scheme is not allowed"):
            _validate_url("ftp://example.com", ["https", "http"])

    def test_no_netloc_raises(self):
        with pytest.raises(ValueError, match="missing a host"):
            _validate_url("https://", ["https", "http"])

    def test_scheme_case_insensitive(self):
        url, _ = _validate_url("HTTPS://example.com", ["https"])
        assert url.startswith("HTTPS://")

    def test_returns_tuple(self):
        result = _validate_url("https://example.com", ["https"])
        assert isinstance(result, tuple)
        assert len(result) == 2

    @pytest.mark.parametrize(
        "url",
        [
            "https://en.wikipedia.org/wiki/Python_(programming_language)",
            "https://learn.microsoft.com/en-us/previous-versions/ms123401(v=vs.85)",
            "https://example.com/it's-here",
            "https://example.com/a]b",
            'https://example.com/search?q="exact"',
        ],
    )
    def test_complete_url_argument_is_used_unchanged(self, url):
        normalized, _ = _validate_url(url, ["https", "http"])
        assert normalized == url

    @pytest.mark.parametrize(
        "wrapped,expected",
        [
            (
                "[Python](https://en.wikipedia.org/wiki/Python_(programming_language))",
                "https://en.wikipedia.org/wiki/Python_(programming_language)",
            ),
            (
                "See https://en.wikipedia.org/wiki/Python_(programming_language).",
                "https://en.wikipedia.org/wiki/Python_(programming_language)",
            ),
            (
                "(source: https://example.com/article)",
                "https://example.com/article",
            ),
            (
                "Read https://example.com/it's-here, then summarize.",
                "https://example.com/it's-here",
            ),
            ("Quoted: 'https://example.com/article'", "https://example.com/article"),
            ("<https://example.com/a_(b)>", "https://example.com/a_(b)"),
        ],
    )
    def test_wrapped_url_keeps_balanced_parentheses_and_apostrophes(
        self, wrapped, expected
    ):
        normalized, _ = _validate_url(wrapped, ["https", "http"])
        assert normalized == expected


# ---------------------------------------------------------------------------
# _is_challenge_page
# ---------------------------------------------------------------------------


class TestIsChallengePage:
    def test_empty_string_not_challenge(self):
        assert not _is_challenge_page("")

    def test_legitimate_content_not_challenge(self):
        text = "Welcome to our website. We have great products and services here."
        assert not _is_challenge_page(text)

    def test_single_signature_not_challenge(self):
        # Only 1 match — needs >= 2
        assert not _is_challenge_page("just a moment while we load the page")

    @pytest.mark.parametrize(
        "text",
        [
            '<script src="/cdn-cgi/challenge-platform/check.js"></script><article>Market hours</article>',
            "This troubleshooting guide explains 'just a moment' and 'checking your browser'.",
            "<title>Article</title><script>_cf_chl_opt challenge-platform</script><p>Weather forecast</p>",
            "# Status codes\n\nUnderstanding forbidden and access denied responses",
            "Checking your browser settings\n\nA guide to setting your default font.",
        ],
    )
    def test_articles_with_widget_or_quoted_copy_are_readable(self, text):
        assert not _is_challenge_page(text)

    @pytest.mark.parametrize(
        "text",
        [
            "Verify you are human",
            "<h1>Please verify that you're human</h1>",
            "# Verify you’re human\n\n_Source: https://example.org/_\n\nComplete this step",
            "Checking your browser…",
            "<title>Just a moment...</title><style>" + "x" * 200 + "</style>"
            "<p>Enable JavaScript and cookies to continue</p><script>" + "x" * 6000,
            "<title>example.org</title><h1>Verifying you are human.</h1>",
        ],
    )
    def test_short_verification_prompt_never_counts_as_content(self, text):
        assert _is_challenge_page(text)

    def test_two_signatures_is_challenge(self):
        text = "just a moment... checking your browser before accessing"
        assert _is_challenge_page(text)

    def test_cloudflare_challenge_detected(self):
        text = "just a moment enable javascript and cookies to continue"
        assert _is_challenge_page(text)

    def test_ddos_guard_detected(self):
        text = "ddos-guard is checking your browser"
        assert _is_challenge_page(text)

    def test_ray_id_detected(self):
        text = "ray id: 12345 checking your browser security"
        assert _is_challenge_page(text)

    def test_cf_challenge_signatures(self):
        text = "_cf_chl_opt challenge-platform verification pending"
        assert _is_challenge_page(text)

    def test_akamai_access_denied_detected(self):
        text = (
            "<HTML><HEAD><TITLE>Access Denied</TITLE></HEAD><BODY>"
            "<H1>Access Denied</H1>You don't have permission to access "
            "this page on this server.<P>Reference #18.abc</BODY></HTML>"
        )
        assert _is_challenge_page(text)

    def test_case_insensitive(self):
        text = "JUST A MOMENT... CHECKING YOUR BROWSER"
        assert _is_challenge_page(text)

    def test_only_checks_first_5000_chars(self):
        # Challenge signatures beyond first 5000 chars should be ignored
        prefix = "a" * 5001
        text = prefix + "just a moment checking your browser"
        # This should NOT be detected because it's beyond the 5000-char window
        assert not _is_challenge_page(text)


# ---------------------------------------------------------------------------
# _is_valid_content
# ---------------------------------------------------------------------------


class TestIsValidContent:
    def test_empty_string(self):
        assert not _is_valid_content("")

    def test_none(self):
        assert not _is_valid_content(None)  # type: ignore[arg-type]

    def test_too_short(self):
        assert not _is_valid_content("Short")

    def test_valid_real_content(self):
        content = "# Page Title\n\n" + "This is real page content. " * 5
        assert _is_valid_content(content)

    def test_challenge_page_not_valid(self):
        content = "just a moment checking your browser before accessing this content "
        content = content * 5  # enough length
        assert not _is_valid_content(content)

    def test_valid_content_with_source_header(self):
        content = (
            "# Title\n\n_Source: https://example.com_\n\n"
            + "Real article content here. " * 5
        )
        assert _is_valid_content(content)

    def test_challenge_page_after_source_header_not_valid(self):
        body = "just a moment checking your browser before access " * 3
        content = f"# Title\n\n_Source: https://x.com_\n\n{body}"
        assert not _is_valid_content(content)

    def test_access_denied_after_source_header_not_valid(self):
        body = (
            "Access Denied. You don't have permission to access this page. "
            "Reference #18.abc "
        )
        content = f"# Title\n\n_Source: https://x.com_\n\n{body * 2}"
        assert not _is_valid_content(content)

    def test_exactly_50_chars_valid(self):
        # _is_valid_content checks len(body) < 50, so exactly 50 is NOT too short
        assert _is_valid_content("a" * 50)

    def test_49_chars_not_valid(self):
        # 49 chars < 50 → too short
        assert not _is_valid_content("a" * 49)

    def test_51_chars_valid_if_not_challenge(self):
        assert _is_valid_content("a" * 51)


# ---------------------------------------------------------------------------
# _count_tokens
# ---------------------------------------------------------------------------


class TestCountTokens:
    def test_returns_integer(self):
        result = _count_tokens("Hello world")
        assert isinstance(result, int)

    def test_empty_string(self):
        result = _count_tokens("")
        assert result == 0

    def test_positive_for_nonempty(self):
        assert _count_tokens("Hello") > 0

    def test_longer_text_more_tokens(self):
        short = _count_tokens("Hi")
        long = _count_tokens("Hi " * 100)
        assert long > short

    def test_approximation_fallback_when_no_tiktoken(self):
        original = webscrape_mod.TIKTOKEN_AVAILABLE
        try:
            webscrape_mod.TIKTOKEN_AVAILABLE = False
            result = _count_tokens("1234")
            assert result == 1  # 4 chars // 4
        finally:
            webscrape_mod.TIKTOKEN_AVAILABLE = original

    def test_approximation_8_chars(self):
        original = webscrape_mod.TIKTOKEN_AVAILABLE
        try:
            webscrape_mod.TIKTOKEN_AVAILABLE = False
            result = _count_tokens("12345678")
            assert result == 2  # 8 // 4
        finally:
            webscrape_mod.TIKTOKEN_AVAILABLE = original


# ---------------------------------------------------------------------------
# _truncate_to_token_limit
# ---------------------------------------------------------------------------


class TestTruncateToTokenLimit:
    def test_within_limit_no_change(self):
        text = "Short text"
        result, truncated = _truncate_to_token_limit(text, 10000, "TRUNC")
        assert result == text
        assert not truncated

    def test_over_limit_truncated(self):
        # Force char-based approximation for deterministic behaviour
        original = webscrape_mod.TIKTOKEN_AVAILABLE
        try:
            webscrape_mod.TIKTOKEN_AVAILABLE = False
            text = "a" * 2000  # ~500 tokens via char estimate
            result, truncated = _truncate_to_token_limit(text, 100, "TRUNC")
            assert truncated
            assert "TRUNC" in result
        finally:
            webscrape_mod.TIKTOKEN_AVAILABLE = original

    def test_truncated_result_shorter_than_original(self):
        original = webscrape_mod.TIKTOKEN_AVAILABLE
        try:
            webscrape_mod.TIKTOKEN_AVAILABLE = False
            text = "word " * 1000  # large text
            result, truncated = _truncate_to_token_limit(text, 50, "---TRUNC---")
            assert truncated
            assert len(result) < len(text)
        finally:
            webscrape_mod.TIKTOKEN_AVAILABLE = original

    def test_truncation_message_appended(self):
        original = webscrape_mod.TIKTOKEN_AVAILABLE
        try:
            webscrape_mod.TIKTOKEN_AVAILABLE = False
            text = "x" * 4000  # ~1000 tokens
            result, truncated = _truncate_to_token_limit(text, 10, "MY_TRUNCATION_MSG")
            assert truncated
            assert "MY_TRUNCATION_MSG" in result
        finally:
            webscrape_mod.TIKTOKEN_AVAILABLE = original

    def test_special_token_text_keeps_the_token_bound(self, monkeypatch):
        """Page text such as "<|endoftext|>" is ordinary content, not an error.

        tiktoken rejects special-token text unless disallowed_special=() is
        passed. A rejected count fell back to len // 4, which undercounts dense
        text and returned pages several times over the configured bound.
        """

        class Encoding:
            # One token per character, like dense CJK text.
            def encode(self, text, *, allowed_special=(), disallowed_special="all"):
                if disallowed_special == "all" and "<|endoftext|>" in text:
                    raise ValueError("disallowed special token")
                return list(text)

        monkeypatch.setattr(webscrape_mod, "TIKTOKEN_AVAILABLE", True)
        monkeypatch.setattr(
            webscrape_mod,
            "tiktoken",
            MagicMock(get_encoding=lambda _name: Encoding()),
            raising=False,
        )
        text = "Tokenizers emit <|endoftext|> between documents. " + "漢" * 2000

        result, truncated = _truncate_to_token_limit(text, 100, "TRUNC")

        assert truncated
        assert result.endswith("TRUNC")
        assert len(result) <= 100


# ---------------------------------------------------------------------------
# _check_robots (async, tested via asyncio.run)
# ---------------------------------------------------------------------------


class TestCheckRobots:
    def test_404_means_no_robots_no_error(self):
        async def _run():
            from webscrape.webscrape_function import _check_robots

            mock_response = MagicMock()
            mock_response.status_code = 404
            mock_response.is_redirect = False

            mock_client = AsyncMock()
            mock_client.get = AsyncMock(return_value=mock_response)

            await _check_robots(
                url="https://example.com/page",
                parsed_url=urlparse("https://example.com/page"),
                client=mock_client,
                user_agent="test-agent",
            )

        asyncio.run(_run())

    def test_401_raises_permission_error(self):
        async def _run():
            from webscrape.webscrape_function import _check_robots

            mock_response = MagicMock()
            mock_response.status_code = 401
            mock_response.is_redirect = False

            mock_client = AsyncMock()
            mock_client.get = AsyncMock(return_value=mock_response)

            with pytest.raises(PermissionError):
                await _check_robots(
                    url="https://example.com/page",
                    parsed_url=urlparse("https://example.com/page"),
                    client=mock_client,
                    user_agent="test-agent",
                )

        asyncio.run(_run())

    def test_403_raises_permission_error(self):
        async def _run():
            from webscrape.webscrape_function import _check_robots

            mock_response = MagicMock()
            mock_response.status_code = 403
            mock_response.is_redirect = False

            mock_client = AsyncMock()
            mock_client.get = AsyncMock(return_value=mock_response)

            with pytest.raises(PermissionError):
                await _check_robots(
                    url="https://example.com/page",
                    parsed_url=urlparse("https://example.com/page"),
                    client=mock_client,
                    user_agent="test-agent",
                )

        asyncio.run(_run())

    def test_500_proceeds_optimistically(self):
        async def _run():
            from webscrape.webscrape_function import _check_robots

            mock_response = MagicMock()
            mock_response.status_code = 500
            mock_response.is_redirect = False

            mock_client = AsyncMock()
            mock_client.get = AsyncMock(return_value=mock_response)

            # Should NOT raise
            await _check_robots(
                url="https://example.com/page",
                parsed_url=urlparse("https://example.com/page"),
                client=mock_client,
                user_agent="test-agent",
            )

        asyncio.run(_run())

    def test_robots_disallows_raises(self):
        async def _run():
            from webscrape.webscrape_function import _check_robots

            robots_content = "User-agent: test-agent\nDisallow: /\n"
            mock_response = MagicMock()
            mock_response.status_code = 200
            mock_response.text = robots_content
            mock_response.is_redirect = False

            mock_client = AsyncMock()
            mock_client.get = AsyncMock(return_value=mock_response)

            with pytest.raises(PermissionError):
                await _check_robots(
                    url="https://example.com/page",
                    parsed_url=urlparse("https://example.com/page"),
                    client=mock_client,
                    user_agent="test-agent",
                )

        asyncio.run(_run())

    def test_robots_allows_no_error(self):
        async def _run():
            from webscrape.webscrape_function import _check_robots

            robots_content = "User-agent: *\nAllow: /\n"
            mock_response = MagicMock()
            mock_response.status_code = 200
            mock_response.text = robots_content
            mock_response.is_redirect = False

            mock_client = AsyncMock()
            mock_client.get = AsyncMock(return_value=mock_response)

            # Should NOT raise
            await _check_robots(
                url="https://example.com/page",
                parsed_url=urlparse("https://example.com/page"),
                client=mock_client,
                user_agent="test-agent",
            )

        asyncio.run(_run())

    def test_robots_redirect_to_metadata_raises_permission_error(self):
        # F-002a: a robots.txt fetch that redirects to a cloud-metadata address
        # must be rejected, not followed.
        async def _run():
            from webscrape.webscrape_function import _check_robots

            redirect = _mk_response(
                302, location="http://169.254.169.254/latest/meta-data/"
            )
            client = _QueuedClient([redirect])

            with pytest.raises(PermissionError):
                await _check_robots(
                    url="https://example.com/page",
                    parsed_url=urlparse("https://example.com/page"),
                    client=client,
                    user_agent="test-agent",
                    allowed_schemes=["https", "http"],
                )

        asyncio.run(_run())


# ---------------------------------------------------------------------------
# _get_following_safe_redirects (F-002a SSRF redirect guard)
# ---------------------------------------------------------------------------


@pytest.mark.usefixtures("public_dns")
class TestGetFollowingSafeRedirects:
    def test_no_redirect_returns_response(self):
        async def _run():
            final = _mk_response(200, text="ok", is_success=True)
            client = _QueuedClient([final])
            result = await _get_following_safe_redirects(
                client, "https://example.com/page"
            )
            assert result is final
            assert client.requested_urls == ["https://example.com/page"]

        asyncio.run(_run())

    def test_public_redirect_is_followed(self):
        async def _run():
            redirect = _mk_response(301, location="https://example.org/elsewhere")
            final = _mk_response(200, text="ok", is_success=True)
            client = _QueuedClient([redirect, final])
            result = await _get_following_safe_redirects(
                client, "https://example.com/page"
            )
            assert result is final
            assert client.requested_urls == [
                "https://example.com/page",
                "https://example.org/elsewhere",
            ]

        asyncio.run(_run())

    def test_relative_redirect_resolved_against_current_url(self):
        async def _run():
            redirect = _mk_response(302, location="/other")
            final = _mk_response(200, text="ok", is_success=True)
            client = _QueuedClient([redirect, final])
            await _get_following_safe_redirects(client, "https://example.com/page")
            assert client.requested_urls[-1] == "https://example.com/other"

        asyncio.run(_run())

    def test_redirect_to_metadata_address_rejected(self):
        async def _run():
            redirect = _mk_response(
                302, location="http://169.254.169.254/latest/meta-data/"
            )
            client = _QueuedClient([redirect])
            with pytest.raises(UnsafeURLError):
                await _get_following_safe_redirects(
                    client, "https://attacker.com/start"
                )
            # The unsafe target must never be fetched.
            assert (
                "http://169.254.169.254/latest/meta-data/" not in client.requested_urls
            )

        asyncio.run(_run())

    def test_redirect_to_loopback_rejected(self):
        async def _run():
            redirect = _mk_response(302, location="http://127.0.0.1:8000/admin")
            client = _QueuedClient([redirect])
            with pytest.raises(UnsafeURLError):
                await _get_following_safe_redirects(
                    client, "https://attacker.com/start"
                )

        asyncio.run(_run())

    def test_redirect_to_private_rfc1918_rejected(self):
        async def _run():
            redirect = _mk_response(302, location="http://10.0.0.5/internal")
            client = _QueuedClient([redirect])
            with pytest.raises(UnsafeURLError):
                await _get_following_safe_redirects(
                    client, "https://attacker.com/start"
                )

        asyncio.run(_run())

    def test_redirect_hostname_resolving_private_is_rejected(self, monkeypatch):
        def _dns(host, *_args, **_kwargs):
            address = "10.0.0.8" if host == "rebind.example" else "93.184.216.34"
            return [(socket.AF_INET, None, None, "", (address, 0))]

        monkeypatch.setattr(socket, "getaddrinfo", _dns)

        async def _run():
            redirect = _mk_response(302, location="https://rebind.example/internal")
            client = _QueuedClient([redirect])
            with pytest.raises(UnsafeURLError, match="non-public"):
                await _get_following_safe_redirects(
                    client, "https://public.example/start"
                )
            assert client.requested_urls == ["https://public.example/start"]

        asyncio.run(_run())

    def test_redirect_to_disallowed_scheme_rejected(self):
        async def _run():
            redirect = _mk_response(302, location="file:///etc/passwd")
            client = _QueuedClient([redirect])
            with pytest.raises(UnsafeURLError):
                await _get_following_safe_redirects(
                    client, "https://attacker.com/start"
                )

        asyncio.run(_run())

    def test_too_many_redirects_rejected(self):
        async def _run():
            # A chain of public redirects that never terminates within the cap.
            responses = [
                _mk_response(302, location="https://example.com/next")
                for _ in range(20)
            ]
            client = _QueuedClient(responses)
            with pytest.raises(UnsafeURLError, match="maximum"):
                await _get_following_safe_redirects(
                    client, "https://example.com/start", max_redirects=3
                )

        asyncio.run(_run())
