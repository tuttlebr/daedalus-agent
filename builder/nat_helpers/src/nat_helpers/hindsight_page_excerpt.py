"""Fit complete, query-matched sections of a ranked memory page in the context."""

import re

_OUTLINE = re.compile(
    r"^ {0,3}(?:(#{1,6})[\t ]+([^\r\n]+)|(`{3,}|~{3,})([^\r\n]*))", re.MULTILINE
)
_WORD = re.compile(r"[^\W_]{3,}")
_STOP = {"and", "are", "for", "from", "how", "the", "what", "with"}


def _headings(body: str) -> list[tuple[int, int, str]]:
    headings = []
    fence = ""
    for match in _OUTLINE.finditer(body):
        hashes, title, marker, tail = match.groups()
        if marker:
            if not fence:
                fence = marker
            elif marker.startswith(fence) and not tail.strip():
                fence = ""
        elif not fence:
            headings.append((match.start(), len(hashes), title))
    return headings


def _words(text: str) -> set[str]:
    return {word.lower() for word in _WORD.findall(text)} - _STOP


def select_page_excerpt(body: str, query: str, limit: int) -> str:
    if len(body) <= limit or not query:
        return body[:limit]
    headings = _headings(body)
    while headings:
        level = min(depth for _, depth, _ in headings)
        if headings[0][1] != level:
            break
        peers = [(start, title) for start, depth, title in headings if depth == level]
        if len(peers) == 1:
            headings = headings[1:]
            continue
        terms = _words(query)
        starts = [start for start, _ in peers] + [len(body)]
        selected = [
            body[start : starts[i + 1]].rstrip()
            for i, (start, title) in enumerate(peers)
            if terms.intersection(_words(title))
        ]
        if 0 < len(selected) < len(peers):
            intro = body[: starts[0]].rstrip()
            parts = ([intro] if intro else []) + selected
            if sum(map(len, parts)) + 2 * (len(parts) - 1) <= limit:
                return "\n\n".join(parts)
        break
    return body[:limit]
