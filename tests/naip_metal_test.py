"""Offline MLX checks. Run with python3 -B tests/naip_metal_test.py."""
import importlib.util
import json
import math
from pathlib import Path
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

try:
    import numpy as np
    from safetensors.numpy import save_file
    from tokenizers import Tokenizer, models, pre_tokenizers
except ImportError:
    np = None

path = Path(__file__).resolve().parents[1] / "tools" / "naip-api" / "metal_predictor.py"
spec = importlib.util.spec_from_file_location("metal_predictor", path)
metal = importlib.util.module_from_spec(spec)
spec.loader.exec_module(metal)


def _cpu_ops():
    """NumPy implementations of the MLX primitives for machines without Metal."""
    def matmul(x, y):
        # Use a direct contraction as an independent reference for Metal.
        return np.einsum("...ij,...jk->...ik", x.astype(np.float32), y.astype(np.float32)).astype(x.dtype)

    def qmm(x, w, scales, biases, *, transpose, group_size, bits):
        assert bits == 8 and transpose
        matrix = w.view(np.uint8).astype(np.float32)
        matrix *= np.repeat(scales, group_size, axis=1)
        matrix += np.repeat(biases, group_size, axis=1)
        return matmul(x, matrix.T)

    def rms(x, w, eps):
        y = x.astype(np.float32)
        return (w * y / np.sqrt((y * y).mean(-1, keepdims=True) + eps)).astype(x.dtype)

    def rope(x, width, *, traditional, base, scale, offset):
        assert not traditional and width == x.shape[-1]
        angles = ((np.arange(x.shape[-2]) + offset)[:, None] * scale
                  / np.power(base, np.arange(0, width, 2) / width))
        a, b = np.split(x, 2, axis=-1)
        z = (a + 1j * b) * np.exp(1j * angles)
        return np.concatenate([z.real, z.imag], axis=-1).astype(x.dtype)

    def sdpa(q, k, v, *, scale, mask):
        assert mask == "causal"
        groups = q.shape[1] // k.shape[1]
        k = np.repeat(k, groups, axis=1)
        v = np.repeat(v, groups, axis=1)
        weights = matmul(q.astype(np.float32), k.swapaxes(-2, -1)) * scale
        weights[..., np.triu(np.ones(weights.shape[-2:], dtype=bool), 1)] = -np.inf
        weights = np.exp(weights - weights.max(-1, keepdims=True))
        return matmul(weights / weights.sum(-1, keepdims=True), v).astype(q.dtype)

    return SimpleNamespace(
        array=np.array, matmul=matmul, eval=lambda *args: None, float32=np.float32, float16=np.float16,
        abs=np.abs, where=np.where, round=np.round, max=np.max, any=np.any,
        sigmoid=lambda x: (1 / (1 + np.exp(-x.astype(np.float32)))).astype(x.dtype),
        quantized_matmul=qmm,
        fast=SimpleNamespace(rms_norm=rms, rope=rope, scaled_dot_product_attention=sdpa),
    )


def _fixture(root):
    """A two-layer GQA model with an intentionally useless base score head."""
    base, adapter = root / "base", root / "adapter"
    base.mkdir()
    adapter.mkdir()
    rng = np.random.default_rng(24)
    cfg = {
        "architectures": ["LlamaForSequenceClassification"], "hidden_act": "silu",
        "num_hidden_layers": 2, "hidden_size": 128, "intermediate_size": 256,
        "num_attention_heads": 2, "num_key_value_heads": 1, "rope_theta": 500000.0,
        "rms_norm_eps": 1e-5, "max_position_embeddings": 128, "bos_token_id": 1,
        "vocab_size": 5, "quantization_config": {
            "quant_method": "bitsandbytes", "load_in_8bit": True, "llm_int8_threshold": 6.0,
        },
    }
    peft = {"peft_type": "LORA", "task_type": "SEQ_CLS", "r": 4, "lora_alpha": 8,
            "target_modules": ["q_proj", "v_proj"]}
    (base / "config.json").write_text(json.dumps(cfg))
    (adapter / "adapter_config.json").write_text(json.dumps(peft))
    tokenizer = Tokenizer(models.WordLevel({"?": 0, "<bos>": 1, "paper": 2, "test": 3, "study": 4},
                                           unk_token="?"))
    tokenizer.pre_tokenizer = pre_tokenizers.WhitespaceSplit()
    tokenizer.save(str(base / "tokenizer.json"))
    tensors = {"model.embed_tokens.weight": rng.normal(0, .07, (5, 128)).astype(np.float16),
               "model.norm.weight": np.ones(128, np.float16),
               "score.weight": np.zeros((1, 128), np.float16)}
    deltas = {"base_model.model.score.weight": rng.normal(0, .04, (1, 128)).astype(np.float16)}
    for i in range(2):
        p = f"model.layers.{i}."
        for name in ("input_layernorm", "post_attention_layernorm"):
            tensors[p + name + ".weight"] = np.ones(128, np.float16)
        for project, rows, cols in (
            ("self_attn.q_proj", 128, 128), ("self_attn.k_proj", 64, 128),
            ("self_attn.v_proj", 64, 128), ("self_attn.o_proj", 128, 128),
            ("mlp.gate_proj", 256, 128), ("mlp.up_proj", 256, 128), ("mlp.down_proj", 128, 256),
        ):
            key = p + project
            tensors[key + ".weight"] = rng.integers(-127, 128, (rows, cols), dtype=np.int8)
            tensors[key + ".SCB"] = rng.uniform(.01, .04, rows).astype(np.float32)
            tensors[key + ".weight_format"] = np.array(0, dtype=np.uint8)
            if project in ("self_attn.q_proj", "self_attn.v_proj"):
                key = "base_model.model." + key
                deltas[key + ".lora_A.weight"] = rng.normal(0, .04, (4, cols)).astype(np.float32)
                deltas[key + ".lora_B.weight"] = rng.normal(0, .07, (rows, 4)).astype(np.float32)
    index = {k: f"part-{j % 2}.safetensors" for j, k in enumerate(tensors)}
    for shard in set(index.values()):
        save_file({k: v for k, v in tensors.items() if index[k] == shard}, str(base / shard))
    (base / "model.safetensors.index.json").write_text(json.dumps({"weight_map": index}))
    save_file(deltas, str(adapter / "adapter_model.safetensors"))
    return base, adapter


