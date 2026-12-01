"""Propose type annotations for a file's functions from the types observed in its tests (trace_tests.py, "types" mode).

    python annotate.py SPEC.json < SOURCE

SOURCE is the file's current text (it may have changed since the types were observed: functions are matched by
qualified name, not line). SPEC: {"functions": the trace's functions, "runtime": "3.12", "module": the file's module}.
Prints {"proposals": [...], "skipped": [...]}: for each parameter and result left unannotated, the annotation, the
edit inserting it (0-based line and character columns), where to show it as a hint, the imports it needs (as an
edit too), and what it was made from.

How observed types become one annotation (join):
  - bool with int is int, int with float is float, and with complex, complex (as PEP 484 allows int for float);
  - containers of one kind join their element types (list[int] with list[float] is list[float]; an empty list
    says nothing about its elements); tuples of one length join position by position, else tuple[X, ...];
  - classes join to their nearest common base other than object (numpy.float64 with float is float);
  - None with X is X | None; anything else is a union, and more than four alternatives is no proposal.
Names are written as the file imports them (np.ndarray after `import numpy as np`); a class not imported yet gets
`from module import Name`; collections.abc's Callable and Iterator likewise. Unions use X | Y on Python 3.10+, or
with `from __future__ import annotations`; Optional and Union otherwise.
"""
import ast
import io
import json
import sys
import tokenize

NUMERIC = ["bool", "int", "float", "complex"]
MAX_UNION = 4


# ---- joining observed types ----

def is_builtin(n: dict, name: str = None) -> bool:
    return n["k"] == "cls" and n["m"] == "builtins" and (name is None or n["n"] == name)


def flatten(nodes) -> list:
    out = []
    for n in nodes:
        if n is None:
            continue
        if n["k"] == "union":
            out.extend(flatten(n["a"]))
        else:
            out.append(n)
    return out


def join(nodes):
    """One type for several observed ones, or None (nothing known)."""
    nodes = flatten(nodes)
    if not nodes:
        return None
    none = any(n["k"] == "none" for n in nodes)
    nodes = [n for n in nodes if n["k"] != "none"]
    groups: dict = {}
    for n in nodes:
        k = n["k"]
        if k == "cls":
            k = "cls"
        groups.setdefault(k, []).append(n)
    parts = []
    for k, ns in groups.items():
        if k == "cls":
            parts.extend(join_classes(ns))
        elif k in ("list", "set", "frozenset"):
            elems = [n["a"][0] for n in ns if n.get("a")]
            e = join(elems)
            parts.append({"k": k, "a": [e] if e else []})
        elif k == "dict":
            full = [n for n in ns if n.get("a")]
            kk, vv = join([n["a"][0] for n in full]), join([n["a"][1] for n in full])
            parts.append({"k": "dict", "a": [kk, vv] if kk and vv else []})
        elif k == "tuple":
            fixed = [n for n in ns if not n.get("var")]
            lengths = {len(n["a"]) for n in fixed}
            if fixed and len(lengths) == 1 and len(fixed) == len(ns):
                parts.append({"k": "tuple", "a": [join([n["a"][i] for n in fixed]) or {"k": "any"} for i in range(lengths.pop())]})
            else:
                elems = [x for n in ns for x in (n["a"] if not n.get("var") else n["a"][:1])]
                e = join(elems)
                parts.append({"k": "tuple", "var": True, "a": [e] if e else []})
        elif k == "type":
            parts.append({"k": "type", "a": [x for x in join_classes([n["a"][0] for n in ns])][:1]})
        else:
            parts.append(ns[0])
    if len(parts) > MAX_UNION:
        return {"k": "toomany", "a": parts}
    if none:
        parts.append({"k": "none"})
    return parts[0] if len(parts) == 1 else {"k": "union", "a": parts}


