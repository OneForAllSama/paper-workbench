"""NAIP v1 on Apple Silicon, using the original bitsandbytes and PEFT files.

Each INT8 matrix is repacked once, one projection at a time. The affine MLX
product preserves the checkpoint's row scales rather than requantizing a
dequantized copy. Metal and CUDA accumulate differently, so logits may differ.
"""

from contextlib import ExitStack
import json
import math
from pathlib import Path

GROUP = 64


def _pack(weight, scb):
    """Convert row-major signed bytes into MLX little-endian affine groups."""
    import numpy as np

    rows, width = weight.shape
    if (weight.dtype != np.int8 or width % GROUP or scb.shape != (rows,)
            or not np.isfinite(scb).all() or (scb < 0).any()):
        raise ValueError("Invalid bitsandbytes INT8 projection")
    # XOR flips the sign bit, equivalent to adding 128 without an int16 copy.
    packed = np.bitwise_xor(weight.view(np.uint8), np.uint8(128)).view("<u4")
    scales = np.repeat((scb / 127).astype(np.float16)[:, None], width // GROUP, axis=1)
    return packed, scales, scales * np.float16(-128)


def _int8_input(mx, x, threshold):
    """Approximate LLM.int8 activation rounding with high-precision outlier columns."""
    values = x.astype(mx.float32)
    outliers = mx.abs(values) >= threshold
    normal = mx.where(outliers, 0.0, values)
    step = mx.max(mx.abs(normal), axis=-1, keepdims=True) / 127.0
    step = mx.where(step > 0, step, 1.0)
    rounded = mx.round(normal / step) * step
    return mx.where(mx.any(outliers, axis=0), values, rounded).astype(mx.float16)


def _load_weights(mx, cfg, peft, base, adapter):
    """Read only one matrix from safetensors at a time, discarding mmap handles."""
    from safetensors import safe_open

    index = json.loads((base / "model.safetensors.index.json").read_text())["weight_map"]
    d = cfg["hidden_size"]
    kv = cfg["num_key_value_heads"] * (d // cfg["num_attention_heads"])
    f, rank = cfg["intermediate_size"], peft["r"]
    with ExitStack() as stack:
        shards = {}
        for name in set(index.values()):
            if Path(name).name != name or not name.endswith(".safetensors"):
                raise ValueError("Expected local safetensors shards")
            shards[name] = stack.enter_context(safe_open(str(base / name), framework="numpy"))
        lora = stack.enter_context(safe_open(str(adapter / "adapter_model.safetensors"), framework="numpy"))

        def read(name, shape, delta=False):
            file = lora if delta else shards[index[name]]
            tensor = file.get_tensor(name)
            if tensor.shape != shape:
                raise ValueError("Wrong tensor shape for " + name)
            return tensor

        def projection(name, rows, width, adapted=False):
            if read(name + ".weight_format", ()).item() != 0:
                raise ValueError("Expected row-major bitsandbytes matrices")
            arrays = _pack(read(name + ".weight", (rows, width)), read(name + ".SCB", (rows,)))
            packed = tuple(mx.array(a) for a in arrays)
            if adapted:
                prefix = "base_model.model." + name
                a = mx.array(read(prefix + ".lora_A.weight", (rank, width), True))
                b = mx.array(read(prefix + ".lora_B.weight", (rows, rank), True))
                packed += (a, b)
            mx.eval(*packed)
            return packed

        embedding = mx.array(read("model.embed_tokens.weight", (cfg["vocab_size"], d)))
        # PEFT modules_to_save replaces the base classifier with the trained head.
        head = mx.array(read("base_model.model.score.weight", (1, d), True))
        norm = mx.array(read("model.norm.weight", (d,)))
        mx.eval(embedding, head, norm)
        layers = []
        for i in range(cfg["num_hidden_layers"]):
            p = f"model.layers.{i}."
            layers.append((
                mx.array(read(p + "input_layernorm.weight", (d,))),
                projection(p + "self_attn.q_proj", d, d, True),
                projection(p + "self_attn.k_proj", kv, d),
                projection(p + "self_attn.v_proj", kv, d, True),
                projection(p + "self_attn.o_proj", d, d),
                mx.array(read(p + "post_attention_layernorm.weight", (d,))),
                projection(p + "mlp.gate_proj", f, d),
                projection(p + "mlp.up_proj", f, d),
                projection(p + "mlp.down_proj", d, f),
            ))
    return embedding, layers, norm, head


def _forward(mx, cfg, weights, multiplier, ids):
    embedding, layers, norm, head = weights
    n, d, heads = len(ids), cfg["hidden_size"], cfg["num_attention_heads"]
    width = d // heads
    eps = cfg["rms_norm_eps"]
    threshold = cfg["quantization_config"]["llm_int8_threshold"]

    def linear(x, projection, original=None):
        w, scales, biases, *lora = projection
        out = mx.quantized_matmul(x, w, scales, biases, transpose=True, group_size=GROUP, bits=8)
        if lora:
            a, b = lora
            delta = mx.matmul(mx.matmul(original.astype(mx.float32), a.T), b.T)
            out = (out + multiplier * delta).astype(mx.float16)
        return out

    def split(x):
        return x.reshape(1, n, -1, width).transpose(0, 2, 1, 3)

    def rotate(x):
        return mx.fast.rope(split(x), width, traditional=False, base=cfg["rope_theta"],
                            scale=1.0, offset=0)

    x = embedding[mx.array(ids)]
    for pre, q, k, v, o, post, gate, up, down in layers:
        h = mx.fast.rms_norm(x, pre, eps)
        a = _int8_input(mx, h, threshold)
        attention = mx.fast.scaled_dot_product_attention(
            rotate(linear(a, q, h)), rotate(linear(a, k)), split(linear(a, v, h)),
            scale=width ** -0.5, mask="causal",
        )
        merged = attention.transpose(0, 2, 1, 3).reshape(n, d)
        x = x + linear(_int8_input(mx, merged, threshold), o)
        h = _int8_input(mx, mx.fast.rms_norm(x, post, eps), threshold)
        g = linear(h, gate)
        ff = (g * mx.sigmoid(g)) * linear(h, up)
        x = x + linear(_int8_input(mx, ff, threshold), down)
        # Do not retain a full 32-layer graph for long abstracts.
        mx.eval(x)
    last = mx.fast.rms_norm(x[-1:], norm, eps)
    return mx.matmul(last, head.T).item()


def _load(mx, base, adapter):
    from tokenizers import Tokenizer

    cfg = json.loads((base / "config.json").read_text())
    peft = json.loads((adapter / "adapter_config.json").read_text())
    q = cfg.get("quantization_config", {})
    if ("LlamaForSequenceClassification" not in cfg.get("architectures", [])
            or cfg.get("hidden_act") != "silu" or cfg.get("rope_scaling")
            or cfg.get("mlp_bias") or cfg.get("attention_bias")
            or q.get("quant_method") != "bitsandbytes" or not q.get("load_in_8bit")
            or q.get("llm_int8_threshold", 0) <= 0
            or peft.get("peft_type") != "LORA" or peft.get("task_type") != "SEQ_CLS"
            or set(peft.get("target_modules", [])) != {"q_proj", "v_proj"}
            or peft.get("use_dora") or peft.get("use_rslora")
            or peft.get("rank_pattern") or peft.get("alpha_pattern")):
        raise ValueError("Unsupported NAIP base or LoRA configuration")
    tokenizer = Tokenizer.from_file(str(base / "tokenizer.json"))
    tokenizer.no_truncation()
    tokenizer.no_padding()
    weights = _load_weights(mx, cfg, peft, base, adapter)
    multiplier = peft["lora_alpha"] / peft["r"]

    def predict(title, abstract):
        prompt = (f"Given a certain paper, Title: {title}\n Abstract: {abstract}. "
                  "\n Predict its normalized academic impact (between 0 and 1):")
        # Use the saved tokenizer's postprocessor. The pinned NAIP tokenizer is
        # ByteLevel with no BOS insertion, unlike many other Llama checkpoints.
        ids = tokenizer.encode(prompt, add_special_tokens=True).ids
        if len(ids) > cfg["max_position_embeddings"]:
            raise ValueError("NAIP input exceeds its context window")
        raw = _forward(mx, cfg, weights, multiplier, ids)
        if not math.isfinite(raw):
            raise ValueError("Non-finite NAIP logit")
        exp = math.exp(-abs(raw))
        probability = (1 if raw >= 0 else exp) / (1 + exp)
        return round(min(1.0, probability + 0.05), 4), round(raw, 4)

    return predict


def load_predictor(base_dir, adapter_dir):
    """Return a local, single-request NAIP v1 scorer without accessing the Hub."""
    import mlx.core as mx

    if not mx.metal.is_available():
        raise RuntimeError("MLX Metal device unavailable")
    return _load(mx, Path(base_dir), Path(adapter_dir))
