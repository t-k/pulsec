#!/usr/bin/env python3
"""Unit & regression tests for scripts/check-proved-c.py anti-slacking gates."""

import importlib.util
import io
from contextlib import redirect_stdout
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

SCRIPT = Path(__file__).resolve().parent / "check-proved-c.py"
spec = importlib.util.spec_from_file_location("check_proved_c", SCRIPT)
cpc = importlib.util.module_from_spec(spec)
spec.loader.exec_module(cpc)


class TestAntiSlackingGates(unittest.TestCase):
    def test_arrow_push_requires_direct_entry_without_history(self):
        with tempfile.TemporaryDirectory() as tmp, patch.object(cpc, "legacy_cbmc_refs", return_value=None):
            root = Path(tmp)
            (root / "scripts").mkdir()
            harness = "verification/cbmc/verify_bundler.c"
            (root / harness).parent.mkdir(parents=True)
            (root / harness).write_text(
                '#include "bundler-parse.c"\n'
                'void proof_bnd_parse(void) { bnd_parse_and_strip_module(); }\n'
                'void proof_bnd_arrow_push(void) { bnd_arrow_push_params(); bnd_arrow_push_concise(); }\n'
            )
            (root / "scripts/verify-cbmc.sh").write_text(
                f'schedule_proof "p" "parse" "{harness}" "" "--function proof_bnd_parse"\n'
                f'schedule_proof "a" "arrow" "{harness}" "" "--function proof_bnd_arrow_push"\n'
            )
            for name in ("bnd_arrow_push_params", "bnd_arrow_push_concise"):
                for suffix in ("", "#proof_bnd_parse", "#proof_bnd_arrow_push"):
                    with self.subTest(name=name, suffix=suffix):
                        source = "native/compiler/bundler-parse.c"
                        (root / "verification/unproved-c.tsv").write_text(
                            f"{source}\t{name}\tALLOC\t{harness}{suffix}\tArrow stack growth and allocation failure\n"
                        )
                        if suffix == "#proof_bnd_arrow_push":
                            self.assertIn((source, name), cpc.read_exceptions(root=root))
                        else:
                            with self.assertRaises(SystemExit):
                                cpc.read_exceptions(root=root)

    def test_analyzer_requires_registered_direct_caller(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "scripts").mkdir()
            (root / "verification/cbmc").mkdir(parents=True)
            harness = "verification/cbmc/verify_analyzer.c"
            (root / harness).write_text(
                'void proof_arena(void) { an_arena_free(&a); an_set_group(c, g, 32, 1); }\n'
                'void proof_other(void) { /* an_arena_free(&a); */ puts("an_arena_free("); }\n'
                'void unregistered(void) { an_arena_free(&a); an_set_group(c, g, 32, 1); }\n'
            )
            (root / "scripts/verify-cbmc.sh").write_text(
                f'schedule_proof "a" "a" "{harness}" "" "--function proof_arena"\n'
                f'schedule_proof "b" "b" "{harness}" "" "--function proof_other"\n'
                f'# schedule_proof "c" "c" "{harness}" "" "--function unregistered"\n'
                'schedule_proof "d" "d" "verification/cbmc/other.c" "" "--function unregistered"\n'
                f'schedule_proof "e" "e" "{harness}" "" "--function missing"\n'
            )
            def read(suffix, name="an_arena_free"):
                (root / "verification/unproved-c.tsv").write_text(
                    f"native/compiler/analyzer.c\t{name}\tALLOC\t{harness}{suffix}\tHeap allocation and release\n"
                )
                return cpc.read_exceptions(root=root)

            original = (root / harness).read_text()
            for prefix in ("", '/* #include "analyzer.c" */', '#include "other.c"'):
                (root / harness).write_text(prefix + "\n" + original)
                with self.subTest(prefix=prefix), self.assertRaises(SystemExit):
                    read("#proof_arena")
            (root / harness).write_text('#include "analyzer.c"\n' + original)
            for name in ("an_arena_free", "an_set_group"):
                rows = read("#proof_arena", name)
                self.assertIn(("native/compiler/analyzer.c", name), rows)
                for suffix in ("", "#proof_other", "#unregistered", "#missing", "#proof_arena;" + harness + "#proof_other"):
                    with self.subTest(name=name, suffix=suffix), self.assertRaises(SystemExit):
                        read(suffix, name)

            # Even a legacy function must validate every explicit entry.
            with self.assertRaises(SystemExit):
                read("#proof_other", "an_buf_reserve")
            rows.update(read("", "an_buf_reserve"))
            with patch.object(cpc, "scan_files", return_value=set()), redirect_stdout(io.StringIO()) as output:
                cpc.print_stats(set(rows), set(), rows, set(), root=root)
            self.assertIn("entry refs:1, legacy file-only refs:1", output.getvalue())

            self.assertIn("direct fn-in-harness:1", output.getvalue())
            with (root / harness).open("a") as out:
                out.write("static void an_arena_free(void *a) { (void)a; }\n")
            with self.assertRaises(SystemExit):
                read("#proof_arena")
            legacy = {("native/compiler/analyzer.c", "an_arena_free"): {"check_ref": harness, "blocker": "ALLOC"}}
            with patch.object(cpc, "scan_files", return_value=set()), redirect_stdout(io.StringIO()) as output:
                cpc.print_stats(set(legacy), set(), legacy, set(), root=root)
            self.assertIn("direct fn-in-harness:0", output.getvalue())

    def _validate(self, c_src, contracts_names, exceptions_map, path="native/compiler/sample.c"):
        fns, bodies = cpc.functions_and_bodies(c_src, path)
        all_fns = {(path, f) for f in fns}
        contracts = {(path, f) for f in contracts_names}
        exceptions = {
            (path, fn): {"blocker": blk, "check_ref": "scripts/verify-pal.sh", "reason": "test reason with enough length", "line": 1}
            for fn, blk in exceptions_map.items()
        }
        return cpc.validate_exceptions_and_contracts(all_fns, {path: bodies}, contracts, exceptions)

    def test_pure_scalar_rejected(self):
        src = "static int is_small(int x) { return x < 10; }\n"
        errs = self._validate(src, set(), {"is_small": "ALLOC"})
        self.assertTrue(any("pure/PAL-provable" in e for e in errs), errs)

    def test_pure_array_scan_rejected(self):
        src = """
        static int is_digit(unsigned char c) { return c >= '0' && c <= '9'; }
        static int scan_digits(const unsigned char *s, int n) {
            int i = 0;
            while (i < n && is_digit(s[i])) i++;
            return i;
        }
        """
        errs = self._validate(src, {"is_digit"}, {"scan_digits": "PTR_GRAPH"})
        self.assertTrue(any("pure/PAL-provable" in e for e in errs), errs)

    def test_comment_and_string_fakes_rejected(self):
        src = """
        static int fake_alloc(int x) {
            /* malloc(10) */
            const int y = x + 1;
            return y;
        }
        static int fake_ffi(int x) {
            // napi_create_object
            return x * 2;
        }
        """
        errs = self._validate(src, set(), {"fake_alloc": "ALLOC", "fake_ffi": "FFI"})
        self.assertEqual(len(errs), 2, errs)

    def test_real_alloc_accepted(self):
        src = """
        #include <stdlib.h>
        static void *grow_buf(void *p, size_t n) { return realloc(p, n); }
        """
        errs = self._validate(src, set(), {"grow_buf": "ALLOC"})
        self.assertEqual(errs, [])

    def test_recursion_and_non_recursion(self):
        src = """
        static int self_rec(int n) { return n <= 0 ? 0 : self_rec(n - 1); }
        static int mut_b(int n);
        static int mut_a(int n) { return n <= 0 ? 0 : mut_b(n - 1); }
        static int mut_b(int n) { return n <= 0 ? 0 : mut_a(n - 1); }
        static int non_rec_leaf(int n) { return n + 1; }
        static int non_rec_caller(int n) { return non_rec_leaf(n); }
        """
        errs_ok = self._validate(src, set(), {"self_rec": "RECURSION", "mut_a": "RECURSION", "mut_b": "RECURSION"})
        self.assertEqual(errs_ok, [])
        errs_bad = self._validate(src, {"non_rec_leaf"}, {"non_rec_caller": "RECURSION"})
        self.assertTrue(any("pure/PAL-provable" in e for e in errs_bad), errs_bad)

    def test_wrapper_validation(self):
        src = """
        static int proved_kernel(int x) _ensures(return == x + 1) { return x + 1; }
        static int thin_wrap(int x) { return proved_kernel(x); }
        static int fake_wrap(int x) { return x * 2; }
        """
        self.assertEqual(self._validate(src, {"proved_kernel"}, {"thin_wrap": "WRAPPER"}), [])
        errs = self._validate(src, {"proved_kernel"}, {"fake_wrap": "WRAPPER"})
        self.assertTrue(any("not evidenced" in e for e in errs), errs)

    def test_pure_const_char_ptr_rejected_as_cstr(self):
        src = """
        static int path_is_abs(const char *p) { return p[0] == '/'; }
        """
        errs = self._validate(src, set(), {"path_is_abs": "CSTR"})
        self.assertTrue(any("pure/PAL-provable" in e for e in errs), errs)

    def test_pure_macro_call_rejected_as_ptr_graph(self):
        src = """
        #define MY_MAX(a, b) ((a) > (b) ? (a) : (b))
        static int clamp_hi(int x, int y) { return MY_MAX(x, y); }
        """
        pm = cpc.collect_pure_macros(src)
        fns, bodies = cpc.functions_and_bodies(src, "native/compiler/sample.c")
        all_fns = {("native/compiler/sample.c", f) for f in fns}
        exc = {
            ("native/compiler/sample.c", "clamp_hi"): {
                "blocker": "PTR_GRAPH",
                "check_ref": "scripts/verify-pal.sh",
                "reason": "test reason with enough length",
                "line": 1,
            }
        }
        errs = cpc.validate_exceptions_and_contracts(
            all_fns, {"native/compiler/sample.c": bodies}, set(), exc,
            pure_macros_by_file={"native/compiler/sample.c": pm},
        )
        self.assertTrue(any("pure/PAL-provable" in e for e in errs), errs)

    def test_missing_ensures_and_unsupported_iff_rejected(self):
        src = """
        static int no_ens(int x) _requires(x > 0) { return x + 1; }
        static int bad_iff(int x) _ensures(return <==> (x > 0)) { return x > 0; }
        static void ok_void(int x) _requires(x > 0) { (void)x; }
        """
        errs = self._validate(src, {"no_ens", "bad_iff", "ok_void"}, {})
        self.assertTrue(any("missing _ensures" in e for e in errs), errs)
        self.assertTrue(any("<==>" in e for e in errs), errs)
        self.assertFalse(any("ok_void" in e for e in errs), errs)

    def test_trivial_pal_contracts_rejected(self):
        src = """
        static int bad1(int x) _ensures(true) { return x; }
        static int bad2(int x) _ensures(return == return) { return x; }
        static int bad3(int x) _requires(false) _ensures(return == x) { return x; }
        static int bad4(int x) _ensures(1 == 1) { return x; }
        static int good(int x) _ensures(return == x) { return x; }
        """
        errs = self._validate(src, {"bad1", "bad2", "bad3", "bad4", "good"}, {})
        self.assertEqual(len(errs), 4, errs)
        self.assertFalse(any("good" in e for e in errs))

    def test_tsv_schema_rejects_bulk_duplicate_missing_ref(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            (root / "verification").mkdir()
            (root / "scripts").mkdir()
            (root / "scripts/real.sh").write_text("#!/bin/sh\n")

            # Bulk multi-function row -> rejected
            (root / "verification/unproved-c.tsv").write_text(
                "native/a.c\tfn1 fn2\tALLOC\tscripts/real.sh\treason long enough to pass\n"
            )
            with self.assertRaises(SystemExit):
                cpc.read_exceptions(root=root)

            # Duplicate row -> rejected
            (root / "verification/unproved-c.tsv").write_text(
                "native/a.c\tfn1\tALLOC\tscripts/real.sh\treason long enough to pass\n"
                "native/a.c\tfn1\tALLOC\tscripts/real.sh\treason long enough to pass\n"
            )
            with self.assertRaises(SystemExit):
                cpc.read_exceptions(root=root)

            # Missing check_ref -> rejected
            (root / "verification/unproved-c.tsv").write_text(
                "native/a.c\tfn1\tALLOC\tscripts/nonexistent.sh\treason long enough to pass\n"
            )
            with self.assertRaises(SystemExit):
                cpc.read_exceptions(root=root)

            # ALLOC row with bare scripts/verify-cbmc.sh -> rejected
            (root / "scripts/verify-cbmc.sh").write_text(
                'schedule_proof "k" "l" "verification/cbmc/verify_alloc.c" "" ""\n'
            )
            (root / "scripts/verify-tla.sh").write_text(
                'schedule_tlc "Spec" "Spec.cfg" "Spec.tla" 0\n'
            )
            (root / "verification/unproved-c.tsv").write_text(
                "native/a.c\tfn1\tALLOC\tscripts/verify-cbmc.sh\treason long enough to pass\n"
            )
            with self.assertRaises(SystemExit):
                cpc.read_exceptions(root=root)

            # ALLOC row with unregistered CBMC file -> rejected
            (root / "verification/cbmc").mkdir()
            (root / "verification/cbmc/orphan.c").write_text("void proof(void) {}\n")
            (root / "verification/unproved-c.tsv").write_text(
                "native/a.c\tfn1\tALLOC\tverification/cbmc/orphan.c\treason long enough to pass\n"
            )
            with self.assertRaises(SystemExit):
                cpc.read_exceptions(root=root)

            # ALLOC row with unregistered .tla outside verify-tla.sh -> rejected
            (root / "verification/tla").mkdir()
            (root / "verification/tla/Unregistered.tla").write_text("---- MODULE Unregistered ----\n====\n")
            (root / "verification/unproved-c.tsv").write_text(
                "native/a.c\tfn1\tALLOC\tverification/tla/Unregistered.tla\treason long enough to pass\n"
            )
            with self.assertRaises(SystemExit):
                cpc.read_exceptions(root=root)

            # Valid ALLOC row with CI-registered TMC/CBMC harness -> accepted
            (root / "scripts/verify-real.sh").write_text("#!/bin/sh\n")
            (root / "verification/cbmc/verify_alloc.c").write_text("void proof(void) {}\n")
            (root / "verification/unproved-c.tsv").write_text(
                "native/a.c\tfn1\tALLOC\tverification/cbmc/verify_alloc.c; scripts/verify-real.sh#target\treason long enough to pass\n"
            )
            rows = cpc.read_exceptions(root=root)
            self.assertIn(("native/a.c", "fn1"), rows)

            with patch.object(cpc, "legacy_cbmc_refs", return_value=set()):
                with self.assertRaises(SystemExit):
                    cpc.read_exceptions(root=root)

            # Valid non-ALLOC row with approved verification prefix -> accepted
            (root / "verification/unproved-c.tsv").write_text(
                "native/a.c\tfn1\tIO\tscripts/verify-real.sh#target\treason long enough to pass\n"
            )
            rows = cpc.read_exceptions(root=root)
            self.assertIn(("native/a.c", "fn1"), rows)

            # Unapproved non-verification file (e.g. package.json) -> rejected
            (root / "package.json").write_text("{}\n")
            (root / "verification/unproved-c.tsv").write_text(
                "native/a.c\tfn1\tIO\tpackage.json\treason long enough to pass\n"
            )
            with self.assertRaises(SystemExit):
                cpc.read_exceptions(root=root)

    def test_legacy_no_ensures_allowlist_is_empty(self):
        self.assertEqual(cpc.LEGACY_NO_ENSURES_ALLOWLIST, set())

    def test_pal_limit_restricted_to_allowlist(self):
        src = "static int add1(int x) { return x + 1; }\n"
        errs = self._validate(src, set(), {"add1": "PAL_LIMIT"})
        self.assertTrue(any("PAL_LIMIT_ALLOWLIST" in e for e in errs), errs)

    def test_wrapper_rejects_loops_and_cross_file_proved(self):
        src = """
        static int proved_kernel(int x) _ensures(return == x + 1) { return x + 1; }
        static int loop_wrap(int n) {
            int s = 0;
            for (int i = 0; i < n; i++) s += proved_kernel(i);
            return s;
        }
        """
        errs = self._validate(src, {"proved_kernel"}, {"loop_wrap": "WRAPPER"})
        self.assertTrue(any("not evidenced" in e for e in errs), errs)

    def test_stub_rejects_arbitrary_function_in_fuzz_c(self):
        src = """
        static int fake_stub(int x) {
            if (x > 0) return x + 1;
            return 0;
        }
        """
        errs = self._validate(src, set(), {"fake_stub": "STUB"}, path="native/compiler/fuzz.c")
        self.assertTrue(any("not evidenced" in e for e in errs), errs)

    def test_extra_trivial_contract_patterns_rejected(self):
        src = """
        static int t1(int x) _ensures((true)) { return x; }
        static int t2(int x) _ensures(x == x) { return x; }
        static unsigned t3(unsigned x) _ensures(return <= UINT32_MAX) { return x; }
        """
        errs = self._validate(src, {"t1", "t2", "t3"}, {})
        self.assertEqual(len(errs), 3, errs)

    def test_semicolon_only_and_directory_check_ref_rejected(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            (root / "verification").mkdir()
            (root / "test").mkdir()
            (root / "verification/unproved-c.tsv").write_text(
                "native/a.c\tfn1\tIO\t;\treason long enough to pass\n"
            )
            with self.assertRaises(SystemExit):
                cpc.read_exceptions(root=root)
            (root / "verification/unproved-c.tsv").write_text(
                "native/a.c\tfn1\tIO\ttest\treason long enough to pass\n"
            )
            with self.assertRaises(SystemExit):
                cpc.read_exceptions(root=root)


if __name__ == "__main__":
    unittest.main()
