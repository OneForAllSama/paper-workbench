"""Stage a fixed public NAIP revision and a verified, offline CUDA Python overlay."""
import argparse
from concurrent.futures import ThreadPoolExecutor
import hashlib
from http.client import HTTPException
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import time
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen

REVISION = "84ac25d37f51f7565d36895376803ed838f409bd"
BASE = ("config.json", "tokenizer.json", "tokenizer_config.json", "special_tokens_map.json",
        "model.safetensors.index.json", "model-00001-of-00002.safetensors", "model-00002-of-00002.safetensors")
ADAPTER = ("adapter_config.json", "adapter_model.safetensors")
HOSTS = ("https://huggingface.co", "https://hf-mirror.com")
INDEXES = ("https://pypi.org/simple", "https://pypi.tuna.tsinghua.edu.cn/simple")
VERSIONS = ("3.10", "3.11", "3.12")
# Deliberately avoid resolving torch, Triton and CUDA on the CPU staging machine.
PACKAGES = """
transformers==4.57.3 peft==0.17.1 bitsandbytes==0.48.2 accelerate==1.11.0
huggingface-hub==0.36.0 safetensors==0.6.2 tokenizers==0.22.1
numpy==1.26.4 packaging==25.0 psutil==7.1.3 pyyaml==6.0.2 regex==2024.11.6
requests==2.32.5 charset-normalizer==3.4.4 idna==3.11 urllib3==2.6.3 certifi==2025.11.12
filelock==3.20.3 fsspec==2025.10.0 tqdm==4.67.1 typing-extensions==4.15.0
""".split()


def digest(path):
    h = hashlib.sha256()
    with path.open("rb") as stream:
        for block in iter(lambda: stream.read(4 << 20), b""):
            h.update(block)
    return h.hexdigest()


def check_file(path, name):
    if name.endswith(".json"):
        if path.stat().st_size > 32 << 20 or not isinstance(json.loads(path.read_bytes()), dict):
            raise ValueError("Invalid metadata")
        return
    # Header-only validation detects short shards and HTML/LFS pointer responses
    # at startup without reading eight gigabytes on every GPU container restart.
    with path.open("rb") as f:
        length = int.from_bytes(f.read(8), "little")
        if not 0 < length <= 16 << 20:
            raise ValueError("Invalid safetensors header")
        tensors = json.loads(f.read(length))
        end = max(v["data_offsets"][1] for k, v in tensors.items() if k != "__metadata__")
        if 8 + length + end != path.stat().st_size:
            raise ValueError("Incomplete safetensors data")


def validate(root):
    base, adapter = root / "base", root / "adapter"
    for directory, names in [(base, BASE), (adapter, ADAPTER)]:
        for name in names:
            check_file(directory / name, name)
    cfg = json.loads((base / "config.json").read_text())
    peft = json.loads((adapter / "adapter_config.json").read_text())
    index = json.loads((base / "model.safetensors.index.json").read_text())
    if ("LlamaForSequenceClassification" not in cfg.get("architectures", []) or
            not cfg.get("quantization_config", {}).get("load_in_8bit") or
            peft.get("task_type") != "SEQ_CLS" or peft.get("peft_type") != "LORA" or
            peft.get("base_model_name_or_path") != "ssocean/NAIP" or
            set(index["weight_map"].values()) != set(BASE[-2:]) or
            (base / "adapter_config.json").exists()):
        raise ValueError("Unexpected model or adapter configuration")
    total = sum((base / f).stat().st_size for f in BASE[-2:])
    if total < int(index["metadata"]["total_size"]) or (adapter / ADAPTER[-1]).stat().st_size < 25_000_000:
        raise ValueError("Incomplete weights")


def log_hint(root, name, error):
    # No URLs, signed redirect queries, process environment or exception text.
    if isinstance(error, HTTPError):
        hint = "HTTP " + str(error.code)
    elif isinstance(error, (TimeoutError, subprocess.TimeoutExpired)):
        hint = "timeout"
    elif isinstance(error, URLError):
        hint = "ConnectionError"
    elif isinstance(error, subprocess.CalledProcessError):
        hint = "No matching distribution" if b"No matching distribution" in error.output else "pip failed"
    else:
        hint = type(error).__name__
    with (root / name).open("a") as log:
        print(hint, file=log)


def public_hashes():
    # Some mirrors do not implement the metadata API. Pin all resolve URLs
    # regardless, and use the upstream LFS hashes whenever the Hub supplies them.
    for host in HOSTS:
        try:
            with urlopen(f"{host}/api/models/ssocean/NAIP/revision/{REVISION}?blobs=true", timeout=10) as res:
                meta = json.loads(res.read(1 << 20))
            if meta["sha"] == REVISION:
                return {r["rfilename"]: r["lfs"]["sha256"] for r in meta["siblings"] if r.get("lfs")}
        except (OSError, HTTPException, ValueError, KeyError, TypeError):
            continue
    return {}


