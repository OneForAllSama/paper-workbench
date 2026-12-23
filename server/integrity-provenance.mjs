import { FormData as UndiciFormData } from 'undici';
import { hasConfiguredProxy, modelFetch } from './network.mjs';

// Fixed endpoints. Never reuse a general workbench profile, a custom provider
// URL or its key for a verification request.
const openaiUrl = 'https://api.openai.com/v1/content_provenance_checks';
const googleApi = 'https://aiplatform.googleapis.com/v1/projects/';
const maxFile = 20 * 1024 * 1024;
const maxResponse = 256 * 1024;
const png = Buffer.from('89504e470d0a1a0a','hex');
const jpeg = Buffer.from('ffd8ff','hex');
const levels = ['VERY_HIGH','HIGH','MEDIUM','LOW','VERY_LOW'];
const states = ['trusted','valid','invalid','not_present'];
const outcomes = ['VALID_MANIFEST','NOT_DETECTED','INVALID_MANIFEST','UNSUPPORTED_FORMAT'];
const creationTypes = new Set([
  'MEDIA_OF_UNKNOWN_PROVENANCE','BLANK_FILE','REAL_LIFE_CAPTURE',
  'REAL_LIFE_CAPTURE_WITH_IN_LINE_NON_GENAI_ENHANCEMENTS','REAL_LIFE_STITCHED_CAPTURE',
  'PARTLY_GENAI_CREATION','FULLY_GENAI_CREATION','NON_GENAI_DIGITAL_CREATION',
  'COMPOSITION_WHICH_MAY_CONTAIN_GENAI_CONTENT','DIGITAL_ART_WHICH_MAY_CONTAIN_GENAI_CONTENT',
  'SCREEN_CAPTURE_WHICH_MAY_CONTAIN_GENAI_CONTENT',
]);

function token(raw) {
  const value = raw?.trim();
  return value && /^[A-Za-z0-9._~+/-]{1,8192}={0,2}$/.test(value) ? value : null;
}

function openaiKey() {
  const env = process.env;
  if (env.PAPER_WORKBENCH_OPENAI_VERIFY_KEY?.trim()) return token(env.PAPER_WORKBENCH_OPENAI_VERIFY_KEY);
  const bases = [env.OPENAI_BASE_URL, env.OPENAI_API_BASE, env.OPENAI_API_BASE_URL];
  if (bases.some(base => base?.trim() && !/^https:\/\/api\.openai\.com(?:\/v1)?\/?$/.test(base.trim()))) return null;
  return token(env.OPENAI_API_KEY);
}

function googleConfig() {
  const project = process.env.GOOGLE_CLOUD_PROJECT?.trim();
  const key = token(process.env.GOOGLE_OAUTH_ACCESS_TOKEN);
  if (!key || !project || !/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/.test(project)) return null;
  return {key,project};
}

export function provenanceCapabilities() {
  return {openai:!!openaiKey(),google:!!googleConfig()};
}

// Only expose bounded text fields from the public schema. Never propagate an
// API error body, headers, response IDs, unknown manifest fields or secrets.
function label(value, key) {
  if (typeof value !== 'string' || value.length > 256 || value.includes(key) ||
      /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]|bearer\s|sk-[\w-]{10,}|ya29\./i.test(value)) return;
  return value.trim().slice(0,128) || undefined;
}

// https://developers.openai.com/api/docs/guides/content-provenance
function openaiResult(data,key) {
  if (data?.object !== 'content_provenance_check' || !Array.isArray(data.results)) return;
  const signals = [];
  for (const row of data.results) {
    if (!['c2pa','synthid'].includes(row?.type)) continue;
    if (!['detected','not_detected'].includes(row.outcome) || signals.some(x=>x.type===row.type)) return;
    const evidence = {type:row.type,outcome:row.outcome};
    if (row.type === 'c2pa') {
      if (!states.includes(row.validation_state)) return;
      if (row.outcome === 'detected' && !['valid','trusted'].includes(row.validation_state)) return;
      evidence.validation = row.validation_state;
      const issuer = label(row.issuer,key);
      if (issuer) evidence.issuer = issuer;
    }
    const model = label(row.model,key);
    if (model) evidence.model = model;
    signals.push(evidence);
  }
  if (signals.length) return {signals};
}

