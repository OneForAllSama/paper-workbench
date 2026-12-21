// Preserve native output items only inside the current tool loop. With store:false
// the next round needs the function call and its encrypted reasoning item together.
import { readSse } from '../shared/sse.mjs';
import { ApiError } from './network.mjs';

const turnItems = Symbol('OpenAI response output');

function inputItems(message) {
  if (message[turnItems]) return message[turnItems];
  if (message.role === 'tool') {
    return [{type:'function_call_output', call_id:message.tool_call_id, output:message.content}];
  }
  const content = Array.isArray(message.content) ? message.content.map(part => {
    if (part.type === 'text') return {type:message.role === 'assistant' ? 'output_text' : 'input_text', text:part.text};
    if (part.type === 'image_url') return {type:'input_image', image_url:part.image_url.url, detail:part.image_url.detail || 'auto'};
    throw new ApiError('Unsupported content in the OpenAI Responses request.');
  }) : message.content;
  return [{role:message.role, content}];
}

export function responsesBody(chat) {
  const {messages, tools, max_tokens, reasoning_effort, stream_options, ...options} = chat;
  const body = {...options, input:messages.flatMap(inputItems), max_output_tokens:max_tokens,
    store:false, include:['reasoning.encrypted_content']};
  // This workbench supplies its own paper, instructions and conversation history.
  for (const field of ['conversation', 'previous_response_id', 'instructions', 'prompt']) delete body[field];
  if (reasoning_effort) body.reasoning = {...options.reasoning, effort:reasoning_effort};
  if (tools) body.tools = tools.map(({type, function:definition}) => ({...definition, type, strict:false}));
  return body;
}

export function responseTurn(response) {
  const length = response?.status === 'incomplete' && response.incomplete_details?.reason === 'max_output_tokens';
  if (!length && (response?.status !== 'completed' || !Array.isArray(response.output))) {
    throw new ApiError('The model response did not complete. No incomplete result was saved.', 502);
  }
  const items = response.output || [];
  const content = items.filter(item => item.type === 'message').flatMap(item => item.content || [])
    .map(part => part.type === 'output_text' ? part.text : part.type === 'refusal' ? part.refusal : '').join('');
  const calls = items.filter(item => item.type === 'function_call')
    .map(item => ({id:item.call_id, type:'function', function:{name:item.name, arguments:item.arguments}}));
  const nativeUsage = response.usage;
  const usage = nativeUsage && {prompt_tokens:nativeUsage.input_tokens, completion_tokens:nativeUsage.output_tokens,
    total_tokens:nativeUsage.total_tokens, prompt_tokens_details:nativeUsage.input_tokens_details,
    completion_tokens_details:nativeUsage.output_tokens_details};
  return {choices:[{finish_reason:length ? 'length' : calls.length ? 'tool_calls' : 'stop',
    message:{role:'assistant', content, tool_calls:calls, [turnItems]:items}}], usage};
}

export async function readResponsesStream(response, emit, onActivity) {
  let size = 0;
  for await (const frame of readSse(response.body, onActivity)) {
    size += frame.data.length;
    if (size > 16_000_000) throw new ApiError('Model stream exceeded the response size limit.', 502);
    if (frame.data === '[DONE]') break;
    const event = JSON.parse(frame.data);
    if (event.type === 'response.completed' || event.type === 'response.incomplete') return responseTurn(event.response);
    if (event.type === 'response.failed' || event.type === 'error') throw new ApiError('The model stream reported an error.', 502);
    if (typeof event.delta !== 'string' || !event.delta) continue;
    if (event.type === 'response.output_text.delta' || event.type === 'response.refusal.delta') emit({type:'text', delta:event.delta});
    if (event.type === 'response.reasoning_summary_text.delta') emit({type:'reasoning', delta:event.delta});
  }
  throw new ApiError('The model stream ended before completion. No incomplete answer was saved.', 502);
}