def fetch_file(host, dest, expected, deadline):
    part = dest.with_name(dest.name + ".incomplete")
    offset = part.stat().st_size if part.exists() else 0
    headers = {"Range": f"bytes={offset}-"} if offset else {}
    url = f"{host}/ssocean/NAIP/resolve/{REVISION}/{dest.name}"
    try:
        response = urlopen(Request(url, headers=headers), timeout=35)
    except HTTPError as error:
        if error.code == 416 and offset:
            part.unlink()
        raise
    with response:
        length = int(response.headers.get("Content-Length", 0))
        if response.status == 206:
            span = re.fullmatch(r"bytes (\d+)-(\d+)/(\d+)", response.headers.get("Content-Range", ""))
            if not span or int(span[1]) != offset:
                raise ValueError("Invalid range")
            size = int(span[3])
        elif response.status == 200:
            offset, size = 0, length  # Server ignored Range: restart instead of appending.
        else:
            raise ValueError("Unexpected HTTP status")
        limit = (32 << 20) if dest.name.endswith(".json") else (6 << 30)
        with part.open("ab" if offset else "wb") as stream:
            while True:
                if time.monotonic() > deadline:
                    raise TimeoutError()
                block = response.read(1 << 20)
                if not block:
                    break
                if stream.tell() + len(block) > limit:
                    raise ValueError("File too large")
                stream.write(block)
    if size and part.stat().st_size != size:
        raise OSError("Short download")
    try:
        check_file(part, dest.name)
        if expected and digest(part) != expected:
            raise ValueError("Weight checksum mismatch")
    except (ValueError, KeyError, TypeError):
        part.unlink()
        raise
    part.replace(dest)


def fetch_ranges(dest, expected, deadline, *, block=16 << 20, workers=6):
    """Append only verified contiguous ranges. Retain the prefix after interruptions."""
    part = dest.with_name(dest.name + ".incomplete")
    offset = part.stat().st_size if part.exists() else 0

    def read_range(start, end, total=None):
        last = None
        for host in HOSTS * 2:
            if time.monotonic() >= deadline:
                raise TimeoutError()
            url = f"{host}/ssocean/NAIP/resolve/{REVISION}/{dest.name}"
            try:
                with urlopen(Request(url, headers={"Range":f"bytes={start}-{end}"}), timeout=40) as res:
                    span = re.fullmatch(r"bytes (\d+)-(\d+)/(\d+)",res.headers.get("Content-Range",""))
                    if res.status != 206 or not span:
                        raise ValueError("Range unsupported")
                    begin, finish, size = map(int, span.groups())
                    if (begin != start or finish != min(end, size - 1) or not 0 < size <= 6 << 30
                            or (total is not None and total != size)):
                        raise ValueError("Range mismatch")
                    buf = res.read(finish - begin + 2)
                    if len(buf) != finish - begin + 1:
                        raise OSError("Short range")
                    return buf, size
            except (OSError, HTTPException, ValueError) as error:
                last = error
                if isinstance(error, HTTPError) and error.code == 429:
                    time.sleep(10)
        raise last

    first, size = read_range(offset, offset + block - 1)
    with part.open("ab") as out, ThreadPoolExecutor(workers) as pool:
        out.write(first)
        positions = iter(range(offset + len(first), size, block))
        batches = []
        while True:
            while len(batches) < workers:
                start = next(positions,None)
                if start is None:
                    break
                batches.append(pool.submit(read_range,start,min(size-1,start+block-1),size))
            if not batches:
                break
            out.write(batches.pop(0).result()[0])
    if part.stat().st_size != size or digest(part) != expected:
        part.unlink()
        raise ValueError("Weight checksum mismatch")
    check_file(part, dest.name)
    part.replace(dest)


def prepare(root):
    deadline = time.monotonic() + 7200
    for name in ("download.log", "mirror.log"):
        (root / name).write_text("")
    hashes = public_hashes()
    for directory, files in [("adapter", ADAPTER), ("base", BASE)]:
        (root / directory).mkdir(parents=True, exist_ok=True)
        for name in files:
            dest, expected = root / directory / name, hashes.get(name)
            try:
                check_file(dest, name)
                if not expected or digest(dest) == expected:
                    continue
            except (OSError, HTTPException, ValueError, TypeError, KeyError):
                pass
            print("NAIP download", name, flush=True)
            if expected and name in BASE[-2:]:
                try:
                    fetch_ranges(dest, expected, deadline)
                    continue
                except (OSError, HTTPException, ValueError) as error:
                    log_hint(root, "download.log", error)
            for host in HOSTS * 2:
                if time.monotonic() >= deadline:
                    raise TimeoutError()
                try:
                    fetch_file(host, dest, expected, deadline)
                    break
                except (OSError, HTTPException, ValueError, TypeError, KeyError) as error:
                    log_hint(root, "download.log" if host == HOSTS[0] else "mirror.log", error)
            else:
                raise OSError("Download failed")
    validate(root)
    (root / "READY").write_text(REVISION + "\n")
    print("NAIP weights ready", REVISION, flush=True)


