"""运行项目的可复现自动校验并保存完整日志。"""

import argparse
import ast
from datetime import datetime, timezone
import hashlib
import json
import os
from pathlib import Path
import platform
import subprocess
import sys
from urllib.parse import urlsplit


HERE = Path(__file__).resolve().parent
REQUIRED_DOCUMENT_SECTIONS = (
    "项目说明与个人贡献", "Skills、提示词与 Tools", "安装、启动、运行与清理",
    "架构、时序与 SOP", "Sandbox 配置、安全测试与限制", "测试指标与基线",
    "完整任务日志与证据", "在线自主改进",
)


def document_gaps(content):
    return [heading for heading in REQUIRED_DOCUMENT_SECTIONS if heading not in content]


def evaluation_gaps(report, expected_runs):
    gaps = []
    if report.get("passed") is not True:
        gaps.append("评测报告未通过")
    if report.get("run_count") != expected_runs:
        gaps.append("评测重复次数与请求不符")
    workflow = report.get("paired_summary", {}).get("workflow", {})
    expected_cases = expected_runs * 4
    if workflow.get("total") != expected_cases or workflow.get("passed") != expected_cases:
        gaps.append("工作流固定案例未全部通过")
    stability = report.get("stability", {}).get("workflow", {})
    if stability.get("run_count") != expected_runs:
        gaps.append("工作流稳定性摘要缺失")
    isolation = [row for row in report.get("other_checks", []) if row.get("id") == "isolation"]
    if not isolation or isolation[-1].get("passed") is not True:
        gaps.append("隔离测试未通过")
    return gaps


def model_provider(url):
    if not url:
        return None
    try:
        hostname = urlsplit(url).hostname
    except ValueError:
        hostname = None
    return "deepseek" if hostname == "api.deepseek.com" else "openai-compatible"


def _run_step(
    name,
    command,
    output_path,
    timeout,
    *,
    expected_text=(),
    forbidden_text=(),
    encoding="utf-8",
    cwd=None,
    env_updates=None,
):
    try:
        result = subprocess.run(
            command,
            cwd=HERE if cwd is None else cwd,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            env={**os.environ, "PYTHONIOENCODING": "utf-8", **(env_updates or {})},
            encoding=encoding,
            errors="replace",
            timeout=timeout,
            check=False,
        )
    except subprocess.TimeoutExpired as error:
        output = error.stdout or ""
        if isinstance(output, bytes):
            output = output.decode(encoding, "replace")
        output_path.write_text(output + f"\nTIMEOUT after {timeout:g} seconds\n", encoding="utf-8")
        return {"name": name, "command": command, "exit_code": None, "passed": False,
                "timeout_seconds": timeout, "log": output_path.name}
    except OSError as error:
        output_path.write_text(f"Could not start step: {error}\n", encoding="utf-8")
        return {"name": name, "command": command, "exit_code": None, "passed": False,
                "log": output_path.name}
    output_path.write_text(result.stdout, encoding="utf-8")
    missing = [value for value in expected_text if value not in result.stdout]
    forbidden = [value for value in forbidden_text if value in result.stdout]
    return {
        "name": name,
        "command": command,
        "exit_code": result.returncode,
        "passed": result.returncode == 0 and not missing and not forbidden,
        "missing_output": missing,
        "forbidden_output": forbidden,
        "log": output_path.name,
    }


def _source_hashes(paths):
    result = {}
    for path in paths:
        if path is not None and path.is_file():
            try:
                key = str(path.relative_to(HERE))
            except ValueError:
                key = path.name
            result[key] = hashlib.sha256(path.read_bytes()).hexdigest()
    return result


