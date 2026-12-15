"""校园规划工具代理。只运行同目录内受信任的 routes.py，接受有界 JSON 数据。

子进程在临时目录中执行。加载内置工具后，用 Python audit hook 拒绝文件、
网络和新进程操作。这是固定工具的能力边界，不是运行任意 Python 的 OS 沙箱。
安装目录及解释器须可信。调用者可见的两个动作只有 plan 和 audit。
"""

import json
import math
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile
import time


_JOB_ACTIVE_PROCESS_LIMIT = 2
_JOB_MEMORY_LIMIT = 256 * 1024 * 1024
_JOB_CPU_RATE = 2000
_WINDOWS_USER_SID = None
_WINDOWS_ACL_STATUS = "Windows 专属，尚未验证"
_MINIMAL_ENVIRONMENT_KEYS = ("SystemRoot", "WINDIR")
_WINDOWS_WORKER_ENV_ALLOWLIST = ("SystemRoot", "WINDIR", "TEMP", "TMP", "PATH", "PYTHONHOME")
_LOW_INTEGRITY_SID = "S-1-16-4096"
_WINDOWS_WORKER_INPUT = "--worker-input"
_WINDOWS_WORKER_OUTPUT = "--worker-output"
_CREATE_SUSPENDED = 0x00000004
_CREATE_UNICODE_ENVIRONMENT = 0x00000400
_CREATE_NO_WINDOW = 0x08000000


def _windows_creation_flags():
    """Return the only flags allowed for a Low IL CreateProcessAsUser call."""
    return _CREATE_SUSPENDED | _CREATE_UNICODE_ENVIRONMENT


def _is_windows():
    return os.name == "nt"


def _windows_system_tools():
    system32 = Path(os.environ.get("SystemRoot", r"C:\Windows")) / "System32"
    return system32 / "whoami.exe", system32 / "icacls.exe"


