"""Upstream fetches that refuse a redirect onto a different host."""

from __future__ import annotations

import urllib.error
import urllib.parse
import urllib.request

LOOPBACK_HTTP_HOSTS = {"127.0.0.1", "localhost", "::1"}
_REDIRECT_STATUSES = {301, 302, 303, 307, 308}


class UpstreamError(Exception):
    """The remote service failed or misbehaved (reported as 502, not as a bad request)."""


class _NoAutoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def validate_upstream_url(url: str) -> str:
    """Allow https anywhere, and plain http only for a receiver on this machine."""
    raw = url.strip()
    parts = urllib.parse.urlsplit(raw)
    if parts.username or parts.password:
        raise ValueError("Upstream URL must not include a username or password")
    host = (parts.hostname or "").lower().strip("[]")
    if parts.scheme == "https" and host:
        return raw
    if parts.scheme == "http" and host in LOOPBACK_HTTP_HOSTS:
        return raw
    raise ValueError(
        "Upstream URL must be https, or http on this machine (127.0.0.1, localhost, ::1): "
        + raw
    )


def _endpoint_key(url: str) -> tuple[str, str, int]:
    parts = urllib.parse.urlsplit(url)
    host = (parts.hostname or "").lower().strip("[]")
    if parts.port is not None:
        port = parts.port
    elif parts.scheme == "https":
        port = 443
    else:
        port = 80
    return (parts.scheme, host, port)


def read_url(
    url: str,
    *,
    headers: dict[str, str],
    timeout: float,
    max_bytes: int,
    max_hops: int = 3,
    allowed_redirect_hosts: set[str] | frozenset[str] | None = None,
) -> bytes:
    """GET url. A redirect is followed only when it stays on the same scheme+host+port,
    or lands on an explicitly allowed sibling host (same scheme) from allowed_redirect_hosts.
    """
    current = validate_upstream_url(url)
    origin = _endpoint_key(current)
    extra_hosts = {
        h.lower().strip("[]")
        for h in (allowed_redirect_hosts or ())
        if isinstance(h, str) and h.strip()
    }
    opener = urllib.request.build_opener(_NoAutoRedirect)
    for hop in range(max_hops + 1):
        req = urllib.request.Request(current, headers=headers, method="GET")
        try:
            resp = opener.open(req, timeout=timeout)
        except urllib.error.HTTPError as exc:
            try:
                if exc.code not in _REDIRECT_STATUSES:
                    raise
                if hop == max_hops:
                    raise UpstreamError("Upstream redirect limit reached")
                loc = exc.headers.get("Location") if exc.headers else None
                if not loc:
                    raise UpstreamError("Upstream redirect had no Location")
                nxt = validate_upstream_url(urllib.parse.urljoin(current, loc))
                nxt_key = _endpoint_key(nxt)
                if nxt_key != origin:
                    same_scheme = nxt_key[0] == origin[0]
                    if not (same_scheme and nxt_key[1] in extra_hosts):
                        raise UpstreamError("Upstream redirect left the allowed host")
                current = nxt
                continue
            finally:
                exc.close()
        try:
            status = getattr(resp, "status", None) or resp.getcode()
            if status != 200:
                err = urllib.error.HTTPError(current, status, "Upstream error", resp.headers, None)
                raise err
            data = resp.read(max_bytes + 1)
        finally:
            resp.close()
        if len(data) > max_bytes:
            raise UpstreamError("Upstream response exceeded size safety limit")
        return data
    raise UpstreamError("Upstream redirect limit reached")
