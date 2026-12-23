"""Offline detector subprocess. Configuration paths come only from the server."""
import base64
from contextlib import redirect_stdout
from io import BytesIO
from itertools import combinations_with_replacement
import json
from pathlib import Path
import sys


def community_forensics(images, weights):
    # Mirror OwensLab's 384px test preprocessing and binary classifier. Load
    # every parameter strictly from local safetensors, including the ViT backbone.
    import torch
    import timm
    from PIL import Image
    from safetensors.torch import load_file
    from torchvision import transforms

    torch.set_num_threads(2)
    model = timm.create_model(
        "vit_small_patch16_384.augreg_in21k_ft_in1k", pretrained=False, num_classes=1
    )
    state = load_file(weights, device="cpu")
    model.load_state_dict({k.removeprefix("vit."): v for k, v in state.items()}, strict=True)
    model.eval()
    preprocess = transforms.Compose([
        transforms.Resize(440), transforms.CenterCrop(384), transforms.ToTensor(),
        transforms.Normalize([0.485, 0.456, 0.406], [0.229, 0.224, 0.225]),
    ])
    scores = []
    with torch.inference_mode():
        for data in images:
            with Image.open(BytesIO(data), formats=["PNG"]) as image:
                if max(image.size) > 640 or min(image.size) < 1:
                    raise ValueError("Invalid dimensions")
                tensor = preprocess(image.convert("RGB")).unsqueeze(0)
                scores.append(torch.sigmoid(model(tensor)).item())
    return scores


def elies_keypoints(images, module_root, tempdir):
    # ELIES's keypoint module is a separate, user-installed project.
    sys.path.insert(0, str(Path(module_root).resolve() / "src"))
    from detector import KeypointCopyMoveDetector

    root = Path(tempdir)
    paths = []
    for idx, data in enumerate(images):
        path = root / f"{idx}.png"
        path.write_bytes(data)
        paths.append(str(path))
    matches = []
    skipped = []
    for i, j in combinations_with_replacement(range(len(paths)), 2):
        out = root / f"pair-{i}-{j}"
        out.mkdir()
        # Diagrams with very few keypoints cannot be checked. Keep other
        # comparisons and explicitly exclude skipped pairs from coverage.
        try:
            detector = KeypointCopyMoveDetector(output_dir=str(out), timeout=12)
            if i == j:
                result = detector.detect_single_image(paths[i])
            else:
                result = detector.detect_cross_image(paths[i], paths[j])
            if not result.get("success") or "found_forgery" not in result:
                sparse = result.get("error") == "Not enough keypoints"
                skipped.append([i, j, "sparse" if sparse else "failed"])
            elif result["found_forgery"]:
                matches.append([i, j])
        except Exception:
            skipped.append([i, j, "failed"])
    if skipped:
        return {"matches": matches, "skipped": skipped}
    return matches


if __name__ == "__main__":
    kind, source, work = sys.argv[1:]
    with redirect_stdout(sys.stderr):
        rows = json.loads(sys.stdin.buffer.read(24 * 1024 * 1024))
        if kind not in ("ai", "elies") or not 1 <= len(rows) <= (12 if kind == "ai" else 4):
            raise ValueError("Unexpected detector input")
        images = [base64.b64decode(row, validate=True) for row in rows]
        result = (community_forensics(images, source) if kind == "ai"
                  else elies_keypoints(images, source, work))
    print(json.dumps(result, allow_nan=False))
