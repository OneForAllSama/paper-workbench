// Manage only this checkout's optional loopback stack. No shell, user PDFs or API credentials.
import { execFileSync } from 'node:child_process';
import { appendFile, lstat, readFile } from 'node:fs/promises';
import { parseEnv, parseArgs } from 'node:util';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { verifyIntegrity } from './integrity-check.mjs';

const root = fileURLToPath(new URL('../',import.meta.url));
const envFile = fileURLToPath(new URL('../.env',import.meta.url));
const key = 'PAPER_WORKBENCH_METACHECK_URL';
const prefix = 'tools/integrity-experiment/';
async function config(file) {
  try {
    if (!(await lstat(file)).isFile()) throw Error('Use a regular, private .env file.');
    return parseEnv(await readFile(file,'utf8'));
  } catch (e) {
    if (e.code==='ENOENT') return {};
    throw e;
  }
}

export function settings(args, env, saved) {
  const {values,positionals} = parseArgs({args,allowPositionals:true,options:{port:{type:'string'},'no-config':{type:'boolean'}}});
  const action=positionals[0];
  if (positionals.length!==1 || !['up','down','check'].includes(action))
    throw Error('Usage: node scripts/metacheck.mjs up|down|check [--port 3838] [--no-config]');
  const configured = env[key] || saved[key];
  const match = configured?.match(/^http:\/\/127\.0\.0\.1:([1-9]\d{0,4})\/api\/check$/);
  if (configured && !match && !values.port) throw Error('Expected a local IPv4 Metacheck URL. Use an explicit --port for the managed stack.');
  const port = values.port ?? match?.[1] ?? '3838';
  if (!/^[1-9]\d{0,4}$/.test(port) || Number(port)>65535) throw Error('Invalid local Metacheck port.');
  const url = 'http://127.0.0.1:'+port+'/api/check';
  const persist = action==='up' && !values['no-config'];
  if (persist && [saved[key],env[key]].some(v=>v && v!==url))
    throw Error('An existing Metacheck URL differs. Check your environment or use --no-config.');
  return {action,port,url,persist};
}

export async function remember(file, url) {
  const existing=(await config(file))[key];
  if (existing === url) return;
  if (existing !== undefined) throw Error('The .env already defines '+key+'. Set it manually to '+url);
  await appendFile(file,'\n'+key+'='+url+'\n',{mode:0o600});
}

export function localEndpoint(value) {
  return /^(?:unix:\/\/\/|npipe:\/\/\/\/\.\/pipe\/)/i.test(value);
}

function docker(port) {
  // Use the caller's Docker context but never deploy against a remote engine.
  const check = (...args) => execFileSync('docker',args,{cwd:root,timeout:15000,encoding:'utf8'}).trim();
  const context = check('context','show');
  const endpoint = process.env.DOCKER_CONTEXT || !process.env.DOCKER_HOST ?
    check('context','inspect',context,'--format','{{.Endpoints.docker.Host}}') : process.env.DOCKER_HOST;
  if (!localEndpoint(endpoint)) throw Error('Choose a local Docker socket before running Metacheck.');
  const args = ['--host',endpoint,'compose','-f',prefix+'compose.yaml',
    '--project-name','paper-workbench-metacheck-'+port];
  const env={...process.env,PAPER_WORKBENCH_METACHECK_PORT:port,COMPOSE_DISABLE_ENV_FILE:'1'};
  delete env.DOCKER_CONTEXT;
  delete env.DOCKER_HOST;
  return (...command)=>execFileSync('docker',[...args,...command],{cwd:root,env,stdio:'inherit'});
}

export async function main(args) {
  const {action,port,url,persist} = settings(args,process.env,await config(envFile));
  if (action!=='check') {
    const compose = docker(port);
    if (action==='down') { compose('down'); return; }
    compose('config','--quiet');
    for (const service of ['gateway','grobid','metacheck']) {
      for (let n=1; ; n++) {
        try { compose('pull','--policy','missing',service); break; }
        catch (e) {
          if (n>=3 || e.signal) throw e;
          console.warn('Retrying '+service+' download ('+n+'/2)…');
          await delay(5000*n);
        }
      }
    }
    compose('up','-d','--pull','never','--wait','--wait-timeout','360');
  }
  process.env[key]=url;
  await verifyIntegrity({metacheck:true});
  if (persist) await remember(envFile,url);
  if (action==='up') console.log(persist ?
    'Local Metacheck is ready. Start or restart Paper Workbench to read .env.' : 'Set '+key+'='+url+' when starting Paper Workbench.');
}

if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch(error=>{
    console.error('Metacheck setup failed.',error.code==='ENOENT'?'Check Docker and Compose installation.':error.message);
    process.exitCode=1;
  });
}
