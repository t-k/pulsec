#!/usr/bin/env python3
"""Refuse new handwritten C in pulsec that carries no formal proof, and enforce
strict mechanical validation on every PAL exception and PAL contract.

Every handwritten C function in native/ and packages/ (excluding generated/, test/, bench/, vendor/) is one of:

  proved     registered in scripts/verify-pal.sh (PAL + F*/Pulse, verified in CI)
  excepted   listed 1-function-per-row in verification/unproved-c.tsv with a mechanically
             verified blocker tag, existing check_ref, and concrete reason
  legacy     listed in verification/unproved-c-legacy.txt: pre-existing before this gate

The legacy list only shrinks. A function that was proved, renamed, moved, or removed leaves it with --prune.
"""

import argparse
from collections import Counter
import os
from pathlib import Path
import re
import shlex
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

ALLOWED_BLOCKERS = {
    "ALLOC",
    "FFI",
    "IO",
    "CONCURRENCY",
    "SIMD",
    "SETJMP",
    "CSTR",
    "RECURSION",
    "PTR_GRAPH",
    "WRAPPER",
    "STUB",
    "PAL_LIMIT",
}

RE_ALLOC = re.compile(r"\b(malloc|calloc|realloc|free|alloc_zero|NEW)\b")
RE_FFI = re.compile(
    r"\b(napi_\w+|NAPI_\w+|v8_\w+|TmtPulse\w+|Pulsec\w+|tmt_valid_javascript_module\w*|validate_emission)\b"
)
RE_IO = re.compile(
    r"\b(fopen|fclose|fread|fwrite|fprintf|printf|fputs|fputc|puts|open|read|write|close|"
    r"stat|fstat|lstat|realpath|getcwd|getenv|exit|abort|dlopen|dlsym|CreateFile\w*|"
    r"ReadFile|GetFileAttributes\w*)\b"
)
RE_CONCURRENCY = re.compile(
    r"\b(pthread_\w+|_beginthreadex|WaitForSingleObject|CreateThread|Interlocked\w*|"
    r"_Thread_local|__thread|_Atomic|atomic_\w+|atexit)\b"
)
RE_SIMD = re.compile(
    r"\b(vld1q_\w+|vst1q_\w+|vceqq_\w+|vdupq_\w+|vorrq_\w+|vandq_\w+|vmovmask\w*|"
    r"_mm_\w+|_mm256_\w+|uint8x16_t|__m128i|__m256i|dts_simd_\w+)\b"
)
RE_SETJMP = re.compile(r"\b(setjmp|longjmp)\b")
RE_CSTR = re.compile(
    r"\b(strlen|strnlen|strcmp|strncmp|strcasecmp|strncasecmp|strchr|strrchr|strstr|"
    r"strspn|strcspn|strtoul|strtol|strtod|snprintf|vsnprintf|sscanf|qsort|"
    r"memcpy|memmove|memset|memcmp|memchr)\b"
)
RE_PTR_GRAPH = re.compile(
    r"->|\*\*|\bvoid\s*\*|\*[A-Za-z_]\w*\s*\+\+|\(\s*[A-Za-z_]\w*\s*\*\s*\)"
)
RE_STUB = re.compile(r"\b__builtin_trap\b")
RE_CALL = re.compile(r"\b([A-Za-z_]\w*)\s*\(")
C_KEYWORDS = {
    "if", "for", "while", "switch", "return", "sizeof", "typeof", "_Alignof",
    "defined", "__builtin_expect", "static", "inline", "const", "struct",
    "enum", "union", "typedef", "extern", "volatile", "restrict",
    "UINT64_C", "UINT32_C", "INT64_C", "INT32_C", "UINT16_C", "UINT8_C",
    "offsetof", "__builtin_clz", "__builtin_ctz", "__builtin_clzll",
    "__builtin_ctzll", "__builtin_popcount",
}

RE_FUNC_MACRO = re.compile(r"^[ \t]*#[ \t]*define[ \t]+([A-Za-z_]\w*)\s*\(([^)]*)\)([^\n]*(?:\\\n[^\n]*)*)", re.M)

# Pre-existing non-void PAL-registered functions without an explicit _ensures clause.
# Cleared to empty (0 legacy exceptions allowed).
LEGACY_NO_ENSURES_ALLOWLIST = set()

# Shrinking allowlist of functions permitted to use PAL_LIMIT (cannot grow without explicit review).
PAL_LIMIT_ALLOWLIST = {
    ("packages/check/c-native/v2/lexer.c", "v2_kind_name"),
}

