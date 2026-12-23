import assert from 'node:assert/strict';
import test from 'node:test';
import { provenanceCapabilities, verifyImage } from '../server/integrity-provenance.mjs';

// These are short, artificial signature fixtures. Every request uses a stub.
const png = {mime:'image/png',bytes:Buffer.from('89504e470d0a1a0a0000000049454e44','hex')};
const jpeg = {mime:'image/jpeg',bytes:Buffer.from('ffd8ffe000104a46494600ffd9','hex')};
const openai = {provider:'openai',...png};
const google = {provider:'google',...jpeg};
const openaiResponse = {object:'content_provenance_check',created_at:1778000000,results:[
  {type:'c2pa',outcome:'detected',validation_state:'trusted',issuer:'Example issuer',model:'gpt-image'},
  {type:'synthid',outcome:'not_detected',model:null},
]};
function setup(t) {
  const before = process.env;
  t.after(()=>{process.env=before;});
  process.env={...before,OPENAI_API_KEY:'test-openai',GOOGLE_OAUTH_ACCESS_TOKEN:'test-google',GOOGLE_CLOUD_PROJECT:'test-project'};
  for (const name of ['OPENAI_BASE_URL','OPENAI_API_BASE','OPENAI_API_BASE_URL','PAPER_WORKBENCH_OPENAI_VERIFY_KEY']) delete process.env[name];
}

test('only provider-specific credentials qualify and a custom model base disables OpenAI fallback',async t=>{
  setup(t);
  const env = process.env;
  const fetchImpl=t.mock.fn();
  assert.deepEqual(provenanceCapabilities(),{openai:true,google:true});
  for (const name of ['OPENAI_BASE_URL','OPENAI_API_BASE','OPENAI_API_BASE_URL']) {
    env[name]='https://api.openai.com.example.org/v1';
    assert.equal(provenanceCapabilities().openai,false);
    assert.deepEqual(await verifyImage({...openai,fetchImpl}),{provider:'openai',status:'unconfigured'});
    env[name]='https://api.openai.com/v1/';
    assert.equal(provenanceCapabilities().openai,true);
  }
  delete env.OPENAI_API_KEY;
  env.PAPER_WORKBENCH_API_KEY='wrong-key';
  env.GOOGLE_CLOUD_PROJECT='../invalid/path';
  assert.deepEqual(provenanceCapabilities(),{openai:false,google:false});
  assert.deepEqual(await verifyImage({...google,fetchImpl}),{provider:'google',status:'unconfigured'});
  env.GOOGLE_CLOUD_PROJECT='test-project';
  delete env.GOOGLE_OAUTH_ACCESS_TOKEN;
  env.GOOGLE_API_KEY='not-an-oauth-token';
  assert.equal(provenanceCapabilities().google,false);
  assert.equal(fetchImpl.mock.callCount(),0);
});

test('OpenAI receives exactly one multipart file, no local path, and returns independent signals',async t=>{
  setup(t);
  process.env.OPENAI_BASE_URL='http://127.0.0.1:5555/v1';
  process.env.PAPER_WORKBENCH_OPENAI_VERIFY_KEY='dedicated-key';
  const fetchImpl=t.mock.fn(async()=>Response.json(openaiResponse));
  const result=await verifyImage({...openai,fetchImpl});
  assert.deepEqual(result,{provider:'openai',status:'ok',signals:[
    {type:'c2pa',outcome:'detected',validation:'trusted',issuer:'Example issuer',model:'gpt-image'},
    {type:'synthid',outcome:'not_detected'},
  ]});
  assert.equal(fetchImpl.mock.callCount(),1);
  const [url,opts] = fetchImpl.mock.calls[0].arguments;
  assert.equal(url,'https://api.openai.com/v1/content_provenance_checks');
  assert.equal(opts.method,'POST');
  assert.equal(opts.redirect,'error');
  assert.ok(opts.signal instanceof AbortSignal);
  assert.deepEqual(opts.headers,{authorization:'Bearer dedicated-key',accept:'application/json'});
  assert.deepEqual([...opts.body.keys()],['file']);
  const file=opts.body.get('file');
  assert.equal(file.name,'figure.png');
  assert.equal(file.type,'image/png');
  assert.deepEqual(Buffer.from(await file.arrayBuffer()),png.bytes);
  assert.match(new Request(url,opts).headers.get('content-type'),/^multipart\/form-data; boundary=/);
});

