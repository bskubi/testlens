"""The outcomes of each function in a file: the different things a call of it can end up doing, for finding which
of them have an example (a test marked as one) that shows it.

    python outcomes.py FILE < TEXT

TEXT is the file's text (as the editor has it); FILE names it. Writes JSON:

    {"functions": [{"name", "def": line of the def, "start": first line (decorators included), "end",
                    "outcomes": [{"kind": "exit" | "branch" | "handler", "line", "to": (branch only) the line it goes
                                  to, negative for leaving the function, "label", "when": the conditions around
                                  it ("" if none), "code": the source line}]}]}

An outcome is one of:
  - exit: a return or raise statement, or a last line the function ends after. A test reaches it if it runs that
    line (the index's line data).
  - handler: an except clause's body. A test reaches it if it runs the body's first line.
  - branch: one way out of an if, while, for or match line (an arc, as coverage measures branches), kept only when
    no exit, handler or later branch line depends on it (is reached only through it). A branch that leads to a
    return is said by that return, and one that leads to an elif by the elif's own branches: every example of those
    takes it. What is left are the branches whose effect is not shown by another outcome, such as the last if of a
    chain that sets something and goes on. A test reaches it if it took that arc (the index's arc data).
    So an example of each outcome takes every branch of the function, both ways.

Coverage's parser gives the arcs, so they are the ones coverage records while indexing.
"""
import ast
import json
import sys

from _testlens_common import need

FUNCS = (ast.FunctionDef, ast.AsyncFunctionDef)
BRANCHING = (ast.If, ast.While, ast.For, ast.AsyncFor) + ((ast.Match,) if hasattr(ast, "Match") else ())   # match: 3.10


def short(text: str, n: int = 50) -> str:
    text = " ".join(text.split())
    return text if len(text) <= n else text[: n - 1] + "…"


def own_nodes(f):
    """The nodes of a function's body, not those of functions or classes defined inside it."""
    stack = list(f.body)
    while stack:
        n = stack.pop()
        yield n
        for c in ast.iter_child_nodes(n):
            if not isinstance(c, FUNCS + (ast.ClassDef, ast.Lambda)):
                stack.append(c)


