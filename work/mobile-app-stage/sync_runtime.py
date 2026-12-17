"""Own the LAN HTTPS server and its persisted host certificate."""

from __future__ import annotations

import ipaddress
import json
import os
from pathlib import Path
import socket
import threading
import time

from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import rsa
from cryptography.x509.oid import NameOID


def local_lan_ipv4() -> str:
    """Return the preferred private IPv4 address used for a LAN connection."""
    candidates = []
    try:
        for result in socket.getaddrinfo(socket.gethostname(), None, socket.AF_INET):
            address = result[4][0]
            parsed = ipaddress.ip_address(address)
            if parsed.is_private and not parsed.is_loopback and not parsed.is_link_local:
                if address not in candidates:
                    candidates.append(address)
    except OSError:
        pass

    if not candidates:
        raise RuntimeError("未发现可用的局域网 IPv4 地址，请连接 Wi-Fi 或有线网络后重试")
    return candidates[0]


def ensure_host_certificate(directory: Path, host: str) -> tuple[Path, Path, str]:
    """Create or reuse a self-signed HTTPS certificate for the current LAN IP."""
    directory.mkdir(parents=True, exist_ok=True)
    certificate_path = directory / "sync-host.pem"
    private_key_path = directory / "sync-host-key.pem"
    address = ipaddress.ip_address(host)

    if certificate_path.is_file() and private_key_path.is_file():
        try:
            certificate = x509.load_pem_x509_certificate(certificate_path.read_bytes())
            private_key = serialization.load_pem_private_key(
                private_key_path.read_bytes(), password=None,
            )
            san = certificate.extensions.get_extension_for_class(
                x509.SubjectAlternativeName,
            ).value
            contains_host = address in san.get_values_for_type(x509.IPAddress)
            contains_loopback = ipaddress.ip_address("127.0.0.1") in san.get_values_for_type(x509.IPAddress)
            contains_localhost = "localhost" in san.get_values_for_type(x509.DNSName)
            currently_valid = certificate.not_valid_before_utc.timestamp() <= time.time() < (
                certificate.not_valid_after_utc.timestamp()
            )
            key_matches = certificate.public_key().public_numbers() == (
                private_key.public_key().public_numbers()
            )
            if contains_host and contains_loopback and contains_localhost and currently_valid and key_matches:
                fingerprint = certificate.fingerprint(hashes.SHA256()).hex()
                return certificate_path, private_key_path, fingerprint
        except (ValueError, OSError, x509.ExtensionNotFound):
            pass

    private_key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    subject = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, host)])
    now = time.time()
    from datetime import datetime, timedelta, timezone

    created_at = datetime.fromtimestamp(now, timezone.utc)
    certificate = (
        x509.CertificateBuilder()
        .subject_name(subject)
        .issuer_name(subject)
        .public_key(private_key.public_key())
        .serial_number(x509.random_serial_number())
        .not_valid_before(created_at - timedelta(minutes=5))
        .not_valid_after(created_at + timedelta(days=365))
        .add_extension(
            x509.SubjectAlternativeName([
                x509.IPAddress(address),
                *([x509.IPAddress(ipaddress.ip_address("127.0.0.1"))]
                  if address != ipaddress.ip_address("127.0.0.1") else []),
                x509.DNSName("localhost"),
            ]),
            critical=False,
        )
        .add_extension(x509.BasicConstraints(ca=False, path_length=None), critical=True)
        .sign(private_key, hashes.SHA256())
    )
    private_key_path.write_bytes(private_key.private_bytes(
        encoding=serialization.Encoding.PEM,
        format=serialization.PrivateFormat.PKCS8,
        encryption_algorithm=serialization.NoEncryption(),
    ))
    certificate_path.write_bytes(certificate.public_bytes(serialization.Encoding.PEM))
    try:
        os.chmod(private_key_path, 0o600)
    except OSError:
        pass
    fingerprint = certificate.fingerprint(hashes.SHA256()).hex()
    return certificate_path, private_key_path, fingerprint