APPROVED_CHECK_REF_PREFIXES = (
    "verification/cbmc/",
    "scripts/verify-",
    "native/compiler/fuzz.c",
    "packages/check/c-native/build.mts",
    "packages/check/c-native/test/",
    "packages/check/test/",
    "packages/lint/test/",
    "test/",
)

TRIVIAL_CONTRACT_PATTERNS = [
    (re.compile(r"\b_ensures\s*\(\s*\(*\s*(?:true|1)\s*\)*\s*\)"), "trivial _ensures(true/1)"),
    (re.compile(r"\b_ensures\s*\(\s*\(*\s*([A-Za-z_]\w*)\s*==\s*\1\s*\)*\s*\)"), "tautological _ensures(x == x)"),
    (re.compile(r"\b_ensures\s*\(\s*\(*\s*(\d+)\s*==\s*\1\s*\)*\s*\)"), "tautological _ensures(N == N)"),
    (re.compile(r"\b_ensures\s*\(\s*\(*\s*return\s*<=\s*(?:UINT32_MAX|UINT64_MAX|INT32_MAX|INT64_MAX|SIZE_MAX)\s*\)*\s*\)"), "vacuous type-bound _ensures(return <= TYPE_MAX)"),
    (re.compile(r"\b_requires\s*\(\s*\(*\s*(?:false|0)\s*\)*\s*\)"), "unsatisfiable _requires(false/0)"),
    (re.compile(r"\b_invariant\s*\(\s*\(*\s*(?:true|1)\s*\)*\s*\)"), "trivial _invariant(true/1)"),
    (re.compile(r"\b_(?:requires|ensures|invariant)\s*\([^)]*<==>"), "unsupported <==> in PAL contract (use ==)"),
]

RE_LOOP_KW = re.compile(r"\b(?:for|while|do)\b")
RE_BRANCH_KW = re.compile(r"\b(?:if|switch|for|while|do)\b")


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


def strip_comments_and_extern_c(source):
    text = re.sub(COMMENTS, " ", source, flags=re.S)
    text = re.sub(r'#[ \t]*ifdef[ \t]+__cplusplus[^\n]*\n[ \t]*extern[ \t]+\{[ \t]*\n[ \t]*#[ \t]*endif', "", text)
    text = re.sub(r'#[ \t]*ifdef[ \t]+__cplusplus[^\n]*\n[ \t]*\}[ \t]*\n[ \t]*#[ \t]*endif', "", text)
    return text


def definitions_with_bodies(text, path):
    braces = parens = groups = 0
    name, candidate, found, assigned, previous = None, None, [], False, ""
    start_pos = 0
    sig_start = 0
    bodies = {}
    for token in re.finditer(r"[A-Za-z_]\w*|[{}();=*]", text):
        word = token[0]
        if word == "{":
            if braces == 0 and parens == 0 and name and not assigned:
                found.append(name)
                start_pos = token.start()
            braces += 1
        elif word == "}":
            braces -= 1
            if braces < 0:
                sys.exit(f"check-proved-c: the braces of {path} do not match")
            if braces == 0 and name and not assigned and start_pos:
                bodies.setdefault(name, text[sig_start:token.end()])
                start_pos = 0
        if braces or word in "{};":
            if not braces:
                name, candidate, groups, assigned = None, None, 0, False
                sig_start = token.end()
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
    return found, bodies


def definitions(text, path):
    return definitions_with_bodies(text, path)[0]


def functions_and_bodies(source, path="the source"):
    text = strip_comments_and_extern_c(source)
    places = conditionals(text)[1]
    views = [(chosen, None) for chosen in range(1 + max((index for _, index, _ in places.values()), default=0))]
    views += [(index, start) for start, (_, index, outer) in places.items() if outer is not None]
    found = []
    bodies = {}
    for view in views:
        v_found, v_bodies = definitions_with_bodies(branch(text, *view), path)
        for name in v_found:
            if name not in found:
                found.append(name)
        for k, v in v_bodies.items():
            if k not in bodies or len(v) > len(bodies[k]):
                bodies[k] = v
    return found, bodies


def functions(source, path="the source"):
    return functions_and_bodies(source, path)[0]


def scan_files(include_generated=False, root=ROOT):
    files = subprocess.check_output(
        ["git", "ls-files", "-co", "--exclude-standard", "native", "packages"],
        cwd=root,
        text=True,
    )
    out = set()
    bodies_by_file = {}
    for path in files.splitlines():
        if not path.endswith((".c", ".h")):
            continue
        if any(seg in path for seg in ("/test/", "/bench/", "/vendor/")):
            continue
        is_gen = "/generated/" in path
        if is_gen != include_generated:
            continue
        full = root / path
        if not full.is_file():
            continue
        fns, fbodies = functions_and_bodies(full.read_text(errors="replace"), path)
        if not include_generated:
            bodies_by_file[path] = fbodies
        for name in fns:
            out.add((path, name))
    if include_generated:
        return out
    return out, bodies_by_file


