from PyInstaller.utils.hooks import collect_all, collect_data_files, collect_dynamic_libs, collect_submodules


datas = collect_data_files("dateparser")
# Django discovers migrations at runtime, including inside the frozen backend.
datas += collect_data_files("notetaker", include_py_files=True, includes=["migrations/*.py"])
datas += collect_data_files("django.contrib.contenttypes", include_py_files=True, includes=["migrations/*.py"])
binaries = collect_dynamic_libs("ctranslate2")
hiddenimports = collect_submodules("config") + collect_submodules("notetaker") + ["django.core.management.commands.migrate"]

fw_datas, fw_binaries, fw_hidden = collect_all("faster_whisper")
datas += fw_datas
binaries += fw_binaries
hiddenimports += fw_hidden

sherpa_datas, sherpa_binaries, sherpa_hidden = collect_all("sherpa_onnx")
datas += sherpa_datas
binaries += sherpa_binaries
hiddenimports += sherpa_hidden

analysis = Analysis(
    ["launcher.py"],
    pathex=["."],
    binaries=binaries,
    datas=datas,
    hiddenimports=hiddenimports,
    noarchive=False,
)
pyz = PYZ(analysis.pure)
exe = EXE(
    pyz,
    analysis.scripts,
    [],
    name="notetaker-backend",
    console=False,
    exclude_binaries=True,
)
collect = COLLECT(
    exe,
    analysis.binaries,
    analysis.datas,
    name="notetaker-backend",
)
