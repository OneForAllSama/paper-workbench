#!/usr/bin/env python3
"""Install and test optional offline checks. Run from a trusted checkout."""
import argparse
import hashlib
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
from urllib.request import urlopen
import venv

ROOT = Path(__file__).resolve().parents[1]
BASE = ROOT / ".local-data" / "integrity-tools"
TOOLS = {
    "metrics": {
        "PAPER_WORKBENCH_MLSCORECHECK_PYTHON": "metrics/bin/python",
    },
    "paperdiff": {
        "PAPER_WORKBENCH_PAPERDIFF_BIN": "paperdiff/bin/paperdiff",
    },
    "figures": {
        "PAPER_WORKBENCH_FORENSICS_PYTHON": "figures/bin/python",
        "PAPER_WORKBENCH_COMMFOR_MODEL": "commfor-model-384.safetensors",
        "PAPER_WORKBENCH_ELIES_DIR": "elies",
    },
}
TESTS = {
    "metrics": ("integrity-text", "optional installed mlscorecheck"),
    "paperdiff": ("integrity-paperdiff", "installed standalone paperdiff"),
    "figures": ("integrity-figures", "installed figure detectors"),
}
# First-time loading of native libraries can exceed the per-paper timeouts.
# Do that once in the installer, then run the normal, time-limited checks.
IMPORTS = {
    "metrics": "from mlscorecheck.check.binary import check_1_testset_no_kfold",
    "paperdiff": "from paperdiff import cli",
    "figures": "import cv2, timm, safetensors.torch, sklearn.cluster, sklearn.neighbors",
}
MODEL_URL = ("https://huggingface.co/OwensLab/commfor-model-384/resolve/"
             "6076002bf0d9dd37537f965ee2f06f826c333b61/model.safetensors")
MODEL_HASH = "b89f36275f3bf5e2b040eee36597a8f19db051bff9a473a9cf7b2466284fb387"
ELIES_URL = ("https://raw.githubusercontent.com/researchintegrity/copy-move-detection-keypoint/"
             "3ec64dc0bdeec0fe61c978cab0f48857bc5677da/")
ELIES_FILES = {
    "LICENSE": "41071f9774d9f93c49da3f8886c82c2f878863070b4dc37f93b628ea07437a95",
    "src/clustering.py": "5da50c99471161e2a2cf63182dda0434f243283901a3b4d9918b964bedae2513",
    "src/detector.py": "1295c30b46b0243dcd33ecc2cde2b6428c969f169d547e06f0e745e2b9a9e2df",
    "src/feature_extraction.py": "cf258e9a461a1be5528882441622312697517970aa3cdc75d25e396e64d4c369",
    "src/matching.py": "0b57bbd526520dc420cf871bd5c9b97342890d91040ff1062b361fe79da2dd91",
    "src/visualization.py": "86f7eff13410a7c7d29b1ce82b2718ee4dcb61c6260fc47ef263122ba64875f1",
}
PAPERDIFF = ("https://github.com/majiayu000/paperdiff/archive/"
             "ce7bbc8fbe13ebc10222f094575e8a1fcb407350.zip"
             "#sha256=4caf12242b889197beb77b306135cb6c530d5de30fe94c17bc2618cb46b28c61")


def digest(path):
    with path.open("rb") as f:
        result = hashlib.sha256()
        while block := f.read(1 << 20):
            result.update(block)
        return result.hexdigest()


def download(url, path, expected, limit):
    if path.is_symlink():
        raise ValueError(f"Unexpected symlink at {path.name}")
    if path.is_file() and digest(path) == expected:
        return
    path.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as f:
        tmp = Path(f.name)
    try:
        with urlopen(url, timeout=90) as response, tmp.open("wb") as out:
            if not response.geturl().startswith("https://"):
                raise ValueError("Expected an HTTPS download")
            while chunk := response.read(1 << 20):
                if out.tell() + len(chunk) > limit:
                    raise ValueError(f"Unexpected size for {path.name}")
                out.write(chunk)
        if digest(tmp) != expected:
            raise ValueError(f"SHA-256 mismatch for {path.name}")
        tmp.replace(path)
    finally:
        tmp.unlink(missing_ok=True)


