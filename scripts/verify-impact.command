#!/bin/zsh -f
# Do not trace hidden input or pass it to unrelated commands.
unsetopt xtrace verbose allexport
umask 077
cd -- "${0:A:h:h}" || exit 1
export PATH="$PATH:/opt/homebrew/bin:/usr/local/bin:$HOME/.local/node/bin"

unset _impact_token _impact_input
_impact_token=${PAPER_WORKBENCH_NAIP_TOKEN-}
unset PAPER_WORKBENCH_NAIP_TOKEN
trap 'unset _impact_token _impact_input' EXIT
trap 'exit 130' INT TERM HUP

log=.local-data/impact-check.log
mkdir -p .local-data || exit 1
[[ ! -L $log ]] || { print -u2 '检测日志为符号链接，已取消。'; exit 1; }
exec 3>"$log" || exit 1
chmod 600 "$log" || exit 1
report() {
  print -r -- "$1"
  print -ru3 -- "$1"
}
stop_check() {
  report "$1"
  if [[ -t 0 ]]; then read -r '?按回车关闭…'; fi
  exit 1
}

report '本次只发送合成的英文标题和摘要。检测通过后将启动或重启当前工作台。'
report '检测日志位于 .local-data/impact-check.log。'
if ! command -v node >/dev/null || ! command -v npm >/dev/null ||
   ! node -e 'const [a,b]=process.versions.node.split(".").map(Number); process.exit(a>22 || (a===22 && b>=13) ? 0 : 1)' >/dev/null 2>&1; then
  stop_check '请先安装 Node.js 22.13 或更高版本和 npm。'
fi
# service.mjs would run npm ci automatically if express were absent.
if [[ ! -d node_modules/express || ! -d node_modules/undici ]]; then
  stop_check '项目依赖尚未安装完整。请先在项目目录运行 npm ci，再重新检测。'
fi

read_token() {
  [[ -t 0 ]] || return 1
  IFS= read -rs "_impact_input?$1" || { print; return 1; }
  print
  [[ -n $_impact_input ]] || return 1
  _impact_token=$_impact_input
  unset _impact_input
}

# An unset variable lets both Node and the service read the existing .env.
with_token() {
  if [[ -n $_impact_token ]]; then
    PAPER_WORKBENCH_NAIP_TOKEN="$_impact_token" "$@" 3>&-
  else
    "$@" 3>&-
  fi
}

check_api() {
  local output line rc
  local stage='^(GET /config|POST /gradio_api/queue/join|GET /gradio_api/queue/data|POST /v1/impact) [1-5][0-9]{2}$'
  report '正在验证 NAIP v1，单次请求最多等待 90 秒…'
  output=$(with_token node --env-file-if-exists=.env scripts/check-impact.mjs 2>&1)
  rc=$?
  # Only exact metadata lines may pass through. No queries, headers or provider text.
  for line in "${(@f)output}"; do
    if [[ $line == 'NAIP v1 · anonymous' || $line == 'NAIP v1 · with Hugging Face token' || $line == 'NAIP v1 · self-hosted' || $line =~ $stage ]]; then
      report "$line"
    fi
  done
  if (( rc == 0 )); then
    local scores='score: ([0-9]+([.][0-9]+)?), rawScore: (-?[0-9]+([.][0-9]+)?)'
    if [[ $output =~ $scores ]]; then
      report "合成样例检测通过，影响力分数 ${match[1]}，原始分数 ${match[3]}。"
    else
      report '合成样例检测通过。'
    fi
    return 0
  fi
  case $output in
    (*IMPACT_CONFIG*) report '请检查 PAPER_WORKBENCH_NAIP_API_URL。' ;;
    (*'HTTP 401'*|*'HTTP 403'*|*'authentication failed'*) report '认证失败或无访问权限，请检查所选服务的凭据。' ;;
    (*'HTTP 429'*|*'quota unavailable'*) report '服务额度不足或请求过于频繁，请稍后重试。' ;;
    (*'GPU unavailable'*) report '远程 GPU 暂时不可用，请稍后重试。' ;;
    (*IMPACT_NETWORK*) report '连接失败，请检查网络、代理和 DNS。' ;;
    (*IMPACT_TIMEOUT*) report '等待预测超时，服务可能正在冷启动或排队。' ;;
    (*IMPACT_INVALID_RESPONSE*) report '服务返回了无法解析的评分结果。' ;;
    (*IMPACT_REMOTE*|*IMPACT_HTTP*) report '远程预测服务暂时无法完成请求。' ;;
    (*) report '检测进程运行失败，请检查项目依赖和本机环境。' ;;
  esac
  return 1
}

if node --env-file-if-exists=.env -e 'process.exit(process.env.PAPER_WORKBENCH_NAIP_API_URL?.trim() ? 0 : 1)' >/dev/null 2>&1; then
  check_api || stop_check '自托管 API 未通过检测，未重启工作台。'
else
  read_token '可选 Hugging Face 令牌（隐藏输入，回车使用已有配置或匿名访问，不保存输入）> '
  check_api || stop_check '未通过检测，未重启工作台。'
fi

report '正在启动或重启工作台…'
if result=$(npm_config_offline=true npm_config_update_notifier=false npm_config_logs_max=0 \
    with_token npm run service:restart 2>&1); then
  address='http://127[.]0[.]0[.]1:[0-9]{1,5}/zh/[?]view=library'
  if [[ $result =~ $address ]]; then
    report "工作台已就绪，请打开 $MATCH"
  else
    report '工作台已就绪。'
  fi
else
  stop_check '预测接口已通过检测，但工作台启动失败。请检查端口、项目构建和 .local-data/server.log。'
fi
