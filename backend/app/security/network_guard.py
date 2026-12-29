"""Strict offline network guard for RUN_MODE=offline.

Monkeypatches socket.socket.connect (and socket.create_connection) plus provides
an httpx transport wrapper so that offline mode can only talk to localhost /
loopback and explicitly allowlisted local Docker services (ollama, chroma).
Every blocked attempt is logged, counted, and raises NetworkGuardError.
"""

from __future__ import annotations

import ipaddress
import logging
import socket
import threading
from typing import Iterable, Optional
from urllib.parse import urlparse

logger = logging.getLogger("clauseguard.network_guard")

DEFAULT_ALLOWED_HOSTS = frozenset({"localhost", "127.0.0.1", "::1", "ollama", "chroma", "clauseguard-ollama", "testserver"})


class NetworkGuardError(PermissionError):
    """Raised when outbound network access is attempted while RUN_MODE=offline."""


def _is_loopback_ip(host: str) -> bool:
    try:
        ip = ipaddress.ip_address(host.strip("[]"))
        return ip.is_loopback
    except ValueError:
        return False


def _extract_host_from_addr(address: object) -> str:
    if isinstance(address, tuple) and address:
        return str(address[0])
    if isinstance(address, str):
        return address
    return ""


def _host_from_url(url: str) -> str:
    try:
        return (urlparse(url).hostname or "").strip().lower()
    except Exception:
        return ""


class NetworkGuardState:
    """Thread-safe tracker and enforcer for offline outbound network restrictions."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self.active: bool = False
        self.allowed_hosts: set[str] = set(DEFAULT_ALLOWED_HOSTS)
        self.blocked_attempts: list[dict[str, str]] = []
        self.connection_attempts: list[str] = []
        self._orig_socket_connect = None
        self._orig_create_connection = None

    def configure_allowed_hosts(self, extra_hosts: Iterable[str] = (), ollama_base_url: str = "") -> None:
        hosts = set(DEFAULT_ALLOWED_HOSTS)
        for h in extra_hosts:
            cleaned = (h or "").strip().lower()
            if cleaned:
                hosts.add(cleaned)
        if ollama_base_url:
            oh = _host_from_url(ollama_base_url)
            if oh:
                hosts.add(oh)
        with self._lock:
            self.allowed_hosts = hosts

    def is_host_allowed(self, host: str) -> bool:
        normalized = (host or "").strip().lower().strip("[]")
        if not normalized:
            # Unix domain sockets / unnamed local IPC
            return True
        if _is_loopback_ip(normalized):
            return True
        with self._lock:
            return normalized in self.allowed_hosts

    def check_host(self, host: str, source: str = "socket") -> None:
        normalized = (host or "").strip().lower().strip("[]")
        with self._lock:
            if normalized:
                self.connection_attempts.append(normalized)
        if not self.is_host_allowed(normalized):
            entry = {"host": normalized, "source": source}
            with self._lock:
                self.blocked_attempts.append(entry)
            msg = f"Offline network guard blocked outbound {source} connection to '{normalized}'."
            logger.error(msg)
            raise NetworkGuardError(msg)

    def reset_counters(self) -> None:
        with self._lock:
            self.blocked_attempts.clear()
            self.connection_attempts.clear()

    def get_non_localhost_attempts(self) -> list[str]:
        with self._lock:
            return [h for h in self.connection_attempts if h not in DEFAULT_ALLOWED_HOSTS and not _is_loopback_ip(h)]

    def snapshot(self) -> dict[str, object]:
        with self._lock:
            return {
                "active": self.active,
                "allowed_hosts": sorted(self.allowed_hosts),
                "blocked_count": len(self.blocked_attempts),
                "blocked_attempts": list(self.blocked_attempts[-20:]),
            }

    def install(self, *, extra_hosts: Iterable[str] = (), ollama_base_url: str = "") -> None:
        self.configure_allowed_hosts(extra_hosts=extra_hosts, ollama_base_url=ollama_base_url)
        with self._lock:
            if self.active:
                return
            self._orig_socket_connect = socket.socket.connect
            self._orig_create_connection = socket.create_connection
            state = self

            def guarded_connect(sock_self: socket.socket, address: object):
                # AF_UNIX sockets use string/bytes filesystem paths and are strictly local
                if getattr(sock_self, "family", None) == getattr(socket, "AF_UNIX", -1):
                    return state._orig_socket_connect(sock_self, address)  # type: ignore[misc]
                host = _extract_host_from_addr(address)
                state.check_host(host, source="socket.connect")
                return state._orig_socket_connect(sock_self, address)  # type: ignore[misc]

            def guarded_create_connection(address: tuple[str, int], *args, **kwargs):
                host = _extract_host_from_addr(address)
                state.check_host(host, source="socket.create_connection")
                return state._orig_create_connection(address, *args, **kwargs)  # type: ignore[misc]

            socket.socket.connect = guarded_connect  # type: ignore[assignment]
            socket.create_connection = guarded_create_connection  # type: ignore[assignment]
            self.active = True
            logger.info("Offline network guard activated (allowed hosts: %s)", sorted(self.allowed_hosts))

    def uninstall(self) -> None:
        with self._lock:
            if not self.active:
                return
            if self._orig_socket_connect is not None:
                socket.socket.connect = self._orig_socket_connect  # type: ignore[assignment]
            if self._orig_create_connection is not None:
                socket.create_connection = self._orig_create_connection  # type: ignore[assignment]
            self._orig_socket_connect = None
            self._orig_create_connection = None
            self.active = False


network_guard = NetworkGuardState()


def build_guarded_httpx_transport(guard: Optional[NetworkGuardState] = None):
    """Build an httpx.AsyncBaseTransport wrapper that enforces the offline host allowlist."""
    import httpx

    active_guard = guard or network_guard

    class GuardedAsyncTransport(httpx.AsyncHTTPTransport):
        async def handle_async_request(self, request: httpx.Request) -> httpx.Response:
            host = (request.url.host or "").strip().lower()
            if active_guard.active:
                active_guard.check_host(host, source="httpx")
            return await super().handle_async_request(request)

    return GuardedAsyncTransport()
