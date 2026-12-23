# Optional experiment checks

Basic text scanning works without Python or network access. A reported Precision, Recall and F1 triplet is compared with the harmonic mean, allowing for each printed value's rounding interval. The check is meaningful only for the same test set and positive class. Marked averages and mixed scales are skipped. A second local check compares explicitly reported training parameters with pasted static configuration values. It skips ambiguous values and never runs the configuration. Verify each match against the original paper.

## Reproduce the checks from a downloaded checkout

Install Node.js 22.13+ and npm. Run all commands from the directory containing `package.json`. A source ZIP works without Git. Start with `npm ci` and `npm run integrity:check`. The check starts a disposable workbench with its own SQLite database on an available loopback port. It exercises PDF parsing, training configuration comparison, F1 recalculation and a PNG preview without contacting an external provider. Run `npm run build` and `npm start` to open the UI. The default address is [localhost](http://127.0.0.1:4318/en/).

The Python tools are optional. Use CPython 3.12 with venv and pip on macOS or Linux. The setup downloads third-party packages, model weights and code, creates separate environments inside the ignored `.local-data/integrity-tools` directory and tests the selected groups with synthetic inputs. Windows users can run the project inside WSL2. A clean setup needs internet access to the sources listed by the plan.

```sh
python3.12 scripts/setup-integrity-tools.py --dry-run
python3.12 scripts/setup-integrity-tools.py
python3.12 scripts/setup-integrity-tools.py --verify-only
```

Supply `metrics`, `paperdiff`, or `figures` as positional arguments to restrict the selection. Use `--no-config` to skip writing settings. Keep the generated absolute paths private and regenerate them on each machine. If you move the checkout, remove only the old tool entries from your local `.env` before reinstalling. Custom settings are preserved. See the [paperdiff](../integrity-paperdiff/README.md) and [figure](../integrity-figures/README.md) guides for manual alternatives.

## mlscorecheck

To test a **single non-aggregated binary** experiment using the [mlscorecheck API](https://mlscorecheck.readthedocs.io/en/stable/01c_consistency_checking.html), create an isolated Python environment. For example on macOS or Linux with Python 3.11, run the following from the project root.

```sh
python3 -m venv .local-data/metrics-venv
.local-data/metrics-venv/bin/python -m pip install --only-binary=:all: 'numpy<2' 'mlscorecheck==1.0.3'
export PAPER_WORKBENCH_MLSCORECHECK_PYTHON="$PWD/.local-data/metrics-venv/bin/python"
node --test tests/integrity-text.test.mjs
npm start
```

Set the variable to the absolute executable path in the server environment for later launches. A check takes six explicit inputs. Enter positive and negative sample counts, accuracy, sensitivity and specificity as fractions, and an absolute tolerance such as 0.005 for scores rounded to two decimal places. Example with 100 positives and 100 negatives, sensitivity 0.8 and specificity 0.9, gives accuracy 0.85. Reporting 0.90 would warrant reviewing the source.

The bridge accepts at most a million examples and limits the estimated number of candidate confusion matrices to a million. It waits up to 20 seconds for one job at a time. A timeout, missing dependency or unsupported input yields no verdict. This check does not test whether an experiment was actually performed.

## Metacheck

Metacheck looks for statistical reporting and ethics statements. It does not check training YAML or classify figures. The workbench sends a PDF to this optional service only when the reviewer selects it.

### Local installation

The [Compose profile](compose.yaml) pins multi-platform images for [Metacheck](https://github.com/scienceverse/metacheck_platform_docker), GROBID and Nginx by digest. Use Docker Desktop or a local Linux Docker engine with modern Compose v2 or newer and a local Unix socket or Windows named pipe. Allow room for the images and memory for GROBID (configured limit 6 GiB) plus Metacheck. No account on a research cluster is needed.

```sh
npm run metacheck:up
npm run metacheck:check
```

The pinned API image omits two R helpers. Compose mounts a read-only input adapter that accepts PDF bytes and rejects remote URLs, and copies the bundled app's worker helper into the API directory when needed. The image still performs the statistical checks.

The first command pulls the three images separately with retries, starts the stack, waits for readiness and sends a synthetic PDF through a temporary workbench. It requires at least one module summary before adding the loopback URL to the ignored `.env`. The check command repeats the integration test without starting containers or modifying configuration. After starting or restarting Workbench, choose Integrity check → Optional local tools → Metacheck and run the full PDF check. A count of returned module summaries does not imply a clean report.

- If port 3838 is busy, use `npm run metacheck:up -- --port 3840` on first setup. The workbench HTTP port is independent.
- To manage your own configuration, add `-- --no-config` and set `PAPER_WORKBENCH_METACHECK_URL=http://127.0.0.1:3838/api/check` in the server environment. The installer will not replace a custom URL. Use the same port when stopping a manually configured stack.
- For an already running workbench, use `node --env-file-if-exists=.env tools/integrity-experiment/metacheck-smoke.mjs --workbench 4318` with its actual HTTP port. Only synthetic data is sent.
- If a registry times out, retry the up command. If a health check fails, inspect `docker compose -p paper-workbench-metacheck-3838 -f tools/integrity-experiment/compose.yaml ps` with the chosen port in the project name. The base checks remain available without this service.
- Run `npm run metacheck:down` to stop and remove the managed containers. Until explicitly stopped, they restart with Docker. The URL may remain configured. The UI probes health on each connection and keeps the option disabled while the converter is unavailable.

### Where the PDF goes

The default upstream installation can send a PDF to another server. The provided profile instead keeps GROBID and Metacheck on an internal Docker network. A gateway binds only to `127.0.0.1:3838` and exposes only the health and PDF check routes. The profile disables the backup converter and code execution and mounts no paper folders. Metacheck can retain temporary input and reports inside its container. The upstream service documents a one-hour retention period.

For an existing trusted local [API](https://github.com/scienceverse/surf-research-cloud#the-web-interface-a-report-from-any-programming-language), configure its loopback `/api/check` URL. Verify its privacy and retention settings independently. The workbench preflight requires no active bibr service, `status=ok`, `local=true`, `grobid=local`, `convert_backup=none` and a server that is not draining. It disables code execution, Crossref enrichment and full report export. It requests only the marginal, statistical reporting, effect size and ethics modules and keeps their summaries. Unsupported checks and module failures cannot establish that the paper passed.
