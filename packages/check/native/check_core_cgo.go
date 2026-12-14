package main

/*
#cgo CFLAGS: -std=c11 -O3 -I${SRCDIR}/csrc
#cgo noescape pulsec_check_lookup_prop
#cgo nocallback pulsec_check_lookup_prop
#cgo noescape pulsec_check_is_subtype
#cgo nocallback pulsec_check_is_subtype
#include "Custard.h"
#include "type-flow.h"
#include "PulsecTypeIR.h"
#include "type-ir.h"
#include "PulsecTypeOps.h"
#include "type-ops.h"
#include "PulsecStmtCheck.h"
#include "stmt-check.h"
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

const (
	tkNever        uint8  = C.PULSEC_TK_NEVER
	tkAny          uint8  = C.PULSEC_TK_ANY
	tkUnknown      uint8  = C.PULSEC_TK_UNKNOWN
	tkPrim         uint8  = C.PULSEC_TK_PRIM
	tkLiteral      uint8  = C.PULSEC_TK_LITERAL
	tkArray        uint8  = C.PULSEC_TK_ARRAY
	tkTuple        uint8  = C.PULSEC_TK_TUPLE
	tkUnion        uint8  = C.PULSEC_TK_UNION
	tkIntersection uint8  = C.PULSEC_TK_INTERSECTION
	tkRecord       uint8  = C.PULSEC_TK_RECORD
	tkFunction     uint8  = C.PULSEC_TK_FUNCTION
	tkNominal      uint8  = C.PULSEC_TK_NOMINAL
	tkTypeParam    uint8  = C.PULSEC_TK_TYPE_PARAM

	flagReadonly uint8  = C.PULSEC_FLAG_READONLY
	flagOptional uint8  = C.PULSEC_FLAG_OPTIONAL
	flagRest     uint8  = C.PULSEC_FLAG_REST
	flagAlias     uint8  = 8
	flagAnyFunc   uint8  = 16
	flagDollarKey        uint8  = 32
	flagMappedPropKeyAny uint8  = 64
	flagMethod           uint8  = 128
	invalidIRID   uint32 = C.PULSEC_INVALID_ID

	keyIndexString uint32 = C.PULSEC_KEY_INDEX_STRING
	keyIndexNumber uint32 = C.PULSEC_KEY_INDEX_NUMBER
	keyIndexDollar uint32 = 0xfffffff2

	bopArith      uint8 = C.PULSEC_BOP_ARITH
	bopAdd        uint8 = C.PULSEC_BOP_ADD
	bopRel        uint8 = C.PULSEC_BOP_REL
	bopEq         uint8 = C.PULSEC_BOP_EQ
	bopIn         uint8 = C.PULSEC_BOP_IN
	bopInstanceof uint8 = C.PULSEC_BOP_INSTANCEOF
)

type subtypeEntry struct {
	src, dst uint32
	gen      uint64
	result   bool
}

// typeArena holds flat SoA type nodes for the verified F*/Pulse/PAL subtyping core.
type typeArena struct {
	gen       uint64
	sub       []subtypeEntry
	kinds     []uint8
	flags     []uint8
	masks     []uint64
	dataA     []uint32
	dataB     []uint32
	elems     []uint32
	propKeys  []uint32
	propTypes []uint32
	propFlags []uint8
}

func (a *typeArena) addNode(kind, flags uint8, mask uint64, da, db uint32) uint32 {
	id := uint32(len(a.kinds))
	a.kinds = append(a.kinds, kind)
	a.flags = append(a.flags, flags)
	a.masks = append(a.masks, mask)
	a.dataA = append(a.dataA, da)
	a.dataB = append(a.dataB, db)
	return id
}

// 公開された型の更新は必ずここを通し、更新前のCの判定を無効にする。
func (a *typeArena) patchDataB(id, value uint32) {
	if a.dataB[id] != value {
		a.dataB[id] = value
		a.gen++
	}
}

func (a *typeArena) addFlags(id uint32, flags uint8) {
	if a.flags[id]&flags != flags {
		a.flags[id] |= flags
		a.gen++
	}
}

