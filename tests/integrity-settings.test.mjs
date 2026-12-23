import test from 'node:test';
import assert from 'node:assert/strict';
import { analyzeText } from '../server/integrity-text.mjs';

const settingMap = report => Object.fromEntries(report.settings.map(s => [s.key, s.value]));

test('paper settings include evidence without a pasted configuration', () => {
  const report = analyzeText({text:
    'We train for 300 epochs using the AdamW optimizer with a total batch size of 1,024. ' +
    'Set weight decay to 0.05 and the initial learning rate to 1 × 10\n−3. ' +
    'We also report 160k iterations with random seed 0.'});
  assert.deepEqual(settingMap(report), {
    learning_rate:'0.001', batch_size:'1024', seed:'0', epochs:'300',
    max_steps:'160000', optimizer:'adamw', weight_decay:'0.05',
  });
  assert.ok(report.settings.every(s => !s.ambiguous && s.evidence && s.evidence.length <= 175));
  assert.match(report.settings[0].evidence, /1 × 10 -3/);
  assert.deepEqual(report.configs, []);
  assert.equal(report.settingsTruncated,false);
});

test('scientific notation in prose and numeric YAML, JSON or command flags compare equally', () => {
  for (const printed of ['0.0005', '5×10⁻⁴', '5.0 × 10^{-4}', '5 x 10−4', '5e −4', '5E-04',
    '5 \\times 10^{−4}', '5 · 10 ^ -4']) {
    const text='The learning rate is set to '+printed+'.';
    const {configs} = analyzeText({text,configText:'learning_rate: 5e-4'});
    assert.deepEqual(configs,[{key:'learning_rate',paper:'0.0005',code:'0.0005',mismatch:false}],printed);
  }
  const text='学习率设为10⁻⁴，批大小32，训练轮数为20。';
  const report=analyzeText({text,configText:'{"learning_rate": 0.0001, "batch_size": 64}\n--num_train_epochs 20'});
  assert.deepEqual(report.configs.map(s=>[s.key,s.mismatch]),[['learning_rate',false],['batch_size',true],['epochs',false]]);
});

test('lettered appendices survive a reference section, inference benchmarks stay out of training comparisons', () => {
  const text = 'Throughput is measured on 1 GPU with batch size 256.\nReferences\n' +
    '[1] Other paper. DOI: 10.1234/test. Learning rate 0.8.\n' +
    'C    Experimental Details\nWe train with a batch size of 1,024 and 300 epochs.\n' +
    'Learning rate to 6 × 10 −5 for the large model and 1.2 × 10 −4 for the tiny model.\n' +
    'A 12-epoch schedule uses a batch size of 16.\n';
  const report = analyzeText({text, configText:'lr: 0.0002\nbatch_size: 32\nepochs: 10'});
  assert.deepEqual(report.referenceDois,['10.1234/test']);
  assert.deepEqual(report.settings.map(s => s.value), ['0.00006','0.00012','1024','16','300','12']);
  assert.ok(report.settings.every(s=>s.ambiguous));
  assert.deepEqual(report.configs,[]);
});

test('page numbers, learning rate milestones, malformed values and ranges have no point estimate', () => {
  for (const text of ['The learning rate\n3\n[p.4] is adjusted.', 'We decay at epoch 9 and epoch 12.',
    '100–300 epochs', 'Batch size 16 to 32', 'lr 10%', 'weight decay 1e-400', 'batch size 1.2',
    'learning rate 1e349', 'training steps 0', 'seed: 3.5', 'batch size 1234567890123456']) {
    assert.deepEqual(analyzeText({text}).settings,[],text);
  }
});

test('only unambiguous static values are compared and config text is absent from evidence', () => {
  for (const configText of ['lr: 1 / 2', 'lr: 2 ** -10', 'lr: 2 - i', 'lr = 0.1 if override else 0.01',
    'lr: 0.0001\nlr: 0.001', 'lr: 1e-5 * scale', 'lr: $2', 'lr: 0.001 + 0.001', '# lr: 0.0001']) {
    const result=analyzeText({text:'Learning rate 0.01.',configText});
    assert.deepEqual(result.configs,[],configText);
    assert.deepEqual(result.settings.map(x=>x.evidence),['Learning rate 0.01.']);
  }
});

test('normalization deduplicates values, distinct runs are bounded and remain ambiguous', () => {
  const text='lr: 1e-5. lr: 0.00001. '+Array.from({length:1200},(_,i)=>'batch size '+(i+1)+'.').join(' ');
  const report=analyzeText({text,configText:'batch_size: 8\nlr: 1e-5'});
  assert.equal(report.settings.length,5);
  assert.equal(report.settingsTruncated,true);
  assert.deepEqual(report.settings.filter(s=>s.ambiguous).map(s=>s.value),['1','2','3','4']);
  assert.deepEqual(report.configs,[{key:'learning_rate',paper:'0.00001',code:'0.00001',mismatch:false}]);
});

test('LM training distinguishes token batches, speed tests and rolling windows',()=>{
  const text='Speed comparison on a single H100 GPU with batch size 32. '+
    'We use the SlimPajama dataset with a pure PyTorch implementation. '+
    'Both models were trained with AdamW using a maximum learning rate of 3e-4. '+
    'We trained with a batch size of 0.5M tokens and a batch size of 2000000 tokens. '+
    'Average over the last 200 training steps. Kernels of order 2 map features to a new space.';
  const report=analyzeText({text,configText:'batch_size: 32'});
  assert.deepEqual(report.settings.map(s=>[s.key,s.value]),[
    ['learning_rate','0.0003'],['optimizer','adamw'],['tokens_per_batch','500000'],['tokens_per_batch','2000000']
  ]);
  assert.ok(report.signals.find(x=>x.key==='data').evidence.includes('SlimPajama'));
  assert.ok(report.signals.find(x=>x.key==='dependencies').evidence.includes('PyTorch'));
  assert.deepEqual(report.configs,[]);
  assert.deepEqual(report.observations,[]);
});