// https://docs.cloud.google.com/gemini/platform/models/safety/verify-ai
function googleResult(data,key) {
  const likelihood = levels.includes(data?.aiGeneratedLikelihood) ? data.aiGeneratedLikelihood : undefined;
  if (data?.c2pa != null && !Array.isArray(data.c2pa)) return;
  const signals = [];
  for (const item of data?.c2pa || []) {
    if (!outcomes.includes(item?.outcome)) continue;
    const evidence = {type:'c2pa',outcome:item.outcome};
    if (item.outcome === 'VALID_MANIFEST') {
      const manifest = item.manifest;
      if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) continue;
      const issuer = label(manifest.signerOrganization,key) || label(manifest.signerCommonName,key);
      if (issuer) evidence.issuer = issuer;
      if (Array.isArray(manifest.creationTypes)) {
        const types = [...new Set(manifest.creationTypes.filter(x=>creationTypes.has(x)))];
        if (types.length) evidence.creationTypes = types;
      }
    }
    signals.push(evidence);
    if (signals.length === 16) break;
  }
  if (likelihood || signals.length) return {...(likelihood && {likelihood}), signals};
}

async function readResult(response) {
  if (!response.body || Number(response.headers.get('content-length')) > maxResponse) {
    await response.body?.cancel();
    return;
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.byteLength;
    if (size > maxResponse) return;
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

// Called only for the one explicitly selected image. Transmit the exact bytes
// because re-encoding can strip credentials or degrade a watermark.
export async function verifyImage({provider,bytes,mime,fetchImpl=modelFetch,signal}) {
  if (!['openai','google'].includes(provider)) throw new TypeError('Unknown verification provider.');
  const unavailable = {provider,status:'unavailable'};
  const google = provider === 'google';
  const config = google ? googleConfig() : {key:openaiKey()};
  if (!config?.key) return {provider,status:'unconfigured'};
  const signature = mime === 'image/png' ? png : mime === 'image/jpeg' ? jpeg : null;
  if (!signature || !Buffer.isBuffer(bytes) || bytes.length > maxFile || bytes.length <= signature.length ||
      !bytes.subarray(0,signature.length).equals(signature)) return unavailable;
  try {
    signal?.throwIfAborted();
    const {key,project} = config;
    const url = google ? googleApi + project + '/locations/global/publishers/google/models/ai-content-detection:detectContent' : openaiUrl;
    const headers = {authorization:'Bearer '+key,accept:'application/json'};
    let body;
    if (google) {
      headers['content-type'] = 'application/json';
      headers['x-goog-user-project'] = project;
      body = JSON.stringify({content:{parts:[{inlineData:{mimeType:mime,data:bytes.toString('base64')}}]}});
    } else {
      // Undici's proxy fetch and Node's native fetch recognize different
      // FormData classes. Use the matching class so each sets its boundary.
      const Form = fetchImpl === modelFetch && hasConfiguredProxy(url) ? UndiciFormData : FormData;
      body = new Form();
      body.append('file', new Blob([bytes],{type:mime}), mime === 'image/png' ? 'figure.png' : 'figure.jpg');
    }
    const deadline = AbortSignal.timeout(30_000);
    const response = await fetchImpl(url,{method:'POST',headers,body,redirect:'error',
      signal:signal ? AbortSignal.any([signal,deadline]) : deadline});
    if (!response.ok || response.redirected) {
      await response.body?.cancel().catch(()=>{});
      if (response.status === 429) return {provider,status:'quota'};
      if ([401,403,404].includes(response.status)) return {provider,status:'denied'};
      return unavailable;
    }
    const data = await readResult(response);
    signal?.throwIfAborted();
    if (data?.error) return unavailable;
    const result = google ? googleResult(data,key) : openaiResult(data,key);
    return result ? {provider,status:'ok',...result} : unavailable;
  } catch {
    signal?.throwIfAborted();
    return unavailable;
  }
}