def pip(action, options, timeout):
    # Neither user-level indexes, extra URLs, keyrings nor netrc credentials.
    env = {k: v for k, v in os.environ.items() if not k.startswith(("PIP_", "HF_"))}
    env.update(PIP_CONFIG_FILE=os.devnull, NETRC=os.devnull, PYTHON_KEYRING_BACKEND="keyring.backends.null.Keyring")
    subprocess.run([sys.executable, "-m", "pip", "--isolated", "--disable-pip-version-check",
                    "--no-input", "--no-cache-dir", action, "--no-deps", "--only-binary=:all:",
                    "--quiet", *options], env=env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                   timeout=timeout, check=True)


def stage_wheels(root):
    wheels = root / "wheels"
    wheels.mkdir(exist_ok=True)
    (root / "wheels.log").write_text("")
    targets, hashes = {}, {}
    # For mixed CentOS/Ubuntu CUDA images, request common glibc 2.17-2.28 tags.
    platforms = [f"manylinux_2_{i}_x86_64" for i in range(28, 16, -1)]
    platforms += ["manylinux2014_x86_64", "manylinux2010_x86_64", "manylinux1_x86_64"]
    tags = [arg for tag in platforms for arg in ("--platform", tag)]
    for version in VERSIONS:
        abi = "cp" + version.replace(".", "")
        with tempfile.TemporaryDirectory(dir=wheels) as tmp:
            options = ["--dest", tmp, "--find-links", str(wheels), "--implementation", "cp",
                       "--python-version", version, "--abi", abi, *tags, *PACKAGES]
            for index in INDEXES:
                try:
                    pip("download", ["--index-url", index, "--retries", "1", "--timeout", "20", *options], 180)
                    break
                except (subprocess.CalledProcessError, subprocess.TimeoutExpired) as error:
                    log_hint(root, "wheels.log", error)
            else:
                raise OSError("Wheel download failed")
            paths = sorted(Path(tmp).glob("*.whl"))
            if len(paths) != len(PACKAGES):
                raise ValueError("Incomplete Python overlay")
            targets[version] = [p.name for p in paths]
            for path in paths:
                hashes[path.name] = digest(path)
                path.replace(wheels / path.name)
    manifest = {"packages": PACKAGES, "targets": targets, "hashes": hashes}
    pending = root / "wheels.json.tmp"
    pending.write_text(json.dumps(manifest))
    pending.replace(root / "wheels.json")


def check_wheels(root, overlay=None):
    manifest = json.loads((root / "wheels.json").read_text())
    version = f"{sys.version_info.major}.{sys.version_info.minor}"
    if manifest["packages"] != PACKAGES or (overlay and version not in VERSIONS):
        raise ValueError("Unexpected package versions or Python runtime")
    checked = set()
    for target in ([version] if overlay else VERSIONS):
        files = manifest["targets"][target]
        if len(set(files)) != len(PACKAGES) or len(files) != len(PACKAGES):
            raise ValueError("Incomplete wheel manifest")
        for name in files:
            path = root / "wheels" / name
            if path.name != name or path.suffix != ".whl" or path.is_symlink():
                raise ValueError("Invalid wheel path")
            if name not in checked and digest(path) != manifest["hashes"][name]:
                raise ValueError("Invalid wheel checksum")
            checked.add(name)
    if overlay:
        paths = [str(root / "wheels" / name) for name in manifest["targets"][version]]
        pip("install", ["--no-index", "--target", str(overlay), *paths], 180)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("root", type=Path)
    action = parser.add_mutually_exclusive_group()
    action.add_argument("--check", action="store_true")
    action.add_argument("--check-wheels", action="store_true")
    action.add_argument("--stage-wheels", action="store_true")
    action.add_argument("--install-wheels", type=Path)
    args = parser.parse_args()
    root = args.root.resolve()
    os.umask(0o077)
    if args.check:
        if (root / "READY").read_text().strip() != REVISION:
            raise ValueError("Unverified model revision")
        validate(root)
    elif args.stage_wheels:
        stage_wheels(root)
    elif args.check_wheels or args.install_wheels:
        check_wheels(root, args.install_wheels)
    else:
        root.mkdir(parents=True, exist_ok=True)
        prepare(root)


if __name__ == "__main__":
    try:
        main()
    except Exception as error:
        # Unhandled network exceptions may contain temporary signed URLs.
        print("NAIP preparation failed:", type(error).__name__, file=sys.stderr)
        sys.exit(1)