def install(tool):
    env = BASE / tool
    if env.is_symlink() or (env.exists() and not (env / "pyvenv.cfg").is_file()):
        raise ValueError(f"Expected a dedicated virtual environment at {env}")
    venv.create(env, with_pip=True, symlinks=True)

    def pip(*packages):
        subprocess.run([str(env / "bin/python"), "-I", "-m", "pip", "install",
                        "--disable-pip-version-check", *packages], check=True, cwd=ROOT)

    if tool == "metrics":
        pip("--only-binary=:all:", "mlscorecheck==1.0.3", "numpy==1.26.4",
            "scipy==1.13.1", "scikit-learn==1.6.1", "PuLP==3.3.1")
    elif tool == "paperdiff":
        pip(PAPERDIFF, "pypdf==7.4.2", "PyYAML==6.0.5")
    else:
        cpu = ["--index-url", "https://download.pytorch.org/whl/cpu"] if sys.platform == "linux" else []
        pip("--only-binary=:all:", *cpu, "torch==2.7.1", "torchvision==0.22.1")
        pip("--only-binary=:all:", "timm==1.0.32", "safetensors==0.8.0",
            "pillow==13.0.0", "opencv-python-headless==5.1.0.95", "numpy==2.5.5",
            "scikit-learn==1.10.0", "scipy==1.18.1")
        download(MODEL_URL, BASE / "commfor-model-384.safetensors", MODEL_HASH, 87262324)
        for name, expected in ELIES_FILES.items():
            download(ELIES_URL + name, BASE / "elies" / name, expected, 1 << 20)


def verify(tools, settings):
    if "figures" in tools:
        for name, expected in ELIES_FILES.items():
            if digest(BASE / "elies" / name) != expected:
                raise ValueError(f"ELIES checksum mismatch for {name}")
        if digest(BASE / "commfor-model-384.safetensors") != MODEL_HASH:
            raise ValueError("Community Forensics weights checksum mismatch")
    for value in settings.values():
        if not Path(value).exists():
            raise ValueError(f"Tool file missing at {value}")
    env = dict(os.environ, **settings, PAPER_WORKBENCH_TEST_FORENSICS="1")
    for tool in tools:
        print(f"Loading {tool} dependencies before the integration check…", flush=True)
        python = BASE / tool / "bin/python"
        subprocess.run([str(python), "-I", "-c", IMPORTS[tool]], cwd=ROOT,
                       env=dict(os.environ, HF_HUB_OFFLINE="1", OPENBLAS_NUM_THREADS="1",
                                OMP_NUM_THREADS="1", MKL_NUM_THREADS="1"),
                       timeout=240, check=True)
        suite, pattern = TESTS[tool]
        subprocess.run(["node", "--test", "--test-name-pattern=" + pattern,
                        f"tests/{suite}.test.mjs"], cwd=ROOT, env=env, check=True)


def configure(path, settings):
    """Only add missing keys to the local, Git-ignored file."""
    if path.is_symlink():
        raise ValueError("Refusing to write through a .env symlink")
    original = path.read_bytes().decode() if path.exists() else ""
    additions = []
    for key, value in settings.items():
        if any(ch in value for ch in ('"', '\r', '\n', '\\')):
            raise ValueError("Use a checkout path without quotes, backslashes or newlines")
        matches = re.findall(r"(?m)^[ \t]*(?:export[ \t]+)?" + key + r"[ \t]*=([^\n]*)", original)
        if matches:
            if matches[-1].strip() not in (value, f'"{value}"', f"'{value}'"):
                print(f"Preserved existing {key}. Set it to {value} to use this installation.")
        else:
            additions.append(f'{key}="{value}"')
    if additions:
        with path.open("a", encoding="utf-8") as f:
            f.write(("\n" if original and not original.endswith("\n") else "") +
                    "\n".join(additions) + "\n")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--dry-run", action="store_true", help="Print the plan without writes or downloads")
    mode.add_argument("--verify-only", action="store_true", help="Retest an existing installation offline")
    parser.add_argument("--no-config", action="store_true", help="Skip updating .env")
    parser.add_argument("tools", nargs="*", metavar="TOOL", help="metrics, paperdiff, figures (default all)")
    args = parser.parse_args()
    tools = list(dict.fromkeys(args.tools or TOOLS))
    if set(tools) - TOOLS.keys():
        parser.error("Choose one or more of metrics, paperdiff, figures")
    settings = {key: str(BASE / rel) for tool in tools for key, rel in TOOLS[tool].items()}
    print("Optional local checks:", ", ".join(tools), flush=True)
    if args.dry_run:
        print("Requires CPython 3.12, Node.js and npm ci. Install under .local-data/integrity-tools.")
        print("Sources: PyPI" + (", GitHub" if "paperdiff" in tools or "figures" in tools else "") +
              (", PyTorch CPU, Hugging Face (87 MB model)" if "figures" in tools else ""))
        print("Environment keys:", ", ".join(settings))
        return
    if sys.version_info[:2] != (3, 12) or sys.platform not in ("darwin", "linux"):
        parser.error("Use Python 3.12 on macOS or Linux")
    if not (ROOT / "node_modules/pdf-lib/package.json").is_file():
        parser.error("Run npm ci first")
    os.umask(0o077)
    if not args.verify_only:
        for tool in tools:
            install(tool)
    verify(tools, settings)
    if not args.verify_only and not args.no_config:
        configure(ROOT / ".env", settings)
        print("Restart the workbench for the new settings to take effect.")


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, subprocess.SubprocessError) as exc:
        sys.exit(f"Setup failed: {exc}")
