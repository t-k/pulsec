#!/usr/bin/env python3
"""Refuse new handwritten C in pulsec that carries no formal proof.

Every handwritten C function in native/ and packages/ (excluding generated/, test/, bench/, vendor/) is one of:

  proved     registered in scripts/verify-pal.sh or scripts/verify-check-core.sh (PAL + F*/Pulse)
  excepted   listed in verification/unproved-c.tsv with the reason it has no contract and what checks it instead
  legacy     listed in verification/unproved-c-legacy.txt: pre-existing before this gate

The legacy list only shrinks. A function that was proved, renamed, moved, or removed leaves it with --prune.
"""

import argparse
from collections import Counter
import os
from pathlib import Path
import re
import subprocess
import sys

ROOT = Path(__file__).resolve().parents[1]
PAL_REGISTRY = "scripts/verify-pal.sh"
FORMAL_WORKFLOW = ".github/workflows/formal.yml"
EXCEPTIONS = "verification/unproved-c.tsv"
LEGACY = "verification/unproved-c-legacy.txt"
COMMENTS = r'/\*.*?\*/|//[^\n]*|"(?:\\.|[^"\\\n])*"|\'(?:\\.|[^\'\\\n])*\''
DIRECTIVE = re.compile(r"[ \t]*#[ \t]*(\w+)(?:\\\n|[^\n])*", re.S)
LINE = re.compile(r"^[ \t]*#(?:\\\n|[^\n])*", re.M)
INCLUDE = re.compile(r'^[ \t]*#[ \t]*include[ \t]*"(?:[^"\n]*/)?([^"/\n]+)"', re.M)
NOT_A_NAME = {"__attribute__", "_Alignas", "_Static_assert", "__declspec"}


def conditionals(text):
    directives = [(m.start(), m.end(), (DIRECTIVE.match(m[0]) or [0, ""])[1]) for m in LINE.finditer(text)]
    places, sizes, stack = {}, {}, []
    for start, _, word in directives:
        if word in ("if", "ifdef", "ifndef"):
            places[start] = (start, 0, stack[-1] if stack else None)
            sizes[start] = 1
            stack.append(start)
        elif word in ("elif", "else") and stack:
            group, index, outer = places[stack.pop()]
            places[start] = (group, index + 1, outer)
            sizes[group] += 1
            stack.append(start)
        elif word == "endif" and stack:
            stack.pop()
    return directives, places, sizes


def branch(text, chosen, inner=None):
    directives, places, sizes = conditionals(text)
    wanted = {}
    while inner is not None:
        group, index, inner = places[inner]
        wanted[group] = index
    kept, stack, position = [], [], 0
    for start, end, word in directives:
        if all(stack):
            kept.append(text[position:start])
        position = end
        if word in ("if", "ifdef", "ifndef", "elif", "else") and start in places:
            group, index, _ = places[start]
            if group != start:
                stack.pop()
            stack.append(index == wanted.get(group, min(chosen, sizes[group] - 1)))
        elif word == "endif" and stack:
            stack.pop()
    kept.append(text[position:])
    return "\n".join(kept)


def definitions(text, path):
    braces = parens = groups = 0
    name, candidate, found, assigned, previous = None, None, [], False, ""
    for token in re.finditer(r"[A-Za-z_]\w*|[{}();=*]", text):
        word = token[0]
        if word == "{":
            if braces == 0 and parens == 0 and name and not assigned:
                found.append(name)
            braces += 1
        elif word == "}":
            braces -= 1
            if braces < 0:
                sys.exit(f"check-proved-c: the braces of {path} do not match")
        if braces or word in "{};":
            if not braces:
                name, candidate, groups, assigned = None, None, 0, False
        elif word == "(":
            if name is None and candidate not in NOT_A_NAME and (parens == 0 or (parens == 1 and candidate)):
                name = candidate
            groups += parens == 0
            parens += 1
        elif word == ")":
            parens -= 1
            candidate = None if parens else candidate
        elif word == "*" and previous == "(" and parens == 1 and groups == 1:
            name = candidate = None
        elif word == "=":
            assigned = assigned or parens == 0
        elif word != "*" and (parens == 0 or name is None):
            candidate = word
        previous = word
    if braces:
        sys.exit(f"check-proved-c: the braces of {path} do not match")
    return found