func (a *typeArena) patchElem(index, value uint32) {
	a.elems[index] = value
	a.gen++
}

func (a *typeArena) patchProp(index, value uint32) {
	a.propTypes[index] = value
	a.gen++
}

func (a *typeArena) isSubtype(src, dst, fuel uint32) bool {
	if len(a.kinds) == 0 {
		return false
	}
	if fuel > 0 && fuel < 64 {
		fuel = 64
	}
	// 新しい型の追加だけでは既存の型グラフは変わらない。標準の深さの判定だけを保存する。
	var slot *subtypeEntry
	if fuel == 64 && int(src) < len(a.kinds) && int(dst) < len(a.kinds) {
		if a.sub == nil {
			a.sub = make([]subtypeEntry, 1024)
			a.gen++
		}
		slot = &a.sub[(src*31+dst)&1023]
		if slot.gen == a.gen && slot.src == src && slot.dst == dst {
			return slot.result
		}
	}
	var ePtr, pkPtr, ptPtr *C.uint32_t
	var pfPtr *C.uint8_t
	if len(a.elems) > 0 {
		ePtr = (*C.uint32_t)(unsafe.Pointer(&a.elems[0]))
	}
	if len(a.propKeys) > 0 {
		pkPtr = (*C.uint32_t)(unsafe.Pointer(&a.propKeys[0]))
		ptPtr = (*C.uint32_t)(unsafe.Pointer(&a.propTypes[0]))
		pfPtr = (*C.uint8_t)(unsafe.Pointer(&a.propFlags[0]))
	}
	result := bool(C.pulsec_check_is_subtype(
		(*C.uint8_t)(unsafe.Pointer(&a.kinds[0])), C.uint32_t(len(a.kinds)),
		(*C.uint8_t)(unsafe.Pointer(&a.flags[0])), C.uint32_t(len(a.flags)),
		(*C.uint64_t)(unsafe.Pointer(&a.masks[0])), C.uint32_t(len(a.masks)),
		(*C.uint32_t)(unsafe.Pointer(&a.dataA[0])), C.uint32_t(len(a.dataA)),
		(*C.uint32_t)(unsafe.Pointer(&a.dataB[0])), C.uint32_t(len(a.dataB)),
		ePtr, C.uint32_t(len(a.elems)),
		pkPtr, C.uint32_t(len(a.propKeys)),
		ptPtr, C.uint32_t(len(a.propTypes)),
		pfPtr, C.uint32_t(len(a.propFlags)),
		C.uint32_t(len(a.kinds)),
		C.uint32_t(len(a.elems)),
		C.uint32_t(len(a.propKeys)),
		C.uint32_t(src),
		C.uint32_t(dst),
		C.uint32_t(fuel),
	))
	if slot != nil {
		*slot = subtypeEntry{src, dst, a.gen, result}
	}
	return result
}

func (a *typeArena) lookupProp(tid, keyID, fuel uint32) (uint32, uint8, bool) {
	if len(a.kinds) == 0 {
		return 0, 0, false
	}
	var ePtr, pkPtr, ptPtr *C.uint32_t
	var pfPtr *C.uint8_t
	if len(a.elems) > 0 {
		ePtr = (*C.uint32_t)(unsafe.Pointer(&a.elems[0]))
	}
	if len(a.propKeys) > 0 {
		pkPtr = (*C.uint32_t)(unsafe.Pointer(&a.propKeys[0]))
		ptPtr = (*C.uint32_t)(unsafe.Pointer(&a.propTypes[0]))
		pfPtr = (*C.uint8_t)(unsafe.Pointer(&a.propFlags[0]))
	}
	var outT C.uint32_t
	var outF C.uint8_t
	ok := bool(C.pulsec_check_lookup_prop(
		(*C.uint8_t)(unsafe.Pointer(&a.kinds[0])), C.uint32_t(len(a.kinds)),
		(*C.uint8_t)(unsafe.Pointer(&a.flags[0])), C.uint32_t(len(a.flags)),
		(*C.uint64_t)(unsafe.Pointer(&a.masks[0])), C.uint32_t(len(a.masks)),
		(*C.uint32_t)(unsafe.Pointer(&a.dataA[0])), C.uint32_t(len(a.dataA)),
		(*C.uint32_t)(unsafe.Pointer(&a.dataB[0])), C.uint32_t(len(a.dataB)),
		ePtr, C.uint32_t(len(a.elems)),
		pkPtr, C.uint32_t(len(a.propKeys)),
		ptPtr, C.uint32_t(len(a.propTypes)),
		pfPtr, C.uint32_t(len(a.propFlags)),
		C.uint32_t(len(a.kinds)), C.uint32_t(len(a.elems)), C.uint32_t(len(a.propKeys)),
		C.uint32_t(tid), C.uint32_t(keyID), C.uint32_t(fuel),
		&outT, &outF,
	))
	return uint32(outT), uint8(outF), ok
}