def _current_windows_sid():
    global _WINDOWS_USER_SID
    if _WINDOWS_USER_SID is not None:
        return _WINDOWS_USER_SID
    whoami, _ = _windows_system_tools()
    try:
        result = subprocess.run(
            [str(whoami), "/user", "/fo", "csv", "/nh"],
            capture_output=True, text=True, check=True, shell=False,
            encoding="mbcs", errors="replace",
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
    except (OSError, subprocess.SubprocessError) as error:
        raise ToolError(f"无法获取当前 Windows 用户 SID：{error}") from None
    match = re.search(r"S-1-(?:\d+-)+\d+", result.stdout)
    if not match:
        raise ToolError("无法从 whoami 输出解析当前用户 SID")
    _WINDOWS_USER_SID = match.group(0)
    return _WINDOWS_USER_SID


def _apply_windows_dir_acl(directory):
    """Give only the current user and SYSTEM access, with a Low IL label."""
    global _WINDOWS_ACL_STATUS
    if not _is_windows():
        return
    _, icacls = _windows_system_tools()
    sid = _current_windows_sid()
    command = [str(icacls), str(directory), "/inheritance:r", "/grant:r",
               f"*{sid}:(OI)(CI)F", "/grant", "*S-1-5-18:(OI)(CI)F",
               "/setintegritylevel", "(OI)(CI)L"]
    try:
        result = subprocess.run(
            command, capture_output=True, text=True, check=False, shell=False,
            encoding="mbcs", errors="replace",
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
    except OSError as error:
        _WINDOWS_ACL_STATUS = "应用失败"
        raise ToolError(f"无法应用工具临时目录最小权限 ACL：{error}") from None
    if result.returncode:
        _WINDOWS_ACL_STATUS = "应用失败"
        raise ToolError("无法应用工具临时目录最小权限 ACL（icacls 返回失败）")
    _WINDOWS_ACL_STATUS = "已启用（当前用户与 SYSTEM，Low IL 标签）"


def _apply_windows_runtime_acl(paths):
    """Verify fixed interpreter/worker paths; only grant RX on per-test temp fixtures."""
    if not _is_windows():
        return
    temp_root = Path(tempfile.gettempdir()).resolve()
    _, icacls = _windows_system_tools()
    sid = _current_windows_sid()
    for raw_path in paths:
        path = Path(raw_path)
        if not path.exists():
            raise ToolError(f"Low IL 工具运行时路径不存在：{path}")
        try:
            resolved = path.resolve()
            in_temp = resolved == temp_root or temp_root in resolved.parents
        except OSError:
            in_temp = False
        if in_temp:
            result = subprocess.run(
                [str(icacls), str(resolved), "/grant", f"*{sid}:(OI)(CI)RX"],
                capture_output=True, text=True, check=False, shell=False,
                encoding="mbcs", errors="replace",
                creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
            )
            if result.returncode:
                detail = (result.stderr or result.stdout or "").strip()[-240:]
                raise ToolError(f"无法为 Low IL 临时夹具授予读取权限：{detail}")


def sandbox_policy_summary():
    """Return a secret-free snapshot of sandbox policy and recent evidence."""
    root = Path(getattr(sys, "_MEIPASS", Path(__file__).resolve().parent))
    evidence = None
    try:
        lines = (root / "evidence-llm" / "isolation.txt").read_text(encoding="utf-8")
        summary = re.findall(r"(?:Ran \d+ tests? in [0-9.]+s|OK(?: \(skipped=\d+\))?|FAILED \(failures=\d+, errors=\d+\))", lines)
        evidence = {"available": True, "test_summary": summary[-1] if summary else "已生成"}
    except OSError:
        pass
    return {
        "job_process_limit": _JOB_ACTIVE_PROCESS_LIMIT,
        "memory_limit_mib": _JOB_MEMORY_LIMIT // (1024 * 1024),
        "cpu_limit_percent": _JOB_CPU_RATE // 100,
        "windows_job_object": "enabled" if _is_windows() else "Windows only",
        "windows_icacls_minimal_acl": _WINDOWS_ACL_STATUS,
        "python_audit_blocked_prefixes": (
            "open", "os.*", "socket.*", "subprocess.*", "ctypes.*", "winreg.*", "mmap.*",
            "pty.*", "shutil.*", "webbrowser.*", "sqlite3.*", "_winapi.*", "_posixsubprocess.*",
        ),
        "minimal_environment_allowlist": _MINIMAL_ENVIRONMENT_KEYS,
        "python_audit_hook": True,
        "minimal_environment": True,
        "latest_isolation_evidence": evidence,
    }


def _windows_job_types():
    import ctypes
    from ctypes import wintypes

    class BasicLimitInformation(ctypes.Structure):
        _fields_ = [
            ("PerProcessUserTimeLimit", ctypes.c_longlong),
            ("PerJobUserTimeLimit", ctypes.c_longlong),
            ("LimitFlags", wintypes.DWORD),
            ("MinimumWorkingSetSize", ctypes.c_size_t),
            ("MaximumWorkingSetSize", ctypes.c_size_t),
            ("ActiveProcessLimit", wintypes.DWORD),
            ("Affinity", ctypes.c_size_t),
            ("PriorityClass", wintypes.DWORD),
            ("SchedulingClass", wintypes.DWORD),
        ]

    class IoCounters(ctypes.Structure):
        _fields_ = [(name, ctypes.c_ulonglong) for name in (
            "ReadOperationCount", "WriteOperationCount", "OtherOperationCount",
            "ReadTransferCount", "WriteTransferCount", "OtherTransferCount",
        )]

    class ExtendedLimitInformation(ctypes.Structure):
        _fields_ = [
            ("BasicLimitInformation", BasicLimitInformation),
            ("IoInfo", IoCounters),
            ("ProcessMemoryLimit", ctypes.c_size_t),
            ("JobMemoryLimit", ctypes.c_size_t),
            ("PeakProcessMemoryUsed", ctypes.c_size_t),
            ("PeakJobMemoryUsed", ctypes.c_size_t),
        ]

    class CpuRateControlInformation(ctypes.Structure):
        _fields_ = [("ControlFlags", wintypes.DWORD), ("CpuRate", wintypes.DWORD)]

    return ctypes, wintypes, ExtendedLimitInformation, CpuRateControlInformation


def _create_windows_job_handle(process_handle):
    """Attach a suspended Win32 process and apply hard job limits."""
    if os.name != "nt":
        return None

    ctypes, wintypes, ExtendedLimitInformation, CpuRateControlInformation = _windows_job_types()
    if hasattr(process_handle, "value"):
        process_handle = process_handle.value
    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel32.CreateJobObjectW.argtypes = (wintypes.LPVOID, wintypes.LPCWSTR)
    kernel32.CreateJobObjectW.restype = wintypes.HANDLE
    kernel32.SetInformationJobObject.argtypes = (
        wintypes.HANDLE, wintypes.INT, wintypes.LPVOID, wintypes.DWORD,
    )
    kernel32.SetInformationJobObject.restype = wintypes.BOOL
    kernel32.AssignProcessToJobObject.argtypes = (wintypes.HANDLE, wintypes.HANDLE)
    kernel32.AssignProcessToJobObject.restype = wintypes.BOOL
    job = kernel32.CreateJobObjectW(None, None)
    if not job:
        raise ctypes.WinError(ctypes.get_last_error())

    try:
        limits = ExtendedLimitInformation()
        limits.BasicLimitInformation.LimitFlags = 0x0008 | 0x0200 | 0x2000
        limits.BasicLimitInformation.ActiveProcessLimit = _JOB_ACTIVE_PROCESS_LIMIT
        limits.JobMemoryLimit = _JOB_MEMORY_LIMIT
        if not kernel32.SetInformationJobObject(
            job, 9, ctypes.byref(limits), ctypes.sizeof(limits),
        ):
            raise ctypes.WinError(ctypes.get_last_error())

        cpu = CpuRateControlInformation()
        cpu.ControlFlags = 0x1 | 0x4
        cpu.CpuRate = _JOB_CPU_RATE
        if not kernel32.SetInformationJobObject(
            job, 15, ctypes.byref(cpu), ctypes.sizeof(cpu),
        ):
            raise ctypes.WinError(ctypes.get_last_error())

        if not kernel32.AssignProcessToJobObject(job, wintypes.HANDLE(process_handle)):
            raise ctypes.WinError(ctypes.get_last_error())
    except OSError:
        kernel32.CloseHandle(job)
        raise
    return job


def _create_windows_job(process):
    """Attach a subprocess.Popen worker and apply Win32 resource limits."""
    process_handle = getattr(process, "_handle", process)
    return _create_windows_job_handle(process_handle)


def _close_windows_job(job):
    if job is None:
        return
    ctypes, wintypes, _, _ = _windows_job_types()
    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel32.CloseHandle.argtypes = (wintypes.HANDLE,)
    kernel32.CloseHandle.restype = wintypes.BOOL
    kernel32.CloseHandle(job)


def _close_windows_handle(handle):
    if not handle:
        return
    import ctypes
    from ctypes import wintypes

    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel32.CloseHandle.argtypes = (wintypes.HANDLE,)
    kernel32.CloseHandle.restype = wintypes.BOOL
    kernel32.CloseHandle(handle)


def _probe_windows_capabilities():
    state = {
        "restrictedTokenSupported": False,
        "lowIntegritySupported": False,
        "jobObjectSupported": False,
        "aclIsolationSupported": False,
        "auditHookEnabled": True,
        "minimalEnvIsolated": True,
        "failClosed": True,
    }
    if not _is_windows():
        return state

    try:
        token = _create_low_integrity_token()
        try:
            token_state = _token_security_state(token)
            state["restrictedTokenSupported"] = token_state["restricted"]
            state["lowIntegritySupported"] = token_state["integrityRid"] == 0x1000
        finally:
            _close_windows_handle(token)
    except Exception as error:
        state["reason"] = f"restricted token: {error}"

    try:
        ctypes, wintypes, ExtendedLimitInformation, CpuRateControlInformation = _windows_job_types()
        kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
        kernel32.CreateJobObjectW.argtypes = (wintypes.LPVOID, wintypes.LPCWSTR)
        kernel32.CreateJobObjectW.restype = wintypes.HANDLE
        kernel32.SetInformationJobObject.argtypes = (
            wintypes.HANDLE, wintypes.INT, wintypes.LPVOID, wintypes.DWORD,
        )
        kernel32.SetInformationJobObject.restype = wintypes.BOOL
        job = kernel32.CreateJobObjectW(None, None)
        if not job:
            raise ctypes.WinError(ctypes.get_last_error())
        try:
            limits = ExtendedLimitInformation()
            limits.BasicLimitInformation.LimitFlags = 0x0008 | 0x0200 | 0x2000
            limits.BasicLimitInformation.ActiveProcessLimit = _JOB_ACTIVE_PROCESS_LIMIT
            limits.JobMemoryLimit = _JOB_MEMORY_LIMIT
            if not kernel32.SetInformationJobObject(
                job, 9, ctypes.byref(limits), ctypes.sizeof(limits),
            ):
                raise ctypes.WinError(ctypes.get_last_error())
            cpu = CpuRateControlInformation()
            cpu.ControlFlags = 0x5
            cpu.CpuRate = _JOB_CPU_RATE
            if not kernel32.SetInformationJobObject(
                job, 15, ctypes.byref(cpu), ctypes.sizeof(cpu),
            ):
                raise ctypes.WinError(ctypes.get_last_error())
            state["jobObjectSupported"] = True
        finally:
            _close_windows_handle(job)
    except Exception as error:
        state["jobReason"] = str(error)

    try:
        with tempfile.TemporaryDirectory(prefix="slotgrid-acl-probe-") as directory:
            _apply_windows_dir_acl(directory)
        state["aclIsolationSupported"] = True
    except Exception as error:
        state["aclReason"] = str(error)
    return state


def _probe_docker(pinned_digest=None):
    image = "slotgrid-sandbox:local"
    try:
        from sandbox_maintenance import IMAGE
        image = IMAGE
    except ImportError:
        pass
    result = {
        "available": False,
        "reason": "docker executable not found",
        "image": image,
        "pinnedDigest": pinned_digest,
    }
    docker = shutil.which("docker")
    if not docker:
        return result
    try:
        info = subprocess.run(
            [docker, "info", "--format", "{{.ServerVersion}}"],
            capture_output=True, text=True, timeout=3, check=False,
        )
    except (OSError, subprocess.TimeoutExpired) as error:
        result["reason"] = f"docker daemon probe failed: {error}"
        return result
    if info.returncode:
        result["reason"] = "docker daemon unavailable"
        return result
    try:
        inspect = subprocess.run(
            [docker, "image", "inspect", image, "--format",
             "{{.Id}}|{{json .Config.Labels}}|{{json .RepoDigests}}"],
            capture_output=True, text=True, timeout=3, check=False,
        )
    except (OSError, subprocess.TimeoutExpired) as error:
        result["reason"] = f"docker image probe failed: {error}"
        return result
    if inspect.returncode:
        result["reason"] = "sandbox image unavailable"
        return result
    try:
        image_id, labels_json, digests_json = inspect.stdout.strip().split("|", 2)
        labels = json.loads(labels_json)
        digests = json.loads(digests_json)
    except (ValueError, TypeError):
        result["reason"] = "docker image metadata invalid"
        return result
    if not isinstance(labels, dict) or labels.get("com.slotgrid.sandbox") != "worker":
        result["reason"] = "sandbox image label missing"
        return result
    if not pinned_digest:
        result["reason"] = "sandbox image digest is not pinned"
        return result
    if not re.fullmatch(r"sha256:[0-9a-f]{64}", pinned_digest):
        result["reason"] = "pinned digest must use sha256"
        return result
    candidates = set(digests if isinstance(digests, list) else ())
    candidates.add(image_id)
    if not any(candidate == pinned_digest or candidate.endswith("@" + pinned_digest)
               for candidate in candidates):
        result["reason"] = "sandbox image digest mismatch"
        return result
    result["image"] = f"{image}@{pinned_digest}"
    result["available"] = True
    result["reason"] = "ready"
    return result


def probe_sandbox_capabilities(*, run_live_probe=False, pinned_digest=None):
    """Report the active backend and the verified isolation primitives."""
    if pinned_digest is None:
        pinned_digest = os.environ.get("SLOTGRID_SANDBOX_PINNED_DIGEST") or None
    docker = _probe_docker(pinned_digest)
    windows = _probe_windows_capabilities()
    windows_ready = all(windows[key] for key in (
        "restrictedTokenSupported", "lowIntegritySupported", "jobObjectSupported",
        "aclIsolationSupported", "auditHookEnabled", "minimalEnvIsolated", "failClosed",
    ))
    worker_probe = {"available": False, "passed": False, "reason": "not_run"}
    if run_live_probe and _is_windows() and windows_ready:
        try:
            with tempfile.TemporaryDirectory(prefix="slotgrid-probe-outside-") as outside:
                external_path = Path(outside) / "host-protected.txt"
                external_path.write_text("host-owned", encoding="utf-8")
                with tempfile.TemporaryDirectory(prefix="slotgrid-probe-worker-") as directory:
                    _apply_windows_dir_acl(directory)
                    command = [sys.executable, "-I", "-S", "-B", str(_ENTRY),
                               "--probe-worker", "--external-path", str(external_path)]
                    telemetry = {}
                    returncode, output = _run_windows_worker(
                        command, b"{}", directory, 8, telemetry=telemetry,
                    )
                    response = json.loads(output.decode("utf-8"))
                    details = {**telemetry, **response.get("result", {})}
                    checks = (
                        details.get("restrictedToken") is True,
                        details.get("lowIntegrity") is True,
                        details.get("integrityRid") == 0x1000,
                        details.get("jobObjectAttached") is True,
                        details.get("sandboxDirectoryWriteAllowed") is True,
                        details.get("externalWriteDeniedByOS") is True,
                        details.get("minimalEnvironment") is True,
                        details.get("auditHookEnabled") is True,
                        details.get("fileOpenDeniedByAudit") is True,
                        details.get("fileReadDeniedByAudit") is True,
                        details.get("networkDeniedByAudit") is True,
                        details.get("childProcessDeniedByAudit") is True,
                        returncode == 0 and response.get("ok") is True,
                    )
                    worker_probe = {
                        "available": True, "passed": all(checks), "details": details,
                        "reason": "passed" if all(checks) else "isolation_check_failed",
                    }
        except Exception as error:
            worker_probe = {"available": True, "passed": False, "reason": str(error)}

    active_backend = "docker" if docker["available"] else (
        "windows_restricted_job" if windows_ready else "unavailable"
    )
    if run_live_probe and active_backend == "windows_restricted_job" and not worker_probe["passed"]:
        active_backend = "unavailable"
    return {
        "activeBackend": active_backend,
        "docker": docker,
        "windows": windows,
        "workerProbe": worker_probe,
    }


def _windows_process_types():
    import ctypes
    from ctypes import wintypes

    class StartupInfo(ctypes.Structure):
        _fields_ = [
            ("cb", wintypes.DWORD), ("lpReserved", wintypes.LPWSTR),
            ("lpDesktop", wintypes.LPWSTR), ("lpTitle", wintypes.LPWSTR),
            ("dwX", wintypes.DWORD), ("dwY", wintypes.DWORD),
            ("dwXSize", wintypes.DWORD), ("dwYSize", wintypes.DWORD),
            ("dwXCountChars", wintypes.DWORD), ("dwYCountChars", wintypes.DWORD),
            ("dwFillAttribute", wintypes.DWORD), ("dwFlags", wintypes.DWORD),
            ("wShowWindow", wintypes.WORD), ("cbReserved2", wintypes.WORD),
            ("lpReserved2", ctypes.POINTER(ctypes.c_ubyte)),
            ("hStdInput", wintypes.HANDLE), ("hStdOutput", wintypes.HANDLE),
            ("hStdError", wintypes.HANDLE),
        ]

    class ProcessInformation(ctypes.Structure):
        _fields_ = [
            ("hProcess", wintypes.HANDLE), ("hThread", wintypes.HANDLE),
            ("dwProcessId", wintypes.DWORD), ("dwThreadId", wintypes.DWORD),
        ]

    class SidAndAttributes(ctypes.Structure):
        _fields_ = [("Sid", ctypes.c_void_p), ("Attributes", wintypes.DWORD)]

    class TokenMandatoryLabel(ctypes.Structure):
        _fields_ = [("Label", SidAndAttributes)]

    return ctypes, wintypes, StartupInfo, ProcessInformation, TokenMandatoryLabel


def _windows_worker_environment(directory):
    system_root = os.environ.get("SystemRoot", r"C:\Windows")
    return {
        "SystemRoot": system_root,
        "WINDIR": os.environ.get("WINDIR", system_root),
    }


def _create_low_integrity_token():
    """Return a verified DISABLE_MAX_PRIVILEGE primary token at Low IL."""
    (ctypes, wintypes, _, _, TokenMandatoryLabel) = _windows_process_types()
    advapi32 = ctypes.WinDLL("advapi32", use_last_error=True)
    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel32.GetCurrentProcess.restype = wintypes.HANDLE
    kernel32.CloseHandle.argtypes = (wintypes.HANDLE,)
    kernel32.CloseHandle.restype = wintypes.BOOL
    kernel32.LocalFree.argtypes = (wintypes.HANDLE,)
    kernel32.LocalFree.restype = wintypes.HANDLE
    advapi32.OpenProcessToken.argtypes = (
        wintypes.HANDLE, wintypes.DWORD, ctypes.POINTER(wintypes.HANDLE),
    )
    advapi32.OpenProcessToken.restype = wintypes.BOOL
    advapi32.CreateRestrictedToken.argtypes = (
        wintypes.HANDLE, wintypes.DWORD, wintypes.DWORD, ctypes.c_void_p,
        wintypes.DWORD, ctypes.c_void_p, wintypes.DWORD, ctypes.c_void_p,
        ctypes.POINTER(wintypes.HANDLE),
    )
    advapi32.CreateRestrictedToken.restype = wintypes.BOOL
    advapi32.IsTokenRestricted.argtypes = (wintypes.HANDLE,)
    advapi32.IsTokenRestricted.restype = wintypes.BOOL
    advapi32.ConvertStringSidToSidW.argtypes = (
        wintypes.LPCWSTR, ctypes.POINTER(ctypes.c_void_p),
    )
    advapi32.ConvertStringSidToSidW.restype = wintypes.BOOL
    advapi32.GetLengthSid.argtypes = (ctypes.c_void_p,)
    advapi32.GetLengthSid.restype = wintypes.DWORD
    advapi32.SetTokenInformation.argtypes = (
        wintypes.HANDLE, wintypes.INT, ctypes.c_void_p, wintypes.DWORD,
    )
    advapi32.SetTokenInformation.restype = wintypes.BOOL

    source_token = wintypes.HANDLE()
    restricted_token = wintypes.HANDLE()
    low_sid = ctypes.c_void_p()
    allocated_sids = []
    class SidAndAttributes(ctypes.Structure):
        _fields_ = [("Sid", ctypes.c_void_p), ("Attributes", wintypes.DWORD)]

    def _alloc_sid(sid_string):
        pointer = ctypes.c_void_p()
        if not advapi32.ConvertStringSidToSidW(sid_string, ctypes.byref(pointer)):
            raise ctypes.WinError(ctypes.get_last_error())
        allocated_sids.append(pointer)
        return pointer

    try:
        access = 0x0002 | 0x0008 | 0x0001 | 0x0080
        if not advapi32.OpenProcessToken(kernel32.GetCurrentProcess(), access,
                                         ctypes.byref(source_token)):
            raise ctypes.WinError(ctypes.get_last_error())
        # Disable BUILTIN\Administrators (deny-only) and restrict the token to
        # Everyone + BUILTIN\Users + RESTRICTED + current user SID so Windows
        # system DLLs and the per-run Low IL temp dir remain accessible while
        # admin privileges are stripped and Low IL enforces OS No-Write-Up.
        user_sid_str = _current_windows_sid()
        disabled_sids = (SidAndAttributes * 1)(
            SidAndAttributes(_alloc_sid("S-1-5-32-544"), 0),
        )
        restrict_sid_strings = ("S-1-1-0", "S-1-5-32-545", "S-1-5-12", user_sid_str)
        restricted_sids = (SidAndAttributes * len(restrict_sid_strings))(
            *(SidAndAttributes(_alloc_sid(item), 0) for item in restrict_sid_strings)
        )
        if not advapi32.CreateRestrictedToken(
            source_token, 0x1, 1, disabled_sids, 0, None,
            len(restrict_sid_strings), restricted_sids,
            ctypes.byref(restricted_token),
        ):
            raise ctypes.WinError(ctypes.get_last_error())
        if not advapi32.IsTokenRestricted(restricted_token):
            raise ToolError("CreateRestrictedToken 返回的令牌未标记为受限令牌")
        if not advapi32.ConvertStringSidToSidW(_LOW_INTEGRITY_SID, ctypes.byref(low_sid)):
            raise ctypes.WinError(ctypes.get_last_error())
        label = TokenMandatoryLabel()
        label.Label.Sid = low_sid
        label.Label.Attributes = 0x20  # SE_GROUP_INTEGRITY
        label_size = ctypes.sizeof(label) + advapi32.GetLengthSid(low_sid)
        if not advapi32.SetTokenInformation(
            restricted_token, 25, ctypes.byref(label), label_size,
        ):
            raise ctypes.WinError(ctypes.get_last_error())
        return restricted_token
    except Exception:
        _close_windows_handle(restricted_token)
        raise
    finally:
        if low_sid:
            kernel32.LocalFree(low_sid)
        for pointer in allocated_sids:
            if pointer:
                kernel32.LocalFree(pointer)
        _close_windows_handle(source_token)


def _token_security_state(token):
    """Return the actual restricted-token flag and integrity RID."""
    import ctypes
    from ctypes import wintypes

    advapi32 = ctypes.WinDLL("advapi32", use_last_error=True)
    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    class SidAndAttributes(ctypes.Structure):
        _fields_ = [("Sid", ctypes.c_void_p), ("Attributes", wintypes.DWORD)]
    class TokenMandatoryLabel(ctypes.Structure):
        _fields_ = [("Label", SidAndAttributes)]
    advapi32.IsTokenRestricted.argtypes = (wintypes.HANDLE,)
    advapi32.IsTokenRestricted.restype = wintypes.BOOL
    advapi32.GetTokenInformation.argtypes = (
        wintypes.HANDLE, wintypes.INT, ctypes.c_void_p, wintypes.DWORD,
        ctypes.POINTER(wintypes.DWORD),
    )
    advapi32.GetTokenInformation.restype = wintypes.BOOL
    advapi32.GetSidSubAuthorityCount.argtypes = (ctypes.c_void_p,)
    advapi32.GetSidSubAuthorityCount.restype = ctypes.POINTER(ctypes.c_ubyte)
    advapi32.GetSidSubAuthority.argtypes = (ctypes.c_void_p, wintypes.DWORD)
    advapi32.GetSidSubAuthority.restype = ctypes.POINTER(wintypes.DWORD)
    restricted = bool(advapi32.IsTokenRestricted(token))
    needed = wintypes.DWORD()
    advapi32.GetTokenInformation(token, 25, None, 0, ctypes.byref(needed))
    buffer = ctypes.create_string_buffer(needed.value)
    if not advapi32.GetTokenInformation(token, 25, buffer, needed, ctypes.byref(needed)):
        raise ctypes.WinError(ctypes.get_last_error())
    label = ctypes.cast(buffer, ctypes.POINTER(TokenMandatoryLabel)).contents
    count = advapi32.GetSidSubAuthorityCount(label.Label.Sid).contents.value
    if not count:
        raise ToolError("TokenIntegrityLevel SID 无 RID")
    integrity_rid = advapi32.GetSidSubAuthority(label.Label.Sid, count - 1).contents.value
    return {"restricted": restricted, "integrityRid": integrity_rid}


def _create_restricted_windows_process(command, directory):
    """Create a suspended Low IL restricted-token process with no inherited handles."""
    if os.name != "nt":
        raise ToolError("Windows 受限令牌仅适用于 Windows")

    (ctypes, wintypes, StartupInfo, ProcessInformation,
     TokenMandatoryLabel) = _windows_process_types()
    advapi32 = ctypes.WinDLL("advapi32", use_last_error=True)
    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)

    kernel32.GetCurrentProcess.restype = wintypes.HANDLE
    kernel32.CloseHandle.argtypes = (wintypes.HANDLE,)
    kernel32.CloseHandle.restype = wintypes.BOOL
    kernel32.LocalFree.argtypes = (wintypes.HANDLE,)
    kernel32.LocalFree.restype = wintypes.HANDLE
    advapi32.CreateProcessAsUserW.argtypes = (
        wintypes.HANDLE, wintypes.LPCWSTR, wintypes.LPWSTR, ctypes.c_void_p,
        ctypes.c_void_p, wintypes.BOOL, wintypes.DWORD, ctypes.c_void_p,
        wintypes.LPCWSTR, ctypes.POINTER(StartupInfo),
        ctypes.POINTER(ProcessInformation),
    )
    advapi32.CreateProcessAsUserW.restype = wintypes.BOOL

    restricted_token = wintypes.HANDLE()
    process_info = ProcessInformation()
    try:
        restricted_token = _create_low_integrity_token()
        token_state = _token_security_state(restricted_token)
        if not token_state["restricted"] or token_state["integrityRid"] != 0x1000:
            raise ToolError("受限令牌 Low IL 校验失败")

        environment = _windows_worker_environment(directory)
        environment_block = "\0".join(
            f"{key}={value}" for key, value in sorted(environment.items(), key=lambda item: item[0].casefold())
        ) + "\0\0"
        environment_buffer = ctypes.create_unicode_buffer(environment_block)
        command_line = ctypes.create_unicode_buffer(subprocess.list2cmdline(command))
        startup = StartupInfo()
        startup.cb = ctypes.sizeof(startup)
        # CREATE_NO_WINDOW is deliberately excluded.  Low IL Python workers
        # can fail during CRT/DLL initialization when that flag is combined
        # with CreateProcessAsUserW.
        flags = _windows_creation_flags()
        if not advapi32.CreateProcessAsUserW(
            restricted_token, command[0], command_line, None, None, False, flags,
            ctypes.cast(environment_buffer, ctypes.c_void_p), str(directory),
            ctypes.byref(startup), ctypes.byref(process_info),
        ):
            raise ctypes.WinError(ctypes.get_last_error())
        return process_info
    except Exception:
        if process_info.hProcess:
            kernel32.TerminateProcess(process_info.hProcess, 1)
            kernel32.WaitForSingleObject(process_info.hProcess, 5000)
            _close_windows_handle(process_info.hThread)
            _close_windows_handle(process_info.hProcess)
        raise
    finally:
        _close_windows_handle(restricted_token)


def _run_windows_worker(command, payload, directory, timeout, cancel_token=None, telemetry=None):
    """Run one worker with file IPC, no inherited handles, and a kill-on-close job."""
    import ctypes

    directory = Path(directory)
    runtime_executable = Path(getattr(sys, "_base_executable", command[0]))
    _apply_windows_runtime_acl((runtime_executable.parent, _ENTRY.parent))
    input_path = directory / "worker-input.json"
    output_path = directory / "worker-output.json"
    input_path.write_bytes(payload)
    # A venv launcher searches for pyvenv.cfg before Python honors -I/-S.
    # Low IL cannot traverse some host-managed venv parents, so use the base
    # interpreter while retaining the explicit source path and isolated flags.
    if not getattr(sys, "frozen", False) and getattr(sys, "_base_executable", None):
        command = [sys._base_executable, *command[1:]]
    full_command = [*command, _WINDOWS_WORKER_INPUT, str(input_path),
                    _WINDOWS_WORKER_OUTPUT, str(output_path)]
    process_info = _create_restricted_windows_process(full_command, directory)
    job = None
    kernel32 = __import__("ctypes").WinDLL("kernel32", use_last_error=True)
    from ctypes import wintypes
    kernel32.ResumeThread.argtypes = (wintypes.HANDLE,)
    kernel32.ResumeThread.restype = wintypes.DWORD
    kernel32.WaitForSingleObject.argtypes = (wintypes.HANDLE, wintypes.DWORD)
    kernel32.WaitForSingleObject.restype = wintypes.DWORD
    kernel32.GetExitCodeProcess.argtypes = (wintypes.HANDLE, ctypes.POINTER(wintypes.DWORD))
    kernel32.GetExitCodeProcess.restype = wintypes.BOOL
    kernel32.TerminateJobObject.argtypes = (wintypes.HANDLE, wintypes.UINT)
    kernel32.TerminateJobObject.restype = wintypes.BOOL
    deadline = time.monotonic() + timeout
    active = True
    try:
        job = _create_windows_job(process_info.hProcess)
        if telemetry is not None:
            advapi32 = ctypes.WinDLL("advapi32", use_last_error=True)
            advapi32.OpenProcessToken.argtypes = (
                wintypes.HANDLE, wintypes.DWORD, ctypes.POINTER(wintypes.HANDLE),
            )
            advapi32.OpenProcessToken.restype = wintypes.BOOL
            child_token = wintypes.HANDLE()
            if advapi32.OpenProcessToken(process_info.hProcess, 0x0008, ctypes.byref(child_token)):
                try:
                    state = _token_security_state(child_token)
                    telemetry["restrictedToken"] = state["restricted"]
                    telemetry["integrityRid"] = state["integrityRid"]
                    telemetry["lowIntegrity"] = state["integrityRid"] == 0x1000
                finally:
                    _close_windows_handle(child_token)
            in_job = wintypes.BOOL()
            kernel32.IsProcessInJob.argtypes = (
                wintypes.HANDLE, wintypes.HANDLE, ctypes.POINTER(wintypes.BOOL),
            )
            kernel32.IsProcessInJob.restype = wintypes.BOOL
            telemetry["jobObjectAttached"] = bool(
                kernel32.IsProcessInJob(process_info.hProcess, job, ctypes.byref(in_job))
                and in_job.value
            )
        if kernel32.ResumeThread(process_info.hThread) == 0xFFFFFFFF:
            raise ctypes.WinError(ctypes.get_last_error())
        while True:
            if cancel_token is not None and cancel_token.cancelled:
                kernel32.TerminateJobObject(job, 1)
                kernel32.WaitForSingleObject(process_info.hProcess, 5000)
                active = False
                raise ToolCancelled(cancel_token.reason)
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                kernel32.TerminateJobObject(job, 1)
                kernel32.WaitForSingleObject(process_info.hProcess, 5000)
                active = False
                raise subprocess.TimeoutExpired(full_command, timeout)
            wait_ms = max(1, min(50, int(remaining * 1000)))
            wait_result = kernel32.WaitForSingleObject(process_info.hProcess, wait_ms)
            if wait_result == 0:
                active = False
                break
            if wait_result != 0x102:  # WAIT_TIMEOUT
                raise ctypes.WinError(ctypes.get_last_error())
        exit_code = wintypes.DWORD()
        if not kernel32.GetExitCodeProcess(process_info.hProcess, ctypes.byref(exit_code)):
            raise ctypes.WinError(ctypes.get_last_error())
        output = output_path.read_bytes() if output_path.is_file() else b""
        return exit_code.value, output
    finally:
        if active:
            if job:
                kernel32.TerminateJobObject(job, 1)
            else:
                kernel32.TerminateProcess(process_info.hProcess, 1)
            kernel32.WaitForSingleObject(process_info.hProcess, 5000)
        _close_windows_job(job)
        _close_windows_handle(process_info.hThread)
        _close_windows_handle(process_info.hProcess)


class ToolDenied(PermissionError):
    """未授权动作或工具能力。"""


class ToolError(RuntimeError):
    """工具调用失败或输入超出代理的数据范围。"""


class ToolCancelled(RuntimeError):
    """The caller cancelled an active sandbox process."""


class ToolTimeout(TimeoutError):
    """超时进程已由父进程终止且回收。"""

    def __init__(self, pid, returncode, seconds, started):
        self.pid = pid
        self.returncode = returncode
        self.phase = "执行" if started else "启动"
        super().__init__(f"工具{self.phase}超时（{seconds:g} 秒），进程 {pid} 已终止并回收，退出码 {returncode}")


_ENTRY = Path(__file__).resolve()
_MAX_BYTES = 256 * 1024
_ALLOWED_ACTIONS = ("plan", "audit")


def _worker_command():
    if getattr(sys, "frozen", False):
        worker = Path(sys._MEIPASS) / "tool_worker.exe"
        if not worker.is_file():
            raise ToolError("工具进程未随应用打包")
        return [str(worker)]
    return [sys.executable, "-I", "-S", "-B", str(_ENTRY), "--worker"]


def _scalar(value, kind):
    if type(value) is not kind:
        raise ToolError("工具字段类型错误")
    if kind is str and len(value) > 1024:
        raise ToolError("工具文本字段过长")
    if kind is int and abs(value) > 1_000_000:
        raise ToolError("工具数值超出范围")
    return value


def _sequence(value, limit):
    if not isinstance(value, (list, tuple)) or len(value) > limit:
        raise ToolError("工具列表无效或超过容量")
    return value


def _fields(value, schema):
    if not isinstance(value, dict):
        raise ToolError("工具字段必须为对象")
    return {key: _scalar(value[key], kind) for key, kind in schema.items() if key in value}


def _request(name, snapshot, candidate):
    if name not in _ALLOWED_ACTIONS:
        raise ToolDenied("工具代理仅授权 plan、audit")
    data = _fields(snapshot, {"start": str, "now": int, "goal": str, "deadline": int})
    edges = []
    for edge in _sequence(snapshot.get("edges"), 2048):
        if len(_sequence(edge, 3)) != 3:
            raise ToolError("步行路段需要两端地点和分钟数")
        edges.append([_scalar(edge[0], str), _scalar(edge[1], str), _scalar(edge[2], int)])
    data["edges"] = edges
    task_fields = {"id": str, "label": str, "place": str, "service": int, "queue": int,
                   "opens": int, "closes": int, "required": bool, "priority": int}
    data["tasks"] = [_fields(task, task_fields) for task in _sequence(snapshot.get("tasks"), 12)]
    request = {"name": name, "snapshot": data}
    if name == "audit":
        if not isinstance(candidate, dict):
            raise ToolError("审核需要候选行程")
        result = _fields(candidate, {"status": str, "reason": str})
        result["arrival"] = None if candidate.get("arrival") is None else _scalar(candidate["arrival"], int)
        stop_fields = {"id": str, "place": str, "arrival": int, "begin": int, "end": int}
        result["stops"] = [_fields(stop, stop_fields) for stop in _sequence(candidate.get("stops", []), 12)]
        for key in ("skipped", "advice"):
            result[key] = [_scalar(v, str) for v in _sequence(candidate.get(key, []), 64)]
        request["candidate"] = result
    payload = json.dumps(request, ensure_ascii=False, allow_nan=False).encode("utf-8")
    if len(payload) > _MAX_BYTES:
        raise ToolError("工具输入超过 256 KiB")
    return payload


def call_tool(name: str, snapshot: dict, candidate: dict | None = None, *, timeout: float = 4,
              cancel_token=None):
    if cancel_token is not None and cancel_token.cancelled:
        raise ToolCancelled(cancel_token.reason)
    payload = _request(name, snapshot, candidate)
    if type(timeout) not in (int, float) or not math.isfinite(timeout) or not 0 < timeout <= 30:
        raise ToolError("工具时限必须在 0 至 30 秒之间")
    environment = {key: os.environ[key] for key in _MINIMAL_ENVIRONMENT_KEYS if key in os.environ}
    with tempfile.TemporaryDirectory(prefix="campus-tool-") as directory:
        if _is_windows():
            _apply_windows_dir_acl(directory)
            try:
                returncode, output = _run_windows_worker(
                    _worker_command(), payload, directory, timeout, cancel_token,
                )
            except ToolCancelled:
                raise
            except subprocess.TimeoutExpired as error:
                raise ToolTimeout(getattr(error, "pid", None), 1, timeout, True) from None
            except (OSError, ToolError) as error:
                raise ToolError(f"无法启动 Windows 受限令牌沙箱，资源限制未满足，已拒绝执行：{error}") from None
            if returncode:
                raise ToolError(f"工具进程异常退出（退出码 {returncode}）")
            if len(output) > _MAX_BYTES:
                raise ToolError(f"工具响应超过 {_MAX_BYTES} 字节")
        else:
            with subprocess.Popen(
                _worker_command(),
                stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                cwd=directory, env=environment, close_fds=True,
                creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
            ) as process:
                try:
                    job = _create_windows_job(process)
                except OSError as error:
                    process.kill()
                    process.communicate()
                    raise ToolError(f"无法应用工具进程资源限制，已拒绝执行：{error}") from None
                try:
                    try:
                        deadline = time.monotonic() + timeout
                        first = True
                        while True:
                            if cancel_token is not None and cancel_token.cancelled:
                                process.kill()
                                _close_windows_job(job)
                                job = None
                                process.communicate()
                                raise ToolCancelled(cancel_token.reason)
                            remaining = deadline - time.monotonic()
                            if remaining <= 0:
                                raise subprocess.TimeoutExpired(process.args, timeout)
                            try:
                                output, diagnostic = process.communicate(
                                    payload if first else None, timeout=min(0.05, remaining))
                                break
                            except subprocess.TimeoutExpired:
                                first = False
                    except subprocess.TimeoutExpired:
                        process.kill()
                        _, diagnostic = process.communicate()
                        raise ToolTimeout(process.pid, process.returncode, timeout,
                                          b"tool-started\n" in diagnostic) from None
                    if process.returncode:
                        excerpt = diagnostic[-1024:].decode("utf-8", "replace").strip()
                        detail = f"：{excerpt}" if excerpt else ""
                        raise ToolError(f"工具进程异常退出（退出码 {process.returncode}）{detail}")
                    if len(output) > _MAX_BYTES:
                        raise ToolError(f"工具响应超过 {_MAX_BYTES} 字节")
                finally:
                    _close_windows_job(job)
    try:
        response = json.loads(output)
    except (ValueError, UnicodeError):
        raise ToolError("工具没有返回有效 JSON") from None
    if response.get("kind") == "denied":
        raise ToolDenied(response["error"])
    if response.get("kind") == "failed":
        raise ToolError(response["error"])
    return response["value"]


def _restrict(event, args):
    # 进入工具函数之后，仅执行内存中的已加载代码与输入数据。
    if event == "open" or event.startswith((
        "os.", "socket.", "subprocess.", "ctypes.", "winreg.", "mmap.", "pty.",
        "shutil.", "webbrowser.", "sqlite3.", "_winapi.", "_posixsubprocess.",
    )):
        raise ToolDenied(f"工具能力受限：{event}")


def _worker_file_argument(name):
    try:
        return sys.argv[sys.argv.index(name) + 1]
    except (ValueError, IndexError):
        return None


def _write_worker_reply(reply, output_file):
    encoded = json.dumps(reply, ensure_ascii=False, allow_nan=False).encode("utf-8")
    if output_file is None:
        sys.stdout.buffer.write(encoded)
    else:
        output_file.write(encoded)
        output_file.flush()


def _worker():
    # -I/-S 不依赖 PYTHONPATH、用户 site 或 cwd；源代码位置由宿主固定。
    sys.path.insert(0, str(_ENTRY.parent))
    import routes

    input_path = _worker_file_argument(_WINDOWS_WORKER_INPUT)
    output_path = _worker_file_argument(_WINDOWS_WORKER_OUTPUT)
    output_file = Path(output_path).open("wb") if output_path else None
    try:
        raw = Path(input_path).read_bytes() if input_path else sys.stdin.buffer.read(_MAX_BYTES + 1)
        if len(raw) > _MAX_BYTES:
            raise ToolError("请求数据过长")
        request = json.loads(raw)
        name = request["name"]
        if name not in _ALLOWED_ACTIONS:
            raise ToolDenied("未授权工具")
        sys.addaudithook(_restrict)
        if name == "plan":
            result = routes.plan(request["snapshot"])
        else:
            result = routes.audit(request["snapshot"], request["candidate"])
        reply = {"kind": "ok", "value": result}
    except ToolDenied as error:
        reply = {"kind": "denied", "error": str(error)}
    except Exception as error:
        reply = {"kind": "failed", "error": f"{type(error).__name__}: {error}"}
    _write_worker_reply(reply, output_file)
    if output_file is not None:
        output_file.close()


def _probe_worker():
    """Run direct ACL, environment, and audit checks inside the Low IL worker.

    Note: The host verifies IsTokenRestricted, TokenIntegrityLevel == 0x1000,
    and IsProcessInJob directly on the child handle before/during execution.
    Avoiding ctypes inside the Low IL child also confirms COM/OLE DLLs are not
    required inside the sandboxed worker.
    """
    import socket
    import subprocess as worker_subprocess
    import urllib.error
    import urllib.request

    output_path = _worker_file_argument(_WINDOWS_WORKER_OUTPUT)
    input_path = _worker_file_argument(_WINDOWS_WORKER_INPUT)
    external_path = _worker_file_argument("--external-path")
    output_file = Path(output_path).open("wb")

    directory_probe = Path(input_path).parent / "acl-write-check.tmp"
    sandbox_write_allowed = False
    try:
        directory_probe.write_text("ok", encoding="utf-8")
        sandbox_write_allowed = True
    except OSError:
        sandbox_write_allowed = False
    finally:
        try:
            directory_probe.unlink(missing_ok=True)
        except OSError:
            pass

    external_write_denied = False
    try:
        with open(external_path, "w", encoding="utf-8") as handle:
            handle.write("escape")
        external_write_denied = False
    except PermissionError:
        external_write_denied = True
    except OSError:
        external_write_denied = True

    environment_keys = {key.upper() for key in os.environ}
    minimal_environment = environment_keys <= {
        key.upper() for key in _MINIMAL_ENVIRONMENT_KEYS
    }

    sys.addaudithook(_restrict)

    def denied(operation):
        try:
            operation()
        except ToolDenied:
            return True
        except urllib.error.URLError as error:
            return isinstance(error.reason, ToolDenied)
        return False

    network_denied = denied(lambda: socket.socket())
    urllib_denied = denied(lambda: urllib.request.urlopen("http://127.0.0.1", timeout=0.1))
    child_denied = denied(lambda: worker_subprocess.Popen([sys.executable, "-c", "pass"]))
    file_hook_denied = denied(lambda: open(external_path, "w", encoding="utf-8"))
    file_read_hook_denied = denied(lambda: open(external_path, "r", encoding="utf-8"))
    result = {
        "sandboxDirectoryWriteAllowed": sandbox_write_allowed,
        "externalWriteDeniedByOS": external_write_denied,
        "minimalEnvironment": minimal_environment,
        "environmentKeys": sorted(environment_keys),
        "auditHookEnabled": True,
        "fileOpenDeniedByAudit": file_hook_denied,
        "fileReadDeniedByAudit": file_read_hook_denied,
        "networkDeniedByAudit": network_denied and urllib_denied,
        "childProcessDeniedByAudit": child_denied,
    }
    _write_worker_reply({"ok": True, "result": result}, output_file)
    output_file.close()


if __name__ == "__main__":
    if "--probe-worker" in sys.argv[1:]:
        _probe_worker()
    elif "--worker" in sys.argv[1:]:
        _worker()