def header_index(root=ROOT):
    by_name = {}
    files = subprocess.check_output(
        ["git", "ls-files", "-co", "--exclude-standard", "native", "packages"],
        cwd=root,
        text=True,
    )
    for p in files.splitlines():
        if p.endswith(".h") and not any(seg in p for seg in ("/test/", "/bench/", "/vendor/")):
            by_name.setdefault(Path(p).name, []).append(p)
    return by_name


def included(path, by_name, root=ROOT):
    seen, waiting = set(), [path]
    while waiting:
        cur = waiting.pop()
        file = root / cur
        for name in INCLUDE.findall(file.read_text(errors="replace")) if file.is_file() else ():
            for header in by_name.get(name, ()):
                if header not in seen:
                    seen.add(header)
                    waiting.append(header)
    return seen


def ci_pal_shards(root=ROOT):
    wf = root / FORMAL_WORKFLOW
    if not wf.is_file():
        sys.exit(f"check-proved-c: missing {FORMAL_WORKFLOW}")
    m = re.search(r"shard:\s*\[([^\]]+)\]", wf.read_text())
    if not m:
        sys.exit(f"check-proved-c: could not parse matrix.shard in {FORMAL_WORKFLOW}")
    return {s.strip().strip("'\"") for s in m.group(1).split(",") if s.strip()}


def parse_pal_registry_text(pal_text, all_functions, by_name, valid_shards, root=ROOT, strict_shards=True):
    found = set()
    inc_cache = {}

    def resolve_fn(hint_path, fn_name):
        if hint_path and (hint_path, fn_name) in all_functions:
            return {(hint_path, fn_name)}
        if hint_path and "/" not in hint_path:
            direct = {(p, fn_name) for p in by_name.get(hint_path, ()) if (p, fn_name) in all_functions}
            if direct:
                return direct
            matches = set()
            for p in by_name.get(hint_path, ()):
                for h in included(p, by_name, root=root):
                    if (h, fn_name) in all_functions:
                        matches.add((h, fn_name))
            if matches:
                return matches
        if hint_path and (root / hint_path).is_file():
            if hint_path not in inc_cache:
                inc_cache[hint_path] = included(hint_path, by_name, root=root)
            places = {(h, fn_name) for h in inc_cache[hint_path]} & all_functions
            if places:
                return places
        if strict_shards:
            sys.exit(f"check-proved-c: registered for PAL but not found in {hint_path} (or its headers): {fn_name}")
        return set()

    text = re.sub(r"(?m)(^|[ \t])#.*$", "", pal_text.replace("\\\n", " "))
    for shard, label, src, rest in re.findall(
        r'register_kernel\s+([A-Za-z0-9_-]+)\s+"([^"]+)"\s+"([^"]+)"([^\n&;]+)', text
    ):
        if strict_shards and shard not in valid_shards:
            sys.exit(
                f"check-proved-c: unknown PAL shard '{shard}' for '{label}' "
                f"(not in {FORMAL_WORKFLOW} matrix.shard: {sorted(valid_shards)})"
            )
        hint = src if not src.startswith("$") else label.split("#", 1)[0]
        for fn in rest.split():
            found |= resolve_fn(hint, fn)
    return found


def proved(all_functions, root=ROOT):
    pal_sh = root / PAL_REGISTRY
    if not pal_sh.is_file():
        sys.exit(f"check-proved-c: missing {PAL_REGISTRY}")
    by_name = header_index(root=root)
    valid_shards = ci_pal_shards(root=root)
    return parse_pal_registry_text(pal_sh.read_text(), all_functions, by_name, valid_shards, root=root)


def read_legacy(text):
    return {tuple(line.split("\t")) for line in text.splitlines() if line and not line.startswith("#")}


def base_commit_ref(root=ROOT):
    def git(*command):
        return subprocess.run(["git", *command], cwd=root, capture_output=True, text=True)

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
    return commit


def legacy_before(root=ROOT):
    commit = base_commit_ref(root=root)
    if not commit:
        return None
    shown = subprocess.run(["git", "show", f"{commit}:{LEGACY}"], cwd=root, capture_output=True, text=True)
    return None if shown.returncode else read_legacy(shown.stdout)


def proved_before(all_functions, root=ROOT):
    commit = base_commit_ref(root=root)
    if not commit:
        return None
    shown = subprocess.run(["git", "show", f"{commit}:{PAL_REGISTRY}"], cwd=root, capture_output=True, text=True)
    if shown.returncode:
        return None
    by_name = header_index(root=root)
    return parse_pal_registry_text(shown.stdout, all_functions, by_name, set(), root=root, strict_shards=False)


