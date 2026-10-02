"""Check what an Antseed model ACTUALLY costs.

The Antseed desktop app labels models "free" based on the advertised peer
price. That label is unreliable: deepseek-v4-flash shows as free in the app
but every real completion comes back with a non-zero usage.estimated_cost.

This sends a real, tiny completion and reports the measured cost, so you can
check any model yourself instead of trusting a label.

Usage:
    python check_model.py                      # check the models in your picker
    python check_model.py deepseek-v4-flash     # check specific models
    python check_model.py --all                # probe every model the proxy offers
    python check_model.py -n 5 gpt-oss-120b     # 5 trials, spaced out
"""
import json
import sys
import time
import urllib.error
import urllib.request

BASE = "http://127.0.0.1:8377/v1"
BYOK = r"C:\Users\theen\.config\freebuff\byok\connections.json"


def post(payload, timeout=45):
    req = urllib.request.Request(
        BASE + "/chat/completions",
        data=json.dumps(payload).encode("utf-8"),
        headers={"Content-Type": "application/json", "Authorization": "Bearer sk-check"},
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return r.status, json.loads(r.read().decode("utf-8"))
    except urllib.error.HTTPError as e:
        return e.code, None
    except Exception:
        return 0, None


def check(model, trials, gap):
    """Return (verdict, detail)."""
    results = []
    for i in range(trials):
        status, body = post(
            {
                "model": model,
                "messages": [{"role": "user", "content": "Say OK"}],
                "max_tokens": 8,
            }
        )
        if status == 200 and body:
            cost = (body.get("usage") or {}).get("estimated_cost")
            results.append(("ok", 0 if cost is None else cost))
        else:
            results.append((status, None))
        if i < trials - 1:
            time.sleep(gap)

    if any(r[0] == 429 for r in results):
        return "RATE-LIMITED", "free peer is exhausted (429); usually recovers in ~1 min"
    if any(r[0] not in ("ok", 200) for r in results):
        codes = [r[0] for r in results]
        return "ERROR", f"http={codes}"
    costs = [r[1] for r in results]
    if any(c > 0 for c in costs):
        return "BILLED", f"~${max(costs):.9f} per call (min ${min(costs):.9f})"
    return "FREE", f"0 cost on all {trials} trial(s)"


def picker_models():
    try:
        with open(BYOK, encoding="utf-8") as f:
            conns = json.load(f)
    except Exception:
        return []
    return [
        c["model"]
        for c in conns
        if "127.0.0.1:8377" in (c.get("baseUrl") or "")
    ]


def all_models():
    try:
        with urllib.request.urlopen(BASE + "/models", timeout=30) as r:
            data = json.loads(r.read().decode("utf-8"))
    except Exception as e:
        print(f"could not reach proxy: {e}")
        return []
    return sorted(m["id"] for m in data.get("data", []) if m.get("type") == "text")


def main():
    argv = sys.argv[1:]
    trials, gap = 3, 3.0
    # Drop flags AND their values so "-n 5 gpt-oss" doesn't treat 5 as a model.
    skip_next = False
    args = []
    for a in argv:
        if skip_next:
            skip_next = False
            continue
        if a in ("-n", "--gap"):
            skip_next = True
            continue
        if a.startswith("-"):
            continue
        args.append(a)
    if "-n" in argv:
        trials = int(argv[argv.index("-n") + 1])
    if "--gap" in argv:
        gap = float(argv[argv.index("--gap") + 1])

    if "--all" in sys.argv:
        models = all_models()
        print(f"probing ALL {len(models)} text models - this takes a long time")
        print("and spends free-peer quota. Ctrl-C to stop.\n")
    elif args:
        models = args
    else:
        models = picker_models()
        if not models:
            print("no Antseed connections found in the picker; pass model names instead")
            return

    print(f"{'VERDICT':14} {'MODEL':26} DETAIL")
    print("-" * 84)
    tally = {}
    for m in models:
        verdict, detail = check(m, trials, gap)
        tally[verdict] = tally.get(verdict, 0) + 1
        print(f"{verdict:14} {m:26} {detail}")
        time.sleep(gap)

    print("\n" + "=" * 84)
    for k in ("FREE", "BILLED", "RATE-LIMITED", "ERROR"):
        if k in tally:
            print(f"  {k:14} {tally[k]}")
    print(
        "\nOnly the FREE ones belong in your picker. Run the plugin's sync with\n"
        '--only "<comma,separated,free,models>" to pin it.'
    )


if __name__ == "__main__":
    main()
