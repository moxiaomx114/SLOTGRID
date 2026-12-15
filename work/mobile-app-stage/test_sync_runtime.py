import ipaddress
from pathlib import Path
import hashlib
import json
import socket
import ssl
from tempfile import TemporaryDirectory
import urllib.request
import unittest
from unittest.mock import patch

from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization

from memory import Store
from sync_runtime import ensure_host_certificate, local_lan_ipv4
from sync_runtime import SyncRuntime


class SyncRuntimeCertificateTests(unittest.TestCase):
    def test_certificate_is_reused_for_same_host_and_has_ip_san(self):
        with TemporaryDirectory() as directory:
            first = ensure_host_certificate(Path(directory), "192.168.1.40")
            second = ensure_host_certificate(Path(directory), "192.168.1.40")
            certificate = x509.load_pem_x509_certificate(first[0].read_bytes())
            private_key = serialization.load_pem_private_key(first[1].read_bytes(), None)

            self.assertEqual(first, second)
            self.assertIn(
                ipaddress.ip_address("192.168.1.40"),
                certificate.extensions.get_extension_for_class(
                    x509.SubjectAlternativeName,
                ).value.get_values_for_type(x509.IPAddress),
            )
            self.assertEqual(
                certificate.public_key().public_numbers(),
                private_key.public_key().public_numbers(),
            )
            self.assertEqual(
                certificate.fingerprint(hashes.SHA256()).hex(), first[2],
            )

    def test_certificate_rotates_when_lan_address_changes(self):
        with TemporaryDirectory() as directory:
            first = ensure_host_certificate(Path(directory), "192.168.1.40")
            second = ensure_host_certificate(Path(directory), "192.168.1.41")

            self.assertNotEqual(first[2], second[2])
            self.assertIn(
                ipaddress.ip_address("192.168.1.41"),
                x509.load_pem_x509_certificate(second[0].read_bytes())
                .extensions.get_extension_for_class(x509.SubjectAlternativeName)
                .value.get_values_for_type(x509.IPAddress),
            )

    def test_local_address_is_private_ipv4(self):
        records = [
            (2, 1, 6, "", ("169.254.8.9", 0)),
            (2, 1, 6, "", ("192.168.4.12", 0)),
        ]
        with patch("sync_runtime.socket.getaddrinfo", return_value=records):
            address = ipaddress.ip_address(local_lan_ipv4())
        self.assertTrue(address.version == 4 and address.is_private)

    def test_local_address_refuses_public_or_link_local_only_interfaces(self):
        records = [
            (2, 1, 6, "", ("49.140.103.67", 0)),
            (2, 1, 6, "", ("169.254.8.9", 0)),
        ]
        with patch("sync_runtime.socket.getaddrinfo", return_value=records):
            with self.assertRaisesRegex(RuntimeError, "局域网 IPv4"):
                local_lan_ipv4()

    def test_all_interfaces_runtime_advertises_usb_and_lan_urls_with_matching_san(self):
        with TemporaryDirectory() as directory:
            root = Path(directory)
            campus = root / "campus.json"
            campus.write_bytes(Path(__file__).with_name("campus.json").read_bytes())
            store = Store(root / "personal.sqlite", campus)
            runtime = SyncRuntime(store, root / "sync", host="0.0.0.0", port=0)
            with patch("sync_runtime.local_lan_ipv4", return_value="192.168.4.12"):
                try:
                    runtime.start()
                    port = runtime.socket.getsockname()[1]
                    self.assertEqual(runtime.socket.getsockname()[0], "0.0.0.0")
                    self.assertEqual(runtime.address, f"https://127.0.0.1:{port}")
                    self.assertEqual(runtime.usb_address, runtime.address)
                    self.assertEqual(runtime.lan_address, f"https://192.168.4.12:{port}")
                    certificate = x509.load_pem_x509_certificate(
                        (root / "sync" / "tls" / "sync-host.pem").read_bytes(),
                    )
                    sans = certificate.extensions.get_extension_for_class(
                        x509.SubjectAlternativeName,
                    ).value
                    self.assertEqual(
                        set(sans.get_values_for_type(x509.IPAddress)),
                        {ipaddress.ip_address("127.0.0.1"), ipaddress.ip_address("192.168.4.12")},
                    )
                    self.assertIn("localhost", sans.get_values_for_type(x509.DNSName))
                    response = urllib.request.urlopen(
                        f"{runtime.usb_address}/health",
                        context=ssl._create_unverified_context(),
                        timeout=3,
                    )
                    with response:
                        self.assertEqual(json.loads(response.read())["status"], "ok")
                finally:
                    runtime.stop()
                    store.close()

    def test_https_server_serves_health_and_stops_its_thread(self):
        with TemporaryDirectory() as directory:
            root = Path(directory)
            campus = root / "campus.json"
            campus.write_bytes(Path(__file__).with_name("campus.json").read_bytes())
            store = Store(root / "personal.sqlite", campus)
            runtime = SyncRuntime(store, root / "sync", host="127.0.0.1", port=0)
            try:
                runtime.start()
                server_thread = runtime.thread
                request = urllib.request.Request(f"{runtime.address}/health")
                response = urllib.request.urlopen(
                    request, context=ssl._create_unverified_context(), timeout=3,
                )
                certificate_der = response.fp.raw._sock.getpeercert(binary_form=True)
                self.assertEqual(
                    hashlib.sha256(certificate_der).hexdigest(),
                    runtime.fingerprint_sha256,
                )
                health = json.loads(response.read())
                self.assertEqual((health["status"], health["api_version"], health["protocolVersion"]), ("ok", 1, 2))
                self.assertTrue(health["capabilities"]["syncV1"])
                self.assertTrue(health["capabilities"]["syncV2"])
                self.assertEqual(runtime.usb_address, "")
                self.assertEqual(runtime.lan_address, runtime.address)
            finally:
                address, port = runtime.host, int(runtime.address.rsplit(":", 1)[1])
                runtime.stop()
                store.close()
            self.assertFalse(server_thread.is_alive())
            probe = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
            self.addCleanup(probe.close)
            self.assertNotEqual(probe.connect_ex((address, port)), 0)


if __name__ == "__main__":
    unittest.main()