FORMAL_ALT_EXACT_REFS = {
    "scripts/verify-smt.sh",
    "native/compiler/fuzz.c",
}

BLOCKERS_REQUIRING_FORMAL_ALT = {"ALLOC"}


def includes_production(source, harness, path):
    text = re.sub(COMMENTS, lambda m: " " if m[0].startswith("/") else m[0], source, flags=re.S)
    for inc in re.findall(r'^\s*#\s*include\s*"([^"]+)"', text, re.M):
        if any(os.path.normpath(base / inc) == path for base in (Path(harness).parent, Path("native/compiler"), Path("native/runtime"))):
            return True
    return False


def registered_cbmc_files(root=ROOT):
    sh = root / "scripts/verify-cbmc.sh"
    entries = {}
    if not sh.is_file():
        return entries
    for line in sh.read_text().replace("\\\n", " ").splitlines():
        if not line.lstrip().startswith("schedule_proof "):
            continue
        args = shlex.split(line, comments=True)
        if len(args) >= 6:
            entries.setdefault(args[3], set()).update(
                re.findall(r"(?:^|\s)--function\s+(\w+)(?=\s|$)", args[5])
            )
    return entries


def legacy_cbmc_refs(root):
    """Grandfather only existing file-only ALLOC references when history is available."""
    commit = base_commit_ref(root)
    if not commit:
        return None
    shown = subprocess.run(["git", "show", f"{commit}:{EXCEPTIONS}"], cwd=root, capture_output=True, text=True)
    if shown.returncode:
        return None
    refs = set()
    for line in shown.stdout.splitlines():
        cols = line.split("\t")
        if len(cols) == 5 and cols[2] == "ALLOC":
            refs.update((cols[0], cols[1], item.strip()) for item in cols[3].split(";"))
    return refs


def registered_tla_files(root=ROOT):
    sh = root / "scripts/verify-tla.sh"
    if not sh.is_file():
        return set()
    active = re.sub(r"(?m)(^|[ \t])#.*$", "", sh.read_text())
    return {
        m if "/" in m else f"verification/tla/{m}"
        for m in re.findall(r'schedule_tlc\s+"[^"]+"\s+"[^"]+"\s+"([^"]+\.tla)"', active)
    }


def has_formal_alt_check_ref(check_ref, cbmc_files, tla_files):
    for ref_item in [r.strip() for r in check_ref.split(";") if r.strip()]:
        ref_path = ref_item.split("#", 1)[0].strip()
        if ref_path in FORMAL_ALT_EXACT_REFS:
            return True
        if ref_path in cbmc_files:
            return True
        if ref_path in tla_files:
            return True
    return False


