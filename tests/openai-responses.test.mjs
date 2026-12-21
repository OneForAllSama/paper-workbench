import test from 'node:test';
import assert from 'node:assert/strict';
import {callModel} from '../server/models.mjs';
import {defaultSettings} from '../server/storage.mjs';
import {responseTurn, readResponsesStream} from '../server/openai-responses.mjs';

const model = 'gpt-6.2-sol';
const settings = {...defaultSettings, model, apiKey:'fixture', modelCapabilities:{[model]:'vision'},
  modelReasoning:{[model]:{protocol:'openai-effort', levels:['low'], value:'low'}}};
const tools = [{name:'read_pages', description:'Read pages', parameters:{type:'object', properties:{page:{type:'integer'}}}}];
const nativeCall = {type:'function_call', id:'fc_1', call_id:'call_p', name:'read_pages', arguments:'{"page":2}'};
const sealed = {type:'reasoning', id:'rs_1', encrypted_content:'opaque', summary:[]};
const output = [{type:'message', role:'assistant', content:[{type:'output_text', text:'Seven.'}]}];
const usage = {input_tokens:35, output_tokens:11, total_tokens:46, input_tokens_details:{cached_tokens:12}, output_tokens_details:{reasoning_tokens:5}};
function sse(events) {
  return new Response(events.map(e=>'data: '+JSON.stringify(e)+'\n\n').join(''),{headers:{'content-type':'text/event-stream'}});
}

test('official GPT preserves the paper prefix, pixels and native tool state across stateless Responses rounds', async () => {
  const messages = [{role:'system',content:'Paper reading rules'}, {role:'user',content:'Read page 2'}];
  const requests=[], visible=[];
  const fetchImpl = async (url, request) => {
    assert.equal(url, 'https://api.openai.com/v1/responses');
    requests.push(JSON.parse(request.body));
    return requests.length === 1
      ? Response.json({status:'completed',output:[sealed,nativeCall]})
      : sse([{type:'response.output_text.delta',delta:'Seven.'},{type:'response.completed',response:{status:'completed',output,usage}}]);
  };
  const first = await callModel(settings, messages, {fetchImpl,tools,returnTurn:true,maxTokens:768});
  assert.deepEqual(first.calls,[{id:'call_p',name:'read_pages',arguments:'{"page":2}'}]);
  const second = await callModel(settings, [...messages, first.assistant, {role:'tool',tool_call_id:'call_p',content:'seven'},
    {role:'user',content:[{type:'text',text:'Evidence'},{type:'image_url',image_url:{url:'data:image/png;base64,AA==',detail:'high'}}]}],
    {fetchImpl,tools,returnTurn:true,toolChoice:'none',onEvent:e=>visible.push(e)});
  const [start, finish]=requests;
  assert.deepEqual(start.input,messages);
  assert.equal(start.tools[0].name,'read_pages');
  assert.equal(start.tools[0].strict,false);
  assert.equal(start.max_output_tokens,768);
  assert.equal(start.store,false);
  assert.deepEqual(start.reasoning,{effort:'low'});
  assert.deepEqual(start.include,['reasoning.encrypted_content']);
  assert.deepEqual(finish.input.slice(0,4),[...messages,sealed,nativeCall]);
  assert.deepEqual(finish.input[4],{type:'function_call_output',call_id:'call_p',output:'seven'});
  assert.equal(finish.input[5].content[1].type,'input_image');
  assert.equal(finish.tool_choice,'none');
  assert.equal(finish.stream,true);
  assert.equal(Object.hasOwn(finish,'stream_options'),false);
  assert.equal(second.text,'Seven.');
  assert.deepEqual(visible,[{type:'text',delta:'Seven.'}]);
  assert.deepEqual(responseTurn({status:'completed',output,usage}).usage, {
    prompt_tokens:35, completion_tokens:11, total_tokens:46, prompt_tokens_details:{cached_tokens:12}, completion_tokens_details:{reasoning_tokens:5}
  });
});

test('Responses rejects incomplete or interrupted output and never substitutes a stored remote conversation', async () => {
  const json={status:'incomplete',incomplete_details:{reason:'max_output_tokens'},output,usage};
  await assert.rejects(callModel({...settings,extraBody:{previous_response_id:'old',conversation:'remote',instructions:'other',store:true}},
    [{role:'user',content:'question'}],{fetchImpl:async(_url,init)=>{
      const body=JSON.parse(init.body);
      assert.equal(body.store,false);
      for(const key of ['previous_response_id','conversation','instructions'])assert.equal(Object.hasOwn(body,key),false);
      return Response.json(json);
    }}),/output token limit/);
  await assert.rejects(readResponsesStream(sse([{type:'response.output_text.delta',delta:'partial'}]),()=>{}),/before completion/);
  await assert.rejects(readResponsesStream(sse([{type:'response.failed'}]),()=>{}),/reported an error/);
});

test('a GPT-6 alias on a compatible gateway keeps its existing chat protocol and budget', async () => {
  const reply = await callModel({...settings,baseUrl:'https://gateway.example/v1'}, [{role:'user',content:'Hello'}], {
    maxTokens:1024,
    fetchImpl:async (url,request) => {
      assert.equal(url,'https://gateway.example/v1/chat/completions');
      const body=JSON.parse(request.body);
      assert.equal(body.max_tokens,1024);
      assert.equal(body.reasoning_effort,'low');
      return Response.json({choices:[{message:{content:'OK'}}]});
    },
  });
  assert.equal(reply,'OK');
});
