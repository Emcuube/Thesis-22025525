"""Resolve XGBoost's macOS OpenMP dependency inside this virtual environment.

The macOS wheel references ``@rpath/libomp.dylib`` but may omit a location
already supplied by the installed PyTorch wheel. The repair adds that relative
search path to the local XGBoost dylib and restores its ad-hoc signature. It
does not install system software or suppress duplicate-runtime checks.
"""

from __future__ import annotations

import importlib.util
from pathlib import Path
import re
import shutil
import subprocess
import sys


_LOCAL_RPATH = "@loader_path/../../torch/lib"


def ensure_xgboost_runtime() -> dict[str, str]:
    """Apply the idempotent, reversible repair only to the current venv's wheel."""
    if sys.platform != "darwin":
        return {"status": "not_needed"}
    xgb = importlib.util.find_spec("xgboost")
    torch = importlib.util.find_spec("torch")
    if xgb is None or xgb.origin is None:
        return {"status": "xgboost_not_installed"}
    if torch is None or torch.origin is None:
        return {"status": "torch_runtime_unavailable"}
    library = Path(xgb.origin).parent / "lib" / "libxgboost.dylib"
    runtime = Path(torch.origin).parent / "lib" / "libomp.dylib"
    prefix = Path(sys.prefix).resolve()
    if not library.is_file() or not runtime.is_file():
        return {"status": "bundled_runtime_unavailable"}
    if not library.resolve().is_relative_to(prefix) or not runtime.resolve().is_relative_to(prefix):
        return {"status": "outside_current_environment"}
    listing = subprocess.run(["/usr/bin/otool", "-l", str(library)], check=True,
                             text=True, capture_output=True).stdout
    paths = re.findall(r"cmd LC_RPATH\s+cmdsize \d+\s+path (.+?) \(offset", listing)
    if _LOCAL_RPATH in paths:
        return {"status": "already_configured"}
    for item in paths:
        expanded = item.replace("@loader_path", str(library.parent)).replace(
            "@executable_path", str(Path(sys.executable).resolve().parent))
        if "@" not in expanded and (Path(expanded) / "libomp.dylib").is_file():
            return {"status": "existing_runtime_available"}
    # The executable's inherited rpath can also supply its own OpenMP runtime.
    if (Path(sys.base_prefix) / "lib" / "libomp.dylib").is_file():
        return {"status": "existing_runtime_available"}
    backup = library.with_name(library.name + ".pig-risk-original")
    if not backup.exists():
        shutil.copy2(library, backup)
    try:
        subprocess.run(["/usr/bin/install_name_tool", "-add_rpath", _LOCAL_RPATH, str(library)],
                       check=True, capture_output=True, text=True)
        subprocess.run(["/usr/bin/codesign", "--force", "--sign", "-", str(library)],
                       check=True, capture_output=True, text=True)
    except (OSError, subprocess.CalledProcessError) as error:
        shutil.copy2(backup, library)
        detail = getattr(error, "stderr", None) or str(error)
        raise RuntimeError(
            "Không cấu hình được OpenMP của XGBoost trong .venv. Trên macOS cần Xcode Command Line Tools "
            "(install_name_tool/codesign), hoặc cài libomp bằng Homebrew. File thư viện đã được khôi phục. "
            + detail
        ) from error
    return {"status": "configured_local_runtime", "rpath": _LOCAL_RPATH}
