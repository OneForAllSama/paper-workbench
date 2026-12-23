import assert from "node:assert/strict";
import dns from "node:dns/promises";
import test from "node:test";
import { searchArxiv } from "../server/ingest.mjs";
import { secureDownload, publicLookup, validatePublicUrl } from "../server/network.mjs";

const feed = `<feed><entry><id>https://arxiv.org/abs/2601.12345</id>
  <title>Example research article</title><summary>Abstract</summary></entry></feed>`;

function offline(t, lookup = async () => {
  throw Object.assign(new Error("DNS failed"), { code: "ENOTFOUND" });
}) {
  const previous = process.env;
  process.env = { ...previous, https_proxy: "http://proxy.invalid:8080", no_proxy: "", NO_PROXY: "" };
  delete process.env.DNS_OVER_HTTPS_URL;
  delete process.env.PAPER_WORKBENCH_ARXIV_DNS_URL;
  t.after(() => { process.env = previous; });
  t.mock.method(dns, "lookup", lookup);
}

test("arXiv metadata retries host lookup via the configured proxy only at the fixed endpoint", async t => {
  offline(t);
  const query = 'https://example.org/#x?user=me&max_results=900';
  let request;
  const papers = await searchArxiv(query, secureDownload, async (href, options) => {
    request = { url: new URL(href), options };
    return new Response(feed);
  });
  assert.equal(papers[0].arxivId, "2601.12345");
  const { url, options } = request;
  assert.equal(url.origin + url.pathname, "https://export.arxiv.org/api/query");
  assert.equal(url.searchParams.get("search_query"), `all:"${query}"`);
  assert.deepEqual(url.searchParams.getAll("max_results"), ["15"]);
  assert.equal(url.hash, "");
  assert.equal(options.method, "GET");
  assert.equal(options.redirect, "error");
  assert.ok(options.signal instanceof AbortSignal);
  assert.equal(options.headers.authorization, undefined);
});

test("arXiv respects proxy exclusions, custom downloaders, and normal URL validation", async t => {
  offline(t);
  const retry = t.mock.fn();
  process.env.no_proxy = ".arxiv.org";
  await assert.rejects(searchArxiv("paper", secureDownload, retry), /hostname could not be resolved/);
  process.env.no_proxy = "";
  const custom = async () => ({ buffer: Buffer.from(feed) });
  assert.equal((await searchArxiv("paper", custom, retry)).length, 1);
  await assert.rejects(secureDownload("https://example.org/"), /hostname could not be resolved/);
  assert.equal(retry.mock.callCount(), 0);
});

test("private and mixed DNS answers never trigger an arXiv proxy retry", async t => {
  offline(t, async () => [{ address: "8.8.8.8", family: 4 }, { address: "127.0.0.1", family: 4 }]);
  const retry = t.mock.fn();
  await assert.rejects(searchArxiv("paper", secureDownload, retry), /Private and reserved/);
  assert.equal(retry.mock.callCount(), 0);
});

test("arXiv proxy rejects redirects and oversized bodies with or without a length header", async t => {
  offline(t);
  const search = response => searchArxiv("paper", secureDownload, async () => response);
  await assert.rejects(search(Response.redirect("https://example.org/")), { status: 502 });
  await assert.rejects(search(new Response(feed, { headers: { "content-length": "3145729" } })), { status: 413 });
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(new Uint8Array(3 * 1024 * 1024));
      controller.enqueue(new Uint8Array(1));
      controller.close();
    },
  });
  await assert.rejects(search(new Response(body)), { status: 413 });
});

test("arXiv retry uses the original time budget and reports timeouts", async t => {
  offline(t);
  let timeout;
  t.mock.method(AbortSignal, "timeout", ms => {
    timeout = ms;
    return AbortSignal.abort();
  });
  await assert.rejects(searchArxiv("paper", secureDownload, async (_, { signal }) => {
    signal.throwIfAborted();
  }), { status: 504 });
  assert.ok(timeout > 0 && timeout <= 25_000);
});

test("arXiv-only DNS is opt-in and still rejects reserved and mixed answers", async t => {
  const fallback = [{address:"93.184.216.34",family:4}];
  offline(t, async () => fallback);
  let blocked = false;
  const urls = [];
  const lookup = (host, options) => publicLookup(host, options, async href => {
    const url = new URL(href);
    urls.push(url);
    assert.equal(url.origin,"https://resolver.example");
    assert.equal(url.searchParams.get("name"),host);
    return Response.json({Answer:url.searchParams.get("type")==="A"?
      [{type:1, data:"93.184.216.34"}, ...(blocked?[{type:1, data:"198.18.0.1"}]:[])]:[]});
  });
  await validatePublicUrl("https://arxiv.org/",lookup);
  process.env.PAPER_WORKBENCH_ARXIV_DNS_URL="https://resolver.example/dns-query";
  for(const url of ["https://notarxiv.org/","https://arxiv.org.example/","https://example.org/"]){
    await validatePublicUrl(url,lookup);
  }
  assert.equal(urls.length,0);
  await validatePublicUrl("https://export.arxiv.org/api/query?search_query=private",lookup);
  await validatePublicUrl("https://arxiv.org/pdf/2405.18425v2",lookup);
  assert.equal(urls.length,4);
  assert.ok(urls.every(url=>!url.href.includes("private")&&!url.href.includes("2405.")));
  blocked=true;
  await assert.rejects(validatePublicUrl("https://arxiv.org/",lookup),{code:"SOURCE_ADDRESS_BLOCKED"});
});
