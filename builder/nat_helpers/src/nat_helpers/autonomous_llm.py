"""Identify authenticated autonomous requests for the main agent."""


def is_authenticated_autonomy_request() -> bool:
    """Read the execution scope from trusted request metadata."""
    from nat_helpers.identity import trusted_request_header_from_context

    try:
        return (
            trusted_request_header_from_context("x-daedalus-execution-scope").lower()
            == "autonomy"
        )
    except (ValueError, AttributeError, RuntimeError):
        return False
