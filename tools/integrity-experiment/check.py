"""Optional mlscorecheck bridge for one binary test set, with no averaging."""
import contextlib
import json
import math
import sys


def check(data):
    from mlscorecheck.check.binary import check_1_testset_no_kfold

    p, n, eps = data["p"], data["n"], data["eps"]
    if not all(type(v) is int and v > 0 for v in (p, n)) or p + n > 1_000_000:
        raise ValueError("Invalid class counts")
    scores = {k: data[k] for k in ("acc", "sens", "spec")}
    if not all(type(v) in (int, float) and math.isfinite(v) and 0 <= v <= 1
               for v in [eps, *scores.values()]) or eps > 0.05:
        raise ValueError("Invalid score or tolerance")
    if (2 * eps * p + 2) * (2 * eps * n + 2) > 1_000_000:
        raise ValueError("Too many possible confusion matrices")
    result = check_1_testset_no_kfold(
        testset={"p": p, "n": n}, scores=scores, eps=float(eps)
    )
    flag = result["inconsistency"]
    if type(flag) is not bool:
        raise ValueError("Unexpected result from mlscorecheck")
    return flag


if __name__ == "__main__":
    with contextlib.redirect_stdout(sys.stderr):
        inconsistent = check(json.loads(sys.stdin.read(1024)))
    print(json.dumps({"inconsistent": inconsistent}))