def join_classes(ns) -> list:
    """Classes: the numeric tower, then a common base, else each one."""
    distinct = {(n["m"], n["n"]): n for n in ns}
    ns = list(distinct.values())
    if len(ns) == 1:
        return ns
    numeric = [n for n in ns if is_builtin(n) and n["n"] in NUMERIC]
    if len(numeric) > 1:                                      # int with float is float, wherever they occur
        top = max(NUMERIC.index(n["n"]) for n in numeric)
        widest = {"k": "cls", "m": "builtins", "n": NUMERIC[max(top, 1)], "mro": []}
        first = ns.index(numeric[0])
        ns = [n for n in ns if n not in numeric]
        ns.insert(first, widest)
        if len(ns) == 1:
            return ns
    chains = [[f"{n['m']}:{n['n']}"] + n.get("mro", []) for n in ns]
    for cand in chains[0]:
        if cand != "builtins:object" and all(cand in c for c in chains[1:]):
            m, _, name = cand.partition(":")
            return [{"k": "cls", "m": m, "n": name, "mro": []}]
    return ns


# ---- writing an annotation the way the file imports things ----

class Names:
    def __init__(self, tree: ast.Module, module: str, pipe: bool) -> None:
        self.module = module
        self.pipe = pipe
        self.aliases: dict = {}       # module -> the name it is imported as
        self.froms: dict = {}         # (module, name) -> the local name
        self.needed: dict = {}        # module -> [names] to import
        for node in tree.body:
            if isinstance(node, ast.Import):
                for a in node.names:
                    self.aliases.setdefault(a.name, a.asname or a.name)
            elif isinstance(node, ast.ImportFrom) and node.module and not node.level:
                for a in node.names:
                    self.froms[(node.module, a.name)] = a.asname or a.name

    def ref(self, module: str, name: str) -> str:
        """How the file can name module's `name` (a qualified name: Outer.Inner), importing it if it has to."""
        first, _, rest = name.partition(".")
        if module == "builtins":
            return name
        if module == self.module:
            return name
        if (module, first) in self.froms:
            return self.froms[(module, first)] + ("." + rest if rest else "")
        if module in self.aliases and "." not in self.aliases[module]:
            return f"{self.aliases[module]}.{name}"
        if module in self.aliases:
            return f"{module}.{name}"
        self.needed.setdefault(module, [])
        if first not in self.needed[module]:
            self.needed[module].append(first)
        return name

    def render(self, n: dict):
        k = n["k"]
        if k == "none":
            return "None"
        if k == "any":
            return self.ref("typing", "Any")
        if k == "cls":
            if "<locals>" in n["n"]:
                return None
            return self.ref(n["m"], n["n"])
        if k in ("list", "set", "frozenset"):
            if not n.get("a"):
                return k
            e = self.render(n["a"][0])
            return f"{k}[{e}]" if e else k
        if k == "dict":
            if not n.get("a"):
                return "dict"
            a, b = self.render(n["a"][0]), self.render(n["a"][1])
            return f"dict[{a}, {b}]" if a and b else "dict"
        if k == "tuple":
            if n.get("var"):
                e = self.render(n["a"][0]) if n.get("a") else None
                return f"tuple[{e}, ...]" if e else "tuple"
            items = [self.render(x) for x in n["a"]]
            if any(x is None for x in items):
                return "tuple"
            return f"tuple[{', '.join(items)}]" if items else "tuple[()]"
        if k == "type":
            e = self.render(n["a"][0]) if n.get("a") else None
            return f"type[{e}]" if e else "type"
        if k == "callable":
            return self.ref("collections.abc", "Callable")
        if k == "iterator":
            return self.ref("collections.abc", "Iterator")
        if k == "union":
            items = [self.render(x) for x in n["a"]]
            if any(x is None for x in items):
                return None
            items = sorted(set(items), key=lambda s: (s == "None", items.index(s)))
            if self.pipe:
                return " | ".join(items)
            if len(items) == 2 and "None" in items:
                return f"{self.ref('typing', 'Optional')}[{[i for i in items if i != 'None'][0]}]"
            return f"{self.ref('typing', 'Union')}[{', '.join(items)}]"
        return None

    def import_text(self) -> str:
        return "".join(f"from {m} import {', '.join(sorted(ns))}\n" for m, ns in sorted(self.needed.items()))


