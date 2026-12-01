"""For top-level module names, what is needed to find their documentation: whether each is the standard library, and
otherwise its distribution, the installed version and the URLs its metadata gives.

    python docs_info.py MODULE [MODULE ...]

prints {"python": "3.12", "modules": {name: {"stdlib": true} | {"stdlib": false, "dist", "version",
"urls": [[label, url], ...]} | {"stdlib": false, "dist": null}}}
"""
import importlib.metadata as md
import json
import sys


def distributions() -> dict:
    try:
        return md.packages_distributions()
    except AttributeError:                                  # Python < 3.10
        out: dict = {}
        for d in md.distributions():
            top = (d.read_text("top_level.txt") or "").split()
            for m in top:
                out.setdefault(m, []).append(d.metadata["Name"])
        return out


def main() -> int:
    stdlib = set(getattr(sys, "stdlib_module_names", ())) | set(sys.builtin_module_names) | {"builtins"}
    owners = distributions()
    out = {}
    for m in sys.argv[1:]:
        if m in stdlib:
            out[m] = {"stdlib": True}
            continue
        names = owners.get(m) or []
        if not names:
            out[m] = {"stdlib": False, "dist": None}
            continue
        try:
            d = md.distribution(names[0])
        except md.PackageNotFoundError:
            out[m] = {"stdlib": False, "dist": None}
            continue
        meta = d.metadata
        urls = []
        for v in meta.get_all("Project-URL") or []:
            label, _, url = v.partition(",")
            urls.append([label.strip(), url.strip()])
        if meta.get("Home-page"):
            urls.append(["Home-page", meta["Home-page"]])
        out[m] = {"stdlib": False, "dist": meta["Name"], "version": d.version, "urls": urls}
    print(json.dumps({"python": f"{sys.version_info[0]}.{sys.version_info[1]}", "modules": out}))
    return 0


if __name__ == "__main__":
    sys.exit(main())
