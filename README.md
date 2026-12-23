# Paper Workbench

**English** | [简体中文](README.zh-CN.md)

Read papers with AI using your own models, or connect your existing agent subscription through a skill.

Paper Workbench brings paper reading, questions, and notes into one local workspace. Connect your own model API, or use the project skill in a Codex / Claude session through your existing subscription to generate readings, ask follow-up questions, and save results back into the reader. A continuously scrolling PDF, source-linked answers, and a personal library help you check evidence and keep what you learn.

[Quick start](#quick-start) · [AI setup](#choose-how-to-use-ai) · [Reading and notes](#reading-and-notes) · [Privacy](#your-data-and-privacy) · [Development](#development)

![Read an overview alongside a source-linked conversation](docs/assets/reading-demo.png)

*An isolated, prewritten sample: fictional paper and illustrative data, no model calls or personal library contents.* [Watch the short tour](docs/assets/reading-tour.webm) · [PDF and source highlight](docs/assets/evidence-demo.png) · [Notes](docs/assets/notes-demo.png) · [Mobile](docs/assets/mobile-demo.png)

## What you can do

| Task | In the workspace |
| --- | --- |
| Build a reading list | Import URLs or PDFs; organize papers with nested folders, labels, favorites, and reading status. |
| Understand a paper | Generate quick, deep, or critical readings with a custom focus; keep multiple versions and Chinese/English translations. |
| Check the evidence | Follow citations back to the PDF; inspect original figures, tables, and page images. |
| Ask follow-up questions | Use a streaming assistant that can retrieve paper content, inspect images with a vision model, and optionally search the web. |
| Keep what you learn | Highlight, underline, take notes, revisit translations, and export notes or annotated PDFs. |
| Use your own models | Save multiple API connections and model lists, configure supported reasoning levels, and inspect API token usage. |

**Status:** actively developed for local, single-user use. Guided setup, a zero-key sample and portable backups are available. See the [publication review](docs/publication-review-2026-11-07.md) for validation results and known limits.

## Quick start

You need **Node.js 22.13 or newer**, npm, and Git.

```sh
git clone https://github.com/SitaoXie/paper-workbench.git
cd paper-workbench
npm ci
npm run build
npm start
```


Open **[http://127.0.0.1:4318](http://127.0.0.1:4318)**. No model key is needed to import and read papers or take notes. For AI features, choose one of the two workflows below.

### Try it without an API key

Choose **Guide → Explore the sample**, or open the [local reading lab](http://127.0.0.1:4318/en/?demo=1&paper=demo-evidence-paper) after starting the app. It includes a three-page PDF, quick and deep readings in English and Chinese, a prewritten conversation, and a source-linked note. Switch reading versions, follow a citation into the highlighted PDF passage, and inspect the chart.

The sample is read-only, makes no model or web requests, and does not import anything into your personal library. Choose **Back to my library** when you are ready to use your own papers. The guide can be dismissed and reopened at any time.

### Start and restart on macOS

After cloning, double-click **启动文库.command** to start the library, or **重启文库.command** to rebuild changed frontend files and restart it. Node.js must already be installed. The scripts install missing dependencies, open the library, and keep the service running after the Terminal window closes.

The same controls are available from a terminal:

```sh
npm run service:start
npm run service:status
npm run service:restart
npm run service:stop
```

Wait for active model requests to finish before restarting. Logs and process records are stored in the ignored `.local-data/` directory.

## Keep a copy of your work

Open **Backup** in the sidebar to download a `.paperwork` archive containing papers, PDFs, readings, notes, folders, and conversations. Restore previews its contents before asking for confirmation and adds copies without replacing your current library. Model connections, keys and API usage are excluded; notes and conversations remain private content.

See [backup, upgrade and rollback instructions](docs/UPGRADING.md) for archive limits and a full offline backup that also preserves local configuration.

## Your first paper

1. **Import a paper.** Paste a public webpage, arXiv link, or direct PDF URL, or upload a local PDF.
2. **Choose a reading style.** Use Quick for the main ideas, Deep for methods and evidence, or Critical for assumptions and limitations. Add a focus such as “Explain the ablations and what I need to reproduce them.”
3. **Check the original.** Switch between the overview and PDF. Follow source links and inspect figures rather than relying on the generated reading alone.
4. **Ask and annotate.** Select a passage to translate or explain it in place, open a question session, or save a note.
5. **Organize it.** Add the paper to a folder, label it, and set its reading status.

If a PDF is missing its authors, affiliations, or original abstract, use **Extract paper metadata** in the library. Choose a model, review the proposed fields, then apply them. Existing readings and notes are preserved, and the change can be undone.

### Score and filter papers in Discover

Choose a scoring method below the search field. **Auto-score** is off by default. Your browser remembers your choice. With auto-scoring enabled for All sources or arXiv, the workbench shows results first and scores eligible public arXiv records one at a time. Higher scores appear first, with the raw score breaking ties and unscored papers last. Switch back to search order, set a minimum score, or show only the top 3, 5 or 10 papers. Changing a filter or sort order makes no model calls.

- The [NAIP Space](https://huggingface.co/spaces/ssocean/Newborn_Article_Impact_Predict) offers v2.1 quality predictions by default and v1 academic impact estimates. Self-hosted deployments use v1. Each version has a separate cache and ranking. Scores range from 0 to 1 and cannot establish novelty or correctness.
- **Local rules** counts mentions of methods, evaluation, comparisons, quantitative results and limitations or ablations in the title and abstract. This runs in the browser and reports a count out of five. It does not estimate impact. On rate limits the queue pauses and keeps completed results. Retry the remaining papers later or choose local rules explicitly.
- Use an English title of at least three words and the original abstract of at least 50 words for NAIP. For a PDF with a missing abstract, review **Extract paper metadata** first. If an arXiv refresh fails, the workbench can show recent cached results for the exact query with a warning, for up to 24 hours.

**Observed citation impact** — Online searches with automatic NAIP scoring also send the search phrase and public arXiv IDs to OpenAlex. Local-only results stay local. Disable auto-scoring or select local rules to stop automatic citation requests. Switch between predicted scores, observed estimates, citation counts and search order. The cutoff follows the selected metric. Open **How it works** for the indexed publication date, peer count, mean and source record.

This approximation of [NAIP v1’s same-period metric](https://arxiv.org/abs/2408.03934) uses the search phrase as a shared topic. Each target is compared with 20–1,000 other works published within six months on either side of its indexed date, ending at the observation date for recent papers. The estimate is `1 − exp(−citations / peer mean)` using cumulative counts. A database may merge preprints with published versions. A zero count is valid. Unknown counts, invalid dates, inadequate samples, zero means or interrupted peer retrieval leave the estimate blank. Topic choice and index coverage affect the result.

Optionally set `PAPER_WORKBENCH_OPENALEX_API_KEY` or select Semantic Scholar with `PAPER_WORKBENCH_S2_API_KEY`. The latter takes precedence. Each snapshot uses one provider. Complete snapshots are fresh for 24 hours. Refreshing citations leaves the predictions untouched. A cached link performs no external requests.

**Privacy** — The public Hugging Face Space logs inputs. Automatic model calls use only titles and abstracts returned by arXiv. PDFs, notes and local edits stay local. For local-only records, choose **Score local results** and check the visible titles and destination before confirming. Exclude unpublished work. The local service caches up to 3,000 successful public scores by model version, endpoint and content. Up to 100 arXiv result sets can be reused for up to 24 hours. The search, prediction and citation caches omit literal queries and stay out of library backups. In the library or saved papers, use **Predict impact**, review your selection and choose **Send and predict** to save v1 estimates locally. Changing a title or abstract invalidates the saved score. To use your own Hugging Face token, set `PAPER_WORKBENCH_NAIP_TOKEN` in the local `.env` and restart the server.

**Verify the public API** — On macOS, run `./scripts/verify-impact.command` after installing dependencies. A hidden prompt accepts an optional [Hugging Face token](https://huggingface.co/settings/tokens). Press Return to use the existing configuration or try anonymously. The script scores a synthetic example and restarts the workbench only after a valid response. A token entered at the prompt lasts for this check and the service it starts. No model weights are downloaded. Queue acceptance does not guarantee inference. Failed papers stay unscored and completed results are preserved.

**Self-hosting** — To keep papers within your own infrastructure or handle public Space outages, [run the optional NAIP v1 service](tools/naip-api/README.md) on a CUDA host or a CPU host with enough memory. Set `PAPER_WORKBENCH_NAIP_API_URL` in the workbench’s `.env` and restart. The review dialog displays the destination. The workbench uses that service exclusively. Changing the endpoint requires fresh review and scoring.

### Integrity checks

**Try it from a fresh download** · From the extracted project directory, use Node.js 22.13 or newer and npm. No model, Docker engine, API key, existing library or special compute account is required for this check.

```sh
npm ci
npm run integrity:check
npm run build
npm start
```

The check submits a generated one-page PDF to a temporary loopback workbench, detects two deliberate discrepancies (batch 32 vs 16 and F1 84.71% vs 92%), retrieves a PNG preview and removes the temporary library. Open [Discover](http://127.0.0.1:4318/en/) and choose Integrity check to try your own PDF.

If you want local statistics and ethics checks, start Docker with Compose v2 and run `npm run metacheck:up` before `npm start`. For the optional Python tools on macOS or Linux, use `python3.12 scripts/setup-integrity-tools.py`. Both installers test their integrations before adding missing settings to your private `.env`. Restart the workbench after setup. See [setup and verification](tools/integrity-experiment/README.md) for dependencies, ports and troubleshooting.

Open **Integrity check** on Discover, a search card, in the library or on a paper summary. Check a DOI or arXiv ID, paste text, or work with an imported paper. Choose **Check records** for a batch or enable session-only automatic checks of public search results. Filter by review status before applying the existing impact sort and result limit. Checks leave impact predictions unchanged.

The records view distinguishes unmatched publications, lookup failures and notices. Crossref and RefIntegrity receive public titles or identifiers only. Local identifiers require an explicit lookup. Text checks find seven types of reproducibility evidence, compare eligible F1 triplets with precision and recall, and compare matching static settings with pasted configuration. Choose **Check full text and figures** to read the library PDF first or retrieve the public arXiv version. Check download progress and open reproducibility and experiment evidence while image analysis runs. A slow download can be replaced with a separate one-time PDF check. Eligible checks also include explicit score gains and accuracy means defined by a table caption. Installed mlscorecheck runs automatically for a single clearly identified binary test set with both class counts, accuracy, sensitivity and specificity. The checks do not execute the study code or reproduce the experiments. Basic region matching runs locally. The JSON export can include source passages. Keep private reports private.

Choose a PDF for a one-time local analysis without importing it. Versioned public arXiv downloads have a 24-hour on-device cache with a 128 MiB budget. The cache excludes uploads and saved library PDFs. When installed, Community Forensics and ELIES run locally by default. Turn them off in Optional local tools if needed. Pasting a configuration enables the installed paperdiff comparison by default.

The image report separates region coverage from completed comparisons. ELIES checks each extracted region and every pair, up to 24 regions on the first 40 pages. Community Forensics scores up to 12. The built-in panel viewer automatically splits textured figures, highlights similar panels across figures and offers side-by-side close-ups. Letters follow detected positions and may differ from printed labels. Inspect the originals before drawing conclusions.

For official image checks, select one preview and choose the provider. The explicit send action shares only the displayed PNG crop. [OpenAI](https://developers.openai.com/api/docs/guides/content-provenance) checks for supported OpenAI signals. [Google Verify AI](https://docs.cloud.google.com/gemini/platform/models/safety/verify-ai) reports AI likelihood and C2PA information for authorized Google Cloud projects. Configure PAPER_WORKBENCH_OPENAI_VERIFY_KEY or GOOGLE_CLOUD_PROJECT and GOOGLE_OAUTH_ACCESS_TOKEN in the local .env, then restart. Renew short-lived tokens as needed. Without API access, save the selected image and open [OpenAI Verify](https://openai.com/verify/) or [Google SynthID Detector](https://synthid.com/) for a manual check. Rendering and cropping remove original file metadata and can affect watermarks. A negative result does not establish human authorship.

Coverage measures available evidence. Verify the source version, averaging method and context of any flagged notice or image. Model confidence and similar regions cannot establish misconduct.

Optional local integrations have separate setup guides for [mlscorecheck and Metacheck](tools/integrity-experiment/README.md), [paperdiff](tools/integrity-paperdiff/README.md) and [Community Forensics and ELIES](tools/integrity-figures/README.md). See [API limits and data flows](docs/API.md#integrity-checks).

## Choose how to use AI

| | Model API | Codex / Claude session |
| --- | --- | --- |
| Setup | Save an endpoint, key, and model IDs in **Models & API**. | Open this checkout in your already signed-in agent. |
| How it works | The local server calls your configured provider. | Copy a task from the app, run it in your agent session, then refresh the saved result. |
| Usage | Provider calls appear in **API usage**. | Your agent’s plan and limits apply; these imports are not counted as workbench API calls. |
| Best fit | Questions and generation directly inside the reader. | Reading and writing through an existing agent subscription. |

### Connect a model API

Open **Models & API**, add a connection, and enter its base URL, key, and model IDs. One connection can hold several models; you can also save multiple connections. Test the connection before generating a reading. Testing makes a small, explicitly requested model call; the result distinguishes key/access errors, incorrect endpoints, rate limits, timeouts, and protocol issues, with suggested next steps. A successful text probe does not establish image or tool-call support.

The app supports **OpenAI-compatible Chat Completions** and **Anthropic Messages**. Other services need to expose one of these protocols. Agent questions also require native tool calling. Configure image-input capability explicitly for vision models; a model name alone does not establish support.

For supported models, configure reasoning levels or switch among configured reasoning variants. The UI only exposes declared controls; it does not make unsupported API parameters work. Selectable answer styles include balanced, concise, detailed, and teaching. Built-in prompts are read-only, and you can add your own styles.

Configuration is saved on the local server and survives restarts. Assistant model, style, PDF-input mode, and web-search preferences also persist. Removing a connection or model disables it so it can be restored later. UI edits update the local store, **not `.env`**.

### Use an existing Codex / Claude session

The repository includes a [portable skill](skills/paper-workbench/SKILL.md). It lets an agent read imported source material and save readings, translations, figures, and answers into the local app. It does not access your subscription credentials or turn them into an API key.

Start the app, import a paper, and use **Codex / Claude** to copy a task. Paste it into your agent session. You can also ask the agent directly:

> Read skills/paper-workbench/SKILL.md. Use this session to create an English deep reading for paper ID <paper-id>. Inspect the source and relevant figures, cite the evidence, and save the result to Paper Workbench. Do not call the workbench’s model provider.

Replace `<paper-id>` with the ID shown by the app or CLI. Refresh the reader after the agent saves its result.

The optional Supervisor-Skills / ARS-Codex selector adds instructions to the copied agent task. It **does not affect direct API generation**, install those skills, or include them in this repository. They must be available separately and have their own licensing terms. See the [external-skill guide](skills/paper-workbench/references/external-skills.md).

Both workflows use the project’s [reading contract](skills/paper-workbench/references/reading-contract.md). Deep and critical API readings include researcher, reviewer, and editor stages; these roles may share one model, so agreement is not independent verification.

## Reading and notes

### Overviews and figures

Keep multiple reading versions, choose a custom focus, and switch between Chinese and English. The first translation of a saved version can call a model; later visits reuse that saved translation. The original remains available. Illustrated articles and interactive readings can be exported as standalone HTML. Converting an existing reading to an interactive version also uses a model and has a confirmation step.

Overview generation offers two inputs:

- **Text layer + paper figures:** extracted text with images labeled by PDF page and saved Figure/Table number. An uncropped entry may use its whole source page, explicitly labeled as such.
- **Every page as an image:** page screenshots for a vision-capable model.

Images are sent together by default. **Images per batch = 0** means no batching; choose a positive value if your provider needs smaller requests. A text-only writer can use a separately configured visual reader, or fall back to extracted text when no visual reader is available. Saved versions record their actual source coverage.

### PDF and notebook

Read pages continuously, search the text layer, use the outline, and return to your previous reading position after a source jump. The PDF follows the light/dark theme; choose original colors when checking a chart’s colors.

Select text to highlight, underline, annotate, translate, or explain it. Completed PDF translations and explanations leave clickable markers and are saved to the notebook. You can hide a marker without deleting its note. Notes support tags, search, Markdown preview, source jumps, undo, and Markdown/JSON or annotated-PDF export. Basic mouse/stylus ink is available; pressure sensitivity and palm rejection have not been device-tested.

### The research assistant

Answers stream into the side panel. Provider-returned thinking text, when available, expands during generation and folds afterward; it can be reopened. Hidden or encrypted reasoning is not reconstructed.

The assistant can read complete extracted pages and continue a tool loop with the returned results. Vision-capable models can also request a whole PDF page, a saved figure/table, or a closer crop. For paper questions, PDFs of up to 15 pages supply their available text in order, or page images in image mode. Longer papers begin with a brief and are read on demand. Tool rounds, transport size, and time limits still apply; see [API details](docs/API.md#question-agent).

Use citations to inspect the source. Missing text, scanned pages, ambiguous matches, and model mistakes can prevent exact passage highlighting. Page-only citations are appropriate for some visual evidence and page-wide summaries; they are not proof that a specific passage was verified.

**Suggested questions** is optional and off by default. Enable it with a dedicated model in settings. It can generate questions when you open a paper assistant; selecting a suggestion fills the composer without sending it. Cached suggestions are reused, and new generation counts toward API usage.

## Enable web search

Turn on **Web** in the assistant to allow external searches and webpage reads. This preference is saved. New workspaces start with it off.

For authenticated search, copy `.env.example` to `.env` if you do not already have that file, then set:

```dotenv
TAVILY_API_KEY=your-search-key
PAPER_WORKBENCH_SEARCH_PROVIDER=tavily
```

Restart the service after editing `.env`. Without a search key, the default DuckDuckGo HTML adapter may be unavailable or require verification. Search failures remain visible; they are not treated as “no results.”

Web search sends search terms to the search provider, and webpage reads contact external sites. Search credits are separate from model token usage.

## Your data and privacy

This is a **local, single-user app**, bound to `127.0.0.1` by default. It has no multi-user authentication layer. Do not expose it directly to the internet.

| Data | Where it lives |
| --- | --- |
| Papers, PDFs, readings, notes, conversations | `.local-data/` by default, or your configured `DATA_DIR`. |
| Model connections and API keys | The local settings store; keys have restricted filesystem permissions but are **not encrypted at rest**. |
| Server and search configuration | Your optional `.env`; see [.env.example](.env.example). |
| API usage | Local counts for workbench requests, without prompts, answers, keys, or endpoint URLs in the usage records. |

`.env` and `.local-data/` are excluded from Git. If you choose a different data directory, keep it outside the checkout or add it to your ignore rules. Back up local data separately from the source repository.

“Local” describes storage and the app server. Calling a remote model sends the selected text, images, and question to that provider; imports and searches contact their source services. No institutional account or machine-specific endpoint is required.

The **API usage** page shows input/output tokens, reported cache and reasoning usage, trends, and call history. Unknown usage is not shown as zero, and incomplete totals are marked `≥`. Subscription-agent imports and reused cached translations do not count as new model API calls.

## Configuration and troubleshooting

| Need | What to do |
| --- | --- |
| Different port or data directory | Set `PORT` / `DATA_DIR` in `.env` or the process environment. |
| Slow model response | Adjust the connection timeout. For streaming generation it measures inactivity, not total generation time; the question agent has a separate overall deadline. |
| Provider rejects a large input | Adjust source context, image batching, or output settings to fit the provider. Character budgets and token limits are different units. |
| Missing image understanding | Enable a model’s verified vision capability or configure a separate visual reader. Text extraction alone does not include image pixels. |
| Network proxy | Set `HTTPS_PROXY`, `HTTP_PROXY`, `ALL_PROXY`, and `NO_PROXY` as needed. HTTP(S) proxy URLs are supported; keep localhost in `NO_PROXY`. |
| Custom DNS resolution | See `DNS_OVER_HTTPS_URL` in [.env.example](.env.example); the chosen resolver receives source-hostname queries. |

See the [HTTP API reference](docs/API.md) for exact settings, limits, persistence, and error behavior. For agent imports and CLI examples, see the [agent import guide](skills/paper-workbench/references/agent-import.md). The CLI command `publish` saves to the local app; it does not publish online.

## Development

```sh
npm run dev
```

Open the Vite URL printed in the terminal, normally `http://127.0.0.1:5173`. It proxies API calls to the backend on port 4318.

```sh
npm test
npm run build
npx playwright install chromium
npm run test:e2e
```

Browser tests use a separate server and temporary data. **Do not point them at your personal library.** See [CONTRIBUTING.md](CONTRIBUTING.md) for test isolation, [model validation](docs/model-validation.md) for live-provider limits, and the [pre-publication review](docs/prepublication-review-2026-11-06.md) for outstanding release checks.

## License and security

Project code is [MIT licensed](LICENSE). Imported papers retain their own rights. External skills and dependencies have separate terms; see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

For the trust boundary and vulnerability reporting, read [SECURITY.md](SECURITY.md).
