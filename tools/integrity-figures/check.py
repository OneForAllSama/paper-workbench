"""Offline detector subprocess. Configuration paths come only from the server."""
import base64
from contextlib import redirect_stdout
from io import BytesIO
import json
from pathlib import Path
import sys
from tempfile import TemporaryDirectory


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


def comparison_order(n):
    # Cover both ends of the paper first. Each round compares all regions
    # with their partner at a given circular distance, exactly once per pair.
    order = [k // 2 if k % 2 == 0 else n - 1 - k // 2 for k in range(n)]
    for i in order:
        yield i, i
    for step in range(n // 2, 0, -1):
        for i in range(step if 2 * step == n else n):
            j = (i + step) % n
            yield min(i, j), max(i, j)


def batch_checker(detector, paths, root):
    """Use the ELIES numerical routines without writing diagnostic images."""
    import cv2
    from PIL import Image

    cv2.setNumThreads(2)
    config = detector.KeypointCopyMoveDetector(output_dir=str(root), timeout=12)
    features = {}

    def extract(i):
        path = paths[i]
        with Image.open(path, formats=["PNG"]) as image:
            width, height = image.size
        # ELIES doubles small images until the short edge reaches 300.
        # Guard against unbounded enlargement of very thin strips.
        scale = 1
        while min(width, height) * scale < 300:
            scale *= 2
        if max(width, height) > 640 or width * height * scale**2 > 3_000_000:
            raise ValueError("Oversized image")
        points, descriptors, flipped, flipped_descriptors = detector.extract_features(
            path, descriptor_type=config.descriptor_type, extract_flip=config.check_flip
        )
        return (height, width), points, descriptors, flipped, flipped_descriptors

    def verify(fn, *args, **kwargs):
        try:
            return fn(*args, **kwargs, alignment_strategy=config.alignment_strategy)
        except cv2.error as error:
            # MAGSAC can assert on a degenerate fundamental matrix, e.g.
            # many collinear chart points. Retry using ELIES's homography
            # strategy. Propagate a second failure as an unchecked pair.
            if error.code != cv2.Error.StsAssert:
                raise
            return fn(*args, **kwargs, alignment_strategy=detector.AlignmentStrategy.CV_RANSAC)

    def compare(i, j):
        if i == j:
            features[i] = extract(i)
        shape, points, descriptors, flipped, flipped_descriptors = features[i]
        if i == j:
            # Preserve ELIES's larger self-match budget for dense regions.
            # Only the 2,000-point cross-image features stay in the cache.
            if len(points) >= 2000:
                points, descriptors, _, _ = detector.extract_features(
                    paths[i], descriptor_type=config.descriptor_type,
                    extract_flip=False, kp_count=5000
                )
            # Self comparisons must suppress the nearest (identical) point.
            # Cap the neighbour list to avoid materializing millions of Python
            # DMatch objects for one dense region.
            if len(points) < config.min_keypoints:
                return "sparse"
            a, b = detector.match_keypoints(
                points, descriptors, points, descriptors, ignore_self_matches=True,
                matching_method=config.matching_method, k_rate=8 / len(points)
            )
            if len(a) < config.min_keypoints:
                return "clear"
            verified, _ = verify(
                detector.verify_geometric_consistency, points[a], points[b], min_keypoints=4
            )
            found = len(verified) >= config.min_keypoints
        else:
            other_shape, other, other_descriptors, _, _ = features[j]
            if min(len(points), len(other)) < config.min_keypoints:
                return "sparse"
            # ELIES's FLANN mode bounds the neighbour list for cross-image
            # comparisons. Seed per pair so scheduling does not affect results.
            cv2.setRNGSeed(0)
            result = verify(
                detector.match_and_verify, points, descriptors, other, other_descriptors,
                flip_keypoints1=flipped, flip_descriptors1=flipped_descriptors,
                image1_shape=shape, image2_shape=other_shape,
                matching_method=detector.MatchingMethod.FLANN,
                min_keypoints=config.min_keypoints, min_area=config.min_area,
                check_flip=config.check_flip
            )
            found = result["is_match"]
        return "match" if found else "clear"

    return compare


def elies_keypoints(images, module_root, tempdir, stream):
    # ELIES's keypoint module is a separate, user-installed project.
    sys.path.insert(0, str(Path(module_root).resolve() / "src"))
    import detector

    root = Path(tempdir)
    paths = []
    for idx, data in enumerate(images):
        path = root / f"{idx}.png"
        path.write_bytes(data)
        paths.append(str(path))

    # Other releases may expose only the high-level detector.
    def compare(i, j):
        with TemporaryDirectory(dir=root) as out:
            model = detector.KeypointCopyMoveDetector(output_dir=out, timeout=12)
            if i == j:
                result = model.detect_single_image(paths[i])
            else:
                result = model.detect_cross_image(paths[i], paths[j])
            if not result.get("success") or "found_forgery" not in result:
                return "sparse" if result.get("error") == "Not enough keypoints" else "failed"
            return "match" if result["found_forgery"] else "clear"

    if all(hasattr(detector, name) for name in (
            "extract_features", "match_keypoints", "verify_geometric_consistency",
            "match_and_verify", "MatchingMethod")):
        compare = batch_checker(detector, paths, root)

    matches = []
    skipped = []
    for i, j in comparison_order(len(paths)):
        try:
            status = compare(i, j)
        except Exception:
            status = "failed"
        if status == "match":
            matches.append([i, j])
        elif status != "clear":
            skipped.append([i, j, status])
        # Commit each result before starting the next comparison. Diagnostics
        # and image paths from third-party modules never enter this stream.
        print(json.dumps({"pair": [i, j, status]}), file=stream, flush=True)
    return {"matches": sorted(matches), "skipped": sorted(skipped)}


if __name__ == "__main__":
    kind, source, work = sys.argv[1:]
    stream = sys.stdout
    with redirect_stdout(sys.stderr):
        limit = {"ai": 12, "elies": 24}[kind]
        # At most 640 × 640 RGBA bytes per image, plus PNG/base64 overhead.
        rows = json.loads(sys.stdin.buffer.read(limit * 2300 * 1024))
        if not isinstance(rows, list) or not 1 <= len(rows) <= limit:
            raise ValueError("Unexpected detector input")
        images = [base64.b64decode(row, validate=True) for row in rows]
        del rows
        result = (community_forensics(images, source) if kind == "ai"
                  else elies_keypoints(images, source, work, stream))
    print(json.dumps(result, allow_nan=False))
