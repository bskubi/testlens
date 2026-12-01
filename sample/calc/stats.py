"""Untyped helpers, the way generated code often arrives."""


def normalize(values, method="minmax"):
    if not values:
        return []
    if method == "minmax":
        lo, hi = min(values), max(values)
        span = hi - lo
        if span == 0:
            return [0.0 for _ in values]
        return [(v - lo) / span for v in values]
    elif method == "zscore":
        m = mean(values)
        sd = (sum((v - m) ** 2 for v in values) / len(values)) ** 0.5
        return [(v - m) / sd for v in values]
    raise ValueError(f"unknown method {method}")


def mean(values):
    """The arithmetic mean.

    >>> mean([1, 2, 3])
    2.0
    """
    return sum(values) / len(values)


class Binner:
    def __init__(self, width):
        self.width = width

    def bin(self, records, key):
        out = {}
        for r in records:
            b = int(r[key] // self.width)
            out.setdefault(b, []).append(r)
        return out


def running_totals(values):
    total = 0
    for v in values:
        total += v
        yield total


def summarize(values, bins=3):
    import json
    import statistics
    from collections import Counter

    import numpy as np

    arr = np.asarray(values, dtype=float)
    q = np.percentile(arr, [25, 50, 75])
    counts = Counter(int(v) // bins for v in values)
    return json.dumps({"median": statistics.median(values), "iqr": float(q[2] - q[0]),
                       "common": counts.most_common(1)[0][0], "n": len(values),
                       "bins": len(Binner(bins).bin([{"v": v} for v in values], "v"))})
