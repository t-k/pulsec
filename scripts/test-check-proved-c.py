#!/usr/bin/env python3
"""Unit & regression tests for scripts/check-proved-c.py anti-slacking gates."""

import importlib.util
from pathlib import Path
import tempfile
import unittest

SCRIPT = Path(__file__).resolve().parent / "check-proved-c.py"
spec = importlib.util.spec_from_file_location("check_proved_c", SCRIPT)
cpc = importlib.util.module_from_spec(spec)
spec.loader.exec_module(cpc)


class TestAntiSlackingGates(unittest.TestCase):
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
        static int proved_kernel(int x) { return x + 1; }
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

    def test_trivial_pal_contracts_rejected(self):
        src = """
        static int bad1(int x) _ensures(true) { return x; }
        static int bad2(int x) _ensures(return == return) { return x; }
        static int bad3(int x) _requires(false) { return x; }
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

            # Valid row -> accepted
            (root / "verification/unproved-c.tsv").write_text(
                "native/a.c\tfn1\tALLOC\tscripts/real.sh#target\treason long enough to pass\n"
            )
            rows = cpc.read_exceptions(root=root)
            self.assertIn(("native/a.c", "fn1"), rows)


if __name__ == "__main__":
    unittest.main()
