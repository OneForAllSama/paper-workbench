"""NAIP v1 inference on loopback or an authenticated container listener."""
import argparse
import hashlib
import hmac
import json
import math
import os
import re
from http.server import BaseHTTPRequestHandler, HTTPServer, ThreadingHTTPServer
from pathlib import Path
from threading import BoundedSemaphore, Lock

MODEL = "ssocean/NAIP"
MAX_BODY_BYTES = 16 * 1024


def scores_from_logit(logit):
    """Apply the Space's v1 adjustment to the unrounded logit."""
    if not math.isfinite(logit):
        raise ValueError("Non-finite NAIP logit")
    exp = math.exp(-abs(logit))
    probability = (1 if logit >= 0 else exp) / (1 + exp)
    return round(min(1.0, probability + 0.05), 4), round(logit, 4)


def load_predictor(base_dir, adapter_dir):
    """Load the two local components once, before accepting requests."""
    base, adapter = Path(base_dir).resolve(), Path(adapter_dir).resolve()
    if not (base / "config.json").is_file() or (base / "adapter_config.json").exists():
        raise ValueError("Expected a local base model without adapter_config.json")
    if not all((adapter / name).is_file() for name in ("adapter_config.json", "adapter_model.safetensors")):
        raise ValueError("Expected a separate local NAIP LoRA adapter")

    os.environ.update(HF_HUB_OFFLINE="1", HF_HUB_DISABLE_IMPLICIT_TOKEN="1",
                      HF_HUB_DISABLE_TELEMETRY="1", TRANSFORMERS_OFFLINE="1")
    import torch
    from peft import PeftModel
    from transformers import AutoModelForSequenceClassification, AutoTokenizer

    if not torch.cuda.is_available():
        raise RuntimeError("This NAIP server requires CUDA")
    local = dict(local_files_only=True, token=False)
    tokenizer = AutoTokenizer.from_pretrained(str(base), trust_remote_code=False, **local)
    # The base config already specifies bitsandbytes INT8. The adapter's base
    # points back to the same Hub repository, so load the adapter explicitly.
    backbone = AutoModelForSequenceClassification.from_pretrained(
        str(base), num_labels=1, device_map={"": 0}, torch_dtype=torch.float16,
        trust_remote_code=False, use_safetensors=True, **local,
    )
    model = PeftModel.from_pretrained(backbone, str(adapter), is_trainable=False, **local).eval()

    @torch.inference_mode()
    def predict(title, abstract):
        prompt = (f"Given a certain paper, Title: {title}\n Abstract: {abstract}. "
                  "\n Predict its normalized academic impact (between 0 and 1):")
        inputs = tokenizer(prompt, return_tensors="pt").to("cuda:0")
        logits = model(**inputs, use_cache=False).logits
        return scores_from_logit(logits.item())

    return predict


def _unique_object(pairs):
    obj = dict(pairs)
    if len(obj) != len(pairs):
        raise ValueError("Duplicate JSON field")
    return obj


def _parse_input(body):
    data = json.loads(body.decode("utf-8"), object_pairs_hook=_unique_object)
    if not isinstance(data, dict) or set(data) != {"title", "abstract", "model"} or data["model"] != MODEL:
        raise ValueError("Invalid schema")
    title, abstract = data["title"], data["abstract"]
    if not all(isinstance(text, str) and text.strip() and text.isascii() and text.isprintable()
               for text in (title, abstract)) or len(title) + len(abstract) > 8000:
        raise ValueError("Invalid input text")
    return title, abstract


def _key_digest(api_key, key_sha256):
    key = (api_key or "").strip()
    if key_sha256 is not None:
        if key:
            raise ValueError("Configure either an API key or its SHA-256 digest, not both")
        if not re.fullmatch(r"[a-fA-F0-9]{64}", key_sha256):
            raise ValueError("PAPER_WORKBENCH_NAIP_KEY_SHA256 must contain 64 hex digits")
        return bytes.fromhex(key_sha256)
    return hashlib.sha256(key.encode()).digest() if key else None


def _validate_binding(host, api_key, key_sha256):
    if host not in ("127.0.0.1", "0.0.0.0"):
        raise ValueError("Unsupported bind address")
    if _key_digest(api_key, key_sha256) is None and host != "127.0.0.1":
        raise ValueError("Container binding requires PAPER_WORKBENCH_NAIP_KEY_SHA256 or an independent API key")


