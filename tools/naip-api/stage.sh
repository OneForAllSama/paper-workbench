#!/usr/bin/env bash
# Stage on the Internet-enabled CPU host. The GPU image supplies CUDA and torch.
set -euo pipefail
umask 077
step=download
trap 'echo "STAGE ${step}_failed"' ERR
root="${1:?Specify the persistent NAIP cache directory}"
mkdir -p "$root/wheels"
root="$(cd "$root" && pwd)"
cd "$(dirname "$0")"
unset HF_TOKEN HUGGING_FACE_HUB_TOKEN HUGGINGFACE_HUB_TOKEN PYTHONPATH
export HF_HUB_DISABLE_IMPLICIT_TOKEN=1 HF_HUB_DISABLE_TELEMETRY=1
export PIP_CONFIG_FILE=/dev/null NETRC=/dev/null
echo "STAGE download_client"
# Standard-library downloader: no pip bootstrap and no background HF login.
python3 -m pip --version >/dev/null 2>"$root/pip-client.log"
if ! python3 prepare.py "$root" --check 2>/dev/null; then
  echo "STAGE downloading"
  python3 -u prepare.py "$root"
fi
python3 prepare.py "$root" --check
echo "STAGE weights_validated"
step=wheel_download
echo "STAGE python_wheels"
if ! python3 prepare.py "$root" --check-wheels 2>/dev/null; then
  python3 -u prepare.py "$root" --stage-wheels
fi
python3 prepare.py "$root" --check-wheels
echo "STAGE ready"