class SyncRuntime:
    """Run a TLS-enabled Uvicorn server on one selected LAN interface."""

    def __init__(self, store, data_dir, *, host=None, port=8765, intent_handler=None,
                 web_dir=None, console_dir=None, run_engine=None, allow_lan=True):
        self.store = store
        self.data_dir = Path(data_dir)
        self.host = host
        self.port = port
        self.intent_handler = intent_handler
        self.web_dir = web_dir
        self.console_dir = console_dir
        self.run_engine = run_engine
        self.allow_lan = bool(allow_lan)
        self.server = None
        self.thread = None
        self.socket = None
        self.registry = None
        self.address = None
        self.usb_address = None
        self.lan_address = None
        self.fingerprint_sha256 = None
        self._startup_error = None

    def start(self):
        if self.thread is not None and self.thread.is_alive():
            return self
        if self.server is not None or self.registry is not None or self.socket is not None:
            self.stop()

        import uvicorn
        from sync_api import create_sync_app
        from sync_protocol import PairingRegistry

        self.host = self.host or local_lan_ipv4()
        dual_bind = self.host == "0.0.0.0"
        lan_host = self.host
        if dual_bind:
            try:
                lan_host = local_lan_ipv4()
            except RuntimeError:
                lan_host = "127.0.0.1"
        certificate, private_key, fingerprint = ensure_host_certificate(
            self.data_dir / "tls", lan_host,
        )
        server_socket = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        try:
            server_socket.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            server_socket.bind((self.host, self.port))
            server_socket.listen(128)
            server_socket.setblocking(False)
            actual_port = server_socket.getsockname()[1]
            self.registry = PairingRegistry(self.data_dir / "devices.sqlite")
            self.usb_address = f"https://127.0.0.1:{actual_port}" if dual_bind else ""
            self.lan_address = f"https://{lan_host}:{actual_port}"
            runtime_info = {
                "usb_base_url": self.usb_address,
                "lan_base_url": self.lan_address,
                "fingerprint_sha256": fingerprint,
                "allow_lan": self.allow_lan,
            }
            app = create_sync_app(self.store, self.registry, self.intent_handler,
                                  run_engine=self.run_engine, web_dir=self.web_dir,
                                  console_dir=self.console_dir, runtime_info=runtime_info)
            config = uvicorn.Config(
                app,
                host=self.host,
                port=actual_port,
                ssl_certfile=str(certificate),
                ssl_keyfile=str(private_key),
                log_level="warning",
                access_log=False,
            )
            self.server = uvicorn.Server(config)
            self.socket = server_socket
            self.fingerprint_sha256 = fingerprint
            self.address = f"https://127.0.0.1:{actual_port}" if dual_bind else f"https://{self.host}:{actual_port}"
        except BaseException:
            server_socket.close()
            if self.registry is not None:
                self.registry.close()
                self.registry = None
            raise

        def serve():
            try:
                self.server.run(sockets=[server_socket])
            except BaseException as error:
                self._startup_error = error

        self.thread = threading.Thread(target=serve, name="lan-sync-server", daemon=True)
        self.thread.start()
        deadline = time.monotonic() + 10
        while time.monotonic() < deadline:
            if self._startup_error is not None:
                self.stop()
                raise RuntimeError(f"局域网同步服务启动失败：{self._startup_error}") from self._startup_error
            if self.server.started:
                return self
            if not self.thread.is_alive():
                raise RuntimeError("局域网同步服务提前退出")
            time.sleep(0.025)

        self.stop()
        raise RuntimeError("局域网同步服务启动超时")

    def stop(self):
        if self.server is not None:
            self.server.should_exit = True
        if self.thread is not None and self.thread.is_alive():
            self.thread.join(timeout=10)
        if self.socket is not None:
            try:
                self.socket.close()
            except OSError:
                pass
        if self.registry is not None:
            self.registry.close()
        self.server = None
        self.thread = None
        self.socket = None
        self.registry = None

    def pairing_payload(self):
        if not self.address or not self.registry:
            raise RuntimeError("局域网同步服务尚未启动")
        return json.dumps({
            "base_url": self.address,
            "code": self.registry.current_code(),
            "fingerprint_sha256": self.fingerprint_sha256,
        }, ensure_ascii=False, separators=(",", ":"))
