# Local figure checks

Imported PDFs can be scanned with the standard Workbench installation. The default scan runs PDF.js in a disposable worker and compares rendered regions locally. It never sends papers or image bytes to a detector service. The optional detectors below run only when requested. Configure the ones you intend to use and restart Workbench after changing its environment.

## Reproduce from a fresh checkout

Use CPython 3.12 with `venv` and `pip` on macOS Apple Silicon or Linux x86-64. Run these commands in the repository root. The installer uses public sources and local CPU inference. It needs no cloud account.

```sh
npm ci
python3.12 scripts/setup-integrity-tools.py --dry-run figures
python3.12 scripts/setup-integrity-tools.py figures
npm run build
npm start
```

The figures option installs pinned versions of the classifier dependencies, OpenCV and ELIES under `.local-data/integrity-tools/`. It fetches the 87 MB model from Hugging Face and the ELIES files from GitHub over HTTPS and checks SHA-256 before use. PyTorch and its dependencies need additional disk space. The adapter uses OpenCV RootSIFT, which needs no VLFeat installation. The scripted setup runs a synthetic PDF through both detectors before appending missing paths to your Git-ignored `.env`. Existing values, including blank assignments, take priority. Check any warnings and restart a running workbench.

Omit `figures` from the install command to include mlscorecheck and paperdiff, or list groups individually as `metrics paperdiff figures`. Pass `--no-config` to leave `.env` untouched. To retest the generated installation without downloading anything, use `python3.12 scripts/setup-integrity-tools.py --verify-only figures`. This tests the generated paths directly. If your own settings point elsewhere, check them separately. Do not redistribute `.env`, virtual environments, weights or cached papers. Rerun the installer in each checkout. If the checkout moves, remove its old tool path assignments before reinstalling.

## Coverage and interpretation

- The default scan considers raster placements, saved figure crops and bounded vector forms on up to 40 pages. A vector form is eligible when it has at least four drawn paths and a nearby numbered figure caption below it. The scanner does not guess a region from text alone. Save a crop for a diagram the scanner misses. The limit is 24 informative regions, 40 reported pairs, 25 MiB per PDF and 24 seconds of worker time. Very small, flat, overlaid and unusually complex regions can be skipped. A page without suitable images has no evidence for this check.
- A location such as `p. 3 · #2` means candidate region 2 on PDF page 3. This number can differ from the printed figure number. Order within a page starts with saved crops and raster placements, followed by eligible forms labeled `vector`. Up to 24 previews prioritize raster images and saved crops. These labels refer to the same regions across the preview, classifier and keypoint checks.
- The comparison uses a 48 by 48 RGB thumbnail, a relative aspect tolerance, and a pixel difference bound relative to image variation. It tries the original orientation, both mirror axes and a half-turn. Whole-region reuse can be intentional. Shared plot backgrounds and repeated logos can be flagged. Different crops, recompression, annotations or a small copied patch can hide a match.
- Requests that opt into external packages pass only selected region PNGs, resized to at most 640 pixels on the long side, to a local Python process. ELIES writes input files in a temporary directory that Workbench removes after the process exits. Community Forensics has a 45-second limit and ELIES has 90 seconds. A separate server callback receives up to 24 local PNG previews. The detector report never contains PNGs.
- A model score measures classifier confidence for the rendered crop. Plots and scientific diagrams can differ greatly from the images the classifier was trained on. It cannot establish provenance, misconduct or the validity of a scientific conclusion. Check the original uncompressed figure, source code and data before making a judgment.

## Panel comparison

The built-in PDF worker checks for horizontal and vertical gutters and boundaries between adjacent textured images. It localizes up to 16 panels in each extracted region using a render of at most 1024 pixels per side. It assigns letters by position. Compare the outlines with the printed labels before citing a panel. Irregular layouts, inset panels, line art, different crops and weak boundaries may be missed.

The worker compares panels both within and across figures. It filters incompatible aspect ratios and insufficient texture, then compares normalized 32 × 32 grayscale samples of their interiors in four orientations. Promising pairs get a small alignment search, limited to 4,096 extra searches per paper. The viewer shows up to 40 candidates with correlation of at least 0.82. Inspect the highlighted regions and close-ups to rule out shared scales, controls and legends. These scores are screening signals. This step needs no Python installation or network service.