def read_exceptions(root=ROOT):
    """Parse strict 5-column, 1-function-per-row verification/unproved-c.tsv:
       path<TAB>function<TAB>blocker<TAB>check_ref<TAB>reason
    """
    path_obj = root / EXCEPTIONS
    if not path_obj.is_file():
        return {}
    cbmc_files = registered_cbmc_files(root=root)
    legacy_refs = legacy_cbmc_refs(root)
    tla_files = registered_tla_files(root=root)
    rows = {}
    errors = []
    for number, line in enumerate(path_obj.read_text().splitlines(), 1):
        if not line or line.startswith("#"):
            continue
        cols = line.split("\t")
        if len(cols) != 5:
            errors.append(
                f"{EXCEPTIONS}:{number}: expected 5 tab-separated columns "
                f"(path, function, blocker, check_ref, reason), got {len(cols)}"
            )
            continue
        path, fn_name, blocker, check_ref, reason = [c.strip() for c in cols]
        if not fn_name or any(ch.isspace() for ch in fn_name):
            errors.append(
                f"{EXCEPTIONS}:{number}: 1-function-per-row required (bulk multi-function rows are forbidden): '{fn_name}'"
            )
            continue
        if blocker not in ALLOWED_BLOCKERS:
            errors.append(
                f"{EXCEPTIONS}:{number}: unknown blocker '{blocker}' for {path}:{fn_name} "
                f"(allowed: {', '.join(sorted(ALLOWED_BLOCKERS))})"
            )
            continue
        ref_items = [r.strip() for r in check_ref.split(";") if r.strip()]
        if not ref_items:
            errors.append(f"{EXCEPTIONS}:{number}: missing check_ref for {path}:{fn_name}")
            continue
        # Keep migrated entries mandatory even in shallow checkouts without a base.
        requires_entry = (path == "native/compiler/analyzer.c" and fn_name in {
            "an_arena_alloc", "an_arena_free", "an_convert_offsets_to_utf16",
            "an_process_batch_item", "an_root_sym_ht_grow", "an_set_group", "tmt_analyze_batch_free",
        }) or (path == "native/compiler/bundler.c" and fn_name in {
            "ensure_resolved_exports", "ensure_resolved_exports_dag",
        }) or (path == "native/compiler/addon.c" and fn_name in {
            "ensure_arena_cap", "store_sync_arena",
        }) or (path == "native/compiler/bundler-parse.c" and fn_name in {
            "bnd_arrow_push_concise", "bnd_arrow_push_params",
            "b_ident_text", "b_normalize_escaped_idents", "bnd_parse_and_strip_module",
        })
        direct = False
        for ref_item in ref_items:
            ref_path = ref_item.split("#", 1)[0].strip()
            if not ref_path or not (root / ref_path).is_file():
                errors.append(
                    f"{EXCEPTIONS}:{number}: check_ref path '{ref_path}' does not exist as a file in repo (for {path}:{fn_name})"
                )
            elif not (ref_path.endswith(".tla") or ref_path.startswith(APPROVED_CHECK_REF_PREFIXES)):
                errors.append(
                    f"{EXCEPTIONS}:{number}: check_ref '{ref_path}' is not an approved verification harness/test target (for {path}:{fn_name})"
                )
            elif ref_path.startswith("verification/cbmc/") and "#" not in ref_item:
                if requires_entry or (blocker == "ALLOC" and legacy_refs is not None and (path, fn_name, ref_path) not in legacy_refs):
                    errors.append(f"{EXCEPTIONS}:{number}: new CBMC reference requires {ref_path}#entry")
            elif ref_path.startswith("verification/cbmc/"):
                entry = ref_item.split("#", 1)[1]
                if entry not in cbmc_files.get(ref_path, set()):
                    errors.append(f"{EXCEPTIONS}:{number}: unregistered CBMC entry {ref_item}")
                    continue
                source = (root / ref_path).read_text()
                _, bodies = functions_and_bodies(source, ref_path)
                body = bodies.get(entry, "").partition("{")[2]
                if fn_name in bodies:
                    errors.append(f"{EXCEPTIONS}:{number}: {ref_item} defines a local stub for {fn_name}")
                elif not includes_production(source, ref_path, path):
                    errors.append(f"{EXCEPTIONS}:{number}: {ref_item} must include {path}")
                elif not re.search(rf"\b{re.escape(fn_name)}\s*\(", body):
                    errors.append(f"{EXCEPTIONS}:{number}: {ref_item} must directly call {fn_name}")
                else:
                    direct = True
        if requires_entry and not direct:
            errors.append(f"{EXCEPTIONS}:{number}: {fn_name} requires a registered CBMC harness.c#entry")
        if blocker in BLOCKERS_REQUIRING_FORMAL_ALT and not has_formal_alt_check_ref(check_ref, cbmc_files, tla_files):
            errors.append(
                f"{EXCEPTIONS}:{number}: blocker '{blocker}' for {path}:{fn_name} requires at least one CI-registered formal-alternative check_ref "
                f"(registered verification/cbmc/*.c, registered verification/tla/*.tla, scripts/verify-smt.sh, or native/compiler/fuzz.c); got '{check_ref}'"
            )
            continue
        if len(reason) < 20:
            errors.append(
                f"{EXCEPTIONS}:{number}: reason too short (<20 chars) for {path}:{fn_name}"
            )
            continue
        key = (path, fn_name)
        if key in rows:
            errors.append(f"{EXCEPTIONS}:{number}: duplicate exception entry for {path}:{fn_name}")
            continue
        rows[key] = {
            "blocker": blocker,
            "check_ref": check_ref,
            "reason": reason,
            "line": number,
        }
    if errors:
        for e in errors:
            print(f"check-proved-c: {e}", file=sys.stderr)
        sys.exit(1)
    return rows


