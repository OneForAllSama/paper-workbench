#!/usr/bin/env bash
# Receives the hash of an independent random bearer key, never a plaintext API key.
set -euo pipefail
umask 077
root="$(cd "${1:?Specify the persistent NAIP cache directory}" && pwd)"
cd "$(dirname "$0")"
unset PAPER_WORKBENCH_NAIP_API_KEY HF_TOKEN HUGGING_FACE_HUB_TOKEN HUGGINGFACE_HUB_TOKEN
export PAPER_WORKBENCH_NAIP_KEY_SHA256="${2:?Expected an API key digest}"
export HF_HUB_OFFLINE=1 TRANSFORMERS_OFFLINE=1 HF_HUB_DISABLE_TELEMETRY=1 HF_HUB_DISABLE_IMPLICIT_TOKEN=1
export TOKENIZERS_PARALLELISM=false PYTHONNOUSERSITE=1 PIP_NO_INDEX=1
export PIP_CONFIG_FILE=/dev/null NETRC=/dev/null
python3 prepare.py "$root" --check
overlay="$(mktemp -d)"
python3 prepare.py "$root" --install-wheels "$overlay"
export PYTHONPATH="$overlay${PYTHONPATH:+:$PYTHONPATH}"
exec python3 -u server.py --host 0.0.0.0 --port "${PORT:-8765}" --base-dir "$root/base" --adapter-dir "$root/adapter"
