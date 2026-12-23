import test from 'node:test';
import assert from 'node:assert/strict';
import { checkRecords, normalizeDoi } from '../server/integrity-registry.mjs';

const doi = '10.1234/some-work';
const title = 'An example study of gated linear attention';
const article = {DOI:doi, title:[title], author:[{family:'Doe',given:'Jane'}]};
const retraction = {DOI:'10.1234/notice',type:'retraction',updated:{'date-time':'2020-01-02T00:00:00Z'}};
const result = message => Response.json({status:'ok',message});
const scan = {doi, checked_count:8, referenced_works_count:10, is_retracted:false, flagged_count:1,
  flagged_references:[{doi:'https://doi.org/10.3456/other',title:'Other',status:'retraction',notice_doi:retraction.DOI,update_date:'2020-05-06'}]};

test('DOIs are normalized conservatively and never used as arbitrary URLs or filters', async () => {
  assert.equal(normalizeDoi(' DOI: 10.1234/Some-Work. '), doi);
  assert.equal(normalizeDoi('https://dx.doi.org/10.1234%2FSOME-work'), doi);
  assert.equal(normalizeDoi('10.1234/ABC(20)77).'), '10.1234/abc(20)77');
  for (const value of [null, {}, 'https://other.example/'+doi,'10.1234/../xyz','10.1234/%2F', '10.1234/a?x=y',
    '10.1234/A,doi:10.1111/B','10.1234/test text','10.1234/'+ 'x'.repeat(201)]) assert.equal(normalizeDoi(value), null);
  let n=0;
  const {target} = await checkRecords({arxivId:'../../bad',title,authors:['Jane Doe'],referenceDois:[null,'bad'],
    fetchImpl:()=>{n++;}});
  assert.equal(n,0);
  assert.equal(target.status,'missing');
});

test('Crossref incoming updates are distinct from the notices themselves; cache protects returned evidence', async () => {
  let n=0;
  const input = {doi,title:'private',authors:['do not send'],fetchImpl:async (url,options)=>{
    n++;
    assert.equal(url,'https://api.crossref.org/works/'+doi);
    assert.equal(options.redirect,'error');
    assert.equal(options.body,undefined);
    return result({...article,'updated-by':[retraction,retraction,{type:'expression-of-concern'},{type:'correction'}]});
  }};
  const a = await checkRecords(input);
  assert.equal(a.target.status, 'notice');
  assert.deepEqual(a.target.notices,[{type:'retraction',doi:retraction.DOI,date:'2020-01-02'},{type:'expression_of_concern'},{type:'correction'}]);
  a.target.notices.length=0;
  assert.equal((await checkRecords(input)).target.notices.length,3);
  assert.equal(n,1);
  const b = await checkRecords({doi,fetchImpl:async()=>result({...article,'update-to':[retraction]})});
  assert.equal(b.target.status,'clear');
  assert.equal(b.refIntegrity,undefined);
});

test('unavailable, malformed, unrelated, 404, timeout and oversized responses do not imply clear', async () => {
  for (const [fn,expected] of [
    [()=>new Response('',{status:429}),'unavailable'], [()=>new Response('',{status:404}),'unmatched'],
    [()=>result({DOI:doi}),'unavailable'],[()=>result({...article,DOI:'10.1234/another'}),'unmatched'],
    [()=>result({...article,'updated-by':'malformed'}),'unavailable'], [()=>Response.json({}),'unavailable'],
    [()=>new Response('x'.repeat(1048577)),'unavailable'], [()=>{throw new Error('offline')},'unavailable'],
  ]) assert.equal((await checkRecords({doi,fetchImpl:fn})).target.status,expected);
  let n=0;
  const opts={doi,fetchImpl:()=>++n===1?new Response('',{status:503}):result(article)};
  await checkRecords({...opts,signal:AbortSignal.abort()});
  assert.equal((await checkRecords(opts)).target.status,'unavailable');
  assert.equal((await checkRecords(opts)).target.status,'clear');
  assert.equal(n,2);
});

