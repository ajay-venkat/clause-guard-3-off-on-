"""Download and locally cache CUAD v1 dataset for reproducible offline evaluation.

Usage:
    python3 -m backend.eval.download_cuad --out data/cuad
"""

from __future__ import annotations

import argparse
import sys
import urllib.request
import zipfile
from pathlib import Path

CUAD_ZIP_URL = "https://zenodo.org/record/4595826/files/CUAD_v1.zip?download=1"


def download_cuad(out_dir: Path) -> Path:
    out_dir.mkdir(parents=True, exist_ok=True)
    target_json = out_dir / "CUAD_v1.json"
    if target_json.exists() and target_json.stat().st_size > 1024:
        print(f"[CUAD] Already cached locally at {target_json}")
        return target_json

    zip_path = out_dir / "CUAD_v1.zip"
    print(f"[CUAD] Downloading from {CUAD_ZIP_URL} -> {zip_path}")
    try:
        urllib.request.urlretrieve(CUAD_ZIP_URL, str(zip_path))
    except Exception as exc:
        print(
            f"[CUAD] Failed to download CUAD dataset ({exc}). "
            "If running offline, copy CUAD_v1.json manually into data/cuad/CUAD_v1.json.",
            file=sys.stderr,
        )
        raise SystemExit(1) from exc

    with zipfile.ZipFile(zip_path, "r") as zf:
        for name in zf.namelist():
            if name.endswith("CUAD_v1.json"):
                target_json.write_bytes(zf.read(name))
                break
    if not target_json.exists():
        print("[CUAD] Archive did not contain CUAD_v1.json.", file=sys.stderr)
        raise SystemExit(1)
    print(f"[CUAD] Cached CUAD_v1.json at {target_json} ({target_json.stat().st_size // 1024} KB)")
    return target_json


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--out", default="data/cuad", help="Local directory to cache CUAD_v1.json")
    args = parser.parse_args()
    download_cuad(Path(args.out))


if __name__ == "__main__":
    main()