## Optional Community Forensics classifier

Use Python 3.10+ in a separate environment outside the checkout. Choose a compatible CPU build of PyTorch and torchvision for your system. The example versions ran successfully on macOS arm64 with Python 3.12.

```sh
python3 -m venv "$HOME/.venvs/paper-figures"
source "$HOME/.venvs/paper-figures/bin/activate"
python -m pip install torch==2.7.1 torchvision==0.22.1 timm==1.0.32 safetensors pillow huggingface_hub
python -c 'from huggingface_hub import hf_hub_download; print(hf_hub_download("OwensLab/commfor-model-384", "model.safetensors", revision="6076002bf0d9dd37537f965ee2f06f826c333b61"))'
```

Check the weights before using them. The pinned file is 87,262,324 bytes with SHA-256 `b89f36275f3bf5e2b040eee36597a8f19db051bff9a473a9cf7b2466284fb387`. Run `shasum -a 256 /absolute/path/to/model.safetensors` on macOS. Set these two variables on the Workbench server using the absolute Python executable inside that environment and the downloaded file path printed above.

```dotenv
PAPER_WORKBENCH_FORENSICS_PYTHON=/absolute/path/to/venv/bin/python
PAPER_WORKBENCH_COMMFOR_MODEL=/absolute/path/to/model.safetensors
```

The adapter uses the [384-pixel Community Forensics weights](https://huggingface.co/OwensLab/commfor-model-384) with [the authors' test pipeline](https://github.com/JeongsooP/Community-Forensics/blob/main/eval_using_huggingface.ipynb). It creates a ViT-S/16 with no pretrained downloads, strictly loads all local weights, resizes the short side to 440, takes a central 384-pixel crop, applies ImageNet normalization and returns a sigmoid score. Edge details can be lost. A maximum of 12 regions are scored per request. The status is `partial` if more regions were scanned.

## Optional ELIES keypoint checks

Install the [ELIES keypoint copy-move module](https://github.com/researchintegrity/copy-move-detection-keypoint) separately. Review its license and use a trusted checkout. Install its dependencies in the same Python environment. The module documents optional VLFeat support and platform-specific instructions. Workbench uses its default OpenCV RootSIFT detector.

```sh
git clone https://github.com/researchintegrity/copy-move-detection-keypoint.git "$HOME/copy-move-detection-keypoint"
git -C "$HOME/copy-move-detection-keypoint" checkout --detach 3ec64dc0bdeec0fe61c978cab0f48857bc5677da
python -m pip install -r "$HOME/copy-move-detection-keypoint/requirements.txt"
```

Set `PAPER_WORKBENCH_FORENSICS_PYTHON` as above and add the absolute path to the folder containing `src/detector.py`.

```dotenv
PAPER_WORKBENCH_ELIES_DIR=/absolute/path/to/copy-move-detection-keypoint
```

The adapter checks every extracted region internally and compares each distinct pair, up to 24 regions and 300 checks. For six regions, the denominator is six internal plus fifteen cross-region comparisons. The pinned module reuses OpenCV RootSIFT features, bounds self-match neighbors and uses ELIES’s FLANN mode across regions. This can produce different candidates from standalone defaults. A geometric assertion triggers a retry with the ELIES homography strategy. Repeated axes and common visual elements can trigger false positives.

The progress indicator tracks attempts. The final report counts distinct regions involved in completed checks and gives completed comparisons over all planned comparisons. Unusable features, failures and unattempted checks are separate. An interrupted run retains completed pairs. If no comparisons succeeded, `pairs` is null. Matching location labels indicate an internal candidate. Coverage is relative to extracted regions and does not guarantee that every figure was extracted.

## Tests

Run `node --test tests/integrity-figures.test.mjs tests/integrity-panels.test.mjs tests/integrity-coverage.test.mjs` in the project root. These offline tests exercise real PDF rendering and synthetic detector responses. With both detectors configured, run `PAPER_WORKBENCH_TEST_FORENSICS=1 node --test tests/integrity-figures.test.mjs` to exercise the installed model and ELIES on two matching regions and a diagram with few keypoints.