func (a *typeArena) checkCall(fnTID uint32, args []uint32, fuel uint32) (uint32, bool) {
	if len(a.kinds) == 0 {
		return 0, false
	}
	var ePtr, pkPtr, ptPtr, argPtr *C.uint32_t
	var pfPtr *C.uint8_t
	if len(a.elems) > 0 {
		ePtr = (*C.uint32_t)(unsafe.Pointer(&a.elems[0]))
	}
	if len(a.propKeys) > 0 {
		pkPtr = (*C.uint32_t)(unsafe.Pointer(&a.propKeys[0]))
		ptPtr = (*C.uint32_t)(unsafe.Pointer(&a.propTypes[0]))
		pfPtr = (*C.uint8_t)(unsafe.Pointer(&a.propFlags[0]))
	}
	if len(args) > 0 {
		argPtr = (*C.uint32_t)(unsafe.Pointer(&args[0]))
	}
	var outRet C.uint32_t
	ok := bool(C.pulsec_check_call(
		(*C.uint8_t)(unsafe.Pointer(&a.kinds[0])), C.uint32_t(len(a.kinds)),
		(*C.uint8_t)(unsafe.Pointer(&a.flags[0])), C.uint32_t(len(a.flags)),
		(*C.uint64_t)(unsafe.Pointer(&a.masks[0])), C.uint32_t(len(a.masks)),
		(*C.uint32_t)(unsafe.Pointer(&a.dataA[0])), C.uint32_t(len(a.dataA)),
		(*C.uint32_t)(unsafe.Pointer(&a.dataB[0])), C.uint32_t(len(a.dataB)),
		ePtr, C.uint32_t(len(a.elems)),
		pkPtr, C.uint32_t(len(a.propKeys)),
		ptPtr, C.uint32_t(len(a.propTypes)),
		pfPtr, C.uint32_t(len(a.propFlags)),
		argPtr, C.uint32_t(len(args)),
		C.uint32_t(len(a.kinds)), C.uint32_t(len(a.elems)), C.uint32_t(len(a.propKeys)), C.uint32_t(len(args)),
		C.uint32_t(fnTID), C.uint32_t(fuel),
		&outRet,
	))
	return uint32(outRet), ok
}

func (a *typeArena) checkBinaryOp(op uint8, lhs, rhs, fuel uint32) bool {
	if len(a.kinds) == 0 {
		return false
	}
	var ePtr, pkPtr, ptPtr *C.uint32_t
	var pfPtr *C.uint8_t
	if len(a.elems) > 0 {
		ePtr = (*C.uint32_t)(unsafe.Pointer(&a.elems[0]))
	}
	if len(a.propKeys) > 0 {
		pkPtr = (*C.uint32_t)(unsafe.Pointer(&a.propKeys[0]))
		ptPtr = (*C.uint32_t)(unsafe.Pointer(&a.propTypes[0]))
		pfPtr = (*C.uint8_t)(unsafe.Pointer(&a.propFlags[0]))
	}
	return bool(C.pulsec_check_binary_op(
		(*C.uint8_t)(unsafe.Pointer(&a.kinds[0])), C.uint32_t(len(a.kinds)),
		(*C.uint8_t)(unsafe.Pointer(&a.flags[0])), C.uint32_t(len(a.flags)),
		(*C.uint64_t)(unsafe.Pointer(&a.masks[0])), C.uint32_t(len(a.masks)),
		(*C.uint32_t)(unsafe.Pointer(&a.dataA[0])), C.uint32_t(len(a.dataA)),
		(*C.uint32_t)(unsafe.Pointer(&a.dataB[0])), C.uint32_t(len(a.dataB)),
		ePtr, C.uint32_t(len(a.elems)),
		pkPtr, C.uint32_t(len(a.propKeys)),
		ptPtr, C.uint32_t(len(a.propTypes)),
		pfPtr, C.uint32_t(len(a.propFlags)),
		C.uint32_t(len(a.kinds)), C.uint32_t(len(a.elems)), C.uint32_t(len(a.propKeys)),
		C.uint8_t(op), C.uint32_t(lhs), C.uint32_t(rhs), C.uint32_t(fuel),
	))
}

