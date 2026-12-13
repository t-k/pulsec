package main

/*
#cgo CFLAGS: -std=c11 -O3 -I${SRCDIR}/csrc
#include "Custard.h"
#include "type-flow.h"
*/
import "C"
import "unsafe"

func verifiedIntersect(a, b uint64) uint64 {
	return uint64(C.PulsecTypeSets_intersect(C.uint64_t(a), C.uint64_t(b)))
}

func verifiedExclude(a, b uint64) uint64 {
	return uint64(C.PulsecTypeSets_exclude(C.uint64_t(a), C.uint64_t(b)))
}

func verifiedJoin(a, b uint64) uint64 {
	return uint64(C.PulsecTypeSets_join(C.uint64_t(a), C.uint64_t(b)))
}

func verifiedSubset(a, b uint64) bool {
	return bool(C.PulsecTypeSets_subset(C.uint64_t(a), C.uint64_t(b)))
}

func verifiedFits(a, b uint64) bool {
	return bool(C.PulsecTypeSets_fits(C.uint64_t(a), C.uint64_t(b)))
}

func verifiedDisjoint(a, b uint64) bool {
	return bool(C.PulsecTypeSets_disjoint(C.uint64_t(a), C.uint64_t(b)))
}

func verifiedJoinReachable(incoming, test uint64, yesContinues, noContinues bool) uint64 {
	return uint64(C.PulsecTypeFlow_join_reachable(
		C.uint64_t(incoming),
		C.uint64_t(test),
		C.bool(yesContinues),
		C.bool(noContinues),
	))
}

func verifiedJoinBatch(input, guard, out []uint64, count uint32, yesContinues, noContinues bool) bool {
	var inPtr, gdPtr, outPtr *C.uint64_t
	if len(input) > 0 {
		inPtr = (*C.uint64_t)(unsafe.Pointer(&input[0]))
	}
	if len(guard) > 0 {
		gdPtr = (*C.uint64_t)(unsafe.Pointer(&guard[0]))
	}
	if len(out) > 0 {
		outPtr = (*C.uint64_t)(unsafe.Pointer(&out[0]))
	}
	return bool(C.pulsec_check_join_batch(
		inPtr,
		C.uint32_t(len(input)),
		gdPtr,
		C.uint32_t(len(guard)),
		outPtr,
		C.uint32_t(len(out)),
		C.uint32_t(count),
		C.bool(yesContinues),
		C.bool(noContinues),
	))
}