# ---- where annotations go ----

def char_col(line: str, byte_col: int) -> int:
    return len(line.encode("utf-8")[:byte_col].decode("utf-8", "replace"))


def qualnames(tree: ast.Module):
    """Every function with its qualified name as Python gives it (Class.method, outer.<locals>.inner)."""
    out = []

    def walk(node, prefix, in_class):
        for child in ast.iter_child_nodes(node):
            if isinstance(child, (ast.FunctionDef, ast.AsyncFunctionDef)):
                q = prefix + child.name
                out.append((q, child, in_class))
                walk(child, q + ".<locals>.", False)
            elif isinstance(child, ast.ClassDef):
                walk(child, prefix + child.name + ".", True)
            else:
                walk(child, prefix, in_class)
    walk(tree, "", False)
    return out


def close_paren(lines: list, node) -> tuple:
    """The (line, col) just after the ) closing a def's parameters."""
    start = node.lineno
    text = "".join(lines[start - 1:node.body[0].lineno])
    depth, seen = 0, False
    for tok in tokenize.generate_tokens(io.StringIO(text).readline):
        if tok.type == tokenize.OP and tok.string == "(":
            depth += 1
            seen = True
        elif tok.type == tokenize.OP and tok.string == ")":
            depth -= 1
            if seen and depth == 0:
                return start - 1 + tok.end[0] - 1, tok.end[1]
    return None


