"""Charts for tour steps: Vega-Lite drawn from the program's values at the step's moment.

A field is an expression over the variables of the step's function at that moment (and {returned}, {raised}):
"score", "pos[breaks]", "(pos[:-1] + pos[1:]) / 2". The shortcuts make common charts; `vega` takes any Vega-Lite
spec with columns from expressions.

    chart.bars(y="score", rule="delta")                      a bar per item, a horizontal line at delta
    chart.line(y="loss", x="steps")                          a line
    chart.points(x="pos", y="level", color="window")         a scatter
    chart.track(x="pos", y="m / n", color="window", marks="pos[breaks]")    along a genome: values by position,
                                                             with vertical lines at the marks
    chart.heatmap(z="counts")                                a 2-D array
    chart.vega({...vega-lite...}, x="pos", y="score")        any spec; its data are the columns given

Every shortcut also takes `marks=` (vertical lines at these x values), `rule=` (a horizontal line at this y) and
`title=`. In a recording (tour.record), the chart is drawn for every frame, and the panel plays them.
"""
from __future__ import annotations

import ast
import builtins

LIMIT = 4000                    # the most points of a column drawn (more are thinned evenly)


class ChartError(Exception):
    pass


def _list(v) -> list:
    """A column as a list of plain numbers or strings (thinned to LIMIT)."""
    tolist = getattr(v, "tolist", None)
    if tolist is not None:
        v = tolist()
    if not isinstance(v, (list, tuple, range)):
        return [_plain(v)]
    v = list(v)
    if len(v) > LIMIT:
        step = -(-len(v) // LIMIT)
        v = v[::step]
    return [_plain(x) for x in v]


def _plain(x):
    if isinstance(x, (bool, int, float, str)) or x is None:
        return x
    item = getattr(x, "item", None)
    if item is not None:
        try:
            return item()
        except Exception:
            pass
    return str(x)


def _names(expr: str) -> set:
    try:
        tree = ast.parse(expr, mode="eval")
    except SyntaxError as e:
        raise ChartError(f"chart field {expr!r} is not a Python expression ({e.msg})")
    bound = set()                     # names a comprehension or lambda inside the expression defines for itself
    for n in ast.walk(tree):
        if isinstance(n, ast.comprehension):
            bound |= {t.id for t in ast.walk(n.target) if isinstance(t, ast.Name)}
        elif isinstance(n, ast.Lambda):
            bound |= {a.arg for a in n.args.args}
    return {n.id for n in ast.walk(tree) if isinstance(n, ast.Name)} - bound


class Chart:
    """A chart: its fields (expressions) and how they make a Vega-Lite spec."""

    def __init__(self, fields: dict, make, title=None):
        self.fields = {k: v for k, v in fields.items() if v is not None}
        self.make, self.title = make, title
        self.height = 180

    def names(self) -> set:
        """The variables its fields use (for checking them against the step's function)."""
        out = set()
        for expr in self.fields.values():
            out |= _names(expr)
        return out

    def evaluate(self, values: dict, globals_: dict) -> dict:
        out = {}
        for key, expr in self.fields.items():
            try:
                out[key] = eval(expr, {**globals_, **values})     # one namespace: comprehensions see the locals
            except Exception as e:
                raise ChartError(f"chart field {key}={expr!r} cannot be computed here: {type(e).__name__}: {e}")
        return out

    def spec(self, frames: list) -> dict:
        """The Vega-Lite spec for one moment (frames of one) or several (a recording, played by a frame slider)."""
        layers = None
        for i, cols in enumerate(frames):
            made = self.make(cols)
            if layers is None:
                layers = made
                for layer in layers:
                    layer["data"]["values"] = [dict(r, frame=i) for r in layer["data"]["values"]]
            else:
                for layer, new in zip(layers, made):
                    layer["data"]["values"].extend(dict(r, frame=i) for r in new["data"]["values"])
        spec = {"$schema": "https://vega.github.io/schema/vega-lite/v5.json", "width": "container", "height": self.height,
                "layer": layers}
        if self.title:
            spec["title"] = self.title
        if len(frames) > 1:
            # opens on the last frame (the finished picture); the axes hold every frame's values, so they stay still
            spec["params"] = [{"name": "frame", "value": len(frames) - 1,
                               "bind": {"input": "range", "min": 0, "max": len(frames) - 1, "step": 1, "name": "frame "}}]
            for layer in layers:
                layer.setdefault("transform", []).insert(0, {"filter": "datum.frame == frame"})
                for channel, enc in layer.get("encoding", {}).items():
                    field = enc.get("field")
                    seen = [r[field] for r in layer["data"]["values"] if r.get(field) is not None] if field else []
                    if not seen or channel not in ("x", "y"):
                        continue
                    if enc.get("type") == "quantitative":
                        lo, hi = min(seen), max(seen)
                        if channel == "y":
                            lo = min(lo, 0)
                        pad = (hi - lo) * 0.05 or 1
                        enc.setdefault("scale", {})["domain"] = [lo - (pad if channel == "x" or lo < 0 else 0), hi + pad]
                    else:
                        enc.setdefault("scale", {})["domain"] = sorted(set(seen), key=lambda v: (str(type(v)), v))
        return spec


def _decorations(cols: dict, xtitle: str) -> list:
    out = []
    if "marks" in cols:
        out.append({"data": {"values": [{"x": v} for v in _list(cols["marks"])]}, "mark": {"type": "rule", "color": "#e45756",
                    "strokeWidth": 2}, "encoding": {"x": {"field": "x", "type": "quantitative", "title": xtitle}}})
    if "rule" in cols:
        out.append({"data": {"values": [{"y": v} for v in _list(cols["rule"])]}, "mark": {"type": "rule", "strokeDash": [6, 3],
                    "strokeWidth": 2, "color": "#f2b705"}, "encoding": {"y": {"field": "y", "type": "quantitative"}}})
    return out


def _xy(cols: dict, fields: dict):
    y = _list(cols["y"]) if "y" in cols else None
    x = _list(cols["x"]) if "x" in cols else list(range(len(y or [])))
    if y is None:
        y = [0] * len(x)
    color = _list(cols["color"]) if "color" in cols else None
    rows = []
    for i in range(min(len(x), len(y)) if len(y) > 1 else len(x)):
        r = {"x": x[i], "y": y[i] if len(y) > 1 else y[0]}
        if color is not None:
            r["c"] = color[i] if len(color) > 1 else color[0]
        rows.append(r)
    return rows, fields.get("x", "index"), fields.get("y", "")


def _simple(mark: dict, fields: dict, title, kind="quantitative"):
    """A chart of one mark over x (quantitative, or ordinal for bars: a bar per item) and y (none: one strip)."""
    def make(cols):
        rows, xt, yt = _xy(cols, fields)
        enc = {"x": {"field": "x", "type": kind, "title": xt}}
        if fields.get("y"):
            enc["y"] = {"field": "y", "type": "quantitative", "title": yt}
        if any("c" in r for r in rows):
            enc["color"] = {"field": "c", "type": "nominal", "title": fields.get("color")}
        return [{"data": {"values": rows}, "mark": dict(mark, tooltip=True), "encoding": enc}] + _decorations(cols, xt)
    return Chart(fields, make, title)


def bars(y: str, x: str | None = None, color: str | None = None, rule: str | None = None, marks: str | None = None,
         title: str | None = None) -> Chart:
    return _simple({"type": "bar"}, {"y": y, "x": x, "color": color, "rule": rule, "marks": marks}, title, kind="ordinal")


def line(y: str, x: str | None = None, color: str | None = None, rule: str | None = None, marks: str | None = None,
         title: str | None = None) -> Chart:
    return _simple({"type": "line", "point": True}, {"y": y, "x": x, "color": color, "rule": rule, "marks": marks}, title)


def points(x: str, y: str, color: str | None = None, rule: str | None = None, marks: str | None = None,
           title: str | None = None) -> Chart:
    return _simple({"type": "point", "filled": True, "size": 70}, {"y": y, "x": x, "color": color, "rule": rule, "marks": marks}, title)


def track(x: str, y: str | None = None, color: str | None = None, marks: str | None = None, rule: str | None = None,
          title: str | None = None) -> Chart:
    """Values along a genome (x: positions): a tick per position at its value (or all at 0), coloured, with
    vertical lines at the marks."""
    c = _simple({"type": "tick", "orient": "vertical", "thickness": 3, "size": 18 if y is None else 10},
                {"x": x, "y": y, "color": color, "marks": marks, "rule": rule}, title)
    if y is None:
        c.height = 46                                # one strip along the genome
    return c


def heatmap(z: str, title: str | None = None) -> Chart:
    def make(cols):
        z_ = cols["z"]
        tolist = getattr(z_, "tolist", None)
        grid = tolist() if tolist else [list(r) for r in z_]
        rs = max(1, -(-len(grid) // 120))
        rows = []
        for i, row in enumerate(grid[::rs]):
            row = list(row)
            cs = max(1, -(-len(row) // 120))
            for j, v in enumerate(row[::cs]):
                rows.append({"r": i * rs, "c": j * cs, "v": _plain(v)})
        return [{"data": {"values": rows}, "mark": {"type": "rect", "tooltip": True},
                 "encoding": {"x": {"field": "c", "type": "ordinal", "axis": {"labels": False, "ticks": False}, "title": "column"},
                              "y": {"field": "r", "type": "ordinal", "axis": {"labels": False, "ticks": False}, "title": "row"},
                              "color": {"field": "v", "type": "quantitative", "title": z}}}]
    return Chart({"z": z}, make, title)


def vega(spec: dict, **columns: str) -> Chart:
    """Any Vega-Lite spec (one view, or a layer); its data are rows made from the columns given (expressions;
    a single value is repeated)."""
    import copy

    def make(cols):
        lists = {k: _list(v) for k, v in cols.items()}
        n = max((len(v) for v in lists.values()), default=0)
        rows = [{k: (v[i] if len(v) > 1 else v[0]) for k, v in lists.items()} for i in range(n)]
        s = copy.deepcopy(spec)
        s.pop("$schema", None)
        if "layer" in s:
            out = []
            for layer in s["layer"]:
                layer.setdefault("data", {"values": rows})
                out.append(layer)
            return out
        s["data"] = {"values": rows}
        return [s]
    return Chart(columns, make, spec.get("title"))


BUILTINS = set(dir(builtins))