def functions(source, path="the source"):
    text = re.sub(COMMENTS, " ", source, flags=re.S)
    # Strip C++ extern "C" wrapper guards (string literals are already replaced by spaces above).
    text = re.sub(r'#[ \t]*ifdef[ \t]+__cplusplus[^\n]*\n[ \t]*extern[ \t]+\{[ \t]*\n[ \t]*#[ \t]*endif', "", text)
    text = re.sub(r'#[ \t]*ifdef[ \t]+__cplusplus[^\n]*\n[ \t]*\}[ \t]*\n[ \t]*#[ \t]*endif', "", text)
    places = conditionals(text)[1]
    views = [(chosen, None) for chosen in range(1 + max((index for _, index, _ in places.values()), default=0))]
    views += [(index, start) for start, (_, index, outer) in places.items() if outer is not None]
    found = []
    for view in views:
        found += [name for name in definitions(branch(text, *view), path) if name not in found]
    return found


def scan_files(include_generated=False):
    files = subprocess.check_output(
        ["git", "ls-files", "-co", "--exclude-standard", "native", "packages"],
        cwd=ROOT,
        text=True,
    )
    out = set()
    for path in files.splitlines():
        if not path.endswith((".c", ".h")):
            continue
        if any(seg in path for seg in ("/test/", "/bench/", "/vendor/")):
            continue
        is_gen = "/generated/" in path
        if is_gen != include_generated:
            continue
        full = ROOT / path
        if not full.is_file():
            continue
        for name in functions(full.read_text(errors="replace"), path):
            out.add((path, name))
    return out


def header_index():
    by_name = {}
    files = subprocess.check_output(
        ["git", "ls-files", "-co", "--exclude-standard", "native", "packages"],
        cwd=ROOT,
        text=True,
    )
    for p in files.splitlines():
        if p.endswith(".h") and not any(seg in p for seg in ("/test/", "/bench/", "/vendor/")):
            by_name.setdefault(Path(p).name, []).append(p)
    return by_name


def included(path, by_name):
    seen, waiting = set(), [path]
    while waiting:
        cur = waiting.pop()
        file = ROOT / cur
        for name in INCLUDE.findall(file.read_text(errors="replace")) if file.is_file() else ():
            for header in by_name.get(name, ()):
                if header not in seen:
                    seen.add(header)
                    waiting.append(header)
    return seen


def ci_pal_shards():
    wf = ROOT / FORMAL_WORKFLOW
    if not wf.is_file():
        sys.exit(f"check-proved-c: missing {FORMAL_WORKFLOW}")
    m = re.search(r"shard:\s*\[([^\]]+)\]", wf.read_text())
    if not m:
        sys.exit(f"check-proved-c: could not parse matrix.shard in {FORMAL_WORKFLOW}")
    return {s.strip().strip("'\"") for s in m.group(1).split(",") if s.strip()}


