// Fictional papers, scored by ssocean/Newborn_Article_Impact_Predict via Gradio, v2.1 on 2026-12-19.
// Fixture scores belong exclusively to this exact text and model version.
export const examples = [
  {
    "title": "Windowed Attention with Selective Memory Updates",
    "abstract": "We study long-context sequence modeling with a fixed memory budget. Our method combines local attention with a recurrent state that is updated only when tokens leave a sliding window. Across four synthetic retrieval benchmarks with contexts of up to 32,768 tokens, the method improves exact match by 6.2 percentage points over a compute-matched recurrent baseline. Ablations isolate the benefits of selective updates and identify failure cases when relevant passages are repeated.",
    "score": 0.5513,
    "rawScore": -0.7681
  },
  {
    "title": "An Audit of Evaluation Leakage in Document Retrieval",
    "abstract": "We introduce a benchmark with time-separated splits for long-document retrieval. We compare six retrieval systems across multiple collections and measure sensitivity to shared queries and duplicated passages. A human review of retrieved examples identifies cases where the nearest passage is lexically similar to the question but fails to support its answer. We discuss how the choice of evaluation split affects the ranking of systems.",
    "score": 0.3002,
    "rawScore": -1.7314
  },
  {
    "title": "A Pilot Study of Memory for Long Documents",
    "abstract": "We present a fictional example to test a local demonstration of academic paper scoring. Our hypothetical experiment compares several different strategies for selecting relevant passages from a long document. The evaluation uses artificial sentences generated from templates and a fixed budget for the number of tokens. No real research data or private documents are used in this example.",
    "score": 0.0038,
    "rawScore": -6.2656
  }
];