func (a *typeArena) checkIndex(objTID, idxTID, fuel uint32) (uint32, uint8, bool) {
	if len(a.kinds) == 0 {
		return 0, 0, false
	}
	var ePtr, pkPtr, ptPtr *C.uint32_t
	var pfPtr *C.uint8_t
	if len(a.elems) > 0 {
		ePtr = (*C.uint32_t)(unsafe.Pointer(&a.elems[0]))
	}
	if len(a.propKeys) > 0 {
		pkPtr = (*C.uint32_t)(unsafe.Pointer(&a.propKeys[0]))
		ptPtr = (*C.uint32_t)(unsafe.Pointer(&a.propTypes[0]))
		pfPtr = (*C.uint8_t)(unsafe.Pointer(&a.propFlags[0]))
	}
	var outE C.uint32_t
	var outF C.uint8_t
	ok := bool(C.pulsec_check_index(
		(*C.uint8_t)(unsafe.Pointer(&a.kinds[0])), C.uint32_t(len(a.kinds)),
		(*C.uint8_t)(unsafe.Pointer(&a.flags[0])), C.uint32_t(len(a.flags)),
		(*C.uint64_t)(unsafe.Pointer(&a.masks[0])), C.uint32_t(len(a.masks)),
		(*C.uint32_t)(unsafe.Pointer(&a.dataA[0])), C.uint32_t(len(a.dataA)),
		(*C.uint32_t)(unsafe.Pointer(&a.dataB[0])), C.uint32_t(len(a.dataB)),
		ePtr, C.uint32_t(len(a.elems)),
		pkPtr, C.uint32_t(len(a.propKeys)),
		ptPtr, C.uint32_t(len(a.propTypes)),
		pfPtr, C.uint32_t(len(a.propFlags)),
		C.uint32_t(len(a.kinds)), C.uint32_t(len(a.elems)), C.uint32_t(len(a.propKeys)),
		C.uint32_t(objTID), C.uint32_t(idxTID), C.uint32_t(fuel),
		&outE, &outF,
	))
	return uint32(outE), uint8(outF), ok
}

const (
	opDecl         uint8 = C.PULSEC_OP_DECL
	opAssign       uint8 = C.PULSEC_OP_ASSIGN
	opCheckSubtype uint8 = C.PULSEC_OP_CHECK_SUBTYPE
	opCheckVar     uint8 = C.PULSEC_OP_CHECK_VAR
	opNarrow       uint8 = C.PULSEC_OP_NARROW
	opWidenVar     uint8 = C.PULSEC_OP_WIDEN_VAR
	opScopePush    uint8 = C.PULSEC_OP_SCOPE_PUSH
	opScopePop     uint8 = C.PULSEC_OP_SCOPE_POP
	opExit         uint8 = C.PULSEC_OP_EXIT
	opSetReachable uint8 = C.PULSEC_OP_SET_REACHABLE
	opMarkUsed     uint8 = C.PULSEC_OP_MARK_USED

	vfMutable     uint8 = C.PULSEC_VF_MUTABLE
	vfUsed        uint8 = C.PULSEC_VF_USED
	vfActive      uint8 = C.PULSEC_VF_ACTIVE
	vfKeepWide    uint8 = C.PULSEC_VF_KEEP_WIDE
	vfRequireUsed uint8 = C.PULSEC_VF_REQUIRE_USED
)