def tarjan_scc(nodes, edges):
    """Return set of nodes participating in any cycle (self-loop or SCC size >= 2)."""
    index_counter = [0]
    stack = []
    on_stack = set()
    index = {}
    lowlink = {}
    in_cycle = set()

    def strongconnect(v):
        index[v] = lowlink[v] = index_counter[0]
        index_counter[0] += 1
        stack.append(v)
        on_stack.add(v)
        for w in edges.get(v, ()):
            if w not in nodes:
                continue
            if w not in index:
                strongconnect(w)
                lowlink[v] = min(lowlink[v], lowlink[w])
            elif w in on_stack:
                lowlink[v] = min(lowlink[v], index[w])
        if lowlink[v] == index[v]:
            comp = []
            while True:
                w = stack.pop()
                on_stack.remove(w)
                comp.append(w)
                if w == v:
                    break
            if len(comp) >= 2:
                in_cycle.update(comp)
            elif v in edges.get(v, ()):
                in_cycle.add(v)

    old_limit = sys.getrecursionlimit()
    if len(nodes) + 100 > old_limit:
        sys.setrecursionlimit(len(nodes) + 200)
    try:
        for v in sorted(nodes):
            if v not in index:
                strongconnect(v)
    finally:
        sys.setrecursionlimit(old_limit)
    return in_cycle


def collect_pure_macros(source):
    """Collect function-like #define macros whose expansion has no impure blockers."""
    pure = set()
    for m in RE_FUNC_MACRO.finditer(source):
        name, body = m.group(1), m.group(3)
        if not (
            RE_ALLOC.search(body) or RE_FFI.search(body) or RE_IO.search(body)
            or RE_CONCURRENCY.search(body) or RE_SIMD.search(body)
            or RE_SETJMP.search(body) or RE_CSTR.search(body) or RE_PTR_GRAPH.search(body)
        ):
            pure.add(name)
    return pure


def analyze_file_blockers(path, bodies, contracts, proved_names, pure_macros=None):
    """Compute direct and transitive blockers + purity for every function in a file."""
    direct = {}
    calls = {}
    file_fns = set(bodies.keys())
    ignored = C_KEYWORDS | (pure_macros or set())

    for fn, body in bodies.items():
        bidx = body.find("{")
        inner = body[bidx:] if bidx >= 0 else body
        callees = {m.group(1) for m in RE_CALL.finditer(inner)} - ignored
        calls[fn] = callees
        b = set()
        if (path, fn) not in contracts:
            if RE_ALLOC.search(inner):
                b.add("ALLOC")
            if RE_FFI.search(body):
                b.add("FFI")
            if RE_IO.search(inner):
                b.add("IO")
            if RE_CONCURRENCY.search(body):
                b.add("CONCURRENCY")
            if RE_SIMD.search(body):
                b.add("SIMD")
            if RE_SETJMP.search(inner):
                b.add("SETJMP")
            if RE_CSTR.search(body):
                b.add("CSTR")
            if RE_PTR_GRAPH.search(body):
                b.add("PTR_GRAPH")
            if RE_STUB.search(inner) or path.endswith("/pal.h") or path == "pal.h":
                b.add("STUB")
            elif (path.endswith("/fuzz.c") or path == "fuzz.c") and (inner.strip().count("\n") + 1) <= 6 and not RE_BRANCH_KW.search(inner) and not callees:
                b.add("STUB")
            # External (non-file, non-PAL-proved) call implies external impure dependency
            ext_calls = callees - file_fns - proved_names
            if ext_calls:
                b.add("PTR_GRAPH")
        direct[fn] = b

    # Detect recursion (self-loops and mutual recursion SCCs) among unproved functions
    unproved_nodes = {fn for fn in file_fns if (path, fn) not in contracts}
    cyclic = tarjan_scc(unproved_nodes, calls)
    for fn in cyclic:
        direct[fn].add("RECURSION")

    # Transitive propagation of blockers along call edges (excluding PAL-proved callees)
    propagated = {fn: set(b) for fn, b in direct.items()}
    changed = True
    while changed:
        changed = False
        for fn in unproved_nodes:
            for callee in calls.get(fn, ()):
                if callee in unproved_nodes and callee != fn:
                    before_len = len(propagated[fn])
                    propagated[fn] |= propagated[callee]
                    if len(propagated[fn]) != before_len:
                        changed = True

    # Wrapper eligibility: <= 12 body lines, no loops, and directly calls a PAL-proved function visible in this file
    for fn in unproved_nodes:
        body = bodies[fn]
        bidx = body.find("{")
        inner = body[bidx:] if bidx >= 0 else body
        lines = inner.strip().count("\n") + 1
        if lines <= 12 and not RE_LOOP_KW.search(inner) and (calls.get(fn, set()) & proved_names):
            propagated[fn].add("WRAPPER")

    return direct, propagated, calls