def analyze(text: str, filename: str) -> list:
    from coverage.parser import PythonParser

    tree = ast.parse(text)
    parser = PythonParser(text=text, filename=filename)
    parser.parse_source()
    arcs = parser.arcs()
    lines = text.split("\n")

    def seg(node) -> str:
        return short(ast.get_source_segment(text, node) or "")

    def code(line: int) -> str:
        return lines[line - 1].strip() if 0 < line <= len(lines) else ""

    funcs = sorted((n for n in ast.walk(tree) if isinstance(n, FUNCS)), key=lambda f: f.end_lineno - f.lineno, reverse=True)
    owner = {}
    for f in funcs:                                   # outer functions first: an inner one takes its own lines over
        for line in range(f.body[0].lineno, f.end_lineno + 1):
            owner[line] = f
    out = []
    for f in sorted(funcs, key=lambda f: f.lineno):
        start = min([d.lineno for d in f.decorator_list] + [f.lineno])
        exit_to = {-f.lineno, -start}
        owned = {line for line, o in owner.items() if o is f}
        nodes = list(own_nodes(f))
        parent = {}
        for n in [f] + nodes:
            for field, value in ast.iter_fields(n):
                for c in value if isinstance(value, list) else [value]:
                    if isinstance(c, ast.AST):
                        parent[c] = (n, field)

        def when(node) -> str:
            """The conditions a statement runs under, from the statements around it in the function, outermost
            first (the three innermost): `a` and not `b` and it caught `ValueError`."""
            conds, child = [], node
            while child in parent and parent[child][0] is not f:
                p, field = parent[child]
                if isinstance(p, ast.If) and field == "body":
                    conds.append(f"`{seg(p.test)}`")
                elif isinstance(p, ast.If) and field == "orelse" and not (len(p.orelse) == 1 and p.orelse[0] is child and isinstance(child, ast.If)):
                    conds.append(f"not `{seg(p.test)}`")           # an elif says its own test
                elif isinstance(p, ast.While) and field == "body":
                    conds.append(f"`{seg(p.test)}`")
                elif isinstance(p, (ast.For, ast.AsyncFor)) and field == "body":
                    conds.append(f"looping over `{seg(p.iter)}`")
                elif isinstance(p, ast.ExceptHandler):
                    conds.append(f"it caught `{seg(p.type)}`" if p.type is not None else "it caught an exception")
                elif hasattr(ast, "match_case") and isinstance(p, ast.match_case):
                    conds.append(f"case `{seg(p.pattern)}`")
                child = p
            conds.reverse()
            return ("when " + " and ".join(conds[-3:])) if conds else ""
        generator = any(isinstance(n, (ast.Yield, ast.YieldFrom)) for n in nodes)
        ends = "finishes" if generator else "returns"
        at = {}                                       # line -> the statements starting there, outermost first
        for n in sorted((n for n in nodes if isinstance(n, ast.stmt)), key=lambda n: (n.lineno, -n.end_lineno)):
            at.setdefault(n.lineno, []).append(n)
        dests: dict = {}
        for a, b in arcs:
            if a in owned and (b > 0 and b in owned or b in exit_to):
                dests.setdefault(a, set()).add(b)
        branch_lines = {a for a, d in dests.items() if len(d) > 1}

        body = f.body
        if body and isinstance(body[0], ast.Expr) and isinstance(getattr(body[0], "value", None), ast.Constant) \
                and isinstance(body[0].value.value, str):
            body = body[1:]
        entry = body[0].lineno if body else None

        def reach(skip=None) -> set:
            seen, todo = set(), [entry] if entry else []
            while todo:
                a = todo.pop()
                if a in seen:
                    continue
                seen.add(a)
                for b in dests.get(a, ()):
                    if b > 0 and (a, b) != skip:
                        todo.append(b)
            return seen

        outcomes = []
        for line in sorted(owned):
            if line in branch_lines:
                continue
            stmts = at.get(line, [])
            ret = next((s for s in stmts if isinstance(s, ast.Return)), None)
            rai = next((s for s in stmts if isinstance(s, ast.Raise)), None)
            if ret is not None:
                label = f"{ends} {seg(ret.value)}" if ret.value is not None and not generator else f"{ends}" + ("" if generator else " None")
            elif rai is not None:
                label = f"raises {seg(rai.exc)}" if rai.exc is not None else "raises again the exception it caught"
            elif any(b in exit_to for b in dests.get(line, ())):
                label = f"{ends}" + ("" if generator else " None") + f" (after line {line})"
            else:
                continue
            stmt = ret or rai or (stmts[0] if stmts else None)
            outcomes.append({"kind": "exit", "line": line, "label": label, "when": when(stmt) if stmt else "", "code": code(line)})
        exits = {o["line"] for o in outcomes}
        for n in nodes:
            if isinstance(n, ast.ExceptHandler) and n.body and n.body[0].lineno not in exits:   # else the exit says it
                what = f"catches {seg(n.type)}" if n.type is not None else "catches any exception"
                outcomes.append({"kind": "handler", "line": n.body[0].lineno, "label": what, "when": when(n), "code": code(n.lineno)})

        full = reach()
        targets = [t for t in [o["line"] for o in outcomes] + sorted(branch_lines) if t in full]
        for b_line in sorted(branch_lines):
            node = next((s for s in at.get(b_line, []) if isinstance(s, BRANCHING)), None)
            first = node.body[0].lineno if node is not None and getattr(node, "body", None) else None

            def label(to: int) -> str:
                if isinstance(node, (ast.If, ast.While)):
                    s = f"`{seg(node.test)}` is {'true' if to == first else 'false'}"
                elif isinstance(node, (ast.For, ast.AsyncFor)):
                    s = f"`for {seg(node.target)} in {seg(node.iter)}` " + ("runs its body" if to == first else "ends")
                elif node is not None and hasattr(ast, "Match") and isinstance(node, ast.Match):
                    case = next((c for c in node.cases if to in (c.pattern.lineno, c.body[0].lineno)), None)
                    s = f"case `{seg(case.pattern)}` matches" if case is not None else "no case matches"
                else:
                    s = f"line {b_line} goes on to line {to}" if to > 0 else f"line {b_line} leaves the function"
                return s + (f", then it {ends}" if to < 0 else "")

            def order(to: int):
                return (0 if to == first else 1, to if to > 0 else 10 ** 9)

            for to in sorted(dests[b_line], key=order):
                if to > 0:
                    without = reach((b_line, to))
                    if any(t not in without for t in targets if t != b_line):
                        continue                      # an exit, a handler or a later branch depends on it: they show it
                outcomes.append({"kind": "branch", "line": b_line, "to": to, "label": label(to), "when": when(node) if node else "",
                                 "code": code(b_line)})
        outcomes.sort(key=lambda o: (o["line"], o.get("to", 0) < 0))
        out.append({"name": f.name, "def": f.lineno, "start": start, "end": f.end_lineno, "outcomes": outcomes})
    return out


def main() -> int:
    need("coverage")
    text = sys.stdin.read()
    try:
        functions = analyze(text, sys.argv[1])
    except SyntaxError as e:
        json.dump({"functions": [], "error": f"the file does not parse: {e.msg} (line {e.lineno})"}, sys.stdout)
        return 0
    json.dump({"functions": functions}, sys.stdout)
    return 0


if __name__ == "__main__":
    sys.exit(main())
