"""Probe and maintain only Slotgrid-labeled sandbox worker resources."""

import json
import os
import shutil
import subprocess
from pathlib import Path

LABEL = "com.slotgrid.sandbox=worker"
IMAGE = "slotgrid-sandbox:local"
COMPOSE_FILE = Path(__file__).with_name("docker-compose.sandbox.yml")


_LIVE_PROBE_CACHE = None


def _windows_probe():
    global _LIVE_PROBE_CACHE
    if os.name != "nt":
        return {"jobObject": False, "acl": False}
    try:
        import ctypes
        from sandbox import (
            _current_windows_sid,
            _probe_windows_capabilities,
            _windows_system_tools,
            probe_sandbox_capabilities,
        )
        _, icacls = _windows_system_tools()
        sid = _current_windows_sid()
        kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
        job_object = callable(getattr(kernel32, "CreateJobObjectW", None))
        strict = _probe_windows_capabilities()
        strict_static_ok = bool(
            job_object and sid and icacls.is_file()
            and strict["restrictedTokenSupported"]
            and strict["lowIntegritySupported"]
            and strict["jobObjectSupported"]
            and strict["aclIsolationSupported"]
        )
        worker_ready = False
        if strict_static_ok:
            if _LIVE_PROBE_CACHE is None:
                live = probe_sandbox_capabilities(run_live_probe=True)
                _LIVE_PROBE_CACHE = bool(live.get("workerProbe", {}).get("passed"))
            worker_ready = _LIVE_PROBE_CACHE
        return {"jobObject": job_object, "acl": bool(sid and icacls.is_file()),
                "restrictedToken": strict["restrictedTokenSupported"],
                "lowIntegrity": strict["lowIntegritySupported"],
                "workerReady": worker_ready}
    except Exception:
        return {"jobObject": False, "acl": False}


def probe_capabilities():
    windows = _windows_probe()
    docker_path = shutil.which("docker")
    installed = docker_path is not None
    reachable = False
    image_ready = False
    image_digest = None
    digest_pinned = os.environ.get("SLOTGRID_SANDBOX_PINNED_DIGEST") or None
    if installed:
        try:
            info = subprocess.run([docker_path, "info", "--format", "{{.ServerVersion}}"],
                                  capture_output=True, text=True, timeout=3, check=False)
            reachable = info.returncode == 0
            if reachable:
                inspect = subprocess.run(
                    [docker_path, "image", "inspect", IMAGE, "--format",
                     '{{ index .Config.Labels "com.slotgrid.sandbox" }}|{{json .RepoDigests}}'],
                    capture_output=True, text=True, timeout=3, check=False,
                )
                if inspect.returncode == 0:
                    try:
                        label, raw_digests = inspect.stdout.strip().split("|", 1)
                        digests = json.loads(raw_digests)
                    except (ValueError, TypeError):
                        digests = []
                        label = ""
                    image_digest = digests[0] if isinstance(digests, list) and digests else None
                    image_ready = (
                        label == "worker" and bool(digest_pinned)
                        and isinstance(digests, list)
                        and any(item == digest_pinned or item.endswith("@" + digest_pinned)
                                for item in digests if isinstance(item, str))
                    )
        except (OSError, subprocess.TimeoutExpired):
            reachable = False
    docker = {"installed": installed, "daemonReachable": reachable, "imageReady": image_ready,
              "digestPinned": bool(digest_pinned), "pinnedDigest": digest_pinned,
              "imageDigest": image_digest}
    windows_ready = windows.get("workerReady", False)
    active = "docker" if image_ready else ("windows_restricted_job" if windows_ready else "unavailable")
    return {
        "activeBackend": active,
        "windows": windows,
        "docker": docker,
        "maintenance": {"cleanup": reachable, "rebuild": reachable},
    }


def maintain(action):
    if action not in {"cleanup", "rebuild"}:
        raise ValueError("maintenance_action_invalid")
    state = probe_capabilities()
    if not state["docker"]["daemonReachable"]:
        return {"available": False, "action": action, "code": "capability_unavailable",
                "capabilities": state}
    docker = shutil.which("docker")
    listing = subprocess.run(
        [docker, "ps", "-aq", "--filter", f"label={LABEL}"],
        capture_output=True, text=True, timeout=10, check=False,
    )
    if listing.returncode != 0:
        raise RuntimeError("docker_container_list_failed")
    containers = [item for item in listing.stdout.splitlines() if item]
    if containers:
        removed = subprocess.run([docker, "rm", "-f", *containers],
                                  capture_output=True, text=True, timeout=30, check=False)
        if removed.returncode != 0:
            raise RuntimeError("docker_container_cleanup_failed")
    images = subprocess.run(
        [docker, "image", "ls", "-q", "--filter", f"label={LABEL}"],
        capture_output=True, text=True, timeout=10, check=False,
    )
    if images.returncode != 0:
        raise RuntimeError("docker_image_list_failed")
    image_ids = list(dict.fromkeys(item for item in images.stdout.splitlines() if item))
    if image_ids:
        removed = subprocess.run([docker, "image", "rm", "-f", *image_ids],
                                 capture_output=True, text=True, timeout=30, check=False)
        if removed.returncode != 0:
            raise RuntimeError("docker_image_cleanup_failed")
    if action == "rebuild":
        result = subprocess.run(
            [docker, "compose", "-f", str(COMPOSE_FILE), "build", "--no-cache", "sandbox_worker"],
            capture_output=True, text=True, timeout=600, check=False,
        )
        if result.returncode != 0:
            raise RuntimeError("docker_worker_rebuild_failed")
    return {"available": True, "action": action, "removedContainers": len(containers),
            "removedImages": len(image_ids), "rebuilt": action == "rebuild",
            "capabilities": probe_capabilities()}


def main():
    import argparse
    parser = argparse.ArgumentParser()
    parser.add_argument("action", choices=("status", "cleanup", "rebuild"))
    args = parser.parse_args()
    result = probe_capabilities() if args.action == "status" else maintain(args.action)
    print(json.dumps(result, ensure_ascii=False, sort_keys=True))


if __name__ == "__main__":
    main()

