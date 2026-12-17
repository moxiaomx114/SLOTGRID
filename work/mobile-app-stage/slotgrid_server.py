"""Headless SLOTGRID LAN API entry point."""

import argparse
import signal
import threading
import webbrowser
from pathlib import Path

from memory import Store
from sync_runtime import SyncRuntime


def _arguments():
    parser = argparse.ArgumentParser(description="Start the SLOTGRID headless server")
    parser.add_argument("--db", default="data/slotgrid.sqlite3")
    parser.add_argument("--campus", default=str(Path(__file__).with_name("campus.json")))
    parser.add_argument("--host")
    parser.add_argument("--allow-lan", action="store_true",
                        help="Expose HTTPS pairing to private LAN IPv4 addresses")
    parser.add_argument("--port", type=int, default=8765)
    parser.add_argument("--web-dir")
    parser.add_argument("--console-dir")
    parser.add_argument("--open-console", action="store_true")
    parser.add_argument("--print-bootstrap-ticket", action="store_true")
    return parser.parse_args()


def main():
    args = _arguments()
    store = Store(args.db, args.campus)
    runtime = SyncRuntime(store, Path(args.db).resolve().parent,
                          host=args.host or ("0.0.0.0" if args.allow_lan else "127.0.0.1"),
                          allow_lan=args.allow_lan, port=args.port, web_dir=args.web_dir,
                          console_dir=args.console_dir)
    stopped = threading.Event()

    def request_stop(_signum, _frame):
        stopped.set()

    signal.signal(signal.SIGINT, request_stop)
    if hasattr(signal, "SIGTERM"):
        signal.signal(signal.SIGTERM, request_stop)
    if hasattr(signal, "SIGBREAK"):
        signal.signal(signal.SIGBREAK, request_stop)
    try:
        runtime.start()
        if args.print_bootstrap_ticket or args.open_console:
            ticket = runtime.registry.issue_bootstrap_ticket()
            if args.print_bootstrap_ticket:
                print(ticket, flush=True)
            if args.open_console:
                url = f"{runtime.address}/console/#ticket={ticket}"
                print(url, flush=True)
                webbrowser.open(url)
        if args.allow_lan:
            print(
                f"局域网 HTTPS 配对已启用：{runtime.lan_address}。"
                f"仅在可信私有网络中使用，并核对证书指纹 {runtime.fingerprint_sha256}。",
                flush=True,
            )
        # A bounded wait lets Python dispatch SIGBREAK on Windows.
        while not stopped.wait(timeout=0.2):
            pass
    except KeyboardInterrupt:
        pass
    finally:
        runtime.stop()
        store.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

