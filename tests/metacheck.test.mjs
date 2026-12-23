import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {localEndpoint, remember, settings} from '../scripts/metacheck.mjs';
import {verifyIntegrity} from '../scripts/integrity-check.mjs';

const key = 'PAPER_WORKBENCH_METACHECK_URL';
const url = 'http://127.0.0.1:3838/api/check';

test('managed setup selects only a local Docker engine and validated loopback ports',()=>{
  for (const value of ['unix:///var/run/docker.sock','npipe:////./pipe/docker_engine'])
    assert.equal(localEndpoint(value),true);
  for (const value of ['tcp://localhost:2375','ssh://host','unix://external/path','npipe:////server/pipe/test'])
    assert.equal(localEndpoint(value),false);
  assert.deepEqual(settings(['up'],{},{}),{action:'up',port:'3838',url,persist:true});
  assert.equal(settings(['down'],{},{[key]:url.replace('3838','9876')}).port,'9876');
  assert.equal(settings(['up','--port','8000','--no-config'],{},{[key]:url}).persist,false);
  assert.throws(()=>settings(['up','--port','8000'],{},{[key]:url}));
  for (const n of ['0','006','65536','2/a','3:1234']) assert.throws(()=>settings(['up','--port',n],{},{}));
  assert.throws(()=>settings(['check'],{[key]:'https://example.com/api/check'},{}));
});

test('managed setup preserves existing local settings and is idempotent',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'metacheck-env-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const file=join(dir,'.env');
  const existing='PORT=9999\n# keep this setting';
  await writeFile(file,existing);
  await remember(file,url);
  await remember(file,url);
  await assert.rejects(remember(file,url.replace('3838','3888')));
  assert.equal(await readFile(file,'utf8'),existing+'\n'+key+'='+url+'\n');
});

test('the install probe crosses both HTTP boundaries and rejects an empty module response',async t=>{
  let good=true, uploads=0;
  const service=createServer(async(req,res)=>{
    res.setHeader('content-type','application/json');
    if(req.url==='/api/health')return res.end(JSON.stringify({status:'ok',local:true,grobid:'local',convert_backup:'none'}));
    if(req.url!=='/api/check'||req.method!=='POST'){res.writeHead(404);return res.end();}
    const bytes=[];
    for await (const data of req) bytes.push(data);
    if(Buffer.concat(bytes).includes('%PDF-'))uploads++;
    res.end(JSON.stringify({modules:good?{stat_check:{summary_text:'Synthetic test'}}:{}}));
  });
  service.listen(0,'127.0.0.1');
  await once(service,'listening');
  const old=process.env[key];
  t.after(async()=>{
    if(old===undefined)delete process.env[key];else process.env[key]=old;
    await new Promise(resolve=>service.close(resolve));
  });
  process.env[key]='http://127.0.0.1:'+service.address().port+'/api/check';
  await verifyIntegrity({metacheck:true});
  good=false;
  await assert.rejects(verifyIntegrity({metacheck:true}),/No usable local statistical report/);
  assert.equal(uploads,2);
});