def proved(all_functions):
    found = set()
    by_name = header_index()
    inc_cache = {}
    valid_shards = ci_pal_shards()

    def resolve_fn(hint_path, fn_name):
        if hint_path and (hint_path, fn_name) in all_functions:
            return {(hint_path, fn_name)}
        # If hint_path is a basename (header wrapper label from verify-pal.sh)
        if hint_path and "/" not in hint_path:
            direct = {(p, fn_name) for p in by_name.get(hint_path, ()) if (p, fn_name) in all_functions}
            if direct:
                return direct
            matches = set()
            for p in by_name.get(hint_path, ()):
                for h in included(p, by_name):
                    if (h, fn_name) in all_functions:
                        matches.add((h, fn_name))
            if matches:
                return matches
        if hint_path and (ROOT / hint_path).is_file():
            if hint_path not in inc_cache:
                inc_cache[hint_path] = included(hint_path, by_name)
            places = {(h, fn_name) for h in inc_cache[hint_path]} & all_functions
            if places:
                return places
        sys.exit(f"check-proved-c: registered for PAL but not found in {hint_path} (or its headers): {fn_name}")

    # Single CI-executed source of truth: scripts/verify-pal.sh
    pal_sh = ROOT / PAL_REGISTRY
    if not pal_sh.is_file():
        sys.exit(f"check-proved-c: missing {PAL_REGISTRY}")
    text = re.sub(r"(?m)(^|[ \t])#.*$", "", pal_sh.read_text().replace("\\\n", " "))
    for shard, label, src, rest in re.findall(
        r'register_kernel\s+([A-Za-z0-9_-]+)\s+"([^"]+)"\s+"([^"]+)"([^\n&;]+)', text
    ):
        if shard not in valid_shards:
            sys.exit(
                f"check-proved-c: unknown PAL shard '{shard}' for '{label}' "
                f"(not in {FORMAL_WORKFLOW} matrix.shard: {sorted(valid_shards)})"
            )
        hint = src if not src.startswith("$") else label.split("#", 1)[0]
        for fn in rest.split():
            found |= resolve_fn(hint, fn)

    return found


def read_legacy(text):
    return {tuple(line.split("\t")) for line in text.splitlines() if line and not line.startswith("#")}


def legacy_before():
    def git(*command):
        return subprocess.run(["git", *command], cwd=ROOT, capture_output=True, text=True)

    for ref in ("main", "origin/main"):
        base = git("merge-base", "HEAD", ref)
        if base.returncode == 0:
            break
    else:
        return None
    commit = base.stdout.strip()
    if commit == git("rev-parse", "HEAD").stdout.strip():
        parent = git("rev-parse", "--verify", "HEAD^")
        if parent.returncode != 0:
            return None
        commit = parent.stdout.strip()
    shown = git("show", f"{commit}:{LEGACY}")
    return None if shown.returncode else read_legacy(shown.stdout)


def read_exceptions():
    path_obj = ROOT / EXCEPTIONS
    if not path_obj.is_file():
        return {}
    rows = {}
    for number, line in enumerate(path_obj.read_text().splitlines(), 1):
        if not line or line.startswith("#"):
            continue
        path, names, reason = (line.split("\t") + ["", ""])[:3]
        if len(reason.strip()) < 20:
            sys.exit(f"{EXCEPTIONS}:{number}: say why there is no contract and what checks the function instead")
        rows.update({(path, name): reason for name in names.split()})
    return rows


def listed(title, rows):
    for path, name in sorted(rows):
        print(f"check-proved-c: {title}: {path}: {name}", file=sys.stderr)
    return bool(rows)


def area_of(path, is_gen=False):
    parts = path.split("/")
    if parts[0] == "native" and is_gen:
        return f"native/{parts[1]}/generated (F*/KaRaMeL)"
    if parts[0] == "native":
        return f"native/{parts[1]}"
    if len(parts) >= 4 and parts[3] == "v2":
        return "packages/check/c-native/v2"
    return f"packages/{parts[1]}/{parts[2]}"


