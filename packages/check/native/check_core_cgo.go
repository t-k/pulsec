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

func verifiedIsSingleton(a uint64) bool {
	return bool(C.PulsecTypeSets_is_singleton(C.uint64_t(a)))
}

func verifiedCoalesceNullish(lhs, nullish, fallback uint64) uint64 {
	return uint64(C.PulsecTypeFlow_coalesce_nullish(
		C.uint64_t(lhs),
		C.uint64_t(nullish),
		C.uint64_t(fallback),
	))
}

func verifiedDistributeCond3(src, r0, r1, r2 uint64) uint64 {
	return uint64(C.PulsecTypeFlow_distribute_cond3(
		C.uint64_t(src),
		C.uint64_t(r0),
		C.uint64_t(r1),
		C.uint64_t(r2),
	))
}

func verifiedAssignValid(declared, rhs uint64, mutable bool) bool {
	return bool(C.PulsecTypeFlow_check_assign_valid(
		C.uint64_t(declared),
		C.uint64_t(rhs),
		C.bool(mutable),
	))
}

func verifiedAssignFlow(declared, current, rhs uint64, mutable, closureWrite bool) uint64 {
	return uint64(C.PulsecTypeFlow_check_assign_flow(
		C.uint64_t(declared),
		C.uint64_t(current),
		C.uint64_t(rhs),
		C.bool(mutable),
		C.bool(closureWrite),
	))
}

func verifiedMemberAccess(receiver, required uint64) bool {
	return bool(C.PulsecTypeFlow_check_member_access(
		C.uint64_t(receiver),
		C.uint64_t(required),
	))
}

func verifiedArgAssignable(actual, expected uint64, allowNever bool) bool {
	return bool(C.PulsecTypeFlow_check_arg_assignable(
		C.uint64_t(actual),
		C.uint64_t(expected),
		C.bool(allowNever),
	))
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

func verifiedJoinEnvBatch(thenEnv, elseEnv, out []uint64, count uint32, thenContinues, elseContinues bool) bool {
	var tPtr, ePtr, outPtr *C.uint64_t
	if len(thenEnv) > 0 {
		tPtr = (*C.uint64_t)(unsafe.Pointer(&thenEnv[0]))
	}
	if len(elseEnv) > 0 {
		ePtr = (*C.uint64_t)(unsafe.Pointer(&elseEnv[0]))
	}
	if len(out) > 0 {
		outPtr = (*C.uint64_t)(unsafe.Pointer(&out[0]))
	}
	return bool(C.pulsec_check_join_env_batch(
		tPtr,
		C.uint32_t(len(thenEnv)),
		ePtr,
		C.uint32_t(len(elseEnv)),
		outPtr,
		C.uint32_t(len(out)),
		C.uint32_t(count),
		C.bool(thenContinues),
		C.bool(elseContinues),
	))
}

func verifiedWidenCapturedBatch(declared, current []uint64, captured []uint8, out []uint64, count uint32) bool {
	var dPtr, cPtr, outPtr *C.uint64_t
	var fPtr *C.uint8_t
	if len(declared) > 0 {
		dPtr = (*C.uint64_t)(unsafe.Pointer(&declared[0]))
	}
	if len(current) > 0 {
		cPtr = (*C.uint64_t)(unsafe.Pointer(&current[0]))
	}
	if len(captured) > 0 {
		fPtr = (*C.uint8_t)(unsafe.Pointer(&captured[0]))
	}
	if len(out) > 0 {
		outPtr = (*C.uint64_t)(unsafe.Pointer(&out[0]))
	}
	return bool(C.pulsec_check_widen_captured_batch(
		dPtr,
		C.uint32_t(len(declared)),
		cPtr,
		C.uint32_t(len(current)),
		fPtr,
		C.uint32_t(len(captured)),
		outPtr,
		C.uint32_t(len(out)),
		C.uint32_t(count),
	))
}
