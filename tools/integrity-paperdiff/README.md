# Optional paperdiff check

This adapter uses [paperdiff](https://github.com/majiayu000/paperdiff) to compare a PDF's text with one pasted YAML or JSON configuration. It is disabled by default. The reference installation uses Python 3.12 on macOS or Linux. After `npm ci` in the repository root, run `python3.12 scripts/setup-integrity-tools.py paperdiff`. The installer verifies the pinned source archive, installs the CLI in an isolated environment and runs synthetic matching and conflicting configurations. Only then does it append a missing `PAPER_WORKBENCH_PAPERDIFF_BIN` to the local `.env`. Existing settings take priority. Restart the server and run `python3.12 scripts/setup-integrity-tools.py --verify-only paperdiff` whenever you need to retest the installation. The [setup guide](../integrity-figures/README.md#reproduce-from-a-fresh-checkout) describes other groups and the dry run option.

For a manual setup, create a dedicated virtual environment outside the repository.

```sh
python3.12 -m venv "$HOME/.venvs/pw-paperdiff"
"$HOME/.venvs/pw-paperdiff/bin/python" -m pip install \
  "https://github.com/majiayu000/paperdiff/archive/ce7bbc8fbe13ebc10222f094575e8a1fcb407350.zip"
export PAPER_WORKBENCH_PAPERDIFF_BIN="$HOME/.venvs/pw-paperdiff/bin/paperdiff"
node --test tests/integrity-paperdiff.test.mjs
npm start
```

The environment variable must identify the installed executable by absolute path. You can also set it in your private workbench environment file. Restart the workbench after changing it. The adapter uses the sibling Python interpreter and calls the installed package's CLI entry point in isolated mode. Install only a trusted package version. A CLI failure does not establish that the paper and configuration match.

## What it compares

Supply a paper PDF and just the experiment settings. Omit credentials, storage locations and other private values. A minimal example is

```yaml
lr: 5e-7
batch_size: 64
```

The checked PDF, a synthetic directory containing only `config.yaml`, and tool reports live in a temporary directory removed after the check. The adapter binds the package's repository resolver to that directory, avoiding its default Git probe. The only command is `check`. No code from the inspected project runs. The adapter blocks network and subprocess requests via a Python audit hook, passes a minimal environment, and never enables an LLM or a reproduction run. These safeguards do not sandbox arbitrary untrusted Python installations.

The PDF is limited to 25 MiB and the configuration to 24,000 characters. Use plain mappings without YAML aliases, merges or explicit type tags. The process has a 20-second timeout, a 15-second CPU ceiling and a 2 MiB limit per report file. Only counts for matches, conflicts, ambiguous settings, and settings missing on either side are returned. No command output, file paths, or original report excerpts are sent to the browser.

Counts describe extracted mentions across the entire paper. A single setting can contribute many entries when different experiments or tables repeat it. Review the relevant experiment before interpreting a discrepancy. The checker uses only the supplied configuration. It cannot infer which version, defaults or command-line overrides a training run actually used. A discrepancy merits checking the experiment context. Zero matches and zero conflicts can indicate that the tool extracted no comparable settings.
