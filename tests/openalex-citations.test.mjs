import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openAlexCitations } from '../server/openalex-citations.mjs';
import { citationService } from '../server/citations.mjs';

const id='2401.12345v2';
const papers=[{id:'arxiv:'+id,arxivId:id,publishedAt:'2024-01-02T08:00:00Z'}];
const input={papers,topic:'attention',asOf:'2024-05-15'};
const work=(n,count=1)=>({id:'https://openalex.org/W'+n,publication_date:'2024-01-02',cited_by_count:count});
const target={...work(9999,5),doi:'https://doi.org/10.999/conf',locations:[{landing_page_url:'https://arxiv.org/abs/2401.12345'}]};
const page=(results,count=results.length)=>({results,meta:{count}});
const block=start=>Array.from({length:100},(_,i)=>work(start+i));

test('OpenAlex matches merged arXiv locations, clips the end date, and loads the final partial page',async()=>{
  const requests=[];
  const data=await openAlexCitations({...input,request:async url=>{
    const params=Object.fromEntries(url.searchParams);
    requests.push(params);
    if(!params.page)return page([target,work(22)]);
    return page(params.page==='1'?block(0):[work(100,0),work(101,null)],102);
  }});
  assert.equal(requests.length,3);
  assert.equal(requests[0].filter,'doi:10.48550/arxiv.2401.12345');
  assert.equal(requests[1].filter,'title_and_abstract.search:"attention",from_publication_date:2023-07-02,to_publication_date:2024-05-15');
  assert.equal(data.targets.get(id).count,5);
  assert.equal(data.complete,true);
  assert.equal(data.peers.length,102);
  assert.equal(data.peers[100].count,0);
  assert.equal(data.peers[101].count,null);
});

test('truncated, duplicated or interrupted pages never yield a biased estimate',async()=>{
  for(const end of [()=>page([],101),()=>page([work(1)],101),()=>{throw new Error('rate limit');}]){
    const data=await openAlexCitations({...input,request:async url=>{
      const n=url.searchParams.get('page');
      return !n?page([target]):n==='1'?page(block(0),101):end();
    }});
    assert.equal(data.complete,false);
    assert.equal(data.targets.get(id).count,5);
    assert.deepEqual(data.peers,[]);
  }
});

test('a broad topic discards the ranked results and uses the same seed for each sample page', async()=>{
  const data=await openAlexCitations({...input,request:async url=>{
    const params=Object.fromEntries(url.searchParams);
    if(!params.page)return page([target]);
    if(!params.sample)return page(block(3001),2001);
    assert.equal(params.sample,'2000');
    assert.equal(params.seed,'42');
    return page(block((Number(params.page)-1)*100),2000);
  }});
  assert.equal(data.complete,true);
  assert.equal(data.sampled,true);
  assert.equal(data.peers.length,2000);
  assert.equal(data.peers[0].id,work(0).id);
});

test('one reader leaving cannot cancel the other, and the last departure frees the queue',async t=>{
  const directory=await mkdtemp(join(tmpdir(),'citations-'));
  t.after(()=>rm(directory,{recursive:true,force:true}));
  let inflight;
  const service=citationService({directory,s2Key:'',oaKey:'',fetchImpl:async(url,{signal})=>{
    if(inflight)return Response.json(page([]));
    inflight=signal;
    return new Promise((_,reject)=>signal.addEventListener('abort',()=>reject(signal.reason)));
  }});
  const a=new AbortController(),b=new AbortController();
  const jobs=[a,b].map(c=>service.update(input.topic,papers,false,c.signal));
  a.abort();
  assert.equal(inflight.aborted,false);
  b.abort();
  assert.equal(inflight.aborted,true);
  const next=service.update('different topic',papers);
  assert.deepEqual((await Promise.allSettled(jobs)).map(j=>j.status),['rejected','rejected']);
  assert.equal((await next).topic,'different topic');
  assert.equal(service.read(input.topic,papers),undefined);
});

test('provider, paper set and age scope snapshots and credentials stay on their own provider', async t=>{
  const directory=await mkdtemp(join(tmpdir(),'citations-'));
  t.after(()=>rm(directory,{recursive:true,force:true}));
  let clock=Date.parse('2025-01-01T12:00:00Z');
  const opts={directory,now:()=>clock,oaKey:'fixture-oa'};
  const oa=citationService({...opts,s2Key:'',fetchImpl:async(url,init)=>{
    assert.equal(new URL(url).origin,'https://api.openalex.org');
    assert.equal(new URL(url).searchParams.get('api_key'),'fixture-oa');
    assert.equal(init.headers['x-api-key'],undefined);
    assert.equal(init.redirect,'error');
    return Response.json(page([target]));
  }});
  const snapshot=await oa.update(input.topic,papers);
  assert.equal(snapshot.fresh,true);
  assert.equal(JSON.stringify(snapshot).includes('fixture-oa'),false);
  assert.equal(oa.read(input.topic,[{id:'arxiv:different'}]),undefined);
  const s2=citationService({...opts,s2Key:'fixture-s2',fetchImpl:async(url,init)=>{
    assert.equal(new URL(url).origin,'https://api.semanticscholar.org');
    assert.equal(url.includes('fixture-oa'),false);
    assert.equal(init.headers['x-api-key'],'fixture-s2');
    assert.equal(init.redirect,'error');
    return Response.json([null]);
  }});
  assert.equal(s2.read(input.topic,papers),undefined);
  assert.equal((await s2.update(input.topic,papers)).provider,'Semantic Scholar');
  clock+=86_400_000;
  assert.equal(oa.read(input.topic,papers).fresh,false);
  clock+=6*86_400_000;
  assert.equal(oa.read(input.topic,papers),undefined);
});