def validate_exceptions_and_contracts(all_functions, bodies_by_file, contracts, exceptions, pure_macros_by_file=None, visible_proved_by_file=None):
    """Mechanically validate:
    1. No PAL-registered function has a trivial/vacuous contract or missing _ensures (for non-void).
    2. Every excepted function's claimed blocker tag is evidenced in its C body/call graph.
    3. Pure scalar/array kernels (no blockers & no impure callees) are rejected unless WRAPPER/STUB/allowlisted PAL_LIMIT.
    """
    errors = []
    global_proved_names = {fn for _, fn in contracts}

    # 1. Check PAL contract quality
    for path, fn in sorted(contracts):
        body = bodies_by_file.get(path, {}).get(fn, "")
        if not body:
            continue
        bidx = body.find("{")
        hdr = body[:bidx] if bidx >= 0 else body
        for pat, desc in TRIVIAL_CONTRACT_PATTERNS:
            if pat.search(body):
                errors.append(f"trivial/invalid PAL contract ({desc}) in {path}: {fn}")
        if (path, fn) not in LEGACY_NO_ENSURES_ALLOWLIST:
            if not re.search(r"\bvoid\s+" + re.escape(fn) + r"\s*\(", hdr) and "_ensures" not in hdr:
                errors.append(f"non-void PAL function missing _ensures clause in {path}: {fn}")

    # 2. Check every excepted function against its actual C body & file call graph
    by_file = {}
    for (p, fn), meta in exceptions.items():
        by_file.setdefault(p, []).append((fn, meta))

    for p, items in sorted(by_file.items()):
        bodies = bodies_by_file.get(p, {})
        pmac = (pure_macros_by_file or {}).get(p, set())
        if visible_proved_by_file is not None and p in visible_proved_by_file:
            p_proved = visible_proved_by_file[p]
        else:
            p_proved = {fn for fp, fn in contracts if fp == p}
        direct, propagated, _calls = analyze_file_blockers(p, bodies, contracts, p_proved, pure_macros=pmac)
        for fn, meta in sorted(items):
            blocker = meta["blocker"]
            line_no = meta["line"]
            if fn not in bodies:
                continue
            if blocker == "PAL_LIMIT" and (p, fn) not in PAL_LIMIT_ALLOWLIST:
                errors.append(
                    f"{EXCEPTIONS}:{line_no}: PAL_LIMIT is restricted to PAL_LIMIT_ALLOWLIST; "
                    f"new PAL_LIMIT entry rejected for {p}: {fn}"
                )
                continue
            evidenced = propagated.get(fn, set())
            impure_blockers = evidenced - {"WRAPPER", "STUB"}
            # Pure-kernel rejection: if zero real impure blockers exist, refuse non-WRAPPER/STUB/PAL_LIMIT
            if not impure_blockers and blocker not in ("WRAPPER", "STUB", "PAL_LIMIT"):
                errors.append(
                    f"{EXCEPTIONS}:{line_no}: pure/PAL-provable function cannot be excepted as {blocker}: "
                    f"{p}: {fn} (prove it with PAL)"
                )
                continue
            if blocker != "PAL_LIMIT" and blocker not in evidenced:
                ev_str = ",".join(sorted(evidenced)) if evidenced else "NONE (appears pure!)"
                errors.append(
                    f"{EXCEPTIONS}:{line_no}: claimed blocker '{blocker}' is not evidenced in {p}: {fn} "
                    f"(detected: {ev_str})"
                )

    return errors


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


