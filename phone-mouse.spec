# -*- mode: python ; coding: utf-8 -*-

from pathlib import Path
from PyInstaller.utils.hooks import collect_all


datas, binaries, hiddenimports = collect_all("pynput")
datas += [
    (str(Path(SPECPATH) / "index.html"), "."),
    (str(Path(SPECPATH) / "styles.css"), "."),
    (str(Path(SPECPATH) / "app.js"), "."),
]

a = Analysis(
    ["server.py"],
    pathex=[SPECPATH],
    binaries=binaries,
    datas=datas,
    hiddenimports=hiddenimports,
    hookspath=[],
    hooksconfig={},
    runtime_hooks=[],
    excludes=[],
    noarchive=False,
)
pyz = PYZ(a.pure)
exe = EXE(
    pyz,
    a.scripts,
    a.binaries,
    a.datas,
    [],
    name="phone-mouse",
    debug=False,
    bootloader_ignore_signals=False,
    strip=False,
    upx=True,
    console=True,
    disable_windowed_traceback=False,
)