test('batched references match DOI exactly, not by response order or by missing records', async () => {
  const ids=Array.from({length:16},(_,i)=>'10.1234/id'+i);
  const {target, references}=await checkRecords({doi, referenceDois:[doi,ids[0], ...ids], fetchImpl:url=>{
    const parsed = new URL(url);
    assert.equal(parsed.hostname,'api.crossref.org');
    assert.equal(parsed.searchParams.get('filter'),[doi,...ids.slice(0,12)].map(d=>'doi:'+d).join(','));
    return result({items:[{...article,DOI:ids[1],'updated-by':[retraction]},article]});
  }});
  assert.equal(target.status,'clear');
  assert.equal(references.length,12);
  assert.equal(references[0].status,'unmatched');
  assert.equal(references[1].status,'notice');
  assert.equal(references[1].doi,ids[1]);
});

test('public Crossref discovery requires an unambiguous normalized title and exact first author',async()=>{
  const input = {title,authors:['Jane Doe'],arxivId:'2405.12345v3'};
  for (const items of [[article], [article,article], [{...article,title:[title+' part 2']}],[{...article,author:[{family:'Doe',given:'John'}]}]]) {
    const out=await checkRecords({...input,fetchImpl:url=>{
      assert.equal(new URL(url).searchParams.get('query.title'),title);
      assert.ok(!url.includes('Doe'));
      return result({items});
    }});
    assert.equal(out.target.status,items.length===1&&items[0]===article?'clear':'unmatched');
  }
});

test('manual arXiv ID verifies identity before using published DOI metadata',async()=>{
  const urls=[];
  const fetchImpl=url=>{
    urls.push(url);
    if (url.startsWith('https://arxiv.org/')) return new Response('<meta name="citation_arxiv_id" content="2405.12345"><meta name="citation_doi" content="'+doi+'">');
    return result(article);
  };
  assert.equal((await checkRecords({arxivId:'2405.12345v2',fetchImpl})).target.doi,doi);
  assert.deepEqual(urls,['https://arxiv.org/abs/2405.12345','https://api.crossref.org/works/'+doi]);
  assert.equal((await checkRecords({arxivId:'2405.11111',fetchImpl})).target.status,'unavailable');
  assert.equal(urls.length,3);
});

test('opt-in RefIntegrity sends only the target DOI and keeps flagged citations separate',async()=>{
  const requests=[];
  const fetchImpl=url=>{
    requests.push(url);
    return url.startsWith('https://refintegrity.com/')?Response.json(scan):result(article);
  };
  const {target, refIntegrity:r} = await checkRecords({doi,refIntegrity:true,fetchImpl});
  assert.equal(target.status,'clear');
  assert.equal(requests.filter(u=>u.includes('refintegrity.com')).length,1);
  assert.equal(new URL(requests.find(u=>u.includes('refintegrity.com'))).searchParams.get('doi'),doi);
  assert.equal(r.checked,8);
  assert.equal(r.total,10);
  assert.equal(r.flagged,1);
  assert.equal(r.references[0].doi,'10.3456/other');
  assert.equal(r.references[0].notices[0].date,'2020-05-06');
});

test('RefIntegrity accepts the matching publication version and rejects unrelated or incomplete results',async()=>{
  const query = {title,authors:['Jane Doe'],arxivId:'2405.12345v3',refIntegrity:true};
  for (const [info,expected] of [[scan,'ok'],[{...scan,doi:'10.4321/nope'},'unmatched'],[{...scan,checked_count:20},'unavailable']]) {
    const output=await checkRecords({...query,fetchImpl:url=>url.startsWith('https://refintegrity.com/')
      ?Response.json(info):result({items:[article]})});
    assert.equal(output.refIntegrity.status,expected);
    assert.equal(output.refIntegrity.references.length,expected==='ok'?1:0);
  }
  const output=await checkRecords({doi,refIntegrity:true,fetchImpl:url=>url.startsWith('https://refintegrity.com/')
    ? Response.json({...scan,is_retracted:true}):new Response('',{status:502})});
  assert.equal(output.target.status,'notice');
  assert.equal(output.target.source,'RefIntegrity');
});

test('a corroborated reference scan may add a retraction without discarding Crossref corrections', async()=>{
  const output = await checkRecords({doi,refIntegrity:true,fetchImpl:url=>url.startsWith('https://refintegrity.com/')
    ? Response.json({...scan,is_retracted:true}) : result({...article,'updated-by':[
      {type:'correction',updated:{'date-parts':[[2021,3,5]]}},
    ]})});
  assert.deepEqual(output.target.notices,[{type:'retraction'},{type:'correction',date:'2021-03-05'}]);
});