test('Google Verify AI uses global detectContent, OAuth and unmodified base64 image bytes',async t=>{
  setup(t);
  const fetchImpl=t.mock.fn(async()=>Response.json({
    aiGeneratedLikelihood:'HIGH',modelVersion:'classifier-version',responseId:'private',
    c2pa:[
      {outcome:'VALID_MANIFEST',manifest:{creationTypes:['PARTLY_GENAI_CREATION','unknown','PARTLY_GENAI_CREATION'],
        signerOrganization:'Example org',claimGenerator:'unrelated'}},
      {outcome:'INVALID_MANIFEST',manifest:{creationTypes:['REAL_LIFE_CAPTURE'],signerOrganization:'not trusted'}},
    ],
  }));
  assert.deepEqual(await verifyImage({...google,fetchImpl}),{provider:'google',status:'ok',likelihood:'HIGH',signals:[
    {type:'c2pa',outcome:'VALID_MANIFEST',creationTypes:['PARTLY_GENAI_CREATION'],issuer:'Example org'},
    {type:'c2pa',outcome:'INVALID_MANIFEST'},
  ]});
  const [url,opts] = fetchImpl.mock.calls[0].arguments;
  assert.equal(url,'https://aiplatform.googleapis.com/v1/projects/test-project/locations/global/publishers/google/models/ai-content-detection:detectContent');
  assert.equal(opts.method,'POST');
  assert.equal(opts.redirect,'error');
  assert.ok(opts.signal instanceof AbortSignal);
  assert.deepEqual(opts.headers,{authorization:'Bearer test-google',accept:'application/json','x-goog-user-project':'test-project','content-type':'application/json'});
  assert.deepEqual(JSON.parse(opts.body),{content:{parts:[{inlineData:{mimeType:'image/jpeg',data:jpeg.bytes.toString('base64')}}]}});
  assert.equal(fetchImpl.mock.callCount(),1);
});

test('unknown or inconsistent results never become negative detection or a made-up probability',async t=>{
  setup(t);
  for (const data of [{},null,{error:'secret'}, {...openaiResponse,results:[]},
    {...openaiResponse,results:[{type:'c2pa',outcome:'detected',validation_state:'invalid'}]},
    {...openaiResponse,results:[{type:'synthid',outcome:'maybe'}]},
    {...openaiResponse,results:[openaiResponse.results[0],openaiResponse.results[0]]}]) {
    assert.deepEqual(await verifyImage({...openai,fetchImpl:async()=>Response.json(data)}),{provider:'openai',status:'unavailable'});
  }
  for (const likelihood of ['VERY_HIGH','HIGH','MEDIUM','LOW','VERY_LOW']) {
    assert.deepEqual(await verifyImage({...google,fetchImpl:async()=>Response.json({aiGeneratedLikelihood:likelihood})}),
      {provider:'google',status:'ok',likelihood,signals:[]});
  }
  for (const value of ['AI_GENERATED_LIKELIHOOD_UNSPECIFIED',0.95,'unknown']) {
    assert.equal((await verifyImage({...google,fetchImpl:async()=>Response.json({aiGeneratedLikelihood:value})})).status,'unavailable');
  }
  const noDetection = {aiGeneratedLikelihood:'AI_GENERATED_LIKELIHOOD_UNSPECIFIED',c2pa:[{outcome:'NOT_DETECTED'}]};
  assert.deepEqual(await verifyImage({...google,fetchImpl:async()=>Response.json(noDetection)}),
    {provider:'google',status:'ok',signals:[{type:'c2pa',outcome:'NOT_DETECTED'}]});
});

test('invalid inputs and cancellations are stopped before transfer',async t=>{
  setup(t);
  const fetchImpl=t.mock.fn();
  const big=Buffer.alloc(20*1024*1024+1);
  png.bytes.copy(big);
  for(const change of [{mime:'image/gif'},{mime:'image/jpeg'},{bytes:big},{bytes:Buffer.from('not image')},
    {bytes:new Uint8Array(png.bytes)},{bytes:Buffer.alloc(0)}]){
    assert.deepEqual(await verifyImage({...openai,...change,fetchImpl}),{provider:'openai',status:'unavailable'});
  }
  await assert.rejects(verifyImage({...openai,provider:'other',fetchImpl}),TypeError);
  await assert.rejects(verifyImage({...google,signal:AbortSignal.abort(),fetchImpl}),{name:'AbortError'});
  assert.equal(fetchImpl.mock.callCount(),0);
});

test('API failures are bounded, never retried automatically, and never return provider secrets',async t=>{
  setup(t);
  for(const input of [openai,google]) {
    for (const [status,expected] of [[400,'unavailable'],[401,'denied'],[403,'denied'],[404,'denied'],[429,'quota'],[503,'unavailable']]) {
      const fetchImpl=t.mock.fn(async()=>Response.json({error:'user-secret'},{status}));
      assert.deepEqual(await verifyImage({...input,fetchImpl}),{provider:input.provider,status:expected});
      assert.equal(fetchImpl.mock.callCount(),1);
    }
    for (const fetchImpl of [
      async()=>{throw Error('private');}, async()=>new Response('not JSON'),
      async()=>Response.json(openaiResponse,{headers:{'content-length':'5000000'}}),
      async()=>Response.json({...openaiResponse,extra:'x'.repeat(300000)}),
      async()=>Response.redirect('https://unknown.example/'),
    ]) assert.deepEqual(await verifyImage({...input,fetchImpl}),{provider:input.provider,status:'unavailable'});
  }
  const injected={...openaiResponse,results:[{type:'c2pa',validation_state:'invalid',outcome:'not_detected',
    issuer:'example test-openai',model:'Bearer another-secret'}]};
  assert.deepEqual(await verifyImage({...openai,fetchImpl:async()=>Response.json(injected)}),
    {provider:'openai',status:'ok',signals:[{type:'c2pa',validation:'invalid',outcome:'not_detected'}]});
});
