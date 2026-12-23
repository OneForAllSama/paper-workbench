import { accessSync, constants, statSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);
function interpreter() {
  const bin = process.env.PAPER_WORKBENCH_PAPERDIFF_BIN;
  if (!bin || !isAbsolute(bin) || basename(bin) !== 'paperdiff') return null;
  const python = join(dirname(bin), 'python');
  try {
    for (const file of [bin, python]) {
      if (!statSync(file).isFile()) return null;
      accessSync(file, constants.X_OK);
    }
    return python;
  } catch { return null; }
}

export function hasPaperdiff() { return !!interpreter(); }

// The official CLI probes Git even for local inputs. Bind its repo resolver
// to the sole synthetic directory, and reject subprocess and network calls.
// Run only the check command. No user-controlled paths, flags or code.
const localCheck = String.raw`
from pathlib import Path
import contextlib, json, os, resource, sys
resource.setrlimit(resource.RLIMIT_FSIZE, (2**21, 2**21))
resource.setrlimit(resource.RLIMIT_CPU, (15, 15))
if sys.platform.startswith('linux'):
    resource.setrlimit(resource.RLIMIT_AS, (1024**3, 1024**3))
def guard(event, args):
    if event.startswith(('socket.', 'subprocess.', 'os.exec', 'os.spawn', 'os.posix_spawn', 'os.system')):
        raise PermissionError('offline check')
sys.addaudithook(guard)
from paperdiff import cli
from paperdiff.fetch import RepoSource
cli.resolve_repo = lambda _: RepoSource(Path('input'), None, None)
with open(os.devnull, 'w') as sink, contextlib.redirect_stdout(sink), contextlib.redirect_stderr(sink):
    if cli.main(['check', 'paper.pdf', 'input', '-o', 'out']):
        raise RuntimeError('failed')
report = json.loads(Path('out/report.json').read_text(encoding='utf8'))
print(json.dumps(report['summary']))
`;

export async function checkPaperdiff({ pdfBytes, configText, signal }) {
  if (!process.env.PAPER_WORKBENCH_PAPERDIFF_BIN) return {status:'disabled'};
  const python = interpreter();
  const unavailable = {status:'unavailable'};
  if (!python || signal?.aborted || !(pdfBytes instanceof Uint8Array) || pdfBytes.length > 25 * 1024 * 1024 ||
      Buffer.from(pdfBytes.subarray(0,5)).toString() !== '%PDF-' || typeof configText !== 'string' ||
      !configText.trim() || configText.length > 24_000 || configText.includes('\0') ||
      /(?:^|[\s,[{])(?:[&*][\w-]+|<<\s*:|!!)/m.test(configText)) return unavailable;
  let root;
  try {
    root = await mkdtemp(join(tmpdir(), 'paper-workbench-diff-'));
    await mkdir(join(root, 'input'), {mode:0o700});
    await writeFile(join(root,'paper.pdf'), pdfBytes, {mode:0o600});
    await writeFile(join(root,'input','config.yaml'), configText, {mode:0o600});
    const {stdout} = await run(python, ['-I','-B','-c',localCheck], {
      cwd:root, signal, timeout:20_000, killSignal:'SIGKILL', maxBuffer:8192,
      env:{ HOME:root, TMPDIR:root, PATH:root, LANG:'en_US.UTF-8' },
    });
    const summary = JSON.parse(stdout);
    const categories = ['match','conflict','ambiguous','missing_in_code','missing_in_paper'];
    if (!summary || typeof summary !== 'object' || Array.isArray(summary) ||
        Object.entries(summary).some(([key,n]) => !categories.includes(key) || !Number.isSafeInteger(n) || n < 0 || n > 100_000))
      return unavailable;
    const [match, conflict, ambiguous, missingCode, missingPaper] = categories.map(key => summary[key] || 0);
    return {status:'ok', counts:{match,conflict,ambiguous,missingCode,missingPaper},
      detail:`一致 ${match} · 差异 ${conflict} · 有歧义 ${ambiguous} · 配置未提取 ${missingCode} · 论文未提取 ${missingPaper}`};
  } catch {
    return unavailable;
  } finally {
    if (root) await rm(root,{recursive:true,force:true,maxRetries:2}).catch(()=>{});
  }
}
