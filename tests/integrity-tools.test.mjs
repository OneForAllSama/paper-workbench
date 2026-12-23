import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFile, mkdtemp, readdir, rm, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const src = fileURLToPath(new URL('../scripts/setup-integrity-tools.py', import.meta.url));
const python = ['python3.12', 'python3'].find(p =>
  spawnSync(p, ['-I', '-B', '-c', 'import sys; sys.exit(sys.version_info < (3, 9))']).status === 0);
async function checkout(t) {
  const root = await mkdtemp(join(tmpdir(), 'paper tools '));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'scripts'));
  await copyFile(src, join(root, 'scripts/setup-integrity-tools.py'));
  return root;
}

test('optional tool setup plans work from a bare download without data or network', {skip: !python}, async t => {
  const root = await checkout(t);
  const run = (...args) => spawnSync(python, ['-I', '-B', join(root, 'scripts/setup-integrity-tools.py'), '--dry-run', ...args], { encoding: 'utf8' });
  const plan = run();
  assert.equal(plan.status, 0, plan.stderr);
  for (const key of ['COMMFOR_MODEL', 'ELIES_DIR', 'MLSCORECHECK_PYTHON', 'PAPERDIFF_BIN']) {
    assert.match(plan.stdout, new RegExp('PAPER_WORKBENCH_' + key));
  }
  const metrics = run('metrics');
  assert.equal(metrics.status, 0, metrics.stderr);
  assert.match(metrics.stdout, /MLSCORECHECK/);
  assert.doesNotMatch(metrics.stdout, /Hugging Face|COMMFOR|PAPERDIFF|ELIES/);
  assert.notEqual(run('unknown').status, 0);
  assert.deepEqual(await readdir(root), ['scripts']);
});

test('tool setup loads native dependencies before the timed check and stops on import failure', {skip: !python}, async t => {
  const root = await checkout(t);
  const program = String.raw`
import runpy, subprocess
from unittest.mock import patch
module = runpy.run_path('scripts/setup-integrity-tools.py')
python = module['BASE'] / 'metrics/bin/python'
python.parent.mkdir(parents=True)
python.touch()
settings = {'PAPER_WORKBENCH_MLSCORECHECK_PYTHON': str(python)}
with patch('subprocess.run') as run:
    module['verify'](['metrics'], settings)
    preload, integration = run.call_args_list
    assert preload.args[0][0] == str(python)
    assert 'mlscorecheck.check.binary' in preload.args[0][-1]
    assert preload.kwargs['check'] and 20 < preload.kwargs['timeout'] <= 300
    assert integration.args[0][:2] == ['node', '--test']
    assert integration.kwargs['check']
with patch('subprocess.run', side_effect=subprocess.TimeoutExpired('python', 240)) as run:
    try:
        module['verify'](['metrics'], settings)
    except subprocess.TimeoutExpired:
        assert run.call_count == 1
    else:
        raise AssertionError('dependency timeout was ignored')
`;
  const result = spawnSync(python, ['-I', '-B', '-c', program], {cwd:root, encoding:'utf8'});
  assert.equal(result.status, 0, result.stderr);
});

test('optional tool setup preserves private settings and rejects mismatched downloads', {skip: !python}, async t => {
  const root = await checkout(t);
  const program = String.raw`
import hashlib, io, runpy
from pathlib import Path
from unittest.mock import patch
module = runpy.run_path('scripts/setup-integrity-tools.py')
configure = module['configure']
path = Path('.env')
initial = b'PRIVATE_KEY=private-test-sentinel\r\nexport PAPER_WORKBENCH_PAPERDIFF_BIN="/alternative/bin/paperdiff"'
path.write_bytes(initial)
settings = {'PAPER_WORKBENCH_PAPERDIFF_BIN':'/new/bin/paperdiff', 'PAPER_WORKBENCH_ELIES_DIR':'/path with spaces/elies'}
configure(path, settings)
configure(path, settings)
assert path.read_bytes() == initial + b'\nPAPER_WORKBENCH_ELIES_DIR="/path with spaces/elies"\n'
class Response(io.BytesIO):
    def geturl(self):
        return 'https://example.invalid/fixture'
download = module['download']
dest = Path('weights')
dest.write_bytes(b'previous')
expected = hashlib.sha256(b'fixture').hexdigest()
with patch.dict(download.__globals__, {'urlopen':lambda *a,**k: Response(b'fixture')}):
    for digest, limit in [('0' * 64, 16), (expected, 1)]:
        try:
            download('https://example.invalid/fixture', dest, digest, limit)
        except ValueError:
            pass
        else:
            raise AssertionError('accepted mismatched data')
        assert dest.read_bytes() == b'previous'
    download('https://example.invalid/fixture', dest, expected, 16)
    assert dest.read_bytes() == b'fixture'
`;
  const result = spawnSync(python, ['-I', '-B', '-c', program], {cwd:root, encoding:'utf8'});
  assert.equal(result.status, 0, result.stderr);
  assert.doesNotMatch(result.stdout + result.stderr, /private-test-sentinel/);
});