def print_stats(all_functions, contracts, exceptions, legacy, root=ROOT):
    gen_functions = scan_files(include_generated=True, root=root)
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
    by_blocker = Counter(meta["blocker"] for meta in exceptions.values())
    perm_tcb_blockers = {"FFI", "IO", "STUB", "WRAPPER"}
    perm_tcb = sum(v for k, v in by_blocker.items() if k in perm_tcb_blockers)
    reducible_debt = len(exceptions) - perm_tcb
    b_summary = ", ".join(f"{k}:{v}" for k, v in by_blocker.most_common())
    print(
        f"(excepted: {len(exceptions)} [permanent TCB: {perm_tcb}, reducible verification debt: {reducible_debt}; {b_summary}], "
        f"legacy remaining: {len(legacy)})"
    )
    # Formal alternative verification breakdown (only counting CI-registered harnesses/specs)
    cbmc_files = registered_cbmc_files(root=root)
    tla_files = registered_tla_files(root=root)
    cbmc_bodies = {
        f: functions_and_bodies((root / f).read_text(errors="replace"), f)[1]
        for f in cbmc_files if (root / f).is_file()
    }
    entry_refs = file_refs = 0
    tmc_cnt = 0
    tmc_direct = 0
    smt_cnt = 0
    tla_cnt = 0
    fuzz_cnt = 0
    for (_, fn_name), m in exceptions.items():
        items = [r.strip() for r in m["check_ref"].split(";") if r.strip()]
        refs = [r.partition("#")[0].strip() for r in items]
        for item, path in zip(items, refs):
            if path.startswith("verification/cbmc/"):
                if "#" in item:
                    entry_refs += 1
                else:
                    file_refs += 1
        matched_cbmc = [r for r in refs if r in cbmc_files]
        if matched_cbmc:
            tmc_cnt += 1
            fn_pat = re.compile(rf"\b{re.escape(fn_name)}\s*\(")
            if any(
                fn_name not in cbmc_bodies.get(r, {})
                and fn_pat.search(cbmc_bodies.get(r, {}).get(entry, "").partition("{")[2])
                for r in matched_cbmc for entry in cbmc_files[r]
            ):
                tmc_direct += 1
        if "scripts/verify-smt.sh" in refs:
            smt_cnt += 1
        if any(r in tla_files for r in refs):
            tla_cnt += 1
        if "native/compiler/fuzz.c" in refs:
            fuzz_cnt += 1
    print(
        f"(registered formal-alt refs on excepted: TMC/CBMC:{tmc_cnt} (direct fn-in-harness:{tmc_direct}), "
        f"entry refs:{entry_refs}, legacy file-only refs:{file_refs}, Z3-SMT:{smt_cnt}, TLA+:{tla_cnt}, Fuzz:{fuzz_cnt})"
    )


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--init-legacy", action="store_true", help="initialize legacy list if absent")
    parser.add_argument("--prune", action="store_true", help="take out of the legacy list what is proved or gone")
    parser.add_argument("--stats", action="store_true", help="print area-by-area proved-C statistics")
    args = parser.parse_args()

    all_functions, bodies_by_file = scan_files(include_generated=False)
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

    # Check PAL-proved -> excepted regressions against base commit
    prev_proved = proved_before(all_functions)
    if prev_proved is None and os.environ.get("CI") == "true":
        sys.exit("check-proved-c: cannot verify PAL regression check in CI without git history (use fetch-depth: 0)")
    if prev_proved is not None:
        regressed = (prev_proved & exceptions.keys()) - contracts
        failed |= listed("regressed from PAL-proved to excepted", regressed)

    # Mechanical body/blocker/contract validation (collect pure #define macros & visible PAL functions per file + included headers)
    by_name = header_index()
    proved_by_file = {}
    for fp, fn in contracts:
        proved_by_file.setdefault(fp, set()).add(fn)
    pure_macros_by_file = {}
    visible_proved_by_file = {}
    for p in bodies_by_file:
        src_p = (ROOT / p).read_text(errors="replace") if (ROOT / p).is_file() else ""
        pm = collect_pure_macros(src_p)
        vp = set(proved_by_file.get(p, ()))
        for h in included(p, by_name):
            if (ROOT / h).is_file():
                pm |= collect_pure_macros((ROOT / h).read_text(errors="replace"))
            vp |= proved_by_file.get(h, set())
        pure_macros_by_file[p] = pm
        visible_proved_by_file[p] = vp
    mech_errors = validate_exceptions_and_contracts(
        all_functions,
        bodies_by_file,
        contracts,
        exceptions,
        pure_macros_by_file=pure_macros_by_file,
        visible_proved_by_file=visible_proved_by_file,
    )
    for err in mech_errors:
        print(f"check-proved-c: {err}", file=sys.stderr)
        failed = True

    if failed:
        sys.exit(1)

    if args.stats:
        print_stats(all_functions, contracts, exceptions, legacy)
    else:
        gen_functions = scan_files(include_generated=True)
        tot_all = len(all_functions) + len(gen_functions)
        tot_pr = len(contracts) + len(gen_functions)
        hw_rate = (100.0 * len(contracts) / len(all_functions)) if all_functions else 0.0
        all_rate = (100.0 * tot_pr / tot_all) if tot_all else 0.0
        perm_tcb_blockers = {"FFI", "IO", "STUB", "WRAPPER"}
        perm_tcb = sum(1 for m in exceptions.values() if m["blocker"] in perm_tcb_blockers)
        reducible_debt = len(exceptions) - perm_tcb
        per_part = Counter(area_of(path, False) for path, _ in legacy)
        legacy_detail = f" ({', '.join(f'{k} {v}' for k, v in per_part.most_common(4))})" if per_part else ""
        print(
            f"check-proved-c: {len(all_functions)} handwritten C functions, {len(contracts)} PAL-proved ({hw_rate:.1f}%), "
            f"{len(gen_functions)} F*/KaRaMeL-extracted (total proved {tot_pr}/{tot_all} = {all_rate:.1f}%), "
            f"{len(exceptions)} excepted (TCB {perm_tcb} / reducible debt {reducible_debt}), "
            f"{len(legacy)} legacy{legacy_detail}"
        )


if __name__ == "__main__":
    main()