def print_stats(all_functions, contracts, exceptions, legacy):
    gen_functions = scan_files(include_generated=True)
    buckets = {}
    for p, n in gen_functions:
        a = area_of(p, True)
        b = buckets.setdefault(a, [0, 0, True])
        b[0] += 1
        b[1] += 1
    for p, n in all_functions:
        a = area_of(p, False)
        b = buckets.setdefault(a, [0, 0, False])
        b[0] += 1
        if (p, n) in contracts:
            b[1] += 1

    print(f"{'Area':42s} {'Funcs':>6s} {'Proved':>6s} {'Rate':>7s}")
    print("-" * 65)
    for a, (total, pr, _) in sorted(buckets.items()):
        rate = (100.0 * pr / total) if total else 0.0
        print(f"{a:42s} {total:6d} {pr:6d} {rate:6.2f}%")
    print("-" * 65)
    tot_all = len(all_functions) + len(gen_functions)
    tot_pr = len(contracts) + len(gen_functions)
    hw_rate = (100.0 * len(contracts) / len(all_functions)) if all_functions else 0.0
    all_rate = (100.0 * tot_pr / tot_all) if tot_all else 0.0
    print(f"{'TOTAL (incl. F*/KaRaMeL generated)':42s} {tot_all:6d} {tot_pr:6d} {all_rate:6.2f}%")
    print(f"{'HANDWRITTEN C ONLY (PAL-proved)':42s} {len(all_functions):6d} {len(contracts):6d} {hw_rate:6.2f}%")
    print(f"(excepted: {len(exceptions)}, legacy remaining: {len(legacy)})")


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--init-legacy", action="store_true", help="initialize legacy list if absent")
    parser.add_argument("--prune", action="store_true", help="take out of the legacy list what is proved or gone")
    parser.add_argument("--stats", action="store_true", help="print area-by-area proved-C statistics")
    args = parser.parse_args()

    all_functions = scan_files(include_generated=False)
    exceptions = read_exceptions()
    contracts = proved(all_functions)
    open_functions = all_functions - contracts
    legacy_path = ROOT / LEGACY

    if args.init_legacy:
        if legacy_path.exists():
            sys.exit(f"check-proved-c: {LEGACY} already exists")
        legacy_path.parent.mkdir(parents=True, exist_ok=True)
        header = [
            "# Pre-existing unproved handwritten C functions in pulsec.",
            "# This list may ONLY shrink. Prove functions with F*/Pulse/PAL and run: python3 scripts/check-proved-c.py --prune",
        ]
        rows = sorted(open_functions - exceptions.keys())
        legacy_path.write_text("\n".join(header + ["\t".join(r) for r in rows]) + "\n")
        print(f"check-proved-c: initialized {LEGACY} with {len(rows)} legacy functions")
        return

    legacy = read_legacy(legacy_path.read_text())
    if args.prune:
        kept = legacy & open_functions - exceptions.keys()
        header = [line for line in legacy_path.read_text().splitlines() if line.startswith("#")]
        legacy_path.write_text("\n".join(header + ["\t".join(row) for row in sorted(kept)]) + "\n")
        print(f"check-proved-c: {len(legacy) - len(kept)} functions left the legacy list, {len(kept)} remain")
        legacy = kept

    before = legacy_before()
    if before is None and os.environ.get("CI") == "true":
        sys.exit("check-proved-c: cannot verify legacy monotonicity in CI without git history (use fetch-depth: 0)")
    failed = listed("no PAL contract and no reason in " + EXCEPTIONS, open_functions - legacy - exceptions.keys())
    failed |= listed("proved or gone, run with --prune", legacy - open_functions)
    failed |= listed("the exception is proved or gone", exceptions.keys() - open_functions)
    failed |= before is not None and listed("added to the legacy list, which only shrinks", legacy - before)
    if failed:
        sys.exit(1)

    if args.stats:
        print_stats(all_functions, contracts, exceptions, legacy)
    else:
        per_part = Counter(area_of(path, False) for path, _ in legacy)
        print(
            f"check-proved-c: {len(all_functions)} handwritten C functions, {len(contracts)} PAL-proved, "
            f"{len(exceptions)} excepted, {len(legacy)} legacy "
            f"({', '.join(f'{k} {v}' for k, v in per_part.most_common(4))})"
        )


if __name__ == "__main__":
    main()