@unittest.skipIf(np is None, "requires numpy, tokenizers and safetensors")
class MetalTests(unittest.TestCase):
    def test_int8_affine_packing_is_rowwise(self):
        w = np.arange(-128, 128, dtype=np.int16).astype(np.int8).reshape(2, 128)
        scb = np.array([.125, .5], np.float32)
        packed, scales, biases = metal._pack(w, scb)
        self.assertEqual(packed.shape, (2, 32))
        self.assertEqual(packed.nbytes, w.nbytes)
        np.testing.assert_array_equal(packed.view(np.uint8), w.astype(np.int16) + 128)
        restored = packed.view(np.uint8).astype(np.float32) * scales.repeat(64, 1) + biases.repeat(64, 1)
        np.testing.assert_allclose(restored, w * (scb / 127)[:, None], rtol=.001)
        with self.assertRaises(ValueError):
            metal._pack(w, np.array([1, np.nan]))

    def test_outlier_columns_and_zero_rows(self):
        x = np.array([[7, 0, 0], [.123, .567, 1], [0, 0, 0]], np.float16)
        y = metal._int8_input(_cpu_ops(), x, 6.0)
        np.testing.assert_array_equal(x[:, 0], y[:, 0])
        self.assertAlmostEqual(y[1, 1].item(), round(x[1, 1].item() * 127) / 127, places=3)
        np.testing.assert_array_equal(x[2], y[2])

    def test_full_cpu_reference_and_prompt(self):
        with tempfile.TemporaryDirectory() as tmp:
            base, adapter = _fixture(Path(tmp))
            predict = metal._load(_cpu_ops(), base, adapter)
            score, raw = predict("test", "study paper")
            self.assertNotEqual(raw, 0)
            self.assertAlmostEqual(score, min(1, 1 / (1 + math.exp(-raw)) + .05), delta=.0001)
            self.assertEqual((score, raw), predict("test", "study paper"))
            self.assertNotEqual(raw, predict("study", "test test test")[1])
            with patch.object(metal, "_forward", return_value=12.) as forward:
                self.assertEqual(predict("test", "study paper"), (1., 12.))
                ids = forward.call_args.args[-1]
                self.assertNotIn(1, ids)
                self.assertEqual([t for t in ids if t > 1], [3, 4])
            with self.assertRaisesRegex(ValueError, "context window"):
                predict("test", "study " * 200)
            cfg = json.loads((adapter / "adapter_config.json").read_text())
            (adapter / "adapter_config.json").write_text(json.dumps(dict(cfg, lora_alpha=0)))
            without_lora = metal._load(_cpu_ops(), base, adapter)
            self.assertNotEqual(raw, without_lora("test", "study paper")[1])

    def test_mlx_matches_numpy(self):
        try:
            import mlx.core as mx
        except ImportError as exc:
            self.skipTest(f"MLX unavailable: {exc}")
        with tempfile.TemporaryDirectory() as tmp:
            base, adapter = _fixture(Path(tmp))
            reference = metal._load(_cpu_ops(), base, adapter)
            if mx.metal.is_available():
                actual = metal.load_predictor(base, adapter)
            else:
                mx.set_default_device(mx.cpu)
                actual = metal._load(mx, base, adapter)
            for title, abstract in (("test", "study paper"), ("study", "test test test")):
                np.testing.assert_allclose(actual(title, abstract), reference(title, abstract), atol=.01)


if __name__ == "__main__":
    unittest.main()
