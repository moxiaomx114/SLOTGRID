# -*- mode: python ; coding: utf-8 -*-

from pathlib import Path
from PyInstaller.utils.hooks import collect_submodules

stage = Path(SPECPATH)
worker = stage.parent / "build-upgrade" / "dist-worker" / "tool_worker.exe"
if not worker.is_file():
    raise FileNotFoundError(f"Expected trusted worker executable at {worker}")

hiddenimports = [
    "desktop", "timeline", "roles", "sync_api", "sync_protocol", "sync_runtime", "campus_data",
    "schedule_intelligence", "evolution", "errand_inbox", "mobility",
    "group_collab", "study_planner",
] + collect_submodules("uvicorn")

datas = [(str(stage / "campus.json"), "."),
         (str(stage / "campus_real_thu.json"), "."),
         (str(stage / "campus_real_jlu_qianwei.json"), "."),
         (str(stage / "web_workbench"), "web_workbench")]
evolution_report = stage / "evidence-evolution" / "evolution-report.json"
if evolution_report.is_file():
    datas.append((str(evolution_report), "evidence-evolution"))
llm_report = stage / "evidence-llm" / "report.json"
if llm_report.is_file():
    datas.append((str(llm_report), "evidence-llm"))

a = Analysis(
    [str(stage / "app.py")],
    pathex=[str(stage)],
    binaries=[(str(worker), ".")],
    datas=datas,
    hiddenimports=hiddenimports,
    hookspath=[str(stage / "pyinstaller-hooks")],
    hooksconfig={},
    runtime_hooks=[],
    excludes=[],
    noarchive=False,
    optimize=0,
)
pyz = PYZ(a.pure)
exe = EXE(
    pyz,
    a.scripts,
    [],
    exclude_binaries=True,
    name="下课顺路办",
    debug=False,
    bootloader_ignore_signals=False,
    strip=False,
    upx=False,
    console=False,
    disable_windowed_traceback=False,
    argv_emulation=False,
    target_arch=None,
    codesign_identity=None,
    entitlements_file=None,
)
coll = COLLECT(
    exe,
    a.binaries,
    a.datas,
    strip=False,
    upx=False,
    name="下课顺路办",
)
