// Explicit, opt-in smoke test. Never opens the library or reads a user's papers.
import { impactTarget, naipFetch, predictImpact } from '../server/naip.mjs';

const sample = {
  title: 'A Synthetic Test for Document Retrieval',
  abstract: [
    'This synthetic example illustrates how to test a paper ranking interface without using any private documents.',
    'It describes a hypothetical comparison between two retrieval methods on a collection of generated passages.',
    'A query asks for a fact near the beginning of each passage.',
    'The example contains no experimental results and makes no claims about either method.',
  ].join(' '),
};
const custom = impactTarget().kind !== 'space';
try {
  console.log('NAIP v1 ·', custom ? 'self-hosted' : process.env.PAPER_WORKBENCH_NAIP_TOKEN?.trim() ? 'with Hugging Face token' : 'anonymous');
  // Show only the fixed path and status. Do not log headers, IDs, or provider text.
  const fetchImpl = async (url, options) => {
    const response = await naipFetch(url, options);
    console.log(options.method, new URL(url).pathname, response.status);
    return response;
  };
  const {score, rawScore} = await predictImpact(sample, {fetchImpl});
  console.log('NAIP v1 · synthetic example', {score, rawScore});
} catch (error) {
  console.error('NAIP v1', error.code, error.message);
  if (error.status === 429) console.error(custom ? '自托管 API 请求受限。' : 'ZeroGPU 配额或服务队列受限，请稍后重试。');
  if ([401, 403].includes(error.status)) console.error(custom ? '请检查自托管 API 密钥。' : '请检查 Hugging Face 令牌及其调用 Spaces 的权限。');
  process.exitCode = 1;
}
