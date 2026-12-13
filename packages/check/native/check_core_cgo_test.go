package main

import (
	"testing"
)

func TestVerifiedTypeSetsAndFlowBridge(t *testing.T) {
	if !verifiedFits(0x3, 0x7) || verifiedFits(0, 0x7) || verifiedFits(0x8, 0x7) {
		t.Fatalf("unexpected verifiedFits results")
	}
	if !verifiedSubset(0, 0) || !verifiedSubset(0x5, 0x7) || verifiedSubset(0x7, 0x5) {
		t.Fatalf("unexpected verifiedSubset results")
	}
	if !verifiedDisjoint(0x5, 0xa) || verifiedDisjoint(0x5, 0x4) {
		t.Fatalf("unexpected verifiedDisjoint results")
	}
	if verifiedIsSingleton(0) || !verifiedIsSingleton(1<<17) || verifiedIsSingleton(0x3) {
		t.Fatalf("unexpected verifiedIsSingleton results")
	}
	if got := verifiedCoalesceNullish(0x05, 0x04, 0x10); got != 0x11 {
		t.Fatalf("coalesce(nullable) = %#x, want 0x11", got)
	}
	if got := verifiedCoalesceNullish(0x01, 0x04, 0x10); got != 0x01 {
		t.Fatalf("coalesce(non-null) = %#x, want 0x01", got)
	}
	thenEnv := []uint64{0x01, 0x02, 0x04}
	elseEnv := []uint64{0x10, 0x20, 0x40}
	outEnv := []uint64{0xdead, 0xbeef, 0xcafe}
	if !verifiedJoinEnvBatch(thenEnv, elseEnv, outEnv, 2, true, true) {
		t.Fatalf("joinEnvBatch failed")
	}
	if outEnv[0] != 0x11 || outEnv[1] != 0x22 || outEnv[2] != 0xcafe {
		t.Fatalf("joinEnvBatch output = %#x", outEnv)
	}
	if !verifiedJoinEnvBatch(thenEnv, elseEnv, outEnv, 2, false, false) || outEnv[0] != 0 || outEnv[1] != 0 || outEnv[2] != 0xcafe {
		t.Fatalf("joinEnvBatch unreachable = %#x", outEnv)
	}
	decls := []uint64{0xff, 0xf0, 0x0f}
	currs := []uint64{0x01, 0x10, 0x05}
	caps := []uint8{1, 0, 1}
	outWiden := []uint64{0xaa, 0xbb, 0xcc}
	if !verifiedWidenCapturedBatch(decls, currs, caps, outWiden, 2) {
		t.Fatalf("widenCapturedBatch failed")
	}
	if outWiden[0] != 0xff || outWiden[1] != 0x10 || outWiden[2] != 0xcc {
		t.Fatalf("widenCapturedBatch output = %#x", outWiden)
	}
	if got := verifiedIntersect(0x0f, 0x33); got != 0x03 {
		t.Fatalf("intersect = %#x, want 0x3", got)
	}
	if got := verifiedExclude(0x0f, 0x03); got != 0x0c {
		t.Fatalf("exclude = %#x, want 0xc", got)
	}
	if got := verifiedJoin(0x05, 0x0a); got != 0x0f {
		t.Fatalf("join = %#x, want 0xf", got)
	}

	in := []uint64{0x0f, 0xf0, 0xff}
	gd := []uint64{0x03, 0x30, 0x55}
	out := []uint64{0xdead, 0xbeef, 0xcafe}
	if !verifiedJoinBatch(in, gd, out, 2, true, false) {
		t.Fatalf("expected valid batch join to succeed")
	}
	if out[0] != 0x03 || out[1] != 0x30 || out[2] != 0xcafe {
		t.Fatalf("unexpected batch output: %#x", out)
	}
	// Short output capacity must fail without touching out.
	saved := append([]uint64(nil), out...)
	if verifiedJoinBatch(in, gd, out[:1], 2, false, true) {
		t.Fatalf("expected short output batch to fail")
	}
	for i := range saved {
		if out[i] != saved[i] {
			t.Fatalf("out[%d] mutated on failed batch: got %#x want %#x", i, out[i], saved[i])
		}
	}
	// Scalar and batch must agree across all branch combinations.
	for _, tc := range [][2]bool{{false, false}, {false, true}, {true, false}, {true, true}} {
		got := make([]uint64, len(in))
		if !verifiedJoinBatch(in, gd, got, uint32(len(in)), tc[0], tc[1]) {
			t.Fatalf("batch failed for %v", tc)
		}
		for i := range in {
			want := verifiedJoinReachable(in[i], gd[i], tc[0], tc[1])
			if got[i] != want {
				t.Fatalf("branch %v slot %d: batch %#x != scalar %#x", tc, i, got[i], want)
			}
		}
	}
}

func BenchmarkVerifiedJoinScalar16(b *testing.B) {
	in := make([]uint64, 16)
	gd := make([]uint64, 16)
	out := make([]uint64, 16)
	for i := range in {
		in[i] = uint64(i*7 + 1)
		gd[i] = uint64(i*3 + 5)
	}
	b.ResetTimer()
	for b.Loop() {
		for i := range in {
			out[i] = verifiedJoinReachable(in[i], gd[i], true, false)
		}
	}
}

func BenchmarkVerifiedJoinBatch16(b *testing.B) {
	in := make([]uint64, 16)
	gd := make([]uint64, 16)
	out := make([]uint64, 16)
	for i := range in {
		in[i] = uint64(i*7 + 1)
		gd[i] = uint64(i*3 + 5)
	}
	b.ResetTimer()
	for b.Loop() {
		verifiedJoinBatch(in, gd, out, 16, true, false)
	}
}