def make_handler(predict, api_key=None, *, key_sha256=None):
    """Inject a callable taking (title, abstract) and returning (score, raw_score)."""
    expected = _key_digest(api_key, key_sha256)
    # Keep health probes responsive while allowing one active GPU request and one waiter.
    slots, gpu = BoundedSemaphore(2), Lock()

    class Handler(BaseHTTPRequestHandler):
        timeout = 10

        def log_message(self, *args):
            pass  # Keep request data, URLs and credentials out of logs.

        def reply(self, status, payload):
            data = json.dumps(payload, allow_nan=False).encode()
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(data)))
            self.send_header("Cache-Control", "no-store")
            if status == 401:
                self.send_header("WWW-Authenticate", "Bearer")
            self.end_headers()
            if self.command != "HEAD":
                self.wfile.write(data)

        def do_POST(self):
            if self.path != "/v1/impact":
                return self.reply(404, {"error": "Unknown endpoint"})
            if expected is not None:
                auth = self.headers.get_all("Authorization", [])
                scheme, _, token = auth[0].partition(" ") if len(auth) == 1 else ("", "", "")
                if scheme.lower() != "bearer" or not token.strip() or not hmac.compare_digest(
                        hashlib.sha256(token.encode("latin-1")).digest(), expected):
                    return self.reply(401, {"error": "Unauthorized"})
            if self.headers.get_content_type() != "application/json":
                return self.reply(415, {"error": "Expected application/json"})
            lengths = self.headers.get_all("Content-Length", [])
            if "Transfer-Encoding" in self.headers:
                return self.reply(400, {"error": "Unsupported transfer encoding"})
            if not lengths:
                return self.reply(411, {"error": "Content-Length required"})
            if len(lengths) != 1 or not re.fullmatch(r"[0-9]+", lengths[0]):
                return self.reply(400, {"error": "Invalid Content-Length"})
            if len(lengths[0]) > 8 or int(lengths[0]) > MAX_BODY_BYTES:
                return self.reply(413, {"error": "Request too large"})
            try:
                size = int(lengths[0])
                body = self.rfile.read(size)
                if len(body) != size:
                    raise ValueError("Incomplete body")
                title, abstract = _parse_input(body)
            except (ValueError, RecursionError, OSError):
                return self.reply(400, {"error": "Invalid NAIP request"})
            if not slots.acquire(blocking=False):
                return self.reply(429, {"error": "NAIP busy"})
            try:
                with gpu:
                    score, raw = predict(title, abstract)
                if not all(type(x) in (float, int) and math.isfinite(x) for x in (score, raw)) or not 0 <= score <= 1:
                    raise ValueError("Invalid scores")
            except Exception:
                return self.reply(500, {"error": "NAIP inference failed"})
            finally:
                slots.release()
            self.reply(200, {"score": round(score, 4), "rawScore": round(raw, 4), "model": MODEL})

        def do_GET(self):
            if self.path in ("/health", "/healthz"):
                return self.reply(200, {"status": "ok"})
            if self.path != "/v1/impact":
                return self.reply(404, {"error": "Unknown endpoint"})
            self.do_PUT()

        def do_PUT(self):
            self.reply(405, {"error": "POST required"})

        do_HEAD = do_GET
        do_DELETE = do_PATCH = do_PUT

    return Handler


def make_server(predict, *, host="127.0.0.1", port=8765, api_key=None, key_sha256=None):
    _validate_binding(host, api_key, key_sha256)
    listener = ThreadingHTTPServer if host == "0.0.0.0" else HTTPServer
    return listener((host, port), make_handler(predict, api_key, key_sha256=key_sha256))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--base-dir", type=Path, required=True)
    parser.add_argument("--adapter-dir", type=Path, required=True)
    parser.add_argument("--backend", choices=("cuda", "cpu", "metal"), default="cuda")
    parser.add_argument("--host", choices=("127.0.0.1", "0.0.0.0"), default="127.0.0.1")
    parser.add_argument("--port", type=int, default=8765)
    args = parser.parse_args()
    key = os.environ.get("PAPER_WORKBENCH_NAIP_API_KEY")
    digest = os.environ.get("PAPER_WORKBENCH_NAIP_KEY_SHA256")
    try:
        _validate_binding(args.host, key, digest)
    except ValueError as error:
        parser.error(str(error))
    if args.backend == "cpu":
        from cpu_predictor import load_predictor as build_model
    elif args.backend == "metal":
        from metal_predictor import load_predictor as build_model
    else:
        build_model = load_predictor
    predict = build_model(args.base_dir, args.adapter_dir)
    with make_server(predict, host=args.host, port=args.port, api_key=key, key_sha256=digest) as server:
        print(f"NAIP v1 listening on http://{args.host}:{server.server_port}/v1/impact", flush=True)
        try:
            server.serve_forever()
        except KeyboardInterrupt:
            pass


if __name__ == "__main__":
    main()
