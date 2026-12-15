package main

import (
	"encoding/binary"
	"slices"
	"sort"
	"strconv"
	"strings"

	"github.com/microsoft/typescript-go/internal/ast"
	"github.com/microsoft/typescript-go/internal/bundled"
	"github.com/microsoft/typescript-go/internal/core"
)

func (c *irModuleChecker) internKey(name string) uint32 {
	if id, ok := c.keys[name]; ok {
		return id
	}
	id := uint32(len(c.keys) + 1)
	c.keys[name] = id
	c.keyNames[id] = name
	return id
}

func (c *irModuleChecker) internNominal(name string, baseTID, argTID uint32) uint32 {
	symID, ok := c.nominals[name]
	if !ok {
		symID = uint32(len(c.nominals) + 1)
		c.nominals[name] = symID
	}
	return c.arena.addNode(tkNominal, 0, uint64(argTID), symID, baseTID)
}

func (c *irModuleChecker) addUnion(members ...uint32) uint32 {
	if len(members) == 0 {
		return c.tNever
	}
	// Deduplicate and flatten immediate unions without heap map allocation for small unions.
	var flatBuf [16]uint32
	flat := flatBuf[:0]
	var seen map[uint32]bool
	hasAny := false
	hasUnknown := false
	var add func(uint32)
	add = func(tid uint32) {
		if tid == c.tNever || hasAny {
			return
		}
		if tid == c.tAny {
			hasAny = true
			return
		}
		if tid == c.tUnknown {
			hasUnknown = true
			return
		}
		if int(tid) < len(c.arena.kinds) && c.arena.kinds[tid] == tkUnion {
			st, cnt := c.arena.dataA[tid], c.arena.dataB[tid]
			for i := uint32(0); i < cnt; i++ {
				add(c.arena.elems[st+i])
			}
			return
		}
		if seen != nil {
			if !seen[tid] {
				seen[tid] = true
				flat = append(flat, tid)
			}
			return
		}
		for _, x := range flat {
			if x == tid {
				return
			}
		}
		flat = append(flat, tid)
		if len(flat) == 16 {
			seen = make(map[uint32]bool, 32)
			for _, x := range flat {
				seen[x] = true
			}
		}
	}
	for _, m := range members {
		add(m)
		if hasAny {
			return c.tAny
		}
	}
	if hasUnknown {
		return c.tUnknown
	}
	// Absorb literals into their widening primitive if that primitive is already present in the union
	// (e.g. `number | 2048` -> `number`, `string | "a"` -> `string`, `boolean | false` -> `boolean`).
	hasPrimMask := uint64(0)
	for _, m := range flat {
		if int(m) < len(c.arena.kinds) && c.arena.kinds[m] == tkPrim {
			hasPrimMask = verifiedJoin(hasPrimMask, c.arena.masks[m])
		}
	}
	if hasPrimMask != 0 {
		pruned := flat[:0]
		for _, m := range flat {
			if int(m) < len(c.arena.kinds) && c.arena.kinds[m] == tkLiteral && verifiedFits(c.arena.masks[m], hasPrimMask) {
				continue
			}
			pruned = append(pruned, m)
		}
		flat = pruned
	}
	if len(flat) == 0 {
		return c.tNever
	}
	if len(flat) == 1 {
		return flat[0]
	}
	if len(flat) == 2 {
		a, b := flat[0], flat[1]
		if a > b {
			a, b = b, a
		}
		k := (uint64(a) << 32) | uint64(b)
		if id, ok := c.union2Cache[k]; ok {
			return id
		}
		start := uint32(len(c.arena.elems))
		c.arena.elems = append(c.arena.elems, flat...)
		id := c.arena.addNode(tkUnion, 0, 0, start, 2)
		c.union2Cache[k] = id
		return id
	}
	if len(flat) == 3 {
		a, b, d := flat[0], flat[1], flat[2]
		if a > b {
			a, b = b, a
		}
		if b > d {
			b, d = d, b
		}
		if a > b {
			a, b = b, a
		}
		k := [3]uint32{a, b, d}
		if id, ok := c.union3Cache[k]; ok {
			return id
		}
		start := uint32(len(c.arena.elems))
		c.arena.elems = append(c.arena.elems, flat...)
		id := c.arena.addNode(tkUnion, 0, 0, start, 3)
		c.union3Cache[k] = id
		return id
	}
	start := uint32(len(c.arena.elems))
	c.arena.elems = append(c.arena.elems, flat...)
	return c.arena.addNode(tkUnion, 0, 0, start, uint32(len(flat)))
}

func (c *irModuleChecker) addIntersection(members ...uint32) uint32 {
	if len(members) == 0 {
		return c.tNever
	}
	hasAny := false
	var buf [8]uint32
	filtered := slices.Grow(buf[:0], len(members))
	for _, m := range members {
		if m == c.tNever {
			return c.tNever
		}
		if m == c.tAny {
			hasAny = true
			continue
		}
		if m == c.tUnknown {
			continue
		}
		filtered = append(filtered, m)
	}
	if hasAny {
		return c.tAny
	}
	if len(filtered) == 0 {
		return c.tUnknown
	}
	if len(filtered) == 1 {
		return filtered[0]
	}
	if len(filtered) == 2 {
		a, b := filtered[0], filtered[1]
		k := (uint64(a) << 32) | uint64(b)
		if id, ok := c.inter2Cache[k]; ok {
			return id
		}
		start := uint32(len(c.arena.elems))
		c.arena.elems = append(c.arena.elems, filtered...)
		id := c.arena.addNode(tkIntersection, 0, 0, start, 2)
		c.inter2Cache[k] = id
		return id
	}
	start := uint32(len(c.arena.elems))
	c.arena.elems = append(c.arena.elems, filtered...)
	return c.arena.addNode(tkIntersection, 0, 0, start, uint32(len(filtered)))
}

func (c *irModuleChecker) internTypeParam(symID, constraintTID uint32) uint32 {
	k := tpCacheKey{sym: symID, constraint: constraintTID}
	if id, ok := c.tpCache[k]; ok {
		return id
	}
	id := c.arena.addNode(tkTypeParam, 0, 0, symID, constraintTID)
	c.tpCache[k] = id
	return id
}

func (c *irModuleChecker) addStringLiteral(val string) uint32 {
	k := c.internKey(val)
	if id, ok := c.litStrCache[k]; ok {
		return id
	}
	id := c.arena.addNode(tkLiteral, 0, irMaskString, k, 0)
	c.litStrCache[k] = id
	return id
}

func (c *irModuleChecker) addNumberLiteral(text string) uint32 {
	var id uint32
	if n, err := strconv.ParseUint(text, 10, 32); err == nil {
		id = uint32(n)
	} else {
		id = c.internKey("num:" + text)
	}
	if cached, ok := c.litNumCache[id]; ok {
		return cached
	}
	nid := c.arena.addNode(tkLiteral, 0, irMaskNumber, id, 0)
	c.litNumCache[id] = nid
	return nid
}

func (c *irModuleChecker) addBoolLiteral(val bool) uint32 {
	idx := 0
	if val {
		idx = 1
	}
	if c.litBoolCache[idx] != 0 {
		return c.litBoolCache[idx]
	}
	nid := c.arena.addNode(tkLiteral, 0, irMaskBoolean, uint32(idx), 0)
	c.litBoolCache[idx] = nid
	return nid
}

func (c *irModuleChecker) recordPropFlags(k uint32, fl uint8) uint8 {
	if k != keyIndexString && k != keyIndexNumber && k != keyIndexDollar && strings.HasPrefix(c.keyNames[k], "$") {
		fl |= flagDollarKey
	}
	return fl
}

// 大きい型グラフでは並行配列の小刻みな再割り当てを避ける。
func (c *irModuleChecker) growTypeArena() {
	a := &c.arena
	n := len(a.kinds)
	if n >= 1024 {
		a.elems = slices.Grow(a.elems, n)
	}
	a.kinds = slices.Grow(a.kinds, n)
	a.flags = slices.Grow(a.flags, n)
	a.masks = slices.Grow(a.masks, n)
	a.dataA = slices.Grow(a.dataA, n)
	a.dataB = slices.Grow(a.dataB, n)
}

func (c *irModuleChecker) reserveProps(count int) {
	a := &c.arena
	n := len(a.propKeys)
	if n >= 1024 && n+count > cap(a.propKeys) {
		extra := max(n, count)
		a.propKeys = slices.Grow(a.propKeys, extra)
		a.propTypes = slices.Grow(a.propTypes, extra)
		a.propFlags = slices.Grow(a.propFlags, extra)
	}
}

func (c *irModuleChecker) addRecordKeys(propKeys []uint32, propTIDs []uint32, propFlags []uint8) uint32 {
	start := uint32(len(c.arena.propKeys))
	c.reserveProps(len(propKeys))
	c.arena.propKeys = append(c.arena.propKeys, propKeys...)
	c.arena.propTypes = append(c.arena.propTypes, propTIDs...)
	for i, k := range propKeys {
		c.arena.propFlags = append(c.arena.propFlags, c.recordPropFlags(k, propFlags[i]))
	}
	return c.arena.addNode(tkRecord, 0, 0, start, uint32(len(propKeys)))
}

func (c *irModuleChecker) addRecord(propNames []string, propTIDs []uint32, propFlags []uint8) uint32 {
	pKeys := make([]uint32, len(propNames))
	for i, name := range propNames {
		pKeys[i] = c.internKey(name)
	}
	return c.addRecordKeys(pKeys, propTIDs, propFlags)
}

func (c *irModuleChecker) addFuncType(paramTIDs []uint32, reqCount uint64, retTID uint32, hasRest bool) uint32 {
	start := uint32(len(c.arena.elems))
	c.arena.elems = append(c.arena.elems, paramTIDs...)
	c.arena.elems = append(c.arena.elems, retTID)
	var fl uint8
	if hasRest {
		fl |= flagRest
	}
	return c.arena.addNode(tkFunction, fl, reqCount, start, uint32(len(paramTIDs)))
}

func (c *irModuleChecker) unwrapAwaited(tid uint32) uint32 {
	for layer := 0; layer < 4; layer++ {
		if u, ok := c.unwrapAwaitable(tid); ok && u != tid {
			tid = u
			continue
		}
		if int(tid) < len(c.arena.kinds) && c.arena.kinds[tid] == tkUnion {
			st, cnt := c.arena.dataA[tid], c.arena.dataB[tid]
			members := make([]uint32, 0, cnt)
			changed := false
			for i := uint32(0); i < cnt; i++ {
				m := c.arena.elems[st+i]
				if u, ok := c.unwrapAwaitable(m); ok {
					members = append(members, u)
					changed = true
				} else {
					members = append(members, m)
				}
			}
			if changed {
				tid = c.addUnion(members...)
				continue
			}
		}
		break
	}
	return tid
}

func (c *irModuleChecker) unwrapPromise(tid uint32) (uint32, bool) {
	if int(tid) >= len(c.arena.kinds) {
		return 0, false
	}
	if c.arena.kinds[tid] == tkNominal && c.arena.dataA[tid] == c.nominals["Promise"] {
		arg := uint32(c.arena.masks[tid])
		if arg != invalidIRID && int(arg) < len(c.arena.kinds) {
			return arg, true
		}
	}
	if c.arena.kinds[tid] == tkUnion {
		st, cnt := c.arena.dataA[tid], c.arena.dataB[tid]
		var unwrapped []uint32
		foundProm := false
		for i := uint32(0); i < cnt; i++ {
			m := c.arena.elems[st+i]
			if u, ok := c.unwrapPromise(m); ok {
				unwrapped = append(unwrapped, u)
				foundProm = true
			} else {
				unwrapped = append(unwrapped, m)
			}
		}
		if foundProm {
			return c.addUnion(unwrapped...), true
		}
	}
	return 0, false
}

// lookupProp delegates property resolution to the verified PulsecTypeOps C core.
func (c *irModuleChecker) lookupProp(tid uint32, name string) (uint32, bool) {
	// Primitive built-in property shapes (string.length, etc.)
	if int(tid) < len(c.arena.kinds) {
		k := c.arena.kinds[tid]
		if (k == tkPrim || k == tkLiteral) && c.arena.masks[tid] == irMaskString {
			if pt, ok := c.lookupProp(c.tStringProto, name); ok {
				return pt, true
			}
		}
		if (k == tkPrim || k == tkLiteral) && c.arena.masks[tid] == irMaskNumber {
			switch name {
			case "toFixed", "toPrecision", "toExponential", "toString":
				return c.addFuncType([]uint32{c.addUnion(c.tNumber, c.tUndefined)}, 0, c.tString, false), true
			case "toLocaleString":
				return c.addFuncType([]uint32{c.tAny, c.tAny}, 0, c.tString, false), true
			case "valueOf":
				return c.addFuncType(nil, 0, c.tNumber, false), true
			}
		}
		if (k == tkPrim || k == tkLiteral) && c.arena.masks[tid] == irMaskBigInt {
			switch name {
			case "toString":
				return c.addFuncType([]uint32{c.addUnion(c.tNumber, c.tUndefined)}, 0, c.tString, false), true
			case "toLocaleString":
				return c.addFuncType([]uint32{c.tAny, c.tAny}, 0, c.tString, false), true
			case "valueOf":
				return c.addFuncType(nil, 0, c.tBigInt, false), true
			}
		}
		if (k == tkPrim || k == tkLiteral) && c.arena.masks[tid] == irMaskSymbol {
			switch name {
			case "description":
				return c.addUnion(c.tString, c.tUndefined), true
			case "toString":
				return c.addFuncType(nil, 0, c.tString, false), true
			case "valueOf":
				return c.addFuncType(nil, 0, c.tSymbol, false), true
			}
		}
		if (k == tkPrim || k == tkLiteral) && c.arena.masks[tid] == irMaskBoolean {
			switch name {
			case "toString":
				return c.addFuncType(nil, 0, c.tString, false), true
			case "valueOf":
				return c.addFuncType(nil, 0, c.tBoolean, false), true
			}
		}
		if k == tkFunction && name == "name" {
			return c.tString, true
		}
		if k == tkUnion && c.arena.isSubtype(tid, c.tString, 32) {
			if pt, ok := c.lookupProp(c.tStringProto, name); ok {
				return pt, true
			}
		}
		if k == tkNominal && c.arena.dataA[tid] == c.nominals["Uint8Array"] {
			if name == "subarray" {
				return c.addFuncType([]uint32{c.tNumber, c.tNumber}, 0, tid, false), true
			}
			if name == "slice" {
				ret := c.internNominal("Uint8Array", c.arena.dataB[c.tUint8Array], c.tArrayBuffer)
				return c.addFuncType([]uint32{c.tNumber, c.tNumber}, 0, ret, false), true
			}
		}
		if k == tkArray || k == tkTuple {
			if pt, ok := c.lookupArrayProp(tid, name); ok {
				return pt, true
			}
		}
		if k == tkIntersection {
			kid := c.internKey(name)
			if pt, pf, okI := c.arena.lookupProp(tid, kid, 32); okI {
				// 必須プロパティが交差型の別の構成要素でさらに絞り込まれている場合を扱う。
				if pf&flagOptional != 0 {
					start, count := c.arena.dataA[tid], c.arena.dataB[tid]
					for _, part := range c.arena.elems[start : start+count] {
						if other, flags, found := c.arena.lookupProp(part, kid, 32); found && flags&flagOptional == 0 && other != c.tUnknown && other != c.tAny {
							return other, true
						}
					}
				}
				if pf&flagOptional == 0 {
					start, count := c.arena.dataA[tid], c.arena.dataB[tid]
					for _, part := range c.arena.elems[start : start+count] {
						if other, flags, found := c.arena.lookupProp(part, kid, 32); found && flags&flagOptional == 0 && other != pt && other != c.tUnknown && other != c.tAny &&
							c.arena.isSubtype(other, pt, 32) && !c.arena.isSubtype(pt, other, 32) {
							pt = other
						}
					}
				}
				if pf&flagOptional != 0 {
					pt = c.addUnion(pt, c.tUndefined)
				}
				return pt, true
			}
			st, cnt := c.arena.dataA[tid], c.arena.dataB[tid]
			for i := uint32(0); i < cnt; i++ {
				if pt, okM := c.lookupProp(c.arena.elems[st+i], name); okM {
					return pt, true
				}
			}
		}
		if k == tkUnion {
			st, cnt := c.arena.dataA[tid], c.arena.dataB[tid]
			if cnt > 0 {
				res := make([]uint32, 0, cnt)
				allOK := true
				for i := uint32(0); i < cnt; i++ {
					mt, okM := c.lookupProp(c.arena.elems[st+i], name)
					if !okM {
						allOK = false
						break
					}
					res = append(res, mt)
				}
				if allOK {
					return c.addUnion(res...), true
				}
			}
		}
		if k == tkNominal && c.arena.dataA[tid] == c.nominals["Promise"] {
			arg := uint32(c.arena.masks[tid])
			if arg == invalidIRID || int(arg) >= len(c.arena.kinds) {
				arg = c.tUnknown
			}
			switch name {
			case "then":
				onFul := c.addUnion(c.addFuncType([]uint32{arg}, 1, c.tUnknown, false), c.tUndefined, c.tNull)
				onRej := c.addUnion(c.addFuncType([]uint32{c.tAny}, 1, c.tUnknown, false), c.tUndefined, c.tNull)
				return c.addFuncType([]uint32{onFul, onRej}, 0, c.internNominal("Promise", invalidIRID, arg), false), true
			case "catch":
				onRej := c.addUnion(c.addFuncType([]uint32{c.tAny}, 1, c.tUnknown, false), c.tUndefined, c.tNull)
				return c.addFuncType([]uint32{onRej}, 0, c.internNominal("Promise", invalidIRID, arg), false), true
			case "finally":
				onFin := c.addUnion(c.addFuncType(nil, 0, c.tUnknown, false), c.tUndefined, c.tNull)
				return c.addFuncType([]uint32{onFin}, 0, tid, false), true
			}
		}
	}
	kid := c.internKey(name)
	if int(tid) < len(c.arena.kinds) && c.arena.kinds[tid] == tkRecord && (name == "hasOwnProperty" || name == "isPrototypeOf" || name == "propertyIsEnumerable") {
		st, cnt := c.arena.dataA[tid], c.arena.dataB[tid]
		hasOwnKey := false
		for i := uint32(0); i < cnt; i++ {
			if c.arena.propKeys[st+i] == kid {
				hasOwnKey = true
				break
			}
		}
		if !hasOwnKey {
			if name == "isPrototypeOf" {
				return c.addFuncType([]uint32{c.tObject}, 1, c.tBoolean, false), true
			}
			return c.addFuncType([]uint32{c.addUnion(c.tString, c.tNumber, c.tSymbol)}, 1, c.tBoolean, false), true
		}
	}
	pt, pf, ok := c.arena.lookupProp(tid, kid, 32)
	if !ok && !c.conservativeDeferral && len(c.resolving) == 0 && c.materializeDeferred(tid) {
		return c.lookupProp(tid, name)
	}
	if !ok {
		if int(tid) < len(c.arena.kinds) {
			k := c.arena.kinds[tid]
			if k == tkTypeParam || k == tkNominal {
				if con := c.arena.dataB[tid]; con != invalidIRID && con != c.tUnknown {
					if pt, okP := c.lookupProp(con, name); okP {
						return pt, true
					}
				}
			}
			isCallable := k == tkFunction
			if !isCallable && k == tkRecord {
				if _, _, okCall := c.arena.lookupProp(tid, c.internKey("__call"), 8); okCall {
					isCallable = true
				}
			}
			if isCallable {
				switch name {
				case "prototype":
					return c.tAny, true
				case "name":
					return c.tString, true
				case "length":
					return c.tNumber, true
				case "bind", "call":
					return c.addFuncType([]uint32{c.tAny}, 0, c.tAny, true), true
				case "apply":
					return c.addFuncType([]uint32{c.tAny, c.tAny}, 1, c.tAny, false), true
				}
			}
			if k == tkIntersection {
				ist, icnt := c.arena.dataA[tid], c.arena.dataB[tid]
				for ii := uint32(0); ii < icnt; ii++ {
					if pt, okP := c.lookupProp(c.arena.elems[ist+ii], name); okP {
						return pt, true
					}
				}
			}
			if k == tkUnion {
				ust, ucnt := c.arena.dataA[tid], c.arena.dataB[tid]
				if ucnt > 0 {
					parts := make([]uint32, 0, ucnt)
					allOK := true
					for ui := uint32(0); ui < ucnt; ui++ {
						if pt, okP := c.lookupProp(c.arena.elems[ust+ui], name); okP {
							parts = append(parts, pt)
						} else {
							allOK = false
							break
						}
					}
					if allOK {
						return c.addUnion(parts...), true
					}
				}
			}
			if name == "toString" || name == "valueOf" || name == "constructor" {
				hasObjProto := false
				switch k {
				case tkPrim, tkLiteral:
					m := c.arena.masks[tid]
					if m != 0 && (m&(irMaskNull|irMaskUndefined|irMaskVoid)) == 0 {
						hasObjProto = true
					}
				case tkRecord, tkArray, tkTuple, tkFunction, tkNominal, tkIntersection:
					hasObjProto = true
				}
				if hasObjProto {
					if name == "toString" {
						return c.addFuncType(nil, 0, c.tString, false), true
					}
					if name == "constructor" {
						return c.addFuncType([]uint32{c.tAny}, 0, c.tAny, true), true
					}
					return c.addFuncType(nil, 0, c.tObject, false), true
				}
			}
		}
		return 0, false
	}
	if pf&flagOptional != 0 {
		pt = c.addUnion(pt, c.tUndefined)
	}
	if pt == c.tUnknown && (name == "toString" || name == "valueOf") {
		if name == "toString" {
			return c.addFuncType(nil, 0, c.tString, false), true
		}
		return c.addFuncType(nil, 0, c.tObject, false), true
	}
	// Substitute polymorphic `this` return type (`c.tThisParam`) with the receiver type `tid`.
	if c.tThisParam != 0 && int(pt) < len(c.arena.kinds) && c.arena.kinds[pt] == tkFunction {
		st, cnt := c.arena.dataA[pt], c.arena.dataB[pt]
		if ret := c.arena.elems[st+cnt]; ret == c.tThisParam || (c.arena.kinds[ret] == tkTypeParam && c.keyNames[c.arena.dataA[ret]] == "this") {
			params := make([]uint32, cnt)
			copy(params, c.arena.elems[st:st+cnt])
			oldFl := c.arena.flags[pt]
			pt = c.addFuncType(params, c.arena.masks[pt], tid, oldFl&flagRest != 0)
			c.arena.addFlags(pt, oldFl&(flagMethod|flagAnyFunc))
		}
	}
	return pt, true
}

func (c *irModuleChecker) lookupArrayProp(arrTID uint32, name string) (uint32, bool) {
	elTID := c.tNever
	if c.arena.kinds[arrTID] == tkArray {
		elTID = c.arena.dataA[arrTID]
	} else if c.arena.kinds[arrTID] == tkTuple {
		st, cnt := c.arena.dataA[arrTID], c.arena.dataB[arrTID]
		if cnt > 0 {
			elTID = c.addUnion(c.arena.elems[st : st+cnt]...)
		}
	}
	if n, err := strconv.ParseUint(name, 10, 32); err == nil {
		if c.arena.kinds[arrTID] == tkArray {
			return elTID, true
		}
		if c.arena.kinds[arrTID] == tkTuple {
			st, cnt := c.arena.dataA[arrTID], c.arena.dataB[arrTID]
			if uint32(n) < cnt {
				return c.arena.elems[st+uint32(n)], true
			}
			return 0, false
		}
	}
	switch name {
	case "length":
		if c.arena.kinds[arrTID] == tkTuple {
			cnt := c.arena.dataB[arrTID]
			if c.arena.flags[arrTID]&flagOptional != 0 {
				minReq := uint32(c.arena.masks[arrTID])
				lits := make([]uint32, 0, cnt-minReq+1)
				for n := minReq; n <= cnt; n++ {
					lits = append(lits, c.addNumberLiteral(strconv.Itoa(int(n))))
				}
				return c.addUnion(lits...), true
			}
			return c.addNumberLiteral(strconv.Itoa(int(cnt))), true
		}
		return c.tNumber, true
	case "includes":
		return c.addFuncType([]uint32{elTID, c.addUnion(c.tNumber, c.tUndefined)}, 1, c.tBoolean, false), true
	case "indexOf", "lastIndexOf":
		return c.addFuncType([]uint32{elTID, c.addUnion(c.tNumber, c.tUndefined)}, 1, c.tNumber, false), true
	case "push", "unshift":
		return c.addFuncType([]uint32{elTID}, 0, c.tNumber, true), true
	case "pop", "shift":
		return c.addFuncType(nil, 0, c.addUnion(elTID, c.tUndefined), false), true
	case "join":
		return c.addFuncType([]uint32{c.addUnion(c.tString, c.tUndefined)}, 0, c.tString, false), true
	case "slice":
		optNum := c.addUnion(c.tNumber, c.tUndefined)
		return c.addFuncType([]uint32{optNum, optNum}, 0, c.arena.addNode(tkArray, 0, 0, elTID, 0), false), true
	case "splice":
		return c.addFuncType([]uint32{c.tNumber, c.addUnion(c.tNumber, c.tUndefined), elTID}, 1, c.arena.addNode(tkArray, 0, 0, elTID, 0), true), true
	case "concat":
		return c.addFuncType([]uint32{c.addUnion(elTID, c.arena.addNode(tkArray, flagReadonly, 0, elTID, 0))}, 0, c.arena.addNode(tkArray, 0, 0, elTID, 0), true), true
	case "flat":
		flatEl := elTID
		if int(elTID) < len(c.arena.kinds) && c.arena.kinds[elTID] == tkArray {
			flatEl = c.arena.dataA[elTID]
		} else if int(elTID) < len(c.arena.kinds) && c.arena.kinds[elTID] == tkUnion {
			ust, ucnt := c.arena.dataA[elTID], c.arena.dataB[elTID]
			parts := make([]uint32, 0, ucnt)
			for ui := uint32(0); ui < ucnt; ui++ {
				m := c.arena.elems[ust+ui]
				if int(m) < len(c.arena.kinds) && c.arena.kinds[m] == tkArray {
					parts = append(parts, c.arena.dataA[m])
				} else {
					parts = append(parts, m)
				}
			}
			flatEl = c.addUnion(parts...)
		}
		return c.addFuncType([]uint32{c.tNumber}, 0, c.arena.addNode(tkArray, 0, 0, flatEl, 0), false), true
	case "reverse":
		return c.addFuncType(nil, 0, arrTID, false), true
	case "at":
		return c.addFuncType([]uint32{c.tNumber}, 1, c.addUnion(elTID, c.tUndefined), false), true
	case "keys":
		return c.addFuncType(nil, 0, c.internNominal("Generator", c.tObject, c.tNumber), false), true
	case "values":
		return c.addFuncType(nil, 0, c.internNominal("Generator", c.tObject, elTID), false), true
	case "every", "some":
		predFn := c.addFuncType([]uint32{elTID, c.tNumber, arrTID}, 1, c.tUnknown, false)
		return c.addFuncType([]uint32{predFn}, 1, c.tBoolean, false), true
	case "forEach":
		cbFn := c.addFuncType([]uint32{elTID, c.tNumber, arrTID}, 1, c.tUnknown, false)
		return c.addFuncType([]uint32{cbFn}, 1, c.tVoid, false), true
	case "filter":
		predFn := c.addFuncType([]uint32{elTID, c.tNumber, arrTID}, 1, c.tUnknown, false)
		return c.addFuncType([]uint32{predFn}, 1, c.arena.addNode(tkArray, 0, 0, elTID, 0), false), true
	case "find":
		predFn := c.addFuncType([]uint32{elTID, c.tNumber, arrTID}, 1, c.tUnknown, false)
		return c.addFuncType([]uint32{predFn}, 1, c.addUnion(elTID, c.tUndefined), false), true
	case "findIndex":
		predFn := c.addFuncType([]uint32{elTID, c.tNumber, arrTID}, 1, c.tUnknown, false)
		return c.addFuncType([]uint32{predFn}, 1, c.tNumber, false), true
	case "map":
		cbFn := c.addFuncType([]uint32{elTID, c.tNumber, arrTID}, 1, c.tAny, false)
		return c.addFuncType([]uint32{cbFn}, 1, c.arena.addNode(tkArray, 0, 0, c.tAny, 0), false), true
	case "flatMap":
		cbFn := c.addFuncType([]uint32{elTID, c.tNumber, arrTID}, 1, c.tAny, false)
		return c.addFuncType([]uint32{cbFn}, 1, c.arena.addNode(tkArray, 0, 0, c.tAny, 0), false), true
	case "entries":
		pairStart := uint32(len(c.arena.elems))
		c.arena.elems = append(c.arena.elems, c.tNumber, elTID)
		pairT := c.arena.addNode(tkTuple, 0, 0, pairStart, 2)
		return c.addFuncType(nil, 0, c.internNominal("Generator", c.tObject, pairT), false), true
	case "fill":
		return c.addFuncType([]uint32{elTID, c.tNumber, c.tNumber}, 1, arrTID, false), true
	case "reduce", "reduceRight":
		cbFn := c.addFuncType([]uint32{c.tAny, elTID, c.tNumber, arrTID}, 2, c.tAny, false)
		return c.addFuncType([]uint32{cbFn, c.tAny}, 1, c.tAny, false), true
	case "sort", "toSorted":
		if name == "toSorted" {
			if c.program == nil || !slices.ContainsFunc(c.program.GetSourceFiles(), func(sf *ast.SourceFile) bool {
				return sf.FileName() == bundled.LibPath()+"/lib.es2023.array.d.ts"
			}) {
				return 0, false
			}
			arrTID = c.arena.addNode(tkArray, 0, 0, elTID, 0)
		}
		cmpFn := c.addFuncType([]uint32{elTID, elTID}, 2, c.tNumber, false)
		return c.addFuncType([]uint32{c.addUnion(cmpFn, c.tUndefined)}, 0, arrTID, false), true
	}
	return 0, false
}

func (c *irModuleChecker) stripPrimMask(tid uint32, maskToStrip uint64) uint32 {
	if int(tid) >= len(c.arena.kinds) {
		return tid
	}
	if c.arena.kinds[tid] == tkNominal && c.arena.flags[tid]&flagAlias != 0 && c.arena.dataB[tid] != invalidIRID {
		unwrapped := c.arena.dataB[tid]
		if int(unwrapped) < len(c.arena.kinds) && (c.arena.kinds[unwrapped] == tkPrim || c.arena.kinds[unwrapped] == tkLiteral || c.arena.kinds[unwrapped] == tkUnion) {
			tid = unwrapped
		} else {
			return tid
		}
	}
	k := c.arena.kinds[tid]
	if k == tkPrim || k == tkLiteral {
		m := verifiedExclude(c.arena.masks[tid], maskToStrip)
		if m == 0 {
			return c.tNever
		}
		if m == c.arena.masks[tid] {
			return tid
		}
		return c.arena.addNode(tkPrim, 0, m, 0, 0)
	}
	if k == tkUnion {
		start, count := c.arena.dataA[tid], c.arena.dataB[tid]
		var kept []uint32
		changed := false
		for i := uint32(0); i < count; i++ {
			orig := c.arena.elems[start+i]
			m := c.stripPrimMask(orig, maskToStrip)
			if m != orig {
				changed = true
			}
			if m != c.tNever {
				kept = append(kept, m)
			}
		}
		if !changed {
			return tid
		}
		return c.addUnion(kept...)
	}
	if k == tkTypeParam {
		if con := c.arena.dataB[tid]; con != invalidIRID && con != c.tUnknown {
			stripped := c.stripPrimMask(con, maskToStrip)
			if stripped != con {
				return stripped
			}
		}
		return tid
	}
	return tid
}

func (c *irModuleChecker) stripNullish(tid uint32, maskToStrip uint64) uint32 {
	return c.stripPrimMask(tid, maskToStrip)
}

func (c *irModuleChecker) keepKindMembers(tid uint32, wantKind uint8) uint32 {
	if int(tid) >= len(c.arena.kinds) {
		return c.tNever
	}
	if c.arena.kinds[tid] == wantKind {
		return tid
	}
	if c.arena.kinds[tid] == tkUnion {
		st, cnt := c.arena.dataA[tid], c.arena.dataB[tid]
		var kept []uint32
		for i := uint32(0); i < cnt; i++ {
			m := c.arena.elems[st+i]
			if int(m) < len(c.arena.kinds) && c.arena.kinds[m] == wantKind {
				kept = append(kept, m)
			}
		}
		if len(kept) > 0 {
			return c.addUnion(kept...)
		}
	}
	return c.tNever
}

func (c *irModuleChecker) stripArrayMembers(tid uint32) uint32 {
	if int(tid) >= len(c.arena.kinds) {
		return tid
	}
	if c.arena.kinds[tid] == tkNominal && c.arena.flags[tid]&flagAlias != 0 && c.arena.dataB[tid] != invalidIRID {
		tid = c.arena.dataB[tid]
	}
	if c.arena.kinds[tid] == tkArray || c.arena.kinds[tid] == tkTuple {
		return c.tNever
	}
	if c.arena.kinds[tid] == tkUnion {
		st, cnt := c.arena.dataA[tid], c.arena.dataB[tid]
		var kept []uint32
		for i := uint32(0); i < cnt; i++ {
			m := c.arena.elems[st+i]
			if int(m) < len(c.arena.kinds) && c.arena.kinds[m] != tkArray && c.arena.kinds[m] != tkTuple {
				kept = append(kept, m)
			}
		}
		if len(kept) > 0 {
			return c.addUnion(kept...)
		}
		return c.tNever
	}
	return tid
}

func (c *irModuleChecker) keepArrayMembers(tid uint32) uint32 {
	if int(tid) >= len(c.arena.kinds) {
		return tid
	}
	if c.arena.kinds[tid] == tkNominal && c.arena.flags[tid]&flagAlias != 0 && c.arena.dataB[tid] != invalidIRID {
		tid = c.arena.dataB[tid]
	}
	switch c.arena.kinds[tid] {
	case tkArray, tkTuple:
		return tid
	case tkAny, tkUnknown:
		return c.arena.addNode(tkArray, 0, 0, c.tAny, 0)
	case tkUnion:
		st, cnt := c.arena.dataA[tid], c.arena.dataB[tid]
		var kept []uint32
		for i := uint32(0); i < cnt; i++ {
			m := c.arena.elems[st+i]
			if int(m) < len(c.arena.kinds) && (c.arena.kinds[m] == tkArray || c.arena.kinds[m] == tkTuple) {
				kept = append(kept, m)
			}
		}
		if len(kept) > 0 {
			return c.addUnion(kept...)
		}
	}
	return c.arena.addNode(tkArray, 0, 0, c.tAny, 0)
}

func (c *irModuleChecker) stripNominal(tid uint32, symName string) uint32 {
	symID, ok := c.nominals[symName]
	if !ok || int(tid) >= len(c.arena.kinds) {
		return tid
	}
	if c.arena.kinds[tid] == tkNominal && c.arena.dataA[tid] == symID {
		return c.tNever
	}
	if c.arena.kinds[tid] == tkUnion {
		start, count := c.arena.dataA[tid], c.arena.dataB[tid]
		var kept []uint32
		for i := uint32(0); i < count; i++ {
			m := c.stripNominal(c.arena.elems[start+i], symName)
			if m != c.tNever {
				kept = append(kept, m)
			}
		}
		return c.addUnion(kept...)
	}
	return tid
}

func (c *irModuleChecker) stripUndefined(tid uint32) uint32 {
	return c.stripNullish(tid, irMaskUndefined)
}

func (c *irModuleChecker) initStdlibTypes() {
	// RegExp (must be initialized before String.prototype methods that accept string | RegExp)
	rxGroups := c.addUnion(c.addRecordKeys([]uint32{keyIndexString}, []uint32{c.tString}, []uint8{0}), c.tUndefined)
	numPairSt := uint32(len(c.arena.elems))
	c.arena.elems = append(c.arena.elems, c.tNumber, c.tNumber)
	numPair := c.arena.addNode(tkTuple, 0, 0, numPairSt, 2)
	rxIndices := c.arena.addNode(tkArray, 0, 0, numPair, 0)
	rxExecArr := c.addIntersection(
		c.arena.addNode(tkArray, 0, 0, c.tString, 0),
		c.addRecord([]string{"index", "input", "groups", "indices"}, []uint32{c.tNumber, c.tString, rxGroups, rxIndices}, []uint8{0, 0, flagOptional, flagOptional}),
	)
	rxRec := c.addRecord(
		[]string{"test", "exec", "source", "flags", "lastIndex"},
		[]uint32{c.addFuncType([]uint32{c.tString}, 1, c.tBoolean, false), c.addFuncType([]uint32{c.tString}, 1, c.addUnion(rxExecArr, c.tNull), false), c.tString, c.tString, c.tNumber},
		[]uint8{0, 0, flagReadonly, flagReadonly, 0},
	)
	c.tRegExp = c.internNominal("RegExp", rxRec, invalidIRID)

	// String.prototype minimal verified shape
	optNum := c.addUnion(c.tNumber, c.tUndefined)
	optStr := c.addUnion(c.tString, c.tUndefined)
	strToStr := c.addFuncType(nil, 0, c.tString, false)
	strOptNum := c.addFuncType([]uint32{optNum, optNum}, 0, c.tString, false)
	strPred := c.addFuncType([]uint32{c.tString, optNum}, 1, c.tBoolean, false)
	strIdx := c.addFuncType([]uint32{c.tString, optNum}, 1, c.tNumber, false)
	strSplit := c.addFuncType([]uint32{c.addUnion(c.tString, c.tRegExp), optNum}, 1, c.arena.addNode(tkArray, 0, 0, c.tString, 0), false)
	strReplaceCb := c.addFuncType([]uint32{c.tString, c.tAny, c.tAny, c.tAny, c.tAny, c.tAny, c.tAny, c.tAny}, 8, c.tString, true)
	strReplace := c.addFuncType([]uint32{c.addUnion(c.tString, c.tRegExp), c.addUnion(c.tString, strReplaceCb)}, 2, c.tString, false)
	strNum := c.addFuncType([]uint32{c.tNumber}, 1, c.tNumber, false)
	strCharAt := c.addFuncType([]uint32{c.tNumber}, 1, c.tString, false)
	strMatch := c.addFuncType([]uint32{c.addUnion(c.tString, c.tRegExp)}, 1, c.addUnion(rxExecArr, c.tNull), false)
	c.tStringProto = c.addRecord(
		[]string{"length", "trim", "trimStart", "trimEnd", "toLowerCase", "toUpperCase", "slice", "substring", "startsWith", "endsWith", "includes", "indexOf", "lastIndexOf", "split", "replace", "replaceAll", "match", "charCodeAt", "codePointAt", "charAt", "at", "padStart", "padEnd", "repeat", "toString", "concat", "search", "normalize"},
		[]uint32{c.tNumber, strToStr, strToStr, strToStr, strToStr, strToStr, strOptNum, strOptNum, strPred, strPred, strPred, strIdx, strIdx, strSplit, strReplace, strReplace, strMatch, strNum, c.addFuncType([]uint32{c.tNumber}, 1, c.addUnion(c.tNumber, c.tUndefined), false), strCharAt, c.addFuncType([]uint32{c.tNumber}, 1, c.addUnion(c.tString, c.tUndefined), false), c.addFuncType([]uint32{c.tNumber, optStr}, 1, c.tString, false), c.addFuncType([]uint32{c.tNumber, optStr}, 1, c.tString, false), c.addFuncType([]uint32{c.tNumber}, 1, c.tString, false), strToStr, c.addFuncType([]uint32{c.tString}, 0, c.tString, true), c.addFuncType([]uint32{c.addUnion(c.tString, c.tRegExp)}, 1, c.tNumber, false), c.addFuncType([]uint32{optStr}, 0, c.tString, false)},
		make([]uint8, 28),
	)

	// ArrayBuffer & Uint8Array minimal verified shapes
	abRec := c.addRecord(
		[]string{"byteLength", "slice"},
		[]uint32{c.tNumber, c.addFuncType([]uint32{c.tNumber, c.tNumber}, 0, c.tUnknown, false)},
		[]uint8{flagReadonly, 0},
	)
	c.tArrayBuffer = c.internNominal("ArrayBuffer", abRec, invalidIRID)
	// Self-referential Uint8Array
	u8Base := c.addRecordKeys(
		[]uint32{c.internKey("length"), c.internKey("byteLength"), c.internKey("byteOffset"), c.internKey("buffer"), c.internKey("set"), c.internKey("subarray"), c.internKey("slice"), c.internKey("fill"), c.internKey("at"), c.internKey("join"), keyIndexNumber},
		[]uint32{c.tNumber, c.tNumber, c.tNumber, c.tArrayBuffer, c.addFuncType([]uint32{c.tObject, c.addUnion(c.tNumber, c.tUndefined)}, 1, c.tVoid, false), c.tAny, c.tAny, c.addFuncType([]uint32{c.tNumber, c.tNumber, c.tNumber}, 1, c.tAny, false), c.addFuncType([]uint32{c.tNumber}, 1, c.addUnion(c.tNumber, c.tUndefined), false), c.addFuncType([]uint32{c.addUnion(c.tString, c.tUndefined)}, 0, c.tString, false), c.tNumber},
		[]uint8{flagReadonly, flagReadonly, flagReadonly, flagReadonly, 0, 0, 0, 0, 0, 0, 0},
	)
	c.tUint8Array = c.internNominal("Uint8Array", u8Base, c.addUnion(c.tArrayBuffer, c.internNominal("SharedArrayBuffer", abRec, invalidIRID)))
	// Patch set/subarray/slice types to use tUint8Array
	u8SetArg := c.addUnion(c.tUint8Array, c.arena.addNode(tkArray, flagReadonly, 0, c.tNumber, 0))
	u8SliceFn := c.addFuncType([]uint32{c.tNumber, c.tNumber}, 0, c.tUint8Array, false)
	st := c.arena.dataA[u8Base]
	c.arena.patchProp(st+4, c.addFuncType([]uint32{u8SetArg, c.addUnion(c.tNumber, c.tUndefined)}, 1, c.tVoid, false))
	c.arena.patchProp(st+5, u8SliceFn)
	c.arena.patchProp(st+6, u8SliceFn)

	// Error
	ctorProp := c.addIntersection(
		c.addFuncType([]uint32{c.tAny}, 0, c.tAny, true),
		c.addRecord([]string{"name"}, []uint32{c.tString}, []uint8{flagReadonly}),
	)
	errRec := c.addRecord(
		[]string{"name", "message", "stack", "cause", "constructor"},
		[]uint32{c.tString, c.tString, c.tString, c.tUnknown, ctorProp},
		[]uint8{0, 0, flagOptional, flagOptional, 0},
	)
	c.tError = c.internNominal("Error", errRec, invalidIRID)
	c.tThisParam = c.arena.addNode(tkTypeParam, 0, 0, c.internKey("__this"), c.tObject)
}

func (c *irModuleChecker) lowerTypeQueryEntity(f *ast.SourceFile, expr *ast.Node) (uint32, bool) {
	if expr == nil {
		return 0, false
	}
	if ast.IsQualifiedName(expr) {
		qn := expr.AsQualifiedName()
		if !ast.IsIdentifier(qn.Right) {
			return 0, false
		}
		if ast.IsIdentifier(qn.Left) {
			nsName := qn.Left.Text()
			var nsFile *ast.SourceFile
			if f == c.file && c.namespaces[nsName] != nil {
				c.importUsed[nsName] = true
				nsFile = c.namespaces[nsName]
			} else if f != nil && f.Locals != nil && f.Locals[nsName] != nil {
				for _, d := range f.Locals[nsName].Declarations {
					if d.Kind == ast.KindNamespaceImport && d.Parent != nil && d.Parent.Parent != nil && ast.IsImportDeclaration(d.Parent.Parent) {
						nsFile = c.localTarget(f, d.Parent.Parent.AsImportDeclaration().ModuleSpecifier)
						break
					}
				}
			}
			if nsFile != nil {
				if tid, ok := c.resolveExportValueType(nsFile, qn.Right.Text()); ok {
					return tid, true
				}
			}
		}
		baseT, ok := c.lowerTypeQueryEntity(f, qn.Left)
		if !ok {
			return 0, false
		}
		return c.lookupProp(baseT, qn.Right.Text())
	}
	if ast.IsIdentifier(expr) {
		name := expr.Text()
		if f == c.file {
			if c.currentFuncVars != nil {
				if v := c.currentFuncVars[name]; v != nil {
					return v.flowTID, true
				}
			}
			if tid, ok := c.moduleVals[name]; ok {
				return tid, true
			}
			if decl := c.imported[name]; decl != nil {
				c.importUsed[name] = true
				if tid, ok := c.resolveDeclValueType(c.importFile[name], decl); ok {
					return tid, true
				}
			}
			if nsFile := c.namespaces[name]; nsFile != nil {
				c.importUsed[name] = true
				if tid, ok := c.resolveNamespaceRecord(nsFile); ok {
					return tid, true
				}
			}
		}
		if f != nil && f.Locals[name] != nil && len(f.Locals[name].Declarations) >= 1 {
			for _, d := range f.Locals[name].Declarations {
				if ast.IsVariableDeclaration(d) || ast.IsFunctionDeclaration(d) || ast.IsClassDeclaration(d) || d.Kind == ast.KindEnumDeclaration {
					if tid, ok := c.resolveDeclValueType(f, d); ok {
						return tid, true
					}
				} else if ast.IsImportSpecifier(d) {
					impDecl := d.Parent.Parent.Parent
					if ast.IsImportDeclaration(impDecl) {
						target := c.localTarget(f, impDecl.AsImportDeclaration().ModuleSpecifier)
						if target != nil {
							if ed, ef := c.resolveExportDecl(target, originalName(d), 0); ed != nil {
								if tid, ok := c.resolveDeclValueType(ef, ed); ok {
									return tid, true
								}
							}
						}
					}
				}
			}
		}
		if f != nil && f.Symbol != nil && f.Symbol.Exports[name] != nil && len(f.Symbol.Exports[name].Declarations) > 1 {
			for _, d := range f.Symbol.Exports[name].Declarations {
				if ast.IsVariableDeclaration(d) || d.Kind == ast.KindEnumDeclaration {
					if tid, ok := c.resolveDeclValueType(f, d); ok {
						return tid, true
					}
				}
			}
		}
		if tid, ok := c.lookupBuiltinGlobal(name); ok {
			return tid, true
		}
	}
	return 0, false
}

func containsThisType(n *ast.Node) bool {
	return n != nil && (n.Kind == ast.KindThisType || n.ForEachChild(containsThisType))
}

type irMethodOrigin struct {
	env  map[string]uint32
	file *ast.SourceFile
	node *ast.Node
}

// 外側のthisだけを受け手に束縛する。戻り値の型が持つメソッドのthisは、その型に属する。
func (c *irModuleChecker) bindIndexedMethod(origin irMethodOrigin, receiver uint32) (uint32, bool) {
	oldThis, oldEnv := c.currentThisTID, c.typeParamEnv
	defer func() { c.currentThisTID, c.typeParamEnv = oldThis, oldEnv }()
	c.currentThisTID = receiver
	c.typeParamEnv = make(map[string]uint32, len(origin.env)+len(origin.node.TypeParameters()))
	for name, val := range origin.env {
		c.typeParamEnv[name] = val
	}
	for _, tp := range origin.node.TypeParameters() {
		bound := c.tUnknown
		if con := tp.AsTypeParameterDeclaration().Constraint; con != nil {
			var ok bool
			bound, ok = c.lowerTypeNode(origin.file, con, 0)
			if !ok {
				return 0, false
			}
		}
		c.typeParamEnv[tp.Name().Text()] = bound
	}
	return c.lowerSignatureTypeBound(origin.file, origin.node, origin.node.Type(), 0, false)
}

// T[K]の引数と戻り値をそのまま組み直す条件型だけを対象にする。
func (c *irModuleChecker) reshapeIndexedFunction(ct *ast.ConditionalTypeNode, checked uint32) (uint32, bool) {
	if ct.CheckType.Kind != ast.KindIndexedAccessType || ct.FalseType.Kind != ast.KindIndexedAccessType ||
		ct.ExtendsType.Kind != ast.KindFunctionType || ct.TrueType.Kind != ast.KindFunctionType {
		return 0, false
	}
	ref := func(n *ast.Node) string {
		if n != nil && n.Kind == ast.KindTypeReference {
			r := n.AsTypeReferenceNode()
			if r.TypeArguments == nil && ast.IsIdentifier(r.TypeName) {
				return r.TypeName.Text()
			}
		}
		return ""
	}
	x, y := ct.CheckType.AsIndexedAccessTypeNode(), ct.FalseType.AsIndexedAccessTypeNode()
	receiver, ok := c.typeParamEnv[ref(x.ObjectType)]
	if !ok || ref(x.ObjectType) == "" || ref(x.ObjectType) != ref(y.ObjectType) || ref(x.IndexType) == "" || ref(x.IndexType) != ref(y.IndexType) {
		return 0, false
	}
	for _, fn := range []*ast.Node{ct.ExtendsType, ct.TrueType} {
		if len(fn.TypeParameters()) != 0 || len(fn.Parameters()) != 1 || fn.Parameters()[0].AsParameterDeclaration().DotDotDotToken == nil {
			return 0, false
		}
	}
	inferred := func(n *ast.Node) string {
		if n != nil && n.Kind == ast.KindInferType {
			tp := n.AsInferTypeNode().TypeParameter.AsTypeParameterDeclaration()
			if tp.Constraint == nil {
				return tp.Name().Text()
			}
		}
		return ""
	}
	args, result := inferred(ct.ExtendsType.Parameters()[0].Type()), inferred(ct.ExtendsType.AsFunctionTypeNode().Type)
	if args == "" || result == "" || args == result || args != ref(ct.TrueType.Parameters()[0].Type()) || result != ref(ct.TrueType.AsFunctionTypeNode().Type) {
		return 0, false
	}
	signatures := []uint32{checked}
	if c.arena.kinds[checked] == tkIntersection {
		start, count := c.arena.dataA[checked], c.arena.dataB[checked]
		signatures = c.arena.elems[start : start+count]
	}
	var changed []uint32
	for i, fn := range signatures {
		if c.arena.kinds[fn] != tkFunction {
			return 0, false
		}
		if _, predicate := c.predTargets[fn]; predicate {
			return 0, false
		}
		start, count := c.arena.dataA[fn], c.arena.dataB[fn]
		ret := c.arena.elems[start+count]
		if ret == receiver {
			continue
		}
		if origin, found := c.methodOrigin[fn]; found {
			if len(origin.node.TypeParameters()) == 0 && !containsThisType(origin.node.Type()) {
				continue
			}
			nf, ok := c.bindIndexedMethod(origin, receiver)
			if ok {
				if changed == nil {
					changed = append([]uint32(nil), signatures...)
				}
				changed[i] = nf
				continue
			}
		}
		var thisSubst map[uint32]uint32
		var collectThis func(t uint32, d int)
		collectThis = func(t uint32, d int) {
			if d > 8 || int(t) >= len(c.arena.kinds) {
				return
			}
			switch c.arena.kinds[t] {
			case tkTypeParam:
				if (c.tThisParam != 0 && t == c.tThisParam) || (int(c.arena.dataA[t]) < len(c.keyNames) && c.keyNames[c.arena.dataA[t]] == "this") {
					if thisSubst == nil {
						thisSubst = map[uint32]uint32{}
					}
					thisSubst[t] = receiver
				}
			case tkArray:
				collectThis(c.arena.dataA[t], d+1)
			case tkTuple, tkUnion, tkIntersection:
				s, n := c.arena.dataA[t], c.arena.dataB[t]
				for j := uint32(0); j < n; j++ {
					collectThis(c.arena.elems[s+j], d+1)
				}
			case tkNominal:
				if c.arena.masks[t] != uint64(invalidIRID) {
					collectThis(uint32(c.arena.masks[t]), d+1)
				}
				if c.arena.dataB[t] != invalidIRID {
					collectThis(c.arena.dataB[t], d+1)
				}
			case tkRecord:
				s, n := c.arena.dataA[t], c.arena.dataB[t]
				for j := uint32(0); j < n && j < 16; j++ {
					collectThis(c.arena.propTypes[s+j], d+1)
				}
			case tkFunction:
				s, n := c.arena.dataA[t], c.arena.dataB[t]
				for j := uint32(0); j <= n; j++ {
					collectThis(c.arena.elems[s+j], d+1)
				}
			}
		}
		collectThis(ret, 0)
		if len(thisSubst) > 0 {
			newRet := c.substType(ret, thisSubst, 0)
			if changed == nil {
				changed = append([]uint32(nil), signatures...)
			}
			nf := c.addFuncType(c.arena.elems[start:start+count], c.arena.masks[fn], newRet, c.arena.flags[fn]&flagRest != 0)
			c.arena.addFlags(nf, c.arena.flags[fn]&(flagMethod|flagAnyFunc))
			if tps := c.fnTypeParams[fn]; len(tps) > 0 {
				c.fnTypeParams[nf] = tps
			}
			changed[i] = nf
		}
	}
	if changed != nil {
		return c.addIntersection(changed...), true
	}
	return checked, true
}

// anyに具体化された型引数について、宣言時のkeyof制約だけを取り出す。
func (c *irModuleChecker) anyKeyConstraint(ref *ast.Node, env map[string]uint32) (uint32, bool) {
	if ref.Kind != ast.KindTypeReference || len(ref.TypeArguments()) != 0 || !ast.IsIdentifier(ref.AsTypeReferenceNode().TypeName) {
		return 0, false
	}
	name := ref.AsTypeReferenceNode().TypeName.Text()
	bound, found := c.typeParamConstraints[name]
	return bound, found && env[name] == c.tAny && int(bound) < len(c.arena.kinds) &&
		c.arena.kinds[bound] == tkNominal && c.arena.dataA[bound] == c.nominals["keyof"]
}

func (c *irModuleChecker) lowerMappedIndex(f *ast.SourceFile, obj, index *ast.Node, depth int) (uint32, bool) {
	mt := obj.AsMappedTypeNode()
	tp := mt.TypeParameter.AsTypeParameterDeclaration()
	if mt.NameType != nil || mt.Type == nil || tp.Constraint == nil {
		return 0, false
	}
	domain, ok := c.lowerTypeNode(f, tp.Constraint, depth+1)
	if !ok {
		return 0, false
	}
	idx, ok := c.lowerTypeNode(f, index, depth+1)
	if !ok {
		return 0, false
	}
	if domain == c.tNever {
		if idx == c.tNever {
			return c.tNever, true
		}
		return 0, false
	}
	if domain != c.tAny && !c.symbolicMappedDomain(domain) {
		return 0, false
	}
	if idx == c.tNever {
		return c.tNever, true
	}
	// 同じ型変数をマップと添字に使う場合は、具体化前のkeyof制約で値型を検査する。
	if domain == c.tAny {
		if idx != domain || tp.Constraint.Kind != ast.KindTypeReference || index.Kind != ast.KindTypeReference {
			return 0, false
		}
		left, right := tp.Constraint.AsTypeReferenceNode().TypeName, index.AsTypeReferenceNode().TypeName
		if !ast.IsIdentifier(left) || !ast.IsIdentifier(right) || left.Text() != right.Text() {
			return 0, false
		}
		bound, found := c.anyKeyConstraint(index, c.typeParamEnv)
		if !found {
			return 0, false
		}
		idx = bound
	} else if idx == c.tAny || (idx != domain && !c.arena.isSubtype(idx, domain, 32)) {
		return 0, false
	}
	// キーが列挙できない場合は添字を束縛して値の型だけを評価する。
	prev, env := c.typeParamEnv, c.copyTypeEnv()
	name := mt.TypeParameter.Name().Text()
	keys := []uint32{idx}
	if c.arena.kinds[idx] == tkUnion {
		// string | number | symbol（keyof any 等）や巨大アリーナ時は分配せず一括評価して指数展開を防ぐ。
		start, count := c.arena.dataA[idx], c.arena.dataB[idx]
		allPrim := count > 0
		for _, m := range c.arena.elems[start : start+count] {
			if c.arena.kinds[m] != tkPrim {
				allPrim = false
				break
			}
		}
		if !allPrim && count <= 16 {
			keys = append([]uint32(nil), c.arena.elems[start:start+count]...)
		}
	}
	c.typeParamEnv = env
	values := make([]uint32, 0, len(keys))
	for _, key := range keys {
		env[name] = key
		v, lowered := c.lowerTypeNode(f, mt.Type, depth+1)
		if !lowered {
			break
		}
		values = append(values, v)
	}
	c.typeParamEnv = prev
	c.envPool = append(c.envPool, env)
	if len(values) == len(keys) && len(values) != 0 {
		value := c.addUnion(values...)
		if mt.QuestionToken != nil && mt.QuestionToken.Kind != ast.KindMinusToken {
			value = c.addUnion(value, c.tUndefined)
		}
		return value, true
	}
	return 0, false
}

func (c *irModuleChecker) symbolicMappedDomain(domain uint32) bool {
	if domain == c.tAny || !c.arena.isSubtype(domain, c.addUnion(c.tString, c.tNumber, c.tSymbol), 32) {
		return false
	}
	if c.arena.kinds[domain] == tkUnion {
		start, count := c.arena.dataA[domain], c.arena.dataB[domain]
		for _, key := range c.arena.elems[start : start+count] {
			if c.arena.kinds[key] != tkLiteral {
				return true
			}
		}
		return false
	}
	return domain == c.tString || domain == c.tNumber || domain == c.tSymbol || c.containsTypeParam(domain)
}

// inferによる追加や上書きを外側の環境から隔離し、再帰から戻った辞書だけを再利用する。
func (c *irModuleChecker) copyTypeEnv() map[string]uint32 {
	var env map[string]uint32
	if n := len(c.envPool); n > 0 {
		env = c.envPool[n-1]
		c.envPool = c.envPool[:n-1]
		clear(env)
	} else {
		env = make(map[string]uint32, len(c.typeParamEnv)+2)
	}
	for k, v := range c.typeParamEnv {
		env[k] = v
	}
	return env
}

// 単純な型参照の構文だけを記録する。型変数、制約、具体化の結果は毎回引き直す。
type plainReference struct {
	file *ast.SourceFile
	decl *ast.Node
	args []string
}

func (c *irModuleChecker) cachedReference(f *ast.SourceFile, n *ast.Node, name string, depth int) (uint32, bool) {
	if depth+4 > 160 || f == nil || f.IsDeclarationFile {
		return 0, false
	}
	ref, known := c.plainRefs[n]
	if !known {
		if c.plainRefs == nil {
			c.plainRefs = make(map[*ast.Node]*plainReference)
		}
		c.plainRefs[n] = nil
		sym := f.Locals[name]
		if sym == nil || len(sym.Declarations) != 1 {
			return 0, false
		}
		decl := sym.Declarations[0]
		if decl.Kind != ast.KindTypeAliasDeclaration || len(decl.TypeParameters()) > 6 || len(n.TypeArguments()) > len(decl.TypeParameters()) {
			return 0, false
		}
		entry := c.exportDeclCache[exportDeclKey{file: f, name: name}]
		if entry.decl != decl || entry.file != f {
			return 0, false
		}
		ref = &plainReference{file: f, decl: decl}
		for _, arg := range n.TypeArguments() {
			if arg.Kind != ast.KindTypeReference || len(arg.TypeArguments()) != 0 || !ast.IsIdentifier(arg.AsTypeReferenceNode().TypeName) {
				return 0, false
			}
			ref.args = append(ref.args, arg.AsTypeReferenceNode().TypeName.Text())
		}
		c.plainRefs[n] = ref
	}
	if ref == nil || ref.file != f || (f == c.file && c.imported[name] != nil) {
		return 0, false
	}
	if _, active := c.resolving[ref.decl]; active {
		return 0, false
	}
	var args [6]uint32
	for i, arg := range ref.args {
		id, ok := c.typeParamEnv[arg]
		if !ok {
			return 0, false
		}
		args[i] = id
	}
	var key genericCacheKey
	var usable bool
	return c.cachedInstantiation(f, ref.decl, n.TypeArguments(), args[:len(ref.decl.TypeParameters())], &key, &usable)
}

// マップ型のキー検証も含め、解決できない添字の反復は共有チェッカーに委ねる。
func (c *irModuleChecker) noteIndexFailure(f *ast.SourceFile, n *ast.Node) {
	if c.indexFailures == nil {
		c.indexFailures = make(map[*ast.Node]int)
	}
	c.indexFailures[n]++
	limit := 128
	ia := n.AsIndexedAccessTypeNode()
	// キーごとに型を展開する場合は、同じ構文での再失敗を打ち切る。
	if ia.ObjectType.Kind == ast.KindMappedType || ia.IndexType.Kind == ast.KindTemplateLiteralType {
		limit = 2
	}
	if c.indexFailures[n] >= limit {
		c.indexLimitReached = true
		irTrace(c.file, "repeated indexed access failure: %q", strings.TrimSpace(f.Text()[n.Pos():n.End()]))
	}
}

// 同じファイル内で補間変数の束縛も一致するときだけ、真の枝のキー制約を再利用する。
func (c *irModuleChecker) templateKey(f *ast.SourceFile, n *ast.Node, env map[string]uint32) string {
	if f == nil || n.Kind != ast.KindTemplateLiteralType {
		return ""
	}
	key := f.FileName() + "\x00" + strings.TrimSpace(f.Text()[n.Pos():n.End()])
	for _, span := range n.AsTemplateLiteralTypeNode().TemplateSpans.Nodes {
		t := span.AsTemplateLiteralTypeSpan().Type
		if t == nil || t.Kind != ast.KindTypeReference || !ast.IsIdentifier(t.AsTypeReferenceNode().TypeName) || len(t.TypeArguments()) != 0 {
			return ""
		}
		id, ok := env[t.AsTypeReferenceNode().TypeName.Text()]
		if !ok {
			return ""
		}
		key += ":" + strconv.Itoa(int(id))
	}
	return key
}

// 合併型の各キーを検証し、型引数はその制約の範囲で評価する。
func (c *irModuleChecker) constrainedIndex(obj, key uint32, depth int) (uint32, bool) {
	if depth > 8 || int(key) >= len(c.arena.kinds) || key == c.tAny {
		return 0, false
	}
	switch c.arena.kinds[key] {
	case tkUnion:
		start, count := c.arena.dataA[key], c.arena.dataB[key]
		values := make([]uint32, 0, count)
		for _, member := range c.arena.elems[start : start+count] {
			el, ok := c.constrainedIndex(obj, member, depth+1)
			if !ok {
				return 0, false
			}
			values = append(values, el)
		}
		return c.addUnion(values...), true
	case tkTypeParam:
		return c.constrainedIndex(obj, c.arena.dataB[key], depth+1)
	}
	el, flags, ok := c.checkIndexDist(obj, key, 0)
	if ok && flags&flagOptional != 0 {
		el = c.addUnion(el, c.tUndefined)
	}
	return el, ok
}

func (c *irModuleChecker) lowerTypeNode(f *ast.SourceFile, n *ast.Node, depth int) (uint32, bool) {
	if n == nil {
		return 0, false
	}
	if n := len(c.arena.kinds); n >= 1024 && n < 524288 && cap(c.arena.masks)-n < 8 {
		c.growTypeArena()
	}
	if c.indexLimitReached {
		return 0, false
	}
	if len(c.arena.kinds) > 524288 {
		irTrace(f, "lowerTypeNode: arena limit exceeded (%d > 524288)", len(c.arena.kinds))
		return 0, false
	}
	if depth > 160 {
		irTrace(f, "lowerTypeNode: depth limit exceeded (%d > 160)", depth)
		return 0, false
	}
	switch n.Kind {
	case ast.KindNeverKeyword:
		return c.tNever, true
	case ast.KindAnyKeyword:
		return c.tAny, true
	case ast.KindUnknownKeyword:
		return c.tUnknown, true
	case ast.KindVoidKeyword:
		return c.tVoid, true
	case ast.KindUndefinedKeyword:
		return c.tUndefined, true
	case ast.KindNullKeyword:
		return c.tNull, true
	case ast.KindBooleanKeyword:
		return c.tBoolean, true
	case ast.KindNumberKeyword:
		return c.tNumber, true
	case ast.KindStringKeyword:
		return c.tString, true
	case ast.KindSymbolKeyword:
		return c.tSymbol, true
	case ast.KindBigIntKeyword:
		return c.tBigInt, true
	case ast.KindObjectKeyword:
		return c.tObject, true
	case ast.KindThisType:
		if c.currentThisTID != 0 {
			return c.currentThisTID, true
		}
		if c.tThisParam != 0 {
			return c.tThisParam, true
		}
		return c.tObject, true
	case ast.KindTypeReference:
		if len(c.condCheckNarrows) > 0 && f != nil && len(n.TypeArguments()) > 0 {
			if nt, okN := c.condCheckNarrows[strings.TrimSpace(f.Text()[n.Pos():n.End()])]; okN {
				return nt, true
			}
		}
		ref := n.AsTypeReferenceNode()
		if ast.IsIdentifier(ref.TypeName) {
			if tid, ok := c.typeParamEnv[ref.TypeName.Text()]; ok {
				return tid, true
			}
			if len(n.TypeArguments()) >= 3 {
				if id, ok := c.cachedReference(f, n, ref.TypeName.Text(), depth); ok {
					return id, true
				}
			}
		}
	}
	return c.lowerCompositeTypeNode(f, n, depth)
}

func (c *irModuleChecker) lowerCompositeTypeNode(f *ast.SourceFile, n *ast.Node, depth int) (uint32, bool) {
	switch n.Kind {
	case ast.KindRestType:
		return c.lowerTypeNode(f, n.Type(), depth+1)
	case ast.KindTypePredicate:
		tp := n.AsTypePredicateNode()
		if tp.Type != nil {
			if _, ok := c.lowerTypeNode(f, tp.Type, depth+1); !ok {
				return 0, false
			}
		}
		if tp.AssertsModifier != nil {
			return c.tVoid, true
		}
		return c.tBoolean, true
	case ast.KindLiteralType:
		lit := n.AsLiteralTypeNode().Literal
		switch lit.Kind {
		case ast.KindNullKeyword:
			return c.tNull, true
		case ast.KindTrueKeyword:
			return c.addBoolLiteral(true), true
		case ast.KindFalseKeyword:
			return c.addBoolLiteral(false), true
		case ast.KindStringLiteral, ast.KindNoSubstitutionTemplateLiteral:
			return c.addStringLiteral(lit.Text()), true
		case ast.KindBigIntLiteral:
			return c.arena.addNode(tkLiteral, 0, irMaskBigInt, c.internKey(lit.Text()), 0), true
		case ast.KindNumericLiteral:
			return c.addNumberLiteral(lit.Text()), true
		case ast.KindPrefixUnaryExpression:
			pu := lit.AsPrefixUnaryExpression()
			if pu.Operator == ast.KindMinusToken && ast.IsNumericLiteral(pu.Operand) {
				return c.addNumberLiteral("-" + pu.Operand.Text()), true
			}
		}
	case ast.KindParenthesizedType:
		return c.lowerTypeNode(f, n.Type(), depth+1)
	case ast.KindUnionType:
		var members []uint32
		for _, part := range n.AsUnionTypeNode().Types.Nodes {
			tid, ok := c.lowerTypeNode(f, part, depth+1)
			if !ok {
				return 0, false
			}
			members = append(members, tid)
		}
		return c.addUnion(members...), true
	case ast.KindIntersectionType:
		var members []uint32
		for _, part := range n.AsIntersectionTypeNode().Types.Nodes {
			tid, ok := c.lowerTypeNode(f, part, depth+1)
			if !ok {
				return 0, false
			}
			members = append(members, tid)
		}
		return c.addIntersection(members...), true
	case ast.KindConditionalType:
		c.guardedDepth++
		defer func() { c.guardedDepth-- }()
		ct := n.AsConditionalTypeNode()
		prevEnv := c.typeParamEnv
		newEnv := c.copyTypeEnv()
		defer func() { c.envPool = append(c.envPool, newEnv) }()
		c.typeParamEnv = newEnv
		defer func() { c.typeParamEnv = prevEnv }()
		if ct.CheckType != nil && ct.CheckType.Kind == ast.KindTypeQuery && ct.FalseType != nil {
			// Still validate ExtendsType (binding `infer R`) and TrueType so missing symbols in the true branch are caught!
			if _, okE := c.lowerTypeNode(f, ct.ExtendsType, depth+1); !okE {
				return 0, false
			}
			if _, okT := c.lowerTypeNode(f, ct.TrueType, depth+1); !okT {
				return 0, false
			}
			falseDepth := depth + 1
		if ct.FalseType != nil && ct.FalseType.Kind == ast.KindConditionalType {
			falseDepth = depth
		}
		return c.lowerTypeNode(f, ct.FalseType, falseDepth)
		}

		checkT, ok1 := c.lowerTypeNode(f, ct.CheckType, depth+1)
		if !ok1 {
			return 0, false
		}
		// 文字列リテラルと具体化されたオブジェクトの合併では、各要素ごとに条件型を評価する。
		if c.arena.kinds[checkT] == tkUnion && c.arena.dataB[checkT] <= 16 && ct.CheckType.Kind == ast.KindTypeReference && len(ct.CheckType.TypeArguments()) == 0 && ast.IsIdentifier(ct.CheckType.AsTypeReferenceNode().TypeName) && (ct.ExtendsType.Kind == ast.KindStringKeyword || ct.ExtendsType.Kind == ast.KindTemplateLiteralType) {
			name := ct.CheckType.AsTypeReferenceNode().TypeName.Text()
			members := c.arena.elems[c.arena.dataA[checkT] : c.arena.dataA[checkT]+c.arena.dataB[checkT]]
			if prevEnv[name] == checkT && slices.ContainsFunc(members, func(m uint32) bool { return c.arena.kinds[m] == tkLiteral && c.arena.masks[m] == irMaskString }) && slices.ContainsFunc(members, func(m uint32) bool { return c.interfaceInstanceAt(m).decl != nil }) {
				var results []uint32
				for _, m := range members {
					newEnv[name] = m
					r, valid := c.lowerTypeNode(f, n, depth+1)
					if !valid {
						return 0, false
					}
					results = append(results, r)
				}
				return c.addUnion(results...), true
			}
		}
		// 単一要素のタプルでも、区切り文字が明確なら文字列からinferを束縛できる。
		pattern, subject := ct.ExtendsType, checkT
		if pattern.Kind == ast.KindTupleType && len(pattern.AsTupleTypeNode().Elements.Nodes) == 1 && c.arena.kinds[subject] == tkTuple && c.arena.dataB[subject] == 1 && c.arena.flags[subject] == 0 {
			pattern = pattern.AsTupleTypeNode().Elements.Nodes[0]
			subject = c.arena.elems[c.arena.dataA[subject]]
		}
		if pattern.Kind == ast.KindTemplateLiteralType && (c.arena.kinds[subject] == tkArray || c.interfaceInstanceAt(subject).decl != nil && !c.arena.isSubtype(subject, c.tString, 32)) {
			return c.lowerTypeNode(f, ct.FalseType, depth+1)
		}
		if pattern.Kind == ast.KindTemplateLiteralType && c.arena.kinds[subject] == tkLiteral && c.arena.masks[subject] == irMaskString {
			t := pattern.AsTemplateLiteralTypeNode()
			spans := t.TemplateSpans.Nodes
			supported := true
			for i, node := range spans {
				sp := node.AsTemplateLiteralTypeSpan()
				if (sp.Type.Kind != ast.KindStringKeyword && (sp.Type.Kind != ast.KindInferType || sp.Type.AsInferTypeNode().TypeParameter.AsTypeParameterDeclaration().Constraint != nil)) || i+1 < len(spans) && sp.Literal.Text() == "" {
					supported = false
					break
				}
			}
			if supported {
				bindings := map[string]uint32{}
				rest, match := strings.CutPrefix(c.keyNames[c.arena.dataA[subject]], t.Head.Text())
				for i, node := range spans {
					if !match {
						break
					}
					sp := node.AsTemplateLiteralTypeSpan()
					var part string
					if i+1 == len(spans) {
						part, match = strings.CutSuffix(rest, sp.Literal.Text())
					} else {
						part, rest, match = strings.Cut(rest, sp.Literal.Text())
					}
					if sp.Type.Kind == ast.KindInferType {
						key := sp.Type.AsInferTypeNode().TypeParameter.Name().Text()
						v := c.addStringLiteral(part)
						if old, found := bindings[key]; found {
							v = c.addUnion(old, v)
						}
						bindings[key] = v
					}
				}
				if match {
					for k, v := range bindings {
						newEnv[k] = v
					}
					return c.lowerTypeNode(f, ct.TrueType, depth+1)
				}
				return c.lowerTypeNode(f, ct.FalseType, depth+1)
			}
		}
		if reshaped, ok := c.reshapeIndexedFunction(ct, checkT); ok {
			return reshaped, true
		}
		// T extends Box<infer V> ? V : Tの各構成型から、記録済みの型引数を取り出す。
		if c.jsxAlias != nil && f.IsDeclarationFile && c.arena.kinds[checkT] == tkUnion && ct.CheckType.Kind == ast.KindTypeReference && ast.IsIdentifier(ct.CheckType.AsTypeReferenceNode().TypeName) && ct.ExtendsType.Kind == ast.KindTypeReference && ast.IsIdentifier(ct.ExtendsType.AsTypeReferenceNode().TypeName) && len(ct.ExtendsType.TypeArguments()) == 1 && ct.ExtendsType.TypeArguments()[0].Kind == ast.KindInferType {
			param := ct.ExtendsType.TypeArguments()[0].AsInferTypeNode().TypeParameter
			name := ct.CheckType.AsTypeReferenceNode().TypeName.Text()
			decl, _ := c.resolveExportDecl(f, ct.ExtendsType.AsTypeReferenceNode().TypeName.Text(), 0)
			if decl != nil && ast.IsInterfaceDeclaration(decl) && prevEnv[name] == checkT && param.AsTypeParameterDeclaration().Constraint == nil {
				var results []uint32
				for i := uint32(0); i < c.arena.dataB[checkT]; i++ {
					item := c.arena.elems[c.arena.dataA[checkT]+i]
					newEnv[name] = item
					branch := ct.FalseType
					if inst := c.interfaceInstanceAt(item); inst.decl == decl && len(inst.args) == 1 {
						newEnv[param.Name().Text()] = inst.args[0]
						branch = ct.TrueType
					} else if item != c.tUndefined && item != c.tNull && c.arena.kinds[item] != tkLiteral {
						return 0, false
					}
					part, ok := c.lowerTypeNode(f, branch, depth+1)
					if !ok {
						return 0, false
					}
					results = append(results, part)
				}
				return c.addUnion(results...), true
			}
		}
		// U extends { key?: infer V }では各候補のVを独立に束縛する。
		if c.jsxAlias != nil && f.IsDeclarationFile && ct.CheckType.Kind == ast.KindTypeReference && ast.IsIdentifier(ct.CheckType.AsTypeReferenceNode().TypeName) && len(ct.CheckType.TypeArguments()) == 0 && ct.ExtendsType.Kind == ast.KindTypeLiteral && len(ct.ExtendsType.Members()) == 1 && ct.FalseType.Kind == ast.KindNeverKeyword && c.arena.kinds[checkT] == tkUnion {
			nm := ct.CheckType.AsTypeReferenceNode().TypeName.Text()
			m := ct.ExtendsType.Members()[0]
			if prevEnv[nm] == checkT && m.Kind == ast.KindPropertySignature && m.QuestionToken() != nil && ast.IsIdentifier(m.Name()) && m.Type() != nil && m.Type().Kind == ast.KindInferType {
				param := m.Type().AsInferTypeNode().TypeParameter
				if param.AsTypeParameterDeclaration().Constraint != nil {
					return 0, false
				}
				var results []uint32
				for i := uint32(0); i < c.arena.dataB[checkT]; i++ {
					variant := c.arena.elems[c.arena.dataA[checkT]+i]
					t, _, ok := c.arena.lookupProp(variant, c.internKey(m.Name().Text()), 32)
					if !ok {
						return 0, false
					}
					newEnv[nm] = variant
					newEnv[param.Name().Text()] = t
					part, ok := c.lowerTypeNode(f, ct.TrueType, depth+1)
					if !ok {
						return 0, false
					}
					results = append(results, part)
				}
				return c.addUnion(results...), true
			}
		}
		// Distributive conditional type over naked type parameter `T`:
		// if `T` is bound to `never`, distributing over the empty union yields `never`.
		if checkT == c.tNever && ct.CheckType != nil && ct.CheckType.Kind == ast.KindTypeReference &&
			ast.IsIdentifier(ct.CheckType.AsTypeReferenceNode().TypeName) &&
			ct.CheckType.AsTypeReferenceNode().TypeArguments == nil {
			tpName := ct.CheckType.AsTypeReferenceNode().TypeName.Text()
			if bound, isTP := prevEnv[tpName]; isTP && bound == c.tNever {
				return c.tNever, true
			}
		}
		if ct.CheckType.Kind == ast.KindTypeReference && ast.IsIdentifier(ct.CheckType.AsTypeReferenceNode().TypeName) && ct.ExtendsType.Kind == ast.KindUndefinedKeyword && ct.TrueType.Kind == ast.KindNeverKeyword && c.arena.kinds[checkT] == tkUnion {
			nm := ct.CheckType.AsTypeReferenceNode().TypeName.Text()
			if prevEnv[nm] == checkT {
				start, count := c.arena.dataA[checkT], c.arena.dataB[checkT]
				var results []uint32
				for _, m := range c.arena.elems[start : start+count] {
					newEnv[nm] = m
					if m == c.tUndefined {
						continue
					}
					part, ok := c.lowerTypeNode(f, ct.FalseType, depth+1)
					if !ok {
						return 0, false
					}
					results = append(results, part)
				}
				return c.addUnion(results...), true
			}
		}
		// Distributive `T extends any ? TrueType : never` over union-bound naked type parameter `T`
		// (e.g. Zod's `$ZodInternalIssue<T> = T extends any ? RawIssue<T> : never`).
		if ct.CheckType != nil && ct.CheckType.Kind == ast.KindTypeReference &&
			ast.IsIdentifier(ct.CheckType.AsTypeReferenceNode().TypeName) &&
			ct.CheckType.AsTypeReferenceNode().TypeArguments == nil &&
			ct.ExtendsType != nil && ct.ExtendsType.Kind == ast.KindAnyKeyword &&
			ct.FalseType != nil && ct.FalseType.Kind == ast.KindNeverKeyword &&
			int(checkT) < len(c.arena.kinds) && c.arena.kinds[checkT] == tkUnion {
			tpName := ct.CheckType.AsTypeReferenceNode().TypeName.Text()
			if _, isTP := prevEnv[tpName]; isTP {
				ust, ucnt := c.arena.dataA[checkT], c.arena.dataB[checkT]
				if ucnt >= 2 && ucnt <= 32 {
					distParts := make([]uint32, 0, ucnt)
					distOK := true
					for ui := uint32(0); ui < ucnt; ui++ {
						newEnv[tpName] = c.arena.elems[ust+ui]
						dt, okD := c.lowerTypeNode(f, ct.TrueType, depth+1)
						if !okD {
							distOK = false
							break
						}
						distParts = append(distParts, dt)
					}
					if distOK {
						return c.addUnion(distParts...), true
					}
					newEnv[tpName] = prevEnv[tpName]
				}
			}
		}
		// 配列と固定長タプルではReadonlyArray<infer I>の要素型を直接束縛できる。
		if f != nil && ct.ExtendsType.Kind == ast.KindTypeReference && ast.IsIdentifier(ct.ExtendsType.AsTypeReferenceNode().TypeName) &&
			ct.ExtendsType.AsTypeReferenceNode().TypeName.Text() == "ReadonlyArray" && f.Locals["ReadonlyArray"] == nil &&
			len(ct.ExtendsType.TypeArguments()) == 1 && ct.ExtendsType.TypeArguments()[0].Kind == ast.KindInferType &&
			(c.arena.kinds[checkT] == tkArray || (c.arena.kinds[checkT] == tkTuple && c.arena.flags[checkT]&flagOptional == 0)) {
			param := ct.ExtendsType.TypeArguments()[0].AsInferTypeNode().TypeParameter
			if param.AsTypeParameterDeclaration().Constraint == nil {
				elem := c.arena.dataA[checkT]
				if c.arena.kinds[checkT] == tkTuple {
					elem = c.addUnion(c.arena.elems[elem : elem+c.arena.dataB[checkT]]...)
				}
				newEnv[param.Name().Text()] = elem
				return c.lowerTypeNode(f, ct.TrueType, depth+1)
			}
		}
		// Handle `T extends Iterator<infer V> ? TrueType : FalseType` when `checkT` is a known `Iterator<X>`.
		if ct.ExtendsType != nil && ct.ExtendsType.Kind == ast.KindTypeReference &&
			ast.IsIdentifier(ct.ExtendsType.AsTypeReferenceNode().TypeName) &&
			ct.ExtendsType.AsTypeReferenceNode().TypeName.Text() == "Iterator" &&
			ct.ExtendsType.AsTypeReferenceNode().TypeArguments != nil &&
			len(ct.ExtendsType.AsTypeReferenceNode().TypeArguments.Nodes) >= 1 &&
			ct.ExtendsType.AsTypeReferenceNode().TypeArguments.Nodes[0].Kind == ast.KindInferType {
			if yieldT, okY := c.iterYieldTypes[checkT]; okY {
				infName := ct.ExtendsType.AsTypeReferenceNode().TypeArguments.Nodes[0].AsInferTypeNode().TypeParameter.Name().Text()
				newEnv[infName] = yieldT
				return c.lowerTypeNode(f, ct.TrueType, depth+1)
			}
		}
		// Handle `predicate extends (value: any) => value is infer narrowed ? narrowed : never`
		if ct.ExtendsType != nil && ct.ExtendsType.Kind == ast.KindFunctionType {
			ft := ct.ExtendsType.AsFunctionTypeNode()
			if ft.Type != nil && ft.Type.Kind == ast.KindTypePredicate {
				tpn := ft.Type.AsTypePredicateNode()
				if tpn.Type != nil && tpn.Type.Kind == ast.KindInferType {
					uCheck := checkT
					for d := 0; d < 6 && int(uCheck) < len(c.arena.kinds) && c.arena.kinds[uCheck] == tkNominal && c.arena.flags[uCheck]&flagAlias != 0 && c.arena.dataB[uCheck] != invalidIRID; d++ {
						uCheck = c.arena.dataB[uCheck]
					}
					if predTarget, okP := c.predTargets[uCheck]; okP {
						inferName := tpn.Type.AsInferTypeNode().TypeParameter.Name().Text()
						newEnv[inferName] = predTarget
						return c.lowerTypeNode(f, ct.TrueType, depth+1)
					}
					if !c.containsTypeParam(checkT) {
						falseDepth := depth + 1
		if ct.FalseType != nil && ct.FalseType.Kind == ast.KindConditionalType {
			falseDepth = depth
		}
		return c.lowerTypeNode(f, ct.FalseType, falseDepth)
					}
				}
			}
		}
		extT, ok2 := c.lowerTypeNode(f, ct.ExtendsType, depth+1)
		if !ok2 {
			return 0, false
		}
		// コールバックの引数を反変方向で照合してから、戻り値の具体化に含まれるinferを束縛する。
		if ct.ExtendsType.Kind == ast.KindFunctionType && len(ct.ExtendsType.TypeParameters()) == 0 && len(c.fnTypeParams[checkT]) == 0 && c.arena.kinds[checkT] == tkFunction && c.arena.kinds[extT] == tkFunction && ct.ExtendsType.Type() != nil && ct.ExtendsType.Type().Kind == ast.KindTypeReference && len(ct.ExtendsType.Type().TypeArguments()) == 2 {
			r := c.arena.elems[c.arena.dataA[checkT]+c.arena.dataB[checkT]]
			st, n := c.arena.dataA[extT], c.arena.dataB[extT]
			inst := c.interfaceInstanceAt(r)
			if inst.decl != nil && len(inst.args) == 2 && c.interfaceInstanceAt(c.arena.elems[st+n]).decl == inst.decl && c.arena.isSubtype(checkT, c.addFuncType(c.arena.elems[st:st+n], c.arena.masks[extT], r, c.arena.flags[extT]&flagRest != 0), 32) {
				for i, arg := range ct.ExtendsType.Type().TypeArguments() {
					if arg.Kind == ast.KindInferType && arg.AsInferTypeNode().TypeParameter.AsTypeParameterDeclaration().Constraint == nil && ct.ExtendsType.Type().TypeArguments()[1-i].Kind == ast.KindAnyKeyword {
						newEnv[arg.AsInferTypeNode().TypeParameter.Name().Text()] = inst.args[i]
						return c.lowerTypeNode(f, ct.TrueType, depth+1)
					}
				}
			}
		}
		if ct.ExtendsType.Kind == ast.KindTypeReference && len(ct.ExtendsType.TypeArguments()) == 1 &&
			ct.ExtendsType.TypeArguments()[0].Kind == ast.KindInferType &&
			int(checkT) < len(c.arena.kinds) && c.arena.kinds[checkT] == tkNominal &&
			int(extT) < len(c.arena.kinds) && c.arena.kinds[extT] == tkNominal &&
			c.arena.dataA[checkT] == c.arena.dataA[extT] && uint32(c.arena.masks[checkT]) != invalidIRID {
			tp := ct.ExtendsType.TypeArguments()[0].AsInferTypeNode().TypeParameter
			if tp.AsTypeParameterDeclaration().Constraint == nil {
				newEnv[tp.Name().Text()] = uint32(c.arena.masks[checkT])
				return c.lowerTypeNode(f, ct.TrueType, depth+1)
			}
		}
		if ct.ExtendsType.Kind == ast.KindTypeReference && len(ct.ExtendsType.TypeArguments()) == 2 && c.interfaceInstanceAt(checkT).decl != nil && c.interfaceInstanceAt(extT).decl != nil {
			for _, base := range c.interfaceBases[checkT] {
				inst := c.interfaceInstanceAt(base)
				if inst.decl != c.interfaceInstanceAt(extT).decl || len(inst.args) != 2 {
					continue
				}
				valid := true
				bindings := map[string]uint32{}
				for i, arg := range ct.ExtendsType.TypeArguments() {
					if arg.Kind == ast.KindAnyKeyword {
						continue
					}
					if arg.Kind != ast.KindInferType {
						valid = false
						break
					}
					tp := arg.AsInferTypeNode().TypeParameter
					if tp.AsTypeParameterDeclaration().Constraint != nil {
						valid = false
						break
					}
					if x, ok := bindings[tp.Name().Text()]; ok && x != inst.args[i] {
						valid = false
						break
					}
					bindings[tp.Name().Text()] = inst.args[i]
				}
				if valid && len(bindings) > 0 {
					for k, v := range bindings {
						newEnv[k] = v
					}
					return c.lowerTypeNode(f, ct.TrueType, depth+1)
				}
			}
		}
		if c.arena.kinds[checkT] == tkFunction && ct.ExtendsType.Kind == ast.KindFunctionType && ct.ExtendsType.Type() != nil && ct.ExtendsType.Type().Kind == ast.KindInferType && c.arena.kinds[extT] == tkFunction && len(c.fnTypeParams[checkT]) == 0 {
			param := ct.ExtendsType.Type().AsInferTypeNode().TypeParameter
			if param.AsTypeParameterDeclaration().Constraint == nil {
				r := c.arena.elems[c.arena.dataA[checkT]+c.arena.dataB[checkT]]
				st, n := c.arena.dataA[extT], c.arena.dataB[extT]
				sig := c.addFuncType(c.arena.elems[st:st+n], c.arena.masks[extT], r, c.arena.flags[extT]&flagRest != 0)
				if c.arena.isSubtype(checkT, sig, 32) {
					newEnv[param.Name().Text()] = r
					return c.lowerTypeNode(f, ct.TrueType, depth+1)
				}
			}
		}
		// 合併の各枝が同じ型変数を返す場合、継承元に記録された具体的な型引数を集める。
		if ct.ExtendsType.Kind == ast.KindUnionType && ct.TrueType.Kind == ast.KindTypeReference && len(ct.TrueType.TypeArguments()) == 0 && ast.IsIdentifier(ct.TrueType.AsTypeReferenceNode().TypeName) && c.interfaceInstanceAt(checkT).decl != nil {
			name := ct.TrueType.AsTypeReferenceNode().TypeName.Text()
			var candidates []uint32
			for _, node := range ct.ExtendsType.AsUnionTypeNode().Types.Nodes {
				if node.Kind != ast.KindTypeReference || len(node.TypeArguments()) != 1 || node.TypeArguments()[0].Kind != ast.KindInferType {
					candidates = nil
					break
				}
				param := node.TypeArguments()[0].AsInferTypeNode().TypeParameter
				if param.Name().Text() != name || param.AsTypeParameterDeclaration().Constraint != nil {
					candidates = nil
					break
				}
				pat, ok := c.lowerTypeNode(f, node, depth+1)
				if !ok || c.interfaceInstanceAt(pat).decl == nil {
					candidates = nil
					break
				}
				seen := map[uint32]bool{}
				var collect func(uint32)
				collect = func(t uint32) {
					if seen[t] {
						return
					}
					seen[t] = true
					inst := c.interfaceInstanceAt(t)
					if inst.decl == c.interfaceInstanceAt(pat).decl && len(inst.args) == 1 {
						candidates = append(candidates, inst.args[0])
						return
					}
					for _, base := range c.interfaceBases[t] {
						collect(base)
					}
				}
				collect(checkT)
			}
			if len(candidates) > 0 && !slices.ContainsFunc(candidates, func(t uint32) bool { return t != candidates[0] }) {
				return candidates[0], true
			}
		}
		extTuple := ct.ExtendsType
		if extTuple != nil && extTuple.Kind == ast.KindTypeOperator && extTuple.AsTypeOperatorNode().Operator == ast.KindReadonlyKeyword {
			extTuple = extTuple.AsTypeOperatorNode().Type
		}
		if extTuple != nil && extTuple.Kind == ast.KindTupleType {
			con := checkT
			if int(con) < len(c.arena.kinds) && c.arena.kinds[con] == tkTypeParam {
				con = c.arena.dataB[con]
			}
			if con != invalidIRID && int(con) < len(c.arena.kinds) && c.arena.kinds[con] == tkArray {
				arrEl := c.arena.dataA[con]
				for _, node := range extTuple.AsTupleTypeNode().Elements.Nodes {
					if node.Kind == ast.KindRestType && node.Type() != nil && node.Type().Kind == ast.KindInferType &&
						node.Type().AsInferTypeNode().TypeParameter.AsTypeParameterDeclaration().Constraint == nil {
						name := node.Type().AsInferTypeNode().TypeParameter.Name().Text()
						if tid, ok := newEnv[name]; ok && c.arena.kinds[tid] == tkTypeParam {
							c.arena.patchDataB(tid, con)
						}
					} else if node.Kind == ast.KindInferType && node.AsInferTypeNode().TypeParameter.AsTypeParameterDeclaration().Constraint == nil {
						name := node.AsInferTypeNode().TypeParameter.Name().Text()
						if tid, ok := newEnv[name]; ok && c.arena.kinds[tid] == tkTypeParam {
							c.arena.patchDataB(tid, arrEl)
						}
					}
				}
			}
		}
		// 呼び出しと構築のシグネチャを持つ共用体から、実際の第1引数の型を推論する。
		if c.jsxAlias != nil && f.IsDeclarationFile && c.arena.kinds[checkT] == tkFunction && c.arena.kinds[extT] == tkUnion && ct.ExtendsType.Kind == ast.KindTypeReference && len(ct.ExtendsType.TypeArguments()) == 1 && ct.TrueType.Kind == ast.KindTypeReference {
			infer := ct.ExtendsType.TypeArguments()[0]
			result := ct.TrueType.AsTypeReferenceNode().TypeName
			if infer.Kind == ast.KindInferType && ast.IsIdentifier(result) && infer.AsInferTypeNode().TypeParameter.Name().Text() == result.Text() && len(ct.TrueType.TypeArguments()) == 0 {
				params, _, ok := c.extractContextualFnHint(checkT, 1)
				variable, bound := newEnv[result.Text()]
				if !ok || !bound || len(params) == 0 {
					return 0, false
				}
				candidate := params[0]
				instantiated := c.substType(extT, map[uint32]uint32{variable: candidate}, 0)
				if !c.arena.isSubtype(checkT, instantiated, 64) {
					irTrace(c.file, "JSX signature mismatch %d %d", checkT, instantiated)
					return 0, false
				}
				return candidate, true
			}
		}
		// If either checkT or extT involves a type parameter (or infer), or a generic-function
		// equality test like `(<T>() => T extends X ? 1 : 2) extends (<T>() => T extends Y ? 1 : 2)`
		// inside a generic declaration, validate BOTH branches!
		unwrappedCheck := ct.CheckType
		for unwrappedCheck != nil && unwrappedCheck.Kind == ast.KindParenthesizedType {
			unwrappedCheck = unwrappedCheck.AsParenthesizedTypeNode().Type
		}
		isGenericFnCond := len(c.typeParamEnv) > 0 && unwrappedCheck != nil && unwrappedCheck.Kind == ast.KindFunctionType && len(unwrappedCheck.TypeParameters()) > 0
		extHasLitInfer := false
		if ct.ExtendsType != nil && ct.ExtendsType.Kind == ast.KindTypeLiteral {
			for _, m := range ct.ExtendsType.Members() {
				if m.Kind == ast.KindPropertySignature {
					if ps := m.AsPropertySignatureDeclaration(); ps.Type != nil && ps.Type.Kind == ast.KindInferType {
						extHasLitInfer = true
						break
					}
				}
			}
		}
		if (c.arena.kinds[checkT] == tkRecord || c.arena.kinds[checkT] == tkPrim || (c.arena.kinds[checkT] == tkUnion && c.arena.isSubtype(checkT, c.addUnion(c.tString, c.tNumber, c.tBoolean, c.tUndefined, c.tNull, c.tBigInt, c.tSymbol), 32))) && (c.arena.kinds[extT] == tkArray || c.arena.kinds[extT] == tkFunction) && !c.containsTypeParam(checkT) && !c.arena.isSubtype(checkT, extT, 32) {
			return c.lowerTypeNode(f, ct.FalseType, depth+1)
		}
		// When CheckType is a concrete rest-tuple `[A, ...B[]]` (minLen = cnt-1, unbounded maxLen)
		// and ExtendsType is a tuple whose fixed/minimum length makes matching impossible
		// (e.g. `readonly [infer H]` fixed-length, or `readonly [infer H, ...infer R extends [X, ...X[]]]` with minLen > checkMinLen),
		// the true branch is unreachable.
		if !c.containsTypeParam(checkT) && int(checkT) < len(c.arena.kinds) && c.arena.kinds[checkT] == tkTuple &&
			c.arena.flags[checkT]&flagRest != 0 && int(extT) < len(c.arena.kinds) && c.arena.kinds[extT] == tkTuple {
			checkMin := uint64(0)
			if c.arena.dataB[checkT] > 0 {
				checkMin = uint64(c.arena.dataB[checkT] - 1)
			}
			extFixed := c.arena.flags[extT]&flagRest == 0 && c.arena.flags[extT]&flagOptional == 0
			extMin := uint64(0)
			if c.arena.flags[extT]&flagRest != 0 && c.arena.dataB[extT] > 0 {
				est, ecnt := c.arena.dataA[extT], c.arena.dataB[extT]
				extMin = uint64(ecnt - 1)
				lastEl := c.arena.elems[est+ecnt-1]
				if int(lastEl) < len(c.arena.kinds) && c.arena.kinds[lastEl] == tkTypeParam && c.arena.dataB[lastEl] != invalidIRID {
					rCon := c.arena.dataB[lastEl]
					if int(rCon) < len(c.arena.kinds) && c.arena.kinds[rCon] == tkTuple {
						if c.arena.flags[rCon]&flagRest != 0 && c.arena.dataB[rCon] > 0 {
							extMin += uint64(c.arena.dataB[rCon] - 1)
						} else if c.arena.flags[rCon]&flagOptional != 0 {
							extMin += c.arena.masks[rCon]
						} else {
							extMin += uint64(c.arena.dataB[rCon])
						}
					}
				}
			}
			if extFixed || (extMin > checkMin) {
				falseDepth := depth + 1
				if ct.FalseType != nil && ct.FalseType.Kind == ast.KindConditionalType {
					falseDepth = depth
				}
				return c.lowerTypeNode(f, ct.FalseType, falseDepth)
			}
		}
		// When CheckType is concrete `undefined`/`null` and ExtendsType is a concrete/object type not accepting nullish
		// (even if ExtendsType has nested generic method type params), the true branch is unreachable.
		if (checkT == c.tUndefined || checkT == c.tNull) && !c.arena.isSubtype(checkT, extT, 32) {
			if int(extT) < len(c.arena.kinds) && c.arena.kinds[extT] != tkTypeParam {
				falseDepth := depth + 1
				if ct.FalseType != nil && ct.FalseType.Kind == ast.KindConditionalType {
					falseDepth = depth
				}
				return c.lowerTypeNode(f, ct.FalseType, falseDepth)
			}
		}
		if c.arena.kinds[checkT] == tkIntersection && ct.ExtendsType.Kind == ast.KindTypeLiteral && !c.containsTypeParam(extT) && !extHasLitInfer && c.arena.isSubtype(checkT, extT, 32) {
			return c.lowerTypeNode(f, ct.TrueType, depth+1)
		}
		// When CheckType is a constrained type parameter `T extends C` and `C <: ExtendsType` (with concrete ExtendsType and no `infer`),
		// every instantiation of T satisfies `T extends ExtendsType`, so FalseType is unreachable (e.g. `core.output<Args>`).
		if int(checkT) < len(c.arena.kinds) && c.arena.kinds[checkT] == tkTypeParam &&
			!c.containsTypeParam(extT) && !extHasLitInfer &&
			c.arena.dataB[checkT] != invalidIRID && c.arena.dataB[checkT] != c.tUnknown && c.arena.dataB[checkT] != c.tAny {
			con := c.arena.dataB[checkT]
			if c.arena.kinds[con] == tkTuple && c.arena.kinds[extT] == tkTuple && c.arena.dataB[extT] == 0 && c.arena.flags[con]&flagOptional == 0 && (c.arena.dataB[con] > 1 || c.arena.dataB[con] == 1 && c.arena.flags[con]&flagRest == 0) {
				return c.lowerTypeNode(f, ct.FalseType, depth+1)
			}
			if c.arena.isSubtype(con, extT, 32) {
				return c.lowerTypeNode(f, ct.TrueType, depth+1)
			}
			// If ExtendsType is `symbol`/`unique symbol` and `symbol` is not a subtype of `C` (e.g. `Meta extends object | undefined` vs `$output`),
			// then `T extends symbol` is impossible -> take FalseType directly.
			if int(extT) < len(c.arena.kinds) && c.arena.kinds[extT] == tkPrim && c.arena.masks[extT] == irMaskSymbol && !c.arena.isSubtype(extT, con, 32) {
				falseDepth := depth + 1
				if ct.FalseType != nil && ct.FalseType.Kind == ast.KindConditionalType {
					falseDepth = depth
				}
				return c.lowerTypeNode(f, ct.FalseType, falseDepth)
			}
		}
		if ct.ExtendsType.Kind == ast.KindTupleType && len(ct.ExtendsType.AsTupleTypeNode().Elements.Nodes) == 1 && ct.ExtendsType.AsTupleTypeNode().Elements.Nodes[0].Kind == ast.KindUnknownKeyword && c.arena.kinds[checkT] == tkTuple && c.arena.kinds[extT] == tkTuple && c.arena.dataB[extT] == 1 && c.arena.elems[c.arena.dataA[extT]] == c.tUnknown && c.arena.isSubtype(checkT, extT, 32) {
			return c.lowerTypeNode(f, ct.TrueType, depth+1)
		}
		// When CheckType is a mapped-type key variable `mp:*` whose concrete key domain is already a subtype of concrete ExtendsType
		// (e.g. `[TKey in keyof ObjectEntries]: TKey extends string ? OptionalSchema<...> : ...`), the false branch is unreachable.
		if int(checkT) < len(c.arena.kinds) && c.arena.kinds[checkT] == tkTypeParam &&
			strings.HasPrefix(c.keyNames[c.arena.dataA[checkT]], "mp:") &&
			!c.containsTypeParam(extT) && !extHasLitInfer && c.arena.isSubtype(checkT, extT, 32) {
			return c.lowerTypeNode(f, ct.TrueType, depth+1)
		}
		// 真の枝でのみ、同一の添字式または同じ変数を補間したテンプレートの制約を使う。
		narrowTrueBranch := func() (string, uint32, bool) {
			var condNarrowKey string
			var prevCondNarrow uint32
			var hadPrevCondNarrow bool
			if ct.CheckType != nil && (ct.CheckType.Kind == ast.KindIndexedAccessType || (ct.CheckType.Kind == ast.KindTypeReference && len(ct.CheckType.TypeArguments()) > 0)) && f != nil {
				condNarrowKey = strings.TrimSpace(f.Text()[ct.CheckType.Pos():ct.CheckType.End()])
			} else if ct.CheckType.Kind == ast.KindTemplateLiteralType {
				condNarrowKey = c.templateKey(f, ct.CheckType, prevEnv)
			}
			if condNarrowKey != "" {
				if c.condCheckNarrows == nil {
					c.condCheckNarrows = make(map[string]uint32)
				}
				prevCondNarrow, hadPrevCondNarrow = c.condCheckNarrows[condNarrowKey]
				bound := extT
				if ct.CheckType.Kind == ast.KindTemplateLiteralType && extT == c.tAny {
					if con, found := c.anyKeyConstraint(ct.ExtendsType, prevEnv); found {
						bound = con
					}
				}
				// 推論中のキーには、宣言で検査済みの文字列リテラル制約を使う。
				if ct.CheckType.Kind == ast.KindTemplateLiteralType && (c.arena.kinds[extT] == tkUnion || c.arena.kinds[extT] == tkTypeParam) && c.containsTypeParam(extT) &&
					ct.ExtendsType.Kind == ast.KindTypeReference && len(ct.ExtendsType.TypeArguments()) == 0 && ast.IsIdentifier(ct.ExtendsType.AsTypeReferenceNode().TypeName) {
					name := ct.ExtendsType.AsTypeReferenceNode().TypeName.Text()
					if con, found := c.typeParamConstraints[name]; found && prevEnv[name] == extT {
						if _, finite := c.extractStringLiteralKeyIDs(con); finite {
							bound = con
						}
					}
				}
				c.condCheckNarrows[condNarrowKey] = bound
			}
			return condNarrowKey, prevCondNarrow, hadPrevCondNarrow
		}
		if checkT == c.tAny || c.containsTypeParam(checkT) || c.containsTypeParam(extT) || extHasLitInfer || isGenericFnCond || (ct.CheckType != nil && ct.CheckType.Kind == ast.KindIndexedAccessType && len(c.typeParamEnv) > 0) {
			if ct.CheckType.Kind == ast.KindTypeReference && ast.IsIdentifier(ct.CheckType.AsTypeReferenceNode().TypeName) {
				tpName := ct.CheckType.AsTypeReferenceNode().TypeName.Text()
				if oldTP, isTP := newEnv[tpName]; isTP {
					if int(oldTP) < len(c.arena.kinds) && c.arena.kinds[oldTP] == tkTypeParam {
						newCon := extT
						if oldCon := c.arena.dataB[oldTP]; oldCon != invalidIRID && int(oldCon) < len(c.arena.kinds) {
							if oldCon != c.tAny && oldCon != c.tNever && c.arena.isSubtype(oldCon, extT, 32) && !c.arena.isSubtype(extT, oldCon, 32) {
								newCon = oldCon
							} else if (c.arena.kinds[oldCon] == tkRecord || c.arena.kinds[oldCon] == tkNominal || c.arena.kinds[oldCon] == tkIntersection) && !c.arena.isSubtype(extT, oldCon, 32) {
								newCon = c.addIntersection(oldCon, extT)
							}
						}
						newEnv[tpName] = c.internTypeParam(c.arena.dataA[oldTP], newCon)
						// T extends A | B ? T : ...の真の枝では、具体化の際に置換する元のTも保持する。
						if ct.TrueType.Kind == ast.KindTypeReference && ast.IsIdentifier(ct.TrueType.AsTypeReferenceNode().TypeName) && ct.TrueType.AsTypeReferenceNode().TypeName.Text() == tpName && len(ct.TrueType.TypeArguments()) == 0 && c.arena.kinds[extT] == tkUnion {
							allNominal := true
							for _, m := range c.arena.elems[c.arena.dataA[extT] : c.arena.dataA[extT]+c.arena.dataB[extT]] {
								if c.arena.kinds[m] != tkNominal {
									allNominal = false
									break
								}
							}
							if allNominal {
								newEnv[tpName] = c.addIntersection(oldTP, extT)
							}
						}
					} else {
						// Narrow concrete `oldTP` by filtering union members incompatible with `extT`
						// (without discarding `oldTP`'s other properties).
						narrowedConcrete := oldTP
						filterUnionByExt := func(u uint32) uint32 {
							if int(u) >= len(c.arena.kinds) || c.arena.kinds[u] != tkUnion {
								return u
							}
							ust, ucnt := c.arena.dataA[u], c.arena.dataB[u]
							var kept []uint32
							for ui := uint32(0); ui < ucnt; ui++ {
								m := c.arena.elems[ust+ui]
								if !c.recordsHaveDisjointProp(m, extT) {
									kept = append(kept, m)
								}
							}
							if len(kept) > 0 && uint32(len(kept)) < ucnt {
								return c.addUnion(kept...)
							}
							return u
						}
						if int(oldTP) < len(c.arena.kinds) && c.arena.kinds[oldTP] == tkUnion {
							narrowedConcrete = filterUnionByExt(oldTP)
						} else if int(oldTP) < len(c.arena.kinds) && c.arena.kinds[oldTP] == tkIntersection {
							ist, icnt := c.arena.dataA[oldTP], c.arena.dataB[oldTP]
							parts := make([]uint32, icnt)
							changedI := false
							for ii := uint32(0); ii < icnt; ii++ {
								im := c.arena.elems[ist+ii]
								fim := filterUnionByExt(im)
								if fim != im {
									changedI = true
								}
								parts[ii] = fim
							}
							if changedI {
								narrowedConcrete = c.addIntersection(parts...)
							}
						}
						if narrowedConcrete != oldTP || (c.arena.kinds[oldTP] == tkIntersection && c.arena.isSubtype(oldTP, extT, 32)) {
							newEnv[tpName] = narrowedConcrete
							checkT = narrowedConcrete
						} else if oldTP != c.tAny {
							newEnv[tpName] = extT
						}
					}
				}
			}
			if ct.ExtendsType != nil && ct.ExtendsType.Kind == ast.KindTypeOperator && ct.ExtendsType.AsTypeOperatorNode().Operator == ast.KindKeyOfKeyword {
				kt := ct.ExtendsType.AsTypeOperatorNode().Type
				if kt != nil && kt.Kind == ast.KindTypeReference && ast.IsIdentifier(kt.AsTypeReferenceNode().TypeName) {
					tpName := kt.AsTypeReferenceNode().TypeName.Text()
					if oldTP, isTP := newEnv[tpName]; isTP {
						var keyRec uint32 = invalidIRID
						if int(checkT) < len(c.arena.kinds) && c.arena.kinds[checkT] == tkLiteral && c.arena.masks[checkT] == irMaskString {
							keyRec = c.addRecordKeys([]uint32{c.arena.dataA[checkT]}, []uint32{c.tUnknown}, []uint8{0})
						} else if c.arena.isSubtype(checkT, c.tString, 32) {
							keyRec = c.addRecordKeys([]uint32{keyIndexString}, []uint32{c.tUnknown}, []uint8{0})
						}
						if keyRec != invalidIRID {
							newCon := keyRec
							oldCon := oldTP
							if c.arena.kinds[oldTP] == tkTypeParam {
								oldCon = c.arena.dataB[oldTP]
							}
							if oldCon != invalidIRID && oldCon != c.tUnknown && oldCon != c.tAny {
								newCon = c.addIntersection(oldCon, keyRec)
							}
							newEnv[tpName] = c.arena.addNode(tkTypeParam, 0, 0, c.arena.dataA[oldTP], newCon)
							// 条件の真側で制約を追加しても、元の型のキーは引き続き使える。
							if c.arena.kinds[oldTP] == tkTypeParam || c.arena.kinds[oldTP] == tkRecord || c.arena.kinds[oldTP] == tkUnion || c.arena.kinds[oldTP] == tkIntersection {
								if c.keyOrigins == nil {
									c.keyOrigins = make(map[uint32]uint32)
								}
								c.keyOrigins[newEnv[tpName]] = oldTP
							}
						}
					}
				}
			}
			if ct.ExtendsType != nil && ct.ExtendsType.Kind == ast.KindTypeLiteral {
				for _, m := range ct.ExtendsType.Members() {
					if m.Kind == ast.KindPropertySignature {
						ps := m.AsPropertySignatureDeclaration()
						if ps.Type != nil && ps.Type.Kind == ast.KindInferType {
							if pk, okK := c.memberKeyID(f, ps.Name()); okK {
								infName := ps.Type.AsInferTypeNode().TypeParameter.Name().Text()
								if curInf, okI := newEnv[infName]; okI && int(curInf) < len(c.arena.kinds) && c.arena.kinds[curInf] == tkTypeParam {
									if int(checkT) < len(c.arena.kinds) && c.arena.kinds[checkT] == tkTypeParam {
										newEnv[infName] = c.internTypeParam(c.internKey("idx:"+strconv.FormatUint(uint64(checkT), 10)+":"+strconv.FormatUint(uint64(pk), 10)), c.arena.dataB[curInf])
									} else if propName, okN := c.keyNames[pk]; okN {
										if pt, okP := c.lookupProp(checkT, propName); okP {
											con := c.arena.dataB[curInf]
											if con == invalidIRID || c.arena.isSubtype(pt, con, 32) {
												newEnv[infName] = pt
											} else {
												irTrace(f, "cond infer %s.%s: pt=%d(k=%d) not <: con=%d(k=%d)", infName, propName, pt, c.arena.kinds[pt], con, c.arena.kinds[con])
											}
										} else {
											irTrace(f, "cond infer %s.%s: lookupProp failed on checkT=%d(k=%d)", infName, propName, checkT, c.arena.kinds[checkT])
										}
									}
								}
							}
						}
					}
				}
			}
			condNarrowKey, prevCondNarrow, hadPrevCondNarrow := narrowTrueBranch()
			if c.arena.kinds[checkT] == tkTypeParam && ct.ExtendsType.Kind == ast.KindTupleType {
				con := c.arena.dataB[checkT]
				if con != invalidIRID && c.arena.kinds[con] == tkTuple && c.arena.flags[con]&flagOptional == 0 {
					for i, node := range ct.ExtendsType.AsTupleTypeNode().Elements.Nodes {
						if uint32(i) >= c.arena.dataB[con] || node.Kind == ast.KindRestType {
							break
						}
						if node.Kind == ast.KindInferType && node.AsInferTypeNode().TypeParameter.AsTypeParameterDeclaration().Constraint == nil {
							name := node.AsInferTypeNode().TypeParameter.Name().Text()
							el := c.arena.elems[c.arena.dataA[con]+uint32(i)]
							newEnv[name] = c.arena.addNode(tkTypeParam, flagOptional, 0, c.internKey("infer:"+name), el)
						}
					}
				}
			}
			t1, okT := c.lowerTypeNode(f, ct.TrueType, depth+1)
			if condNarrowKey != "" {
				if hadPrevCondNarrow {
					c.condCheckNarrows[condNarrowKey] = prevCondNarrow
				} else {
					delete(c.condCheckNarrows, condNarrowKey)
				}
			}
			if !okT {
				return 0, false
			}
			// Restore pre-narrowed env for FalseType, excluding `extT` from union constraints on CheckType.
			for k, v := range prevEnv {
				newEnv[k] = v
			}
			if extT == c.tVoid && ct.CheckType.Kind == ast.KindTypeReference && ast.IsIdentifier(ct.CheckType.AsTypeReferenceNode().TypeName) {
				tpName := ct.CheckType.AsTypeReferenceNode().TypeName.Text()
				if oldTP, isTP := newEnv[tpName]; isTP {
					if oldCon := c.arena.dataB[oldTP]; oldCon != invalidIRID && int(oldCon) < len(c.arena.kinds) && c.arena.kinds[oldCon] == tkUnion {
						ust, ucnt := c.arena.dataA[oldCon], c.arena.dataB[oldCon]
						var kept []uint32
						for ui := uint32(0); ui < ucnt; ui++ {
							m := c.arena.elems[ust+ui]
							if !c.arena.isSubtype(m, extT, 32) {
								kept = append(kept, m)
							}
						}
						if len(kept) > 0 && uint32(len(kept)) < ucnt {
							newEnv[tpName] = c.internTypeParam(c.arena.dataA[oldTP], c.addUnion(kept...))
						}
					}
				}
			}
			falseDepth := depth + 1
			if ct.FalseType != nil && ct.FalseType.Kind == ast.KindConditionalType {
				falseDepth = depth
			}
			t2, okF := c.lowerTypeNode(f, ct.FalseType, falseDepth)
			if !okF {
				return 0, false
			}
			return c.addUnion(t1, t2), true
		}
		isTemplatePrefixMismatch := false
		if ct.ExtendsType != nil && ct.ExtendsType.Kind == ast.KindTemplateLiteralType && checkT == c.tString {
			tlt := ct.ExtendsType.AsTemplateLiteralTypeNode()
			if tlt.Head != nil && tlt.Head.Text() != "" {
				isTemplatePrefixMismatch = true
			} else if tlt.TemplateSpans != nil {
				for _, sp := range tlt.TemplateSpans.Nodes {
					if lit := sp.AsTemplateLiteralTypeSpan().Literal; lit != nil && lit.Text() != "" {
						isTemplatePrefixMismatch = true
						break
					}
				}
			}
		}
		if !isTemplatePrefixMismatch && c.arena.isSubtype(checkT, extT, 32) {
			if ct.ExtendsType != nil && ct.ExtendsType.Kind == ast.KindTypeLiteral {
				for _, m := range ct.ExtendsType.Members() {
					if m.Kind == ast.KindPropertySignature {
						ps := m.AsPropertySignatureDeclaration()
						if ps.Type != nil && ps.Type.Kind == ast.KindInferType {
							if pk, okK := c.memberKeyID(f, ps.Name()); okK {
								infName := ps.Type.AsInferTypeNode().TypeParameter.Name().Text()
								if curInf, okI := newEnv[infName]; okI && int(curInf) < len(c.arena.kinds) && c.arena.kinds[curInf] == tkTypeParam {
									if int(checkT) < len(c.arena.kinds) && c.arena.kinds[checkT] == tkTypeParam {
										newEnv[infName] = c.internTypeParam(c.internKey("idx:"+strconv.FormatUint(uint64(checkT), 10)+":"+strconv.FormatUint(uint64(pk), 10)), c.arena.dataB[curInf])
									} else if propName, okN := c.keyNames[pk]; okN {
										if pt, okP := c.lookupProp(checkT, propName); okP {
											con := c.arena.dataB[curInf]
											if con == invalidIRID || c.arena.isSubtype(pt, con, 32) {
												newEnv[infName] = pt
											} else {
												irTrace(f, "cond infer %s.%s: pt=%d(k=%d) not <: con=%d(k=%d)", infName, propName, pt, c.arena.kinds[pt], con, c.arena.kinds[con])
											}
										} else {
											irTrace(f, "cond infer %s.%s: lookupProp failed on checkT=%d(k=%d)", infName, propName, checkT, c.arena.kinds[checkT])
										}
									}
								}
							}
						}
					}
				}
			}
			condNarrowKey, prevCondNarrow, hadPrevCondNarrow := narrowTrueBranch()
			t1, okT := c.lowerTypeNode(f, ct.TrueType, depth+1)
			if condNarrowKey != "" {
				if hadPrevCondNarrow {
					c.condCheckNarrows[condNarrowKey] = prevCondNarrow
				} else {
					delete(c.condCheckNarrows, condNarrowKey)
				}
			}
			if !okT {
				return 0, false
			}
			if f == c.file && len(c.resolving) <= 1 {
				for k, v := range prevEnv {
					newEnv[k] = v
				}
				if _, okF := c.lowerTypeNode(f, ct.FalseType, depth+1); !okF {
					return 0, false
				}
			}
			return t1, true
		}
		if int(checkT) < len(c.arena.kinds) && c.arena.kinds[checkT] == tkUnion {
			st, cnt := c.arena.dataA[checkT], c.arena.dataB[checkT]
			var trueMembers, falseMembers []uint32
			for i := uint32(0); i < cnt; i++ {
				m := c.arena.elems[st+i]
				if c.arena.isSubtype(m, extT, 32) {
					trueMembers = append(trueMembers, m)
				} else {
					falseMembers = append(falseMembers, m)
				}
			}
			if len(trueMembers) > 0 {
				var distName string
				if ct.CheckType != nil && ct.CheckType.Kind == ast.KindTypeReference && ast.IsIdentifier(ct.CheckType.AsTypeReferenceNode().TypeName) {
					tn := ct.CheckType.AsTypeReferenceNode().TypeName.Text()
					if _, isTP := prevEnv[tn]; isTP {
						distName = tn
					}
				}
				if distName != "" {
					newEnv[distName] = c.addUnion(trueMembers...)
				}
				if ct.ExtendsType != nil && ct.ExtendsType.Kind == ast.KindTypeLiteral {
				for _, m := range ct.ExtendsType.Members() {
					if m.Kind == ast.KindPropertySignature {
						ps := m.AsPropertySignatureDeclaration()
						if ps.Type != nil && ps.Type.Kind == ast.KindInferType {
							if pk, okK := c.memberKeyID(f, ps.Name()); okK {
								infName := ps.Type.AsInferTypeNode().TypeParameter.Name().Text()
								if curInf, okI := newEnv[infName]; okI && int(curInf) < len(c.arena.kinds) && c.arena.kinds[curInf] == tkTypeParam {
									if int(checkT) < len(c.arena.kinds) && c.arena.kinds[checkT] == tkTypeParam {
										newEnv[infName] = c.internTypeParam(c.internKey("idx:"+strconv.FormatUint(uint64(checkT), 10)+":"+strconv.FormatUint(uint64(pk), 10)), c.arena.dataB[curInf])
									} else if propName, okN := c.keyNames[pk]; okN {
										if pt, okP := c.lookupProp(checkT, propName); okP {
											con := c.arena.dataB[curInf]
											if con == invalidIRID || c.arena.isSubtype(pt, con, 32) {
												newEnv[infName] = pt
											} else {
												irTrace(f, "cond infer %s.%s: pt=%d(k=%d) not <: con=%d(k=%d)", infName, propName, pt, c.arena.kinds[pt], con, c.arena.kinds[con])
											}
										} else {
											irTrace(f, "cond infer %s.%s: lookupProp failed on checkT=%d(k=%d)", infName, propName, checkT, c.arena.kinds[checkT])
										}
									}
								}
							}
						}
					}
				}
			}
			var condNarrowKey string
			var prevCondNarrow uint32
			var hadPrevCondNarrow bool
			if ct.CheckType != nil && ct.CheckType.Kind == ast.KindIndexedAccessType && f != nil {
				condNarrowKey = strings.TrimSpace(f.Text()[ct.CheckType.Pos():ct.CheckType.End()])
				if condNarrowKey != "" {
					if c.condCheckNarrows == nil {
						c.condCheckNarrows = make(map[string]uint32)
					}
					prevCondNarrow, hadPrevCondNarrow = c.condCheckNarrows[condNarrowKey]
					c.condCheckNarrows[condNarrowKey] = extT
				}
			}
			t1, okT := c.lowerTypeNode(f, ct.TrueType, depth+1)
			if condNarrowKey != "" {
				if hadPrevCondNarrow {
					c.condCheckNarrows[condNarrowKey] = prevCondNarrow
				} else {
					delete(c.condCheckNarrows, condNarrowKey)
				}
			}
				for k, v := range prevEnv {
					newEnv[k] = v
				}
				if distName != "" && len(falseMembers) > 0 {
					newEnv[distName] = c.addUnion(falseMembers...)
				}
				falseDepth := depth + 1
			if ct.FalseType != nil && ct.FalseType.Kind == ast.KindConditionalType {
				falseDepth = depth
			}
			t2, okF := c.lowerTypeNode(f, ct.FalseType, falseDepth)
				if !okT || !okF {
					return 0, false
				}
				return c.addUnion(t1, t2), true
			}
		}
		if f == c.file && len(c.resolving) <= 1 {
			if _, okT := c.lowerTypeNode(f, ct.TrueType, depth+1); !okT {
				return 0, false
			}
			for k, v := range prevEnv {
				newEnv[k] = v
			}
		}
		falseDepth := depth + 1
		if ct.FalseType != nil && ct.FalseType.Kind == ast.KindConditionalType {
			falseDepth = depth
		}
		return c.lowerTypeNode(f, ct.FalseType, falseDepth)
	case ast.KindArrayType:
		c.guardedDepth++
		defer func() { c.guardedDepth-- }()
		el, ok := c.lowerTypeNode(f, n.AsArrayTypeNode().ElementType, depth+1)
		if !ok {
			return 0, false
		}
		key := genericCacheKey{n: -101, a0: el}
		if id, ok := c.genericCache[key]; ok {
			return id, true
		}
		id := c.arena.addNode(tkArray, 0, 0, el, 0)
		c.genericCache[key] = id
		return id, true
	case ast.KindTypeOperator:
		op := n.AsTypeOperatorNode()
		if op.Operator == ast.KindReadonlyKeyword {
			inner, ok := c.lowerTypeNode(f, op.Type, depth+1)
			if !ok {
				return 0, false
			}
			if int(inner) < len(c.arena.flags) && (c.arena.kinds[inner] == tkArray || c.arena.kinds[inner] == tkTuple) {
				inner = c.arena.addNode(c.arena.kinds[inner], c.arena.flags[inner]|flagReadonly, c.arena.masks[inner], c.arena.dataA[inner], c.arena.dataB[inner])
			}
			return inner, true
		}
		if op.Operator == ast.KindKeyOfKeyword {
			if op.Type != nil && op.Type.Kind == ast.KindAnyKeyword {
				return c.addUnion(c.tString, c.tNumber, c.tSymbol), true
			}
			if table := c.jsxIndexForType(f, op.Type); table != nil {
				return table.keys, true
			}
			inner, ok := c.lowerTypeNode(f, op.Type, depth+1)
			if !ok {
				return 0, false
			}
			return c.evalKeyOf(inner), true
		}
		if op.Operator == ast.KindUniqueKeyword {
			return c.tSymbol, true
		}
	case ast.KindTypeQuery:
		tq := n.AsTypeQueryNode()
		if tq.TypeArguments == nil && tq.ExprName != nil && tq.ExprName.Kind == ast.KindQualifiedName {
			qn := tq.ExprName.AsQualifiedName()
			if ast.IsIdentifier(qn.Right) && ast.IsIdentifier(qn.Left) {
				if qn.Right.Text() == "prototype" && qn.Left.Text() != "Object" {
					if instT, ok := c.resolveDeclaredType(f, qn.Left.Text(), nil, depth+1); ok {
						return instT, true
					}
				}
				var clsDecl *ast.Node
				var clsFile *ast.SourceFile
				if f != nil && f.Locals[qn.Left.Text()] != nil {
					for _, d := range f.Locals[qn.Left.Text()].Declarations {
						if ast.IsClassDeclaration(d) {
							clsDecl = d
							clsFile = f
							break
						}
					}
				}
				if clsDecl == nil && f == c.file {
					if d := c.imported[qn.Left.Text()]; d != nil && ast.IsClassDeclaration(d) {
						clsDecl = d
						clsFile = c.importFile[qn.Left.Text()]
					}
				}
				if clsDecl != nil && clsFile != nil {
					for _, m := range clsDecl.Members() {
						if hasModifier(m, ast.KindStaticKeyword) && m.Name() != nil && ast.IsIdentifier(m.Name()) && m.Name().Text() == qn.Right.Text() {
							if m.Kind == ast.KindPropertyDeclaration {
								pd := m.AsPropertyDeclaration()
								if pd.Type != nil {
									if t, ok := c.lowerTypeNode(clsFile, pd.Type, depth+1); ok {
										return t, true
									}
								} else if pd.Initializer != nil {
									if t, ok := c.lowerConstValueExpr(clsFile, pd.Initializer, depth+1); ok {
										return t, true
									}
								}
							} else if m.Kind == ast.KindGetAccessor {
								ga := m.AsGetAccessorDeclaration()
								if ga.Type != nil {
									if t, ok := c.lowerTypeNode(clsFile, ga.Type, depth+1); ok {
										return t, true
									}
								}
							}
						}
					}
				}
			}
		}
		if tq.TypeArguments != nil && len(tq.TypeArguments.Nodes) > 0 && ast.IsIdentifier(tq.ExprName) {
			name := tq.ExprName.Text()
			var fnDecl *ast.Node
			var fnFile *ast.SourceFile
			if f == c.file {
				if decl := c.imported[name]; decl != nil && ast.IsFunctionDeclaration(decl) {
					c.importUsed[name] = true
					fnDecl = decl
					fnFile = c.importFile[name]
				}
			}
			if fnDecl == nil && f != nil && f.Locals[name] != nil {
				for _, d := range f.Locals[name].Declarations {
					if ast.IsFunctionDeclaration(d) {
						fnDecl = d
						fnFile = f
						break
					}
				}
			}
			if fnDecl != nil && len(fnDecl.TypeParameters()) >= len(tq.TypeArguments.Nodes) {
				tps := fnDecl.TypeParameters()
				loweredArgs := make([]uint32, len(tq.TypeArguments.Nodes))
				okAll := true
				for i, ta := range tq.TypeArguments.Nodes {
					var okA bool
					loweredArgs[i], okA = c.lowerTypeNode(f, ta, depth+1)
					if !okA {
						okAll = false
						break
					}
				}
				if okAll {
					prevEnv := c.typeParamEnv
					newEnv := make(map[string]uint32, len(prevEnv)+len(tps))
					for k, v := range prevEnv {
						newEnv[k] = v
					}
					c.typeParamEnv = newEnv
					for i, tp := range tps {
						if i < len(loweredArgs) {
							newEnv[tp.Name().Text()] = loweredArgs[i]
						} else if tp.AsTypeParameterDeclaration().DefaultType != nil {
							if dt, okD := c.lowerTypeNode(fnFile, tp.AsTypeParameterDeclaration().DefaultType, depth+1); okD {
								newEnv[tp.Name().Text()] = dt
							}
						}
					}
					sigT, okS := c.lowerSignatureTypeBound(fnFile, fnDecl, fnDecl.Type(), depth+1, false)
					c.typeParamEnv = prevEnv
					if okS {
						return sigT, true
					}
				}
			}
		}
		return c.lowerTypeQueryEntity(f, tq.ExprName)
	case ast.KindInferType:
		it := n.AsInferTypeNode()
		tp := it.TypeParameter.AsTypeParameterDeclaration()
		var constraintTID uint32 = invalidIRID
		if tp.Constraint != nil {
			var ok bool
			constraintTID, ok = c.lowerTypeNode(f, tp.Constraint, depth+1)
			if !ok {
				return 0, false
			}
		}
		symID := c.internKey("infer:" + it.TypeParameter.Name().Text())
		tid := c.arena.addNode(tkTypeParam, flagOptional, 0, symID, constraintTID)
		if c.typeParamEnv != nil {
			c.typeParamEnv[it.TypeParameter.Name().Text()] = tid
		}
		return tid, true
	case ast.KindMappedType:
		c.guardedDepth++
		defer func() { c.guardedDepth-- }()
		mt := n.AsMappedTypeNode()
		tp := mt.TypeParameter.AsTypeParameterDeclaration()
		if tp.Constraint == nil || mt.Type == nil {
			return 0, false
		}
		// Homomorphic mapped type `{ [K in keyof T]: ... }` distributes over `T = never` -> `never`,
		// and over an array/tuple type parameter `P extends any[]` produces an array/tuple type (e.g. `$replace`).
		if tp.Constraint.Kind == ast.KindTypeOperator && tp.Constraint.AsTypeOperatorNode().Operator == ast.KindKeyOfKeyword {
			if targetT, okT := c.lowerTypeNode(f, tp.Constraint.AsTypeOperatorNode().Type, depth+1); okT {
				if targetT == c.tNever {
					return c.tNever, true
				}
				if mt.NameType == nil && int(targetT) < len(c.arena.kinds) && c.arena.kinds[targetT] == tkTypeParam &&
					c.arena.dataB[targetT] != invalidIRID && int(c.arena.dataB[targetT]) < len(c.arena.kinds) &&
					(c.arena.kinds[c.arena.dataB[targetT]] == tkArray || c.arena.kinds[c.arena.dataB[targetT]] == tkTuple) {
					base := c.arena.dataB[targetT]
					if c.arena.kinds[base] == tkTuple && mt.Type.Kind == ast.KindIndexedAccessType && mt.QuestionToken == nil {
						ia := mt.Type.AsIndexedAccessTypeNode()
						if ia.IndexType.Kind == ast.KindTypeReference && ast.IsIdentifier(ia.IndexType.AsTypeReferenceNode().TypeName) && ia.IndexType.AsTypeReferenceNode().TypeName.Text() == mt.TypeParameter.Name().Text() {
							if src, ok := c.lowerTypeNode(f, ia.ObjectType, depth+1); ok && src == targetT {
								flags := c.arena.flags[base]
								if mt.ReadonlyToken != nil {
									if mt.ReadonlyToken.Kind == ast.KindMinusToken {
										flags &^= flagReadonly
									} else {
										flags |= flagReadonly
									}
								}
								return c.arena.addNode(tkTuple, flags, c.arena.masks[base], c.arena.dataA[base], c.arena.dataB[base]), true
							}
						}
					}
					prevEnv := c.typeParamEnv
					newEnv := make(map[string]uint32, len(prevEnv)+1)
					for k, v := range prevEnv {
						newEnv[k] = v
					}
					kName := mt.TypeParameter.Name().Text()
					newEnv[kName] = c.tNumber
					c.typeParamEnv = newEnv
					valT, okV := c.lowerTypeNode(f, mt.Type, depth+1)
					c.typeParamEnv = prevEnv
					if okV {
						fl := uint8(0)
						if mt.ReadonlyToken != nil && mt.ReadonlyToken.Kind != ast.KindMinusToken {
							fl |= flagReadonly
						}
						return c.arena.addNode(tkArray, fl, 0, valT, 0), true
					}
				}
			}
		}
		keyDomain, ok := c.lowerTypeNode(f, tp.Constraint, depth+1)
		if !ok {
			return 0, false
		}
		prevEnv := c.typeParamEnv
		newEnv := c.copyTypeEnv()
		defer func() { c.envPool = append(c.envPool, newEnv) }()
		kName := mt.TypeParameter.Name().Text()
		c.typeParamEnv = newEnv
		// Fast-path identity homomorphic mapped type `{ [k in keyof T]: T[k] }` (e.g. `Flatten<T>`, `Prettify<T>`):
		// when T is a record or intersection of records (possibly including `Record<string, unknown>`),
		// flatten all concrete properties + index signatures into a single tkRecord so concrete keys are not lost.
		if mt.NameType == nil && mt.QuestionToken == nil && mt.ReadonlyToken == nil &&
			tp.Constraint.Kind == ast.KindTypeOperator && tp.Constraint.AsTypeOperatorNode().Operator == ast.KindKeyOfKeyword &&
			mt.Type.Kind == ast.KindIndexedAccessType {
			iat := mt.Type.AsIndexedAccessTypeNode()
			srcTypeNode := tp.Constraint.AsTypeOperatorNode().Type
			if iat.IndexType != nil && iat.IndexType.Kind == ast.KindTypeReference &&
				ast.IsIdentifier(iat.IndexType.AsTypeReferenceNode().TypeName) &&
				iat.IndexType.AsTypeReferenceNode().TypeName.Text() == kName &&
				srcTypeNode != nil && iat.ObjectType != nil &&
				srcTypeNode.Kind == ast.KindTypeReference && iat.ObjectType.Kind == ast.KindTypeReference &&
				ast.IsIdentifier(srcTypeNode.AsTypeReferenceNode().TypeName) &&
				ast.IsIdentifier(iat.ObjectType.AsTypeReferenceNode().TypeName) &&
				srcTypeNode.AsTypeReferenceNode().TypeName.Text() == iat.ObjectType.AsTypeReferenceNode().TypeName.Text() &&
				srcTypeNode.AsTypeReferenceNode().TypeArguments == nil &&
				iat.ObjectType.AsTypeReferenceNode().TypeArguments == nil {
				if homSrcT, okH := c.lowerTypeNode(f, srcTypeNode, depth+1); okH {
					// 修飾子やキーを変更しない恒等写像では型変数をそのまま残す。
					if c.arena.kinds[homSrcT] == tkTypeParam && srcTypeNode.AsTypeReferenceNode().TypeName.Text() != kName {
						c.typeParamEnv = prevEnv
						return homSrcT, true
					}
					var pKeys, pTIDs []uint32
					var pFlags []uint8
					seenK := map[uint32]int{}
					allRec := true
					var collectFlat func(t uint32, d int)
					collectFlat = func(t uint32, d int) {
						if !allRec || d > 8 || int(t) >= len(c.arena.kinds) {
							allRec = false
							return
						}
						switch c.arena.kinds[t] {
						case tkNominal:
							if c.arena.dataB[t] != invalidIRID {
								collectFlat(c.arena.dataB[t], d+1)
							} else {
								allRec = false
							}
						case tkIntersection:
							ist, icnt := c.arena.dataA[t], c.arena.dataB[t]
							for ii := uint32(0); ii < icnt && allRec; ii++ {
								collectFlat(c.arena.elems[ist+ii], d+1)
							}
						case tkRecord:
							rst, rcnt := c.arena.dataA[t], c.arena.dataB[t]
							for ri := uint32(0); ri < rcnt; ri++ {
								pk := c.arena.propKeys[rst+ri]
								pt := c.arena.propTypes[rst+ri]
								pf := c.arena.propFlags[rst+ri]
								if idx, exists := seenK[pk]; exists {
									if pTIDs[idx] == c.tUnknown || pTIDs[idx] == c.tAny ||
										(pFlags[idx]&flagOptional != 0 && pf&flagOptional == 0 && c.arena.isSubtype(pt, pTIDs[idx], 32)) {
										pTIDs[idx] = pt
										pFlags[idx] = pf
									}
								} else {
									seenK[pk] = len(pKeys)
									pKeys = append(pKeys, pk)
									pTIDs = append(pTIDs, pt)
									pFlags = append(pFlags, pf)
								}
							}
						default:
							allRec = false
						}
					}
					collectFlat(homSrcT, 0)
					if allRec && len(pKeys) > 0 {
						c.typeParamEnv = prevEnv
						return c.addRecordKeys(pKeys, pTIDs, pFlags), true
					}
				}
			}
		}
		defer func() {
			if prevEnv != nil {
				for k, v := range newEnv {
					if k != kName {
						if _, existed := prevEnv[k]; !existed {
							prevEnv[k] = v
						}
					}
				}
			}
			c.typeParamEnv = prevEnv
		}()
		// Homomorphic mapped type over a concrete tuple: `{ [K in keyof T]: Expr }` -> tuple of mapped elements!
		if mt.NameType == nil && tp.Constraint.Kind == ast.KindTypeOperator && tp.Constraint.AsTypeOperatorNode().Operator == ast.KindKeyOfKeyword {
			if targetT, okT := c.lowerTypeNode(f, tp.Constraint.AsTypeOperatorNode().Type, depth+1); okT && int(targetT) < len(c.arena.kinds) && c.arena.kinds[targetT] == tkTuple {
				tcnt := c.arena.dataB[targetT]
				if tcnt <= 32 {
					elemTIDs := make([]uint32, 0, tcnt)
					allOK := true
					for ti := uint32(0); ti < tcnt; ti++ {
						newEnv[kName] = c.addNumberLiteral(strconv.Itoa(int(ti)))
						vt, okV := c.lowerTypeNode(f, mt.Type, depth+1)
						if !okV {
							allOK = false
							break
						}
						elemTIDs = append(elemTIDs, vt)
					}
					if allOK {
						fl := c.arena.flags[targetT]
						if mt.ReadonlyToken != nil && mt.ReadonlyToken.Kind == ast.KindReadonlyKeyword {
							fl |= flagReadonly
						}
						if mt.QuestionToken != nil && mt.QuestionToken.Kind == ast.KindQuestionToken {
							fl |= flagOptional
						}
						st := uint32(len(c.arena.elems))
						c.arena.elems = append(c.arena.elems, elemTIDs...)
						return c.arena.addNode(tkTuple, fl, c.arena.masks[targetT], st, tcnt), true
					}
				}
			}
		}
		if mt.NameType == nil && keyDomain == c.tNever {
			// キーが存在しなくても値型内の参照は解決する。
			newEnv[kName] = c.tNever
			if _, valid := c.lowerTypeNode(f, mt.Type, depth+1); !valid {
				return 0, false
			}
			return c.addRecordKeys(nil, nil, nil), true
		}
		// as句が有限個の文字列に確定した場合は変換後のキーを使い、重複した値型を合併する。
		if mt.NameType != nil && mt.QuestionToken == nil && mt.ReadonlyToken == nil && tp.Constraint.Kind != ast.KindTypeOperator {
			keys := []uint32{keyDomain}
			if c.arena.kinds[keyDomain] == tkUnion {
				keys = c.arena.elems[c.arena.dataA[keyDomain] : c.arena.dataA[keyDomain]+c.arena.dataB[keyDomain]]
			}
			if len(keys) > 0 && len(keys) <= 128 && !slices.ContainsFunc(keys, func(v uint32) bool {
				return c.arena.kinds[v] != tkFunction && (c.arena.kinds[v] != tkLiteral || c.arena.masks[v] != irMaskString)
			}) {
				var out, values []uint32
				for _, k := range keys {
					newEnv[kName] = k
					name, ok := c.lowerTypeNode(f, mt.NameType, depth+1)
					if !ok {
						return 0, false
					}
					if c.arena.kinds[name] != tkLiteral || c.arena.masks[name] != irMaskString {
						out = nil
						break
					}
					v, ok := c.lowerTypeNode(f, mt.Type, depth+1)
					if !ok {
						return 0, false
					}
					id := c.arena.dataA[name]
					if i := slices.Index(out, id); i >= 0 {
						values[i] = c.addUnion(values[i], v)
					} else {
						out = append(out, id)
						values = append(values, v)
					}
				}
				if len(out) > 0 {
					return c.addRecordKeys(out, values, make([]uint8, len(out))), true
				}
			}
		}
		// 単一の文字列リテラルも有限キーとして展開する。
		if mt.NameType == nil {
			if c.arena.kinds[keyDomain] == tkLiteral && c.arena.masks[keyDomain] == irMaskString {
				newEnv[kName] = keyDomain
				vt, ok := c.lowerTypeNode(f, mt.Type, depth+1)
				if !ok {
					return 0, false
				}
				key := c.arena.dataA[keyDomain]
				var flags uint8
				if tp.Constraint.Kind == ast.KindTypeOperator && tp.Constraint.AsTypeOperatorNode().Operator == ast.KindKeyOfKeyword {
					if src, ok := c.lowerTypeNode(f, tp.Constraint.AsTypeOperatorNode().Type, depth+1); ok {
						_, flags, _ = c.arena.lookupProp(src, key, 16)
					}
				}
				if mt.QuestionToken != nil {
					if mt.QuestionToken.Kind == ast.KindMinusToken {
						if flags&flagOptional != 0 && !c.program.Options().ExactOptionalPropertyTypes.IsTrue() {
							vt = c.stripNullish(vt, irMaskUndefined)
						}
						flags &^= flagOptional
					} else {
						flags |= flagOptional
					}
				}
				if mt.ReadonlyToken != nil {
					if mt.ReadonlyToken.Kind == ast.KindMinusToken {
						flags &^= flagReadonly
					} else {
						flags |= flagReadonly
					}
				}
				return c.addRecordKeys([]uint32{key}, []uint32{vt}, []uint8{flags}), true
			}
		}
		// If keyDomain is a finite union of string literals, materialize each concrete key!
		if int(keyDomain) < len(c.arena.kinds) && c.arena.kinds[keyDomain] == tkUnion {
			st, cnt := c.arena.dataA[keyDomain], c.arena.dataB[keyDomain]
			allStrLit := cnt > 0 && cnt <= 128
			for i := uint32(0); i < cnt && allStrLit; i++ {
				m := c.arena.elems[st+i]
				if int(m) >= len(c.arena.kinds) || c.arena.kinds[m] != tkLiteral || c.arena.masks[m] != irMaskString {
					allStrLit = false
				}
			}
			if allStrLit {
				pKeys := make([]uint32, 0, cnt)
				pTIDs := make([]uint32, 0, cnt)
				pFlags := make([]uint8, 0, cnt)
				var homSrcT uint32 = invalidIRID
				if tp.Constraint.Kind == ast.KindTypeOperator && tp.Constraint.AsTypeOperatorNode().Operator == ast.KindKeyOfKeyword {
					if ht, okH := c.lowerTypeNode(f, tp.Constraint.AsTypeOperatorNode().Type, depth+1); okH {
						homSrcT = ht
					}
				}
				var fl uint8
				if mt.QuestionToken != nil && mt.QuestionToken.Kind == ast.KindQuestionToken {
					fl |= flagOptional
				}
				if mt.ReadonlyToken != nil && mt.ReadonlyToken.Kind == ast.KindReadonlyKeyword {
					fl |= flagReadonly
				}
				for i := uint32(0); i < cnt; i++ {
					litID := c.arena.elems[st+i]
					newEnv[kName] = litID
					if mt.NameType != nil {
						if _, ok := c.lowerTypeNode(f, mt.NameType, depth+1); !ok {
							return 0, false
						}
					}
					vt, ok := c.lowerTypeNode(f, mt.Type, depth+1)
					if !ok {
						return 0, false
					}
					kid := c.arena.dataA[litID]
					kfl := fl
					if homSrcT != invalidIRID {
						if _, origFl, okOrig := c.arena.lookupProp(homSrcT, kid, 16); okOrig {
							if mt.QuestionToken == nil {
								kfl |= origFl & flagOptional
							} else if mt.QuestionToken.Kind == ast.KindMinusToken && mt.NameType == nil && origFl&flagOptional != 0 && !c.program.Options().ExactOptionalPropertyTypes.IsTrue() {
								vt = c.stripNullish(vt, irMaskUndefined)
							}
							if mt.ReadonlyToken == nil {
								kfl |= origFl & flagReadonly
							}
						}
					}
					pKeys = append(pKeys, kid)
					pTIDs = append(pTIDs, vt)
					pFlags = append(pFlags, kfl)
				}
				if len(pKeys) > 0 {
		callKey := c.internKey("__call")
		var callTIDs []uint32
		var restKeys, restTIDs []uint32
		var restFlags []uint8
		for i, k := range pKeys {
			if k == callKey {
				callTIDs = append(callTIDs, pTIDs[i])
			} else {
				restKeys = append(restKeys, k)
				restTIDs = append(restTIDs, pTIDs[i])
				restFlags = append(restFlags, pFlags[i])
			}
		}
		if len(callTIDs) > 0 {
			callT := c.addIntersection(callTIDs...)
			if len(restKeys) == 0 {
				return callT, true
			}
			return c.addIntersection(callT, c.addRecordKeys(restKeys, restTIDs, restFlags)), true
		}
	}
	return c.addRecordKeys(pKeys, pTIDs, pFlags), true
			}
		}
		// as句の入力にはオブジェクトも使えるため、変換後のキーを検証する。
		newEnv[kName] = c.internTypeParam(c.internKey("mp:"+kName), keyDomain)
		outputDomain := keyDomain
		if mt.NameType != nil {
			outputDomain, ok = c.lowerTypeNode(f, mt.NameType, depth+1)
			if !ok {
				return 0, false
			}
		}
		if !c.arena.isSubtype(outputDomain, c.addUnion(c.tString, c.tNumber, c.tSymbol), 32) {
			return 0, false
		}
		vt, ok := c.lowerTypeNode(f, mt.Type, depth+1)
		if !ok {
			return 0, false
		}
		var mappedKeyOfTarget uint32 = invalidIRID
		if mt.NameType == nil && tp.Constraint.Kind == ast.KindTypeOperator && tp.Constraint.AsTypeOperatorNode().Operator == ast.KindKeyOfKeyword {
			if targetT, okT := c.lowerTypeNode(f, tp.Constraint.AsTypeOperatorNode().Type, depth+1); okT && int(targetT) < len(c.arena.kinds) {
				// 文字列インデックスに吸収された明示プロパティは、個別のキーでも値型を評価する。
				if c.arena.kinds[targetT] == tkRecord && mt.QuestionToken == nil && mt.ReadonlyToken == nil {
					start, count := c.arena.dataA[targetT], c.arena.dataB[targetT]
					keys := c.arena.propKeys[start : start+count]
					if count > 1 && slices.Contains(keys, keyIndexString) {
						values := make([]uint32, count)
						for i, key := range keys {
							if key == keyIndexString {
								values[i] = vt
								continue
							}
							name, found := c.keyNames[key]
							if !found {
								return 0, false
							}
							newEnv[kName] = c.addStringLiteral(name)
							value, ok := c.lowerTypeNode(f, mt.Type, depth+1)
							if !ok {
								return 0, false
							}
							values[i] = value
						}
						return c.addRecordKeys(keys, values, c.arena.propFlags[start:start+count]), true
					}
				}
				if c.arena.kinds[targetT] == tkTypeParam {
					mappedKeyOfTarget = targetT
				}
				eff := targetT
				if c.arena.kinds[eff] == tkTypeParam && c.arena.dataB[eff] != invalidIRID {
					eff = c.arena.dataB[eff]
				}
				if int(eff) < len(c.arena.kinds) && (c.arena.kinds[eff] == tkArray || c.arena.kinds[eff] == tkTuple) {
					return c.arena.addNode(tkArray, 0, 0, vt, 0), true
				}
				if int(eff) < len(c.arena.kinds) && c.arena.kinds[eff] == tkUnion {
					ust, ucnt := c.arena.dataA[eff], c.arena.dataB[eff]
					allArrOrTup := ucnt > 0
					for ui := uint32(0); ui < ucnt; ui++ {
						mk := c.arena.kinds[c.arena.elems[ust+ui]]
						if mk != tkArray && mk != tkTuple {
							allArrOrTup = false
							break
						}
					}
					if allArrOrTup {
						return c.arena.addNode(tkArray, 0, 0, vt, 0), true
					}
				}
			}
		}
		recT := c.addRecordKeys([]uint32{keyIndexString}, []uint32{vt}, []uint8{0})
		if mt.NameType == nil {
			if c.mappedDomains == nil {
				c.mappedDomains = make(map[uint32]uint32)
			}
			c.mappedDomains[recT] = keyDomain
		}
		if mappedKeyOfTarget != invalidIRID {
			c.mappedKeyOf[recT] = mappedKeyOfTarget
		}
		return recT, true
	case ast.KindTemplateLiteralType:
		tlt := n.AsTemplateLiteralTypeNode()
		for _, span := range tlt.TemplateSpans.Nodes {
			st := span.AsTemplateLiteralTypeSpan().Type
			if st != nil && st.Kind == ast.KindInferType && st.AsInferTypeNode().TypeParameter.AsTypeParameterDeclaration().Constraint == nil {
				it := st.AsInferTypeNode()
				symID := c.internKey("infer:" + it.TypeParameter.Name().Text())
				tid := c.arena.addNode(tkTypeParam, flagOptional, 0, symID, c.tString)
				if c.typeParamEnv != nil {
					c.typeParamEnv[it.TypeParameter.Name().Text()] = tid
				}
				continue
			}
			spanT, ok := c.lowerTypeNode(f, st, depth+1)
			if !ok {
				return 0, false
			}
			tmplAllowed := c.addUnion(c.tString, c.tNumber, c.tBigInt, c.tBoolean, c.tNull, c.tUndefined)
			if !c.arena.isSubtype(spanT, tmplAllowed, 32) {
				return 0, false
			}
		}
		return c.tString, true
	case ast.KindIndexedAccessType:
		if len(c.condCheckNarrows) > 0 && f != nil {
			if nt, okN := c.condCheckNarrows[strings.TrimSpace(f.Text()[n.Pos():n.End()])]; okN {
				return nt, true
			}
		}
		ia := n.AsIndexedAccessTypeNode()
		obj := ia.ObjectType
		for obj.Kind == ast.KindParenthesizedType {
			obj = obj.AsParenthesizedTypeNode().Type
		}
		if obj.Kind == ast.KindMappedType {
			if value, ok := c.lowerMappedIndex(f, obj, ia.IndexType, depth); ok {
				return value, true
			}
		}
		if table := c.jsxIndexForType(f, ia.ObjectType); table != nil {
			idx, ok := c.lowerTypeNode(f, ia.IndexType, depth+1)
			if ok && c.arena.kinds[idx] == tkLiteral && c.arena.masks[idx] == irMaskString {
				m := table.members[c.keyNames[c.arena.dataA[idx]]]
				if m == nil {
					return 0, false
				}
				return c.lowerTypeNode(ast.GetSourceFileOfNode(m), m.Type(), depth+1)
			}
		}
		objT, ok1 := c.lowerTypeNode(f, ia.ObjectType, depth+1)
		idxT, ok2 := c.lowerTypeNode(f, ia.IndexType, depth+1)
		if !ok1 || !ok2 {
			if !ok1 && ia.ObjectType.Kind == ast.KindMappedType && !c.indexLimitReached {
				c.noteIndexFailure(f, n)
			}
			return 0, false
		}
		if len(c.condCheckNarrows) != 0 && ia.IndexType.Kind == ast.KindTemplateLiteralType {
			if bound, ok := c.condCheckNarrows[c.templateKey(f, ia.IndexType, c.typeParamEnv)]; ok {
				if el, valid := c.constrainedIndex(objT, bound, 0); valid {
					return el, true
				}
			}
		}
		if idxT == c.tNever || objT == c.tNever {
			return c.tNever, true
		}
		// Array/Tuple['length'] -> number
		baseObj := objT
		if int(baseObj) < len(c.arena.kinds) && c.arena.kinds[baseObj] == tkTypeParam && c.arena.dataB[baseObj] != invalidIRID {
			baseObj = c.arena.dataB[baseObj]
		}
		if int(baseObj) < len(c.arena.kinds) && c.arena.kinds[baseObj] == tkNominal && c.arena.dataB[baseObj] == invalidIRID && len(c.resolving) > 0 && idxT == c.tNumber {
			return c.tAny, true
		}
		if int(idxT) < len(c.arena.kinds) && c.arena.kinds[idxT] == tkLiteral && c.arena.masks[idxT] == irMaskString && c.arena.dataA[idxT] == c.internKey("length") {
			if int(baseObj) < len(c.arena.kinds) && (c.arena.kinds[baseObj] == tkArray || c.arena.kinds[baseObj] == tkTuple) {
				return c.tNumber, true
			}
		}
		// Tuple[number] -> union of tuple elements; Tuple[N] -> Nth tuple element
		if int(baseObj) < len(c.arena.kinds) && c.arena.kinds[baseObj] == tkTuple {
			st, cnt := c.arena.dataA[baseObj], c.arena.dataB[baseObj]
			if int(idxT) < len(c.arena.kinds) && c.arena.kinds[idxT] == tkLiteral && c.arena.masks[idxT] == irMaskNumber {
				if idx := c.arena.dataA[idxT]; idx < cnt {
					return c.arena.elems[st+idx], true
				}
			}
			if idxT == c.tNumber || c.arena.isSubtype(idxT, c.tNumber, 32) {
				if cnt == 0 {
					return c.tNever, true
				}
				return c.addUnion(c.arena.elems[st : st+cnt]...), true
			}
		}
		// Unwrap symbolic `keyof T` nominal when indexing a concrete record/array/tuple
		effIdx := idxT
		if int(effIdx) < len(c.arena.kinds) && c.arena.kinds[effIdx] == tkNominal && c.arena.dataA[effIdx] == c.nominals["keyof"] {
			if c.hasKeyOf(effIdx, objT) {
				if int(objT) < len(c.arena.kinds) && c.arena.kinds[objT] == tkTypeParam && c.arena.dataB[objT] != invalidIRID {
					if v, okV := c.collectIndexedValues(c.arena.dataB[objT], 0); okV {
						return v, true
					}
				}
				return c.tUnknown, true
			}
			effIdx = c.arena.dataB[effIdx]
		}
		el, pf, ok := c.checkIndexDist(baseObj, effIdx, 0)
		if !ok && c.arena.kinds[baseObj] == tkRecord && c.arena.kinds[effIdx] == tkUnion {
			if t, valid := c.constrainedIndex(baseObj, effIdx, 0); valid {
				return t, true
			}
		}
		if !ok && c.arena.kinds[effIdx] == tkIntersection {
			for _, m := range c.arena.elems[c.arena.dataA[effIdx] : c.arena.dataA[effIdx]+c.arena.dataB[effIdx]] {
				if c.arena.kinds[m] == tkLiteral && c.arena.isSubtype(m, effIdx, 32) {
					el, pf, ok = c.checkIndexDist(baseObj, m, 0)
					break
				}
			}
		}
		if !ok && int(effIdx) < len(c.arena.kinds) && c.arena.kinds[effIdx] == tkLiteral && c.arena.masks[effIdx] == irMaskString {
			el, pf, ok = c.arena.lookupProp(baseObj, c.arena.dataA[effIdx], 32)
			if !ok && int(baseObj) < len(c.arena.kinds) && c.arena.kinds[baseObj] == tkNominal && c.arena.dataB[baseObj] == invalidIRID {
				targetKey := c.keyNames[c.arena.dataA[effIdx]]
				for rDecl, rPH := range c.resolving {
					if rPH == baseObj && rDecl.Kind == ast.KindInterfaceDeclaration {
						rFile := ast.GetSourceFileOfNode(rDecl)
						for _, rm := range rDecl.Members() {
							if rm.Kind == ast.KindPropertySignature {
								rps := rm.AsPropertySignatureDeclaration()
								if rps.Name() != nil && rps.Name().Text() == targetKey && rps.Type != nil {
									if rpt, okR := c.lowerTypeNode(rFile, rps.Type, depth+1); okR {
										el = rpt
										if rps.QuestionToken() != nil {
											pf = flagOptional
										}
										ok = true
									}
									break
								}
							}
						}
						break
					}
				}
			}
			if !ok && ia.ObjectType != nil && ia.ObjectType.Kind == ast.KindTypeReference &&
				ast.IsIdentifier(ia.ObjectType.AsTypeReferenceNode().TypeName) {
				if conTID, okCon := c.typeParamConstraints[ia.ObjectType.AsTypeReferenceNode().TypeName.Text()]; okCon {
					if _, cpf, okC := c.arena.lookupProp(conTID, c.arena.dataA[effIdx], 32); okC && cpf&flagOptional != 0 {
						el, pf, ok = c.tUndefined, 0, true
					}
				}
			}
		}
		if !ok && idxT == c.tSymbol && ia.IndexType != nil {
			var symName string
			if ia.IndexType.Kind == ast.KindTypeQuery {
				en := ia.IndexType.AsTypeQueryNode().ExprName
				if ast.IsIdentifier(en) {
					symName = en.Text()
				} else if en != nil && en.Kind == ast.KindQualifiedName && ast.IsIdentifier(en.AsQualifiedName().Right) {
					symName = en.AsQualifiedName().Right.Text()
				}
			} else if ia.IndexType.Kind == ast.KindTypeReference {
				tn := ia.IndexType.AsTypeReferenceNode().TypeName
				if ast.IsIdentifier(tn) {
					symName = tn.Text()
				} else if tn != nil && tn.Kind == ast.KindQualifiedName && ast.IsIdentifier(tn.AsQualifiedName().Right) {
					symName = tn.AsQualifiedName().Right.Text()
				}
			}
			if symName != "" {
				el, pf, ok = c.arena.lookupProp(objT, c.internKey("sym:"+symName), 32)
			}
		}
		if ok {
			if int(el) < len(c.arena.kinds) && c.arena.kinds[el] == tkFunction {
				st, cnt := c.arena.dataA[el], c.arena.dataB[el]
				ret := c.arena.elems[st+cnt]
				if (c.tThisParam != 0 && ret == c.tThisParam) ||
					(int(ret) < len(c.arena.kinds) && c.arena.kinds[ret] == tkTypeParam && int(c.arena.dataA[ret]) < len(c.keyNames) && c.keyNames[c.arena.dataA[ret]] == "this") {
					params := make([]uint32, cnt)
					copy(params, c.arena.elems[st:st+cnt])
					oldFl := c.arena.flags[el]
					el = c.addFuncType(params, c.arena.masks[el], objT, oldFl&flagRest != 0)
					c.arena.addFlags(el, oldFl&(flagMethod|flagAnyFunc))
				}
			}
			if pf&flagOptional != 0 {
				el = c.addUnion(el, c.tUndefined)
			}
			if int(objT) < len(c.arena.kinds) && c.arena.kinds[objT] == tkTypeParam &&
				int(idxT) < len(c.arena.kinds) && c.arena.kinds[idxT] == tkLiteral && c.arena.masks[idxT] == irMaskString &&
				int(el) < len(c.arena.kinds) && c.arena.kinds[el] == tkRecord &&
				c.arena.dataB[el] == 1 && c.arena.propKeys[c.arena.dataA[el]] == keyIndexString {
				return c.internTypeParam(c.internKey("idx:"+strconv.FormatUint(uint64(objT), 10)+":"+strconv.FormatUint(uint64(c.arena.dataA[idxT]), 10)), el), true
			}
			if int(el) < len(c.arena.kinds) && c.arena.kinds[el] == tkNominal {
				for rDecl, rPH := range c.resolving {
					if rPH == el {
						if dDepth, isDirect := c.directAlias[rDecl]; isDirect && c.guardedDepth == dDepth {
							return 0, false
						}
					}
				}
			}
			return el, true
		}
		// Symbolic generic index access `T[K]` when K is a type param, or `T[keyof T]` when T is a type param
		// (never for concrete invalid keys like T['absent']!)
		if int(idxT) < len(c.arena.kinds) && c.arena.kinds[idxT] == tkTypeParam {
			idxCon := c.arena.dataB[idxT]
			if int(baseObj) < len(c.arena.kinds) && c.arena.kinds[baseObj] == tkRecord &&
				idxCon != invalidIRID && int(idxCon) < len(c.arena.kinds) &&
				(c.arena.kinds[idxCon] == tkUnion || c.arena.kinds[idxCon] == tkLiteral ||
					(c.arena.kinds[idxCon] == tkNominal && c.nominals["keyof:$"] != 0 && c.arena.dataA[idxCon] == c.nominals["keyof:$"])) {
				el2, pf2, ok2 := c.checkIndexDist(baseObj, idxCon, 0)
				if !ok2 {
					return c.constrainedIndex(baseObj, idxCon, 0)
				}
				if pf2&flagOptional != 0 {
					el2 = c.addUnion(el2, c.tUndefined)
				}
				return el2, true
			}
			if strings.HasPrefix(c.keyNames[c.arena.dataA[idxT]], "mp:") {
				objCon := baseObj
				if int(objT) < len(c.arena.kinds) && c.arena.kinds[objT] == tkTypeParam {
					objCon = c.arena.dataB[objT]
				}
				if (c.hasKeyOf(idxCon, objT) || (baseObj != objT && c.hasKeyOf(idxCon, baseObj)) || idxCon == c.tNumber || idxCon == c.tString || idxCon == c.tUnknown || idxCon == invalidIRID) && objCon != invalidIRID && int(objCon) < len(c.arena.kinds) {
					var elemTypes []uint32
					var collectElems func(tid uint32, d int) bool
					collectElems = func(tid uint32, d int) bool {
						if d > 4 || int(tid) >= len(c.arena.kinds) {
							return false
						}
						switch c.arena.kinds[tid] {
						case tkRecord:
							if c.arena.dataB[tid] == 1 && c.arena.propKeys[c.arena.dataA[tid]] == keyIndexString && (idxCon == c.tString || c.hasKeyOf(idxCon, objT)) {
								elemTypes = append(elemTypes, c.arena.propTypes[c.arena.dataA[tid]])
								return true
							}
						case tkArray:
							elemTypes = append(elemTypes, c.arena.dataA[tid])
							return true
						case tkTuple:
							tst, tcnt := c.arena.dataA[tid], c.arena.dataB[tid]
							if tcnt > 0 {
								for ti := uint32(0); ti < tcnt; ti++ {
									elemTypes = append(elemTypes, c.arena.elems[tst+ti])
								}
								return true
							}
						case tkUnion:
							ust, ucnt := c.arena.dataA[tid], c.arena.dataB[tid]
							if ucnt == 0 {
								return false
							}
							for ui := uint32(0); ui < ucnt; ui++ {
								if !collectElems(c.arena.elems[ust+ui], d+1) {
									return false
								}
							}
							return true
						}
						return false
					}
					if collectElems(objCon, 0) && len(elemTypes) > 0 {
						return c.addUnion(elemTypes...), true
					}
				}
				if int(objT) < len(c.arena.kinds) && c.arena.kinds[objT] == tkTypeParam && !c.hasKeyOf(idxCon, objT) {
					if objCon == invalidIRID || int(objCon) >= len(c.arena.kinds) ||
						(c.arena.kinds[objCon] != tkRecord && c.arena.kinds[objCon] != tkArray && c.arena.kinds[objCon] != tkTuple && c.arena.kinds[objCon] != tkAny && objCon != c.tObject) {
						return 0, false
					}
				}
			}
			return c.tUnknown, true
		}
		if ia.IndexType != nil && ia.IndexType.Kind == ast.KindTypeOperator &&
			ia.IndexType.AsTypeOperatorNode().Operator == ast.KindKeyOfKeyword {
			if int(objT) < len(c.arena.kinds) && c.arena.kinds[objT] == tkTypeParam {
				if con := c.arena.dataB[objT]; con != invalidIRID && int(con) < len(c.arena.kinds) {
					var vals []uint32
					var collectVals func(tid uint32, d int) bool
					collectVals = func(tid uint32, d int) bool {
						if d > 4 || int(tid) >= len(c.arena.kinds) {
							return false
						}
						switch c.arena.kinds[tid] {
						case tkNominal:
							if c.arena.dataB[tid] != invalidIRID {
								return collectVals(c.arena.dataB[tid], d+1)
							}
						case tkRecord:
							st, cnt := c.arena.dataA[tid], c.arena.dataB[tid]
							if cnt == 0 {
								return false
							}
							for pi := uint32(0); pi < cnt; pi++ {
								pt := c.arena.propTypes[st+pi]
								if c.arena.propFlags[st+pi]&flagOptional != 0 {
									pt = c.addUnion(pt, c.tUndefined)
								}
								vals = append(vals, pt)
							}
							return true
						case tkUnion:
							ust, ucnt := c.arena.dataA[tid], c.arena.dataB[tid]
							if ucnt == 0 {
								return false
							}
							for ui := uint32(0); ui < ucnt; ui++ {
								if !collectVals(c.arena.elems[ust+ui], d+1) {
									return false
								}
							}
							return true
						}
						return false
					}
					if collectVals(con, 0) && len(vals) > 0 {
						return c.addUnion(vals...), true
					}
				}
				return c.tUnknown, true
			}
			if int(objT) < len(c.arena.kinds) && c.arena.kinds[objT] == tkRecord {
				st, cnt := c.arena.dataA[objT], c.arena.dataB[objT]
				if cnt > 0 {
					vals := make([]uint32, 0, cnt)
					for pi := uint32(0); pi < cnt; pi++ {
						pt := c.arena.propTypes[st+pi]
						if c.arena.propFlags[st+pi]&flagOptional != 0 {
							pt = c.addUnion(pt, c.tUndefined)
						}
						vals = append(vals, pt)
					}
					return c.addUnion(vals...), true
				}
			}
		}
		if int(idxT) < len(c.arena.kinds) && c.arena.kinds[idxT] == tkLiteral && c.arena.masks[idxT] == irMaskString {
			kid := c.arena.dataA[idxT]
			if baseObj == c.currentThisPH && c.currentThisTID != 0 && c.arena.kinds[objT] == tkTypeParam {
				if pt, ok := c.lookupProp(c.currentThisTID, c.keyNames[kid]); ok {
					return pt, true
				}
			}
			if pt, pf, okP := c.arena.lookupProp(objT, kid, 32); okP {
				if pf&flagOptional != 0 {
					pt = c.addUnion(pt, c.tUndefined)
				}
				return pt, true
			}
			if int(kid) < len(c.keyNames) {
				if pt, okP := c.lookupProp(objT, c.keyNames[kid]); okP {
					return pt, true
				}
			}
			// Break mutual-recursion cycles where `Alias["prop"]` indexes an actively-resolving nominal placeholder.
			if int(objT) < len(c.arena.kinds) && c.arena.kinds[objT] == tkNominal && c.arena.dataB[objT] == invalidIRID {
				c.cycleBreakGen++
				return c.addRecordKeys(nil, nil, nil), true
			}
		}
		// 型引数がanyでも、同じ対象のkeyof制約があるときはそのキーで値型を求める。
		if idxT == c.tAny {
			if bound, found := c.anyKeyConstraint(ia.IndexType, c.typeParamEnv); found && uint32(c.arena.masks[bound]) == objT {
				if el, valid := c.constrainedIndex(objT, bound, 0); valid {
					return el, true
				}
			}
		}
		c.noteIndexFailure(f, n)
		irTrace(f, "KindIndexedAccessType failed: obj=%d (k=%d, base=%d bk=%d) idx=%d (k=%d)", objT, c.arena.kinds[objT], baseObj, c.arena.kinds[baseObj], idxT, c.arena.kinds[idxT])
		return 0, false
	case ast.KindTupleType:
		c.guardedDepth++
		defer func() { c.guardedDepth-- }()
		elems := n.AsTupleTypeNode().Elements.Nodes
		var tupleBuf [24]uint32
		members := slices.Grow(tupleBuf[:0], len(elems))
		minReq := uint64(0)
		hasOpt := false
		hasRest := false
		allRestArrays := len(elems) > 0
		spreadUnionIdx := -1
		var spreadUnion uint32
		for _, el := range elems {
			et := el
			opt := false
			if el.Kind == ast.KindNamedTupleMember {
				ntm := el.AsNamedTupleMember()
				et = ntm.Type
				opt = ntm.QuestionToken != nil
				if ntm.DotDotDotToken != nil {
					rt, ok := c.lowerTypeNode(f, et, depth+1)
					if !ok {
						return 0, false
					}
					base := rt
					if int(base) < len(c.arena.kinds) && c.arena.kinds[base] == tkTypeParam && c.arena.dataB[base] != invalidIRID {
						base = c.arena.dataB[base]
					}
					if int(base) < len(c.arena.kinds) {
						bk := c.arena.kinds[base]
						if bk != tkArray && bk != tkTuple && bk != tkAny && bk != tkTypeParam && bk != tkUnion && bk != tkIntersection {
							return 0, false
						}
					}
					if int(base) < len(c.arena.kinds) && c.arena.kinds[base] == tkUnion && spreadUnionIdx < 0 {
						ust, ucnt := c.arena.dataA[base], c.arena.dataB[base]
						allTup := ucnt > 0
						for ui := uint32(0); ui < ucnt; ui++ {
							um := c.arena.elems[ust+ui]
							if int(um) >= len(c.arena.kinds) || c.arena.kinds[um] != tkTuple || c.arena.flags[um]&flagRest != 0 {
								allTup = false
								break
							}
						}
						if allTup {
							allRestArrays = false
							spreadUnionIdx = len(members)
							spreadUnion = base
							members = append(members, base)
							continue
						}
					}
					hasRest = true
					if int(base) < len(c.arena.kinds) && c.arena.kinds[base] == tkArray {
						members = append(members, c.arena.dataA[base])
					} else if int(base) < len(c.arena.kinds) && c.arena.kinds[base] == tkTuple {
						allRestArrays = false
						tst, tcnt := c.arena.dataA[base], c.arena.dataB[base]
						for ti := uint32(0); ti < tcnt; ti++ {
							members = append(members, c.arena.elems[tst+ti])
						}
					} else {
						allRestArrays = false
						members = append(members, rt)
					}
					continue
				}
			} else if el.Kind == ast.KindOptionalType {
				et = el.Type()
				opt = true
			} else if el.Kind == ast.KindRestType && el.Type() != nil && el.Type().Kind == ast.KindInferType {
				// `...infer tail` inside a tuple has implicit constraint `any[]` (assignable to both mutable & readonly array params)
				it := el.Type().AsInferTypeNode()
				tp := it.TypeParameter.AsTypeParameterDeclaration()
				constraintTID := c.arena.addNode(tkArray, 0, 0, c.tAny, 0)
				if tp.Constraint != nil {
					if ct, ok := c.lowerTypeNode(f, tp.Constraint, depth+1); ok {
						constraintTID = ct
					}
				}
				symID := c.internKey("infer:" + it.TypeParameter.Name().Text())
				tid := c.arena.addNode(tkTypeParam, 0, 0, symID, constraintTID)
				if c.typeParamEnv != nil {
					c.typeParamEnv[it.TypeParameter.Name().Text()] = tid
				}
				hasRest = true
				members = append(members, tid)
				continue
			} else if el.Kind == ast.KindRestType && el.Type() != nil {
				rt, ok := c.lowerTypeNode(f, el.Type(), depth+1)
				if !ok {
					return 0, false
				}
				base := rt
				if int(base) < len(c.arena.kinds) && c.arena.kinds[base] == tkTypeParam && c.arena.dataB[base] != invalidIRID {
					base = c.arena.dataB[base]
				}
				if int(base) < len(c.arena.kinds) && c.arena.kinds[base] == tkUnion && spreadUnionIdx < 0 {
					ust, ucnt := c.arena.dataA[base], c.arena.dataB[base]
					allTup := ucnt > 0
					for ui := uint32(0); ui < ucnt; ui++ {
						um := c.arena.elems[ust+ui]
						if int(um) >= len(c.arena.kinds) || c.arena.kinds[um] != tkTuple || c.arena.flags[um]&flagRest != 0 {
							allTup = false
							break
						}
					}
					if allTup {
						allRestArrays = false
						spreadUnionIdx = len(members)
						spreadUnion = base
						members = append(members, base)
						continue
					}
				}
				hasRest = true
				if int(base) < len(c.arena.kinds) && c.arena.kinds[base] == tkArray {
					members = append(members, c.arena.dataA[base])
				} else if int(base) < len(c.arena.kinds) && c.arena.kinds[base] == tkTuple {
					allRestArrays = false
					tst, tcnt := c.arena.dataA[base], c.arena.dataB[base]
					for ti := uint32(0); ti < tcnt; ti++ {
						members = append(members, c.arena.elems[tst+ti])
					}
				} else {
					allRestArrays = false
					members = append(members, rt)
				}
				continue
			}
			allRestArrays = false
			tid, ok := c.lowerTypeNode(f, et, depth+1)
			if !ok {
				return 0, false
			}
			if opt {
				tid = c.addUnion(tid, c.tUndefined)
				hasOpt = true
			} else if !hasOpt {
				minReq++
			}
			members = append(members, tid)
		}
		if spreadUnionIdx >= 0 && !hasRest {
			ust, ucnt := c.arena.dataA[spreadUnion], c.arena.dataB[spreadUnion]
			var variants []uint32
			for ui := uint32(0); ui < ucnt; ui++ {
				um := c.arena.elems[ust+ui]
				tst, tcnt := c.arena.dataA[um], c.arena.dataB[um]
				vElems := make([]uint32, 0, len(members)-1+int(tcnt))
				vElems = append(vElems, members[:spreadUnionIdx]...)
				for ti := uint32(0); ti < tcnt; ti++ {
					vElems = append(vElems, c.arena.elems[tst+ti])
				}
				vElems = append(vElems, members[spreadUnionIdx+1:]...)
				st := uint32(len(c.arena.elems))
				c.arena.elems = append(c.arena.elems, vElems...)
				variants = append(variants, c.arena.addNode(tkTuple, 0, uint64(len(vElems)), st, uint32(len(vElems))))
			}
			return c.addUnion(variants...), true
		}
		if allRestArrays && len(elems) >= 2 && len(members) > 0 {
			return c.arena.addNode(tkArray, 0, 0, c.addUnion(members...), 0), true
		}
		var tFlag uint8
		var tMask uint64
		if hasOpt {
			tFlag |= flagOptional
			tMask = minReq
		}
		if hasRest {
			tFlag |= flagRest
		}
		key := genericCacheKey{n: -102, a0: uint32(tFlag), a1: uint32(tMask)}
		if len(members) <= 4 {
			key.n -= len(members)
			ids := [...]*uint32{&key.a2, &key.a3, &key.a4, &key.a5}
			for i, member := range members {
				*ids[i] = member
			}
			if id, ok := c.genericCache[key]; ok {
				return id, true
			}
		}
		// 長い固定長タプルも要素IDの列が完全に一致する場合だけ共有する。
		var tupleKey [24 * 4]byte
		if tFlag == 0 && len(members) > 4 && len(members) <= 24 {
			for i, t := range members {
				binary.LittleEndian.PutUint32(tupleKey[i*4:], t)
			}
			if id, ok := c.fixedTuples[string(tupleKey[:len(members)*4])]; ok {
				return id, true
			}
		}
		start := uint32(len(c.arena.elems))
		c.arena.elems = append(c.arena.elems, members...)
		id := c.arena.addNode(tkTuple, tFlag, tMask, start, uint32(len(members)))
		if len(members) <= 4 {
			c.genericCache[key] = id
		} else if tFlag == 0 && len(members) <= 24 {
			if c.fixedTuples == nil {
				c.fixedTuples = make(map[string]uint32)
			}
			c.fixedTuples[string(tupleKey[:len(members)*4])] = id
		}
		return id, true
	case ast.KindFunctionType:
		c.guardedDepth++
		defer func() { c.guardedDepth-- }()
		sig, ok := c.lowerSignatureType(f, n, n.AsFunctionTypeNode().Type, depth+1)
		if ok && len(n.Parameters()) > 0 {
			first := n.Parameters()[0]
			if ast.IsIdentifier(first.Name()) && first.Name().Text() == "this" && first.Type() != nil {
				receiver, valid := c.lowerTypeNode(f, first.Type(), depth+1)
				if !valid {
					return 0, false
				}
				if c.jsxThis == nil {
					c.jsxThis = map[uint32]uint32{}
				}
				c.jsxThis[sig] = receiver
			}
		}
		return sig, ok
	case ast.KindConstructorType:
		return c.lowerSignatureType(f, n, n.AsConstructorTypeNode().Type, depth+1)
	case ast.KindTypeLiteral:
		if id, ok := c.typeCache[n]; ok && (len(n.Members()) == 0 || depth <= 156) {
			return id, true
		}
		if len(n.Members()) == 0 {
			id := c.addRecordKeys(nil, nil, nil)
			c.typeCache[n] = id
			return id, true
		}
		c.guardedDepth++
		defer func() { c.guardedDepth-- }()
		id, ok := c.lowerMembers(f, n.Members(), depth+1)
		if ok && n.Parent != nil && n.Parent.Kind == ast.KindConditionalType && n.Parent.AsConditionalTypeNode().ExtendsType == n && closedRecordLiteral(n, 2) {
			c.typeCache[n] = id
		}
		return id, ok
	case ast.KindTypeReference:
		if len(c.condCheckNarrows) > 0 && f != nil && len(n.TypeArguments()) > 0 {
			if nt, okN := c.condCheckNarrows[strings.TrimSpace(f.Text()[n.Pos():n.End()])]; okN {
				return nt, true
			}
		}
		ref := n.AsTypeReferenceNode()
		if ast.IsQualifiedName(ref.TypeName) {
			qn := ref.TypeName.AsQualifiedName()
			if ast.IsQualifiedName(qn.Left) && ast.IsIdentifier(qn.Right) {
				outer := qn.Left.AsQualifiedName()
				if ast.IsIdentifier(outer.Left) && ast.IsIdentifier(outer.Right) {
					root := outer.Left.Text()
					if ns := c.resolveNamespace(f, root); ns != nil {
						if exp := uniqueExport(ns, outer.Right.Text()); exp != nil && exp.Kind == ast.KindImportEqualsDeclaration && outer.Right.Text() == "JSX" && c.jsxAlias != nil {
							if d, df := c.jsxAliasMember(ns, exp, qn.Right.Text()); d != nil {
								return c.lowerNamespaceMemberType(f, df, d, n.TypeArguments(), depth+1)
							}
						}
						if exp := uniqueExport(ns, outer.Right.Text()); exp != nil && ast.IsNamespaceExport(exp) && ast.IsExportDeclaration(exp.Parent) {
							target := c.localTarget(ns, exp.Parent.AsExportDeclaration().ModuleSpecifier)
							if target != nil && uniqueExport(target, qn.Right.Text()) != nil {
								if f == c.file {
									c.importUsed[root] = true
								}
								return c.resolveDeclaredTypeIn(f, target, qn.Right.Text(), n.TypeArguments(), depth+1)
							}
						}
					}
				}
			}
			if !ast.IsIdentifier(qn.Left) || !ast.IsIdentifier(qn.Right) {
				return 0, false
			}
			if qn.Left.Text() == "Intl" {
				switch qn.Right.Text() {
				case "LocalesArgument":
					locItem := c.addUnion(c.tString, c.tObject)
					return c.addUnion(locItem, c.arena.addNode(tkArray, flagReadonly, 0, locItem, 0), c.tUndefined), true
				case "Locale":
					return c.tObject, true
				case "NumberFormatOptions":
					return c.addRecord(
						[]string{"localeMatcher", "style", "numberingSystem", "unit", "unitDisplay", "currency", "currencyDisplay", "currencySign", "useGrouping", "minimumIntegerDigits", "minimumFractionDigits", "maximumFractionDigits", "minimumSignificantDigits", "maximumSignificantDigits", "notation", "compactDisplay", "signDisplay", "roundingIncrement", "roundingMode", "roundingPriority", "trailingZeroDisplay"},
						[]uint32{
							c.addUnion(c.addStringLiteral("lookup"), c.addStringLiteral("best fit")),
							c.addUnion(c.addStringLiteral("decimal"), c.addStringLiteral("currency"), c.addStringLiteral("percent"), c.addStringLiteral("unit")),
							c.tString, c.tString,
							c.addUnion(c.addStringLiteral("short"), c.addStringLiteral("long"), c.addStringLiteral("narrow")),
							c.tString, c.tString, c.tString,
							c.addUnion(c.tBoolean, c.tString),
							c.tNumber, c.tNumber, c.tNumber, c.tNumber, c.tNumber,
							c.addUnion(c.addStringLiteral("standard"), c.addStringLiteral("scientific"), c.addStringLiteral("engineering"), c.addStringLiteral("compact")),
							c.addUnion(c.addStringLiteral("short"), c.addStringLiteral("long")),
							c.addUnion(c.addStringLiteral("auto"), c.addStringLiteral("never"), c.addStringLiteral("always"), c.addStringLiteral("exceptZero"), c.addStringLiteral("negative")),
							c.tNumber, c.tString, c.tString, c.tString,
						},
						[]uint8{flagOptional, flagOptional, flagOptional, flagOptional, flagOptional, flagOptional, flagOptional, flagOptional, flagOptional, flagOptional, flagOptional, flagOptional, flagOptional, flagOptional, flagOptional, flagOptional, flagOptional, flagOptional, flagOptional, flagOptional, flagOptional},
					), true
				case "SegmentData":
					return c.makeIntlSegmentData(), true
				case "Segments":
					return c.makeIntlSegments(), true
				case "Segmenter":
					return c.makeIntlSegmenter(), true
				}
			}
			if qn.Left.Text() == "globalThis" {
				if tid, ok := c.lowerBuiltinTypeRef(f, qn.Right.Text(), n.TypeArguments(), depth+1); ok {
					return tid, true
				}
				if aDecl, aFile := c.resolveAmbientDecl(qn.Right.Text()); aDecl != nil {
					return c.resolveDeclaredTypeIn(f, aFile, qn.Right.Text(), n.TypeArguments(), depth+1)
				}
				return 0, false
			}
			if mDecl, mFile := c.resolveLocalNamespaceMember(f, qn.Left.Text(), qn.Right.Text()); mDecl != nil {
				if res, ok := c.lowerNamespaceMemberType(f, mFile, mDecl, n.TypeArguments(), depth+1); ok {
					if f == c.file {
						c.importUsed[qn.Left.Text()] = true
					}
					return res, true
				}
			}
			// Enum member type reference (e.g. `ZodFirstPartyTypeKind.ZodTuple`).
			if len(n.TypeArguments()) == 0 {
				var enumDecl *ast.Node
				if ed, _ := c.resolveExportDecl(f, qn.Left.Text(), 0); ed != nil && ed.Kind == ast.KindEnumDeclaration {
					enumDecl = ed
				} else if f == c.file && c.imported[qn.Left.Text()] != nil && c.imported[qn.Left.Text()].Kind == ast.KindEnumDeclaration {
					enumDecl = c.imported[qn.Left.Text()]
					c.importUsed[qn.Left.Text()] = true
				} else if f != nil && f.Locals[qn.Left.Text()] != nil {
					for _, ld := range f.Locals[qn.Left.Text()].Declarations {
						if ld.Kind == ast.KindEnumDeclaration {
							enumDecl = ld
							break
						}
					}
					if enumDecl == nil {
						for _, ld := range f.Locals[qn.Left.Text()].Declarations {
							if ast.IsImportSpecifier(ld) && ld.Parent != nil && ld.Parent.Parent != nil && ld.Parent.Parent.Parent != nil && ast.IsImportDeclaration(ld.Parent.Parent.Parent) {
								imp := ld.Parent.Parent.Parent.AsImportDeclaration()
								if target := c.localTarget(f, imp.ModuleSpecifier); target != nil {
									if ed, _ := c.resolveExportDecl(target, originalName(ld), 0); ed != nil && ed.Kind == ast.KindEnumDeclaration {
										enumDecl = ed
										break
									}
								}
							}
						}
					}
				}
				if enumDecl != nil {
					if enumRec, okE := c.lowerEnumValueType(enumDecl); okE {
						if mt, okM := c.lookupProp(enumRec, qn.Right.Text()); okM {
							return mt, true
						}
					}
				}
			}
			nsFile := c.resolveNamespace(f, qn.Left.Text())
			if nsFile == nil {
				return 0, false
			}
			if f == c.file {
				c.importUsed[qn.Left.Text()] = true
			}
			return c.resolveDeclaredTypeIn(f, nsFile, qn.Right.Text(), n.TypeArguments(), depth+1)
		}
		if ast.IsIdentifier(ref.TypeName) {
			name := ref.TypeName.Text()
			if f == c.file && len(n.TypeArguments()) == 0 && c.localTypeAliases != nil {
				if ltTID, ok := c.localTypeAliases[name]; ok {
					return ltTID, true
				}
			}
			// Local declarations in `f` (e.g. `export type CryptoKey = ...` in `jose/src/types.d.ts`)
			// shadow ambient/builtin type names of the same identifier.
			if f != nil && !f.IsDeclarationFile || (f != nil && uniqueExport(f, name) != nil) {
				if (f.Locals[name] != nil && len(f.Locals[name].Declarations) > 0) || uniqueExport(f, name) != nil {
					if tid, ok := c.resolveDeclaredType(f, name, n.TypeArguments(), depth+1); ok {
						return tid, true
					}
					if f.Locals[name] != nil {
						for _, d := range f.Locals[name].Declarations {
							if d.Kind == ast.KindTypeAliasDeclaration || d.Kind == ast.KindInterfaceDeclaration || d.Kind == ast.KindClassDeclaration || d.Kind == ast.KindEnumDeclaration {
								return 0, false
							}
						}
					}
				}
			}
			if tid, ok := c.lowerBuiltinTypeRef(f, name, n.TypeArguments(), depth+1); ok {
				return tid, true
			}
			if tid, ok := c.resolveDeclaredType(f, name, n.TypeArguments(), depth+1); ok {
				return tid, true
			}
		}
	}
	irTrace(f, "lowerTypeNode failed kind=%v text=%q", n.Kind, strings.TrimSpace(f.Text()[n.Pos():n.End()]))
	return 0, false
}

func (c *irModuleChecker) lowerBuiltinTypeRef(f *ast.SourceFile, name string, typeArgs []*ast.Node, depth int) (uint32, bool) {
	if len(typeArgs) == 0 {
		if cached, ok := c.builtinTypeCache[name]; ok {
			return cached, true
		}
	}
	res, ok := c.lowerBuiltinTypeRefInner(f, name, typeArgs, depth)
	if ok && len(typeArgs) == 0 {
		c.builtinTypeCache[name] = res
	}
	return res, ok
}

func (c *irModuleChecker) lowerBuiltinTypeRefInner(f *ast.SourceFile, name string, typeArgs []*ast.Node, depth int) (uint32, bool) {
	switch name {
	case "Promise":
		if len(typeArgs) == 1 {
			arg, ok := c.lowerTypeNode(f, typeArgs[0], depth+1)
			if !ok {
				return 0, false
			}
			return c.internNominal("Promise", invalidIRID, arg), true
		}
	case "Array", "ReadonlyArray":
		if len(typeArgs) == 1 {
			c.guardedDepth++
			el, ok := c.lowerTypeNode(f, typeArgs[0], depth+1)
			c.guardedDepth--
			if !ok {
				return 0, false
			}
			var fl uint8
			if name == "ReadonlyArray" {
				fl = flagReadonly
			}
			return c.arena.addNode(tkArray, fl, 0, el, 0), true
		}
	case "Partial":
		if len(typeArgs) == 1 {
			arg, ok := c.lowerTypeNode(f, typeArgs[0], depth+1)
			if !ok {
				return 0, false
			}
			return c.makeRecordFlag(arg, flagOptional, true), true
		}
	case "Required":
		if len(typeArgs) == 1 {
			arg, ok := c.lowerTypeNode(f, typeArgs[0], depth+1)
			if !ok {
				return 0, false
			}
			return c.makeRecordFlag(arg, flagOptional, false), true
		}
	case "Readonly":
		if len(typeArgs) == 1 {
			arg, ok := c.lowerTypeNode(f, typeArgs[0], depth+1)
			if !ok {
				return 0, false
			}
			if int(arg) < len(c.arena.kinds) && c.arena.kinds[arg] == tkTypeParam && c.arena.dataB[arg] == invalidIRID {
				return c.addIntersection(arg, c.tObject), true
			}
			return c.makeRecordFlag(arg, flagReadonly, true), true
		}
	case "Omit", "Pick":
		if len(typeArgs) == 2 {
			arg, ok := c.lowerTypeNode(f, typeArgs[0], depth+1)
			if !ok {
				return 0, false
			}
			keyT, ok := c.lowerTypeNode(f, typeArgs[1], depth+1)
			if !ok {
				return 0, false
			}
			if name == "Omit" {
				propKeyT := c.addUnion(c.tString, c.tNumber, c.tSymbol)
				if !c.arena.isSubtype(keyT, propKeyT, 32) {
					return 0, false
				}
			}
			if name == "Pick" && keyT == c.tNever {
				return c.addRecordKeys(nil, nil, nil), true
			}
			keyIDs, ok := c.extractStringLiteralKeyIDs(keyT)
			if !ok {
				return arg, true
			}
			return c.filterRecordIDs(arg, keyIDs, name == "Pick"), true
		}
	case "Record":
		if len(typeArgs) == 2 {
			propKeyT := c.addUnion(c.tString, c.tNumber, c.tSymbol)
			var keyT uint32
			var ok1 bool
			if typeArgs[0].Kind == ast.KindInferType && typeArgs[0].AsInferTypeNode().TypeParameter.AsTypeParameterDeclaration().Constraint == nil {
				it := typeArgs[0].AsInferTypeNode()
				symID := c.internKey("infer:" + it.TypeParameter.Name().Text())
				keyT = c.arena.addNode(tkTypeParam, 0, 0, symID, propKeyT)
				if c.typeParamEnv != nil {
					c.typeParamEnv[it.TypeParameter.Name().Text()] = keyT
				}
				ok1 = true
			} else {
				keyT, ok1 = c.lowerTypeNode(f, typeArgs[0], depth+1)
			}
			valT, ok2 := c.lowerTypeNode(f, typeArgs[1], depth+1)
			if !ok1 || !ok2 {
				return 0, false
			}
			// Verify K extends PropertyKey (string | number | symbol) via verified PulsecTypeIR.isSubtype!
			if !c.arena.isSubtype(keyT, propKeyT, 32) {
				return 0, false
			}
			if keyT == c.tNever {
				return c.addRecordKeys(nil, nil, nil), true
			}
			if keyIDs, ok := c.extractStringLiteralKeyIDs(keyT); ok {
				pKeys := make([]uint32, 0, len(keyIDs))
				pTIDs := make([]uint32, 0, len(keyIDs))
				pFlags := make([]uint8, 0, len(keyIDs))
				for kid := range keyIDs {
					pKeys = append(pKeys, kid)
					pTIDs = append(pTIDs, valT)
					pFlags = append(pFlags, 0)
				}
				if len(pKeys) > 0 {
		callKey := c.internKey("__call")
		var callTIDs []uint32
		var restKeys, restTIDs []uint32
		var restFlags []uint8
		for i, k := range pKeys {
			if k == callKey {
				callTIDs = append(callTIDs, pTIDs[i])
			} else {
				restKeys = append(restKeys, k)
				restTIDs = append(restTIDs, pTIDs[i])
				restFlags = append(restFlags, pFlags[i])
			}
		}
		if len(callTIDs) > 0 {
			callT := c.addIntersection(callTIDs...)
			if len(restKeys) == 0 {
				return callT, true
			}
			return c.addIntersection(callT, c.addRecordKeys(restKeys, restTIDs, restFlags)), true
		}
	}
	return c.addRecordKeys(pKeys, pTIDs, pFlags), true
			}
			if keyT == c.tNumber {
				return c.addRecordKeys([]uint32{keyIndexNumber}, []uint32{valT}, []uint8{0}), true
			}
			// Record<string, V>は値型が同じなら制約にも同じ型IDを使う。
			if keyT == c.tString {
				key := genericCacheKey{n: -103, a0: valT}
				if id, ok := c.genericCache[key]; ok {
					return id, true
				}
				id := c.addRecordKeys([]uint32{keyIndexString}, []uint32{valT}, []uint8{0})
				c.genericCache[key] = id
				return id, true
			}
			rec := c.addRecordKeys([]uint32{keyIndexString}, []uint32{valT}, []uint8{0})
			if valT == c.tAny && c.arena.isSubtype(propKeyT, keyT, 32) {
				c.arena.addFlags(rec, flagMappedPropKeyAny)
			}
			return rec, true
		}
	case "ArrayLike":
		if len(typeArgs) == 1 {
			arg, ok := c.lowerTypeNode(f, typeArgs[0], depth+1)
			if !ok {
				return 0, false
			}
			roArr := c.arena.addNode(tkArray, flagReadonly, 0, arg, 0)
			objLike := c.addRecordKeys(
				[]uint32{c.internKey("length"), keyIndexNumber},
				[]uint32{c.tNumber, arg},
				[]uint8{flagReadonly, flagReadonly},
			)
			return c.addUnion(roArr, objLike), true
		}
	case "NonNullable":
		if len(typeArgs) == 1 {
			arg, ok := c.lowerTypeNode(f, typeArgs[0], depth+1)
			if !ok {
				return 0, false
			}
			return c.stripNullish(arg, irMaskNullish), true
		}
	case "Exclude", "Extract":
		if len(typeArgs) == 2 {
			a, ok1 := c.lowerTypeNode(f, typeArgs[0], depth+1)
			b, ok2 := c.lowerTypeNode(f, typeArgs[1], depth+1)
			if !ok1 || !ok2 {
				return 0, false
			}
			isExtract := name == "Extract"
			if isExtract && !(c.jsxAlias != nil && !c.containsTypeParam(a) && !c.containsTypeParam(b)) && a != c.tNever && a != c.tAny && a != c.tUnknown && int(a) < len(c.arena.kinds) &&
				(c.arena.kinds[a] == tkRecord || c.arena.kinds[a] == tkNominal || c.arena.kinds[a] == tkUnion) &&
				c.typeNodeRefsActiveTP(typeArgs[1], 0) {
				return c.internTypeParam(c.internKey("Extract:"+strconv.FormatUint(uint64(a), 10)+":"+strconv.FormatUint(uint64(b), 10)), a), true
			}
			if isExtract && c.arena.isSubtype(b, a, 32) {
				return b, true
			}
			if int(a) < len(c.arena.kinds) && c.arena.kinds[a] == tkUnion {
				st, cnt := c.arena.dataA[a], c.arena.dataB[a]
				var kept []uint32
				for i := uint32(0); i < cnt; i++ {
					m := c.arena.elems[st+i]
					if c.arena.isSubtype(m, b, 32) == isExtract {
						kept = append(kept, m)
					}
				}
				return c.addUnion(kept...), true
			}
			if c.arena.isSubtype(a, b, 32) == isExtract {
				return a, true
			}
			if isExtract && int(a) < len(c.arena.kinds) && (c.arena.kinds[a] == tkTypeParam || c.arena.kinds[a] == tkUnknown || c.arena.kinds[a] == tkAny) {
				return b, true
			}
			return c.tNever, true
		}
	case "Parameters":
		if len(typeArgs) == 1 {
			fnT, ok := c.lowerTypeNode(f, typeArgs[0], depth+1)
			if !ok || int(fnT) >= len(c.arena.kinds) {
				return 0, false
			}
			if c.arena.kinds[fnT] == tkIntersection && c.arena.dataB[fnT] > 0 {
				ist, icnt := c.arena.dataA[fnT], c.arena.dataB[fnT]
				last := c.arena.elems[ist+icnt-1]
				if int(last) < len(c.arena.kinds) && c.arena.kinds[last] == tkFunction {
					fnT = last
				}
			}
			if c.arena.kinds[fnT] == tkFunction {
				st, cnt := c.arena.dataA[fnT], c.arena.dataB[fnT]
				elems := append([]uint32(nil), c.arena.elems[st:st+cnt]...)
				newSt := uint32(len(c.arena.elems))
				c.arena.elems = append(c.arena.elems, elems...)
				return c.arena.addNode(tkTuple, 0, 0, newSt, cnt), true
			}
			return c.arena.addNode(tkArray, 0, 0, c.tAny, 0), true
		}
	case "ReturnType":
		if len(typeArgs) == 1 {
			fnT, ok := c.lowerTypeNode(f, typeArgs[0], depth+1)
			if !ok || int(fnT) >= len(c.arena.kinds) {
				return 0, false
			}
			if c.arena.kinds[fnT] == tkFunction {
				st, cnt := c.arena.dataA[fnT], c.arena.dataB[fnT]
				return c.arena.elems[st+cnt], true
			}
			return c.tAny, true
		}
	case "Awaited":
		if len(typeArgs) == 1 {
			arg, ok := c.lowerTypeNode(f, typeArgs[0], depth+1)
			if !ok {
				return 0, false
			}
			for i := 0; i < 8; i++ {
				if u, ok := c.unwrapPromise(arg); ok {
					arg = u
				} else {
					break
				}
			}
			return arg, true
		}
	case "WeakMap":
		if len(typeArgs) == 2 {
			kt, ok1 := c.lowerTypeNode(f, typeArgs[0], depth+1)
			vt, ok2 := c.lowerTypeNode(f, typeArgs[1], depth+1)
			if ok1 && ok2 {
				wmNom := c.internNominal("WeakMap", invalidIRID, vt)
				wmRec := c.addRecord(
					[]string{"get", "set", "has", "delete"},
					[]uint32{
						c.addFuncType([]uint32{kt}, 1, c.addUnion(vt, c.tUndefined), false),
						c.addFuncType([]uint32{kt, vt}, 2, wmNom, false),
						c.addFuncType([]uint32{kt}, 1, c.tBoolean, false),
						c.addFuncType([]uint32{kt}, 1, c.tBoolean, false),
					},
					[]uint8{0, 0, 0, 0},
				)
				c.arena.patchDataB(wmNom, wmRec)
				return wmNom, true
			}
		}
	case "WeakSet":
		if len(typeArgs) == 1 {
			vt, ok := c.lowerTypeNode(f, typeArgs[0], depth+1)
			if ok {
				wsRec := c.addRecord(
					[]string{"add", "has", "delete"},
					[]uint32{
						c.addFuncType([]uint32{vt}, 1, c.tObject, false),
						c.addFuncType([]uint32{vt}, 1, c.tBoolean, false),
						c.addFuncType([]uint32{vt}, 1, c.tBoolean, false),
					},
					[]uint8{0, 0, 0},
				)
				return c.internNominal("WeakSet", wsRec, vt), true
			}
		}
	case "ReadableStream":
		elemT := c.tUint8Array
		if len(typeArgs) == 1 {
			var ok bool
			elemT, ok = c.lowerTypeNode(f, typeArgs[0], depth+1)
			if !ok {
				return 0, false
			}
		}
		return c.makeReadableStreamType(elemT), true
	case "WritableStreamDefaultWriter":
		elemT := c.tAny
		if len(typeArgs) == 1 {
			var ok bool
			elemT, ok = c.lowerTypeNode(f, typeArgs[0], depth+1)
			if !ok {
				return 0, false
			}
		}
		writerRec := c.addRecord(
			[]string{"write", "close", "abort", "releaseLock", "closed", "ready", "desiredSize"},
			[]uint32{
				c.addFuncType([]uint32{elemT}, 0, c.internNominal("Promise", invalidIRID, c.tVoid), false),
				c.addFuncType(nil, 0, c.internNominal("Promise", invalidIRID, c.tVoid), false),
				c.addFuncType([]uint32{c.tUnknown}, 0, c.internNominal("Promise", invalidIRID, c.tVoid), false),
				c.addFuncType(nil, 0, c.tVoid, false),
				c.internNominal("Promise", invalidIRID, c.tUndefined),
				c.internNominal("Promise", invalidIRID, c.tUndefined),
				c.addUnion(c.tNumber, c.tNull),
			},
			[]uint8{0, 0, 0, 0, flagReadonly, flagReadonly, flagReadonly},
		)
		return c.internNominal("WritableStreamDefaultWriter", writerRec, elemT), true
	case "WritableStream":
		elemT := c.tUint8Array
		if len(typeArgs) == 1 {
			var ok bool
			elemT, ok = c.lowerTypeNode(f, typeArgs[0], depth+1)
			if !ok {
				return 0, false
			}
		}
		writerRec := c.addRecord(
			[]string{"write", "close", "abort", "releaseLock"},
			[]uint32{
				c.addFuncType([]uint32{elemT}, 0, c.internNominal("Promise", invalidIRID, c.tVoid), false),
				c.addFuncType(nil, 0, c.internNominal("Promise", invalidIRID, c.tVoid), false),
				c.addFuncType([]uint32{c.tUnknown}, 0, c.internNominal("Promise", invalidIRID, c.tVoid), false),
				c.addFuncType(nil, 0, c.tVoid, false),
			},
			[]uint8{0, 0, 0, 0},
		)
		wsRec := c.addRecord(
			[]string{"getWriter", "close", "abort", "locked"},
			[]uint32{
				c.addFuncType(nil, 0, c.internNominal("WritableStreamDefaultWriter", writerRec, elemT), false),
				c.addFuncType(nil, 0, c.internNominal("Promise", invalidIRID, c.tVoid), false),
				c.addFuncType([]uint32{c.tUnknown}, 0, c.internNominal("Promise", invalidIRID, c.tVoid), false),
				c.tBoolean,
			},
			[]uint8{0, 0, 0, flagReadonly},
		)
		return c.internNominal("WritableStream", wsRec, elemT), true
	case "BigIntToLocaleStringOptions":
		return c.addRecord(
			[]string{"localeMatcher", "style", "numberingSystem", "unit", "unitDisplay", "currency", "currencyDisplay", "useGrouping", "minimumIntegerDigits", "minimumFractionDigits", "maximumFractionDigits", "minimumSignificantDigits", "maximumSignificantDigits", "notation", "compactDisplay"},
			[]uint32{c.tString, c.tString, c.tString, c.tString, c.tString, c.tString, c.tString, c.tBoolean, c.tNumber, c.tNumber, c.tNumber, c.tNumber, c.tNumber, c.tString, c.tString},
			[]uint8{flagOptional, flagOptional, flagOptional, flagOptional, flagOptional, flagOptional, flagOptional, flagOptional, flagOptional, flagOptional, flagOptional, flagOptional, flagOptional, flagOptional, flagOptional},
		), true
	case "CompressionStream", "DecompressionStream":
		if len(typeArgs) == 0 {
			rs, _ := c.lowerBuiltinTypeRef(f, "ReadableStream", nil, depth+1)
			ws, _ := c.lowerBuiltinTypeRef(f, "WritableStream", nil, depth+1)
			rec := c.addRecord([]string{"readable", "writable"}, []uint32{rs, ws}, []uint8{flagReadonly, flagReadonly})
			return c.internNominal(name, rec, invalidIRID), true
		}
	case "AsyncIterableIterator", "AsyncGenerator":
		var argTID uint32 = invalidIRID
		tArg := c.tAny
		if len(typeArgs) > 0 {
			var ok bool
			argTID, ok = c.lowerTypeNode(f, typeArgs[0], depth+1)
			if !ok {
				return 0, false
			}
			tArg = argTID
		}
		retArg := c.tAny
		if len(typeArgs) >= 2 {
			if r, ok2 := c.lowerTypeNode(f, typeArgs[1], depth+1); ok2 {
				retArg = r
			}
		}
		if name == "AsyncIterableIterator" {
			return c.makeAsyncIterableIterator(tArg, retArg, argTID), true
		}
		return c.makeAsyncGenerator(tArg, retArg, argTID), true
	case "IterableIterator", "Generator":
		var argTID uint32 = invalidIRID
		tArg := c.tAny
		if len(typeArgs) > 0 {
			var ok bool
			argTID, ok = c.lowerTypeNode(f, typeArgs[0], depth+1)
			if !ok {
				return 0, false
			}
			tArg = argTID
		}
		retArg := c.tAny
		if len(typeArgs) >= 2 {
			if r, ok2 := c.lowerTypeNode(f, typeArgs[1], depth+1); ok2 {
				retArg = r
			}
		}
		resT := c.addUnion(
			c.addRecord([]string{"done", "value"}, []uint32{c.addBoolLiteral(false), tArg}, []uint8{flagOptional, 0}),
			c.addRecord([]string{"done", "value"}, []uint32{c.addBoolLiteral(true), retArg}, []uint8{0, 0}),
		)
		genNom := c.internNominal("Generator", invalidIRID, argTID)
		if name == "IterableIterator" {
			c.arena.addFlags(genNom, flagAlias)
		}
		genRec := c.addRecord(
			[]string{"next", "return", "throw", "sym:Symbol.iterator"},
			[]uint32{
				c.addFuncType([]uint32{c.tAny}, 0, resT, true),
				c.addFuncType([]uint32{retArg}, 0, resT, false),
				c.addFuncType([]uint32{c.tAny}, 0, resT, false),
				c.addFuncType(nil, 0, genNom, false),
			},
			[]uint8{0, flagOptional, flagOptional, 0},
		)
		c.arena.patchDataB(genNom, genRec)
		return genNom, true
	case "Date":
		if len(typeArgs) == 0 {
			numFn := c.addFuncType(nil, 0, c.tNumber, false)
			optNum := c.addUnion(c.tNumber, c.tUndefined)
			numSet1 := c.addFuncType([]uint32{c.tNumber}, 1, c.tNumber, false)
			numSet12 := c.addFuncType([]uint32{c.tNumber, optNum}, 1, c.tNumber, false)
			numSet13 := c.addFuncType([]uint32{c.tNumber, optNum, optNum}, 1, c.tNumber, false)
			numSet14 := c.addFuncType([]uint32{c.tNumber, optNum, optNum, optNum}, 1, c.tNumber, false)
			strFn := c.addFuncType(nil, 0, c.tString, false)
			dateRec := c.addRecord(
				[]string{
					"getTime", "valueOf", "toISOString", "toUTCString", "toString", "toJSON",
					"toDateString", "toTimeString", "toLocaleString", "toLocaleDateString", "toLocaleTimeString",
					"getFullYear", "getMonth", "getDate", "getDay", "getHours", "getMinutes", "getSeconds", "getMilliseconds", "getTimezoneOffset",
					"getUTCFullYear", "getUTCMonth", "getUTCDate", "getUTCDay", "getUTCHours", "getUTCMinutes", "getUTCSeconds", "getUTCMilliseconds",
					"setTime", "setFullYear", "setMonth", "setDate", "setHours", "setMinutes", "setSeconds", "setMilliseconds",
					"setUTCFullYear", "setUTCMonth", "setUTCDate", "setUTCHours", "setUTCMinutes", "setUTCSeconds", "setUTCMilliseconds",
				},
				[]uint32{
					numFn, numFn, strFn, strFn, strFn, strFn,
					strFn, strFn, strFn, strFn, strFn,
					numFn, numFn, numFn, numFn, numFn, numFn, numFn, numFn, numFn,
					numFn, numFn, numFn, numFn, numFn, numFn, numFn, numFn,
					numSet1, numSet13, numSet12, numSet1, numSet14, numSet13, numSet12, numSet1,
					numSet13, numSet12, numSet1, numSet14, numSet13, numSet12, numSet1,
				},
				make([]uint8, 43),
			)
			return c.internNominal("Date", dateRec, invalidIRID), true
		}
	case "Headers":
		hdrPairSt := uint32(len(c.arena.elems))
		c.arena.elems = append(c.arena.elems, c.tString, c.tString)
		hdrPair := c.arena.addNode(tkTuple, 0, 0, hdrPairSt, 2)
		headersRec := c.addRecord(
			[]string{"get", "set", "has", "append", "delete", "forEach", "entries", "keys", "values", "getSetCookie"},
			[]uint32{
				c.addFuncType([]uint32{c.tString}, 1, c.addUnion(c.tString, c.tNull), false),
				c.addFuncType([]uint32{c.tString, c.tString}, 2, c.tVoid, false),
				c.addFuncType([]uint32{c.tString}, 1, c.tBoolean, false),
				c.addFuncType([]uint32{c.tString, c.tString}, 2, c.tVoid, false),
				c.addFuncType([]uint32{c.tString}, 1, c.tVoid, false),
				c.addFuncType([]uint32{c.addFuncType([]uint32{c.tString, c.tString}, 1, c.tVoid, false)}, 1, c.tVoid, false),
				c.addFuncType(nil, 0, c.internNominal("Generator", c.tObject, hdrPair), false),
				c.addFuncType(nil, 0, c.internNominal("Generator", c.tObject, c.tString), false),
				c.addFuncType(nil, 0, c.internNominal("Generator", c.tObject, c.tString), false),
				c.addFuncType(nil, 0, c.arena.addNode(tkArray, 0, 0, c.tString, 0), false),
			},
			make([]uint8, 10),
		)
		return c.internNominal("Headers", headersRec, invalidIRID), true
	case "URLSearchParams":
		uspRec := c.addRecord(
			[]string{"get", "getAll", "set", "has", "append", "delete", "sort", "toString", "forEach", "entries", "keys", "values", "size"},
			[]uint32{
				c.addFuncType([]uint32{c.tString}, 1, c.addUnion(c.tString, c.tNull), false),
				c.addFuncType([]uint32{c.tString}, 1, c.arena.addNode(tkArray, 0, 0, c.tString, 0), false),
				c.addFuncType([]uint32{c.tString, c.tString}, 2, c.tVoid, false),
				c.addFuncType([]uint32{c.tString, c.tString}, 1, c.tBoolean, false),
				c.addFuncType([]uint32{c.tString, c.tString}, 2, c.tVoid, false),
				c.addFuncType([]uint32{c.tString, c.tString}, 1, c.tVoid, false),
				c.addFuncType(nil, 0, c.tVoid, false),
				c.addFuncType(nil, 0, c.tString, false),
				c.addFuncType([]uint32{c.addFuncType([]uint32{c.tString, c.tString}, 1, c.tVoid, false)}, 1, c.tVoid, false),
				c.addFuncType(nil, 0, c.internNominal("Generator", c.tObject, c.tUnknown), false),
				c.addFuncType(nil, 0, c.internNominal("Generator", c.tObject, c.tString), false),
				c.addFuncType(nil, 0, c.internNominal("Generator", c.tObject, c.tString), false),
				c.tNumber,
			},
			make([]uint8, 13),
		)
		return c.internNominal("URLSearchParams", uspRec, invalidIRID), true
	case "URL":
		uspT, _ := c.lowerBuiltinTypeRef(f, "URLSearchParams", nil, depth+1)
		urlRec := c.addRecord(
			[]string{"href", "origin", "protocol", "username", "password", "host", "hostname", "port", "pathname", "search", "searchParams", "hash", "toString", "toJSON"},
			[]uint32{c.tString, c.tString, c.tString, c.tString, c.tString, c.tString, c.tString, c.tString, c.tString, c.tString, uspT, c.tString, c.addFuncType(nil, 0, c.tString, false), c.addFuncType(nil, 0, c.tString, false)},
			make([]uint8, 14),
		)
		return c.internNominal("URL", urlRec, invalidIRID), true
	case "AbortSignal":
		asRec := c.addRecord(
			[]string{"aborted", "reason", "addEventListener", "removeEventListener", "throwIfAborted"},
			[]uint32{c.tBoolean, c.tAny, c.addFuncType([]uint32{c.tString, c.tUnknown, c.tUnknown}, 2, c.tVoid, false), c.addFuncType([]uint32{c.tString, c.tUnknown, c.tUnknown}, 2, c.tVoid, false), c.addFuncType(nil, 0, c.tVoid, false)},
			[]uint8{flagReadonly, flagReadonly, 0, 0, 0},
		)
		return c.internNominal("AbortSignal", asRec, invalidIRID), true
	case "AbortController":
		sigT, _ := c.lowerBuiltinTypeRef(f, "AbortSignal", nil, depth+1)
		acRec := c.addRecord(
			[]string{"signal", "abort"},
			[]uint32{sigT, c.addFuncType([]uint32{c.tUnknown}, 0, c.tVoid, false)},
			[]uint8{flagReadonly, 0},
		)
		return c.internNominal("AbortController", acRec, invalidIRID), true
	case "Blob":
		blobRec := c.addRecord(
			[]string{"size", "type", "arrayBuffer", "text", "slice", "stream", "bytes"},
			[]uint32{
				c.tNumber, c.tString,
				c.addFuncType(nil, 0, c.internNominal("Promise", invalidIRID, c.tArrayBuffer), false),
				c.addFuncType(nil, 0, c.internNominal("Promise", invalidIRID, c.tString), false),
				c.addFuncType([]uint32{c.tNumber, c.tNumber, c.tString}, 0, c.internNominal("Blob", c.tObject, invalidIRID), false),
				c.addFuncType(nil, 0, c.internNominal("ReadableStream", c.tObject, c.tUint8Array), false),
				c.addFuncType(nil, 0, c.internNominal("Promise", invalidIRID, c.tUint8Array), false),
			},
			[]uint8{flagReadonly, flagReadonly, 0, 0, 0, 0, 0},
		)
		return c.internNominal("Blob", blobRec, invalidIRID), true
	case "File":
		blobT, _ := c.lowerBuiltinTypeRef(f, "Blob", nil, depth+1)
		fileExtra := c.addRecord(
			[]string{"name", "lastModified", "webkitRelativePath"},
			[]uint32{c.tString, c.tNumber, c.tString},
			[]uint8{flagReadonly, flagReadonly, flagReadonly},
		)
		return c.internNominal("File", c.addIntersection(blobT, fileExtra), invalidIRID), true
	case "FormData":
		fileT, _ := c.lowerBuiltinTypeRef(f, "File", nil, depth+1)
		fdVal := c.addUnion(c.tString, fileT)
		fdPairSt := uint32(len(c.arena.elems))
		c.arena.elems = append(c.arena.elems, c.tString, fdVal)
		fdPair := c.arena.addNode(tkTuple, 0, 0, fdPairSt, 2)
		fdRec := c.addRecord(
			[]string{"get", "getAll", "set", "has", "append", "delete", "forEach", "entries", "keys", "values"},
			[]uint32{
				c.addFuncType([]uint32{c.tString}, 1, c.addUnion(fdVal, c.tNull), false),
				c.addFuncType([]uint32{c.tString}, 1, c.arena.addNode(tkArray, 0, 0, fdVal, 0), false),
				c.addFuncType([]uint32{c.tString, c.tUnknown, c.tString}, 2, c.tVoid, false),
				c.addFuncType([]uint32{c.tString}, 1, c.tBoolean, false),
				c.addFuncType([]uint32{c.tString, c.tUnknown, c.tString}, 2, c.tVoid, false),
				c.addFuncType([]uint32{c.tString}, 1, c.tVoid, false),
				c.addFuncType([]uint32{c.addFuncType([]uint32{fdVal, c.tString}, 1, c.tVoid, false)}, 1, c.tVoid, false),
				c.addFuncType(nil, 0, c.internNominal("Generator", c.tObject, fdPair), false),
				c.addFuncType(nil, 0, c.internNominal("Generator", c.tObject, c.tString), false),
				c.addFuncType(nil, 0, c.internNominal("Generator", c.tObject, fdVal), false),
			},
			make([]uint8, 10),
		)
		return c.internNominal("FormData", fdRec, invalidIRID), true
	case "Request":
		hdrT, _ := c.lowerBuiltinTypeRef(f, "Headers", nil, depth+1)
		sigT, _ := c.lowerBuiltinTypeRef(f, "AbortSignal", nil, depth+1)
		blobT, _ := c.lowerBuiltinTypeRef(f, "Blob", nil, depth+1)
		fdT, _ := c.lowerBuiltinTypeRef(f, "FormData", nil, depth+1)
		rsT, _ := c.lowerBuiltinTypeRef(f, "ReadableStream", nil, depth+1)
		domOrStr := func(name string) uint32 {
			if t, ok := c.resolveDeclaredType(f, name, nil, depth+1); ok {
				return t
			}
			return c.tString
		}
		cacheT := domOrStr("RequestCache")
		credT := domOrStr("RequestCredentials")
		modeT := domOrStr("RequestMode")
		redirT := domOrStr("RequestRedirect")
		refPolT := domOrStr("ReferrerPolicy")
		reqNom := c.internNominal("Request", invalidIRID, invalidIRID)
		reqRec := c.addRecord(
			[]string{"url", "method", "headers", "body", "bodyUsed", "cache", "credentials", "destination", "integrity", "keepalive", "mode", "redirect", "referrer", "referrerPolicy", "signal", "clone", "arrayBuffer", "blob", "formData", "json", "text", "bytes"},
			[]uint32{
				c.tString, c.tString, hdrT, c.addUnion(rsT, c.tNull), c.tBoolean,
				cacheT, credT, c.tString, c.tString, c.tBoolean, modeT, redirT, c.tString, refPolT, sigT,
				c.addFuncType(nil, 0, reqNom, false),
				c.addFuncType(nil, 0, c.internNominal("Promise", invalidIRID, c.tArrayBuffer), false),
				c.addFuncType(nil, 0, c.internNominal("Promise", invalidIRID, blobT), false),
				c.addFuncType(nil, 0, c.internNominal("Promise", invalidIRID, fdT), false),
				c.addFuncType(nil, 0, c.internNominal("Promise", invalidIRID, c.tAny), false),
				c.addFuncType(nil, 0, c.internNominal("Promise", invalidIRID, c.tString), false),
				c.addFuncType(nil, 0, c.internNominal("Promise", invalidIRID, c.tUint8Array), false),
			},
			make([]uint8, 22),
		)
		c.arena.patchDataB(reqNom, reqRec)
		return reqNom, true
	case "Response":
		hdrT, _ := c.lowerBuiltinTypeRef(f, "Headers", nil, depth+1)
		blobT, _ := c.lowerBuiltinTypeRef(f, "Blob", nil, depth+1)
		fdT, _ := c.lowerBuiltinTypeRef(f, "FormData", nil, depth+1)
		rsT, _ := c.lowerBuiltinTypeRef(f, "ReadableStream", nil, depth+1)
		resNom := c.internNominal("Response", invalidIRID, invalidIRID)
		resRec := c.addRecord(
			[]string{"status", "statusText", "ok", "headers", "body", "bodyUsed", "redirected", "type", "url", "clone", "arrayBuffer", "blob", "formData", "json", "text", "bytes"},
			[]uint32{
				c.tNumber, c.tString, c.tBoolean, hdrT, c.addUnion(rsT, c.tNull), c.tBoolean, c.tBoolean, c.tString, c.tString,
				c.addFuncType(nil, 0, resNom, false),
				c.addFuncType(nil, 0, c.internNominal("Promise", invalidIRID, c.tArrayBuffer), false),
				c.addFuncType(nil, 0, c.internNominal("Promise", invalidIRID, blobT), false),
				c.addFuncType(nil, 0, c.internNominal("Promise", invalidIRID, fdT), false),
				c.addFuncType(nil, 0, c.internNominal("Promise", invalidIRID, c.tAny), false),
				c.addFuncType(nil, 0, c.internNominal("Promise", invalidIRID, c.tString), false),
				c.addFuncType(nil, 0, c.internNominal("Promise", invalidIRID, c.tUint8Array), false),
			},
			[]uint8{
				flagReadonly, flagReadonly, flagReadonly, flagReadonly, flagReadonly, flagReadonly, flagReadonly, flagReadonly, flagReadonly,
				0, 0, 0, 0, 0, 0, 0,
			},
		)
		c.arena.patchDataB(resNom, resRec)
		c.arena.addFlags(resNom, flagAlias)
		return resNom, true
	case "ArrayBufferView":
		if len(typeArgs) <= 1 {
			bufLike := c.addUnion(c.tArrayBuffer, c.internNominal("SharedArrayBuffer", c.arena.dataB[c.tArrayBuffer], invalidIRID))
			return c.addRecord(
				[]string{"buffer", "byteLength", "byteOffset"},
				[]uint32{bufLike, c.tNumber, c.tNumber},
				[]uint8{flagReadonly, flagReadonly, flagReadonly},
			), true
		}
	case "DataView":
		dvRec := c.addRecord(
			[]string{"buffer", "byteLength", "byteOffset", "getInt8", "getUint8", "getInt16", "getUint16", "getInt32", "getUint32", "getFloat32", "getFloat64", "setInt8", "setUint8", "setInt16", "setUint16", "setInt32", "setUint32", "setFloat32", "setFloat64"},
			[]uint32{
				c.tArrayBuffer, c.tNumber, c.tNumber,
				c.addFuncType([]uint32{c.tNumber}, 1, c.tNumber, false),
				c.addFuncType([]uint32{c.tNumber}, 1, c.tNumber, false),
				c.addFuncType([]uint32{c.tNumber, c.tBoolean}, 1, c.tNumber, false),
				c.addFuncType([]uint32{c.tNumber, c.tBoolean}, 1, c.tNumber, false),
				c.addFuncType([]uint32{c.tNumber, c.tBoolean}, 1, c.tNumber, false),
				c.addFuncType([]uint32{c.tNumber, c.tBoolean}, 1, c.tNumber, false),
				c.addFuncType([]uint32{c.tNumber, c.tBoolean}, 1, c.tNumber, false),
				c.addFuncType([]uint32{c.tNumber, c.tBoolean}, 1, c.tNumber, false),
				c.addFuncType([]uint32{c.tNumber, c.tNumber}, 2, c.tVoid, false),
				c.addFuncType([]uint32{c.tNumber, c.tNumber}, 2, c.tVoid, false),
				c.addFuncType([]uint32{c.tNumber, c.tNumber, c.tBoolean}, 2, c.tVoid, false),
				c.addFuncType([]uint32{c.tNumber, c.tNumber, c.tBoolean}, 2, c.tVoid, false),
				c.addFuncType([]uint32{c.tNumber, c.tNumber, c.tBoolean}, 2, c.tVoid, false),
				c.addFuncType([]uint32{c.tNumber, c.tNumber, c.tBoolean}, 2, c.tVoid, false),
				c.addFuncType([]uint32{c.tNumber, c.tNumber, c.tBoolean}, 2, c.tVoid, false),
				c.addFuncType([]uint32{c.tNumber, c.tNumber, c.tBoolean}, 2, c.tVoid, false),
			},
			make([]uint8, 19),
		)
		return c.internNominal("DataView", dvRec, invalidIRID), true
	case "TransformStream", "TextEncoderStream", "TextDecoderStream":
		var inArgs, outArgs []*ast.Node
		if len(typeArgs) >= 1 {
			inArgs = typeArgs[0:1]
		}
		if len(typeArgs) >= 2 {
			outArgs = typeArgs[1:2]
		} else if len(typeArgs) == 1 {
			outArgs = typeArgs[0:1]
		}
		var rsT uint32
		var okR bool
		if len(outArgs) > 0 {
			rsT, okR = c.lowerBuiltinTypeRef(f, "ReadableStream", outArgs, depth+1)
		} else if name == "TextEncoderStream" {
			rsT, okR = c.makeReadableStreamType(c.tUint8Array), true
		} else if name == "TextDecoderStream" {
			rsT, okR = c.makeReadableStreamType(c.tString), true
		} else {
			rsT, okR = c.makeReadableStreamType(c.tAny), true
		}
		wsT, okW := c.lowerBuiltinTypeRef(f, "WritableStream", inArgs, depth+1)
		if !okR || !okW {
			return 0, false
		}
		tsRec := c.addRecord(
			[]string{"readable", "writable"},
			[]uint32{rsT, wsT},
			[]uint8{flagReadonly, flagReadonly},
		)
		return c.internNominal("TransformStream", tsRec, invalidIRID), true
	case "CSSStyleSheet":
		cssRec := c.addRecord(
			[]string{"insertRule", "deleteRule", "cssRules", "replace", "replaceSync"},
			[]uint32{
				c.addFuncType([]uint32{c.tString, c.tNumber}, 1, c.tNumber, false),
				c.addFuncType([]uint32{c.tNumber}, 1, c.tVoid, false),
				c.tAny,
				c.addFuncType([]uint32{c.tString}, 1, c.internNominal("Promise", invalidIRID, c.tAny), false),
				c.addFuncType([]uint32{c.tString}, 1, c.tVoid, false),
			},
			[]uint8{0, 0, flagReadonly, 0, 0},
		)
		return c.internNominal("CSSStyleSheet", cssRec, invalidIRID), true
	case "HTMLStyleElement":
		sheetT, _ := c.lowerBuiltinTypeRef(f, "CSSStyleSheet", nil, depth+1)
		styleRec := c.addRecord(
			[]string{"sheet", "id", "textContent", "innerHTML", "media", "nonce", "disabled", "setAttribute", "getAttribute", "remove"},
			[]uint32{
				c.addUnion(sheetT, c.tNull), c.tString, c.addUnion(c.tString, c.tNull), c.tString, c.tString, c.addUnion(c.tString, c.tUndefined), c.tBoolean,
				c.addFuncType([]uint32{c.tString, c.tString}, 2, c.tVoid, false),
				c.addFuncType([]uint32{c.tString}, 1, c.addUnion(c.tString, c.tNull), false),
				c.addFuncType(nil, 0, c.tVoid, false),
			},
			[]uint8{flagReadonly, 0, 0, 0, 0, 0, 0, 0, 0, 0},
		)
		return c.internNominal("HTMLStyleElement", styleRec, invalidIRID), true
	case "Document":
		elT, okEl := c.lowerBuiltinTypeRef(f, "HTMLElement", nil, depth+1)
		if !okEl {
			elT = c.internNominal("HTMLElement", c.tObject, invalidIRID)
		}
		fragment := c.internNominal("DocumentFragment", c.tObject, invalidIRID)
		if c.jsxAlias != nil {
			fragment = c.internNominal("DocumentFragment", c.domNodeShape(), invalidIRID)
		}
		docRec := c.addRecord(
			[]string{"head", "body", "documentElement", "createElement", "createElementNS", "createTextNode", "createDocumentFragment", "querySelector", "querySelectorAll", "getElementById", "startViewTransition"},
			[]uint32{
				elT, elT, elT,
				c.addFuncType([]uint32{c.tString, c.tAny}, 1, c.tAny, false),
				c.addFuncType([]uint32{c.addUnion(c.tString, c.tNull), c.tString}, 2, c.tAny, false),
				c.addFuncType([]uint32{c.tString}, 1, c.internNominal("Text", c.tObject, invalidIRID), false),
				c.addFuncType(nil, 0, fragment, false),
				c.addFuncType([]uint32{c.tString}, 1, c.addUnion(elT, c.tNull), false),
				c.addFuncType([]uint32{c.tString}, 1, c.arena.addNode(tkArray, 0, 0, elT, 0), false),
				c.addFuncType([]uint32{c.tString}, 1, c.addUnion(elT, c.tNull), false),
				c.addFuncType([]uint32{c.addFuncType(nil, 0, c.tAny, false)}, 0, c.tAny, false),
			},
			[]uint8{flagReadonly, 0, flagReadonly, 0, 0, 0, 0, 0, 0, 0, flagOptional},
		)
		if c.jsxAlias != nil {
			var keys, types []uint32
			var flags []uint8
			for _, rec := range []uint32{docRec, c.domNodeShape()} {
				st := c.arena.dataA[rec]
				end := st + c.arena.dataB[rec]
				keys = append(keys, c.arena.propKeys[st:end]...)
				types = append(types, c.arena.propTypes[st:end]...)
				flags = append(flags, c.arena.propFlags[st:end]...)
			}
			docRec = c.addRecordKeys(keys, types, flags)
		}
		return c.internNominal("Document", docRec, invalidIRID), true
	case "Node", "ChildNode":
		nodeRec := c.addRecord(
			[]string{
				"nodeType", "nodeName", "nodeValue", "textContent",
				"parentNode", "parentElement", "nextSibling", "previousSibling",
				"remove", "isConnected",
			},
			[]uint32{
				c.tNumber, c.tString, c.addUnion(c.tString, c.tNull), c.addUnion(c.tString, c.tNull),
				c.tAny, c.tAny, c.tAny, c.tAny,
				c.addFuncType(nil, 0, c.tVoid, false), c.tBoolean,
			},
			make([]uint8, 10),
		)
		nom := c.internNominal(name, nodeRec, invalidIRID)
		c.arena.addFlags(nom, flagAlias)
		return nom, true
	case "HTMLSpanElement", "HTMLDivElement":
		if c.jsxAlias != nil && c.domExtends(name, "Element", 0) {
			base, ok := c.lowerBuiltinTypeRef(f, "Element", nil, depth+1)
			if ok {
				return c.internNominal(name, base, invalidIRID), true
			}
		}
	case "Element", "HTMLElement", "SVGElement", "DocumentFragment",
		"HTMLScriptElement", "HTMLLinkElement", "HTMLMetaElement", "HTMLTitleElement",
		"HTMLInputElement", "HTMLSelectElement", "HTMLTextAreaElement", "HTMLOptionElement", "HTMLFormElement", "MathMLElement":
		elRec := c.addRecord(
			[]string{
				"getAttribute", "setAttribute", "removeAttribute", "hasAttribute",
				"tagName", "nodeName", "nodeType", "parentNode", "parentElement",
				"appendChild", "removeChild", "insertBefore", "replaceChild", "replaceChildren", "cloneNode", "contains", "remove",
				"addEventListener", "removeEventListener", "dispatchEvent",
				"children", "childNodes", "firstChild", "lastChild", "nextSibling", "previousSibling",
				"textContent", "innerHTML", "outerHTML", "id", "className", "dataset", "style", "nodeValue",
				"querySelector", "querySelectorAll", "getElementsByTagName",
				"rel", "href", "src", "as", "media", "type", "name", "value", "checked", "disabled", "selected", "options", "multiple", "form", "action", "method", "nonce",
				"selectedIndex", "defaultValue", "defaultChecked", "indeterminate", "files", "elements", "sheet", "namespaceURI", "attributes", "classList", "ownerDocument", "isConnected", "focus", "blur", "click",
			},
			[]uint32{
				c.addFuncType([]uint32{c.tString}, 1, c.addUnion(c.tString, c.tNull), false),
				c.addFuncType([]uint32{c.tString, c.tString}, 2, c.tVoid, false),
				c.addFuncType([]uint32{c.tString}, 1, c.tVoid, false),
				c.addFuncType([]uint32{c.tString}, 1, c.tBoolean, false),
				c.tString, c.tString, c.tNumber, c.tAny, c.tAny,
				c.addFuncType([]uint32{c.tAny}, 1, c.tAny, false),
				c.addFuncType([]uint32{c.tAny}, 1, c.tAny, false),
				c.addFuncType([]uint32{c.tAny, c.tAny}, 2, c.tAny, false),
				c.addFuncType([]uint32{c.tAny, c.tAny}, 2, c.tAny, false),
				c.addFuncType([]uint32{c.tAny}, 0, c.tVoid, true),
				c.addFuncType([]uint32{c.tBoolean}, 0, c.tAny, false),
				c.addFuncType([]uint32{c.tAny}, 1, c.tBoolean, false),
				c.addFuncType(nil, 0, c.tVoid, false),
				c.addFuncType([]uint32{c.tString, c.tAny, c.tAny}, 2, c.tVoid, false),
				c.addFuncType([]uint32{c.tString, c.tAny, c.tAny}, 2, c.tVoid, false),
				c.addFuncType([]uint32{c.tAny}, 1, c.tBoolean, false),
				c.tAny, c.tAny, c.tAny, c.tAny, c.tAny, c.tAny,
				c.addUnion(c.tString, c.tNull), c.tString, c.tString, c.tString, c.tString, c.addRecordKeys([]uint32{keyIndexString}, []uint32{c.addUnion(c.tString, c.tUndefined)}, []uint8{0}), c.tAny, c.addUnion(c.tString, c.tNull),
				c.addFuncType([]uint32{c.tString}, 1, c.tAny, false),
				c.addFuncType([]uint32{c.tString}, 1, c.tAny, false),
				c.addFuncType([]uint32{c.tString}, 1, c.tAny, false),
				c.tString, c.tString, c.tString, c.tString, c.tString, c.tString, c.tString, c.tString, c.tBoolean, c.tBoolean, c.tBoolean, c.tAny, c.tBoolean, c.tAny, c.tString, c.tString, c.addUnion(c.tString, c.tUndefined),
				c.tNumber, c.tString, c.tBoolean, c.tBoolean, c.tAny, c.tAny, c.tAny, c.addUnion(c.tString, c.tNull), c.tAny, c.tAny, c.tAny, c.tBoolean,
				c.addFuncType(nil, 0, c.tVoid, false),
				c.addFuncType(nil, 0, c.tVoid, false),
				c.addFuncType(nil, 0, c.tVoid, false),
			},
			make([]uint8, 69),
		)
		if c.jsxAlias != nil {
			if c.domStyle == 0 {
				d, sf := c.resolveAmbientDecl("CSSStyleProperties")
				if d == nil || !ast.IsInterfaceDeclaration(d) || !strings.HasSuffix(sf.FileName(), "/lib.dom.d.ts") {
					return 0, false
				}
				var names []string
				var types []uint32
				for _, m := range d.Members() {
					if m.Kind == ast.KindPropertySignature && ast.IsIdentifier(m.Name()) && m.Type() != nil && m.Type().Kind == ast.KindStringKeyword && m.QuestionToken() == nil && !hasModifier(m, ast.KindReadonlyKeyword) {
						names = append(names, m.Name().Text())
						types = append(types, c.tString)
					}
				}
				c.domStyle = c.addRecord(names, types, make([]uint8, len(types)))
			}
			for i := c.arena.dataA[elRec]; i < c.arena.dataA[elRec]+c.arena.dataB[elRec]; i++ {
				if c.arena.propKeys[i] == c.internKey("style") {
					c.arena.patchProp(i, c.domStyle)
					break
				}
			}
		}
		if c.jsxAlias != nil && name == "HTMLInputElement" {
			elRec = c.addIntersection(elRec, c.addRecord([]string{"capture"}, []uint32{c.tString}, []uint8{0}))
		}
		if c.jsxAlias != nil && name == "Element" {
			node, _ := c.lowerBuiltinTypeRef(f, "Node", nil, depth+1)
			elRec = c.addIntersection(elRec, node)
		}
		nom := c.internNominal(name, elRec, invalidIRID)
		if name == "Element" || name == "Node" {
			c.arena.addFlags(nom, flagAlias)
		}
		return nom, true
	case "Event", "CustomEvent", "SubmitEvent", "MouseEvent", "KeyboardEvent", "InputEvent", "FocusEvent":
		var argTID uint32 = invalidIRID
		detailT := c.tAny
		if len(typeArgs) > 0 {
			var ok bool
			argTID, ok = c.lowerTypeNode(f, typeArgs[0], depth+1)
			if !ok {
				return 0, false
			}
			detailT = argTID
		}
		evRec := c.addRecord(
			[]string{"type", "target", "currentTarget", "isTrusted", "defaultPrevented", "bubbles", "cancelable", "detail", "preventDefault", "stopPropagation", "stopImmediatePropagation"},
			[]uint32{c.tString, c.tAny, c.tAny, c.tBoolean, c.tBoolean, c.tBoolean, c.tBoolean, detailT, c.addFuncType(nil, 0, c.tVoid, false), c.addFuncType(nil, 0, c.tVoid, false), c.addFuncType(nil, 0, c.tVoid, false)},
			[]uint8{flagReadonly, flagReadonly, flagReadonly, flagReadonly, flagReadonly, flagReadonly, flagReadonly, flagReadonly, 0, 0, 0},
		)
		if name == "Event" && c.jsxAlias != nil {
			st := c.arena.dataA[evRec]
			var keys, types []uint32
			var flags []uint8
			for i := st; i < st+c.arena.dataB[evRec]; i++ {
				if c.arena.propKeys[i] != c.internKey("detail") {
					keys = append(keys, c.arena.propKeys[i])
					types = append(types, c.arena.propTypes[i])
					flags = append(flags, c.arena.propFlags[i])
				}
			}
			evRec = c.addRecordKeys(keys, types, flags)
		}
		nom := c.internNominal(name, evRec, argTID)
		if c.jsxAlias != nil && name == "Event" {
			c.arena.addFlags(nom, flagAlias)
		}
		return nom, true
	case "Text", "Comment":
		txtRec := c.addRecord(
			[]string{"data", "nodeValue", "textContent", "nodeType", "nodeName", "parentNode", "parentElement", "nextSibling", "previousSibling", "remove", "replaceWith", "isConnected"},
			[]uint32{c.tString, c.addUnion(c.tString, c.tNull), c.addUnion(c.tString, c.tNull), c.tNumber, c.tString, c.tAny, c.tAny, c.tAny, c.tAny, c.addFuncType(nil, 0, c.tVoid, false), c.addFuncType([]uint32{c.tAny}, 0, c.tVoid, true), c.tBoolean},
			make([]uint8, 12),
		)
		return c.internNominal(name, txtRec, invalidIRID), true
	case "SharedArrayBuffer":
		return c.internNominal("SharedArrayBuffer", c.arena.dataB[c.tArrayBuffer], invalidIRID), true
	case "Int8Array", "Uint8ClampedArray", "Int16Array", "Uint16Array", "Int32Array", "Uint32Array",
		"Float32Array", "Float64Array", "BigInt64Array", "BigUint64Array":
		var argTID uint32 = invalidIRID
		for i, ta := range typeArgs {
			tArg, ok := c.lowerTypeNode(f, ta, depth+1)
			if !ok {
				return 0, false
			}
			if i == 0 {
				argTID = tArg
			}
		}
		if name == "BigInt64Array" || name == "BigUint64Array" {
			biBase := c.addRecordKeys(
				[]uint32{c.internKey("length"), c.internKey("byteLength"), c.internKey("byteOffset"), c.internKey("buffer"), c.internKey("set"), c.internKey("subarray"), c.internKey("slice"), c.internKey("fill"), c.internKey("at"), c.internKey("join"), keyIndexNumber},
				[]uint32{c.tNumber, c.tNumber, c.tNumber, c.tArrayBuffer, c.addFuncType([]uint32{c.tObject, c.addUnion(c.tNumber, c.tUndefined)}, 1, c.tVoid, false), c.tAny, c.tAny, c.addFuncType([]uint32{c.tBigInt, c.tNumber, c.tNumber}, 1, c.tAny, false), c.addFuncType([]uint32{c.tNumber}, 1, c.addUnion(c.tBigInt, c.tUndefined), false), c.addFuncType([]uint32{c.addUnion(c.tString, c.tUndefined)}, 0, c.tString, false), c.tBigInt},
				[]uint8{flagReadonly, flagReadonly, flagReadonly, flagReadonly, 0, 0, 0, 0, 0, 0, 0},
			)
			return c.internNominal(name, biBase, argTID), true
		}
		return c.internNominal(name, c.arena.dataB[c.tUint8Array], argTID), true
	case "ReadonlySet":
		elT := c.tAny
		if len(typeArgs) == 1 {
			if tArg, ok := c.lowerTypeNode(f, typeArgs[0], depth+1); ok {
				elT = tArg
			} else {
				return 0, false
			}
		}
		rsRec := c.addRecord(
			[]string{"has", "size", "forEach"},
			[]uint32{
				c.addFuncType([]uint32{elT}, 1, c.tBoolean, false),
				c.tNumber,
				c.addFuncType([]uint32{c.addFuncType([]uint32{elT, elT, c.tAny}, 0, c.tVoid, false)}, 1, c.tVoid, false),
			},
			[]uint8{0, flagReadonly, 0},
		)
		rsNom := c.internNominal("ReadonlySet", rsRec, elT)
		c.arena.addFlags(rsNom, flagAlias)
		return rsNom, true
	case "EventTarget", "CloseEvent", "WebSocket",
		"Window", "CSSStyleDeclaration",
		"StyleSheetList", "CSSRuleList", "ShadowRoot",
		"ReadonlyMap":
		var argTID uint32 = invalidIRID
		for i, ta := range typeArgs {
			tArg, ok := c.lowerTypeNode(f, ta, depth+1)
			if !ok {
				return 0, false
			}
			if i == 0 {
				argTID = tArg
			}
		}
		return c.internNominal(name, c.tObject, argTID), true
	case "MessageEvent":
		dataT := c.tAny
		if len(typeArgs) == 1 {
			var ok bool
			dataT, ok = c.lowerTypeNode(f, typeArgs[0], depth+1)
			if !ok {
				return 0, false
			}
		}
		rec := c.addRecord([]string{"data", "origin", "lastEventId"}, []uint32{dataT, c.tString, c.tString}, []uint8{flagReadonly, flagReadonly, flagReadonly})
		return c.internNominal("MessageEvent", rec, dataT), true
	case "Function":
		if len(typeArgs) == 0 {
			ft := c.addFuncType([]uint32{c.tAny}, 0, c.tAny, true)
			c.arena.addFlags(ft, flagAnyFunc)
			return ft, true
		}
	case "PropertyKey":
		if len(typeArgs) == 0 {
			return c.addUnion(c.tString, c.tNumber, c.tSymbol), true
		}
	case "TemplateStringsArray":
		if len(typeArgs) == 0 {
			roStrArr := c.arena.addNode(tkArray, flagReadonly, 0, c.tString, 0)
			rawRec := c.addRecordKeys(
				[]uint32{c.internKey("raw"), c.internKey("length"), keyIndexNumber},
				[]uint32{roStrArr, c.tNumber, c.tString},
				[]uint8{flagReadonly, flagReadonly, flagReadonly},
			)
			return c.addIntersection(roStrArr, rawRec), true
		}
	case "FlatArray":
		if len(typeArgs) == 2 {
			arrT, okA := c.lowerTypeNode(f, typeArgs[0], depth+1)
			depthT, okD := c.lowerTypeNode(f, typeArgs[1], depth+1)
			if !okA || !okD {
				return 0, false
			}
			// Extract literal depth if known; otherwise peel once or return arrT.
			depthVal := -999
			if int(depthT) < len(c.arena.kinds) && c.arena.kinds[depthT] == tkLiteral && c.arena.masks[depthT] == irMaskNumber {
				da := c.arena.dataA[depthT]
				if da <= 20 {
					depthVal = int(da)
				} else if int(da) < len(c.keyNames) && strings.HasPrefix(c.keyNames[da], "num:") {
					if v, err := strconv.Atoi(strings.TrimPrefix(c.keyNames[da], "num:")); err == nil {
						depthVal = v
					}
				}
			}
			if depthVal < 0 && depthVal != -999 {
				return arrT, true
			}
			if depthVal >= 0 && depthVal <= 20 {
				cur := arrT
				for step := 0; step <= depthVal; step++ {
					if int(cur) < len(c.arena.kinds) && c.arena.kinds[cur] == tkArray {
						cur = c.arena.dataA[cur]
					} else {
						break
					}
				}
				return cur, true
			}
			if int(arrT) < len(c.arena.kinds) && c.arena.kinds[arrT] == tkArray {
				return c.arena.dataA[arrT], true
			}
			return arrT, true
		}
	case "PromiseLike":
		if len(typeArgs) == 1 {
			arg, ok := c.lowerTypeNode(f, typeArgs[0], depth+1)
			if !ok {
				return 0, false
			}
			return c.internNominal("Promise", invalidIRID, arg), true
		}
	case "IteratorResult":
		if len(typeArgs) >= 1 {
			tArg, ok1 := c.lowerTypeNode(f, typeArgs[0], depth+1)
			if !ok1 {
				return 0, false
			}
			retArg := c.tAny
			if len(typeArgs) >= 2 {
				var ok2 bool
				retArg, ok2 = c.lowerTypeNode(f, typeArgs[1], depth+1)
				if !ok2 {
					return 0, false
				}
			}
			return c.addUnion(
				c.addRecord([]string{"done", "value"}, []uint32{c.addBoolLiteral(false), tArg}, []uint8{flagOptional, 0}),
				c.addRecord([]string{"done", "value"}, []uint32{c.addBoolLiteral(true), retArg}, []uint8{0, 0}),
			), true
		}
	case "IteratorObject":
		tArg := c.tAny
		if len(typeArgs) >= 1 {
			var ok1 bool
			tArg, ok1 = c.lowerTypeNode(f, typeArgs[0], depth+1)
			if !ok1 {
				return 0, false
			}
		}
		return c.makeIteratorObject(tArg), true
	case "Iterator":
		if len(typeArgs) >= 1 {
			tArg, ok1 := c.lowerTypeNode(f, typeArgs[0], depth+1)
			if !ok1 {
				return 0, false
			}
			retArg := c.tAny
			if len(typeArgs) >= 2 {
				var ok2 bool
				retArg, ok2 = c.lowerTypeNode(f, typeArgs[1], depth+1)
				if !ok2 {
					return 0, false
				}
			}
			resT := c.addUnion(
				c.addRecord([]string{"done", "value"}, []uint32{c.addBoolLiteral(false), tArg}, []uint8{flagOptional, 0}),
				c.addRecord([]string{"done", "value"}, []uint32{c.addBoolLiteral(true), retArg}, []uint8{0, 0}),
			)
			iterRec := c.addRecord(
				[]string{"next", "return", "throw"},
				[]uint32{
					c.addFuncType([]uint32{c.tAny}, 0, resT, true),
					c.addFuncType([]uint32{retArg}, 0, resT, false),
					c.addFuncType([]uint32{c.tAny}, 0, resT, false),
				},
				[]uint8{0, flagOptional, flagOptional},
			)
			if c.iterYieldTypes == nil {
				c.iterYieldTypes = make(map[uint32]uint32)
			}
			c.iterYieldTypes[iterRec] = tArg
			return iterRec, true
		}
	case "AsyncIterator":
		if len(typeArgs) >= 1 {
			tArg, ok1 := c.lowerTypeNode(f, typeArgs[0], depth+1)
			if !ok1 {
				return 0, false
			}
			retArg := c.tAny
			if len(typeArgs) >= 2 {
				if r, ok2 := c.lowerTypeNode(f, typeArgs[1], depth+1); ok2 {
					retArg = r
				}
			}
			resT := c.internNominal("Promise", invalidIRID, c.addUnion(
				c.addRecord([]string{"done", "value"}, []uint32{c.addBoolLiteral(false), tArg}, []uint8{flagOptional, 0}),
				c.addRecord([]string{"done", "value"}, []uint32{c.addBoolLiteral(true), retArg}, []uint8{0, 0}),
			))
			iterRec := c.addRecord(
				[]string{"next", "return", "throw"},
				[]uint32{
					c.addFuncType([]uint32{c.tAny}, 0, resT, true),
					c.addFuncType([]uint32{retArg}, 0, resT, false),
					c.addFuncType([]uint32{c.tAny}, 0, resT, false),
				},
				[]uint8{0, flagOptional, flagOptional},
			)
			if c.iterYieldTypes == nil {
				c.iterYieldTypes = make(map[uint32]uint32)
			}
			c.iterYieldTypes[iterRec] = tArg
			return iterRec, true
		}
	case "RegExpMatchArray", "RegExpExecArray":
		if len(typeArgs) == 0 {
			optIdx := c.tNumber
			if name == "RegExpMatchArray" {
				optIdx = c.addUnion(c.tNumber, c.tUndefined)
			}
			keys := []string{"index", "input", "groups"}
			types := []uint32{
				optIdx,
				c.addUnion(c.tString, c.tUndefined),
				c.addUnion(c.addRecordKeys([]uint32{keyIndexString}, []uint32{c.tString}, []uint8{0}), c.tUndefined),
			}
			flags := []uint8{flagOptional, flagOptional, flagOptional}
			if name == "RegExpExecArray" {
				numPairSt := uint32(len(c.arena.elems))
				c.arena.elems = append(c.arena.elems, c.tNumber, c.tNumber)
				numPair := c.arena.addNode(tkTuple, 0, 0, numPairSt, 2)
				keys = append(keys, "indices")
				types = append(types, c.arena.addNode(tkArray, 0, 0, numPair, 0))
				flags = append(flags, flagOptional)
			}
			extra := c.addRecord(keys, types, flags)
			return c.addIntersection(c.arena.addNode(tkArray, 0, 0, c.tString, 0), extra), true
		}
	case "Iterable", "AsyncIterable":
		if len(typeArgs) >= 1 {
			arg, ok := c.lowerTypeNode(f, typeArgs[0], depth+1)
			if !ok {
				return 0, false
			}
			retArg := c.tAny
			if len(typeArgs) >= 2 {
				r, ok2 := c.lowerTypeNode(f, typeArgs[1], depth+1)
				if !ok2 {
					return 0, false
				}
				retArg = r
			}
			if len(typeArgs) > 2 {
				for _, extra := range typeArgs[2:] {
					if _, okE := c.lowerTypeNode(f, extra, depth+1); !okE {
						return 0, false
					}
				}
			}
			if name == "AsyncIterable" {
				iterRes := c.addUnion(
					c.addRecord([]string{"done", "value"}, []uint32{c.addBoolLiteral(false), arg}, []uint8{flagOptional, 0}),
					c.addRecord([]string{"done", "value"}, []uint32{c.addBoolLiteral(true), retArg}, []uint8{0, 0}),
				)
				nextRet := c.internNominal("Promise", invalidIRID, iterRes)
				iterRec := c.addRecord(
					[]string{"next", "return", "throw"},
					[]uint32{
						c.addFuncType([]uint32{c.tAny}, 0, nextRet, true),
						c.addFuncType([]uint32{retArg}, 0, nextRet, false),
						c.addFuncType([]uint32{c.tAny}, 0, nextRet, false),
					},
					[]uint8{0, flagOptional, flagOptional},
				)
				rec := c.addRecord([]string{"sym:Symbol.asyncIterator"}, []uint32{c.addFuncType(nil, 0, iterRec, false)}, []uint8{0})
				nom := c.internNominal(name, rec, arg)
				c.arena.addFlags(nom, flagAlias)
				return nom, true
			}
			return c.internNominal(name, c.tObject, arg), true
		}
	case "Uppercase", "Lowercase", "Capitalize", "Uncapitalize":
		if len(typeArgs) == 1 {
			arg, ok := c.lowerTypeNode(f, typeArgs[0], depth+1)
			if !ok {
				return 0, false
			}
			applyCase := func(s string) (string, bool) {
				for i := 0; i < len(s); i++ {
					if s[i] >= 0x80 {
						return "", false
					}
				}
				switch name {
				case "Uppercase":
					return strings.ToUpper(s), true
				case "Lowercase":
					return strings.ToLower(s), true
				case "Capitalize":
					if s == "" {
						return s, true
					}
					return strings.ToUpper(s[:1]) + s[1:], true
				case "Uncapitalize":
					if s == "" {
						return s, true
					}
					return strings.ToLower(s[:1]) + s[1:], true
				}
				return s, true
			}
			nonASCII := false
			var mapStr func(uint32) (uint32, bool)
			mapStr = func(tid uint32) (uint32, bool) {
				if int(tid) >= len(c.arena.kinds) {
					return 0, false
				}
				switch c.arena.kinds[tid] {
				case tkNever:
					return c.tNever, true
				case tkLiteral:
					if c.arena.masks[tid] == irMaskString {
						conv, okASCII := applyCase(c.keyNames[c.arena.dataA[tid]])
						if !okASCII {
							nonASCII = true
							return 0, false
						}
						return c.addStringLiteral(conv), true
					}
					return 0, false
				case tkUnion:
					st, cnt := c.arena.dataA[tid], c.arena.dataB[tid]
					parts := make([]uint32, 0, cnt)
					for i := uint32(0); i < cnt; i++ {
						m, okM := mapStr(c.arena.elems[st+i])
						if !okM {
							return 0, false
						}
						parts = append(parts, m)
					}
					return c.addUnion(parts...), true
				}
				return 0, false
			}
			if mapped, okM := mapStr(arg); okM {
				return mapped, true
			}
			if nonASCII {
				return 0, false
			}
			return c.tString, true
		}
	case "NoInfer":
		if len(typeArgs) == 1 {
			return c.lowerTypeNode(f, typeArgs[0], depth+1)
		}
	case "BufferSource", "AllowSharedBufferSource":
		if len(typeArgs) == 0 {
			return c.addUnion(c.tUint8Array, c.tArrayBuffer), true
		}
	case "AlgorithmIdentifier", "KeyFormat":
		if len(typeArgs) == 0 {
			return c.addUnion(c.tString, c.tObject), true
		}
	case "JsonWebKey":
		if len(typeArgs) == 0 {
			optStr := c.addUnion(c.tString, c.tUndefined)
			optBool := c.addUnion(c.tBoolean, c.tUndefined)
			optStrArr := c.addUnion(c.arena.addNode(tkArray, 0, 0, c.tString, 0), c.tUndefined)
			return c.addRecord(
				[]string{"alg", "crv", "d", "dp", "dq", "e", "ext", "k", "key_ops", "kty", "n", "oth", "p", "q", "qi", "use", "x", "y"},
				[]uint32{optStr, optStr, optStr, optStr, optStr, optStr, optBool, optStr, optStrArr, optStr, optStr, c.tAny, optStr, optStr, optStr, optStr, optStr, optStr},
				[]uint8{flagOptional, flagOptional, flagOptional, flagOptional, flagOptional, flagOptional, flagOptional, flagOptional, flagOptional, flagOptional, flagOptional, flagOptional, flagOptional, flagOptional, flagOptional, flagOptional, flagOptional, flagOptional},
			), true
		}
	case "Object":
		if len(typeArgs) == 0 {
			return c.tObject, true
		}
	case "String":
		if len(typeArgs) == 0 {
			return c.tString, true
		}
	case "Number":
		if len(typeArgs) == 0 {
			return c.tNumber, true
		}
	case "Boolean":
		if len(typeArgs) == 0 {
			return c.tBoolean, true
		}
	case "Symbol":
		if len(typeArgs) == 0 {
			return c.tSymbol, true
		}
	case "BigInt":
		if len(typeArgs) == 0 {
			return c.tBigInt, true
		}
	case "Uint8Array":
		if len(typeArgs) == 0 {
			return c.tUint8Array, true
		}
		if len(typeArgs) == 1 {
			bufT, ok := c.lowerTypeNode(f, typeArgs[0], depth+1)
			if !ok {
				return 0, false
			}
			return c.internNominal("Uint8Array", c.arena.dataB[c.tUint8Array], bufT), true
		}
	case "ArrayBuffer":
		if len(typeArgs) == 0 {
			return c.tArrayBuffer, true
		}
	case "ArrayBufferLike":
		if len(typeArgs) == 0 {
			return c.addUnion(c.tArrayBuffer, c.internNominal("SharedArrayBuffer", c.arena.dataB[c.tArrayBuffer], invalidIRID)), true
		}
	case "RegExp":
		if len(typeArgs) == 0 {
			return c.tRegExp, true
		}
	case "Error", "TypeError", "RangeError", "SyntaxError":
		if len(typeArgs) == 0 {
			return c.tError, true
		}
	case "TextDecoder":
		if len(typeArgs) == 0 {
			rec := c.addRecord(
				[]string{"decode", "encoding", "fatal", "ignoreBOM"},
				[]uint32{c.addFuncType([]uint32{c.addUnion(c.tUint8Array, c.tArrayBuffer), c.tObject}, 0, c.tString, false), c.tString, c.tBoolean, c.tBoolean},
				[]uint8{0, flagReadonly, flagReadonly, flagReadonly},
			)
			return c.internNominal("TextDecoder", rec, invalidIRID), true
		}
	case "TextEncoder":
		if len(typeArgs) == 0 {
			rec := c.addRecord(
				[]string{"encode", "encodeInto", "encoding"},
				[]uint32{
					c.addFuncType([]uint32{c.tString}, 0, c.tUint8Array, false),
					c.addFuncType([]uint32{c.tString, c.tUint8Array}, 2, c.addRecord([]string{"read", "written"}, []uint32{c.tNumber, c.tNumber}, []uint8{0, 0}), false),
					c.tString,
				},
				[]uint8{0, 0, flagReadonly},
			)
			return c.internNominal("TextEncoder", rec, invalidIRID), true
		}
	case "CryptoKey":
		if len(typeArgs) == 0 {
			rec := c.addRecord(
				[]string{"type", "extractable", "algorithm", "usages"},
				[]uint32{
					c.tString,
					c.tBoolean,
					c.addRecord([]string{"name"}, []uint32{c.tString}, []uint8{0}),
					c.arena.addNode(tkArray, 0, 0, c.tString, 0),
				},
				[]uint8{flagReadonly, flagReadonly, flagReadonly, flagReadonly},
			)
			return rec, true
		}
	case "SubtleCrypto":
		if len(typeArgs) == 0 {
			anyPromise := c.internNominal("Promise", invalidIRID, c.tAny)
			fnAny := c.addFuncType([]uint32{c.tUnknown}, 0, anyPromise, true)
			ckT, okCK := c.resolveDeclaredType(f, "CryptoKey", nil, depth+1)
			if !okCK {
				ckT = c.internNominal("CryptoKey", c.tObject, invalidIRID)
			}
			importKeyFn := c.addFuncType(
				[]uint32{
					c.tString,
					c.tAny,
					c.addUnion(c.tString, c.tObject),
					c.tBoolean,
					c.arena.addNode(tkArray, flagReadonly, 0, c.tString, 0),
				},
				5,
				c.internNominal("Promise", invalidIRID, ckT),
				false,
			)
			rec := c.addRecord(
				[]string{"encrypt", "decrypt", "sign", "verify", "digest", "generateKey", "deriveKey", "deriveBits", "importKey", "exportKey", "wrapKey", "unwrapKey"},
				[]uint32{fnAny, fnAny, fnAny, fnAny, fnAny, fnAny, fnAny, fnAny, importKeyFn, fnAny, fnAny, fnAny},
				make([]uint8, 12),
			)
			return c.internNominal("SubtleCrypto", rec, invalidIRID), true
		}
	case "KeyUsage":
		if len(typeArgs) == 0 {
			return c.addUnion(
				c.addStringLiteral("decrypt"),
				c.addStringLiteral("deriveBits"),
				c.addStringLiteral("deriveKey"),
				c.addStringLiteral("encrypt"),
				c.addStringLiteral("sign"),
				c.addStringLiteral("unwrapKey"),
				c.addStringLiteral("verify"),
				c.addStringLiteral("wrapKey"),
			), true
		}
	case "Map":
		if len(typeArgs) == 2 {
			kt, ok1 := c.lowerTypeNode(f, typeArgs[0], depth+1)
			vt, ok2 := c.lowerTypeNode(f, typeArgs[1], depth+1)
			if ok1 && ok2 {
				return c.makeMapType(kt, vt), true
			}
		}
	case "Set":
		if len(typeArgs) == 1 {
			vt, ok := c.lowerTypeNode(f, typeArgs[0], depth+1)
			if ok {
				return c.makeSetType(vt), true
			}
		}
	case "ObjectConstructor", "NumberConstructor", "ArrayConstructor", "StringConstructor", "BooleanConstructor",
		"DateConstructor", "RegExpConstructor", "ErrorConstructor", "PromiseConstructor", "FunctionConstructor", "SymbolConstructor":
		if len(typeArgs) == 0 {
			return c.lookupBuiltinGlobal(strings.TrimSuffix(name, "Constructor"))
		}
	case "ThisType":
		if len(typeArgs) == 1 {
			tt, ok := c.lowerTypeNode(f, typeArgs[0], depth+1)
			if ok {
				nom := c.internNominal("ThisType", c.addRecordKeys(nil, nil, nil), tt)
				c.arena.addFlags(nom, flagAlias)
				return nom, true
			}
		}
	case "NodeListOf":
		if len(typeArgs) == 1 {
			vt, ok := c.lowerTypeNode(f, typeArgs[0], depth+1)
			if ok {
				return c.internNominal("NodeListOf", c.arena.addNode(tkArray, 0, 0, vt, 0), vt), true
			}
		}
	case "ConstructorParameters", "InstanceType":
		if len(typeArgs) == 1 {
			ct, ok := c.lowerTypeNode(f, typeArgs[0], depth+1)
			if ok && int(ct) < len(c.arena.kinds) {
				if ct == c.tAny {
					if name == "InstanceType" {
						return c.tAny, true
					}
					return c.arena.addNode(tkArray, 0, 0, c.tAny, 0), true
				}
				if c.arena.kinds[ct] == tkTypeParam && c.arena.dataB[ct] != invalidIRID {
					ct = c.arena.dataB[ct]
				}
				var fnTID uint32 = invalidIRID
				if c.arena.kinds[ct] == tkFunction {
					fnTID = ct
				} else if newSig, okN := c.lookupProp(ct, "__new"); okN && int(newSig) < len(c.arena.kinds) && c.arena.kinds[newSig] == tkFunction {
					fnTID = newSig
				} else if c.arena.kinds[ct] == tkNominal && c.arena.dataB[ct] == c.tObject {
					if name == "InstanceType" {
						return c.tAny, true
					}
					return c.arena.addNode(tkArray, 0, 0, c.tAny, 0), true
				}
				if fnTID != invalidIRID {
					fst, fcnt := c.arena.dataA[fnTID], c.arena.dataB[fnTID]
					if name == "InstanceType" {
						return c.arena.elems[fst+fcnt], true
					}
					st := uint32(len(c.arena.elems))
					for i := uint32(0); i < fcnt; i++ {
						c.arena.elems = append(c.arena.elems, c.arena.elems[fst+i])
					}
					return c.arena.addNode(tkTuple, 0, 0, st, fcnt), true
				}
			}
		}
	}
	return 0, false
}

func (c *irModuleChecker) makeReadableStreamType(elemT uint32) uint32 {
	readRes := c.addUnion(
		c.addRecord([]string{"done", "value"}, []uint32{c.addBoolLiteral(false), elemT}, []uint8{0, 0}),
		c.addRecord([]string{"done", "value"}, []uint32{c.addBoolLiteral(true), c.tUndefined}, []uint8{0, flagOptional}),
	)
	readerRec := c.addRecord(
		[]string{"read", "cancel", "releaseLock"},
		[]uint32{
			c.addFuncType(nil, 0, c.internNominal("Promise", invalidIRID, readRes), false),
			c.addFuncType([]uint32{c.tUnknown}, 0, c.internNominal("Promise", invalidIRID, c.tVoid), false),
			c.addFuncType(nil, 0, c.tVoid, false),
		},
		[]uint8{0, 0, 0},
	)
	pipeOpts := c.addRecord(
		[]string{"preventClose", "preventAbort", "preventCancel", "signal"},
		[]uint32{c.addUnion(c.tBoolean, c.tUndefined), c.addUnion(c.tBoolean, c.tUndefined), c.addUnion(c.tBoolean, c.tUndefined), c.tAny},
		[]uint8{flagOptional, flagOptional, flagOptional, flagOptional},
	)
	rsNom := c.internNominal("ReadableStream", invalidIRID, elemT)
	rsRec := c.addRecord(
		[]string{"getReader", "cancel", "locked", "pipeTo", "pipeThrough", "tee"},
		[]uint32{
			c.addFuncType(nil, 0, readerRec, false),
			c.addFuncType([]uint32{c.tUnknown}, 0, c.internNominal("Promise", invalidIRID, c.tVoid), false),
			c.tBoolean,
			c.addFuncType([]uint32{c.tObject, c.addUnion(pipeOpts, c.tUndefined)}, 1, c.internNominal("Promise", invalidIRID, c.tVoid), false),
			c.addFuncType([]uint32{c.tObject, c.addUnion(pipeOpts, c.tUndefined)}, 1, rsNom, false),
			c.addFuncType(nil, 0, c.tObject, false),
		},
		[]uint8{0, 0, flagReadonly, 0, 0, 0},
	)
	c.arena.patchDataB(rsNom, rsRec)
	c.arena.addFlags(rsNom, flagAlias)
	return rsNom
}

func (c *irModuleChecker) makeMapType(kt, vt uint32) uint32 {
	entryTupleSt := uint32(len(c.arena.elems))
	c.arena.elems = append(c.arena.elems, kt, vt)
	entryTuple := c.arena.addNode(tkTuple, 0, 0, entryTupleSt, 2)
	mapRec := c.addRecord(
		[]string{"size", "get", "set", "has", "delete", "clear", "entries", "keys", "values", "forEach"},
		[]uint32{
			c.tNumber,
			c.addFuncType([]uint32{kt}, 1, c.addUnion(vt, c.tUndefined), false),
			c.addFuncType([]uint32{kt, vt}, 2, c.tObject, false),
			c.addFuncType([]uint32{kt}, 1, c.tBoolean, false),
			c.addFuncType([]uint32{kt}, 1, c.tBoolean, false),
			c.addFuncType(nil, 0, c.tVoid, false),
			c.addFuncType(nil, 0, c.makeIteratorObject(entryTuple), false),
			c.addFuncType(nil, 0, c.makeIteratorObject(kt), false),
			c.addFuncType(nil, 0, c.makeIteratorObject(vt), false),
			c.addFuncType([]uint32{c.addFuncType([]uint32{vt, kt}, 1, c.tVoid, false)}, 1, c.tVoid, false),
		},
		[]uint8{flagReadonly, 0, 0, 0, 0, 0, 0, 0, 0, 0},
	)
	return c.internNominal("Map", mapRec, entryTuple)
}

func (c *irModuleChecker) makeSetType(vt uint32) uint32 {
	entryTupleSt := uint32(len(c.arena.elems))
	c.arena.elems = append(c.arena.elems, vt, vt)
	entryTuple := c.arena.addNode(tkTuple, 0, 0, entryTupleSt, 2)
	setNom := c.internNominal("Set", invalidIRID, vt)
	setRec := c.addRecord(
		[]string{"size", "add", "has", "delete", "clear", "entries", "keys", "values", "forEach"},
		[]uint32{
			c.tNumber,
			c.addFuncType([]uint32{vt}, 1, setNom, false),
			c.addFuncType([]uint32{vt}, 1, c.tBoolean, false),
			c.addFuncType([]uint32{vt}, 1, c.tBoolean, false),
			c.addFuncType(nil, 0, c.tVoid, false),
			c.addFuncType(nil, 0, c.makeIteratorObject(entryTuple), false),
			c.addFuncType(nil, 0, c.makeIteratorObject(vt), false),
			c.addFuncType(nil, 0, c.makeIteratorObject(vt), false),
			c.addFuncType([]uint32{c.addFuncType([]uint32{vt, vt}, 1, c.tVoid, false)}, 1, c.tVoid, false),
		},
		[]uint8{flagReadonly, 0, 0, 0, 0, 0, 0, 0, 0},
	)
	c.arena.patchDataB(setNom, setRec)
	return setNom
}

// 戻り値が標準のReadonly<T>で、Tが単独の型引数であることを確認する。
func (c *irModuleChecker) readonlyResult(f *ast.SourceFile, ret *ast.Node, name string) bool {
	if ret == nil || ret.Kind != ast.KindTypeReference || len(ret.TypeArguments()) != 1 || !c.names.utilities || f == nil || f.Locals["Readonly"] != nil {
		return false
	}
	ref := ret.AsTypeReferenceNode().TypeName
	arg := ret.TypeArguments()[0]
	return ast.IsIdentifier(ref) && ref.Text() == "Readonly" && arg.Kind == ast.KindTypeReference && len(arg.TypeArguments()) == 0 && ast.IsIdentifier(arg.AsTypeReferenceNode().TypeName) && arg.AsTypeReferenceNode().TypeName.Text() == name
}

func (c *irModuleChecker) lowerSignatureType(f *ast.SourceFile, sigNode *ast.Node, retNode *ast.Node, depth int) (uint32, bool) {
	if f != c.file && sigNode.Kind == ast.KindMethodDeclaration {
		c.inForeignMethodSig++
		defer func() { c.inForeignMethodSig-- }()
	}
	return c.lowerSignatureTypeBound(f, sigNode, retNode, depth, true)
}

func (c *irModuleChecker) lowerSignatureTypeBound(f *ast.SourceFile, sigNode *ast.Node, retNode *ast.Node, depth int, bindOwnTPs bool) (uint32, bool) {
	tps := sigNode.TypeParameters()
	var ownTPs []uint32
	if bindOwnTPs && len(tps) > 0 {
		if c.typeParamEnv == nil {
			c.typeParamEnv = make(map[string]uint32, len(tps)+4)
		}
		type tpSave struct {
			name    string
			val     uint32
			existed bool
		}
		var saveBuf [32]tpSave
		saved := saveBuf[:0]
		for _, tp := range tps {
			nm := tp.Name().Text()
			oldV, ex := c.typeParamEnv[nm]
			saved = append(saved, tpSave{name: nm, val: oldV, existed: ex})
		}
		newEnv := c.typeParamEnv
		defer func() {
			for i := len(saved) - 1; i >= 0; i-- {
				if saved[i].existed {
					c.typeParamEnv[saved[i].name] = saved[i].val
				} else {
					delete(c.typeParamEnv, saved[i].name)
				}
			}
		}()
		// 同じ位置の型変数はシグネチャ間で同一の記号を使う。
		syms := &c.signatureSymbols
		prefix := "sig:"
		if sigNode.Kind == ast.KindConstructorType {
			syms = &c.constructorSymbols
			prefix = "ctor:"
		}
		for len(*syms) < len(tps) {
			*syms = append(*syms, c.internKey(prefix+strconv.Itoa(len(*syms))))
		}
		symbols := *syms
		// Pass 1: bind placeholder type params so forward-referenced constraints like `<K extends T['type'], T extends { type: string }>` resolve.
		ownTPs = make([]uint32, 0, len(tps))
		for idxTP, tp := range tps {
			pid := c.internTypeParam(symbols[idxTP], invalidIRID)
			newEnv[tp.Name().Text()] = pid
		}
		var doneBuf [32]bool
		var constraintBuf [32]uint32
		conDone := slices.Grow(doneBuf[:0], len(tps))[:len(tps)]
		conTIDs := slices.Grow(constraintBuf[:0], len(tps))[:len(tps)]
		for i := range conTIDs {
			conTIDs[i] = invalidIRID
			if tps[i].AsTypeParameterDeclaration().Constraint == nil {
				conDone[i] = true
			}
		}
		for round := 0; round < len(tps); round++ {
			progress := false
			allDone := true
			for i, tp := range tps {
				if conDone[i] {
					continue
				}
				allDone = false
				if ct, ok := c.lowerTypeNode(f, tp.AsTypeParameterDeclaration().Constraint, depth+1); ok {
					conTIDs[i] = ct
					newEnv[tp.Name().Text()] = c.internTypeParam(symbols[i], ct)
					conDone[i] = true
					progress = true
				}
			}
			if allDone || !progress {
				break
			}
		}
		for idxTP, tp := range tps {
			tpDecl := tp.AsTypeParameterDeclaration()
			constraintTID := conTIDs[idxTP]
			if !conDone[idxTP] {
				return 0, false
			}
			if tpDecl.DefaultType != nil {
				dt, ok := c.lowerTypeNode(f, tpDecl.DefaultType, depth+1)
				if !ok {
					return 0, false
				}
				if constraintTID != invalidIRID && !c.arena.isSubtype(dt, constraintTID, 32) {
					return 0, false
				}
			}
			if retNode != nil && retNode.Kind == ast.KindTypePredicate {
				if constraintTID != invalidIRID {
					newEnv[tp.Name().Text()] = constraintTID
				} else {
					newEnv[tp.Name().Text()] = c.tUnknown
				}
				continue
			}
			tpID := c.internTypeParam(symbols[idxTP], constraintTID)
			newEnv[tp.Name().Text()] = tpID
			ownTPs = append(ownTPs, tpID)
		}
	}
	params := sigNode.Parameters()
	var paramBuf [8]uint32
	pTIDs := slices.Grow(paramBuf[:0], len(params))
	req := uint64(0)
	hasRest := false
	for _, p := range params {
		if p.Name() != nil && ast.IsIdentifier(p.Name()) && p.Name().Text() == "this" {
			if p.Type() != nil {
				if _, ok := c.lowerTypeNode(f, p.Type(), depth+1); !ok {
					return 0, false
				}
			}
			continue
		}
		pd := p.AsParameterDeclaration()
		var pt uint32
		if p.Type() != nil {
			var ok bool
			pt, ok = c.lowerTypeNode(f, p.Type(), depth+1)
			if !ok {
				return 0, false
			}
		} else if p.Initializer() != nil {
			initNode := p.Initializer()
			switch initNode.Kind {
			case ast.KindTrueKeyword, ast.KindFalseKeyword:
				pt = c.tBoolean
			case ast.KindStringLiteral, ast.KindNoSubstitutionTemplateLiteral:
				pt = c.tString
			case ast.KindNumericLiteral:
				pt = c.tNumber
			case ast.KindBigIntLiteral:
				pt = c.tBigInt
			case ast.KindPrefixUnaryExpression:
				pu := initNode.AsPrefixUnaryExpression()
				if pu.Operator == ast.KindMinusToken || pu.Operator == ast.KindPlusToken {
					if pu.Operand.Kind == ast.KindNumericLiteral {
						pt = c.tNumber
					} else if pu.Operand.Kind == ast.KindBigIntLiteral {
						pt = c.tBigInt
					} else {
						return 0, false
					}
				} else {
					return 0, false
				}
			case ast.KindAsExpression:
				var okA bool
				pt, okA = c.lowerTypeNode(f, initNode.AsAsExpression().Type, depth+1)
				if !okA {
					return 0, false
				}
			case ast.KindNewExpression:
				ne := initNode.AsNewExpression()
				if !ast.IsIdentifier(ne.Expression) {
					return 0, false
				}
				nm := ne.Expression.Text()
				var ta []*ast.Node
				if ne.TypeArguments != nil {
					ta = ne.TypeArguments.Nodes
				}
				switch nm {
				case "Map", "Set", "WeakMap", "WeakSet":
					if len(ta) > 0 {
						var okN bool
						pt, okN = c.lowerBuiltinTypeRef(f, nm, ta, depth+1)
						if !okN {
							return 0, false
						}
					} else if nm == "Map" {
						pt = c.makeMapType(c.tAny, c.tAny)
					} else if nm == "Set" {
						pt = c.makeSetType(c.tAny)
					} else {
						pt = c.internNominal(nm, c.tObject, c.tAny)
					}
				default:
					return 0, false
				}
			case ast.KindPropertyAccessExpression:
				pa := initNode.AsPropertyAccessExpression()
				if !ast.IsIdentifier(pa.Expression) || !ast.IsIdentifier(pa.Name()) {
					return 0, false
				}
				recvName := pa.Expression.Text()
				propName := pa.Name().Text()
				var recvTID uint32
				var hasRecv bool
				for pi2, pp := range params {
					if pp == p {
						break
					}
					if ast.IsIdentifier(pp.Name()) && pp.Name().Text() == recvName && pi2 < len(pTIDs) {
						recvTID = pTIDs[pi2]
						hasRecv = true
						break
					}
				}
				if !hasRecv {
					return 0, false
				}
				var okP bool
				pt, okP = c.lookupProp(recvTID, propName)
				if !okP {
					return 0, false
				}
			case ast.KindBinaryExpression:
				be := initNode.AsBinaryExpression()
				switch be.OperatorToken.Kind {
				case ast.KindMinusToken, ast.KindAsteriskToken, ast.KindSlashToken, ast.KindPercentToken:
					pt = c.tNumber
				default:
					return 0, false
				}
			case ast.KindObjectLiteralExpression:
				if len(initNode.Properties()) == 0 {
					if p.Name().Kind == ast.KindObjectBindingPattern {
						var ok bool
						pt, ok = c.defaultBindingRecord(p.Name())
						if !ok {
							return 0, false
						}
					} else {
						pt = c.addRecord(nil, nil, nil)
					}
				} else {
					return 0, false
				}
			case ast.KindArrowFunction, ast.KindFunctionExpression:
				if f != c.file {
					return 0, false
				}
				ctx := &irFuncCtx{c: c, prog: new(stmtProgram), nextSlot: new(uint32)}
				var ok bool
				pt, ok = ctx.lowerFuncExpr(initNode, depth+1)
				if !ok {
					return 0, false
				}
			case ast.KindIdentifier:
				idName := initNode.Text()
				if idName == "Infinity" || idName == "NaN" {
					pt = c.tNumber
				} else if mt, okM := c.moduleVals[idName]; okM {
					pt = mt
				} else if sym := f.Locals[idName]; sym != nil && len(sym.Declarations) == 1 {
					var okD bool
					pt, okD = c.resolveDeclValueType(f, sym.Declarations[0])
					if !okD {
						return 0, false
					}
				} else {
					return 0, false
				}
			case ast.KindCallExpression:
				ce := initNode.AsCallExpression()
				if ast.IsPropertyAccessExpression(ce.Expression) && ast.IsIdentifier(ce.Expression.AsPropertyAccessExpression().Expression) &&
					ce.Expression.AsPropertyAccessExpression().Expression.Text() == "Math" &&
					(f.Locals == nil || f.Locals["Math"] == nil) {
					switch ce.Expression.AsPropertyAccessExpression().Name().Text() {
					case "floor", "ceil", "round", "trunc", "abs", "sign", "sqrt", "cbrt", "clz32", "fround",
						"exp", "log", "log2", "log10", "sin", "cos", "tan", "min", "max", "hypot", "pow", "imul", "atan2", "random":
						pt = c.tNumber
					}
					if pt == c.tNumber {
						break
					}
				}
				if !ast.IsIdentifier(ce.Expression) {
					return 0, false
				}
				calleeName := ce.Expression.Text()
				var fnT uint32
				var okFn bool
				if f == c.file {
					if mt, okM := c.moduleVals[calleeName]; okM {
						fnT, okFn = mt, true
					}
				}
				if !okFn && f.Locals != nil {
					if sym := f.Locals[calleeName]; sym != nil && len(sym.Declarations) == 1 {
						fnT, okFn = c.resolveDeclValueType(f, sym.Declarations[0])
					}
				}
				if !okFn || int(fnT) >= len(c.arena.kinds) || c.arena.kinds[fnT] != tkFunction {
					return 0, false
				}
				pt = c.arena.elems[c.arena.dataA[fnT]+c.arena.dataB[fnT]]
			default:
				return 0, false
			}
		} else if c.jsxAlias != nil && sigNode.Kind == ast.KindMethodDeclaration && p.Name().Kind == ast.KindObjectBindingPattern && len(p.Name().AsBindingPattern().Elements.Nodes) == 0 {
			pt = c.addRecord(nil, nil, nil)
		} else {
			return 0, false
		}
		if pd.DotDotDotToken != nil {
			if p.Type() != nil && p.Type().Kind == ast.KindInferType && int(pt) < len(c.arena.kinds) && c.arena.kinds[pt] == tkTypeParam && c.arena.dataB[pt] == invalidIRID {
				c.arena.patchDataB(pt, c.arena.addNode(tkArray, 0, 0, c.tAny, 0))
			}
			if int(pt) < len(c.arena.kinds) && c.arena.kinds[pt] == tkTuple {
				// Unpack tuple rest parameter `...args: [A, B?]` or variadic `[...M, H]` into parameters.
				tst, tcnt := c.arena.dataA[pt], c.arena.dataB[pt]
				if c.arena.flags[pt]&flagRest != 0 {
					hasRest = true
					var restParts []uint32
					for ti := uint32(0); ti < tcnt; ti++ {
						el := c.arena.elems[tst+ti]
						if int(el) < len(c.arena.kinds) && c.arena.kinds[el] == tkArray {
							restParts = append(restParts, c.arena.dataA[el])
						} else if int(el) < len(c.arena.kinds) && c.arena.kinds[el] == tkTypeParam &&
							c.arena.dataB[el] != invalidIRID && int(c.arena.dataB[el]) < len(c.arena.kinds) &&
							c.arena.kinds[c.arena.dataB[el]] == tkArray {
							restParts = append(restParts, c.arena.dataA[c.arena.dataB[el]])
						} else {
							restParts = append(restParts, el)
						}
					}
					if len(restParts) > 0 {
						pTIDs = append(pTIDs, c.addUnion(restParts...))
					} else {
						pTIDs = append(pTIDs, c.tAny)
					}
					continue
				}
				tHasOpt := c.arena.flags[pt]&flagOptional != 0
				tMinReq := uint64(tcnt)
				if tHasOpt {
					tMinReq = c.arena.masks[pt]
				}
				for ti := uint32(0); ti < tcnt; ti++ {
					pTIDs = append(pTIDs, c.arena.elems[tst+ti])
				}
				req += tMinReq
				continue
			}
			hasRest = true
			if int(pt) < len(c.arena.kinds) {
				pk := c.arena.kinds[pt]
				if pk == tkArray {
					pt = c.arena.dataA[pt]
				} else if pk == tkTypeParam && c.arena.dataB[pt] != invalidIRID && int(c.arena.dataB[pt]) < len(c.arena.kinds) && c.arena.kinds[c.arena.dataB[pt]] == tkArray && c.arena.dataA[c.arena.dataB[pt]] != c.tAny {
					pt = c.arena.dataA[c.arena.dataB[pt]]
				} else if pk != tkAny && pk != tkTypeParam && pk != tkUnion && pk != tkIntersection {
					return 0, false
				}
			}
		} else if p.QuestionToken() != nil || p.Initializer() != nil {
			pt = c.addUnion(pt, c.tUndefined)
		} else {
			req++
		}
		pTIDs = append(pTIDs, pt)
	}
	// 末尾に明示的なvoidを含む引数は省略できる。
	if req > 0 && req == uint64(len(pTIDs)) && !hasRest {
		last := pTIDs[req-1]
		if last == c.tVoid || c.arena.kinds[last] == tkUnion && slices.Contains(c.arena.elems[c.arena.dataA[last]:c.arena.dataA[last]+c.arena.dataB[last]], c.tVoid) {
			req--
		}
	}
	rt := c.tVoid
	if retNode != nil {
		if retNode.Kind == ast.KindTypePredicate {
			pn := retNode.AsTypePredicateNode().ParameterName
			if pn == nil {
				return 0, false
			}
			if pn.Kind != ast.KindThisType {
				if !ast.IsIdentifier(pn) {
					return 0, false
				}
				found := false
				for _, p := range params {
					if ast.IsIdentifier(p.Name()) && p.Name().Text() == pn.Text() {
						found = true
						break
					}
				}
				if !found {
					return 0, false
				}
			}
		}
		var ok bool
		rt, ok = c.lowerTypeNode(f, retNode, depth+1)
		if !ok {
			return 0, false
		}
	} else if sigNode.Body() != nil && ast.IsBlock(sigNode.Body()) {
		if inferred, ok := c.inferBlockReturnType(f, sigNode, depth); ok {
			rt = inferred
		}
	}
	fnTID := c.addFuncType(pTIDs, req, rt, hasRest)
	if sigNode.Kind == ast.KindMethodSignature || sigNode.Kind == ast.KindMethodDeclaration {
		c.arena.addFlags(fnTID, flagMethod)
	}
	if len(ownTPs) > 0 {
		if c.fnTypeParams == nil {
			c.fnTypeParams = make(map[uint32][]uint32)
		}
		c.fnTypeParams[fnTID] = ownTPs
		// Tの推論元が第1引数だけなら、呼び出し後に制約より具体的なプロパティを復元できる。
		if len(ownTPs) == 1 && req > 0 && !hasRest && len(pTIDs) > 0 && pTIDs[0] == ownTPs[0] && c.readonlyResult(f, retNode, tps[0].Name().Text()) {
			unique := true
			var usesParam func(*ast.Node) bool
			usesParam = func(n *ast.Node) bool {
				return (ast.IsIdentifier(n) && n.Text() == tps[0].Name().Text()) || n.ForEachChild(usesParam)
			}
			for _, p := range sigNode.Parameters()[1:] {
				if usesParam(p) {
					unique = false
					break
				}
			}
			if unique {
				if c.readonlyFirstArg == nil {
					c.readonlyFirstArg = make(map[uint32]bool)
				}
				c.readonlyFirstArg[fnTID] = true
			}
		}
	}
	if retNode != nil && retNode.Kind == ast.KindTypePredicate {
		if tpn := retNode.AsTypePredicateNode(); tpn.Type != nil {
			if pt, okP := c.lowerTypeNode(f, tpn.Type, depth+1); okP {
				c.predTargets[fnTID] = pt
				if len(tps) == 0 && len(sigNode.Parameters()) == 1 && tpn.AssertsModifier == nil && tpn.ParameterName != nil && ast.IsIdentifier(tpn.ParameterName) && ast.IsIdentifier(sigNode.Parameters()[0].Name()) && tpn.ParameterName.Text() == sigNode.Parameters()[0].Name().Text() {
					if c.firstArgPredicates == nil {
						c.firstArgPredicates = make(map[uint32]uint32)
					}
					c.firstArgPredicates[fnTID] = pt
				}
				if tpn.ParameterName != nil && tpn.ParameterName.Kind == ast.KindThisType {
					if c.thisPredTargets == nil {
						c.thisPredTargets = map[uint32]uint32{}
					}
					c.thisPredTargets[fnTID] = pt
				}
			}
		}
	}
	return fnTID, true
}

// 戻り値の推論では、末尾の分岐から関数の終端に抜ける場合を除外する。
func irEndsInReturn(n *ast.Node) bool {
	if n == nil {
		return false
	}
	switch n.Kind {
	case ast.KindReturnStatement:
		return true
	case ast.KindBlock:
		stmts := n.Statements()
		return len(stmts) != 0 && irEndsInReturn(stmts[len(stmts)-1])
	case ast.KindIfStatement:
		stmt := n.AsIfStatement()
		return irEndsInReturn(stmt.ThenStatement) && irEndsInReturn(stmt.ElseStatement)
	}
	return false
}

func (c *irModuleChecker) exitsBeforeBind(f *ast.SourceFile, stmt *ast.Node) bool {
	if ast.IsBlock(stmt) {
		body := stmt.Statements()
		if len(body) == 0 {
			return false
		}
		stmt = body[len(body)-1]
	}
	if stmt.Kind == ast.KindThrowStatement || stmt.Kind == ast.KindReturnStatement {
		return true
	}
	if !ast.IsExpressionStatement(stmt) || !ast.IsCallExpression(stmt.Expression()) || !ast.IsIdentifier(stmt.Expression().Expression()) {
		return false
	}
	name := stmt.Expression().Expression().Text()
	for n := stmt.Parent; n != nil && n.Kind != ast.KindSourceFile; n = n.Parent {
		if n.Locals()[name] != nil {
			return false
		}
	}
	sym := f.Locals[name]
	if sym == nil || len(sym.Declarations) != 1 {
		return false
	}
	d := sym.Declarations[0]
	return ast.IsFunctionDeclaration(d) && d.Type() != nil && d.Type().Kind == ast.KindNeverKeyword
}

func (c *irModuleChecker) inferBoundMethod(f *ast.SourceFile, sigNode, e *ast.Node, depth int) (uint32, bool) {
	ce := e.AsCallExpression()
	if f == nil || !ast.IsFunctionDeclaration(sigNode) || hasModifier(sigNode, ast.KindAsyncKeyword) || sigNode.AsFunctionDeclaration().AsteriskToken != nil {
		return 0, false
	}
	if ce.TypeArguments != nil || len(ce.Arguments.Nodes) != 1 || !ast.IsIdentifier(ce.Arguments.Nodes[0]) || !ast.IsIdentifier(ce.Expression.Expression()) {
		return 0, false
	}
	// 暗黙のundefinedを戻り値から落とさないよう、末尾の脱出を確認する。
	if !irEndsInReturn(sigNode.Body()) && !c.exitsBeforeBind(f, sigNode.Body()) {
		return 0, false
	}
	recv := ce.Arguments.Nodes[0].Text()
	local := ce.Expression.Expression().Text()
	if e.Parent == nil || e.Parent.Parent == nil {
		return 0, false
	}
	block := e.Parent.Parent
	if !ast.IsReturnStatement(e.Parent) || !ast.IsBlock(block) || len(block.Statements()) != 3 || block.Statements()[2] != e.Parent {
		return 0, false
	}
	// 同じブロックで取得し、存在を確認したメソッドを元の引数に束縛する。
	first, guard := block.Statements()[0], block.Statements()[1]
	if !ast.IsVariableStatement(first) || !ast.IsIfStatement(guard) {
		return 0, false
	}
	list := first.AsVariableStatement().DeclarationList
	decls := list.AsVariableDeclarationList().Declarations.Nodes
	if list.Flags&ast.NodeFlagsConst == 0 || len(decls) != 1 || !ast.IsIdentifier(decls[0].Name()) || decls[0].Name().Text() != local || decls[0].Type() != nil {
		return 0, false
	}
	init := decls[0].Initializer()
	if init == nil || !ast.IsPropertyAccessExpression(init) || !ast.IsIdentifier(init.Expression()) || init.Expression().Text() != recv || !ast.IsIdentifier(init.Name()) {
		return 0, false
	}
	cond := guard.AsIfStatement().Expression
	if cond.Kind != ast.KindPrefixUnaryExpression || cond.AsPrefixUnaryExpression().Operator != ast.KindExclamationToken || !ast.IsIdentifier(cond.AsPrefixUnaryExpression().Operand) || cond.AsPrefixUnaryExpression().Operand.Text() != local {
		return 0, false
	}
	if guard.AsIfStatement().ElseStatement != nil || !c.exitsBeforeBind(f, guard.AsIfStatement().ThenStatement) {
		return 0, false
	}
	for ancestor := block; ancestor != nil && ancestor != sigNode; ancestor = ancestor.Parent {
		if ancestor.Locals()[recv] != nil {
			return 0, false
		}
	}
	for _, param := range sigNode.Parameters() {
		if ast.IsIdentifier(param.Name()) && param.Name().Text() == recv && param.Type() != nil {
			obj, ok := c.lowerTypeNode(f, param.Type(), depth+1)
			if !ok {
				return 0, false
			}
			method, ok := c.lookupProp(obj, init.Name().Text())
			if !ok {
				return 0, false
			}
			method = c.stripNullish(method, irMaskNullish)
			if c.arena.kinds[method] == tkFunction && c.arena.flags[method]&flagMethod != 0 {
				return method, true
			}
		}
	}
	return 0, false
}

func (c *irModuleChecker) inferBlockReturnType(f *ast.SourceFile, sigNode *ast.Node, depth int) (uint32, bool) {
	if sigNode == nil || sigNode.Body() == nil || !ast.IsBlock(sigNode.Body()) {
		return 0, false
	}
	var inferRetExpr func(e *ast.Node) (uint32, bool)
	inferRetExpr = func(e *ast.Node) (uint32, bool) {
		if e == nil {
			return 0, false
		}
		e = ast.SkipParentheses(e)
		switch e.Kind {
		case ast.KindJsxElement, ast.KindJsxSelfClosingElement, ast.KindJsxFragment:
			if c.jsxAlias != nil && f == c.file {
				file := c.importFile[c.program.Options().JsxFactory]
				d, df := c.jsxAliasMember(file, c.jsxAlias, "Element")
				if d != nil {
					return c.lowerNamespaceMemberType(f, df, d, nil, depth+1)
				}
			}
		case ast.KindNullKeyword:
			return c.tNull, true
		case ast.KindNonNullExpression:
			if t, ok := inferRetExpr(e.Expression()); ok {
				return c.stripNullish(t, irMaskNullish), true
			}
		case ast.KindPropertyAccessExpression:
			pa := e.AsPropertyAccessExpression()
			if ast.IsIdentifier(pa.Name()) {
				if rt, okR := inferRetExpr(pa.Expression); okR {
					if pt, okP := c.lookupProp(rt, pa.Name().Text()); okP {
						return pt, true
					}
				}
			}
		case ast.KindNewExpression:
			ne := e.AsNewExpression()
			if ast.IsIdentifier(ne.Expression) {
				nm := ne.Expression.Text()
				if nm == "Date" {
					return c.lowerBuiltinTypeRef(f, "Date", nil, depth+1)
				}
				if (nm == "Set" || nm == "Map" || nm == "ReadableStream" || nm == "Promise") && ne.TypeArguments != nil && len(ne.TypeArguments.Nodes) > 0 {
					return c.lowerBuiltinTypeRef(f, nm, ne.TypeArguments.Nodes, depth+1)
				}
				if ne.TypeArguments != nil && len(ne.TypeArguments.Nodes) > 0 {
					prevSubs := len(c.pendingConstraintSubs)
					if instT, okI := c.resolveDeclaredType(f, nm, ne.TypeArguments.Nodes, depth+1); okI {
						if len(c.pendingConstraintSubs) > prevSubs {
							c.pendingConstraintSubs = c.pendingConstraintSubs[:prevSubs]
						}
						return instT, true
					}
					c.pendingConstraintSubs = c.pendingConstraintSubs[:prevSubs]
				}
			}
		case ast.KindIdentifier:
			if e.Text() == "undefined" {
				return c.tUndefined, true
			}
			for _, p := range sigNode.Parameters() {
				if p.Name() != nil && ast.IsIdentifier(p.Name()) && p.Name().Text() == e.Text() && p.Type() != nil {
					if pt, okP := c.lowerTypeNode(f, p.Type(), depth+1); okP {
						return pt, true
					}
				}
			}
			var foundVar *ast.Node
			var foundFn *ast.Node
			var findLocal func(n *ast.Node)
			findLocal = func(n *ast.Node) {
				if n == nil || foundVar != nil || foundFn != nil {
					return
				}
				if n.Kind == ast.KindVariableDeclaration && ast.IsIdentifier(n.Name()) && n.Name().Text() == e.Text() {
					foundVar = n
					return
				}
				if n.Kind == ast.KindFunctionDeclaration && n != sigNode && n.Name() != nil && ast.IsIdentifier(n.Name()) && n.Name().Text() == e.Text() {
					foundFn = n
					return
				}
				if n != sigNode.Body() && (n.Kind == ast.KindFunctionDeclaration || n.Kind == ast.KindFunctionExpression || n.Kind == ast.KindArrowFunction || n.Kind == ast.KindMethodDeclaration) {
					return
				}
				n.ForEachChild(func(ch *ast.Node) bool {
					findLocal(ch)
					return foundVar != nil || foundFn != nil
				})
			}
			findLocal(sigNode.Body())
			for anc := sigNode.Parent; anc != nil && foundVar == nil && foundFn == nil && !ast.IsSourceFile(anc); anc = anc.Parent {
				if ast.IsBlock(anc) {
					for _, st := range anc.Statements() {
						if st.Kind == ast.KindVariableStatement {
							for _, d := range st.AsVariableStatement().DeclarationList.AsVariableDeclarationList().Declarations.Nodes {
								if ast.IsIdentifier(d.Name()) && d.Name().Text() == e.Text() {
									foundVar = d
									break
								}
							}
						} else if st.Kind == ast.KindFunctionDeclaration && st != sigNode && st.Name() != nil && ast.IsIdentifier(st.Name()) && st.Name().Text() == e.Text() {
							foundFn = st
						}
						if foundVar != nil || foundFn != nil {
							break
						}
					}
				}
			}
			if foundVar != nil {
				if foundVar.Type() != nil {
					if vt, okV := c.lowerTypeNode(f, foundVar.Type(), depth+1); okV {
						return vt, true
					}
				} else if foundVar.Initializer() != nil {
					if vt, okV := inferRetExpr(foundVar.Initializer()); okV {
						return vt, true
					}
				}
			} else if foundFn != nil {
				if ft, okF := c.lowerSignatureTypeBound(f, foundFn, foundFn.Type(), depth+1, true); okF {
					return ft, true
				}
			}
			if f != nil && f.Locals != nil {
				if f == c.file && c.imported[e.Text()] != nil && !c.importTypeOnly[e.Text()] {
					if vt, ok := c.resolveDeclValueType(c.importFile[e.Text()], c.imported[e.Text()]); ok {
						return vt, true
					}
				}
				if sym := f.Locals[e.Text()]; sym != nil {
					for _, d := range sym.Declarations {
						if d.Kind == ast.KindVariableDeclaration && d.Initializer() != nil {
							if vt, ok := c.resolveDeclValueType(f, d); ok {
								return vt, true
							}
						}
					}
				}
			}
		case ast.KindAsExpression:
			ae := e.AsAsExpression()
			if ae.Type.Kind == ast.KindTypeReference && ast.IsIdentifier(ae.Type.AsTypeReferenceNode().TypeName) && ae.Type.AsTypeReferenceNode().TypeName.Text() == "const" {
				if ct, okC := c.lowerConstValueExpr(f, ae.Expression, 0); okC {
					return ct, true
				}
				inner := ast.SkipParentheses(ae.Expression)
				if inner.Kind == ast.KindObjectLiteralExpression {
					var oKeys, oTIDs []uint32
					var oFlags []uint8
					allOK := true
					for _, prop := range inner.Properties() {
						switch prop.Kind {
						case ast.KindShorthandPropertyAssignment:
							if vt, okV := inferRetExpr(prop.Name()); okV {
								oKeys = append(oKeys, c.internKey(prop.Name().Text()))
								oTIDs = append(oTIDs, vt)
								oFlags = append(oFlags, flagReadonly)
							} else {
								allOK = false
							}
						case ast.KindPropertyAssignment:
							pa := prop.AsPropertyAssignment()
							if pa.Name() != nil && (ast.IsIdentifier(pa.Name()) || ast.IsStringLiteral(pa.Name())) {
								var vt uint32
								var okV bool
								initE := ast.SkipParentheses(pa.Initializer)
								switch initE.Kind {
								case ast.KindTrueKeyword:
									vt, okV = c.addBoolLiteral(true), true
								case ast.KindFalseKeyword:
									vt, okV = c.addBoolLiteral(false), true
								case ast.KindStringLiteral, ast.KindNoSubstitutionTemplateLiteral:
									vt, okV = c.addStringLiteral(initE.Text()), true
								case ast.KindNumericLiteral:
									vt, okV = c.addNumberLiteral(initE.Text()), true
								default:
									vt, okV = inferRetExpr(pa.Initializer)
								}
								if okV {
									oKeys = append(oKeys, c.internKey(pa.Name().Text()))
									oTIDs = append(oTIDs, vt)
									oFlags = append(oFlags, flagReadonly)
								} else {
									allOK = false
								}
							} else {
								allOK = false
							}
						default:
							allOK = false
						}
						if !allOK {
							break
						}
					}
					if allOK && len(oKeys) > 0 {
						return c.addRecordKeys(oKeys, oTIDs, oFlags), true
					}
				}
				return inferRetExpr(ae.Expression)
			}
			return c.lowerTypeNode(f, ae.Type, depth+1)
		case ast.KindTrueKeyword, ast.KindFalseKeyword, ast.KindPrefixUnaryExpression:
			if e.Kind == ast.KindPrefixUnaryExpression && e.AsPrefixUnaryExpression().Operator != ast.KindExclamationToken {
				return 0, false
			}
			return c.tBoolean, true
		case ast.KindStringLiteral, ast.KindNoSubstitutionTemplateLiteral, ast.KindTemplateExpression:
			return c.tString, true
		case ast.KindNumericLiteral:
			return c.tNumber, true
		case ast.KindConditionalExpression:
			ce := e.AsConditionalExpression()
			t1, ok1 := inferRetExpr(ce.WhenTrue)
			t2, ok2 := inferRetExpr(ce.WhenFalse)
			if ok1 && ok2 {
				return c.addUnion(t1, t2), true
			}
		case ast.KindElementAccessExpression:
			ea := e.AsElementAccessExpression()
			if ast.IsIdentifier(ea.Expression) && f != nil && f.Locals != nil {
				if sym := f.Locals[ea.Expression.Text()]; sym != nil {
					for _, d := range sym.Declarations {
						if d.Kind == ast.KindVariableDeclaration && d.Type() != nil {
							if vt, ok := c.lowerTypeNode(f, d.Type(), depth+1); ok {
								if el, okV := c.collectIndexedValues(vt, 0); okV {
									return el, true
								}
							}
						}
					}
				}
			}
		case ast.KindBinaryExpression:
			switch e.AsBinaryExpression().OperatorToken.Kind {
			case ast.KindQuestionQuestionToken:
				l, okL := inferRetExpr(e.AsBinaryExpression().Left)
				r, okR := inferRetExpr(e.AsBinaryExpression().Right)
				if okL && okR {
					return c.addUnion(c.stripNullish(l, irMaskNullish), r), true
				}
			case ast.KindAmpersandAmpersandToken, ast.KindBarBarToken:
				l, okL := inferRetExpr(e.AsBinaryExpression().Left)
				r, okR := inferRetExpr(e.AsBinaryExpression().Right)
				if okL && okR && l == c.tBoolean && r == c.tBoolean {
					return l, true
				}
			case ast.KindEqualsEqualsToken, ast.KindExclamationEqualsToken, ast.KindEqualsEqualsEqualsToken, ast.KindExclamationEqualsEqualsToken,
				ast.KindLessThanToken, ast.KindGreaterThanToken, ast.KindLessThanEqualsToken, ast.KindGreaterThanEqualsToken,
				ast.KindInstanceOfKeyword, ast.KindInKeyword:
				return c.tBoolean, true
			}
		case ast.KindArrayLiteralExpression:
			ale := e.AsArrayLiteralExpression()
			var elemTypes []uint32
			allOK := true
			for _, el := range ale.Elements.Nodes {
				if el.Kind == ast.KindSpreadElement {
					if st, okS := inferRetExpr(el.Expression()); okS && int(st) < len(c.arena.kinds) && c.arena.kinds[st] == tkArray {
						elemTypes = append(elemTypes, c.arena.dataA[st])
					} else {
						allOK = false
						break
					}
				} else if et, okE := inferRetExpr(el); okE {
					elemTypes = append(elemTypes, et)
				} else {
					allOK = false
					break
				}
			}
			if allOK && len(elemTypes) > 0 {
				return c.arena.addNode(tkArray, 0, 0, c.addUnion(elemTypes...), 0), true
			}
		case ast.KindObjectLiteralExpression:
			var oKeys, oTIDs, spreadTypes []uint32
			var oFlags []uint8
			allOK := true
			for _, prop := range e.Properties() {
				switch prop.Kind {
				case ast.KindSpreadAssignment:
					if st, okS := inferRetExpr(prop.Expression()); okS {
						spreadTypes = append(spreadTypes, st)
					} else {
						allOK = false
					}
				case ast.KindShorthandPropertyAssignment:
					nm := prop.Name().Text()
					if vt, okV := inferRetExpr(prop.Name()); okV {
						oKeys = append(oKeys, c.internKey(nm))
						oTIDs = append(oTIDs, vt)
						oFlags = append(oFlags, 0)
					} else {
						allOK = false
					}
				case ast.KindPropertyAssignment:
					pa := prop.AsPropertyAssignment()
					if pa.Name() != nil && (ast.IsIdentifier(pa.Name()) || ast.IsStringLiteral(pa.Name())) {
						if vt, okV := inferRetExpr(pa.Initializer); okV {
							oKeys = append(oKeys, c.internKey(pa.Name().Text()))
							oTIDs = append(oTIDs, vt)
							oFlags = append(oFlags, 0)
						} else {
							allOK = false
						}
					} else {
						allOK = false
					}
				default:
					allOK = false
				}
				if !allOK {
					break
				}
			}
			if allOK && (len(oKeys) > 0 || len(spreadTypes) > 0) {
				if len(spreadTypes) == 0 {
					return c.addRecordKeys(oKeys, oTIDs, oFlags), true
				}
				rec := c.addRecordKeys(oKeys, oTIDs, oFlags)
				if len(oKeys) == 0 {
					return c.addIntersection(spreadTypes...), true
				}
				return c.addIntersection(append(spreadTypes, rec)...), true
			}
		case ast.KindArrowFunction, ast.KindFunctionExpression:
			if ft, okF := c.lowerSignatureTypeBound(f, e, e.Type(), depth+1, true); okF {
				if e.Type() == nil && hasModifier(e, ast.KindAsyncKeyword) && int(ft) < len(c.arena.kinds) && c.arena.kinds[ft] == tkFunction {
					fst, fcnt := c.arena.dataA[ft], c.arena.dataB[ft]
					ret := c.arena.elems[fst+fcnt]
					if !(int(ret) < len(c.arena.kinds) && c.arena.kinds[ret] == tkNominal && c.arena.dataA[ret] == c.nominals["Promise"]) {
						pSlice := make([]uint32, fcnt)
						copy(pSlice, c.arena.elems[fst:fst+fcnt])
						ft = c.addFuncType(pSlice, c.arena.masks[ft], c.internNominal("Promise", invalidIRID, ret), c.arena.flags[ft]&flagRest != 0)
					}
				}
				return ft, true
			}
		case ast.KindCallExpression:
			ce := e.AsCallExpression()
			if ast.IsPropertyAccessExpression(ce.Expression) && ast.IsIdentifier(ce.Expression.Expression()) && ce.Expression.Expression().Text() == "Object" && ast.IsIdentifier(ce.Expression.Name()) && ce.Expression.Name().Text() == "assign" && ce.Arguments != nil && len(ce.Arguments.Nodes) >= 1 {
				if t0, ok0 := inferRetExpr(ce.Arguments.Nodes[0]); ok0 {
					return t0, true
				}
			}
			if ast.IsIdentifier(ce.Expression) && f != nil && f.Locals != nil {
				var targetDecl *ast.Node
				targetFile := f
				if sym := f.Locals[ce.Expression.Text()]; sym != nil && len(sym.Declarations) == 1 && sym.Declarations[0] != sigNode {
					d := sym.Declarations[0]
					if ast.IsImportSpecifier(d) && d.Parent != nil && d.Parent.Parent != nil && d.Parent.Parent.Parent != nil && ast.IsImportDeclaration(d.Parent.Parent.Parent) {
						if tf := c.localTarget(f, d.Parent.Parent.Parent.AsImportDeclaration().ModuleSpecifier); tf != nil {
							targetDecl, targetFile = c.resolveExportDecl(tf, originalName(d), 0)
						}
					} else {
						targetDecl = d
					}
				}
				if targetDecl != nil && targetDecl != sigNode {
					if ast.IsFunctionDeclaration(targetDecl) && ce.TypeArguments != nil && len(ce.TypeArguments.Nodes) > 0 && len(targetDecl.TypeParameters()) >= len(ce.TypeArguments.Nodes) {
						tps := targetDecl.TypeParameters()
						loweredArgs := make([]uint32, len(ce.TypeArguments.Nodes))
						okAll := true
						for i, ta := range ce.TypeArguments.Nodes {
							var okA bool
							loweredArgs[i], okA = c.lowerTypeNode(f, ta, depth+1)
							if !okA {
								okAll = false
								break
							}
						}
						if okAll {
							prevEnv := c.typeParamEnv
							newEnv := make(map[string]uint32, len(prevEnv)+len(tps))
							for k, v := range prevEnv {
								newEnv[k] = v
							}
							c.typeParamEnv = newEnv
							for i, tp := range tps {
								if i < len(loweredArgs) {
									newEnv[tp.Name().Text()] = loweredArgs[i]
								} else if tp.AsTypeParameterDeclaration().DefaultType != nil {
									if dt, okD := c.lowerTypeNode(targetFile, tp.AsTypeParameterDeclaration().DefaultType, depth+1); okD {
										newEnv[tp.Name().Text()] = dt
									}
								}
							}
							ft, okF := c.lowerSignatureTypeBound(targetFile, targetDecl, targetDecl.Type(), depth+1, false)
							c.typeParamEnv = prevEnv
							if okF && int(ft) < len(c.arena.kinds) && c.arena.kinds[ft] == tkFunction {
								return c.arena.elems[c.arena.dataA[ft]+c.arena.dataB[ft]], true
							}
						}
					} else if ce.TypeArguments == nil || len(ce.TypeArguments.Nodes) == 0 {
						if ft, okF := c.resolveDeclValueType(targetFile, targetDecl); okF && int(ft) < len(c.arena.kinds) && c.arena.kinds[ft] == tkFunction {
							retT := c.arena.elems[c.arena.dataA[ft]+c.arena.dataB[ft]]
							if ast.IsFunctionDeclaration(targetDecl) && len(targetDecl.TypeParameters()) >= 1 && ce.Arguments != nil && len(ce.Arguments.Nodes) >= 1 && ce.Arguments.Nodes[0].Kind == ast.KindObjectLiteralExpression {
								objLit := ce.Arguments.Nodes[0]
								var oKeys, oTIDs []uint32
								var oFlags []uint8
								allOK := true
								for _, prop := range objLit.Properties() {
									if prop.Kind == ast.KindMethodDeclaration && prop.Name() != nil && ast.IsIdentifier(prop.Name()) {
										mRet := c.tAny
										if prop.Type() != nil {
											if rt, okR := c.lowerTypeNode(f, prop.Type(), depth+1); okR {
												mRet = rt
											}
										} else if inf, okI := c.inferBlockReturnType(f, prop, depth+1); okI {
											mRet = inf
										}
										var mp []uint32
										for _, p := range prop.Parameters() {
											if p.Type() != nil {
												if pt, okP := c.lowerTypeNode(f, p.Type(), depth+1); okP {
													mp = append(mp, pt)
													continue
												}
											}
											mp = append(mp, c.tAny)
										}
										oKeys = append(oKeys, c.internKey(prop.Name().Text()))
										oTIDs = append(oTIDs, c.addFuncType(mp, uint64(len(mp)), mRet, false))
										oFlags = append(oFlags, 0)
									} else {
										allOK = false
										break
									}
								}
								if allOK && len(oKeys) > 0 {
									objRec := c.addRecordKeys(oKeys, oTIDs, oFlags)
									subst := map[uint32]uint32{}
									if c.arena.dataB[ft] >= 1 {
										p0 := c.arena.elems[c.arena.dataA[ft]]
										if int(p0) < len(c.arena.kinds) && c.arena.kinds[p0] == tkTypeParam {
											subst[p0] = objRec
										}
									}
									if len(subst) > 0 {
										retT = c.substType(retT, subst, 0)
									}
								}
							} else if ast.IsFunctionDeclaration(targetDecl) && len(targetDecl.TypeParameters()) >= 1 && ce.Arguments != nil && len(ce.Arguments.Nodes) >= 1 {
								subst := map[uint32]uint32{}
								fcnt := int(c.arena.dataB[ft])
								fst := c.arena.dataA[ft]
								for ai, arg := range ce.Arguments.Nodes {
									if ai >= fcnt {
										break
									}
									pt := c.arena.elems[fst+uint32(ai)]
									if at, okA := inferRetExpr(arg); okA && int(pt) < len(c.arena.kinds) && int(at) < len(c.arena.kinds) {
										if c.arena.kinds[pt] == tkTypeParam {
											subst[pt] = at
										} else if c.arena.kinds[pt] == tkArray && c.arena.kinds[at] == tkArray {
											pe := c.arena.dataA[pt]
											if int(pe) < len(c.arena.kinds) && c.arena.kinds[pe] == tkTypeParam {
												subst[pe] = c.arena.dataA[at]
											}
										}
									}
								}
								if len(subst) > 0 {
									if len(targetDecl.TypeParameters()) == 1 && len(subst) == 1 {
										var rep uint32
										for _, v := range subst {
											rep = v
										}
										if int(retT) < len(c.arena.kinds) && c.arena.kinds[retT] == tkArray {
											rel := c.arena.dataA[retT]
											if int(rel) < len(c.arena.kinds) && c.arena.kinds[rel] == tkTypeParam && subst[rel] == 0 {
												subst[rel] = rep
											}
										}
									}
									retT = c.substType(retT, subst, 0)
								}
							}
							return retT, true
						}
					}
				}
			}
			if ast.IsPropertyAccessExpression(ce.Expression) && ast.IsIdentifier(ce.Expression.Name()) {
				mName := ce.Expression.Name().Text()
				if mName == "map" {
					return c.inferGuardedMap(f, sigNode, e)
				}
				if mName == "bind" {
					return c.inferBoundMethod(f, sigNode, e, depth)
				}
				if mName == "now" && ast.IsIdentifier(ce.Expression.Expression()) && len(ce.Arguments.Nodes) == 0 &&
					ce.TypeArguments == nil && c.names.globals != nil && ast.IsFunctionDeclaration(sigNode) &&
					!hasModifier(sigNode, ast.KindAsyncKeyword) && sigNode.AsFunctionDeclaration().AsteriskToken == nil {
					recv := ce.Expression.Expression().Text()
					g := c.names.globals
					if (recv == "Date" && g.unmodified("DateConstructor") ||
						recv == "performance" && g.dom[recv] != nil && g.unmodified("Performance")) &&
						g.unmodified(recv) && irEndsInReturn(sigNode.Body()) {
						for p := e.Parent; p != nil; p = p.Parent {
							if p.Locals()[recv] != nil {
								return 0, false
							}
						}
						return c.tNumber, true
					}
				}
				if mName == "isFinite" && ast.IsIdentifier(ce.Expression.Expression()) && ce.Expression.Expression().Text() == "Number" {
					return c.tBoolean, true
				}
				if mName == "call" && ast.IsPropertyAccessExpression(ce.Expression.Expression()) {
					innerPA := ce.Expression.Expression().AsPropertyAccessExpression()
					if ast.IsIdentifier(innerPA.Name()) && innerPA.Name().Text() == "toString" {
						return c.tString, true
					}
				}
				if mName == "slice" {
					if innerT, okI := inferRetExpr(ce.Expression.Expression()); okI && int(innerT) < len(c.arena.kinds) && c.arena.kinds[innerT] == tkArray {
						return c.arena.addNode(tkArray, 0, 0, c.arena.dataA[innerT], 0), true
					}
				}
				if mName == "filter" && ast.IsCallExpression(ce.Expression.Expression()) {
					if innerT, okI := inferRetExpr(ce.Expression.Expression()); okI {
						return innerT, true
					}
				}
				if mName == "pipeThrough" && ce.Arguments != nil && len(ce.Arguments.Nodes) >= 1 {
					arg0 := ce.Arguments.Nodes[0]
					if arg0.Kind == ast.KindNewExpression && ast.IsIdentifier(arg0.Expression()) && arg0.Expression().Text() == "TextEncoderStream" {
						return c.lowerBuiltinTypeRef(f, "ReadableStream", nil, depth+1)
					}
					if trT, okT := inferRetExpr(arg0); okT {
						if outR, okOut := c.lookupProp(trT, "readable"); okOut {
							return outR, true
						}
					}
				}
				if mName == "getOwnPropertySymbols" && ast.IsIdentifier(ce.Expression.Expression()) && ce.Expression.Expression().Text() == "Object" {
					return c.arena.addNode(tkArray, 0, 0, c.tSymbol, 0), true
				}
				if rt, okR := inferRetExpr(ce.Expression.Expression()); okR {
					if mt, okM := c.lookupProp(rt, mName); okM && int(mt) < len(c.arena.kinds) && c.arena.kinds[mt] == tkFunction {
						return c.arena.elems[c.arena.dataA[mt]+c.arena.dataB[mt]], true
					}
				}
			}
		}
		return 0, false
	}
	var retParts []uint32
	hasBareReturn := false
	allInferred := true
	var scanRets func(n *ast.Node)
	scanRets = func(n *ast.Node) {
		if n == nil || !allInferred {
			return
		}
		if n.Kind == ast.KindReturnStatement {
			re := n.AsReturnStatement().Expression
			if re == nil {
				hasBareReturn = true
				return
			}
			if t, ok := inferRetExpr(re); ok {
				retParts = append(retParts, t)
			} else {
				allInferred = false
			}
			return
		}
		if n.Kind == ast.KindFunctionDeclaration || n.Kind == ast.KindFunctionExpression || n.Kind == ast.KindArrowFunction || n.Kind == ast.KindMethodDeclaration || n.Kind == ast.KindGetAccessor || n.Kind == ast.KindSetAccessor {
			return
		}
		n.ForEachChild(func(ch *ast.Node) bool {
			scanRets(ch)
			return !allInferred
		})
	}
	scanRets(sigNode.Body())
	if allInferred && len(retParts) > 0 {
		if hasBareReturn {
			retParts = append(retParts, c.tUndefined)
		}
		return c.addUnion(retParts...), true
	}
	if allInferred && hasBareReturn {
		return c.tVoid, true
	}
	return 0, false
}

func (c *irModuleChecker) omitRecordKeys(tid uint32, omitted []uint32) uint32 {
	omitSet := make(map[uint32]bool, len(omitted))
	for _, k := range omitted {
		omitSet[k] = true
	}
	var pKeys []uint32
	var pTypes []uint32
	var pFlags []uint8
	seen := map[uint32]bool{}
	var collect func(t uint32, d int)
	collect = func(t uint32, d int) {
		if d > 8 || int(t) >= len(c.arena.kinds) {
			return
		}
		switch c.arena.kinds[t] {
		case tkRecord:
			st, cnt := c.arena.dataA[t], c.arena.dataB[t]
			for i := uint32(0); i < cnt; i++ {
				k := c.arena.propKeys[st+i]
				if omitSet[k] || seen[k] {
					continue
				}
				seen[k] = true
				pKeys = append(pKeys, k)
				pTypes = append(pTypes, c.arena.propTypes[st+i])
				pFlags = append(pFlags, c.arena.propFlags[st+i])
			}
		case tkIntersection:
			st, cnt := c.arena.dataA[t], c.arena.dataB[t]
			for i := uint32(0); i < cnt; i++ {
				collect(c.arena.elems[st+i], d+1)
			}
		case tkNominal:
			if c.arena.dataB[t] != invalidIRID {
				collect(c.arena.dataB[t], d+1)
			}
		}
	}
	collect(tid, 0)
	if len(pKeys) == 0 {
		return c.addRecordKeys([]uint32{keyIndexString}, []uint32{c.tAny}, []uint8{0})
	}
	return c.addRecordKeys(pKeys, pTypes, pFlags)
}

func (c *irModuleChecker) substType(t uint32, subst map[uint32]uint32, d int) uint32 {
	if len(subst) == 0 || d > 12 || int(t) >= len(c.arena.kinds) {
		return t
	}
	if rep, ok := subst[t]; ok {
		return rep
	}
	memo := c.substMemo
	c.substMemo = nil
	if memo == nil {
		memo = make(map[uint32]uint32, 16)
	} else {
		clear(memo)
	}
	result := c.substTypeMemo(t, subst, memo, d)
	c.substMemo = memo
	return result
}

func (c *irModuleChecker) substTypeMemo(t uint32, subst map[uint32]uint32, memo map[uint32]uint32, d int) uint32 {
	if d > 12 || int(t) >= len(c.arena.kinds) {
		return t
	}
	if rep, ok := subst[t]; ok {
		return rep
	}
	if cached, ok := memo[t]; ok {
		return cached
	}
	memo[t] = t
	res := t
	switch c.arena.kinds[t] {
	case tkArray:
		ne := c.substTypeMemo(c.arena.dataA[t], subst, memo, d+1)
		if ne != c.arena.dataA[t] {
			res = c.arena.addNode(tkArray, c.arena.flags[t], 0, ne, 0)
		}
	case tkNominal:
		ta := uint32(c.arena.masks[t])
		db := c.arena.dataB[t]
		nta, ndb := ta, db
		if ta != invalidIRID {
			nta = c.substTypeMemo(ta, subst, memo, d+1)
		}
		if db != invalidIRID && c.arena.flags[t]&flagAlias != 0 {
			ndb = c.substTypeMemo(db, subst, memo, d+1)
		}
		if nta != ta || ndb != db {
			res = c.arena.addNode(tkNominal, c.arena.flags[t], uint64(nta), c.arena.dataA[t], ndb)
		}
	case tkRecord:
		rst, rcnt := c.arena.dataA[t], c.arena.dataB[t]
		var pTypes []uint32
		for i := uint32(0); i < rcnt; i++ {
			old := c.arena.propTypes[rst+i]
			if nt := c.substTypeMemo(old, subst, memo, d+1); nt != old {
				if pTypes == nil {
					pTypes = slices.Clone(c.arena.propTypes[rst : rst+rcnt])
				}
				pTypes[i] = nt
			}
		}
		if pTypes != nil {
			res = c.addRecordKeys(c.arena.propKeys[rst:rst+rcnt], pTypes, c.arena.propFlags[rst:rst+rcnt])
			memo[t] = res
			if inst := c.interfaceInstanceAt(t); inst.decl != nil {
				args := make([]uint32, len(inst.args))
				for i, x := range inst.args {
					args[i] = c.substTypeMemo(x, subst, memo, d+1)
				}
				c.setInterfaceInstance(res, &interfaceInstance{inst.decl, args})
			}
			for _, x := range c.interfaceBases[t] {
				c.interfaceBases[res] = append(c.interfaceBases[res], c.substTypeMemo(x, subst, memo, d+1))
			}
		}
	case tkUnion, tkIntersection, tkTuple, tkFunction:
		st, cnt := c.arena.dataA[t], c.arena.dataB[t]
		params := c.arena.elems[st : st+cnt]
		var nps []uint32
		for i, old := range params {
			if nt := c.substTypeMemo(old, subst, memo, d+1); nt != old {
				if nps == nil {
					nps = slices.Clone(params)
				}
				nps[i] = nt
			}
		}
		if c.arena.kinds[t] != tkFunction {
			if nps != nil {
				switch c.arena.kinds[t] {
				case tkUnion:
					res = c.addUnion(nps...)
				case tkIntersection:
					res = c.addIntersection(nps...)
				case tkTuple:
					nst := uint32(len(c.arena.elems))
					c.arena.elems = append(c.arena.elems, nps...)
					res = c.arena.addNode(tkTuple, c.arena.flags[t], c.arena.masks[t], nst, cnt)
				}
			}
			break
		}
		nret := c.substTypeMemo(c.arena.elems[st+cnt], subst, memo, d+1)
		if nps != nil || nret != c.arena.elems[st+cnt] {
			if nps == nil {
				nps = params
			}
			nf := c.addFuncType(nps, c.arena.masks[t], nret, c.arena.flags[t]&flagRest != 0)
			c.arena.addFlags(nf, c.arena.flags[t]&(flagMethod|flagAnyFunc))
			if tps := c.fnTypeParams[t]; len(tps) > 0 {
				c.fnTypeParams[nf] = tps
			}
			res = nf
		}
	}
	memo[t] = res
	return res
}

func (c *irModuleChecker) memberKeyID(f *ast.SourceFile, name *ast.Node) (uint32, bool) {
	if name == nil {
		return 0, false
	}
	if ast.IsIdentifier(name) || ast.IsStringLiteral(name) || ast.IsNumericLiteral(name) {
		return c.internKey(name.Text()), true
	}
	if name.Kind == ast.KindComputedPropertyName {
		expr := name.AsComputedPropertyName().Expression
		if expr == nil {
			return 0, false
		}
		if ast.IsIdentifier(expr) {
			idName := expr.Text()
			if f.Locals[idName] == nil && (f != c.file || (c.imported[idName] == nil && c.moduleVals[idName] == 0 && (c.currentFuncVars == nil || c.currentFuncVars[idName] == nil))) {
				if _, okG := c.lookupBuiltinGlobal(idName); !okG {
					return 0, false
				}
			}
			if f == c.file {
				c.importUsed[idName] = true
				if vt := c.moduleVals[idName]; vt != 0 && int(vt) < len(c.arena.kinds) && c.arena.kinds[vt] == tkLiteral &&
					(c.arena.masks[vt] == irMaskString || c.arena.masks[vt] == irMaskNumber) {
					return c.arena.dataA[vt], true
				}
			}
			if sym := f.Locals[idName]; sym != nil {
				for _, d := range sym.Declarations {
					if ast.IsVariableDeclaration(d) && d.Parent != nil && d.Parent.Flags&ast.NodeFlagsConst != 0 {
						init := d.AsVariableDeclaration().Initializer
						if init != nil && (ast.IsStringLiteral(init) || ast.IsNumericLiteral(init)) {
							return c.internKey(init.Text()), true
						}
					}
				}
			}
			return c.internKey("sym:" + idName), true
		}
		if ast.IsPropertyAccessExpression(expr) {
			pa := expr.AsPropertyAccessExpression()
			if ast.IsIdentifier(pa.Expression) && ast.IsIdentifier(pa.Name()) {
				nsName := pa.Expression.Text()
				propName := pa.Name().Text()
				if nsName != "Symbol" {
					var nsFile *ast.SourceFile
					if f == c.file {
						nsFile = c.namespaces[nsName]
					}
					if nsFile == nil && f.Locals[nsName] != nil && len(f.Locals[nsName].Declarations) > 0 {
						d := f.Locals[nsName].Declarations[0]
						if ast.IsNamespaceImport(d) && d.Parent != nil && d.Parent.Parent != nil && ast.IsImportDeclaration(d.Parent.Parent) {
							nsFile = c.localTarget(f, d.Parent.Parent.AsImportDeclaration().ModuleSpecifier)
						}
					}
					if nsFile != nil {
						d, _ := c.resolveExportDecl(nsFile, propName, 0)
						if d == nil {
							return 0, false
						}
						if ast.IsVariableDeclaration(d) && d.Parent != nil && d.Parent.Flags&ast.NodeFlagsConst != 0 {
							init := d.AsVariableDeclaration().Initializer
							if init != nil && (ast.IsStringLiteral(init) || ast.IsNumericLiteral(init)) {
								if f == c.file {
									c.importUsed[nsName] = true
								}
								return c.internKey(init.Text()), true
							}
						}
					}
				}
				if f == c.file {
					c.importUsed[nsName] = true
				}
				return c.internKey("sym:" + nsName + "." + propName), true
			}
		}
		if ast.IsStringLiteral(expr) || ast.IsNumericLiteral(expr) {
			return c.internKey(expr.Text()), true
		}
		if expr.Kind == ast.KindPrefixUnaryExpression {
			pu := expr.AsPrefixUnaryExpression()
			if pu.Operator == ast.KindMinusToken && pu.Operand != nil && pu.Operand.Kind == ast.KindNumericLiteral {
				return c.internKey("-" + pu.Operand.Text()), true
			}
			if pu.Operator == ast.KindPlusToken && pu.Operand != nil && pu.Operand.Kind == ast.KindNumericLiteral {
				return c.internKey(pu.Operand.Text()), true
			}
		}
	}
	return 0, false
}

// 型引数、this、計算されたキーに依存しないプロパティだけを共有する。
func closedRecordLiteral(n *ast.Node, remaining int) bool {
	if remaining == 0 {
		return false
	}
	for _, m := range n.Members() {
		if m.Kind != ast.KindPropertySignature || !ast.IsIdentifier(m.Name()) || m.Type() == nil {
			return false
		}
		switch m.Type().Kind {
		case ast.KindAnyKeyword, ast.KindUnknownKeyword, ast.KindStringKeyword, ast.KindNumberKeyword, ast.KindBooleanKeyword:
		case ast.KindTypeLiteral:
			if !closedRecordLiteral(m.Type(), remaining-1) {
				return false
			}
		default:
			return false
		}
	}
	return true
}

func (c *irModuleChecker) lowerMembers(f *ast.SourceFile, members []*ast.Node, depth int) (uint32, bool) {
	var keys, types [8]uint32
	var flags [8]uint8
	pKeys, pTIDs, pFlags := keys[:0], types[:0], flags[:0]
	methodIndex := map[uint32]int{}
	propSeen := map[uint32]bool{}
	var strIdxVal uint32 = invalidIRID
	for _, m := range members {
		switch m.Kind {
		case ast.KindPropertySignature:
			ps := m.AsPropertySignatureDeclaration()
			kid, ok := c.memberKeyID(f, ps.Name())
			if !ok {
				return 0, false
			}
			if _, method := methodIndex[kid]; method || propSeen[kid] {
				return 0, false
			}
			propSeen[kid] = true
			pt := c.tAny
			if ps.Type != nil {
				pt, ok = c.lowerTypeNode(f, ps.Type, depth+1)
				if !ok {
					return 0, false
				}
			}
			var fl uint8
			if ps.QuestionToken() != nil {
				fl |= flagOptional
				if !c.program.Options().ExactOptionalPropertyTypes.IsTrue() {
					pt = c.addUnion(pt, c.tUndefined)
				}
			}
			if hasModifier(m, ast.KindReadonlyKeyword) {
				fl |= flagReadonly
			}
			pKeys = append(pKeys, kid)
			pTIDs = append(pTIDs, pt)
			pFlags = append(pFlags, fl)
		case ast.KindMethodSignature:
			ms := m.AsMethodSignatureDeclaration()
			kid, ok := c.memberKeyID(f, ms.Name())
			if !ok {
				return 0, false
			}
			ft, ok := c.lowerSignatureType(f, m, ms.Type, depth+1)
			if !ok {
				return 0, false
			}
			var fl uint8
			if ms.QuestionToken() != nil {
				fl |= flagOptional
			}
			if propSeen[kid] {
				return 0, false
			}
			if idx, exists := methodIndex[kid]; exists {
				if pFlags[idx] != fl {
					return 0, false
				}
				pTIDs[idx] = c.addIntersection(pTIDs[idx], ft)
				continue
			}
			methodIndex[kid] = len(pKeys)
			pKeys = append(pKeys, kid)
			pTIDs = append(pTIDs, ft)
			pFlags = append(pFlags, fl)
		case ast.KindCallSignature:
			cs := m.AsCallSignatureDeclaration()
			ft, ok := c.lowerSignatureType(f, m, cs.Type, depth+1)
			if !ok {
				return 0, false
			}
			pKeys = append(pKeys, c.internKey("__call"))
			pTIDs = append(pTIDs, ft)
			pFlags = append(pFlags, 0)
		case ast.KindConstructSignature:
			cs := m.AsConstructSignatureDeclaration()
			ft, ok := c.lowerSignatureType(f, m, cs.Type, depth+1)
			if !ok {
				return 0, false
			}
			pKeys = append(pKeys, c.internKey("__new"))
			pTIDs = append(pTIDs, ft)
			pFlags = append(pFlags, 0)
		case ast.KindIndexSignature:
			isig := m.AsIndexSignatureDeclaration()
			params := m.Parameters()
			if len(params) != 1 || params[0].Type() == nil || isig.Type == nil {
				return 0, false
			}
			keyT, okK := c.lowerTypeNode(f, params[0].Type(), depth+1)
			if !okK || !c.arena.isSubtype(keyT, c.addUnion(c.tString, c.tNumber, c.tSymbol), 32) {
				return 0, false
			}
			var idxKey uint32
			if params[0].Type().Kind == ast.KindStringKeyword {
				idxKey = keyIndexString
			} else if params[0].Type().Kind == ast.KindNumberKeyword {
				idxKey = keyIndexNumber
			} else if isExactDollarTemplateIndex(params[0].Type()) {
				idxKey = keyIndexDollar
			} else if c.arena.isSubtype(c.tString, keyT, 32) {
				idxKey = keyIndexString
			}
			vt, ok := c.lowerTypeNode(f, isig.Type, depth+1)
			if !ok {
				return 0, false
			}
			if idxKey != 0 {
				if idxKey == keyIndexString {
					strIdxVal = vt
				}
				pKeys = append(pKeys, idxKey)
				pTIDs = append(pTIDs, vt)
				pFlags = append(pFlags, 0)
			}
		default:
			return 0, false
		}
	}
	if strIdxVal != invalidIRID {
		for i, k := range pKeys {
			if k != keyIndexString && k != keyIndexNumber && k != c.internKey("__call") && k != c.internKey("__new") {
				if !c.arena.isSubtype(pTIDs[i], strIdxVal, 32) {
					return 0, false
				}
			}
		}
	}
	if len(pKeys) > 0 && slices.Contains(pKeys, c.internKey("__call")) {
		callKey := c.internKey("__call")
		var callTIDs []uint32
		var restKeys, restTIDs []uint32
		var restFlags []uint8
		for i, k := range pKeys {
			if k == callKey {
				callTIDs = append(callTIDs, pTIDs[i])
			} else {
				restKeys = append(restKeys, k)
				restTIDs = append(restTIDs, pTIDs[i])
				restFlags = append(restFlags, pFlags[i])
			}
		}
		if len(callTIDs) > 0 {
			callT := c.addIntersection(callTIDs...)
			if len(restKeys) == 0 {
				return callT, true
			}
			return c.addIntersection(callT, c.addRecordKeys(restKeys, restTIDs, restFlags)), true
		}
	}
	return c.addRecordKeys(pKeys, pTIDs, pFlags), true
}

func (c *irModuleChecker) containsTypeParam(tid uint32) bool {
	return c.containsTypeParamDepth(tid, 0)
}

func (c *irModuleChecker) containsTypeParamDepth(tid uint32, depth int) bool {
	if depth > 16 || int(tid) >= len(c.arena.kinds) {
		return false
	}
	switch c.arena.kinds[tid] {
	case tkTypeParam:
		return true
	case tkArray:
		return c.containsTypeParamDepth(c.arena.dataA[tid], depth+1)
	case tkNominal:
		if arg := uint32(c.arena.masks[tid]); arg != invalidIRID && c.containsTypeParamDepth(arg, depth+1) {
			return true
		}
		if base := c.arena.dataB[tid]; base != invalidIRID && c.containsTypeParamDepth(base, depth+1) {
			return true
		}
	case tkTuple, tkUnion, tkIntersection:
		st, cnt := c.arena.dataA[tid], c.arena.dataB[tid]
		for i := uint32(0); i < cnt; i++ {
			if c.containsTypeParamDepth(c.arena.elems[st+i], depth+1) {
				return true
			}
		}
	case tkFunction:
		st, cnt := c.arena.dataA[tid], c.arena.dataB[tid]
		for i := uint32(0); i <= cnt; i++ {
			if c.containsTypeParamDepth(c.arena.elems[st+i], depth+1) {
				return true
			}
		}
	}
	return false
}

func (c *irModuleChecker) hasKeyOf(tid, objT uint32) bool {
	return c.hasKeyOfDepth(tid, objT, 0)
}

func (c *irModuleChecker) hasKeyOfDepth(tid, objT uint32, depth int) bool {
	if depth > 32 {
		return false
	}
	if tid == invalidIRID || int(tid) >= len(c.arena.kinds) {
		return false
	}
	k := c.arena.kinds[tid]
	if k == tkNominal && c.arena.dataA[tid] == c.nominals["keyof"] {
		target := uint32(c.arena.masks[tid])
		if target == objT || (int(target) < len(c.arena.kinds) && int(objT) < len(c.arena.kinds) &&
			c.arena.kinds[target] == tkTypeParam && c.arena.kinds[objT] == tkTypeParam &&
			c.arena.dataA[target] == c.arena.dataA[objT]) {
			return true
		}
	}
	// 合併型は全要素が同じ対象のキーである場合に限って使える。
	if k == tkUnion {
		start, count := c.arena.dataA[tid], c.arena.dataB[tid]
		for _, member := range c.arena.elems[start : start+count] {
			if !c.hasKeyOfDepth(member, objT, depth+1) {
				return false
			}
		}
		return count > 0
	}
	if k == tkIntersection {
		st, cnt := c.arena.dataA[tid], c.arena.dataB[tid]
		for i := uint32(0); i < cnt; i++ {
			if c.hasKeyOfDepth(c.arena.elems[st+i], objT, depth+1) {
				return true
			}
		}
	}
	if k == tkTypeParam && c.arena.dataB[tid] != invalidIRID {
		return c.hasKeyOfDepth(c.arena.dataB[tid], objT, depth+1)
	}
	return false
}

func (c *irModuleChecker) makeIntlSegmentData() uint32 {
	return c.addRecord(
		[]string{"segment", "index", "input", "isWordLike"},
		[]uint32{c.tString, c.tNumber, c.tString, c.tBoolean},
		[]uint8{0, 0, 0, flagOptional},
	)
}

func (c *irModuleChecker) makeIntlSegments() uint32 {
	segData := c.makeIntlSegmentData()
	iterNom := c.makeIteratorObject(segData)
	segRec := c.addRecord(
		[]string{"containing", "sym:Symbol.iterator"},
		[]uint32{
			c.addFuncType([]uint32{c.tNumber}, 0, c.addUnion(segData, c.tUndefined), false),
			c.addFuncType(nil, 0, iterNom, false),
		},
		[]uint8{0, 0},
	)
	return c.internNominal("Intl.Segments", segRec, segData)
}

func (c *irModuleChecker) makeIntlSegmenter() uint32 {
	segs := c.makeIntlSegments()
	rec := c.addRecord(
		[]string{"segment", "resolvedOptions"},
		[]uint32{
			c.addFuncType([]uint32{c.tString}, 1, segs, false),
			c.addFuncType(nil, 0, c.tObject, false),
		},
		[]uint8{0, 0},
	)
	return c.internNominal("Intl.Segmenter", rec, invalidIRID)
}

func (c *irModuleChecker) makeAsyncGenerator(tArg, retArg, argTID uint32) uint32 {
	resT := c.addUnion(
		c.addRecord([]string{"done", "value"}, []uint32{c.addBoolLiteral(false), tArg}, []uint8{flagOptional, 0}),
		c.addRecord([]string{"done", "value"}, []uint32{c.addBoolLiteral(true), retArg}, []uint8{0, 0}),
	)
	promRes := c.internNominal("Promise", invalidIRID, resT)
	genNom := c.internNominal("AsyncGenerator", invalidIRID, argTID)
	genRec := c.addRecord(
		[]string{"next", "return", "throw", "sym:Symbol.asyncIterator"},
		[]uint32{
			c.addFuncType([]uint32{c.tAny}, 0, promRes, true),
			c.addFuncType([]uint32{c.addUnion(retArg, c.internNominal("Promise", invalidIRID, retArg))}, 0, promRes, false),
			c.addFuncType([]uint32{c.tAny}, 0, promRes, false),
			c.addFuncType(nil, 0, genNom, false),
		},
		[]uint8{0, flagOptional, flagOptional, 0},
	)
	c.arena.patchDataB(genNom, genRec)
	return genNom
}

func (c *irModuleChecker) makeAsyncIterableIterator(tArg, retArg, argTID uint32) uint32 {
	resT := c.addUnion(
		c.addRecord([]string{"done", "value"}, []uint32{c.addBoolLiteral(false), tArg}, []uint8{flagOptional, 0}),
		c.addRecord([]string{"done", "value"}, []uint32{c.addBoolLiteral(true), retArg}, []uint8{0, 0}),
	)
	promRes := c.internNominal("Promise", invalidIRID, resT)
	nextFn := c.addFuncType([]uint32{c.tAny}, 0, promRes, true)
	retFn := c.addFuncType([]uint32{c.addUnion(retArg, c.internNominal("Promise", invalidIRID, retArg))}, 0, promRes, false)
	throwFn := c.addFuncType([]uint32{c.tAny}, 0, promRes, false)
	iterRec := c.addRecord(
		[]string{"next", "return", "throw"},
		[]uint32{nextFn, retFn, throwFn},
		[]uint8{0, flagOptional, flagOptional},
	)
	genNom := c.internNominal("AsyncIterableIterator", invalidIRID, argTID)
	c.arena.addFlags(genNom, flagAlias)
	genRec := c.addRecord(
		[]string{"next", "return", "throw", "sym:Symbol.asyncIterator"},
		[]uint32{nextFn, retFn, throwFn, c.addFuncType(nil, 0, iterRec, false)},
		[]uint8{0, flagOptional, flagOptional, 0},
	)
	c.arena.patchDataB(genNom, genRec)
	return genNom
}

func (c *irModuleChecker) makeIteratorObject(tArg uint32) uint32 {
	resT := c.addUnion(
		c.addRecord([]string{"done", "value"}, []uint32{c.addBoolLiteral(false), tArg}, []uint8{flagOptional, 0}),
		c.addRecord([]string{"done", "value"}, []uint32{c.addBoolLiteral(true), c.tAny}, []uint8{0, 0}),
	)
	iterNom := c.internNominal("IteratorObject", invalidIRID, tArg)
	predFn := c.addFuncType([]uint32{tArg, c.tNumber}, 1, c.tUnknown, false)
	iterRec := c.addRecord(
		[]string{"next", "return", "throw", "sym:Symbol.iterator", "toArray", "take", "drop", "forEach", "every", "some", "find", "filter", "map", "flatMap", "reduce"},
		[]uint32{
			c.addFuncType([]uint32{c.tAny}, 0, resT, true),
			c.addFuncType([]uint32{c.tAny}, 0, resT, false),
			c.addFuncType([]uint32{c.tAny}, 0, resT, false),
			c.addFuncType(nil, 0, iterNom, false),
			c.addFuncType(nil, 0, c.arena.addNode(tkArray, 0, 0, tArg, 0), false),
			c.addFuncType([]uint32{c.tNumber}, 1, iterNom, false),
			c.addFuncType([]uint32{c.tNumber}, 1, iterNom, false),
			c.addFuncType([]uint32{c.addFuncType([]uint32{tArg, c.tNumber}, 1, c.tVoid, false)}, 1, c.tVoid, false),
			c.addFuncType([]uint32{predFn}, 1, c.tBoolean, false),
			c.addFuncType([]uint32{predFn}, 1, c.tBoolean, false),
			c.addFuncType([]uint32{predFn}, 1, c.addUnion(tArg, c.tUndefined), false),
			c.addFuncType([]uint32{predFn}, 1, iterNom, false),
			c.addFuncType([]uint32{c.addFuncType([]uint32{tArg, c.tNumber}, 1, c.tAny, false)}, 1, c.internNominal("IteratorObject", invalidIRID, c.tAny), false),
			c.addFuncType([]uint32{c.addFuncType([]uint32{tArg, c.tNumber}, 1, c.tAny, false)}, 1, c.internNominal("IteratorObject", invalidIRID, c.tAny), false),
			c.addFuncType([]uint32{c.addFuncType([]uint32{c.tAny, tArg, c.tNumber}, 2, c.tAny, false), c.tAny}, 1, c.tAny, false),
		},
		[]uint8{0, flagOptional, flagOptional, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0},
	)
	c.arena.patchDataB(iterNom, c.addIntersection(iterRec, c.internNominal("Iterable", invalidIRID, tArg)))
	return iterNom
}

// isExactDollarTemplateIndex reports whether n is `$${string}` or `$${(Lowercase|Uppercase|Capitalize|Uncapitalize)<string>}`.
func isExactDollarTemplateIndex(n *ast.Node) bool {
	if n == nil || n.Kind != ast.KindTemplateLiteralType {
		return false
	}
	tlt := n.AsTemplateLiteralTypeNode()
	if tlt.Head == nil || tlt.Head.Text() != "$" || tlt.TemplateSpans == nil || len(tlt.TemplateSpans.Nodes) != 1 {
		return false
	}
	sp := tlt.TemplateSpans.Nodes[0].AsTemplateLiteralTypeSpan()
	if sp.Literal != nil && sp.Literal.Text() != "" {
		return false
	}
	st := sp.Type
	if st == nil {
		return false
	}
	if st.Kind == ast.KindStringKeyword {
		return true
	}
	if st.Kind == ast.KindTypeReference && ast.IsIdentifier(st.AsTypeReferenceNode().TypeName) && len(st.TypeArguments()) == 1 {
		switch st.AsTypeReferenceNode().TypeName.Text() {
		case "Lowercase", "Uppercase", "Capitalize", "Uncapitalize":
			return st.TypeArguments()[0].Kind == ast.KindStringKeyword
		}
	}
	return false
}

// 空オブジェクトを既定値とする分割代入では、各要素の既定値から省略可能なプロパティを推論する。
func (c *irModuleChecker) defaultBindingRecord(pattern *ast.Node) (uint32, bool) {
	var names []string
	var types []uint32
	var flags []uint8
	for _, el := range pattern.AsBindingPattern().Elements.Nodes {
		be := el.AsBindingElement()
		if be.DotDotDotToken != nil || be.PropertyName != nil || !ast.IsIdentifier(be.Name()) || be.Initializer == nil {
			return 0, false
		}
		var typ uint32
		switch be.Initializer.Kind {
		case ast.KindTrueKeyword, ast.KindFalseKeyword:
			typ = c.tBoolean
		case ast.KindStringLiteral, ast.KindNoSubstitutionTemplateLiteral:
			typ = c.tString
		case ast.KindNumericLiteral:
			typ = c.tNumber
		default:
			return 0, false
		}
		if !c.program.Options().ExactOptionalPropertyTypes.IsTrue() {
			typ = c.addUnion(typ, c.tUndefined)
		}
		names = append(names, be.Name().Text())
		types = append(types, typ)
		flags = append(flags, flagOptional)
	}
	return c.addRecord(names, types, flags), true
}

func (c *irModuleChecker) evalKeyOf(tid uint32) uint32 {
	if int(tid) >= len(c.arena.kinds) {
		return c.tNever
	}
	if c.arena.kinds[tid] == tkTypeParam || (c.arena.kinds[tid] == tkUnion && c.containsTypeParam(tid)) {
		if c.arena.kinds[tid] == tkTypeParam {
			if con := c.arena.dataB[tid]; con != invalidIRID && int(con) < len(c.arena.kinds) &&
				c.arena.kinds[con] == tkRecord && c.arena.flags[con]&flagMappedPropKeyAny != 0 {
				return c.addUnion(c.tString, c.tNumber, c.tSymbol)
			}
		}
		if cached, ok := c.keyofCache[tid]; ok {
			return cached
		}
		res := c.internNominal("keyof", c.tString, tid)
		c.keyofCache[tid] = res
		return res
	}
	rec := tid
	if (c.arena.kinds[rec] == tkNominal || c.arena.kinds[rec] == tkTypeParam) && c.arena.dataB[rec] != invalidIRID {
		rec = c.arena.dataB[rec]
	}
	if c.arena.kinds[rec] == tkIntersection {
		st, cnt := c.arena.dataA[rec], c.arena.dataB[rec]
		parts := make([]uint32, 0, cnt)
		for i := uint32(0); i < cnt; i++ {
			parts = append(parts, c.evalKeyOf(c.arena.elems[st+i]))
		}
		return c.addUnion(parts...)
	}
	if c.arena.kinds[rec] == tkUnion {
		st, cnt := c.arena.dataA[rec], c.arena.dataB[rec]
		allArr := cnt > 0
		allRec := cnt > 0
		for i := uint32(0); i < cnt; i++ {
			mk := c.arena.kinds[c.arena.elems[st+i]]
			if mk != tkArray && mk != tkTuple {
				allArr = false
			}
			if mk != tkRecord {
				allRec = false
			}
		}
		if allArr {
			return c.tNumber
		}
		if allRec && cnt > 0 {
			m0 := c.arena.elems[st]
			st0, cnt0 := c.arena.dataA[m0], c.arena.dataB[m0]
			var common []uint32
			for pi := uint32(0); pi < cnt0; pi++ {
				pk := c.arena.propKeys[st0+pi]
				if pk == keyIndexString || pk == keyIndexNumber {
					continue
				}
				inAll := true
				for mi := uint32(1); mi < cnt; mi++ {
					if _, _, hasP := c.arena.lookupProp(c.arena.elems[st+mi], pk, 8); !hasP {
						inAll = false
						break
					}
				}
				if inAll {
					if kn, okN := c.keyNames[pk]; okN {
						common = append(common, c.addStringLiteral(kn))
					}
				}
			}
			return c.addUnion(common...)
		}
	}
	if c.arena.kinds[rec] == tkArray || c.arena.kinds[rec] == tkTuple {
		return c.tNumber
	}
	if c.arena.kinds[rec] == tkUnknown || rec == c.tObject {
		return c.tNever
	}
	if c.arena.kinds[rec] != tkRecord {
		return c.tString
	}
	st, cnt := c.arena.dataA[rec], c.arena.dataB[rec]
	members := make([]uint32, 0, cnt)
	for i := uint32(0); i < cnt; i++ {
		k := c.arena.propKeys[st+i]
		if k == keyIndexString {
			members = append(members, c.tString)
		} else if k == keyIndexDollar {
			members = append(members, c.internNominal("keyof:$", c.tString, invalidIRID))
		} else if k == keyIndexNumber {
			members = append(members, c.tNumber)
		} else {
			members = append(members, c.arena.addNode(tkLiteral, 0, irMaskString, k, 0))
		}
	}
	return c.addUnion(members...)
}

func (c *irModuleChecker) makeRecordFlag(tid uint32, flag uint8, set bool) uint32 {
	if int(tid) >= len(c.arena.kinds) {
		return tid
	}
	rec := tid
	if (c.arena.kinds[rec] == tkNominal || c.arena.kinds[rec] == tkTypeParam) && c.arena.dataB[rec] != invalidIRID {
		rec = c.arena.dataB[rec]
	}
	if flag == flagReadonly && (c.arena.kinds[rec] == tkArray || c.arena.kinds[rec] == tkTuple) {
		fl := c.arena.flags[rec]
		if set {
			fl |= flagReadonly
		} else {
			fl &^= flagReadonly
		}
		return c.arena.addNode(c.arena.kinds[rec], fl, c.arena.masks[rec], c.arena.dataA[rec], c.arena.dataB[rec])
	}
	if c.arena.kinds[rec] == tkUnion || c.arena.kinds[rec] == tkIntersection {
		st, cnt := c.arena.dataA[rec], c.arena.dataB[rec]
		if cnt > 0 {
			ms := make([]uint32, cnt)
			for i := uint32(0); i < cnt; i++ {
				ms[i] = c.makeRecordFlag(c.arena.elems[st+i], flag, set)
			}
			if c.arena.kinds[rec] == tkIntersection {
				return c.addIntersection(ms...)
			}
			return c.addUnion(ms...)
		}
	}
	if c.arena.kinds[rec] != tkRecord {
		return tid
	}
	start, count := c.arena.dataA[rec], c.arena.dataB[rec]
	newStart := uint32(len(c.arena.propKeys))
	for i := uint32(0); i < count; i++ {
		idx := start + i
		fl := c.arena.propFlags[idx]
		pt := c.arena.propTypes[idx]
		if set {
			fl |= flag
		} else {
			if flag == flagOptional && fl&flagOptional != 0 {
				pt = c.stripUndefined(pt)
			}
			fl &^= flag
		}
		c.arena.propKeys = append(c.arena.propKeys, c.arena.propKeys[idx])
		c.arena.propTypes = append(c.arena.propTypes, pt)
		c.arena.propFlags = append(c.arena.propFlags, fl)
	}
	return c.arena.addNode(tkRecord, 0, 0, newStart, count)
}

func (c *irModuleChecker) extractStringLiteralKeyIDs(tid uint32) (map[uint32]bool, bool) {
	if int(tid) >= len(c.arena.kinds) {
		return nil, false
	}
	switch c.arena.kinds[tid] {
	case tkLiteral:
		if c.arena.masks[tid] == irMaskString {
			return map[uint32]bool{c.arena.dataA[tid]: true}, true
		}
	case tkUnion:
		st, cnt := c.arena.dataA[tid], c.arena.dataB[tid]
		out := make(map[uint32]bool, cnt)
		for i := uint32(0); i < cnt; i++ {
			member := c.arena.elems[st+i]
			if int(member) < len(c.arena.kinds) && c.arena.kinds[member] == tkLiteral && c.arena.masks[member] == irMaskString {
				out[c.arena.dataA[member]] = true
				continue
			}
			sub, ok := c.extractStringLiteralKeyIDs(member)
			if !ok {
				return nil, false
			}
			for kid := range sub {
				out[kid] = true
			}
		}
		return out, len(out) > 0
	}
	return nil, false
}

// 解決中の宣言の先頭だけでは、後続のオーバーロードや継承メンバーが欠ける。
// 指定キーに属する宣言をすべて集め、参照側の型引数で基底型と一緒に検査する。
func (c *irModuleChecker) pickRecursiveInterface(f *ast.SourceFile, owner, ref *ast.Node, ids map[uint32]bool, depth int) (uint32, bool) {
	if c.pickingInterface || len(owner.TypeParameters()) != 1 || len(ref.TypeArguments()) != 1 || owner.TypeParameters()[0].AsTypeParameterDeclaration().Constraint != nil {
		return 0, false
	}
	arg, ok := c.lowerTypeNode(f, ref.TypeArguments()[0], depth+1)
	if !ok {
		return 0, false
	}
	var selected []*ast.Node
	for _, m := range owner.Members() {
		if m.Name() == nil || !ast.IsIdentifier(m.Name()) {
			return 0, false
		}
		if ids[c.internKey(m.Name().Text())] {
			selected = append(selected, m)
		}
	}
	prev, cons := c.typeParamEnv, c.typeParamConstraints
	c.typeParamEnv = map[string]uint32{owner.TypeParameters()[0].Name().Text(): arg}
	c.typeParamConstraints = make(map[string]uint32)
	c.pickingInterface = true
	defer func() {
		c.typeParamEnv, c.typeParamConstraints = prev, cons
		c.pickingInterface = false
	}()
	return c.lowerInterfaceMembers(f, owner, selected, depth+1)
}

// 外部クラスの展開上限に達した場合も、Pickが指定した公開メソッドだけは宣言から検査する。
func (c *irModuleChecker) pickImportedMethods(f *ast.SourceFile, ref *ast.Node, ids map[uint32]bool, depth int) (uint32, bool) {
	if ref.Kind != ast.KindTypeReference || !ast.IsIdentifier(ref.AsTypeReferenceNode().TypeName) || len(ref.TypeArguments()) == 0 {
		return 0, false
	}
	sym := f.Locals[ref.AsTypeReferenceNode().TypeName.Text()]
	if sym == nil || len(sym.Declarations) != 1 || !ast.IsImportSpecifier(sym.Declarations[0]) {
		return 0, false
	}
	d := sym.Declarations[0]
	target := c.localTarget(f, d.Parent.Parent.Parent.AsImportDeclaration().ModuleSpecifier)
	if target == nil {
		return 0, false
	}
	cls, file := c.resolveExportDecl(target, originalName(d), 0)
	if cls == nil || cls.Kind != ast.KindClassDeclaration || len(cls.TypeParameters()) != len(ref.TypeArguments()) {
		return 0, false
	}
	// 呼び出し側で全引数を評価してから、クラス側で先行する引数を使って制約を検証する。
	args := make([]uint32, len(ref.TypeArguments()))
	for i, node := range ref.TypeArguments() {
		arg, ok := c.lowerTypeNode(f, node, depth+1)
		if !ok {
			return 0, false
		}
		args[i] = arg
	}
	prev, this, ph := c.typeParamEnv, c.currentThisTID, c.currentThisPH
	constraints := c.typeParamConstraints
	defer func() {
		c.typeParamEnv, c.currentThisTID, c.currentThisPH = prev, this, ph
		c.typeParamConstraints = constraints
	}()
	c.typeParamConstraints = make(map[string]uint32)
	c.currentThisTID, c.currentThisPH = invalidIRID, invalidIRID
	c.typeParamEnv = make(map[string]uint32, len(args))
	for i, tp := range cls.TypeParameters() {
		name := tp.Name().Text()
		if constraint := tp.AsTypeParameterDeclaration().Constraint; constraint != nil {
			con, ok := c.lowerTypeNode(file, constraint, depth+1)
			if !ok || !c.checkConstraintSubtype(args[i], con, 64) {
				return 0, false
			}
			c.typeParamConstraints[name] = con
		}
		c.typeParamEnv[name] = args[i]
	}
	var keys, types []uint32
	var flags []uint8
	seen := map[uint32]int{}
	for _, m := range cls.Members() {
		if (m.Kind != ast.KindMethodDeclaration && m.Kind != ast.KindGetAccessor && m.Kind != ast.KindPropertyDeclaration) || !ast.IsIdentifier(m.Name()) || hasModifier(m, ast.KindStaticKeyword) {
			continue
		}
		key := c.internKey(m.Name().Text())
		if !ids[key] {
			continue
		}
		if hasModifier(m, ast.KindPrivateKeyword) || hasModifier(m, ast.KindProtectedKeyword) || m.QuestionToken() != nil || m.Type() == nil {
			return 0, false
		}
		i, exists := seen[key]
		if m.Kind == ast.KindGetAccessor || m.Kind == ast.KindPropertyDeclaration {
			if exists {
				continue
			}
			pt, ok := c.lowerTypeNode(file, m.Type(), depth+1)
			if !ok {
				return 0, false
			}
			fl := uint8(0)
			if m.Kind == ast.KindGetAccessor || hasModifier(m, ast.KindReadonlyKeyword) {
				fl |= flagReadonly
			}
			seen[key] = len(keys)
			keys = append(keys, key)
			types = append(types, pt)
			flags = append(flags, fl)
			continue
		}
		if exists && m.Body() != nil {
			continue
		}
		ft, ok := c.lowerSignatureType(file, m, m.Type(), depth+1)
		if !ok {
			return 0, false
		}
		if exists {
			types[i] = c.addIntersection(types[i], ft)
		} else {
			seen[key] = len(keys)
			keys = append(keys, key)
			types = append(types, ft)
			flags = append(flags, 0)
		}
	}
	if len(keys) != len(ids) {
		return 0, false
	}
	return c.addRecordKeys(keys, types, flags), true
}

func (c *irModuleChecker) filterRecordIDs(tid uint32, wantedIDs map[uint32]bool, keep bool) uint32 {
	if int(tid) >= len(c.arena.kinds) {
		return tid
	}
	rec := tid
	if (c.arena.kinds[rec] == tkNominal || c.arena.kinds[rec] == tkTypeParam) && c.arena.dataB[rec] != invalidIRID {
		rec = c.arena.dataB[rec]
	}
	if c.arena.kinds[rec] == tkIntersection {
		start, count := c.arena.dataA[rec], c.arena.dataB[rec]
		var parts []uint32
		for _, m := range c.arena.elems[start : start+count] {
			if c.arena.kinds[m] != tkRecord {
				return tid
			}
			parts = append(parts, c.filterRecordIDs(m, wantedIDs, keep))
		}
		return c.addIntersection(parts...)
	}
	if c.arena.kinds[rec] != tkRecord {
		return tid
	}
	start, count := c.arena.dataA[rec], c.arena.dataB[rec]
	newStart := uint32(len(c.arena.propKeys))
	newCount := uint32(0)
	for i := uint32(0); i < count; i++ {
		idx := start + i
		inSet := wantedIDs[c.arena.propKeys[idx]]
		if inSet == keep {
			c.arena.propKeys = append(c.arena.propKeys, c.arena.propKeys[idx])
			c.arena.propTypes = append(c.arena.propTypes, c.arena.propTypes[idx])
			c.arena.propFlags = append(c.arena.propFlags, c.arena.propFlags[idx])
			newCount++
		}
	}
	return c.arena.addNode(tkRecord, 0, 0, newStart, newCount)
}

func (c *irModuleChecker) filterRecord(tid uint32, keySet map[string]bool, keep bool) uint32 {
	if int(tid) >= len(c.arena.kinds) {
		return tid
	}
	rec := tid
	if (c.arena.kinds[rec] == tkNominal || c.arena.kinds[rec] == tkTypeParam) && c.arena.dataB[rec] != invalidIRID {
		rec = c.arena.dataB[rec]
	}
	if c.arena.kinds[rec] != tkRecord {
		return tid
	}
	wantedIDs := map[uint32]bool{}
	for k := range keySet {
		if id, ok := c.keys[k]; ok {
			wantedIDs[id] = true
		}
	}
	start, count := c.arena.dataA[rec], c.arena.dataB[rec]
	newStart := uint32(len(c.arena.propKeys))
	newCount := uint32(0)
	for i := uint32(0); i < count; i++ {
		idx := start + i
		inSet := wantedIDs[c.arena.propKeys[idx]]
		if inSet == keep {
			c.arena.propKeys = append(c.arena.propKeys, c.arena.propKeys[idx])
			c.arena.propTypes = append(c.arena.propTypes, c.arena.propTypes[idx])
			c.arena.propFlags = append(c.arena.propFlags, c.arena.propFlags[idx])
			newCount++
		}
	}
	return c.arena.addNode(tkRecord, 0, 0, newStart, newCount)
}

func collectStringLiteralKeys(n *ast.Node) (map[string]bool, bool) {
	if n == nil {
		return nil, false
	}
	if n.Kind == ast.KindParenthesizedType {
		return collectStringLiteralKeys(n.Type())
	}
	if n.Kind == ast.KindLiteralType && n.AsLiteralTypeNode().Literal.Kind == ast.KindStringLiteral {
		return map[string]bool{n.AsLiteralTypeNode().Literal.Text(): true}, true
	}
	if n.Kind == ast.KindUnionType {
		out := map[string]bool{}
		for _, part := range n.AsUnionTypeNode().Types.Nodes {
			sub, ok := collectStringLiteralKeys(part)
			if !ok {
				return nil, false
			}
			for k := range sub {
				out[k] = true
			}
		}
		return out, len(out) > 0
	}
	return nil, false
}

func (c *irModuleChecker) resolveAmbientDecl(name string) (*ast.Node, *ast.SourceFile) {
	if c.sharedAmb == nil {
		c.sharedAmb = &sharedAmbientIndex{}
	}
	return c.sharedAmb.lookup(c.program, name)
}

func (c *irModuleChecker) isExportTypeOnly(target *ast.SourceFile, name string, depth int) bool {
	if target == nil || depth > 8 {
		return false
	}
	if d := uniqueExport(target, name); d != nil {
		if ast.IsExportSpecifier(d) {
			if d.AsExportSpecifier().IsTypeOnly {
				return true
			}
			ed := d.Parent.Parent
			if ast.IsExportDeclaration(ed) {
				if ed.AsExportDeclaration().IsTypeOnly {
					return true
				}
				if ed.AsExportDeclaration().ModuleSpecifier != nil {
					next := c.localTarget(target, ed.AsExportDeclaration().ModuleSpecifier)
					return c.isExportTypeOnly(next, originalName(d), depth+1)
				}
			}
		}
		return false
	}
	for _, stmt := range target.Statements.Nodes {
		if !ast.IsExportDeclaration(stmt) {
			continue
		}
		ed := stmt.AsExportDeclaration()
		if ed.ExportClause == nil && ed.ModuleSpecifier != nil {
			next := c.localTarget(target, ed.ModuleSpecifier)
			if decl, _ := c.resolveExportDecl(next, name, depth+1); decl != nil {
				if ed.IsTypeOnly {
					return true
				}
				return c.isExportTypeOnly(next, name, depth+1)
			}
		}
	}
	return false
}

type exportDeclKey struct {
	file *ast.SourceFile
	name string
}

type exportDeclVal struct {
	decl *ast.Node
	file *ast.SourceFile
}

func (c *irModuleChecker) resolveExportDecl(target *ast.SourceFile, name string, depth int) (*ast.Node, *ast.SourceFile) {
	if target == nil || depth > 8 {
		return nil, nil
	}
	if cached, ok := c.exportDeclCache[exportDeclKey{file: target, name: name}]; ok {
		return cached.decl, cached.file
	}
	resDecl, resFile := c.resolveExportDeclUncached(target, name, depth)
	c.exportDeclCache[exportDeclKey{file: target, name: name}] = exportDeclVal{decl: resDecl, file: resFile}
	return resDecl, resFile
}

func (c *irModuleChecker) resolveExportDeclUncached(target *ast.SourceFile, name string, depth int) (*ast.Node, *ast.SourceFile) {
	if d := uniqueExport(target, name); d != nil {
		if ast.IsExportSpecifier(d) {
			ed := d.Parent.Parent
			if ast.IsExportDeclaration(ed) && ed.AsExportDeclaration().ModuleSpecifier != nil {
				next := c.localTarget(target, ed.AsExportDeclaration().ModuleSpecifier)
				return c.resolveExportDecl(next, originalName(d), depth+1)
			}
			// Local `export { foo as bar }`
			localName := originalName(d)
			if target.Locals[localName] != nil && len(target.Locals[localName].Declarations) == 1 {
				ld := target.Locals[localName].Declarations[0]
				if ast.IsImportSpecifier(ld) {
					impDecl := ld.Parent.Parent.Parent
					if ast.IsImportDeclaration(impDecl) {
						next := c.localTarget(target, impDecl.AsImportDeclaration().ModuleSpecifier)
						return c.resolveExportDecl(next, originalName(ld), depth+1)
					}
				}
				return ld, target
			}
		}
		return d, target
	}
	// Multi-declaration export (e.g. merged value+type `const foo; type foo` or overloaded functions).
	if target.Symbol != nil {
		if sym := target.Symbol.Exports[name]; sym != nil && len(sym.Declarations) > 0 {
			for _, d := range sym.Declarations {
				if d.Kind == ast.KindTypeAliasDeclaration || d.Kind == ast.KindInterfaceDeclaration || d.Kind == ast.KindClassDeclaration {
					return d, target
				}
			}
			return sym.Declarations[0], target
		}
	}
	// Follow `export * from '...'` re-exports (cache star-export targets per barrel file).
	stars, okStars := c.exportStarTargets[target]
	if !okStars {
		for _, stmt := range target.Statements.Nodes {
			if !ast.IsExportDeclaration(stmt) {
				continue
			}
			ed := stmt.AsExportDeclaration()
			if ed.ExportClause == nil && ed.ModuleSpecifier != nil {
				if next := c.localTarget(target, ed.ModuleSpecifier); next != nil {
					stars = append(stars, next)
				}
			}
		}
		c.exportStarTargets[target] = stars
	}
	for _, next := range stars {
		if d, df := c.resolveExportDecl(next, name, depth+1); d != nil {
			return d, df
		}
	}
	return nil, nil
}

func (c *irModuleChecker) resolveDeclaredType(f *ast.SourceFile, name string, typeArgs []*ast.Node, depth int) (uint32, bool) {
	return c.resolveDeclaredTypeIn(f, f, name, typeArgs, depth)
}

type argMemoEntry struct {
	t, id uint32
	depth int
}

// 同じ構造の小さな型引数をキャッシュキー上で共有する。
func (c *irModuleChecker) genericArgID(t uint32, depth int) uint32 {
	if depth == 0 || int(t) >= len(c.arena.kinds) {
		return t
	}
	kind := c.arena.kinds[t]
	a, b := c.arena.dataA[t], c.arena.dataB[t]
	if kind == tkRecord {
		// 同じインデックス型でも、元のマップ型のキー集合が異なる場合がある。
		if _, ok := c.mappedDomains[t]; ok {
			return t
		}
	}
	if kind != tkRecord && kind != tkArray && kind != tkIntersection && kind != tkUnion && kind != tkTuple {
		return t
	}
	if b > 24 || c.genericCache == nil {
		return t
	}
	// 型変数や公称型はIDで比較するため、制約や再帰先の確定には依存しない。
	// 公開済みレコードのプロパティ型を変更する場合はメモを破棄する。
	if c.argMemo == nil && len(c.argShapes) >= 128 {
		c.argMemo = make([]argMemoEntry, 4096)
	}
	var slot *argMemoEntry
	if c.argMemo != nil {
		slot = &c.argMemo[(int(t)*7+depth)&(len(c.argMemo)-1)]
		if slot.t == t && slot.depth == depth {
			return slot.id
		}
	}
	// 種類、フラグ、要素数、マスクと各要素を固定幅で並べ、接頭辞ごとの登録を避ける。
	var buf [11 + 24*9]byte
	buf[0], buf[1], buf[2] = kind, c.arena.flags[t], byte(b)
	binary.LittleEndian.PutUint64(buf[3:], c.arena.masks[t])
	key := buf[:11]
	if kind == tkArray {
		key = binary.LittleEndian.AppendUint32(key, c.genericArgID(a, depth-1))
	} else {
		for i := a; i < a+b; i++ {
			var child uint32
			if kind == tkRecord {
				key = binary.LittleEndian.AppendUint32(key, c.arena.propKeys[i])
				key = append(key, c.arena.propFlags[i])
				child = c.arena.propTypes[i]
			} else {
				child = c.arena.elems[i]
			}
			key = binary.LittleEndian.AppendUint32(key, c.genericArgID(child, depth-1))
		}
	}
	id, ok := c.argShapes[string(key)]
	if !ok {
		if c.argShapes == nil {
			c.argShapes = make(map[string]uint32)
		}
		// 実ノードのIDと衝突しないよう上端から割り振る。
		id = invalidIRID - 1 - uint32(len(c.argShapes))
		c.argShapes[string(key)] = id
	}
	if slot != nil {
		*slot = argMemoEntry{t, id, depth}
	}
	return id
}

func (c *irModuleChecker) canReenterConditional(decl *ast.Node, arg uint32, typeArgs []*ast.Node) bool {
	if arg == c.tNever && (decl.Type().Kind == ast.KindTypeReference || decl.Type().Kind == ast.KindConditionalType) {
		return true
	}
	if c.resolvingOuterIsTP[decl] && c.arena.kinds[arg] == tkUnion {
		return true
	}
	if decl.Type().Kind != ast.KindConditionalType {
		return false
	}
	ct := decl.Type().AsConditionalTypeNode()
	if c.arena.kinds[arg] == tkRecord && ct.ExtendsType.Kind == ast.KindAnyKeyword && ct.FalseType.Kind == ast.KindNeverKeyword {
		return true
	}
	if ct.ExtendsType.Kind == ast.KindTypeReference && len(ct.ExtendsType.TypeArguments()) == 0 && arg == c.tUnknown && !c.resolvingOuterIsTP[decl] && len(typeArgs) > 0 && typeArgs[0].Kind == ast.KindIndexedAccessType {
		return true
	}
	return arg == c.tAny || c.arena.kinds[arg] == tkPrim || (c.arena.kinds[arg] == tkUnion && !c.containsTypeParam(arg))
}

// 引数が1個の具体化では宣言ごとに型IDだけをキーにする。
// 負の識別子を使う特殊なキャッシュは従来の表に残す。
func (c *irModuleChecker) lookupInstantiation(key genericCacheKey) (uint32, bool) {
	if key.n == 1 {
		id, ok := c.unaryInstances[key.decl][key.a0]
		return id, ok
	}
	id, ok := c.genericCache[key]
	return id, ok
}

func (c *irModuleChecker) storeInstantiation(key genericCacheKey, id uint32) {
	if key.n != 1 {
		c.genericCache[key] = id
		return
	}
	table := c.unaryInstances[key.decl]
	if table == nil {
		if c.unaryInstances == nil {
			c.unaryInstances = make(map[*ast.Node]map[uint32]uint32)
		}
		table = make(map[uint32]uint32)
		c.unaryInstances[key.decl] = table
	}
	table[key.a0] = id
}

func (c *irModuleChecker) instantiationKey(decl *ast.Node, resolvedArgs []uint32, typeArgs []*ast.Node) (genericCacheKey, bool) {
	if len(resolvedArgs) <= 6 && (c.resolving[decl] == 0 ||
		(decl.Kind == ast.KindInterfaceDeclaration && len(decl.Members()) < 20 && c.resolvingDeclCnt[decl] < 2) ||
		(decl.Kind == ast.KindTypeAliasDeclaration && c.resolvingDeclCnt[decl] == 1 && len(resolvedArgs) > 0 && (c.canReenterConditional(decl, resolvedArgs[0], typeArgs) || c.reenterJSXIntersection(decl)))) {
		unwrapAlias := func(t uint32) uint32 {
			for d := 0; d < 6 && int(t) < len(c.arena.kinds) && c.arena.kinds[t] == tkNominal && c.arena.flags[t]&flagAlias != 0 && c.arena.dataB[t] != invalidIRID; d++ {
				t = c.arena.dataB[t]
			}
			return c.genericArgID(t, 4)
		}
		gKey := genericCacheKey{decl: decl, n: len(resolvedArgs)}
		// 外部メソッドの深い展開で省略したコールバック引数を直接参照に流用しない。
		if len(resolvedArgs) > 1 {
			gKey.direct = decl.Kind == ast.KindTypeAliasDeclaration && decl.Type() != nil && decl.Type().Kind == ast.KindUnionType && len(c.resolving) == 0 ||
				decl.Kind == ast.KindInterfaceDeclaration && len(decl.Members()) >= 15 && len(c.resolving) <= 1 && slices.ContainsFunc(decl.Members(), func(m *ast.Node) bool { return m.Kind == ast.KindCallSignature })
		}
		ids := [...]*uint32{&gKey.a0, &gKey.a1, &gKey.a2, &gKey.a3, &gKey.a4, &gKey.a5}
		for i, arg := range resolvedArgs {
			*ids[i] = unwrapAlias(arg)
		}
		return gKey, true
	}
	return genericCacheKey{}, false
}

// 外側の型環境を書き換えずに確定できる既定値と制約だけを扱う。
// 他の型引数に依存する参照や、未解決の宣言は通常の束縛処理に戻す。
func (c *irModuleChecker) simpleBinding(f *ast.SourceFile, n *ast.Node, bound []*ast.Node) (uint32, bool) {
	if n == nil {
		return 0, false
	}
	switch n.Kind {
	case ast.KindArrayType:
		if n.AsArrayTypeNode().ElementType.Kind == ast.KindAnyKeyword {
			id, ok := c.genericCache[genericCacheKey{n: -101, a0: c.tAny}]
			return id, ok
		}
		return 0, false
	case ast.KindAnyKeyword:
		return c.tAny, true
	case ast.KindUnknownKeyword:
		return c.tUnknown, true
	case ast.KindStringKeyword:
		return c.tString, true
	case ast.KindTypeReference:
		if len(c.condCheckNarrows) > 0 && f != nil && len(n.TypeArguments()) > 0 {
			if nt, okN := c.condCheckNarrows[strings.TrimSpace(f.Text()[n.Pos():n.End()])]; okN {
				return nt, true
			}
		}
		ref := n.AsTypeReferenceNode()
		if !ast.IsIdentifier(ref.TypeName) || f == nil || f.IsDeclarationFile {
			return 0, false
		}
		name := ref.TypeName.Text()
		if _, ok := c.typeParamEnv[name]; ok {
			return 0, false
		}
		if f == c.file {
			if _, ok := c.localTypeAliases[name]; ok || c.imported[name] != nil {
				return 0, false
			}
		}
		// 制約と既定型の構文ごとに、先行する型引数との名前衝突と宣言の一意性を確認する。
		entry := c.bindingDecls[n]
		decl := entry.decl
		if entry.file != f {
			for _, tp := range bound {
				if tp.Name().Text() == name {
					return 0, false
				}
			}
			decl = c.exportDeclCache[exportDeclKey{file: f, name: name}].decl
			if decl == nil || f.Locals[name] == nil || len(f.Locals[name].Declarations) != 1 || f.Locals[name].Declarations[0] != decl ||
				(decl.Kind != ast.KindTypeAliasDeclaration && decl.Kind != ast.KindInterfaceDeclaration) {
				return 0, false
			}
			if c.bindingDecls == nil {
				c.bindingDecls = make(map[*ast.Node]exportDeclVal)
			}
			c.bindingDecls[n] = exportDeclVal{decl, f}
		}
		args := n.TypeArguments()
		if len(args) == 0 {
			id, ok := c.typeCache[decl]
			return id, ok
		}
		if len(args) == 1 && args[0].Kind == ast.KindAnyKeyword && len(decl.TypeParameters()) == 1 &&
			decl.TypeParameters()[0].AsTypeParameterDeclaration().Constraint == nil {
			if _, active := c.resolving[decl]; !active {
				id, ok := c.lookupInstantiation(genericCacheKey{decl: decl, n: 1, a0: c.tAny})
				return id, ok && id != invalidIRID
			}
		}
	}
	return 0, false
}

// 既定値を補い、既存の具体化を使える場合も必ず現在の制約を検査する。
func (c *irModuleChecker) cachedInstantiation(file *ast.SourceFile, decl *ast.Node, typeArgs []*ast.Node, args []uint32, key *genericCacheKey, usable *bool) (uint32, bool) {
	tps := decl.TypeParameters()
	if decl.Kind == ast.KindClassDeclaration && c.inTPConstraint > 0 {
		reqCount := 0
		for _, tp := range tps {
			if tp.AsTypeParameterDeclaration().DefaultType == nil {
				reqCount++
			}
		}
		if len(typeArgs) >= reqCount && len(typeArgs) <= len(tps) {
			if prev, active := c.resolving[decl]; active {
				return prev, true
			}
		}
	}
	var constraints [6]uint32
	for i, tp := range tps {
		param := tp.AsTypeParameterDeclaration()
		var ok bool
		if i >= len(typeArgs) {
			args[i], ok = c.simpleBinding(file, param.DefaultType, tps[:i])
			if !ok {
				return 0, false
			}
		}
		if param.Constraint != nil {
			constraints[i], ok = c.simpleBinding(file, param.Constraint, tps[:i])
			if !ok || int(args[i]) >= len(c.arena.kinds) || (c.arena.kinds[args[i]] == tkTypeParam && c.arena.flags[args[i]]&flagOptional != 0 && c.arena.dataB[args[i]] == invalidIRID) {
				return 0, false
			}
		}
	}
	*key, *usable = c.instantiationKey(decl, args, typeArgs)
	if !*usable {
		return 0, false
	}
	id, ok := c.lookupInstantiation(*key)
	if !ok || id == invalidIRID {
		return 0, false
	}
	for i, tp := range tps {
		if tp.AsTypeParameterDeclaration().Constraint != nil && !c.arena.isSubtype(args[i], constraints[i], 64) {
			return 0, false
		}
	}
	return id, true
}

// 同じinfer宣言でも暗黙の制約が異なる場合や、後から制約が付いた場合は共有しない。
func (c *irModuleChecker) bindInferArgument(arg *ast.Node, id uint32) uint32 {
	key := genericCacheKey{decl: arg, n: -300, a0: c.arena.dataB[id]}
	if cached, ok := c.genericCache[key]; ok && c.arena.dataB[cached] == key.a0 {
		c.typeParamEnv[arg.AsInferTypeNode().TypeParameter.Name().Text()] = cached
		return cached
	}
	c.genericCache[key] = id
	return id
}

func (c *irModuleChecker) resolveDeclaredTypeIn(callerFile, f *ast.SourceFile, name string, typeArgs []*ast.Node, depth int) (uint32, bool) {
	if f == nil || depth > 160 {
		return 0, false
	}
	decl, declFile := c.resolveExportDecl(f, name, 0)
	if decl != nil && f == callerFile &&
		decl.Kind != ast.KindInterfaceDeclaration && decl.Kind != ast.KindTypeAliasDeclaration &&
		decl.Kind != ast.KindClassDeclaration && decl.Kind != ast.KindEnumDeclaration {
		decl = nil
	}
	if decl == nil && c.currentNS != nil && c.currentNS.AsModuleDeclaration().Body != nil && c.currentNS.AsModuleDeclaration().Body.Kind == ast.KindModuleBlock {
		for _, s := range c.currentNS.AsModuleDeclaration().Body.AsModuleBlock().Statements.Nodes {
			if (s.Kind == ast.KindInterfaceDeclaration || s.Kind == ast.KindTypeAliasDeclaration || s.Kind == ast.KindClassDeclaration || s.Kind == ast.KindEnumDeclaration) && s.Name() != nil && s.Name().Text() == name {
				decl = s
				declFile = f
				break
			}
		}
	}
	if decl == nil && f.Locals[name] != nil && len(f.Locals[name].Declarations) >= 1 {
		var chosen *ast.Node
		for _, d := range f.Locals[name].Declarations {
			if d.Kind == ast.KindTypeAliasDeclaration || d.Kind == ast.KindInterfaceDeclaration || d.Kind == ast.KindClassDeclaration || ast.IsImportSpecifier(d) {
				chosen = d
				break
			}
		}
		if chosen == nil {
			chosen = f.Locals[name].Declarations[0]
		}
		if ast.IsImportSpecifier(chosen) {
			if f == c.file {
				c.importUsed[name] = true
			}
			impDecl := chosen.Parent.Parent.Parent
			if ast.IsImportDeclaration(impDecl) {
				target := c.localTarget(f, impDecl.AsImportDeclaration().ModuleSpecifier)
				if target != nil {
					decl, declFile = c.resolveExportDecl(target, originalName(chosen), 0)
				}
			}
		} else {
			decl = chosen
			declFile = f
		}
	}
	if decl == nil && callerFile == c.file {
		if imp := c.imported[name]; imp != nil {
			decl = imp
			declFile = c.importFile[name]
		}
	}
	if decl == nil {
		decl, declFile = c.resolveAmbientDecl(name)
	}
	if decl == nil {
		irTrace(f, "resolveDeclaredType: %s not found", name)
		return 0, false
	}
	if callerFile == c.file && c.imported[name] != nil {
		c.importUsed[name] = true
	}
	if len(typeArgs) == 0 {
		if cached, ok := c.typeCache[decl]; ok {
			return cached, true
		}
	}
	if decl.Kind != ast.KindTypeAliasDeclaration && decl.Kind != ast.KindInterfaceDeclaration && decl.Kind != ast.KindClassDeclaration && decl.Kind != ast.KindEnumDeclaration {
		return 0, false
	}
	// Fast cycle break for classes/interfaces: when already resolving `decl`, skip
	// lowering recursive type arguments that would be discarded by the cycle break anyway
	// (e.g. HonoBase -> HandlerInterface -> HonoBase<...>, ZodType -> ZodOptional -> _ZodType -> ZodType<...>).
	if prev, active := c.resolving[decl]; active &&
		((callerFile != c.file && (decl.Kind == ast.KindClassDeclaration || (decl.Kind == ast.KindInterfaceDeclaration && (len(typeArgs) == 0 || len(decl.Members()) >= 20 || c.resolvingDeclCnt[decl] >= 2)))) ||
			(decl.Kind == ast.KindInterfaceDeclaration && len(decl.Members()) >= 20 && depth > 4)) {
		return prev, true
	}
	// 明示引数は呼び出し側で評価する。省略された引数は通常の束縛処理で補う。
	nested := len(c.resolving) > 1 || c.inForeignMethodSig != 0
	deferMembers := callerFile != c.file && declFile != c.file &&
		(decl.Kind == ast.KindInterfaceDeclaration || decl.Kind == ast.KindClassDeclaration) &&
		len(decl.Members()) >= 15 && (c.inForeignMethodSig >= 3 ||
		(!c.conservativeDeferral && c.inForeignMethodSig >= 1 && len(decl.TypeParameters()) != 0) ||
		(len(c.arena.kinds) > 98304 && nested && (decl.Kind != ast.KindClassDeclaration || len(decl.TypeParameters()) != 0)))
	if deferMembers && len(typeArgs) == len(decl.TypeParameters()) {
		full := make([]uint32, len(typeArgs))
		for i, ta := range typeArgs {
			tArg, ok := c.lowerTypeNode(callerFile, ta, depth+1)
			if !ok {
				return 0, false
			}
			full[i] = tArg
		}
		return c.deferInstance(name, decl, full), true
	}
	// Generic type parameter binding if typeArgs are provided.
	var tps []*ast.Node
	if decl.Kind != ast.KindEnumDeclaration {
		tps = decl.TypeParameters()
	}
	var gKey genericCacheKey
	var resolvedArgs []uint32
	useGenericCache := false
	if len(tps) > 0 {
		if len(typeArgs) > len(tps) {
			return 0, false
		}
		// Lower caller's explicit type arguments under caller's file and typeParamEnv FIRST.
		var loweredBuf [8]uint32
		var loweredArgs []uint32
		if len(typeArgs) <= len(loweredBuf) {
			loweredArgs = loweredBuf[:len(typeArgs)]
		} else {
			loweredArgs = make([]uint32, len(typeArgs))
		}
		for i, ta := range typeArgs {
			var ok bool
			loweredArgs[i], ok = c.lowerTypeNode(callerFile, ta, depth+1)
			if !ok {
				return 0, false
			}
			// 同じinfer宣言と制約に限り、具体化の検索前に型変数と環境の束縛を揃える。
			// 呼び出し先が暗黙の制約を付ける場合は、制約の検証後に処理する。
			if ta.Kind == ast.KindInferType && c.typeParamEnv != nil && tps[i].AsTypeParameterDeclaration().Constraint == nil {
				loweredArgs[i] = c.bindInferArgument(ta, loweredArgs[i])
			}
		}
		// 束縛の副作用がない場合も、キャッシュを返す前に各制約を検証する。
		// 参照、宣言、明示引数の3段階が通常の深さ上限に収まる場合に限る。
		if len(tps) <= 6 && depth+3 <= 160 && len(c.arena.kinds) <= 524288 {
			if cached, ok := c.cachedInstantiation(declFile, decl, typeArgs, loweredBuf[:len(tps)], &gKey, &useGenericCache); ok {
				return cached, true
			}
		}
		if c.typeParamEnv == nil {
			c.typeParamEnv = make(map[string]uint32, len(tps)+4)
		}
		if c.typeParamConstraints == nil {
			c.typeParamConstraints = make(map[string]uint32, len(tps)+4)
		}
		type tpSaveEntry struct {
			name  string
			envV  uint32
			envEx bool
			conV  uint32
			conEx bool
		}
		var saveBuf [8]tpSaveEntry
		saved := saveBuf[:0]
		for _, tp := range tps {
			nm := tp.Name().Text()
			ev, eex := c.typeParamEnv[nm]
			cv, cex := c.typeParamConstraints[nm]
			saved = append(saved, tpSaveEntry{name: nm, envV: ev, envEx: eex, conV: cv, conEx: cex})
		}
		newEnv := c.typeParamEnv
		newCon := c.typeParamConstraints
		defer func() {
			for i := len(saved) - 1; i >= 0; i-- {
				s := saved[i]
				if s.envEx {
					c.typeParamEnv[s.name] = s.envV
				} else {
					delete(c.typeParamEnv, s.name)
				}
				if s.conEx {
					c.typeParamConstraints[s.name] = s.conV
				} else {
					delete(c.typeParamConstraints, s.name)
				}
			}
		}()
		var resolvedBuf [8]uint32
		if len(tps) <= len(resolvedBuf) {
			resolvedArgs = resolvedBuf[:len(tps)]
		} else {
			resolvedArgs = make([]uint32, len(tps))
		}
		for i, tp := range tps {
			tpDecl := tp.AsTypeParameterDeclaration()
			var argTID uint32
			if i < len(loweredArgs) {
				argTID = loweredArgs[i]
			} else if tpDecl.DefaultType != nil {
				var ok bool
				argTID, ok = c.lowerTypeNode(declFile, tpDecl.DefaultType, depth+1)
				if !ok {
					return 0, false
				}
			} else {
				return 0, false
			}
			// Bind parameter before lowering its own constraint to support F-bounded polymorphism (`T extends Hash<T>`).
			newEnv[tp.Name().Text()] = argTID
			// Verify generic constraint via PulsecTypeIR.isSubtype!
			// For unconstrained `infer X` (marked with flagOptional on tkTypeParam), TypeScript
			// infers X's implicit constraint from the target parameter's constraint.
			if tpDecl.Constraint != nil {
				var addedClassPH bool
				if decl.Kind == ast.KindClassDeclaration {
					if _, active := c.resolving[decl]; !active {
						c.resolving[decl] = c.internNominal(name, c.tObject, invalidIRID)
						addedClassPH = true
					}
				}
				c.inTPConstraint++
				constraintTID, ok := c.lowerTypeNode(declFile, tpDecl.Constraint, depth+1)
				c.inTPConstraint--
				if addedClassPH {
					delete(c.resolving, decl)
				}
				if !ok {
					return 0, false
				}
				if int(argTID) < len(c.arena.kinds) && c.arena.kinds[argTID] == tkTypeParam &&
					c.arena.flags[argTID]&flagOptional != 0 && c.arena.dataB[argTID] == invalidIRID {
					c.arena.patchDataB(argTID, constraintTID)
					if i < len(typeArgs) && typeArgs[i].Kind == ast.KindInferType {
						argTID = c.bindInferArgument(typeArgs[i], argTID)
						newEnv[tp.Name().Text()] = argTID
					}
				} else if !(constraintTID == c.tNever && int(argTID) < len(c.arena.kinds) && c.arena.kinds[argTID] == tkTypeParam &&
					(c.arena.dataB[argTID] == c.tNever || (c.arena.dataB[argTID] != invalidIRID && int(c.arena.dataB[argTID]) < len(c.arena.kinds) && c.arena.kinds[c.arena.dataB[argTID]] == tkTypeParam && c.arena.dataB[c.arena.dataB[argTID]] == c.tNever))) &&
					!c.checkConstraintSubtype(argTID, constraintTID, 64) {
					if len(c.resolving) > 0 || c.inTPConstraint > 0 {
						der := argTID
						if der == c.tThisParam && c.currentThisPH != 0 {
							der = c.currentThisPH
						}
						c.pendingConstraintSubs = append(c.pendingConstraintSubs, deferredIfaceSub{derived: der, base: constraintTID})
					} else {
						irTrace(callerFile, "resolveDeclaredTypeIn: %s param %s constraint failed (%d[k=%d,a=%d,b=%d] not <: %d[k=%d,a=%d,b=%d])",
							name, tp.Name().Text(),
							argTID, c.arena.kinds[argTID], c.arena.dataA[argTID], c.arena.dataB[argTID],
							constraintTID, c.arena.kinds[constraintTID], c.arena.dataA[constraintTID], c.arena.dataB[constraintTID])
						if c.arena.kinds[argTID] == tkTypeParam && c.arena.dataB[argTID] != invalidIRID {
							c.traceRecDiff(c.arena.dataB[argTID], constraintTID, 0)
						} else {
							c.traceRecDiff(argTID, constraintTID, 0)
						}
						return 0, false
					}
				}
				newCon[tp.Name().Text()] = constraintTID
			} else {
				delete(newCon, tp.Name().Text())
			}
			newEnv[tp.Name().Text()] = argTID
			resolvedArgs[i] = argTID
		}
		if !useGenericCache {
			gKey, useGenericCache = c.instantiationKey(decl, resolvedArgs, typeArgs)
		}
		if useGenericCache {
			if cached, ok := c.lookupInstantiation(gKey); ok {
				if cached == invalidIRID {
					return 0, false
				}
				return cached, true
			}
		}
	} else if len(typeArgs) > 0 {
		return 0, false
	}

	if deferMembers {
		return c.deferInstance(name, decl, slices.Clone(resolvedArgs)), true
	}

	// 別の宣言を展開する際に外側の条件型絞り込みが同名テキストへ漏れないように隔離する。
	if len(c.condCheckNarrows) > 0 {
		prevCondNarrows := c.condCheckNarrows
		c.condCheckNarrows = nil
		defer func() { c.condCheckNarrows = prevCondNarrows }()
	}

	switch decl.Kind {
	case ast.KindTypeAliasDeclaration:
		// Guard against direct or mutual recursion (e.g. JSONObject <-> JSONArray, Pattern <-> ObjectOrArrayPattern).
		// Reject unguarded direct self-reference (e.g. `type A = string | A`, TS2456) by requiring depth > startDepth+1
		// or only allowing cycle break when inside a structural container.
		allowConcreteReentry := false
		if prev, active := c.resolving[decl]; active {
			if useGenericCache && c.resolvingDeclCnt[decl] == 1 && len(resolvedArgs) > 0 && (c.canReenterConditional(decl, resolvedArgs[0], typeArgs) || c.reenterJSXIntersection(decl)) &&
				c.resolvingGeneric[gKey] == 0 {
				allowConcreteReentry = true
			}
			if !allowConcreteReentry {
				if dDepth, isDirect := c.directAlias[decl]; isDirect && c.guardedDepth == dDepth {
					return 0, false
				}
				return prev, true
			}
		}
		var placeholder uint32
		if decl.Type() != nil && decl.Type().Kind == ast.KindConditionalType {
			placeholder = c.tNever
		} else if len(tps) > 0 {
			aliasName := "alias:" + name
			nomID, okN := c.nominals[aliasName]
			if !okN {
				nomID = uint32(len(c.nominals) + 1)
				c.nominals[aliasName] = nomID
			}
			placeholder = c.arena.addNode(tkNominal, flagAlias, uint64(invalidIRID), nomID, invalidIRID)
		} else {
			placeholder = c.internNominal("alias:"+name, invalidIRID, invalidIRID)
			c.arena.addFlags(placeholder, flagAlias)
		}
		prevResolving, hadPrevResolving := c.resolving[decl]
		c.resolving[decl] = placeholder
		if useGenericCache {
			c.resolvingGeneric[gKey] = placeholder
			c.resolvingDeclCnt[decl]++
			if !hadPrevResolving && len(resolvedArgs) > 0 && int(resolvedArgs[0]) < len(c.arena.kinds) && c.arena.kinds[resolvedArgs[0]] == tkTypeParam {
				c.resolvingOuterIsTP[decl] = true
			}
		}
		previousDepth, hadDepth := c.directAlias[decl]
		if decl.Type() != nil && (decl.Type().Kind == ast.KindTypeReference || decl.Type().Kind == ast.KindUnionType || decl.Type().Kind == ast.KindIntersectionType || decl.Type().Kind == ast.KindParenthesizedType) {
			c.directAlias[decl] = c.guardedDepth
		}
		prevCycleBreak := c.cycleBreakGen
		tid, ok := c.lowerTypeNode(declFile, decl.Type(), depth+1)
		if hadPrevResolving {
			c.resolving[decl] = prevResolving
		} else {
			delete(c.resolving, decl)
			delete(c.resolvingOuterIsTP, decl)
		}
		if useGenericCache {
			delete(c.resolvingGeneric, gKey)
			c.resolvingDeclCnt[decl]--
		}
		if hadDepth {
			c.directAlias[decl] = previousDepth
		} else {
			delete(c.directAlias, decl)
		}
		if !ok {
			if useGenericCache && len(c.resolving) == 0 {
				c.storeInstantiation(gKey, invalidIRID)
			}
			return 0, false
		}
		if placeholder != c.tNever {
			c.arena.patchDataB(placeholder, tid)
		}
		// 解決中の仮ノードを含む条件型は別の具体化に再利用できない。
		if decl.Type() != nil && decl.Type().Kind == ast.KindConditionalType && c.arena.kinds[tid] == tkUnion {
			for _, u := range c.arena.elems[c.arena.dataA[tid] : c.arena.dataA[tid]+c.arena.dataB[tid]] {
				if c.arena.kinds[u] == tkNominal && c.arena.dataB[u] == invalidIRID {
					return tid, true
				}
			}
		}
		if decl.Type() != nil && decl.Type().Kind == ast.KindConditionalType && c.arena.kinds[tid] == tkNominal && c.arena.dataB[tid] == invalidIRID {
			return tid, true
		}
		if c.cycleBreakGen == prevCycleBreak || len(c.resolving) == 0 {
			if len(typeArgs) == 0 && len(tps) == 0 {
				c.typeCache[decl] = tid
			} else if useGenericCache {
				c.storeInstantiation(gKey, tid)
			}
		}
		return tid, true
	case ast.KindInterfaceDeclaration:
		if useGenericCache {
			if prev, active := c.resolvingGeneric[gKey]; active {
				return prev, true
			}
			if c.resolvingDeclCnt[decl] >= 2 {
				if prev, active := c.resolving[decl]; active {
					return prev, true
				}
			}
		} else if prev, active := c.resolving[decl]; active {
			return prev, true
		}
		if len(tps) == 0 && len(c.resolving) > 0 && declFile != c.file && len(decl.Members()) >= 20 {
			if cached, ok := c.classDefaultCache[decl]; ok {
				return cached, true
			}
		}
		// Reserve a fresh nominal placeholder per instantiation before recursing so self-referential interfaces terminate cleanly.
		nomID, okN := c.nominals[name]
		if !okN {
			nomID = uint32(len(c.nominals) + 1)
			c.nominals[name] = nomID
		}
		placeholder := c.arena.addNode(tkNominal, 0, uint64(invalidIRID), nomID, invalidIRID)
		prevPending := len(c.pendingConstraintSubs)
		prevResolving, hadPrevResolving := c.resolving[decl]
		c.resolving[decl] = placeholder
		if useGenericCache {
			c.resolvingGeneric[gKey] = placeholder
			c.resolvingDeclCnt[decl]++
		}
		if len(typeArgs) == 0 && len(tps) == 0 {
			c.typeCache[decl] = placeholder
		}
		prevCycleBreak := c.cycleBreakGen
		recTID, ok := c.lowerInterface(declFile, decl, depth+1)
		if hadPrevResolving {
			c.resolving[decl] = prevResolving
		} else {
			delete(c.resolving, decl)
		}
		if useGenericCache {
			delete(c.resolvingGeneric, gKey)
			c.resolvingDeclCnt[decl]--
		}
		if !ok {
			c.pendingConstraintSubs = c.pendingConstraintSubs[:prevPending]
			if declFile != nil && strings.HasSuffix(declFile.FileName(), "lib.dom.d.ts") {
				var arg0 uint32 = invalidIRID
				if len(tps) > 0 {
					arg0 = c.typeParamEnv[tps[0].Name().Text()]
				}
				nom := c.internNominal(name, c.tObject, arg0)
				if len(typeArgs) == 0 && len(tps) == 0 {
					c.typeCache[decl] = nom
				} else if useGenericCache {
					c.storeInstantiation(gKey, nom)
				}
				return nom, true
			}
			if len(typeArgs) == 0 && len(tps) == 0 {
				delete(c.typeCache, decl)
			} else if useGenericCache && len(c.resolving) == 0 {
				c.storeInstantiation(gKey, invalidIRID)
			}
			return 0, false
		}
		// Patch placeholder's base to recTID so recursive references resolve structurally too.
		if placeholder != c.tNever {
			c.arena.patchDataB(placeholder, recTID)
			if declFile != nil && !declFile.IsDeclarationFile &&
				int(recTID) < len(c.arena.kinds) && (c.arena.kinds[recTID] == tkRecord || c.arena.kinds[recTID] == tkIntersection) {
				c.arena.addFlags(placeholder, flagAlias)
			}
		}
		if len(c.resolving) == 0 && !c.drainPendingConstraintSubs() {
			return 0, false
		}
		if c.cycleBreakGen != prevCycleBreak {
			if len(typeArgs) == 0 && len(tps) == 0 {
				delete(c.typeCache, decl)
			}
		} else if len(typeArgs) == 0 && len(tps) == 0 {
			c.typeCache[decl] = recTID
		} else if useGenericCache {
			c.storeInstantiation(gKey, recTID)
		}
		// 呼び出しシグネチャとプロパティの交差型でも、戻り値から元の型引数を推論できるようにする。
		if len(resolvedArgs) > 0 && (c.arena.kinds[recTID] == tkRecord || c.arena.kinds[recTID] == tkIntersection) {
			inst := interfaceInstance{decl, append([]uint32(nil), resolvedArgs...)}
			c.setInterfaceInstance(recTID, &inst)
			c.setInterfaceInstance(placeholder, &inst)
		}
		if len(tps) == 0 && len(c.resolving) > 0 && declFile != c.file && len(decl.Members()) >= 20 {
			c.classDefaultCache[decl] = recTID
		}
		return recTID, true
	case ast.KindEnumDeclaration:
		valT, ok := c.lowerEnumValueType(decl)
		if !ok || int(valT) >= len(c.arena.kinds) || c.arena.kinds[valT] != tkRecord {
			return 0, false
		}
		st, cnt := c.arena.dataA[valT], c.arena.dataB[valT]
		members := make([]uint32, 0, cnt)
		for i := uint32(0); i < cnt; i++ {
			members = append(members, c.arena.propTypes[st+i])
		}
		res := c.addUnion(members...)
		c.typeCache[decl] = res
		return res, true
	case ast.KindClassDeclaration:
		remember := func(id uint32) {
			if declFile != c.file {
				return
			}
			if c.classDeclByType == nil {
				c.classDeclByType = map[uint32]*ast.Node{}
				c.anyClassInstance = map[uint32]bool{}
			}
			c.classDeclByType[id] = decl
			for _, arg := range resolvedArgs {
				if arg != c.tAny {
					return
				}
			}
			if len(resolvedArgs) > 0 {
				c.anyClassInstance[id] = true
			}
		}
		if declFile == c.file {
			if info := c.classInfos[name]; info != nil {
				if len(resolvedArgs) > 0 {
					subst := map[uint32]uint32{}
					for i, tp := range tps {
						subst[info.typeParamEnv[tp.Name().Text()]] = resolvedArgs[i]
					}
					result := c.internNominal(name, c.substType(info.instRec, subst, 0), invalidIRID)
					if c.arena.flags[info.nomTID]&flagAlias != 0 {
						c.arena.addFlags(result, flagAlias)
					}
					remember(result)
					if useGenericCache {
						c.storeInstantiation(gKey, result)
					}
					return result, true
				}
				return info.nomTID, true
			}
		}
		if prev, active := c.resolving[decl]; active {
			return prev, true
		}
		if len(tps) == 0 && len(c.resolving) > 0 && declFile != c.file {
			if cached, ok := c.classDefaultCache[decl]; ok {
				return cached, true
			}
		}
		placeholder := c.internNominal(name, c.tObject, invalidIRID)
		remember(placeholder)
		c.resolving[decl] = placeholder
		c.guardedDepth++
		defer func() { c.guardedDepth-- }()
		classThisTP := c.arena.addNode(tkTypeParam, 0, 0, c.internKey("this"), placeholder)
		prevThis := c.currentThisTID
		prevThisPH := c.currentThisPH
		c.currentThisTID = classThisTP
		c.currentThisPH = placeholder
		scratch := c.takeInterfaceScratch()
		pKeys, pTIDs, pFlags := scratch.keys[:0], scratch.types[:0], scratch.flags[:0]
		seen := scratch.seen
		addClassProp := func(kid, tid uint32, fl uint8, mergeOverload bool) {
			if idx, ok := seen[kid]; ok {
				if mergeOverload {
					pTIDs[idx] = c.addIntersection(pTIDs[idx], tid)
				} else {
					pTIDs[idx] = tid
					pFlags[idx] = fl
				}
				return
			}
			seen[kid] = len(pKeys)
			pKeys = append(pKeys, kid)
			pTIDs = append(pTIDs, tid)
			pFlags = append(pFlags, fl)
		}
		var baseChain []uint32
		for _, ext := range ast.GetExtendsHeritageClauseElements(decl) {
			en := ast.GetHeritageClauseElementName(ext)
			if en != nil && ast.IsIdentifier(en) {
				bName := en.Text()
				if bName == "Error" || bName == "TypeError" || bName == "RangeError" || bName == "SyntaxError" {
					baseChain = append(baseChain, c.tError)
				} else if bt, ok := c.resolveDeclaredType(declFile, bName, ext.TypeArguments(), depth+1); ok {
					baseChain = append(baseChain, bt)
				}
			}
		}
		for _, impl := range ast.GetImplementsHeritageClauseElements(decl) {
			in := ast.GetHeritageClauseElementName(impl)
			if in != nil && ast.IsIdentifier(in) {
				if it, ok := c.resolveDeclaredType(declFile, in.Text(), impl.TypeArguments(), depth+1); ok {
					baseChain = append(baseChain, it)
				}
			} else if in != nil && ast.IsPropertyAccessExpression(in) {
				pa := in.AsPropertyAccessExpression()
				if ast.IsIdentifier(pa.Expression) && ast.IsIdentifier(pa.Name()) {
					if ns := c.resolveNamespace(declFile, pa.Expression.Text()); ns != nil {
						if it, ok := c.resolveDeclaredTypeIn(declFile, ns, pa.Name().Text(), impl.TypeArguments(), depth+1); ok {
							baseChain = append(baseChain, it)
						}
					}
				}
			}
		}
		for _, m := range decl.Members() {
			if hasModifier(m, ast.KindStaticKeyword) || hasModifier(m, ast.KindPrivateKeyword) {
				continue
			}
			switch m.Kind {
			case ast.KindConstructor:
				for _, param := range m.Parameters() {
					if hasModifier(param, ast.KindPrivateKeyword) || !(hasModifier(param, ast.KindPublicKeyword) || hasModifier(param, ast.KindProtectedKeyword) || hasModifier(param, ast.KindReadonlyKeyword) || hasModifier(param, ast.KindOverrideKeyword)) {
						continue
					}
					if !ast.IsIdentifier(param.Name()) || param.Type() == nil {
						continue
					}
					if pt, ok := c.lowerTypeNode(declFile, param.Type(), depth+1); ok {
						var fl uint8
						if hasModifier(param, ast.KindReadonlyKeyword) {
							fl |= flagReadonly
						}
						if param.QuestionToken() != nil {
							fl |= flagOptional
							pt = c.addUnion(pt, c.tUndefined)
						}
						addClassProp(c.internKey(param.Name().Text()), pt, fl, false)
					}
				}
			case ast.KindGetAccessor:
				ga := m.AsGetAccessorDeclaration()
				if ga.Name() == nil || ga.Name().Kind == ast.KindPrivateIdentifier {
					continue
				}
				kid, okK := c.memberKeyID(declFile, ga.Name())
				if !okK {
					continue
				}
				gt := c.tAny
				if ga.Type != nil {
					if lowered, ok := c.lowerTypeNode(declFile, ga.Type, depth+1); ok {
						gt = lowered
					}
				}
				addClassProp(kid, gt, flagReadonly, false)
			case ast.KindSetAccessor:
				sa := m.AsSetAccessorDeclaration()
				if sa.Name() == nil || sa.Name().Kind == ast.KindPrivateIdentifier {
					continue
				}
				kid, okK := c.memberKeyID(declFile, sa.Name())
				if !okK {
					continue
				}
				if idx, exists := seen[kid]; exists {
					pFlags[idx] &^= flagReadonly
				} else if sa.Parameters != nil && len(sa.Parameters.Nodes) >= 1 && sa.Parameters.Nodes[0].Type() != nil {
					if st, ok := c.lowerTypeNode(declFile, sa.Parameters.Nodes[0].Type(), depth+1); ok {
						addClassProp(kid, st, 0, false)
					}
				}
			case ast.KindPropertyDeclaration:
				pd := m.AsPropertyDeclaration()
				if pd.Name() == nil || pd.Name().Kind == ast.KindPrivateIdentifier {
					continue
				}
				kid, okK := c.memberKeyID(declFile, pd.Name())
				if !okK {
					continue
				}
				var pt uint32
				var ok bool
				if pd.Type != nil {
					pt, ok = c.lowerTypeNode(declFile, pd.Type, depth+1)
				} else if pd.Initializer != nil {
					if ast.IsStringLiteral(pd.Initializer) {
						pt, ok = c.tString, true
					} else if ast.IsNumericLiteral(pd.Initializer) {
						pt, ok = c.tNumber, true
					} else if pd.Initializer.Kind == ast.KindTrueKeyword || pd.Initializer.Kind == ast.KindFalseKeyword {
						pt, ok = c.tBoolean, true
					} else if (pd.Initializer.Kind == ast.KindArrowFunction || pd.Initializer.Kind == ast.KindFunctionExpression) && pd.Initializer.Type() != nil {
						pt, ok = c.lowerSignatureType(declFile, pd.Initializer, pd.Initializer.Type(), depth+1)
					}
				} else if ast.IsIdentifier(pd.Name()) {
					propName := pd.Name().Text()
					for _, cm := range decl.Members() {
						if cm.Kind != ast.KindConstructor || cm.Body() == nil || !ast.IsBlock(cm.Body()) {
							continue
						}
						paramTypes := map[string]uint32{}
						for _, cp := range cm.Parameters() {
							if ast.IsIdentifier(cp.Name()) && cp.Type() != nil {
								if cpt, okCP := c.lowerTypeNode(declFile, cp.Type(), depth+1); okCP {
									paramTypes[cp.Name().Text()] = cpt
								}
							}
						}
						for _, st := range cm.Body().Statements() {
							if st.Kind != ast.KindExpressionStatement || st.Expression() == nil || !ast.IsBinaryExpression(st.Expression()) {
								continue
							}
							be := st.Expression().AsBinaryExpression()
							if be.OperatorToken.Kind != ast.KindEqualsToken || !ast.IsPropertyAccessExpression(be.Left) {
								continue
							}
							lpa := be.Left.AsPropertyAccessExpression()
							if lpa.Expression.Kind != ast.KindThisKeyword || !ast.IsIdentifier(lpa.Name()) || lpa.Name().Text() != propName {
								continue
							}
							if ast.IsIdentifier(be.Right) {
								if rt, okR := paramTypes[be.Right.Text()]; okR {
									pt, ok = rt, true
									break
								}
							} else if ast.IsPropertyAccessExpression(be.Right) && ast.IsIdentifier(be.Right.Expression()) && ast.IsIdentifier(be.Right.Name()) {
								if recvT, okR := paramTypes[be.Right.Expression().Text()]; okR {
									if rt, okP := c.lookupProp(recvT, be.Right.Name().Text()); okP {
										pt, ok = rt, true
										break
									}
								}
							}
						}
					}
				}
				if ok {
					var fl uint8
					if pd.QuestionToken() != nil {
						fl |= flagOptional
						if !c.program.Options().ExactOptionalPropertyTypes.IsTrue() {
							pt = c.addUnion(pt, c.tUndefined)
						}
					}
					if hasModifier(m, ast.KindReadonlyKeyword) {
						fl |= flagReadonly
					}
					addClassProp(kid, pt, fl, false)
				}
			}
		}
		// メソッドの宣言位置によらず、継承元と自身の全プロパティを参照できるようにする。
		parts := baseChain
		if len(pKeys) > 0 {
			parts = append([]uint32{c.addRecordKeys(pKeys, pTIDs, pFlags)}, baseChain...)
		}
		if len(parts) > 0 {
			con := c.addIntersection(parts...)
			c.arena.patchDataB(classThisTP, con)
			c.arena.patchDataB(placeholder, con)
		}
		for _, m := range decl.Members() {
			if m.Kind != ast.KindMethodDeclaration || hasModifier(m, ast.KindStaticKeyword) || hasModifier(m, ast.KindPrivateKeyword) {
				continue
			}
			md := m.AsMethodDeclaration()
			if md.Name() == nil || (!ast.IsIdentifier(md.Name()) && md.Name().Kind != ast.KindComputedPropertyName) {
				continue
			}
			if hasModifier(m, ast.KindProtectedKeyword) && ast.IsIdentifier(md.Name()) && int(placeholder) < len(c.arena.kinds) && c.arena.kinds[placeholder] == tkNominal {
				nomID := c.arena.dataA[placeholder]
				if c.protectedMembers == nil {
					c.protectedMembers = map[uint32]map[string]bool{}
				}
				if c.protectedMembers[nomID] == nil {
					c.protectedMembers[nomID] = map[string]bool{}
				}
				c.protectedMembers[nomID][md.Name().Text()] = true
			}
			kid, valid := c.memberKeyID(declFile, md.Name())
			if !valid {
				continue
			}
			if ft, ok := c.lowerSignatureType(declFile, m, md.Type, depth+1); ok {
				// 再帰参照や条件型を含む場合は呼び出し時に型引数を再評価できるようにする。
				if len(m.TypeParameters()) == len(m.Parameters()) && md.Type != nil && md.Type.Kind == ast.KindTypeReference && c.arena.kinds[ft] == tkFunction {
					ret := c.arena.elems[c.arena.dataA[ft]+c.arena.dataB[ft]]
					if len(m.Parameters()) == 1 && c.arena.kinds[ret] == tkUnion || len(m.Parameters()) == 2 && ret == placeholder {
						if c.methodOrigin == nil {
							c.methodOrigin = make(map[uint32]irMethodOrigin)
						}
						env := map[string]uint32{}
						for i, tp := range tps {
							env[tp.Name().Text()] = resolvedArgs[i]
						}
						c.methodOrigin[ft] = irMethodOrigin{env, declFile, m}
					}
				}
				addClassProp(kid, ft, 0, true)
			}
		}
		c.arena.patchDataB(classThisTP, placeholder)
		c.currentThisTID = prevThis
		c.currentThisPH = prevThisPH
		delete(c.resolving, decl)
		if len(pKeys) > 0 {
			baseChain = append([]uint32{c.addRecordKeys(pKeys, pTIDs, pFlags)}, baseChain...)
		}
		// addRecordKeysはアリーナにコピーするので、作業領域を次の宣言で再利用できる。
		scratch.keys, scratch.types, scratch.flags = pKeys, pTIDs, pFlags
		clear(seen)
		c.interfacePool = append(c.interfacePool, scratch)
		if len(baseChain) > 0 {
			base := c.addIntersection(baseChain...)
			c.arena.patchDataB(placeholder, base)
			if c.nominals["Promise"] != 0 {
				var hasProm func(uint32, int) bool
				hasProm = func(t uint32, d int) bool {
					if d > 4 || int(t) >= len(c.arena.kinds) {
						return false
					}
					if c.arena.kinds[t] == tkNominal {
						if c.arena.dataA[t] == c.nominals["Promise"] {
							return true
						}
						if c.arena.dataB[t] != invalidIRID {
							return hasProm(c.arena.dataB[t], d+1)
						}
					}
					if c.arena.kinds[t] == tkIntersection {
						ist, icnt := c.arena.dataA[t], c.arena.dataB[t]
						for ii := uint32(0); ii < icnt; ii++ {
							if hasProm(c.arena.elems[ist+ii], d+1) {
								return true
							}
						}
					}
					return false
				}
				if hasProm(base, 0) {
					c.arena.addFlags(placeholder, flagAlias)
				}
			}
		}
		if len(typeArgs) == 0 && len(tps) == 0 {
			c.typeCache[decl] = placeholder
		} else if useGenericCache {
			c.storeInstantiation(gKey, placeholder)
		}
		if declFile != c.file && len(typeArgs) > 0 && len(resolvedArgs) == len(tps) {
			if c.importedClassInstances == nil {
				c.importedClassInstances = make(map[uint32]interfaceInstance)
			}
			c.importedClassInstances[placeholder] = interfaceInstance{decl, slices.Clone(resolvedArgs)}
		}
		if len(tps) == 0 && declFile != c.file && c.classDefaultCache[decl] == 0 {
			c.classDefaultCache[decl] = placeholder
		}
		return placeholder, true
	}
	return 0, false
}

func (c *irModuleChecker) bindDeclTypeParams(f *ast.SourceFile, tps []*ast.Node) (map[string]uint32, bool) {
	if len(tps) == 0 {
		return c.typeParamEnv, true
	}
	prev := c.typeParamEnv
	env := make(map[string]uint32, len(prev)+len(tps))
	for k, v := range prev {
		env[k] = v
	}
	c.typeParamEnv = env
	// Pass 1: bind placeholder type params so forward-referenced constraints like `<R extends Router<T>, T>` resolve.
	placeholders := make([]uint32, len(tps))
	for i, tp := range tps {
		name := tp.Name().Text()
		pid := c.arena.addNode(tkTypeParam, 0, 0, c.internKey("tp:"+name), invalidIRID)
		placeholders[i] = pid
		env[name] = pid
	}
	// Pass 2: lower constraints in fixpoint order so forward-referenced constraints
	// like `<const TType extends TObject['type'], const TObject extends { type: string }>` resolve cleanly.
	conDone := make([]bool, len(tps))
	conTIDs := make([]uint32, len(tps))
	for i := range conTIDs {
		conTIDs[i] = invalidIRID
		if tps[i].AsTypeParameterDeclaration().Constraint == nil {
			conDone[i] = true
		}
	}
	for round := 0; round < len(tps); round++ {
		progress := false
		allDone := true
		for i, tp := range tps {
			if conDone[i] {
				continue
			}
			allDone = false
			prevPend := len(c.pendingConstraintSubs)
			c.inTPConstraint++
			ct, ok := c.lowerTypeNode(f, tp.AsTypeParameterDeclaration().Constraint, 0)
			c.inTPConstraint--
			if ok {
				conTIDs[i] = ct
				c.arena.patchDataB(placeholders[i], ct)
				conDone[i] = true
				progress = true
			} else {
				c.pendingConstraintSubs = c.pendingConstraintSubs[:prevPend]
			}
		}
		if allDone || !progress {
			break
		}
	}
	for i := range tps {
		if !conDone[i] {
			c.typeParamEnv = prev
			return nil, false
		}
	}
	if len(c.resolving) == 0 && c.inTPConstraint == 0 && !c.drainPendingConstraintSubs() {
		c.typeParamEnv = prev
		return nil, false
	}
	for i, tp := range tps {
		tpDecl := tp.AsTypeParameterDeclaration()
		constraintTID := conTIDs[i]
		if tpDecl.DefaultType != nil {
			defTID, ok := c.lowerTypeNode(f, tpDecl.DefaultType, 0)
			if !ok {
				c.typeParamEnv = prev
				return nil, false
			}
			// Verify default satisfies constraint via verified PulsecTypeIR.isSubtype!
			if constraintTID != invalidIRID && !c.checkConstraintSubtype(defTID, constraintTID, 32) {
				c.typeParamEnv = prev
				return nil, false
			}
		}
		c.arena.patchDataB(placeholders[i], constraintTID)
	}
	return prev, true
}

func (c *irModuleChecker) resolveLocalNamespaceMember(f *ast.SourceFile, nsName, memberName string) (*ast.Node, *ast.SourceFile) {
	if f == nil {
		return nil, nil
	}
	var nsDecl *ast.Node
	nsFile := f
	if sym := f.Locals[nsName]; sym != nil {
		for _, d := range sym.Declarations {
			if d.Kind == ast.KindModuleDeclaration {
				nsDecl = d
				break
			}
			if ast.IsImportSpecifier(d) {
				impDecl := d.Parent.Parent.Parent
				if ast.IsImportDeclaration(impDecl) {
					if target := c.localTarget(f, impDecl.AsImportDeclaration().ModuleSpecifier); target != nil {
						if exp, ef := c.resolveExportDecl(target, originalName(d), 0); exp != nil {
							if exp.Kind == ast.KindModuleDeclaration {
								nsDecl = exp
								nsFile = ef
								break
							}
							if ef != nil && ef.Symbol != nil {
								if esym := ef.Symbol.Exports[originalName(d)]; esym != nil {
									for _, ed := range esym.Declarations {
										if ed.Kind == ast.KindModuleDeclaration {
											nsDecl = ed
											nsFile = ef
											break
										}
									}
									if nsDecl != nil {
										break
									}
								}
							}
						}
					}
				}
			}
		}
	}
	if nsDecl == nil {
		return nil, nil
	}
	body := nsDecl.AsModuleDeclaration().Body
	if body == nil || body.Kind != ast.KindModuleBlock {
		return nil, nil
	}
	for _, s := range body.AsModuleBlock().Statements.Nodes {
		if (s.Kind == ast.KindInterfaceDeclaration || s.Kind == ast.KindTypeAliasDeclaration) && s.Name() != nil && s.Name().Text() == memberName {
			return s, nsFile
		}
	}
	return nil, nil
}

func (c *irModuleChecker) resolveLocalNamespaceValueMember(f *ast.SourceFile, nsName, memberName string) (*ast.Node, *ast.SourceFile) {
	if f == nil {
		return nil, nil
	}
	var nsDecl *ast.Node
	nsFile := f
	if sym := f.Locals[nsName]; sym != nil {
		for _, d := range sym.Declarations {
			if d.Kind == ast.KindModuleDeclaration {
				nsDecl = d
				break
			}
			if ast.IsImportSpecifier(d) {
				impDecl := d.Parent.Parent.Parent
				if ast.IsImportDeclaration(impDecl) {
					if target := c.localTarget(f, impDecl.AsImportDeclaration().ModuleSpecifier); target != nil {
						if exp, ef := c.resolveExportDecl(target, originalName(d), 0); exp != nil && exp.Kind == ast.KindModuleDeclaration {
							nsDecl = exp
							nsFile = ef
							break
						}
					}
				}
			}
		}
	}
	if nsDecl == nil {
		return nil, nil
	}
	body := nsDecl.AsModuleDeclaration().Body
	if body == nil || body.Kind != ast.KindModuleBlock {
		return nil, nil
	}
	for _, s := range body.AsModuleBlock().Statements.Nodes {
		if s.Kind == ast.KindFunctionDeclaration && s.Name() != nil && s.Name().Text() == memberName {
			return s, nsFile
		}
		if s.Kind == ast.KindVariableStatement {
			for _, vd := range s.AsVariableStatement().DeclarationList.AsVariableDeclarationList().Declarations.Nodes {
				if ast.IsIdentifier(vd.Name()) && vd.Name().Text() == memberName {
					return vd, nsFile
				}
			}
		}
	}
	return nil, nil
}

func (c *irModuleChecker) resolveNamespace(f *ast.SourceFile, nsName string) *ast.SourceFile {
	if f == c.file && c.namespaces[nsName] != nil {
		return c.namespaces[nsName]
	}
	if f != nil && f.Locals[nsName] == nil && c.file.ScriptKind == core.ScriptKindTSX {
		var found *ast.SourceFile
		for _, sf := range c.program.GetSourceFiles() {
			if !sf.IsDeclarationFile || !ast.IsExternalModule(sf) {
				continue
			}
			for _, s := range sf.Statements.Nodes {
				if s.Kind == ast.KindNamespaceExportDeclaration && s.Name().Text() == nsName {
					if found != nil {
						return nil
					}
					found = sf
				}
			}
		}
		return found
	}
	if f == nil || f.Locals[nsName] == nil || len(f.Locals[nsName].Declarations) != 1 {
		return nil
	}
	d := f.Locals[nsName].Declarations[0]
	if !ast.IsNamespaceImport(d) {
		return nil
	}
	impDecl := d.Parent.Parent
	if !ast.IsImportDeclaration(impDecl) {
		return nil
	}
	return c.localTarget(f, impDecl.AsImportDeclaration().ModuleSpecifier)
}

func (c *irModuleChecker) lowerNamespaceMemberType(callerFile, mFile *ast.SourceFile, mDecl *ast.Node, typeArgs []*ast.Node, depth int) (uint32, bool) {
	prevNS := c.currentNS
	if mDecl.Parent != nil && mDecl.Parent.Parent != nil && mDecl.Parent.Parent.Kind == ast.KindModuleDeclaration {
		c.currentNS = mDecl.Parent.Parent
	}
	prevEnv := c.typeParamEnv
	defer func() {
		c.typeParamEnv = prevEnv
		c.currentNS = prevNS
	}()
	tps := mDecl.TypeParameters()
	if len(tps) > 0 {
		if len(typeArgs) > len(tps) {
			return 0, false
		}
		loweredArgs := make([]uint32, len(typeArgs))
		for i, ta := range typeArgs {
			var okA bool
			loweredArgs[i], okA = c.lowerTypeNode(callerFile, ta, depth+1)
			if !okA {
				return 0, false
			}
		}
		newEnv := c.copyTypeEnv()
		defer func() { c.envPool = append(c.envPool, newEnv) }()
		c.typeParamEnv = newEnv
		for i, tp := range tps {
			tpDecl := tp.AsTypeParameterDeclaration()
			var argTID uint32
			if i < len(loweredArgs) {
				argTID = loweredArgs[i]
			} else if tpDecl.DefaultType != nil {
				var okD bool
				argTID, okD = c.lowerTypeNode(mFile, tpDecl.DefaultType, depth+1)
				if !okD {
					return 0, false
				}
			} else {
				return 0, false
			}
			newEnv[tp.Name().Text()] = argTID
		}
	}
	if mDecl.Kind == ast.KindInterfaceDeclaration {
		if len(tps) <= 6 && c.genericCache != nil {
			key := genericCacheKey{decl: mDecl, n: -200 - len(tps)}
			ids := [...]*uint32{&key.a0, &key.a1, &key.a2, &key.a3, &key.a4, &key.a5}
			for i, tp := range tps {
				*ids[i] = c.typeParamEnv[tp.Name().Text()]
			}
			if id, ok := c.genericCache[key]; ok {
				return id, true
			}
			id, ok := c.lowerInterface(mFile, mDecl, depth+1)
			if ok {
				c.genericCache[key] = id
			}
			return id, ok
		}
		return c.lowerInterface(mFile, mDecl, depth+1)
	}
	if mDecl.Kind == ast.KindTypeAliasDeclaration {
		return c.lowerTypeNode(mFile, mDecl.Type(), depth+1)
	}
	return 0, false
}

// 再帰中のインターフェースごとに独立した作業領域を貸し出す。
type interfaceScratch struct {
	keys, types    []uint32
	flags          []uint8
	seen           map[uint32]int
	props, methods map[uint32]bool
}

func (c *irModuleChecker) takeInterfaceScratch() *interfaceScratch {
	var scratch *interfaceScratch
	if n := len(c.interfacePool); n > 0 {
		scratch = c.interfacePool[n-1]
		c.interfacePool = c.interfacePool[:n-1]
	} else {
		scratch = &interfaceScratch{seen: map[uint32]int{}, props: map[uint32]bool{}, methods: map[uint32]bool{}}
	}
	return scratch
}

func (c *irModuleChecker) lowerInterface(f *ast.SourceFile, decl *ast.Node, depth int) (uint32, bool) {
	return c.lowerInterfaceMembers(f, decl, decl.Members(), depth)
}

func (c *irModuleChecker) lowerInterfaceMembers(f *ast.SourceFile, decl *ast.Node, members []*ast.Node, depth int) (uint32, bool) {
	if depth > 160 {
		return 0, false
	}
	prevIfaceThis := c.currentThisTID
	prevIfacePH := c.currentThisPH
	phSelf, hasPHSelf := c.resolving[decl]
	ifaceThisCon := c.tObject
	if hasPHSelf {
		ifaceThisCon = phSelf
		c.currentThisPH = phSelf
	}
	ifaceThisTP := c.arena.addNode(tkTypeParam, 0, 0, c.internKey("this"), ifaceThisCon)
	if hasPHSelf && len(decl.TypeParameters()) == 0 && len(ast.GetExtendsHeritageClauseElements(decl)) == 0 {
		if c.activeIfaceThis == nil {
			c.activeIfaceThis = make(map[*ast.Node]uint32)
		}
		c.activeIfaceThis[decl] = ifaceThisTP
		defer delete(c.activeIfaceThis, decl)
	}
	c.currentThisTID = ifaceThisTP
	defer func() {
		c.currentThisTID = prevIfaceThis
		c.currentThisPH = prevIfacePH
	}()
	scratch := c.takeInterfaceScratch()
	pKeys, pTIDs, pFlags := scratch.keys[:0], scratch.types[:0], scratch.flags[:0]
	seen, ownPropSeen, ownMethodSeen := scratch.seen, scratch.props, scratch.methods
	defer func() {
		scratch.keys, scratch.types, scratch.flags = pKeys, pTIDs, pFlags
		clear(seen)
		clear(ownPropSeen)
		clear(ownMethodSeen)
		c.interfacePool = append(c.interfacePool, scratch)
	}()
	// メソッド追加前のthisは同じプロパティ列の接頭辞を参照できる。既存メソッドの上書き時は列を作り直す。
	var prefixStart, prefixLen, prefixCap int
	methodThis := func() uint32 {
		if prefixLen == 0 || len(pKeys) > prefixCap {
			prefixLen = 0
			prefixStart = len(c.arena.propKeys)
			size := len(pKeys) + min(len(decl.Members()), len(pKeys)+8)
			prefixCap = size
			c.reserveProps(size)
			c.arena.propKeys = append(c.arena.propKeys, make([]uint32, size)...)
			c.arena.propTypes = append(c.arena.propTypes, make([]uint32, size)...)
			c.arena.propFlags = append(c.arena.propFlags, make([]uint8, size)...)
		}
		for ; prefixLen < len(pKeys); prefixLen++ {
			k := pKeys[prefixLen]
			i := prefixStart + prefixLen
			c.arena.propKeys[i] = k
			c.arena.propTypes[i] = pTIDs[prefixLen]
			c.arena.propFlags[i] = c.recordPropFlags(k, pFlags[prefixLen])
		}
		return c.arena.addNode(tkRecord, 0, 0, uint32(prefixStart), uint32(prefixLen))
	}
	var methodEnv map[string]uint32
	addProps := func(file *ast.SourceFile, members []*ast.Node, methodsOnly bool, nonMethodsOnly bool) bool {
		for _, m := range members {
			isMethod := m.Kind == ast.KindMethodSignature
			if methodsOnly && !isMethod {
				continue
			}
			if nonMethodsOnly && isMethod {
				continue
			}
			switch m.Kind {
			case ast.KindPropertySignature, ast.KindGetAccessor:
				getter := m.Kind == ast.KindGetAccessor
				if getter && (m.Type() == nil || len(m.Parameters()) != 0 || m.Body() != nil || len(m.TypeParameters()) != 0) {
					return false
				}
				kid, ok := c.memberKeyID(file, m.Name())
				if !ok {
					return false
				}
				if _, exists := seen[kid]; exists {
					if file == c.file {
						return false
					}
					continue
				}
				pt := c.tAny
				if m.Type() != nil {
					prevPropThis := c.currentThisTID
					if hasPHSelf {
						c.currentThisTID = phSelf
					}
					c.guardedDepth++
					pt, ok = c.lowerTypeNode(file, m.Type(), depth+1)
					c.guardedDepth--
					c.currentThisTID = prevPropThis
					if !ok {
						irTrace(file, "interface %s prop %s failed", decl.Name().Text(), c.keyNames[kid])
						return false
					}
				}
				var fl uint8
				if !getter && m.AsPropertySignatureDeclaration().QuestionToken() != nil {
					fl |= flagOptional
					if !c.program.Options().ExactOptionalPropertyTypes.IsTrue() {
						pt = c.addUnion(pt, c.tUndefined)
					}
				}
				if getter || hasModifier(m, ast.KindReadonlyKeyword) {
					fl |= flagReadonly
				}
				seen[kid] = len(pKeys)
				ownPropSeen[kid] = true
				pKeys = append(pKeys, kid)
				pTIDs = append(pTIDs, pt)
				pFlags = append(pFlags, fl)
			case ast.KindMethodSignature:
				ms := m.AsMethodSignatureDeclaration()
				kid, ok := c.memberKeyID(file, ms.Name())
				if !ok {
					return false
				}
				var ft uint32
				pureMethod := false
				if len(decl.Members()) >= 20 && len(decl.TypeParameters()) > 0 {
					if c.methodSigPureCache == nil {
						c.methodSigPureCache = make(map[*ast.Node]int8, 64)
					}
					stPure := c.methodSigPureCache[m]
					if stPure == 0 {
						outerTPs := make(map[string]bool, len(decl.TypeParameters()))
						for _, tp := range decl.TypeParameters() {
							outerTPs[tp.Name().Text()] = true
						}
						ownTPs := map[string]bool{}
						for _, tp := range m.TypeParameters() {
							ownTPs[tp.Name().Text()] = true
						}
						pure := true
						var scan func(n *ast.Node)
						scan = func(n *ast.Node) {
							if n == nil || !pure {
								return
							}
							switch n.Kind {
							case ast.KindIndexedAccessType:
								pure = false
								return
							case ast.KindIdentifier:
								nm := n.Text()
								if (outerTPs[nm] && !ownTPs[nm]) || nm == "output" || nm == "input" {
									pure = false
									return
								}
							}
							n.ForEachChild(func(ch *ast.Node) bool {
								scan(ch)
								return !pure
							})
						}
						scan(m)
						if pure {
							stPure = 1
						} else {
							stPure = -1
						}
						c.methodSigPureCache[m] = stPure
					}
					pureMethod = stPure == 1
				}
				if pureMethod && c.methodSigCache != nil {
					if cachedFT, hit := c.methodSigCache[m]; hit {
						ft, ok = cachedFT, true
					}
				}
				if ft == 0 {
					var prevThisCon uint32
					var setThisCon bool
					if len(pKeys) > 0 {
						prevThisCon = c.arena.dataB[ifaceThisTP]
						if _, exists := seen[kid]; exists && prefixLen == 0 {
							c.arena.patchDataB(ifaceThisTP, c.addRecordKeys(pKeys, pTIDs, pFlags))
						} else {
							c.arena.patchDataB(ifaceThisTP, methodThis())
						}
						setThisCon = true
					}
					if file != c.file {
						c.inForeignMethodSig++
					}
					// メソッドのシグネチャを経由する再帰は、別名の直接参照とは区別する。
					c.guardedDepth++
					ft, ok = c.lowerSignatureType(file, m, ms.Type, depth+1)
					c.guardedDepth--
					if file != c.file {
						c.inForeignMethodSig--
					}
					if ok && pureMethod && c.cycleBreakGen == 0 {
						if c.methodSigCache == nil {
							c.methodSigCache = make(map[*ast.Node]uint32, 64)
						}
						c.methodSigCache[m] = ft
					}
					if ok && ms.Type != nil && ms.Type.Kind == ast.KindTypeReference {
						if c.methodOrigin == nil {
							c.methodOrigin = make(map[uint32]irMethodOrigin)
						}
						if methodEnv == nil && len(decl.TypeParameters()) > 0 {
							methodEnv = make(map[string]uint32)
							for _, tp := range decl.TypeParameters() {
								if val, found := c.typeParamEnv[tp.Name().Text()]; found {
									methodEnv[tp.Name().Text()] = val
								}
							}
						}
						c.methodOrigin[ft] = irMethodOrigin{methodEnv, file, m}
					}
					if setThisCon {
						c.arena.patchDataB(ifaceThisTP, prevThisCon)
					}
				}
				if !ok {
					irTrace(file, "interface method %s failed", c.keyNames[kid])
					return false
				}
				if idx, exists := seen[kid]; exists {
					prefixLen = 0
					if ownMethodSeen[kid] {
						// Merge overloaded method signatures from this interface into an intersection!
						pTIDs[idx] = c.addIntersection(pTIDs[idx], ft)
					} else {
						// Derived interface method overrides base method.
						ownMethodSeen[kid] = true
						pTIDs[idx] = ft
					}
					continue
				}
				ownMethodSeen[kid] = true
				var fl uint8
				if ms.QuestionToken() != nil {
					fl |= flagOptional
				}
				seen[kid] = len(pKeys)
				ownPropSeen[kid] = true
				pKeys = append(pKeys, kid)
				pTIDs = append(pTIDs, ft)
				pFlags = append(pFlags, fl)
			case ast.KindCallSignature:
				cs := m.AsCallSignatureDeclaration()
				ft, ok := c.lowerSignatureType(file, m, cs.Type, depth+1)
				if !ok {
					return false
				}
				ckid := c.internKey("__call")
				if idx, exists := seen[ckid]; exists {
					pTIDs[idx] = c.addIntersection(pTIDs[idx], ft)
				} else {
					seen[ckid] = len(pKeys)
					pKeys = append(pKeys, ckid)
					pTIDs = append(pTIDs, ft)
					pFlags = append(pFlags, 0)
				}
			case ast.KindConstructSignature:
				cs := m.AsConstructSignatureDeclaration()
				ft, ok := c.lowerSignatureType(file, m, cs.Type, depth+1)
				if !ok {
					return false
				}
				nkid := c.internKey("__new")
				if idx, exists := seen[nkid]; exists {
					pTIDs[idx] = c.addIntersection(pTIDs[idx], ft)
				} else {
					seen[nkid] = len(pKeys)
					pKeys = append(pKeys, nkid)
					pTIDs = append(pTIDs, ft)
					pFlags = append(pFlags, 0)
				}
			case ast.KindIndexSignature:
				isig := m.AsIndexSignatureDeclaration()
				params := m.Parameters()
				if len(params) != 1 || params[0].Type() == nil || isig.Type == nil {
					return false
				}
				keyT, okK := c.lowerTypeNode(file, params[0].Type(), depth+1)
				if !okK || !c.arena.isSubtype(keyT, c.addUnion(c.tString, c.tNumber, c.tSymbol), 32) {
					return false
				}
				var idxKey uint32
				if params[0].Type().Kind == ast.KindStringKeyword {
					idxKey = keyIndexString
				} else if params[0].Type().Kind == ast.KindNumberKeyword {
					idxKey = keyIndexNumber
				} else if isExactDollarTemplateIndex(params[0].Type()) {
					idxKey = keyIndexDollar
				} else if c.arena.isSubtype(c.tString, keyT, 32) {
					idxKey = keyIndexString
				}
				vt, ok := c.lowerTypeNode(file, isig.Type, depth+1)
				if !ok {
					return false
				}
				if idxKey != 0 {
					if _, exists := seen[idxKey]; !exists {
						seen[idxKey] = len(pKeys)
						pKeys = append(pKeys, idxKey)
						pTIDs = append(pTIDs, vt)
						pFlags = append(pFlags, 0)
					}
				}
			default:
				return false
			}
		}
		return true
	}
	// 1) Lower own non-method properties first (so they override base properties and are visible to `this` in methods).
	if !addProps(f, members, false, true) {
		return 0, false
	}
	var deferredSubs []deferredIfaceSub
	var genericBases []uint32
	var extraBases []uint32
	for _, base := range ast.GetExtendsHeritageClauseElements(decl) {
		var bDecl *ast.Node
		bFile := f
		bName := ""
		nameNode := ast.GetHeritageClauseElementName(base)
		if nameNode != nil && ast.IsIdentifier(nameNode) {
			bName = nameNode.Text()
		} else if nameNode != nil && ast.IsPropertyAccessExpression(nameNode) {
			pa := nameNode.AsPropertyAccessExpression()
			if ast.IsIdentifier(pa.Expression) && ast.IsIdentifier(pa.Name()) {
				if mDecl, mFile := c.resolveLocalNamespaceMember(f, pa.Expression.Text(), pa.Name().Text()); mDecl != nil && ast.IsInterfaceDeclaration(mDecl) {
					bDecl = mDecl
					bFile = mFile
					bName = pa.Name().Text()
				} else {
					ns := c.resolveNamespace(f, pa.Expression.Text())
					if ns == nil {
						return 0, false
					}
					if f == c.file {
						c.importUsed[pa.Expression.Text()] = true
					}
					bFile = ns
					bName = pa.Name().Text()
				}
			}
		} else if nameNode != nil && ast.IsQualifiedName(nameNode) {
			qn := nameNode.AsQualifiedName()
			if ast.IsIdentifier(qn.Left) && ast.IsIdentifier(qn.Right) {
				if mDecl, mFile := c.resolveLocalNamespaceMember(f, qn.Left.Text(), qn.Right.Text()); mDecl != nil && ast.IsInterfaceDeclaration(mDecl) {
					bDecl = mDecl
					bFile = mFile
					bName = qn.Right.Text()
				} else {
					ns := c.resolveNamespace(f, qn.Left.Text())
					if ns == nil {
						return 0, false
					}
					if f == c.file {
						c.importUsed[qn.Left.Text()] = true
					}
					bFile = ns
					bName = qn.Right.Text()
				}
			}
		}
		if bName == "" {
			irTrace(f, "lowerInterface: non-ident base kind=%v", base.Kind)
			return 0, false
		}
		if len(base.TypeArguments()) > 0 {
			if (bName == "Array" || bName == "ReadonlyArray") && len(base.TypeArguments()) == 1 {
				elemT, okE := c.lowerTypeNode(f, base.TypeArguments()[0], depth+1)
				if !okE {
					return 0, false
				}
				var arrFl uint8
				if bName == "ReadonlyArray" {
					arrFl = flagReadonly
				}
				extraBases = append(extraBases, c.arena.addNode(tkArray, arrFl, 0, elemT, 0))
				continue
			}
			// Generic base interface/type: resolve declaration in bFile, lower typeArgs in f!
			var bt uint32
			var ok bool
			if (bName == "Pick" || bName == "Omit") && ast.IsIdentifier(nameNode) && f.Locals[bName] == nil && c.currentNS == nil && len(base.TypeArguments()) == 2 {
				args := base.TypeArguments()
				src, valid := c.lowerTypeNode(f, args[0], depth+1)
				if !valid || c.arena.kinds[src] == tkTypeParam {
					return 0, false
				}
				keys, valid := c.lowerTypeNode(f, args[1], depth+1)
				if !valid {
					return 0, false
				}
				ids, valid := c.extractStringLiteralKeyIDs(keys)
				if !valid {
					return 0, false
				}
				// 循環するPickは同一ファイルの単独宣言に限定する。
				if bName == "Pick" && c.arena.kinds[src] == tkNominal && c.arena.dataB[src] == invalidIRID &&
					args[0].Kind == ast.KindTypeReference && ast.IsIdentifier(args[0].AsTypeReferenceNode().TypeName) {
					sym := f.Locals[args[0].AsTypeReferenceNode().TypeName.Text()]
					if sym == nil || len(sym.Declarations) != 1 {
						return 0, false
					}
					owner := sym.Declarations[0]
					if owner.Kind == ast.KindInterfaceDeclaration && len(owner.TypeParameters()) != 0 {
						if c.resolving[owner] != src {
							return 0, false
						}
						src, valid = c.pickRecursiveInterface(f, owner, args[0], ids, depth)
						if !valid {
							return 0, false
						}
					} else {
						self, active := c.activeIfaceThis[owner]
						if !active || c.resolving[owner] != src || c.arena.kinds[c.arena.dataB[self]] != tkRecord {
							return 0, false
						}
						// 未処理のオーバーロードを取り落とさないよう、宣言全体で一意性を確認する。
						for id := range ids {
							found := false
							for _, member := range owner.Members() {
								if member.Name() == nil || !ast.IsIdentifier(member.Name()) {
									return 0, false
								}
								if member.Name().Text() == c.keyNames[id] {
									if found || member.Kind != ast.KindMethodSignature {
										return 0, false
									}
									found = true
								}
							}
							if !found {
								return 0, false
							}
						}
						src = c.arena.dataB[self]
					}
				}
				bt = c.filterRecordIDs(src, ids, bName == "Pick")
				if bName == "Pick" && bt == src && c.arena.kinds[src] == tkNominal {
					baseID := c.arena.dataB[src]
					if baseID == c.tObject || (int(baseID) < len(c.arena.kinds) && c.arena.kinds[baseID] == tkIntersection) {
						bt, ok = c.pickImportedMethods(f, args[0], ids, depth)
						if !ok {
							return 0, false
						}
					}
				}
				ok = bt != src && c.arena.kinds[bt] == tkRecord && (bName != "Pick" || int(c.arena.dataB[bt]) == len(ids))
			} else if bDecl != nil {
				bt, ok = c.lowerNamespaceMemberType(f, bFile, bDecl, base.TypeArguments(), depth+1)
			} else {
				bt, ok = c.resolveDeclaredTypeIn(f, bFile, bName, base.TypeArguments(), depth+1)
			}
			if !ok || int(bt) >= len(c.arena.kinds) {
				irTrace(f, "lowerInterface: generic base %s failed (ok=%v)", bName, ok)
				return 0, false
			}
			if bName == "Promise" && len(base.TypeArguments()) == 1 {
				if pNom, okP := c.lowerBuiltinTypeRef(f, "Promise", base.TypeArguments(), depth+1); okP {
					extraBases = append(extraBases, pNom)
				}
			}
			if c.arena.kinds[bt] == tkNominal && c.arena.dataB[bt] != invalidIRID && int(c.arena.dataB[bt]) < len(c.arena.kinds) {
				bt = c.arena.dataB[bt]
			}
			if c.arena.kinds[bt] == tkNominal && c.arena.dataB[bt] == invalidIRID {
				if len(pKeys) == 0 && len(ast.GetExtendsHeritageClauseElements(decl)) == 1 {
					return bt, true
				}
				extraBases = append(extraBases, bt)
				continue
			}
			genericBases = append(genericBases, bt)
			if c.arena.kinds[bt] == tkFunction {
				if len(pKeys) == 0 && len(ast.GetExtendsHeritageClauseElements(decl)) == 1 {
					return bt, true
				}
				kid := c.internKey("__call")
				if _, exists := seen[kid]; !exists {
					seen[kid] = len(pKeys)
					pKeys = append(pKeys, kid)
					pTIDs = append(pTIDs, bt)
					pFlags = append(pFlags, 0)
				}
				continue
			}
			var mergeBase func(m uint32) bool
			mergeBase = func(m uint32) bool {
				if int(m) >= len(c.arena.kinds) {
					return false
				}
				for d := 0; d < 6 && int(m) < len(c.arena.kinds) && c.arena.kinds[m] == tkNominal && c.arena.dataB[m] != invalidIRID && int(c.arena.dataB[m]) < len(c.arena.kinds); d++ {
					m = c.arena.dataB[m]
				}
				if c.arena.kinds[m] == tkIntersection {
					ist, icnt := c.arena.dataA[m], c.arena.dataB[m]
					for ii := uint32(0); ii < icnt; ii++ {
						if !mergeBase(c.arena.elems[ist+ii]) {
							return false
						}
					}
					return true
				}
				if c.arena.kinds[m] == tkNominal && c.arena.dataB[m] == invalidIRID {
					extraBases = append(extraBases, m)
					return true
				}
				if c.arena.kinds[m] == tkFunction {
					kid := c.internKey("__call")
					if idx, exists := seen[kid]; exists {
						pTIDs[idx] = c.addIntersection(pTIDs[idx], m)
					} else {
						seen[kid] = len(pKeys)
						pKeys = append(pKeys, kid)
						pTIDs = append(pTIDs, m)
						pFlags = append(pFlags, 0)
					}
					return true
				}
				if c.arena.kinds[m] != tkRecord {
					return false
				}
				st, cnt := c.arena.dataA[m], c.arena.dataB[m]
				for i := uint32(0); i < cnt; i++ {
					kid := c.arena.propKeys[st+i]
					if idx, exists := seen[kid]; exists {
						basePT := c.arena.propTypes[st+i]
						if !ownPropSeen[kid] && c.arena.isSubtype(basePT, pTIDs[idx], 64) {
							pTIDs[idx] = basePT
							if c.arena.propFlags[st+i]&flagOptional == 0 {
								pFlags[idx] &^= flagOptional
							}
						} else if !c.arena.isSubtype(pTIDs[idx], basePT, 64) {
							if (hasPHSelf && c.arena.dataB[phSelf] == invalidIRID) || len(c.fnValResolving) > 0 {
								deferredSubs = append(deferredSubs, deferredIfaceSub{derived: pTIDs[idx], base: basePT})
							} else {
								irTrace(f, "lowerInterface %s override prop %q failed: %d(k=%d) not <: %d(k=%d)", decl.Name().Text(), c.keyNames[kid], pTIDs[idx], c.arena.kinds[pTIDs[idx]], basePT, c.arena.kinds[basePT])
								return false
							}
						}
						if c.arena.propFlags[st+i]&flagOptional == 0 && pFlags[idx]&flagOptional != 0 {
							return false
						}
					} else {
						seen[kid] = len(pKeys)
						pKeys = append(pKeys, kid)
						pTIDs = append(pTIDs, c.arena.propTypes[st+i])
						pFlags = append(pFlags, c.arena.propFlags[st+i])
					}
				}
				return true
			}
			if c.arena.kinds[bt] == tkIntersection {
				ist, icnt := c.arena.dataA[bt], c.arena.dataB[bt]
				for ii := uint32(0); ii < icnt; ii++ {
					if !mergeBase(c.arena.elems[ist+ii]) {
						return 0, false
					}
				}
				continue
			}
			if !mergeBase(bt) {
				return 0, false
			}
			continue
		}
		if bDecl == nil {
			if ed, ef := c.resolveExportDecl(bFile, bName, 0); ed != nil {
				bDecl = ed
				bFile = ef
			}
		}
		if bDecl == nil && bFile.Locals[bName] != nil && len(bFile.Locals[bName].Declarations) > 1 {
			for _, d := range bFile.Locals[bName].Declarations {
				if ast.IsInterfaceDeclaration(d) || ast.IsTypeAliasDeclaration(d) {
					bDecl = d
					break
				}
			}
		}
		if bDecl == nil && bFile.Locals[bName] != nil && len(bFile.Locals[bName].Declarations) == 1 {
			d := bFile.Locals[bName].Declarations[0]
			if ast.IsImportSpecifier(d) {
				if bFile == c.file {
					c.importUsed[bName] = true
				}
				impDecl := d.Parent.Parent.Parent
				if ast.IsImportDeclaration(impDecl) {
					target := c.localTarget(bFile, impDecl.AsImportDeclaration().ModuleSpecifier)
					if target != nil {
						bDecl, bFile = uniqueExport(target, originalName(d)), target
						if bDecl == nil {
							bDecl, bFile = c.resolveExportDecl(target, originalName(d), 0)
						}
					}
				}
			} else {
				bDecl = d
			}
		}
		if bDecl == nil && c.currentNS != nil && c.currentNS.AsModuleDeclaration().Body != nil && c.currentNS.AsModuleDeclaration().Body.Kind == ast.KindModuleBlock {
			for _, s := range c.currentNS.AsModuleDeclaration().Body.AsModuleBlock().Statements.Nodes {
				if (ast.IsInterfaceDeclaration(s) || ast.IsTypeAliasDeclaration(s)) && s.Name() != nil && s.Name().Text() == bName {
					bDecl = s
					break
				}
			}
		}
		if bDecl == nil {
			bDecl, bFile = c.resolveAmbientDecl(bName)
		}
		if bDecl == nil || (!ast.IsInterfaceDeclaration(bDecl) && !ast.IsTypeAliasDeclaration(bDecl)) {
			irTrace(f, "lowerInterface: base %s not interface", bName)
			return 0, false
		}
		prevNS := c.currentNS
		if bDecl.Parent != nil && bDecl.Parent.Parent != nil && bDecl.Parent.Parent.Kind == ast.KindModuleDeclaration {
			c.currentNS = bDecl.Parent.Parent
		}
		var bt uint32
		var ok bool
		if prev, active := c.resolving[bDecl]; active {
			bt, ok = prev, true
		} else if len(bDecl.TypeParameters()) == 0 && c.typeCache[bDecl] != 0 {
			bt, ok = c.typeCache[bDecl], true
		} else if len(bDecl.TypeParameters()) > 0 {
			bt, ok = c.lowerNamespaceMemberType(f, bFile, bDecl, nil, depth+1)
		} else if ast.IsTypeAliasDeclaration(bDecl) {
			bt, ok = c.lowerTypeNode(bFile, bDecl.Type(), depth+1)
		} else {
			bt, ok = c.lowerNamespaceMemberType(f, bFile, bDecl, nil, depth)
		}
		c.currentNS = prevNS
		if !ok || int(bt) >= len(c.arena.kinds) {
			return 0, false
		}
		if c.arena.kinds[bt] == tkNominal && c.arena.dataB[bt] != invalidIRID && int(c.arena.dataB[bt]) < len(c.arena.kinds) {
			bt = c.arena.dataB[bt]
		}
		if c.arena.kinds[bt] == tkNominal && c.arena.dataB[bt] == invalidIRID {
			extraBases = append(extraBases, bt)
			continue
		}
		var mergeNonGenBase func(m uint32) bool
		mergeNonGenBase = func(m uint32) bool {
			for d := 0; d < 6 && int(m) < len(c.arena.kinds) && c.arena.kinds[m] == tkNominal && c.arena.dataB[m] != invalidIRID && int(c.arena.dataB[m]) < len(c.arena.kinds); d++ {
				m = c.arena.dataB[m]
			}
			if int(m) >= len(c.arena.kinds) {
				return false
			}
			if c.arena.kinds[m] == tkNominal && c.arena.dataB[m] == invalidIRID {
				extraBases = append(extraBases, m)
				return true
			}
			if c.arena.kinds[m] == tkIntersection {
				ist, icnt := c.arena.dataA[m], c.arena.dataB[m]
				for ii := uint32(0); ii < icnt; ii++ {
					if !mergeNonGenBase(c.arena.elems[ist+ii]) {
						return false
					}
				}
				return true
			}
			if c.arena.kinds[m] != tkRecord {
				return false
			}
			st, cnt := c.arena.dataA[m], c.arena.dataB[m]
			for i := uint32(0); i < cnt; i++ {
				kid := c.arena.propKeys[st+i]
				if idx, exists := seen[kid]; exists {
					if !c.arena.isSubtype(pTIDs[idx], c.arena.propTypes[st+i], 64) {
						if (hasPHSelf && c.arena.dataB[phSelf] == invalidIRID) || len(c.fnValResolving) > 0 {
							deferredSubs = append(deferredSubs, deferredIfaceSub{derived: pTIDs[idx], base: c.arena.propTypes[st+i]})
						} else {
							irTrace(f, "lowerInterface %s base prop %q failed: %d(k=%d) not <: %d(k=%d)", decl.Name().Text(), c.keyNames[kid], pTIDs[idx], c.arena.kinds[pTIDs[idx]], c.arena.propTypes[st+i], c.arena.kinds[c.arena.propTypes[st+i]])
							return false
						}
					}
					if c.arena.propFlags[st+i]&flagOptional == 0 && pFlags[idx]&flagOptional != 0 {
						return false
					}
				} else {
					seen[kid] = len(pKeys)
					pKeys = append(pKeys, kid)
					pTIDs = append(pTIDs, c.arena.propTypes[st+i])
					pFlags = append(pFlags, c.arena.propFlags[st+i])
				}
			}
			return true
		}
		if !mergeNonGenBase(bt) {
			return 0, false
		}
	}
	// 2) Now lower own method signatures (with inherited base properties like `_zod` already in `pKeys` for `this[...]`).

	if !addProps(f, members, true, false) {
		return 0, false
	}
	if idx, hasStrIdx := seen[keyIndexString]; hasStrIdx {
		strIdxVal := pTIDs[idx]
		for i, k := range pKeys {
			if k != keyIndexString && k != keyIndexNumber && k != c.internKey("__call") && k != c.internKey("__new") {
				if !c.arena.isSubtype(pTIDs[i], strIdxVal, 32) {
					return 0, false
				}
			}
		}
	}
	if callKey := c.internKey("__call"); slices.Contains(pKeys, callKey) {
		var callTIDs []uint32
		var restKeys, restTIDs []uint32
		var restFlags []uint8
		for i, k := range pKeys {
			if k == callKey {
				callTIDs = append(callTIDs, pTIDs[i])
			} else {
				restKeys = append(restKeys, k)
				restTIDs = append(restTIDs, pTIDs[i])
				restFlags = append(restFlags, pFlags[i])
			}
		}
		if len(callTIDs) > 0 {
			callT := c.addIntersection(callTIDs...)
			if len(restKeys) == 0 {
				return callT, true
			}
			return c.addIntersection(callT, c.addRecordKeys(restKeys, restTIDs, restFlags)), true
		}
	}
	recTID := c.addRecordKeys(pKeys, pTIDs, pFlags)
	if len(deferredSubs) > 0 {
		var prevB uint32
		if hasPHSelf {
			prevB = c.arena.dataB[phSelf]
			c.arena.patchDataB(phSelf, recTID)
		}
		for _, ds := range deferredSubs {
			if !c.arena.isSubtype(ds.derived, ds.base, 64) {
				if len(c.fnValResolving) > 0 {
					c.pendingFnSubs = append(c.pendingFnSubs, ds)
					continue
				}
				if len(c.resolving) > 1 {
					c.pendingConstraintSubs = append(c.pendingConstraintSubs, ds)
					continue
				}
				if hasPHSelf {
					c.arena.patchDataB(phSelf, prevB)
				}
				irTrace(f, "lowerInterface %s deferred sub failed: %d(k=%d) not <: %d(k=%d)", decl.Name().Text(), ds.derived, c.arena.kinds[ds.derived], ds.base, c.arena.kinds[ds.base])
				c.traceRecDiff(ds.derived, ds.base, 0)
				return 0, false
			}
		}
	}
	if len(genericBases) > 0 {
		c.interfaceBases[recTID] = genericBases
	}
	resTID := recTID
	if len(extraBases) > 0 {
		parts := append(extraBases, recTID)
		resTID = c.addIntersection(parts...)
	}
	if !hasPHSelf {
		c.arena.patchDataB(ifaceThisTP, resTID)
	}
	return resTID, true
}

func (c *irModuleChecker) collectIndexedValues(tid uint32, depth int) (uint32, bool) {
	if depth > 4 || int(tid) >= len(c.arena.kinds) {
		return 0, false
	}
	switch c.arena.kinds[tid] {
	case tkNominal:
		if c.arena.dataB[tid] != invalidIRID {
			return c.collectIndexedValues(c.arena.dataB[tid], depth+1)
		}
	case tkTypeParam:
		if c.arena.dataB[tid] != invalidIRID {
			return c.collectIndexedValues(c.arena.dataB[tid], depth+1)
		}
	case tkIntersection:
		ist, icnt := c.arena.dataA[tid], c.arena.dataB[tid]
		var found []uint32
		for ii := uint32(0); ii < icnt; ii++ {
			m := c.arena.elems[ist+ii]
			if m == c.tObject || m == c.tUnknown || m == c.tAny {
				continue
			}
			if v, ok := c.collectIndexedValues(m, depth+1); ok {
				found = append(found, v)
			}
		}
		if len(found) == 1 {
			return found[0], true
		}
		if len(found) > 1 {
			return c.addIntersection(found...), true
		}
	case tkRecord:
		st, cnt := c.arena.dataA[tid], c.arena.dataB[tid]
		if cnt == 0 {
			return 0, false
		}
		vals := make([]uint32, 0, cnt)
		for pi := uint32(0); pi < cnt; pi++ {
			pt := c.arena.propTypes[st+pi]
			if c.arena.propFlags[st+pi]&flagOptional != 0 {
				pt = c.addUnion(pt, c.tUndefined)
			}
			vals = append(vals, pt)
		}
		return c.addUnion(vals...), true
	case tkArray:
		return c.arena.dataA[tid], true
	case tkTuple:
		st, cnt := c.arena.dataA[tid], c.arena.dataB[tid]
		if cnt > 0 {
			return c.addUnion(c.arena.elems[st : st+cnt]...), true
		}
	case tkUnion:
		st, cnt := c.arena.dataA[tid], c.arena.dataB[tid]
		if cnt == 0 {
			return 0, false
		}
		vals := make([]uint32, 0, cnt)
		for ui := uint32(0); ui < cnt; ui++ {
			v, ok := c.collectIndexedValues(c.arena.elems[st+ui], depth+1)
			if !ok {
				return 0, false
			}
			vals = append(vals, v)
		}
		return c.addUnion(vals...), true
	}
	return 0, false
}

func (c *irModuleChecker) recordsHaveDisjointProp(a, b uint32) bool {
	return c.recordsHaveDisjointPropDepth(a, b, 0)
}

func (c *irModuleChecker) recordsHaveDisjointLiteralProp(a, b uint32) bool {
	if int(a) >= len(c.arena.kinds) || int(b) >= len(c.arena.kinds) {
		return false
	}
	unwrap := func(t uint32) uint32 {
		for d := 0; d < 4 && int(t) < len(c.arena.kinds) && c.arena.kinds[t] == tkNominal && c.arena.dataB[t] != invalidIRID; d++ {
			t = c.arena.dataB[t]
		}
		return t
	}
	ra, rb := unwrap(a), unwrap(b)
	if int(ra) >= len(c.arena.kinds) || int(rb) >= len(c.arena.kinds) || c.arena.kinds[ra] != tkRecord || c.arena.kinds[rb] != tkRecord {
		return false
	}
	sa, ca := c.arena.dataA[ra], c.arena.dataB[ra]
	for i := uint32(0); i < ca; i++ {
		k := c.arena.propKeys[sa+i]
		if k == keyIndexString || k == keyIndexNumber {
			continue
		}
		pa := c.arena.propTypes[sa+i]
		if int(pa) >= len(c.arena.kinds) || c.arena.kinds[pa] != tkLiteral {
			continue
		}
		pb, _, ok := c.arena.lookupProp(rb, k, 16)
		if !ok || int(pb) >= len(c.arena.kinds) || c.arena.kinds[pb] != tkLiteral {
			continue
		}
		if !c.arena.checkBinaryOp(bopEq, pa, pb, 32) {
			return true
		}
	}
	return false
}

func (c *irModuleChecker) recordsHaveDisjointPropDepth(a, b uint32, depth int) bool {
	if depth > 4 || int(a) >= len(c.arena.kinds) || int(b) >= len(c.arena.kinds) {
		return false
	}
	if c.arena.kinds[b] == tkUnion {
		st, cnt := c.arena.dataA[b], c.arena.dataB[b]
		if cnt == 0 {
			return false
		}
		for i := uint32(0); i < cnt; i++ {
			if !c.recordsHaveDisjointPropDepth(a, c.arena.elems[st+i], depth+1) {
				return false
			}
		}
		return true
	}
	if c.arena.kinds[a] == tkUnion {
		st, cnt := c.arena.dataA[a], c.arena.dataB[a]
		if cnt == 0 {
			return false
		}
		for i := uint32(0); i < cnt; i++ {
			if !c.recordsHaveDisjointPropDepth(c.arena.elems[st+i], b, depth+1) {
				return false
			}
		}
		return true
	}
	unwrapRec := func(t uint32) uint32 {
		for d := 0; d < 4 && int(t) < len(c.arena.kinds) && c.arena.kinds[t] == tkNominal && c.arena.dataB[t] != invalidIRID; d++ {
			t = c.arena.dataB[t]
		}
		return t
	}
	ra, rb := unwrapRec(a), unwrapRec(b)
	if int(ra) >= len(c.arena.kinds) || int(rb) >= len(c.arena.kinds) || c.arena.kinds[ra] != tkRecord || c.arena.kinds[rb] != tkRecord {
		return false
	}
	sa, ca := c.arena.dataA[ra], c.arena.dataB[ra]
	for i := uint32(0); i < ca; i++ {
		k := c.arena.propKeys[sa+i]
		if k == keyIndexString || k == keyIndexNumber {
			continue
		}
		pb, pfb, ok := c.arena.lookupProp(rb, k, 16)
		if !ok {
			continue
		}
		pa := c.arena.propTypes[sa+i]
		if c.arena.propFlags[sa+i]&flagOptional != 0 {
			pa = c.addUnion(pa, c.tUndefined)
		}
		if pfb&flagOptional != 0 {
			pb = c.addUnion(pb, c.tUndefined)
		}
		paIsTP := int(pa) < len(c.arena.kinds) && c.arena.kinds[pa] == tkTypeParam
		pbIsTP := int(pb) < len(c.arena.kinds) && c.arena.kinds[pb] == tkTypeParam
		if paIsTP && !pbIsTP {
			if con := c.arena.dataB[pa]; con != invalidIRID {
				pa = con
			} else {
				pa = c.tUnknown
			}
		} else if pbIsTP && !paIsTP {
			if con := c.arena.dataB[pb]; con != invalidIRID {
				pb = con
			} else {
				pb = c.tUnknown
			}
		}
		if !c.arena.checkBinaryOp(bopEq, pa, pb, 32) {
			// 同じジェネリック基底から継承したメソッドは型引数によりシグネチャが変わる。
			if c.sharedGenericProperty(ra, rb, k, pa, pb) {
				if c.methodSignatures(pa) && c.methodSignatures(pb) {
					continue
				}
				if c.arena.kinds[pa] == tkRecord && c.arena.kinds[pb] == tkRecord && depth < 4 && !c.recordsHaveDisjointPropDepth(pa, pb, depth+1) {
					continue
				}
			}
			return true
		}
	}
	return false
}

func (c *irModuleChecker) extractContextualFnHint(hintTID uint32, numParams int) ([]uint32, uint32, bool) {
	return c.extractContextualFnHintDepth(hintTID, numParams, 0)
}

func (c *irModuleChecker) extractContextualFnHintDepth(hintTID uint32, numParams int, depth int) ([]uint32, uint32, bool) {
	if depth > 6 || hintTID == invalidIRID || int(hintTID) >= len(c.arena.kinds) {
		return nil, invalidIRID, false
	}
	switch c.arena.kinds[hintTID] {
	case tkTypeParam:
		return c.extractContextualFnHintDepth(c.arena.dataB[hintTID], numParams, depth+1)
	case tkFunction:
		fst, fcnt := c.arena.dataA[hintTID], c.arena.dataB[hintTID]
		ep := make([]uint32, fcnt)
		copy(ep, c.arena.elems[fst:fst+fcnt])
		if c.arena.flags[hintTID]&flagRest != 0 && len(ep) > 0 {
			restT := ep[len(ep)-1]
			for len(ep) < numParams {
				ep = append(ep, restT)
			}
		}
		return ep, c.arena.elems[fst+fcnt], true
	case tkRecord, tkNominal:
		if callSig, okC := c.lookupProp(hintTID, "__call"); okC {
			return c.extractContextualFnHintDepth(callSig, numParams, depth+1)
		}
		if c.arena.kinds[hintTID] == tkNominal && c.arena.dataB[hintTID] != invalidIRID {
			return c.extractContextualFnHintDepth(c.arena.dataB[hintTID], numParams, depth+1)
		}
	case tkIntersection:
		ist, icnt := c.arena.dataA[hintTID], c.arena.dataB[hintTID]
		var mergedParams []uint32
		var rets []uint32
		found := false
		for ii := uint32(0); ii < icnt; ii++ {
			ep, ret, ok := c.extractContextualFnHintDepth(c.arena.elems[ist+ii], numParams, depth+1)
			if !ok {
				continue
			}
			found = true
			if len(ep) > len(mergedParams) {
				oldLen := len(mergedParams)
				mergedParams = append(mergedParams, make([]uint32, len(ep)-oldLen)...)
				for k := oldLen; k < len(ep); k++ {
					mergedParams[k] = ep[k]
				}
			}
			for k := 0; k < len(ep) && k < len(mergedParams); k++ {
				mergedParams[k] = c.addUnion(mergedParams[k], ep[k])
			}
			if ret != invalidIRID {
				rets = append(rets, ret)
			}
		}
		if found {
			retHint := invalidIRID
			if len(rets) > 0 {
				retHint = c.addUnion(rets...)
			}
			return mergedParams, retHint, true
		}
	case tkUnion:
		ust, ucnt := c.arena.dataA[hintTID], c.arena.dataB[hintTID]
		var mergedParams []uint32
		var rets []uint32
		found := false
		for ui := uint32(0); ui < ucnt; ui++ {
			ep, ret, ok := c.extractContextualFnHintDepth(c.arena.elems[ust+ui], numParams, depth+1)
			if !ok {
				continue
			}
			found = true
			if len(ep) > len(mergedParams) {
				oldLen := len(mergedParams)
				mergedParams = append(mergedParams, make([]uint32, len(ep)-oldLen)...)
				for k := oldLen; k < len(ep); k++ {
					mergedParams[k] = ep[k]
				}
			}
			for k := 0; k < len(ep) && k < len(mergedParams); k++ {
				mergedParams[k] = c.addUnion(mergedParams[k], ep[k])
			}
			if ret != invalidIRID {
				rets = append(rets, ret)
			}
		}
		if found {
			retHint := invalidIRID
			if len(rets) > 0 {
				retHint = c.addUnion(rets...)
			}
			return mergedParams, retHint, true
		}
	}
	return nil, invalidIRID, false
}

func (c *irModuleChecker) resolveNamespaceRecord(nsFile *ast.SourceFile) (uint32, bool) {
	if nsFile == nil || nsFile.Symbol == nil {
		return 0, false
	}
	if cached, ok := c.valCache[nsFile.AsNode()]; ok {
		return cached, true
	}
	nameOrigin := map[string]*ast.SourceFile{}
	visited := map[*ast.SourceFile]bool{}
	var collectNames func(sf *ast.SourceFile, fromStar bool, d int)
	collectNames = func(sf *ast.SourceFile, fromStar bool, d int) {
		if sf == nil || d > 8 || visited[sf] {
			return
		}
		visited[sf] = true
		if sf.Symbol != nil {
			for k := range sf.Symbol.Exports {
				if k == "__export" || k == "export=" || (fromStar && k == "default") {
					continue
				}
				if _, exists := nameOrigin[k]; !exists {
					nameOrigin[k] = sf
				}
			}
		}
		for _, stmt := range sf.Statements.Nodes {
			if stmt.Kind == ast.KindExportDeclaration {
				ed := stmt.AsExportDeclaration()
				if ed.ExportClause == nil && ed.ModuleSpecifier != nil {
					if target := c.localTarget(sf, ed.ModuleSpecifier); target != nil {
						collectNames(target, true, d+1)
					}
				}
			}
		}
	}
	collectNames(nsFile, false, 0)
	names := make([]string, 0, len(nameOrigin))
	for k := range nameOrigin {
		names = append(names, k)
	}
	sort.Strings(names)
	var keys []uint32
	var tids []uint32
	var flags []uint8
	for _, k := range names {
		if vt, ok := c.resolveExportValueType(nameOrigin[k], k); ok {
			keys = append(keys, c.internKey(k))
			tids = append(tids, vt)
			flags = append(flags, flagReadonly)
		}
	}
	if len(keys) == 0 {
		return 0, false
	}
	rec := c.addRecordKeys(keys, tids, flags)
	c.valCache[nsFile.AsNode()] = rec
	return rec, true
}

func (c *irModuleChecker) instantiateClassWithAny(declFile *ast.SourceFile, decl *ast.Node) (uint32, bool) {
	if decl == nil || declFile == nil || decl.Name() == nil {
		return 0, false
	}
	tps := decl.TypeParameters()
	if decl.Kind == ast.KindClassDeclaration && c.inTPConstraint > 0 {
		allDefault := true
		for _, tp := range tps {
			if tp.AsTypeParameterDeclaration().DefaultType == nil {
				allDefault = false
				break
			}
		}
		if allDefault {
			if prev, active := c.resolving[decl]; active {
				return prev, true
			}
		}
	}
	prevEnv := c.typeParamEnv
	newEnv := make(map[string]uint32, len(prevEnv)+len(tps))
	for k, v := range prevEnv {
		newEnv[k] = v
	}
	for _, tp := range tps {
		newEnv[tp.Name().Text()] = c.tAny
	}
	c.typeParamEnv = newEnv
	defer func() { c.typeParamEnv = prevEnv }()
	name := decl.Name().Text()
	placeholder := c.internNominal(name, c.tObject, invalidIRID)
	c.resolving[decl] = placeholder
	defer delete(c.resolving, decl)
	var pKeys []uint32
	var pTIDs []uint32
	var pFlags []uint8
	seen := map[uint32]int{}
	for _, m := range decl.Members() {
		if hasModifier(m, ast.KindStaticKeyword) || hasModifier(m, ast.KindPrivateKeyword) || hasModifier(m, ast.KindProtectedKeyword) {
			continue
		}
		if m.Name() != nil && m.Name().Kind == ast.KindPrivateIdentifier {
			continue
		}
		switch m.Kind {
		case ast.KindPropertyDeclaration:
			pd := m.AsPropertyDeclaration()
			kid, ok := c.memberKeyID(declFile, pd.Name())
			if !ok {
				continue
			}
			vt := c.tAny
			if pd.Type != nil {
				if t, okT := c.lowerTypeNode(declFile, pd.Type, 1); okT {
					vt = t
				}
			}
			var fl uint8
			if pd.QuestionToken() != nil {
				fl |= flagOptional
			}
			seen[kid] = len(pKeys)
			pKeys = append(pKeys, kid)
			pTIDs = append(pTIDs, vt)
			pFlags = append(pFlags, fl)
		case ast.KindMethodDeclaration:
			md := m.AsMethodDeclaration()
			kid, ok := c.memberKeyID(declFile, md.Name())
			if !ok {
				continue
			}
			if ft, okF := c.lowerSignatureType(declFile, m, md.Type, 1); okF {
				if idx, exists := seen[kid]; exists {
					pTIDs[idx] = c.addIntersection(pTIDs[idx], ft)
				} else {
					seen[kid] = len(pKeys)
					pKeys = append(pKeys, kid)
					pTIDs = append(pTIDs, ft)
					pFlags = append(pFlags, 0)
				}
			}
		case ast.KindGetAccessor:
			ga := m.AsGetAccessorDeclaration()
			kid, ok := c.memberKeyID(declFile, ga.Name())
			if !ok {
				continue
			}
			gt := c.tAny
			if ga.Type != nil {
				if t, okT := c.lowerTypeNode(declFile, ga.Type, 1); okT {
					gt = t
				}
			}
			if idx, exists := seen[kid]; exists {
				pTIDs[idx] = gt
			} else {
				seen[kid] = len(pKeys)
				pKeys = append(pKeys, kid)
				pTIDs = append(pTIDs, gt)
				pFlags = append(pFlags, flagReadonly)
			}
		case ast.KindSetAccessor:
			sa := m.AsSetAccessorDeclaration()
			kid, ok := c.memberKeyID(declFile, sa.Name())
			if !ok {
				continue
			}
			if idx, exists := seen[kid]; exists {
				pFlags[idx] &^= flagReadonly
			} else {
				st := c.tAny
				if len(m.Parameters()) > 0 && m.Parameters()[0].Type() != nil {
					if t, okT := c.lowerTypeNode(declFile, m.Parameters()[0].Type(), 1); okT {
						st = t
					}
				}
				seen[kid] = len(pKeys)
				pKeys = append(pKeys, kid)
				pTIDs = append(pTIDs, st)
				pFlags = append(pFlags, 0)
			}
		}
	}
	var baseChain []uint32
	for _, ext := range ast.GetExtendsHeritageClauseElements(decl) {
		en := ast.GetHeritageClauseElementName(ext)
		if en != nil && ast.IsIdentifier(en) {
			bName := en.Text()
			if bName == "Error" || bName == "TypeError" || bName == "RangeError" || bName == "SyntaxError" {
				baseChain = append(baseChain, c.tError)
			} else if bt, ok := c.resolveDeclaredType(declFile, bName, ext.TypeArguments(), 1); ok {
				baseChain = append(baseChain, bt)
			}
		}
	}
	parts := baseChain
	if len(pKeys) > 0 {
		parts = append([]uint32{c.addRecordKeys(pKeys, pTIDs, pFlags)}, baseChain...)
	}
	if len(parts) > 0 {
		c.arena.patchDataB(placeholder, c.addIntersection(parts...))
	}
	return placeholder, true
}

func (c *irModuleChecker) typeNodeRefsActiveTP(n *ast.Node, depth int) bool {
	if n == nil || depth > 8 || len(c.typeParamEnv) == 0 {
		return false
	}
	switch n.Kind {
	case ast.KindTypeReference:
		tr := n.AsTypeReferenceNode()
		if ast.IsIdentifier(tr.TypeName) && len(n.TypeArguments()) == 0 {
			if tid, ok := c.typeParamEnv[tr.TypeName.Text()]; ok && int(tid) < len(c.arena.kinds) && c.arena.kinds[tid] == tkTypeParam {
				return true
			}
		}
		for _, ta := range n.TypeArguments() {
			if c.typeNodeRefsActiveTP(ta, depth+1) {
				return true
			}
		}
	case ast.KindIndexedAccessType:
		ia := n.AsIndexedAccessTypeNode()
		return c.typeNodeRefsActiveTP(ia.ObjectType, depth+1) || c.typeNodeRefsActiveTP(ia.IndexType, depth+1)
	case ast.KindParenthesizedType, ast.KindArrayType, ast.KindTypeOperator, ast.KindOptionalType, ast.KindRestType:
		return c.typeNodeRefsActiveTP(n.Type(), depth+1)
	case ast.KindUnionType:
		for _, p := range n.AsUnionTypeNode().Types.Nodes {
			if c.typeNodeRefsActiveTP(p, depth+1) {
				return true
			}
		}
	case ast.KindIntersectionType:
		for _, p := range n.AsIntersectionTypeNode().Types.Nodes {
			if c.typeNodeRefsActiveTP(p, depth+1) {
				return true
			}
		}
	case ast.KindTupleType:
		for _, p := range n.AsTupleTypeNode().Elements.Nodes {
			if c.typeNodeRefsActiveTP(p, depth+1) {
				return true
			}
		}
	case ast.KindTypeLiteral:
		for _, m := range n.Members() {
			if m.Kind == ast.KindPropertySignature {
				if c.typeNodeRefsActiveTP(m.AsPropertySignatureDeclaration().Type, depth+1) {
					return true
				}
			}
		}
	}
	return false
}

// 明示的にoutと宣言された型引数だけを共変として比較する。
func (c *irModuleChecker) covariantBase(a, b uint32, depth int) bool {
	if depth > 12 {
		return false
	}
	if depth == 0 && c.arena.kinds[b] == tkUnion {
		st, n := c.arena.dataA[b], c.arena.dataB[b]
		for _, m := range c.arena.elems[st : st+n] {
			if c.covariantBase(a, m, depth+1) {
				return true
			}
		}
		return false
	}
	dst := c.interfaceInstanceAt(b)
	if dst.decl == nil {
		return false
	}
	if c.arena.kinds[a] == tkNominal && c.arena.dataB[a] != invalidIRID {
		return c.covariantBase(c.arena.dataB[a], b, depth+1)
	}
	if c.arena.kinds[a] == tkUnion {
		st, n := c.arena.dataA[a], c.arena.dataB[a]
		for _, m := range c.arena.elems[st : st+n] {
			if !c.arena.isSubtype(m, b, 32) && !c.covariantBase(m, b, depth+1) {
				return false
			}
		}
		return n > 0
	}
	src := c.interfaceInstanceAt(a)
	if src.decl == dst.decl && len(src.args) == len(dst.args) && len(src.args) == len(src.decl.TypeParameters()) {
		for i, tp := range src.decl.TypeParameters() {
			if hasModifier(tp, ast.KindInKeyword) && !hasModifier(tp, ast.KindOutKeyword) {
				from, to := dst.args[i], src.args[i]
				if c.arena.isSubtype(from, to, 32) {
					continue
				}
				if c.arena.kinds[from] == tkArray && c.arena.kinds[to] == tkRecord && c.arena.dataB[to] == 1 && c.arena.propKeys[c.arena.dataA[to]] == c.internKey("length") && c.arena.isSubtype(c.tNumber, c.arena.propTypes[c.arena.dataA[to]], 32) {
					continue
				}
				return false
			}
			if !hasModifier(tp, ast.KindOutKeyword) || hasModifier(tp, ast.KindInKeyword) || !c.arena.isSubtype(src.args[i], dst.args[i], 32) {
				return false
			}
		}
		return true
	}
	for _, base := range c.interfaceBases[a] {
		if c.covariantBase(base, b, depth+1) {
			return true
		}
	}
	return false
}

func (c *irModuleChecker) sharedGenericProperty(a, b, key, pa, pb uint32) bool {
	for _, x := range c.interfaceBases[a] {
		for _, y := range c.interfaceBases[b] {
			dx, dy := c.interfaceInstanceAt(x), c.interfaceInstanceAt(y)
			if dx.decl == nil || dx.decl != dy.decl || !c.openInterfaceArgs(dx, dy) {
				continue
			}
			left, _, ok := c.arena.lookupProp(x, key, 16)
			right, _, ok2 := c.arena.lookupProp(y, key, 16)
			if ok && ok2 && left == pa && right == pb {
				return true
			}
		}
	}
	return false
}

func (c *irModuleChecker) methodSignatures(t uint32) bool {
	if c.arena.kinds[t] == tkFunction {
		return c.arena.flags[t]&flagMethod != 0
	}
	if c.arena.kinds[t] != tkIntersection {
		return false
	}
	st, n := c.arena.dataA[t], c.arena.dataB[t]
	for _, m := range c.arena.elems[st : st+n] {
		if c.arena.kinds[m] != tkFunction || c.arena.flags[m]&flagMethod == 0 {
			return false
		}
	}
	return n > 0
}

// 同じ宣言の具体化で、未確定の型引数だけが異なる場合に限る。
func (c *irModuleChecker) openInterfaceArgs(a, b interfaceInstance) bool {
	if len(a.args) != len(b.args) {
		return false
	}
	for i, x := range a.args {
		y := b.args[i]
		if x == y {
			continue
		}
		left, right := c.interfaceInstanceAt(x), c.interfaceInstanceAt(y)
		if left.decl == nil || left.decl != right.decl || len(left.args) != len(right.args) {
			return false
		}
		for j, u := range left.args {
			v := right.args[j]
			if u != v && !(c.arena.kinds[u] == tkTypeParam && c.arena.dataB[u] == invalidIRID) && !(c.arena.kinds[v] == tkTypeParam && c.arena.dataB[v] == invalidIRID) {
				return false
			}
		}
	}
	return true
}

func (c *irModuleChecker) unwrapAwaitable(t uint32) (uint32, bool) {
	if u, ok := c.unwrapPromise(t); ok {
		return u, true
	}
	if c.arena.kinds[t] != tkNominal && c.arena.kinds[t] != tkRecord {
		return 0, false
	}
	then, ok := c.lookupProp(t, "then")
	if !ok || c.arena.kinds[then] != tkFunction || c.arena.dataB[then] == 0 {
		return 0, false
	}
	cb := c.stripNullish(c.arena.elems[c.arena.dataA[then]], irMaskNullish)
	if c.arena.kinds[cb] != tkFunction || c.arena.dataB[cb] == 0 {
		return 0, false
	}
	return c.arena.elems[c.arena.dataA[cb]], true
}

func (c *irModuleChecker) domExtends(name, base string, depth int) bool {
	if depth > 12 || c.file.Locals[name] != nil {
		return false
	}
	d, sf := c.resolveAmbientDecl(name)
	if d == nil || !ast.IsInterfaceDeclaration(d) || !strings.HasSuffix(sf.FileName(), "/lib.dom.d.ts") {
		return false
	}
	if name == base {
		return true
	}
	for _, b := range ast.GetExtendsHeritageClauseElements(d) {
		n := ast.GetHeritageClauseElementName(b)
		if n != nil && ast.IsIdentifier(n) && c.domExtends(n.Text(), base, depth+1) {
			return true
		}
	}
	return false
}

// DocumentとDocumentFragmentで共有するNodeの再帰的な構造。
func (c *irModuleChecker) domNodeShape() uint32 {
	if c.domNode != 0 {
		return c.domNode
	}
	node, _ := c.lowerBuiltinTypeRef(c.file, "Node", nil, 0)
	optional := c.addUnion(node, c.tNull)
	list := c.arena.addNode(tkArray, flagReadonly, 0, node, 0)
	insert := c.addFuncType([]uint32{node, optional}, 2, node, false)
	modify := c.addFuncType([]uint32{node}, 1, node, false)
	c.arena.addFlags(insert, flagMethod)
	c.arena.addFlags(modify, flagMethod)
	c.domNode = c.addRecord([]string{"nodeType", "parentNode", "firstChild", "childNodes", "insertBefore", "appendChild", "removeChild"}, []uint32{c.tNumber, optional, optional, list, insert, modify, modify}, []uint8{flagReadonly, flagReadonly, flagReadonly, flagReadonly, 0, 0, 0})
	c.arena.patchDataB(node, c.addIntersection(c.arena.dataB[node], c.domNode))
	return c.domNode
}

// 再帰参照を同じNodeに束縛してから、プロパティとメソッドの型を通常のIRで照合する。
func (c *irModuleChecker) domNodeAssignable(src, dst uint32) bool {
	if c.domNode == 0 || int(dst) >= len(c.arena.kinds) || int(src) >= len(c.arena.kinds) || c.arena.kinds[dst] != tkRecord {
		return false
	}
	if c.arena.kinds[src] == tkNominal {
		id := c.arena.dataA[src]
		if id != c.nominals["Document"] && id != c.nominals["DocumentFragment"] {
			return false
		}
		src = c.domNode
	} else if c.arena.kinds[src] != tkRecord {
		return false
	}
	first, ok := c.lookupProp(dst, "firstChild")
	if !ok {
		return false
	}
	self := c.stripNullish(first, irMaskNullish)
	if c.arena.kinds[self] != tkNominal || c.arena.dataB[self] != dst {
		return false
	}
	node, _ := c.lookupProp(c.domNode, "firstChild")
	bound := c.substType(dst, map[uint32]uint32{self: c.stripNullish(node, irMaskNullish)}, 0)
	if !c.arena.isSubtype(c.domNode, bound, 32) {
		return false
	}
	if src == c.domNode {
		return true
	}
	return c.arena.isSubtype(src, bound, 32)
}

// 宣言ファイルの交差型を構造内で再び参照するときは、異なる型引数の仮の型を共有しない。
func (c *irModuleChecker) reenterJSXIntersection(decl *ast.Node) bool {
	d, ok := c.directAlias[decl]
	return c.jsxAlias != nil && ok && c.guardedDepth > d && decl.Type() != nil && decl.Type().Kind == ast.KindIntersectionType && ast.GetSourceFileOfNode(decl).IsDeclarationFile
}

// 同じインターフェース同士の再帰比較では、メソッドが直接返す自己参照だけを帰納仮説として置き換える。
// パラメーターと他の戻り値は維持し、最後に全プロパティを照合する。
func (c *irModuleChecker) recursiveInterfaceSubtype(src, dst uint32) bool {
	a := &c.arena
	if int(src) >= len(a.kinds) || int(dst) >= len(a.kinds) || a.kinds[src] != tkRecord || a.kinds[dst] != tkRecord {
		return false
	}
	s, d := c.interfaceInstanceAt(src), c.interfaceInstanceAt(dst)
	if s.decl == nil || s.decl != d.decl || len(s.args) != len(d.args) {
		return false
	}
	allSameOrAny := true
	for i, x := range s.args {
		if x != d.args[i] && x != c.tAny {
			allSameOrAny = false
		}
		if x != d.args[i] && (x != c.tAny || !a.isSubtype(x, d.args[i], 32) || !a.isSubtype(d.args[i], x, 32)) {
			return false
		}
	}
	if allSameOrAny && len(s.args) > 0 {
		return true
	}
	var replace func(uint32) uint32
	replace = func(t uint32) uint32 {
		st, n := a.dataA[t], a.dataB[t]
		if a.kinds[t] == tkIntersection {
			var parts []uint32
			for _, part := range a.elems[st : st+n] {
				parts = append(parts, replace(part))
			}
			return c.addIntersection(parts...)
		}
		if a.kinds[t] == tkFunction && a.flags[t]&flagMethod != 0 {
			r := a.elems[st+n]
			members := []uint32{r}
			if a.kinds[r] == tkUnion {
				members = slices.Clone(a.elems[a.dataA[r] : a.dataA[r]+a.dataB[r]])
			}
			changed := false
			for i, u := range members {
				if a.kinds[u] == tkNominal && a.dataB[u] == src && a.flags[u]&flagAlias != 0 {
					members[i] = dst
					changed = true
				}
			}
			if changed {
				v := c.addFuncType(a.elems[st:st+n], a.masks[t], c.addUnion(members...), a.flags[t]&flagRest != 0)
				a.addFlags(v, flagMethod)
				return v
			}
		}
		return t
	}
	st, n := a.dataA[src], a.dataB[src]
	ts := slices.Clone(a.propTypes[st : st+n])
	for i, t := range ts {
		key := a.propKeys[st+uint32(i)]
		if v, _, ok := a.lookupProp(dst, key, 32); ok && !a.isSubtype(t, v, 32) {
			ts[i] = replace(t)
		}
	}
	return a.isSubtype(c.addRecordKeys(a.propKeys[st:st+n], ts, a.propFlags[st:st+n]), dst, 32)
}

func (c *irModuleChecker) deferInstance(name string, decl *ast.Node, args []uint32) uint32 {
	arg0 := uint32(invalidIRID)
	if len(args) != 0 {
		arg0 = args[0]
	}
	id := c.internNominal(name, c.tObject, arg0)
	if c.deferredInstances == nil {
		c.deferredInstances = map[uint32]interfaceInstance{}
	}
	c.deferredInstances[id] = interfaceInstance{decl, args}
	return id
}

func (c *irModuleChecker) resolveDeferred(inst interfaceInstance) (uint32, bool) {
	old, sig := c.typeParamEnv, c.inForeignMethodSig
	defer func() { c.typeParamEnv, c.inForeignMethodSig = old, sig }()
	c.inForeignMethodSig = 0
	c.typeParamEnv = make(map[string]uint32, len(inst.args))
	factory := ast.NewNodeFactory(ast.NodeFactoryHooks{})
	args := make([]*ast.Node, len(inst.args))
	for i, v := range inst.args {
		key := "#arg" + strconv.Itoa(i)
		c.typeParamEnv[key] = v
		args[i] = factory.NewTypeReferenceNode(factory.NewIdentifier(key), nil)
	}
	return c.resolveDeclaredTypeIn(c.file, ast.GetSourceFileOfNode(inst.decl), inst.decl.Name().Text(), args, 0)
}

// 再検証では既存の推論結果を保持し、展開先で直接メンバーを検索する。
func (c *irModuleChecker) lookupDeferred(tid uint32, name string) (uint32, bool) {
	if !c.conservativeDeferral || len(c.resolving) != 0 {
		return 0, false
	}
	inst, ok := c.deferredInstances[tid]
	if !ok || inst.decl.Name() == nil {
		return 0, false
	}
	delete(c.deferredInstances, tid)
	r, valid := c.resolveDeferred(inst)
	c.deferredInstances[tid] = inst
	if valid && r != tid && (c.interfaceInstanceAt(r).decl == inst.decl || c.importedClassInstances[r].decl == inst.decl) {
		return c.lookupProp(r, name)
	}
	return 0, false
}

// 同じ型への再入を防ぎ、元の宣言の環境でメンバーを復元する。
func (c *irModuleChecker) materializeDeferred(tid uint32) bool {
	inst, ok := c.deferredInstances[tid]
	if !ok || inst.decl.Name() == nil {
		return false
	}
	if _, active := c.resolving[inst.decl]; active {
		return false
	}
	delete(c.deferredInstances, tid)
	r, valid := c.resolveDeferred(inst)
	if !valid || r == tid || int(r) >= len(c.arena.kinds) {
		return false
	}
	base := r
	switch c.arena.kinds[r] {
	case tkNominal:
		base = c.arena.dataB[r]
	case tkRecord, tkIntersection, tkFunction:
		// インターフェースは構造型を直接返すことがある。
	default:
		return false
	}
	if base == invalidIRID || base == c.tObject || base == tid {
		return false
	}
	// patchDataBが世代を更新して部分型判定のキャッシュを無効化する。
	if c.arena.kinds[r] == tkNominal {
		c.arena.dataA[tid] = c.arena.dataA[r]
	}
	c.arena.patchDataB(tid, base)
	if info := c.interfaceInstanceAt(r); info.decl != nil {
		c.setInterfaceInstance(tid, &info)
	}
	if info, ok := c.importedClassInstances[r]; ok {
		c.importedClassInstances[tid] = info
	}
	return true
}

// 比較に関わる浅い範囲だけをたどり、再帰型でも探索を打ち切る。
func (c *irModuleChecker) expandDeferred(id uint32, depth int) bool {
	a := &c.arena
	if int(id) >= len(a.kinds) || depth == 0 {
		return false
	}
	start, count := a.dataA[id], a.dataB[id]
	var children []uint32
	switch a.kinds[id] {
	case tkTypeParam:
		return c.expandDeferred(count, depth-1)
	case tkNominal:
		if count == c.tObject {
			return c.materializeDeferred(id)
		}
		return c.expandDeferred(count, depth-1)
	case tkRecord:
		children = a.propTypes[start : start+count]
	case tkFunction:
		children = a.elems[start : start+count+1]
	case tkIntersection, tkUnion, tkTuple:
		children = a.elems[start : start+count]
	case tkArray:
		return c.expandDeferred(start, depth-1)
	default:
		return false
	}
	changed := false
	for _, child := range children {
		changed = c.expandDeferred(child, depth-1) || changed
	}
	return changed
}

// Cの判定が失敗したときだけ、モジュール側で展開して一度再試行する。
type moduleArena struct {
	typeArena
	owner *irModuleChecker
}

// 第2型引数以降が異なる遅延型同士が名目比較で誤一致しないよう、比較前に具体化する。
// 同一宣言かつ全型引数が完全一致する場合は具体化不要で true を返す。
func (c *irModuleChecker) ensureDeferredPair(src, dst uint32) (identical bool, reject bool) {
	if len(c.deferredInstances) == 0 || src == dst {
		return false, false
	}
	instS, okS := c.deferredInstances[src]
	instD, okD := c.deferredInstances[dst]
	if okS && okD && instS.decl == instD.decl {
		if slices.Equal(instS.args, instD.args) {
			return true, false
		}
		mS := c.materializeDeferred(src)
		mD := c.materializeDeferred(dst)
		if !mS && !mD {
			return false, true
		}
		return false, false
	}
	if okS && len(instS.args) > 1 {
		c.materializeDeferred(src)
	}
	if okD && len(instD.args) > 1 {
		c.materializeDeferred(dst)
	}
	return false, false
}

func (a *moduleArena) isSubtype(src, dst, fuel uint32) bool {
	c := a.owner
	if identical, reject := c.ensureDeferredPair(src, dst); identical {
		return true
	} else if reject {
		return false
	}
	if a.typeArena.isSubtype(src, dst, fuel) {
		return true
	}
	if c.conservativeDeferral || len(c.deferredInstances) == 0 || len(c.resolving) != 0 {
		return false
	}
	changed := c.expandDeferred(src, 3)
	return (c.expandDeferred(dst, 3) || changed) && a.typeArena.isSubtype(src, dst, fuel)
}

func (a *moduleArena) checkCall(fn uint32, args []uint32, fuel uint32) (uint32, bool) {
	c := a.owner
	if len(c.deferredInstances) > 0 && int(fn) < len(a.kinds) && a.kinds[fn] == tkFunction {
		start, count := a.dataA[fn], a.dataB[fn]
		n := min(int(count), len(args))
		for i := 0; i < n; i++ {
			if _, reject := c.ensureDeferredPair(args[i], a.elems[start+uint32(i)]); reject {
				return 0, false
			}
		}
	}
	ret, ok := a.typeArena.checkCall(fn, args, fuel)
	if ok || c.conservativeDeferral || len(c.deferredInstances) == 0 || len(c.resolving) != 0 {
		return ret, ok
	}
	var changed bool
	if int(fn) < len(a.kinds) && a.kinds[fn] == tkFunction {
		start, count := a.dataA[fn], a.dataB[fn]
		for _, param := range a.elems[start : start+count] {
			changed = c.expandDeferred(param, 3) || changed
		}
	} else {
		changed = c.expandDeferred(fn, 3)
	}
	for _, arg := range args {
		changed = c.expandDeferred(arg, 3) || changed
	}
	if changed {
		return a.typeArena.checkCall(fn, args, fuel)
	}
	return ret, ok
}

func (c *irModuleChecker) runProgram(p *stmtProgram, slots, fuel uint32) bool {
	if len(c.deferredInstances) > 0 {
		for i, op := range p.opKinds {
			switch op {
			case opCheckSubtype:
				if _, reject := c.ensureDeferredPair(p.opA[i], p.opB[i]); reject {
					return false
				}
			case opDecl:
				if _, reject := c.ensureDeferredPair(p.opC[i]>>8, p.opB[i]); reject {
					return false
				}
			}
		}
	}
	a := &c.arena.typeArena
	if p.run(a, slots, fuel) {
		return true
	}
	if len(c.deferredInstances) == 0 {
		return false
	}
	gen := a.gen
	for i, op := range p.opKinds {
		switch op {
		case opCheckSubtype:
			c.arena.isSubtype(p.opA[i], p.opB[i], fuel)
		case opDecl:
			c.arena.isSubtype(p.opC[i]>>8, p.opB[i], fuel)
		}
	}
	return gen != a.gen && p.run(a, slots, fuel)
}

// 直前の型ガードと代入の両経路で配列になる場合だけ、mapの要素型をインポートしたメソッドの宣言から得る。
func (c *irModuleChecker) inferGuardedMap(f *ast.SourceFile, fn, e *ast.Node) (uint32, bool) {
	call := e.AsCallExpression()
	recv := call.Expression.Expression()
	if f == nil || !ast.IsIdentifier(recv) || !ast.IsFunctionDeclaration(fn) || hasModifier(fn, ast.KindAsyncKeyword) || fn.AsFunctionDeclaration().AsteriskToken != nil || len(call.Arguments.Nodes) != 1 || call.TypeArguments != nil {
		return 0, false
	}
	stmts := fn.Body().Statements()
	if len(stmts) < 2 || stmts[len(stmts)-1] != e.Parent || !ast.IsIfStatement(stmts[len(stmts)-2]) {
		return 0, false
	}
	guard := stmts[len(stmts)-2].AsIfStatement()
	if guard.ElseStatement != nil || !ast.IsBlock(guard.ThenStatement) || len(guard.ThenStatement.Statements()) != 1 || guard.Expression.Kind != ast.KindPrefixUnaryExpression {
		return 0, false
	}
	neg := guard.Expression.AsPrefixUnaryExpression()
	if neg.Operator != ast.KindExclamationToken || !ast.IsCallExpression(neg.Operand) {
		return 0, false
	}
	test := neg.Operand.AsCallExpression()
	if len(test.Arguments.Nodes) != 1 || !ast.IsIdentifier(test.Arguments.Nodes[0]) || test.Arguments.Nodes[0].Text() != recv.Text() {
		return 0, false
	}
	stmt := guard.ThenStatement.Statements()[0]
	if !ast.IsExpressionStatement(stmt) || !ast.IsBinaryExpression(stmt.Expression()) {
		return 0, false
	}
	assign := stmt.Expression().AsBinaryExpression()
	if assign.OperatorToken.Kind != ast.KindEqualsToken || !ast.IsIdentifier(assign.Left) || assign.Left.Text() != recv.Text() || assign.Right.Kind != ast.KindArrayLiteralExpression {
		return 0, false
	}
	imported := func(id *ast.Node) (*ast.SourceFile, string) {
		if !ast.IsIdentifier(id) {
			return nil, ""
		}
		for n := id.Parent; n != nil && n != f.AsNode(); n = n.Parent {
			if n.Locals()[id.Text()] != nil {
				return nil, ""
			}
		}
		sym := f.Locals[id.Text()]
		if sym == nil || len(sym.Declarations) != 1 || !ast.IsImportSpecifier(sym.Declarations[0]) {
			return nil, ""
		}
		imp := sym.Declarations[0]
		return c.localTarget(f, imp.Parent.Parent.Parent.AsImportDeclaration().ModuleSpecifier), originalName(imp)
	}
	target, name := imported(test.Expression)
	if target == nil {
		return 0, false
	}
	pred, sf := c.resolveExportDecl(target, name, 0)
	if pred == nil || !ast.IsFunctionDeclaration(pred) || len(pred.Parameters()) != 1 || pred.Type() == nil || pred.Type().Kind != ast.KindTypePredicate {
		return 0, false
	}
	pt := pred.Type().AsTypePredicateNode()
	if pt.Type == nil || !ast.IsIdentifier(pt.ParameterName) || !ast.IsIdentifier(pred.Parameters()[0].Name()) || pt.ParameterName.Text() != pred.Parameters()[0].Name().Text() {
		return 0, false
	}
	if t, ok := c.lowerTypeNode(sf, pt.Type, 0); !ok || c.arena.kinds[t] != tkArray {
		return 0, false
	}
	cb := call.Arguments.Nodes[0]
	if !ast.IsArrowFunction(cb) || cb.Type() != nil || hasModifier(cb, ast.KindAsyncKeyword) || !ast.IsCallExpression(cb.Body()) || !ast.IsPropertyAccessExpression(cb.Body().Expression()) {
		return 0, false
	}
	pa := cb.Body().Expression()
	target, name = imported(pa.Expression())
	if target == nil {
		return 0, false
	}
	obj, ok := c.resolveExportValueType(target, name)
	if !ok {
		return 0, false
	}
	method, ok := c.lookupProp(obj, pa.Name().Text())
	if !ok || c.arena.kinds[method] != tkFunction || len(c.fnTypeParams[method]) != 0 {
		return 0, false
	}
	rt := c.arena.elems[c.arena.dataA[method]+c.arena.dataB[method]]
	return c.arena.addNode(tkArray, 0, 0, rt, 0), true
}