// stmtProgram holds a flat instruction stream executed by the verified Pulse checker.
type stmtProgram struct {
	opKinds []uint8
	opA     []uint32
	opB     []uint32
	opC     []uint32
}

func (p *stmtProgram) emit(op uint8, a, b, c uint32) {
	p.opKinds = append(p.opKinds, op)
	p.opA = append(p.opA, a)
	p.opB = append(p.opB, b)
	p.opC = append(p.opC, c)
}

func (p *stmtProgram) run(a *typeArena, nVars, fuel uint32) bool {
	if a == nil || len(a.kinds) == 0 {
		return false
	}
	var ePtr, pkPtr, ptPtr *C.uint32_t
	var pfPtr *C.uint8_t
	if len(a.elems) > 0 {
		ePtr = (*C.uint32_t)(unsafe.Pointer(&a.elems[0]))
	}
	if len(a.propKeys) > 0 {
		pkPtr = (*C.uint32_t)(unsafe.Pointer(&a.propKeys[0]))
		ptPtr = (*C.uint32_t)(unsafe.Pointer(&a.propTypes[0]))
		pfPtr = (*C.uint8_t)(unsafe.Pointer(&a.propFlags[0]))
	}
	var okPtr *C.uint8_t
	var oaPtr, obPtr, ocPtr *C.uint32_t
	if len(p.opKinds) > 0 {
		okPtr = (*C.uint8_t)(unsafe.Pointer(&p.opKinds[0]))
		oaPtr = (*C.uint32_t)(unsafe.Pointer(&p.opA[0]))
		obPtr = (*C.uint32_t)(unsafe.Pointer(&p.opB[0]))
		ocPtr = (*C.uint32_t)(unsafe.Pointer(&p.opC[0]))
	}
	var dtPtr, ftPtr *C.uint32_t
	var vfPtr, vdPtr *C.uint8_t
	if nVars > 0 {
		dt := make([]uint32, nVars)
		ft := make([]uint32, nVars)
		vf := make([]uint8, nVars)
		vd := make([]uint8, nVars)
		dtPtr = (*C.uint32_t)(unsafe.Pointer(&dt[0]))
		ftPtr = (*C.uint32_t)(unsafe.Pointer(&ft[0]))
		vfPtr = (*C.uint8_t)(unsafe.Pointer(&vf[0]))
		vdPtr = (*C.uint8_t)(unsafe.Pointer(&vd[0]))
	}
	return bool(C.pulsec_check_stmts(
		(*C.uint8_t)(unsafe.Pointer(&a.kinds[0])), C.uint32_t(len(a.kinds)),
		(*C.uint8_t)(unsafe.Pointer(&a.flags[0])), C.uint32_t(len(a.flags)),
		(*C.uint64_t)(unsafe.Pointer(&a.masks[0])), C.uint32_t(len(a.masks)),
		(*C.uint32_t)(unsafe.Pointer(&a.dataA[0])), C.uint32_t(len(a.dataA)),
		(*C.uint32_t)(unsafe.Pointer(&a.dataB[0])), C.uint32_t(len(a.dataB)),
		ePtr, C.uint32_t(len(a.elems)),
		pkPtr, C.uint32_t(len(a.propKeys)),
		ptPtr, C.uint32_t(len(a.propTypes)),
		pfPtr, C.uint32_t(len(a.propFlags)),
		okPtr, C.uint32_t(len(p.opKinds)),
		oaPtr, C.uint32_t(len(p.opA)),
		obPtr, C.uint32_t(len(p.opB)),
		ocPtr, C.uint32_t(len(p.opC)),
		dtPtr, C.uint32_t(nVars),
		ftPtr, C.uint32_t(nVars),
		vfPtr, C.uint32_t(nVars),
		vdPtr, C.uint32_t(nVars),
		C.uint32_t(len(a.kinds)),
		C.uint32_t(len(a.elems)),
		C.uint32_t(len(a.propKeys)),
		C.uint32_t(len(p.opKinds)),
		C.uint32_t(nVars),
		C.uint32_t(fuel),
	))
}