def main() -> int:
    with open(sys.argv[1]) as f:
        spec = json.load(f)
    source = sys.stdin.read()
    lines = source.splitlines(keepends=True)
    tree = ast.parse(source)
    major, minor = (int(x) for x in spec.get("runtime", "3.12").split(".")[:2])
    future = any(isinstance(n, ast.ImportFrom) and n.module == "__future__" and any(a.name == "annotations" for a in n.names)
                 for n in tree.body)
    pipe = (major, minor) >= (3, 10) or future
    by_name = {}
    for f in spec["functions"]:
        by_name.setdefault(f["func"], f)
        by_name.setdefault(f["name"], f)
    proposals, skipped = [], []

    for q, node, in_class in qualnames(tree):
        f = by_name.get(q) or (by_name.get(node.name) if sum(1 for x in qualnames(tree) if x[1].name == node.name) == 1 else None)
        if f is None:
            continue
        seen = f"seen in {f['calls']} call{'s' if f['calls'] != 1 else ''} over {len(f['tests'])} test{'s' if len(f['tests']) != 1 else ''}"
        args = node.args
        positional = args.posonlyargs + args.args
        defaults = dict(zip([a.arg for a in positional[len(positional) - len(args.defaults):]], args.defaults))
        defaults.update({a.arg: d for a, d in zip(args.kwonlyargs, args.kw_defaults) if d is not None})
        static = any(isinstance(d, ast.Name) and d.id == "staticmethod" for d in node.decorator_list)
        params = [(a, "pos") for a in positional] + ([(args.vararg, "star")] if args.vararg else []) + \
            [(a, "pos") for a in args.kwonlyargs] + ([(args.kwarg, "kwstar")] if args.kwarg else [])

        def propose(kind, name, observed, at, edit, default_none=False):
            names = Names(tree, spec.get("module", ""), pipe)
            nodes = [o[0] for o in observed]
            if default_none:
                nodes.append({"k": "none"})
            j = join(nodes)
            shown = Names(tree, spec.get("module", ""), pipe)
            seen_as = sorted(((shown.render(o[0]) or "?", o[1]) for o in observed), key=lambda x: (-x[1], x[0]))
            counts = ", ".join(f"{s} ×{c}" for s, c in seen_as)
            if j is None:
                skipped.append({"func": q, "name": name, "why": "never seen"})
                return
            if j["k"] == "toomany":
                skipped.append({"func": q, "name": name, "why": f"seen as {len(j['a'])} different types: {counts}"})
                return
            text = names.render(j)
            if text is None:
                skipped.append({"func": q, "name": name, "why": "a type that cannot be named here: " + counts})
                return
            imports = names.import_text()
            proposals.append({"func": q, "kind": kind, "name": name, "annotation": text, "observed": counts, "seen": seen,
                              "edit": edit(text), "hint": at, "imports": imports})

        for i, (a, kind) in enumerate(params):
            if a.annotation is not None or (i == 0 and kind == "pos" and in_class and not static and a.arg in ("self", "cls")):
                continue
            observed = f["params"].get(a.arg) or []
            line = lines[a.lineno - 1]
            l0, c_end = a.lineno - 1, char_col(line, a.end_col_offset)
            d = defaults.get(a.arg)
            if d is not None:
                dl = lines[d.lineno - 1]
                dc = char_col(dl, d.col_offset)
                none = isinstance(d, ast.Constant) and d.value is None

                def edit(text, l0=l0, c_end=c_end, d=d, dc=dc):
                    return {"line": l0, "col": c_end, "endLine": d.lineno - 1, "endCol": dc, "text": f": {text} = "}
                propose("param", a.arg, observed, {"line": l0, "col": c_end}, edit, default_none=none)
            else:
                def edit(text, l0=l0, c_end=c_end):
                    return {"line": l0, "col": c_end, "endLine": l0, "endCol": c_end, "text": f": {text}"}
                propose("param", a.arg, observed, {"line": l0, "col": c_end}, edit)

        if node.returns is None and f["calls"]:
            pos = close_paren(lines, node)
            if pos is None:
                continue
            pl, pc_bytes = pos
            pc = char_col(lines[pl], pc_bytes)
            if f["yields"] or (f["calls"] and not f["returns"] and any(isinstance(n, (ast.Yield, ast.YieldFrom)) for n in ast.walk(node))):
                names = Names(tree, spec.get("module", ""), pipe)
                j = join([o[0] for o in f["yields"]])
                inner = names.render(j) if j and j["k"] != "toomany" else None
                it = names.ref("collections.abc", "Iterator")
                text = f"{it}[{inner}]" if inner else it
                proposals.append({"func": q, "kind": "return", "name": "return", "annotation": text, "seen": seen,
                                  "observed": "yielded " + ", ".join(f"{names.render(o[0])} ×{o[1]}" for o in f["yields"]),
                                  "edit": {"line": pl, "col": pc, "endLine": pl, "endCol": pc, "text": f" -> {text}"},
                                  "hint": {"line": pl, "col": pc}, "imports": names.import_text()})
            elif f["returns"]:
                def edit(text, pl=pl, pc=pc):
                    return {"line": pl, "col": pc, "endLine": pl, "endCol": pc, "text": f" -> {text}"}
                propose("return", "return", f["returns"], {"line": pl, "col": pc}, edit)
            else:
                skipped.append({"func": q, "name": "return", "why": "it never returned (it raised " + ", ".join(f["raised"]) + ")"})

    # where imports go: after the module's docstring, __future__ imports and leading imports
    at = 0
    for n in tree.body:
        if (isinstance(n, ast.Expr) and isinstance(getattr(n, "value", None), ast.Constant) and isinstance(n.value.value, str) and at == 0) \
                or isinstance(n, (ast.Import, ast.ImportFrom)):
            at = n.end_lineno
        else:
            break
    print(json.dumps({"proposals": proposals, "skipped": skipped, "importLine": at, "pipe": pipe}))
    return 0


if __name__ == "__main__":
    sys.exit(main())