def run_validation(out, runs, executable=None):
    if not 1 <= runs <= 10:
        raise ValueError("重复次数必须在 1 至 10 之间。")
    out.mkdir(parents=True, exist_ok=True)
    mobile_root = HERE / "mobile"
    mobile_environment = {
        "HTTP_PROXY": "",
        "HTTPS_PROXY": "",
        "ALL_PROXY": "",
        "http_proxy": "",
        "https_proxy": "",
        "all_proxy": "",
        "CAMPUS_LLM_URL": "",
        "CAMPUS_LLM_MODEL": "",
        "CAMPUS_LLM_API_KEY": "",
    }
    steps = [
        _run_step("unit_tests", [sys.executable, "-B", "-m", "unittest", "discover", "-v"],
                  out / "unit-tests.txt", 180),
        _run_step("fixed_evaluation", [sys.executable, "-B", "evaluate.py", "--runs", str(runs),
                                        "--out", str(out / "evaluation")],
                  out / "evaluation-console.txt", 180),
        _run_step("offline_demo", [sys.executable, "-B", "app.py", "demo"],
                  out / "offline-demo.txt", 30),
        _run_step("mobile_tests", ["cmd.exe", "/d", "/s", "/c", "npm run test"],
                  out / "mobile-tests.txt", 180, cwd=mobile_root,
                  env_updates=mobile_environment),
        _run_step("mobile_typecheck", ["cmd.exe", "/d", "/s", "/c", "npm run typecheck"],
                  out / "mobile-typecheck.txt", 180, cwd=mobile_root,
                  env_updates=mobile_environment),
        _run_step(
            "mobile_android_autolinking",
            ["node", str(mobile_root / "node_modules" / "expo" / "bin" / "cli"),
             "config", "--type", "prebuild", "--json"],
            out / "mobile-android-autolinking.txt", 60, cwd=mobile_root,
            env_updates=mobile_environment, expected_text=("lan-pinned-fetch",),
        ),
        _run_step(
            "mobile_android_prebuild",
            ["node", str(mobile_root / "validate-android-prebuild.mjs")],
            out / "mobile-android-prebuild.txt", 180, cwd=mobile_root,
            env_updates=mobile_environment,
            expected_text=("ANDROID_PREBUILD_OK", "permissions=INTERNET,CAMERA"),
        ),
        _run_step(
            "mobile_web_export",
            ["node", str(mobile_root / "node_modules" / "expo" / "bin" / "cli"),
             "export", "--platform", "web", "--output-dir", str(out / "mobile-web")],
            out / "mobile-web-export.txt", 300, cwd=mobile_root,
            env_updates=mobile_environment,
        ),
        _run_step(
            "mobile_android_export",
            ["node", str(mobile_root / "node_modules" / "expo" / "bin" / "cli"),
             "export", "--platform", "android", "--output-dir", str(out / "mobile-android")],
            out / "mobile-android-export.txt", 300, cwd=mobile_root,
            env_updates=mobile_environment,
        ),
    ]
    packaged_executable = executable
    if packaged_executable is None:
        candidate = (HERE / "validation-mobile-sync" / "dist-workflow-hook-check"
                     / "下课顺路办" / "下课顺路办.exe")
        if candidate.is_file():
            packaged_executable = candidate
    if packaged_executable is not None:
        steps.append(_run_step(
            "packaged_demo", [str(packaged_executable), "demo"], out / "packaged-demo.txt", 30,
            expected_text=("12:40", "12:35"), forbidden_text=("需要你决定",), encoding="gbk",
        ))
    model_url = os.getenv("CAMPUS_LLM_URL", "").strip()
    model_name = os.getenv("CAMPUS_LLM_MODEL", "").strip()
    model_configured = bool(model_url and model_name)
    api_key_configured = bool(os.getenv("CAMPUS_LLM_API_KEY", "").strip())
    if model_configured:
        probe = (
            "import json; from pathlib import Path; from intent import interpret; "
            "catalog=json.loads(Path('campus.json').read_text(encoding='utf-8')); "
            "result=interpret('午饭要吃',catalog); "
            "assert result['metadata']['mode']=='llm' and result['metadata']['calls']==1; "
            "assert 'lunch' in result['required']; "
            "print(json.dumps(result,ensure_ascii=False))"
        )
        steps.append(_run_step("model_probe", [sys.executable, "-B", "-c", probe],
                               out / "model-probe.txt", 30))
    else:
        (out / "model-probe.txt").write_text(
            "SKIPPED: CAMPUS_LLM_URL and CAMPUS_LLM_MODEL are not both configured.\n",
            encoding="utf-8",
        )
        steps.append({"name": "model_probe", "exit_code": None, "passed": True, "skipped": True,
                      "reason": "模型服务未同时配置 URL 和模型名称。",
                      "log": "model-probe.txt"})

    syntax_errors = []
    for path in sorted(HERE.glob("*.py")):
        try:
            ast.parse(path.read_text(encoding="utf-8"), filename=path.name)
        except (SyntaxError, UnicodeError) as error:
            syntax_errors.append(f"{path.name}: {error}")
    project_path = HERE / "PROJECT.md"
    missing_sections = document_gaps(project_path.read_text(encoding="utf-8")) if project_path.is_file() else list(REQUIRED_DOCUMENT_SECTIONS)
    evaluation_path = out / "evaluation" / "report.json"
    if evaluation_path.is_file():
        try:
            evaluation_report = json.loads(evaluation_path.read_text(encoding="utf-8"))
            report_gaps = evaluation_gaps(evaluation_report, runs)
        except (OSError, json.JSONDecodeError) as error:
            evaluation_report = None
            report_gaps = [f"无法读取评测报告：{error}"]
    else:
        evaluation_report = None
        report_gaps = ["评测报告不存在"]

    checks = {
        "python_syntax": {"passed": not syntax_errors, "errors": syntax_errors},
        "project_document": {"passed": not missing_sections, "missing_sections": missing_sections},
        "fixed_evaluation": {"passed": not report_gaps, "gaps": report_gaps},
    }
    checks["overall"] = {
        "passed": all(step["passed"] for step in steps)
        and all(check["passed"] for name, check in checks.items() if name != "overall")
    }
    hashes = _source_hashes([
        project_path, HERE / "README.md", HERE / "roles.py", HERE / "workflow.py",
        HERE / "sandbox.py", HERE / "intent.py", HERE / "evaluate.py", HERE / "validate.py",
        HERE / "test_sandbox.py", HERE / "test_intent.py", HERE / "test_evaluate.py",
        HERE / "test_workflow.py", HERE / "test_validate.py", HERE / "campus.json",
        HERE / "sync_api.py", HERE / "sync_protocol.py", HERE / "sync_runtime.py",
        HERE / "test_sync_api.py", HERE / "test_sync_protocol.py", HERE / "test_sync_runtime.py",
        HERE / "下课顺路办-局域网同步.spec", packaged_executable,
        out / "evaluation" / "report.json", out / "evaluation" / "task-log.json",
        out / "evaluation" / "isolation.txt",
        executable,
    ])
    mobile_source_suffixes = {".json", ".js", ".mjs", ".ts", ".tsx", ".java", ".kt", ".xml", ".gradle"}
    generated_mobile_parts = {"node_modules", ".expo", ".git", "dist", "android", "ios", "coverage"}
    mobile_sources = [
        path for path in mobile_root.rglob("*")
        if path.is_file()
        and path.suffix in mobile_source_suffixes
        and not generated_mobile_parts.intersection(path.parts)
    ]
    hashes.update(_source_hashes(mobile_sources))
    pending_evidence = ["真实校园路线或现场使用记录", "作者个人贡献说明", "在线自主改进证据"]
    model_probe_passed = any(
        step["name"] == "model_probe" and step["passed"] and not step.get("skipped")
        for step in steps
    )
    if not model_probe_passed:
        pending_evidence.append("真实模型调用记录")
    report = {
        "generated_at_utc": datetime.now(timezone.utc).isoformat(),
        "status": "passed" if checks["overall"]["passed"] else "failed",
        "runs_requested": runs,
        "packaged_executable": str(packaged_executable) if packaged_executable is not None else None,
        "host": {"platform": platform.platform(), "python": sys.version.split()[0]},
        "model_configured": model_configured,
        "model_provider": model_provider(model_url) if model_configured else None,
        "model_name": model_name if model_configured else None,
        "api_key_configured": api_key_configured,
        "model_probe_passed": model_probe_passed,
        "external_evidence_pending": pending_evidence,
        "steps": steps,
        "checks": checks,
        "sha256": hashes,
    }
    report_path = out / "validation.json"
    report_path.write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    for step in steps:
        print(f"{'PASS' if step['passed'] else 'FAIL'} {step['name']} exit={step['exit_code']}")
    for name, check in checks.items():
        print(f"{'PASS' if check['passed'] else 'FAIL'} {name}")
    print(f"校验报告：{report_path}")
    return 0 if checks["overall"]["passed"] else 1


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--runs", type=int, default=3, help="固定评测重复次数，范围 1 至 10")
    parser.add_argument("--out", type=Path, default=HERE / "validation-results", help="自动校验输出目录")
    parser.add_argument("--exe", type=Path, help="可选的 Windows 打包程序，用于额外执行演示验收")
    args = parser.parse_args()
    try:
        executable = args.exe.resolve() if args.exe else None
        return run_validation(args.out.resolve(), args.runs, executable)
    except (OSError, subprocess.TimeoutExpired, ValueError) as error:
        print(f"自动校验失败：{error}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
