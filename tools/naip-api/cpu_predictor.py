"""CPU inference for the pinned Llama NAIP v1 INT8 + LoRA release.

Uses PyTorch SDPA and explicit bitsandbytes row scales. Quantized activations
are simulated in float32 (including outlier columns). Results may differ
slightly from the original CUDA kernels. Needs ~33 GiB plus scratch space.
"""
import json
import math
from pathlib import Path


def prompt(title, abstract):
    return (f"Given a certain paper, Title: {title}\n Abstract: {abstract}. "
            "\n Predict its normalized academic impact (between 0 and 1):")


def load_predictor(base_dir, adapter_dir, threads=12):
    import torch
    import torch.nn.functional as F
    from safetensors import safe_open
    from safetensors.torch import load_file
    from tokenizers import Tokenizer

    torch.set_num_threads(max(1, min(threads, 32)))
    base, adapter = Path(base_dir), Path(adapter_dir)
    cfg = json.loads((base / "config.json").read_text())
    peft = json.loads((adapter / "adapter_config.json").read_text())
    if (cfg['model_type'] != 'llama' or cfg.get('rope_scaling') or
            cfg['quantization_config']['quant_method'] != 'bitsandbytes' or
            not cfg['quantization_config']['load_in_8bit'] or
            peft['base_model_name_or_path'] != 'ssocean/NAIP' or
            set(peft['target_modules']) != {'q_proj', 'v_proj'} or peft['peft_type'] != 'LORA'):
        raise ValueError('Unsupported NAIP checkpoint')
    n_heads, kv_heads = cfg['num_attention_heads'], cfg['num_key_value_heads']
    head = cfg['hidden_size'] // n_heads
    eps = cfg['rms_norm_eps']
    threshold = cfg['quantization_config']['llm_int8_threshold']
    scale = peft['lora_alpha'] / peft['r']
    tokenizer = Tokenizer.from_file(str(base / 'tokenizer.json'))
    tokenizer.no_truncation()
    tokenizer.no_padding()
    params, lora = {}, {}
    for shard in sorted(base.glob('model-*-of-*.safetensors')):
        with safe_open(shard, framework='pt', device='cpu') as f:
            keys = set(f.keys())
            for name in keys:
                if not name.startswith('model.') or not name.endswith('.weight'):
                    continue
                k = name[:-7]
                value = f.get_tensor(name)
                if value.dtype == torch.int8:
                    # SCB represents the per-row absolute maximum before quantization.
                    value = value.float().mul_(f.get_tensor(k+'.SCB').float()[:, None] / 127.0)
                params[k] = value.float() if k != 'model.embed_tokens' else value
    adapters = load_file(str(adapter / 'adapter_model.safetensors'), device='cpu')
    classifier = adapters['base_model.model.score.weight'].float()
    for i in range(cfg['num_hidden_layers']):
        for name in peft['target_modules']:
            k = f'model.layers.{i}.self_attn.{name}'
            lora[k] = tuple(adapters['base_model.model.'+k+'.lora_'+side+'.weight'].float() for side in 'AB')
    inv_freq = 1.0 / (cfg['rope_theta'] ** (torch.arange(0, head, 2).float() / head))

    def quant(x):
        keep = (x.abs().amax(dim=0) >= threshold) if threshold else None
        low = x.masked_fill(keep, 0.) if keep is not None else x
        step = low.abs().amax(dim=-1, keepdim=True).clamp_min(1e-12) / 127.
        low = torch.round(low / step) * step
        return torch.where(keep, x, low) if keep is not None else low

    def linear(x, k, low=None):
        y = F.linear(quant(x) if low is None else low, params[k])
        if k in lora:
            a, b = lora[k]
            y.add_(F.linear(F.linear(x, a), b), alpha=scale)
        return y

    @torch.inference_mode()
    def predict(title, abstract):
        ids = tokenizer.encode(prompt(title, abstract)).ids
        # The released PreTrainedTokenizerFast does not prepend a BOS token.
        n = len(ids)
        if n > cfg['max_position_embeddings']:
            raise ValueError('Context too long')
        x = F.embedding(torch.tensor(ids), params['model.embed_tokens']).float()
        radians = torch.outer(torch.arange(n).float(), inv_freq)
        c, s = radians.cos(), radians.sin()

        def rope(t):
            a, b = t.chunk(2, -1)
            return torch.cat((a*c-b*s, b*c+a*s), -1)

        for i in range(cfg['num_hidden_layers']):
            layer = f'model.layers.{i}.'
            r = F.rms_norm(x, (x.shape[-1],), params[layer+'input_layernorm'], eps)
            low = quant(r)
            att = layer+'self_attn.'
            q, k, v = [linear(r, att+name+'_proj', low).reshape(n, -1, head).transpose(0, 1)
                       for name in ('q', 'k', 'v')]
            q, k = rope(q), rope(k)
            groups = n_heads // kv_heads
            y = F.scaled_dot_product_attention(q.unsqueeze(0), k.repeat_interleave(groups, 0).unsqueeze(0),
                                              v.repeat_interleave(groups, 0).unsqueeze(0), is_causal=True)
            x = x + linear(y.squeeze(0).transpose(0, 1).reshape(n, -1), att+'o_proj')
            r = F.rms_norm(x, (x.shape[-1],), params[layer+'post_attention_layernorm'], eps)
            low = quant(r)
            mlp = layer+'mlp.'
            y = F.silu(linear(r, mlp+'gate_proj', low)) * linear(r, mlp+'up_proj', low)
            x = x + linear(y, mlp+'down_proj')
        z = F.rms_norm(x[-1], (x.shape[-1],), params['model.norm'], eps)
        raw = F.linear(z, classifier).item()
        if not math.isfinite(raw):
            raise ValueError('Invalid logit')
        e = math.exp(-abs(raw))
        p = (1 if raw >= 0 else e) / (1 + e)
        return round(min(1., p + .05), 4), round(raw, 4)

    return predict
