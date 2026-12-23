# 自托管 NAIP v1（可选）

在 CUDA 主机的项目根目录运行。建议 Python 3.11，先按驱动版本安装 [CUDA 版 PyTorch](https://pytorch.org/get-started/locally/)。首次准备需联网下载约 8.1 GB [公开权重](https://huggingface.co/ssocean/NAIP/tree/84ac25d37f51f7565d36895376803ed838f409bd)。已有分开放置的基座和 LoRA 可跳过下载。

```bash
python -m pip install -r tools/naip-api/requirements.txt
root="$HOME/models/naip-v1"
rev=84ac25d37f51f7565d36895376803ed838f409bd
export HF_HUB_DISABLE_IMPLICIT_TOKEN=1
hf download ssocean/NAIP --revision "$rev" --exclude 'adapter_*' --local-dir "$root/base"
hf download ssocean/NAIP --revision "$rev" --include 'adapter_*' --local-dir "$root/adapter"
python tools/naip-api/server.py --base-dir "$root/base" --adapter-dir "$root/adapter"
```

服务仅监听 GPU 主机的回环地址，逐篇离线推理，不记录请求正文。若工作台在另一台机器，在工作台机器上运行 `ssh -N -L 127.0.0.1:8765:127.0.0.1:8765 user@gpu-host` 并保持连接。共享主机建议在两端启动前通过环境变量设置相同的独立密钥 `PAPER_WORKBENCH_NAIP_API_KEY`，开启 Bearer 认证。

在工作台的 `.env` 中设置 `PAPER_WORKBENCH_NAIP_API_URL=http://127.0.0.1:8765/v1/impact`，重启工作台。用 `node --env-file-if-exists=.env scripts/check-impact.mjs` 验证合成样例。

`POST /v1/impact` 仅接收 JSON 字段 `title`、`abstract` 和 `model`（固定为 `ssocean/NAIP`）。标题与摘要合计最多 8000 个可打印 ASCII 字符，请求上限 16 KiB。返回 `model`、`rawScore` 和 `score`。[作者 v1](https://huggingface.co/spaces/ssocean/Newborn_Article_Impact_Predict/blob/main/app.py) 对原始 logit 先取 sigmoid，再加 0.05，最高为 1。两项分数各保留四位小数。

## 共享集群部署（可选）

模型按单篇序列分类加载。建议先在一个节点上用一张 NVIDIA GPU 运行一个副本。镜像需提供 x86_64 Linux、Python 3.10 至 3.12、pip 和适配驱动的 CUDA PyTorch。建议至少 16 GB 显存。CPU 实例和推理容器都需要能访问同一份受限共享目录。

1. 把 `prepare.py`、`stage.sh`、`serve.sh`、`server.py` 放在共享目录的同一子目录。在能联网的 CPU 实例执行 `bash stage.sh /path/to/naip-cache`。脚本固定权重版本，从 Hugging Face 下载，失败时尝试 hf-mirror.com。依赖从 PyPI 或清华镜像下载。等待 `STAGE ready`，再申请 GPU。
2. 如平台要求登记模型，请将已校验的 `adapter_config.json` 和 `adapter_model.safetensors` 放在独立目录中，登记为文本分类适配器，注明来源和匹配的基座版本。挂载共享目录，让容器能读取基座、适配器和依赖。
3. 在工作台机器上生成并保管一个独立的高熵密钥。只将它的 SHA-256 十六进制摘要传给推理容器。用 `bash /path/to/code/serve.sh /path/to/naip-cache <替换为64位十六进制摘要>` 作为启动命令，容器端口填 `8765`。该脚本默认监听所有容器网卡，强制使用 Bearer 认证，在临时目录离线安装对应的 Python 依赖。未提供密钥摘要时会退出。
4. 检查部署服务的 HTTPS 入口。模型加载完成后，`GET /healthz` 应返回 `{"status":"ok"}`，不带密钥的 `POST /v1/impact` 应返回 401。工作台的 `.env` 中填写 `PAPER_WORKBENCH_NAIP_API_URL=https://naip.example.org/v1/impact` 及 `PAPER_WORKBENCH_NAIP_API_KEY`，后者使用原密钥。不要把密钥写入部署命令、前端或版本库。
5. 在工作台项目目录执行 `node --env-file-if-exists=.env scripts/check-impact.mjs`，核对合成样例的分数，再执行 `npm run service:restart`。在「预测影响力」对话框确认显示的是配置的服务域名。自托管服务失败时不会转发至公共 Space。

运行中的副本可能持续占用 GPU 配额。停用时在集群控制台停止对应服务。停止本机工作台不会停止远程副本。

离线测试可在工作台项目目录执行 `python3 -B -m unittest discover -s tests -p 'naip_*_test.py'`。测试覆盖 HTTP 鉴权、请求边界、分数换算、断点续传和安装前校验。真实推理仍需在 CUDA 环境单独验证。

## 核对已下载的权重

`SHA256SUMS` 记录了 [84ac25d 版本](https://huggingface.co/ssocean/NAIP/tree/84ac25d37f51f7565d36895376803ed838f409bd) 的两个基座分片和 LoRA 权重的 SHA-256。下载器能获取 Hub 元数据时，下载完成后会比对哈希。无法获取元数据时，启动检查只验证文件结构、长度、配置和分片索引。可在 Linux 主机上将这份清单放到本地，在缓存根目录执行 `sha256sum -c /path/to/SHA256SUMS` 做独立复核。

## CPU 和 Apple Silicon

`server.py` 的默认后端为 `cuda`。如果已经下载并校验同一版模型，可在上述命令中指定 `--backend cpu` 或 `--backend metal`，HTTP 请求格式保持一致。首次加载较慢时，可将工作台的 `PAPER_WORKBENCH_NAIP_TIMEOUT_MS` 设为 `240000`。此项仅适用于自托管服务，允许 1000 至 300000 毫秒。转发到远程主机时，使用 `PAPER_WORKBENCH_NAIP_ROUTE_NAME` 在界面中标明最终目的地。

CPU 和 Metal 后端都使用 `tokenizers==0.22.1`，与 `prepare.py` 一致。单独安装依赖时请指定该版本，1.0.0 已移除这两个后端调用的 `no_truncation()` 和 `no_padding()`。

- CPU 后端需要 PyTorch、safetensors 和 tokenizers。在内存中恢复逐行 INT8 权重为 FP32，并按层加入 LoRA。建议至少 48 GiB 可用内存。默认使用 12 个线程。
- Metal 后端需要 Apple Silicon、可用的 Metal 设备和 mlx、numpy、safetensors、tokenizers。该路径为实验性实现，需先运行 `python3 -B tests/naip_metal_test.py -v` 确认设备可用。跳过设备测试时不能视为真机通过。
- 两个后端都采用 v1 的标题与摘要提示词、分类头和分数变换。它们模拟 INT8 激活的量化，计算精度和异常值处理可能和原始 CUDA 实现有差异。建议不同后端使用不同端口，避免混用同一服务地址下的缓存。

服务仅应在回环地址或有鉴权的受控网络中使用。首次运行会将权重加载到内存。收到终止信号后释放资源。
