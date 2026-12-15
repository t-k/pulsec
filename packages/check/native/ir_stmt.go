package main

import (
	"strconv"
	"strings"

	"github.com/microsoft/typescript-go/internal/ast"
)

type irFuncCtx struct {
	c                    *irModuleChecker
	prog                 *stmtProgram
	vars                 map[string]*irVar
	nextSlot             *uint32
	expectedRet          uint32
	retHint              uint32
	isAsync              bool
	isGenerator          bool
	expectedYield        uint32
	reqUse               uint32
	inferredRet          []uint32
	inferredYield        []uint32
	inferRet             bool
	retIsDeferredGeneric bool
	thisTID          uint32
	superCtor        uint32
	superMethods     map[uint32]uint32
	inCtor           bool
	pendingConst     string
	pendingConstTID  uint32
	pendingConstUsed bool
	scopeDepth       int
	tailStmts        []*ast.Node
	propNarrows      map[string]uint32
	constBoolConds   map[string]*ast.Node
}

func stmtsAssignIdent(stmts []*ast.Node, name string) bool {
	for _, s := range stmts {
		if nodeAssignsIdent(s, name) {
			return true
		}
	}
	return false
}

func nodeAssignsIdent(n *ast.Node, name string) bool {
	if n == nil {
		return false
	}
	found := false
	var walk func(*ast.Node)
	walk = func(cur *ast.Node) {
		if cur == nil || found {
			return
		}
		if ast.IsBinaryExpression(cur) {
			be := cur.AsBinaryExpression()
			op := be.OperatorToken.Kind
			if (op == ast.KindEqualsToken || op == ast.KindPlusEqualsToken || op == ast.KindMinusEqualsToken ||
				op == ast.KindAsteriskEqualsToken || op == ast.KindSlashEqualsToken || op == ast.KindPercentEqualsToken ||
				op == ast.KindBarBarEqualsToken || op == ast.KindAmpersandAmpersandEqualsToken || op == ast.KindQuestionQuestionEqualsToken) &&
				ast.IsIdentifier(be.Left) && be.Left.Text() == name {
				found = true
				return
			}
		} else if ast.IsPrefixUnaryExpression(cur) {
			pu := cur.AsPrefixUnaryExpression()
			if (pu.Operator == ast.KindPlusPlusToken || pu.Operator == ast.KindMinusMinusToken) &&
				ast.IsIdentifier(pu.Operand) && pu.Operand.Text() == name {
				found = true
				return
			}
		} else if ast.IsPostfixUnaryExpression(cur) {
			pu := cur.AsPostfixUnaryExpression()
			if ast.IsIdentifier(pu.Operand) && pu.Operand.Text() == name {
				found = true
				return
			}
		}
		cur.ForEachChild(func(child *ast.Node) bool {
			walk(child)
			return found
		})
	}
	walk(n)
	return found
}

type irFlowState struct {
	flowTID uint32
	uninit  bool
}

func propAccessKey(e *ast.Node) string {
	for e != nil && e.Kind == ast.KindParenthesizedExpression {
		e = e.Expression()
	}
	if e == nil {
		return ""
	}
	if ast.IsElementAccessExpression(e) {
		ea := e.AsElementAccessExpression()
		if ea.QuestionDotToken != nil || ea.ArgumentExpression == nil {
			return ""
		}
		var idxStr string
		switch ea.ArgumentExpression.Kind {
		case ast.KindNumericLiteral:
			idxStr = ea.ArgumentExpression.Text()
		case ast.KindStringLiteral, ast.KindNoSubstitutionTemplateLiteral:
			idxStr = "'" + ea.ArgumentExpression.Text() + "'"
		case ast.KindIdentifier:
			idxStr = "$" + ea.ArgumentExpression.Text()
		default:
			return ""
		}
		base := ea.Expression
		for base != nil && base.Kind == ast.KindParenthesizedExpression {
			base = base.Expression()
		}
		if base == nil {
			return ""
		}
		if ast.IsIdentifier(base) {
			return base.Text() + "[" + idxStr + "]"
		}
		if base.Kind == ast.KindThisKeyword {
			return "this[" + idxStr + "]"
		}
		if pk := propAccessKey(base); pk != "" {
			return pk + "[" + idxStr + "]"
		}
		return ""
	}
	if !ast.IsPropertyAccessExpression(e) {
		return ""
	}
	pa := e.AsPropertyAccessExpression()
	if pa.QuestionDotToken != nil || (!ast.IsIdentifier(pa.Name()) && pa.Name().Kind != ast.KindPrivateIdentifier) {
		return ""
	}
	base := pa.Expression
	for base != nil && (base.Kind == ast.KindParenthesizedExpression || base.Kind == ast.KindNonNullExpression) {
		base = base.Expression()
	}
	if base == nil {
		return ""
	}
	if ast.IsIdentifier(base) {
		return base.Text() + "." + pa.Name().Text()
	}
	if base.Kind == ast.KindThisKeyword {
		return "this." + pa.Name().Text()
	}
	if pk := propAccessKey(base); pk != "" {
		return pk + "." + pa.Name().Text()
	}
	return ""
}

func optionalPropKey(e *ast.Node) string {
	if ast.IsPropertyAccessExpression(e) && e.AsPropertyAccessExpression().QuestionDotToken != nil && ast.IsIdentifier(e.Expression()) && ast.IsIdentifier(e.Name()) {
		return e.Expression().Text() + "?." + e.Name().Text()
	}
	return propAccessKey(e)
}

func (f *irFuncCtx) setPropNarrow(key string, tid uint32) {
	if key == "" {
		return
	}
	if f.propNarrows == nil {
		f.propNarrows = map[string]uint32{}
	}
	f.propNarrows[key] = tid
}

func (f *irFuncCtx) clearPropNarrowsPrefix(prefix string) {
	if len(f.propNarrows) == 0 {
		return
	}
	dotPrefix := prefix + "."
	brkPrefix := prefix + "["
	idxNeedle := "[$" + prefix + "]"
	for k := range f.propNarrows {
		if k == prefix || strings.HasPrefix(k, dotPrefix) || strings.HasPrefix(k, brkPrefix) || strings.Contains(k, idxNeedle) {
			delete(f.propNarrows, k)
		}
	}
}

func (f *irFuncCtx) cloneFlow() map[string]irFlowState {
	snap := make(map[string]irFlowState, len(f.vars)+len(f.propNarrows))
	for k, v := range f.vars {
		snap[k] = irFlowState{flowTID: v.flowTID, uninit: v.uninit}
	}
	for k, t := range f.propNarrows {
		snap["\x00"+k] = irFlowState{flowTID: t}
	}
	return snap
}

func (f *irFuncCtx) restoreFlow(snap map[string]irFlowState) {
	for k, st := range snap {
		if len(k) > 0 && k[0] == '\x00' {
			continue
		}
		if v := f.vars[k]; v != nil {
			if v.flowTID != st.flowTID {
				v.flowTID = st.flowTID
				f.prog.emit(opNarrow, v.slot, st.flowTID, 0)
			}
			v.uninit = st.uninit
		}
	}
	if f.propNarrows != nil {
		clear(f.propNarrows)
	}
	for k, st := range snap {
		if len(k) > 1 && k[0] == '\x00' {
			f.setPropNarrow(k[1:], st.flowTID)
		}
	}
}

func (f *irFuncCtx) joinFlow(a, b map[string]irFlowState) {
	for k, v := range f.vars {
		sa, okA := a[k]
		sb, okB := b[k]
		if okA && okB {
			joined := sa.flowTID
			if sa.flowTID != sb.flowTID {
				saAnyFn := int(sa.flowTID) < len(f.c.arena.kinds) && f.c.arena.kinds[sa.flowTID] == tkFunction && f.c.arena.flags[sa.flowTID]&flagAnyFunc != 0
				sbAnyFn := int(sb.flowTID) < len(f.c.arena.kinds) && f.c.arena.kinds[sb.flowTID] == tkFunction && f.c.arena.flags[sb.flowTID]&flagAnyFunc != 0
				if sa.flowTID == f.c.tAny || sb.flowTID == f.c.tAny {
					joined = f.c.tAny
				} else if !saAnyFn && !sbAnyFn && f.c.arena.isSubtype(sa.flowTID, sb.flowTID, 32) {
					joined = sb.flowTID
				} else if !saAnyFn && !sbAnyFn && f.c.arena.isSubtype(sb.flowTID, sa.flowTID, 32) {
					joined = sa.flowTID
				} else {
					joined = f.c.addUnion(sa.flowTID, sb.flowTID)
				}
			}
			v.flowTID = joined
			v.uninit = sa.uninit || sb.uninit
			f.prog.emit(opNarrow, v.slot, joined, 0)
		}
	}
	f.propNarrows = nil
	for k, sa := range a {
		if len(k) > 1 && k[0] == '\x00' {
			if sb, okB := b[k]; okB {
				joined := sa.flowTID
				if sa.flowTID != sb.flowTID {
					if sa.flowTID == f.c.tAny || sb.flowTID == f.c.tAny {
						joined = f.c.tAny
					} else if f.c.arena.isSubtype(sa.flowTID, sb.flowTID, 32) {
						joined = sb.flowTID
					} else if f.c.arena.isSubtype(sb.flowTID, sa.flowTID, 32) {
						joined = sa.flowTID
					} else {
						joined = f.c.addUnion(sa.flowTID, sb.flowTID)
					}
				}
				f.setPropNarrow(k[1:], joined)
			}
		}
	}
}

func (f *irFuncCtx) declareVar(name string, declTID, initTID uint32, mutable bool) bool {
	if prev := f.vars[name]; prev != nil && prev.scopeDepth == f.scopeDepth {
		return false
	}
	slot := *f.nextSlot
	*f.nextSlot++
	vf := f.reqUse
	if mutable {
		vf |= uint32(vfMutable)
	}
	f.vars[name] = &irVar{slot: slot, declTID: declTID, flowTID: initTID, mutable: mutable, scopeDepth: f.scopeDepth}
	f.prog.emit(opDecl, slot, declTID, (initTID<<8)|vf)
	return true
}

func (f *irFuncCtx) bindPattern(pat *ast.Node, rhsTID uint32, mutable bool, depth int) bool {
	if pat == nil || depth > 8 {
		return false
	}
	switch pat.Kind {
	case ast.KindIdentifier:
		return f.declareVar(pat.Text(), rhsTID, rhsTID, mutable)
	case ast.KindObjectBindingPattern:
		picked := map[uint32]bool{}
		var dg *irDestructuredUnion
		if !mutable && int(rhsTID) < len(f.c.arena.kinds) && f.c.arena.kinds[rhsTID] == tkUnion {
			var srcVar string
			if pat.Parent != nil && pat.Parent.Kind == ast.KindVariableDeclaration && pat.Parent.Initializer() != nil && ast.IsIdentifier(pat.Parent.Initializer()) {
				srcVar = pat.Parent.Initializer().Text()
			}
			dg = &irDestructuredUnion{unionTID: rhsTID, bindings: map[string]string{}, srcVar: srcVar}
		}
		for _, el := range pat.AsBindingPattern().Elements.Nodes {
			be := el.AsBindingElement()
			if be.DotDotDotToken != nil {
				restTID, ok := f.c.omitKeysFromType(rhsTID, picked, 0)
				if !ok {
					return false
				}
				if !f.bindPattern(be.Name(), restTID, mutable, depth+1) {
					return false
				}
				continue
			}
			propName := ""
			if be.PropertyName != nil {
				if ast.IsIdentifier(be.PropertyName) || ast.IsStringLiteral(be.PropertyName) || ast.IsNumericLiteral(be.PropertyName) {
					propName = be.PropertyName.Text()
				} else if be.PropertyName.Kind == ast.KindComputedPropertyName {
					ce := be.PropertyName.Expression()
					if ast.IsIdentifier(ce) {
						propName = "sym:" + ce.Text()
					} else if ast.IsStringLiteral(ce) {
						propName = ce.Text()
					} else {
						return false
					}
				} else {
					return false
				}
			} else if ast.IsIdentifier(be.Name()) {
				propName = be.Name().Text()
			} else {
				return false
			}
			picked[f.c.internKey(propName)] = true
			pt, ok := f.c.lookupProp(rhsTID, propName)
			if !ok && int(rhsTID) < len(f.c.arena.kinds) && f.c.arena.kinds[rhsTID] == tkUnion {
				// `const { x } = opts ?? {}` or `const { a, b } = typeof x === 'string' ? { a: x } : x`:
				// allow destructuring properties that are optional on at least one member (or absent on `{}` / non-nullish object literals).
				st, cnt := f.c.arena.dataA[rhsTID], f.c.arena.dataB[rhsTID]
				var found []uint32
				hadEmpty := false
				hadOptional := false
				allObj := true
				for i := uint32(0); i < cnt; i++ {
					m := f.c.arena.elems[st+i]
					if int(m) >= len(f.c.arena.kinds) {
						allObj = false
						break
					}
					mk := f.c.arena.kinds[m]
					if mk == tkRecord && f.c.arena.dataB[m] == 0 {
						hadEmpty = true
						continue
					}
					if mpt, mpf, okM := f.c.arena.lookupProp(m, f.c.internKey(propName), 32); okM {
						if mpf&flagOptional != 0 {
							hadOptional = true
							mpt = f.c.addUnion(mpt, f.c.tUndefined)
						}
						found = append(found, mpt)
						continue
					}
					if mk != tkRecord && mk != tkNominal && mk != tkIntersection && mk != tkAny {
						allObj = false
						break
					}
				}
				if allObj && len(found) > 0 && (hadEmpty || hadOptional) {
					found = append(found, f.c.tUndefined)
					pt = f.c.addUnion(found...)
					ok = true
				}
			}
			if !ok {
				return false
			}
			if be.Initializer != nil {
				defT, ok := f.lowerExprWithHint(be.Initializer, f.c.stripUndefined(pt), depth+1)
				if !ok {
					return false
				}
				stripped := f.c.stripUndefined(pt)
				if f.c.arena.isSubtype(defT, stripped, 32) {
					pt = stripped
				} else {
					pt = f.c.addUnion(stripped, defT)
				}
			}
			if !f.bindPattern(be.Name(), pt, mutable, depth+1) {
				return false
			}
			if dg != nil && ast.IsIdentifier(be.Name()) {
				vName := be.Name().Text()
				dg.bindings[vName] = propName
				if v := f.vars[vName]; v != nil {
					v.destructuredUnion = dg
				}
			}
		}
		return true
	case ast.KindArrayBindingPattern:
		var dg *irDestructuredUnion
		if !mutable && int(rhsTID) < len(f.c.arena.kinds) && f.c.arena.kinds[rhsTID] == tkUnion {
			var srcVar string
			if pat.Parent != nil && pat.Parent.Kind == ast.KindVariableDeclaration && pat.Parent.Initializer() != nil && ast.IsIdentifier(pat.Parent.Initializer()) {
				srcVar = pat.Parent.Initializer().Text()
			}
			dg = &irDestructuredUnion{unionTID: rhsTID, bindings: map[string]string{}, srcVar: srcVar}
		}
		for i, el := range pat.AsBindingPattern().Elements.Nodes {
			if el.Kind == ast.KindOmittedExpression {
				continue
			}
			be := el.AsBindingElement()
			if be.Name() == nil {
				continue
			}
			if be.DotDotDotToken != nil {
				if i != len(pat.AsBindingPattern().Elements.Nodes)-1 || be.Initializer != nil {
					return false
				}
				var restT uint32
				unwrappedRhs := rhsTID
				if int(unwrappedRhs) < len(f.c.arena.kinds) && unwrappedRhs != invalidIRID && f.c.arena.kinds[unwrappedRhs] == tkTypeParam && f.c.arena.dataB[unwrappedRhs] != invalidIRID {
					unwrappedRhs = f.c.arena.dataB[unwrappedRhs]
				}
				if int(unwrappedRhs) < len(f.c.arena.kinds) && f.c.arena.kinds[unwrappedRhs] == tkArray {
					restT = f.c.arena.addNode(tkArray, 0, 0, f.c.arena.dataA[unwrappedRhs], 0)
				} else if int(unwrappedRhs) < len(f.c.arena.kinds) && f.c.arena.kinds[unwrappedRhs] == tkTuple {
					st, cnt := f.c.arena.dataA[unwrappedRhs], f.c.arena.dataB[unwrappedRhs]
					if f.c.arena.flags[unwrappedRhs]&flagRest != 0 {
						var rem []uint32
						for ti := uint32(i); ti < cnt; ti++ {
							rem = append(rem, f.c.arena.elems[st+ti])
						}
						if len(rem) == 0 && cnt > 0 {
							rem = append(rem, f.c.arena.elems[st+cnt-1])
						}
						if len(rem) == 0 {
							restT = f.c.arena.addNode(tkArray, 0, 0, f.c.tNever, 0)
						} else {
							restT = f.c.arena.addNode(tkArray, 0, 0, f.c.addUnion(rem...), 0)
						}
					} else if uint32(i) >= cnt {
						restT = f.c.arena.addNode(tkTuple, 0, 0, uint32(len(f.c.arena.elems)), 0)
					} else {
						rem := f.c.arena.elems[st+uint32(i) : st+cnt]
						newSt := uint32(len(f.c.arena.elems))
						f.c.arena.elems = append(f.c.arena.elems, rem...)
						restT = f.c.arena.addNode(tkTuple, 0, 0, newSt, uint32(len(rem)))
					}
				} else if et, _, ok := f.c.checkIndexDist(rhsTID, f.c.tNumber, 0); ok {
					restT = f.c.arena.addNode(tkArray, 0, 0, et, 0)
				} else if elT, okIter := f.c.tryIterableElemType(rhsTID, 0); okIter {
					restT = f.c.arena.addNode(tkArray, 0, 0, elT, 0)
				} else {
					return false
				}
				if !f.bindPattern(be.Name(), restT, mutable, depth+1) {
					return false
				}
				continue
			}
			idxTID := f.c.addNumberLiteral(string(rune('0' + i)))
			if i >= 10 {
				idxTID = f.c.tNumber
			}
			et, pf, ok := f.c.checkIndexDist(rhsTID, idxTID, 0)
			if !ok && (int(rhsTID) >= len(f.c.arena.kinds) || f.c.arena.kinds[rhsTID] != tkTuple) {
				if elT, okIter := f.c.tryIterableElemType(rhsTID, 0); okIter {
					et, pf, ok = elT, 0, true
					if f.c.program.Options().NoUncheckedIndexedAccess.IsTrue() {
						pf |= flagOptional
					}
				}
			}
			if !ok {
				irTrace(f.c.file, "array binding checkIndexDist failed: rhs=%d (k=%d) idx=%d", rhsTID, f.c.arena.kinds[rhsTID], i)
				return false
			}
			if pf&flagOptional != 0 {
				et = f.c.addUnion(et, f.c.tUndefined)
			}
			if be.Initializer != nil {
				defT, ok := f.lowerExprWithHint(be.Initializer, f.c.stripUndefined(et), depth+1)
				if !ok {
					return false
				}
				et = f.c.addUnion(f.c.stripUndefined(et), defT)
			}
			if !f.bindPattern(be.Name(), et, mutable, depth+1) {
				return false
			}
			if dg != nil && ast.IsIdentifier(be.Name()) && i < 10 {
				vName := be.Name().Text()
				dg.bindings[vName] = "#" + string(rune('0'+i))
				if v := f.vars[vName]; v != nil {
					v.destructuredUnion = dg
				}
			}
		}
		return true
	}
	return false
}

func (f *irFuncCtx) lowerBlock(stmts []*ast.Node, depth int) (bool, bool) {
	if depth > 16 || len(stmts) > 256 {
		return false, false
	}
	prevTail := f.tailStmts
	defer func() { f.tailStmts = prevTail }()
	// Pre-register hoisted function declarations and explicitly-typed local vars in this block
	// so closures declared earlier in the block (e.g. `const run = () => isStale(reactive); const reactive: Reactive = ...`) work.
	for _, s := range stmts {
		if s.Kind == ast.KindFunctionDeclaration && s.Name() != nil && s.Body() != nil {
			fnName := s.Name().Text()
			if f.vars[fnName] == nil {
				var ft uint32
				var ok bool
				if s.Type() != nil {
					ft, ok = f.c.lowerSignatureType(f.c.file, s, s.Type(), 0)
				} else {
					ft, ok = f.c.lowerSignatureType(f.c.file, s, nil, 0)
				}
				if ok {
					slot := *f.nextSlot
					*f.nextSlot++
					vf := uint32(0)
					if f.reqUse != 0 && !strings.HasPrefix(fnName, "_") {
						vf |= f.reqUse
					}
					f.vars[fnName] = &irVar{slot: slot, declTID: ft, flowTID: ft, mutable: false, scopeDepth: f.scopeDepth, expandoFn: true, fnDecl: s}
					f.prog.emit(opDecl, slot, ft, (ft<<8)|vf)
				}
			}
		} else if s.Kind == ast.KindVariableStatement && s.Modifiers() == nil {
			dl := s.AsVariableStatement().DeclarationList
			dlFlags := dl.Flags & ast.NodeFlagsBlockScoped
			if dlFlags == ast.NodeFlagsConst || dlFlags == ast.NodeFlagsLet {
				isLet := dlFlags == ast.NodeFlagsLet
				for _, d := range dl.AsVariableDeclarationList().Declarations.Nodes {
					if !ast.IsIdentifier(d.Name()) || d.Initializer() == nil {
						continue
					}
					vn := d.Name().Text()
					if f.vars[vn] != nil {
						continue
					}
					var dt uint32
					var okT bool
					if d.Type() != nil {
						dt, okT = f.c.lowerTypeNode(f.c.file, d.Type(), 0)
					} else if !isLet {
						init := ast.SkipParentheses(d.Initializer())
						if init.Kind == ast.KindBinaryExpression && init.AsBinaryExpression().OperatorToken.Kind == ast.KindEqualsToken {
							init = ast.SkipParentheses(init.AsBinaryExpression().Right)
						}
						if init.Kind == ast.KindArrowFunction || init.Kind == ast.KindFunctionExpression {
							params := init.Parameters()
							allParamsTyped := true
							for _, p := range params {
								if p.Type() == nil && p.Initializer() == nil {
									allParamsTyped = false
									break
								}
							}
							if allParamsTyped && init.Type() != nil {
								dt, okT = f.c.lowerSignatureType(f.c.file, init, init.Type(), 0)
							} else if allParamsTyped && init.Type() == nil && init.Body() != nil && ast.IsBlock(init.Body()) {
								hasValRet := false
								var scanRet func(n *ast.Node)
								scanRet = func(n *ast.Node) {
									if n == nil || hasValRet {
										return
									}
									if n.Kind == ast.KindReturnStatement {
										if n.AsReturnStatement().Expression != nil {
											hasValRet = true
										}
										return
									}
									if n.Kind == ast.KindArrowFunction || n.Kind == ast.KindFunctionExpression || n.Kind == ast.KindFunctionDeclaration {
										return
									}
									n.ForEachChild(func(ch *ast.Node) bool {
										scanRet(ch)
										return hasValRet
									})
								}
								scanRet(init.Body())
								if !hasValRet {
									if ft, okF := f.c.lowerSignatureType(f.c.file, init, nil, 0); okF {
										dt, okT = ft, true
									}
								}
							}
						} else if init.Kind == ast.KindCallExpression {
							ce := init.AsCallExpression()
							if ast.IsIdentifier(ce.Expression) && (ce.Expression.Text() == "setTimeout" || ce.Expression.Text() == "setInterval") {
								dt = f.c.tNumber
								okT = true
							}
						}
					}
					if okT {
						slot := *f.nextSlot
						*f.nextSlot++
						vf := uint32(0)
						if isLet {
							vf |= uint32(vfMutable)
						}
						if f.reqUse != 0 && !strings.HasPrefix(vn, "_") {
							vf |= f.reqUse
						}
						initN := ast.SkipParentheses(d.Initializer())
						isExpFn := !isLet && d.Type() == nil && (initN.Kind == ast.KindArrowFunction || initN.Kind == ast.KindFunctionExpression)
						f.vars[vn] = &irVar{slot: slot, declTID: dt, flowTID: dt, mutable: isLet, preReg: true, expandoFn: isExpFn, scopeDepth: f.scopeDepth}
						f.prog.emit(opDecl, slot, dt, (dt<<8)|vf)
					}
				}
			}
		}
	}
	for i, s := range stmts {
		f.tailStmts = stmts[i+1:]
		ok, stop := f.lowerStmt(s, depth)
		if !ok {
			if irTraceEnabled {
				txt := f.c.file.Text()
				p, e := s.Pos(), s.End()
				if p < 0 {
					p = 0
				}
				if e > len(txt) {
					e = len(txt)
				}
				snip := strings.TrimSpace(txt[p:e])
				if nl := strings.IndexByte(snip, '\n'); nl >= 0 {
					snip = snip[:nl]
				}
				if len(snip) > 90 {
					snip = snip[:90]
				}
				irTrace(f.c.file, "stmt[%d] kind=%v failed: %q", i, s.Kind, snip)
			}
			return false, false
		}
		if stop {
			for j := i + 1; j < len(stmts); j++ {
				if stmts[j].Kind != ast.KindFunctionDeclaration {
					return false, true
				}
				if okF, _ := f.lowerStmt(stmts[j], depth); !okF {
					return false, true
				}
			}
			return true, true
		}
	}
	return true, false
}

func (f *irFuncCtx) widenLoopMutatedVars(loopNode *ast.Node) {
	for name, v := range f.vars {
		if v.mutable && nodeAssignsIdent(loopNode, name) {
			f.clearPropNarrowsPrefix(name)
			if v.flowTID != v.declTID {
				v.flowTID = v.declTID
				f.prog.emit(opNarrow, v.slot, v.declTID, 0)
			}
		}
	}
}

func (f *irFuncCtx) lowerStmt(s *ast.Node, depth int) (bool, bool) {
	ok, term := f.lowerStmtInner(s, depth)
	if !ok && f.c.suppressesLine(s) {
		return true, false
	}
	return ok, term
}

func (f *irFuncCtx) lowerStmtInner(s *ast.Node, depth int) (bool, bool) {
	switch s.Kind {
	case ast.KindEmptyStatement:
		return true, false
	case ast.KindBlock:
		f.prog.emit(opScopePush, 0, 0, 0)
		saved := make(map[string]*irVar, len(f.vars))
		for k, v := range f.vars {
			saved[k] = v
		}
		f.scopeDepth++
		ok, stop := f.lowerBlock(s.Statements(), depth+1)
		f.scopeDepth--
		for k := range f.vars {
			if prev, existed := saved[k]; !existed {
				delete(f.vars, k)
			} else if f.vars[k] != prev {
				f.vars[k] = prev
			}
		}
		f.prog.emit(opScopePop, 0, 0, 0)
		return ok, stop
	case ast.KindVariableStatement:
		if s.Modifiers() != nil {
			return false, false
		}
		return f.lowerVarDeclList(s.AsVariableStatement().DeclarationList, depth), false
	case ast.KindReturnStatement:
		if s.Expression() == nil {
			if f.inferRet {
				f.inferredRet = append(f.inferredRet, f.c.tVoid)
				f.prog.emit(opExit, 0, 0, 0)
				return true, true
			}
			if f.expectedRet == f.c.tVoid || f.c.arena.isSubtype(f.c.tUndefined, f.expectedRet, 32) {
				f.prog.emit(opExit, 0, 0, 0)
				return true, true
			}
			return false, false
		}
		var tid uint32
		var ok bool
		if !f.inferRet && s.Expression().Kind == ast.KindArrayLiteralExpression &&
			int(f.expectedRet) < len(f.c.arena.kinds) {
			elems := s.Expression().AsArrayLiteralExpression().Elements.Nodes
			effRet := f.expectedRet
			for d := 0; d < 6 && int(effRet) < len(f.c.arena.kinds) && f.c.arena.kinds[effRet] == tkNominal && f.c.arena.dataB[effRet] != invalidIRID; d++ {
				effRet = f.c.arena.dataB[effRet]
			}
			wantTuple := f.c.arena.kinds[effRet] == tkTuple && (uint32(len(elems)) <= f.c.arena.dataB[effRet] || f.c.arena.flags[effRet]&flagRest != 0)
			if !wantTuple && f.c.arena.kinds[effRet] == tkUnion {
				ust, ucnt := f.c.arena.dataA[effRet], f.c.arena.dataB[effRet]
				for ui := uint32(0); ui < ucnt; ui++ {
					um := f.c.arena.elems[ust+ui]
					if int(um) < len(f.c.arena.kinds) && f.c.arena.kinds[um] == tkTuple && (uint32(len(elems)) <= f.c.arena.dataB[um] || f.c.arena.flags[um]&flagRest != 0) {
						wantTuple = true
						break
					}
				}
			}
			if wantTuple {
				if tHint, okH := f.lowerExprWithHint(s.Expression(), effRet, 0); okH {
					tid = tHint
					ok = true
				}
			}
		}
		if !ok && !f.inferRet {
			if s.Expression().Kind == ast.KindCallExpression {
				tid, ok = f.lowerCallExprWithHint(s.Expression().AsCallExpression(), f.expectedRet, 0)
			} else if s.Expression().Kind == ast.KindNewExpression && (f.c.importedClassInstances[f.expectedRet].decl != nil || f.c.interfaceInstanceAt(f.expectedRet).decl != nil || (int(f.expectedRet) < len(f.c.arena.kinds) && f.c.arena.kinds[f.expectedRet] == tkNominal && ((f.c.nominals["ReadableStream"] != 0 && f.c.arena.dataA[f.expectedRet] == f.c.nominals["ReadableStream"]) || (f.c.nominals["Promise"] != 0 && f.c.arena.dataA[f.expectedRet] == f.c.nominals["Promise"])))) {
				tid, ok = f.lowerNewExprWithHint(s.Expression().AsNewExpression(), f.expectedRet, 1)
				if !ok {
					return false, false
				}
			} else if s.Expression().Kind == ast.KindObjectLiteralExpression {
				tid, ok = f.lowerObjectLiteralWithHint(s.Expression(), f.expectedRet, 0)
			} else if s.Expression().Kind == ast.KindTaggedTemplateExpression || s.Expression().Kind == ast.KindArrowFunction || s.Expression().Kind == ast.KindFunctionExpression || s.Expression().Kind == ast.KindConditionalExpression {
				tid, ok = f.lowerExprWithHint(s.Expression(), f.expectedRet, 0)
				if !ok {
					return false, false
				}
			} else if s.Expression().Kind == ast.KindConditionalExpression {
				ce := s.Expression().AsConditionalExpression()
				if _, okC := f.lowerExpr(ce.Condition, 0); okC {
					before := f.cloneFlow()
					f.applyPositiveNarrow(ce.Condition)
					var tt uint32
					var ok1 bool
					if ce.WhenTrue.Kind == ast.KindCallExpression {
						tt, ok1 = f.lowerCallExprWithHint(ce.WhenTrue.AsCallExpression(), f.expectedRet, 0)
					} else {
						tt, ok1 = f.lowerExpr(ce.WhenTrue, 0)
					}
					f.restoreFlow(before)
					f.applyNegatedNarrow(ce.Condition)
					var ft uint32
					var ok2 bool
					if ce.WhenFalse.Kind == ast.KindCallExpression {
						ft, ok2 = f.lowerCallExprWithHint(ce.WhenFalse.AsCallExpression(), f.expectedRet, 0)
					} else {
						ft, ok2 = f.lowerExpr(ce.WhenFalse, 0)
					}
					f.restoreFlow(before)
					if ok1 && ok2 {
						tid = f.c.addUnion(tt, ft)
						ok = true
					}
				}
			}
		}
		if !ok && f.inferRet && f.retHint != 0 && f.retHint != invalidIRID {
			tid, ok = f.lowerExprWithHint(s.Expression(), f.retHint, 0)
		}
		if !ok {
			tid, ok = f.lowerExpr(s.Expression(), 0)
		}
		if !ok {
			return false, false
		}
		if f.isAsync {
			if u, ok := f.c.unwrapPromise(tid); ok {
				tid = u
			}
		}
		if f.inferRet {
			f.inferredRet = append(f.inferredRet, tid)
		} else {
			if f.isAsync {
				tid = f.c.unwrapAwaited(tid)
			}
			// Tと追加プロパティの交差型から、同一の型パラメーターTを取り出す。
			if f.c.hasIntersectionParam(tid, f.expectedRet) {
				tid = f.expectedRet
			}
			assignable := f.c.arena.isSubtype(tid, f.expectedRet, 32)
			if !assignable && f.c.recursiveInterfaceSubtype(tid, f.expectedRet) {
				tid = f.expectedRet
				assignable = true
			}
			if assignable {
				if f.retIsDeferredGeneric && tid != f.c.tNever && (tid != f.expectedRet || f.expectedRet == f.c.tUnknown || f.expectedRet == f.c.tAny) {
					f.c.suppressesLine(s)
				}
				f.prog.emit(opCheckSubtype, tid, f.expectedRet, 1)
			} else if !f.c.suppressesLine(s) {
				suppressedObjProp := false
				if !f.c.arena.isSubtype(tid, f.expectedRet, 32) &&
					int(tid) < len(f.c.arena.kinds) && f.c.arena.kinds[tid] == tkRecord &&
					int(f.expectedRet) < len(f.c.arena.kinds) && f.c.arena.kinds[f.expectedRet] == tkUnion {
					retExpr := s.Expression()
					for retExpr != nil && retExpr.Kind == ast.KindParenthesizedExpression {
						retExpr = retExpr.Expression()
					}
					if retExpr != nil && retExpr.Kind == ast.KindObjectLiteralExpression {
						ust, ucnt := f.c.arena.dataA[f.expectedRet], f.c.arena.dataB[f.expectedRet]
						allOtherOK := true
						anySuppressedBad := false
						for _, prop := range retExpr.Properties() {
							if prop.Kind != ast.KindPropertyAssignment && prop.Kind != ast.KindShorthandPropertyAssignment {
								allOtherOK = false
								break
							}
							pk, okK := f.c.memberKeyID(f.c.file, prop.Name())
							if !okK {
								allOtherOK = false
								break
							}
							pt, _, okP := f.c.arena.lookupProp(tid, pk, 16)
							if !okP {
								allOtherOK = false
								break
							}
							var expectedPropTypes []uint32
							for ui := uint32(0); ui < ucnt; ui++ {
								um := f.c.arena.elems[ust+ui]
								if up, upf, okU := f.c.arena.lookupProp(um, pk, 16); okU {
									if upf&flagOptional != 0 {
										up = f.c.addUnion(up, f.c.tUndefined)
									}
									expectedPropTypes = append(expectedPropTypes, up)
								}
							}
							if len(expectedPropTypes) == 0 {
								allOtherOK = false
								break
							}
							expUnion := f.c.addUnion(expectedPropTypes...)
							if !f.c.arena.isSubtype(pt, expUnion, 32) {
								if f.c.suppressesLine(prop) {
									anySuppressedBad = true
								} else {
									allOtherOK = false
									break
								}
							}
						}
						if allOtherOK && anySuppressedBad {
							suppressedObjProp = true
						}
					}
				}
				if !suppressedObjProp && !f.c.covariantBase(tid, f.expectedRet, 0) {
					f.prog.emit(opCheckSubtype, tid, f.expectedRet, 1)
				}
			}
		}
		f.prog.emit(opExit, 0, 0, 0)
		return true, true
	case ast.KindThrowStatement:
		if s.Expression() == nil {
			return false, false
		}
		if _, ok := f.lowerExpr(s.Expression(), 0); !ok {
			return false, false
		}
		f.prog.emit(opExit, 0, 0, 0)
		return true, true
	case ast.KindBreakStatement, ast.KindContinueStatement:
		return true, true
	case ast.KindExpressionStatement:
		et, ok := f.lowerExpr(s.Expression(), 0)
		if !ok {
			return false, false
		}
		if et == f.c.tNever && ast.IsCallExpression(ast.SkipParentheses(s.Expression())) {
			f.prog.emit(opExit, 0, 0, 0)
			return true, true
		}
		if ast.IsCallExpression(s.Expression()) {
			f.narrowTypePredicateCall(s.Expression().AsCallExpression(), true)
		}
		return true, false
	case ast.KindIfStatement:
		ifStmt := s.AsIfStatement()
		if _, ok := f.lowerExpr(ifStmt.Expression, 0); !ok {
			irTrace(f.c.file, "if cond failed: %q", f.c.file.Text()[ifStmt.Expression.Pos():ifStmt.Expression.End()])
			return false, false
		}
		before := f.cloneFlow()

		// Then branch with positive narrowing
		savedVars := make(map[string]*irVar, len(f.vars))
		for k, v := range f.vars {
			savedVars[k] = v
		}
		f.applyPositiveNarrow(ifStmt.Expression)
		f.prog.emit(opScopePush, 0, 0, 0)
		f.scopeDepth++
		thenOK, thenStop := f.lowerBranchStmt(ifStmt.ThenStatement, depth+1)
		f.scopeDepth--
		f.prog.emit(opScopePop, 0, 0, 0)
		for k := range f.vars {
			if prev, existed := savedVars[k]; !existed {
				delete(f.vars, k)
			} else if f.vars[k] != prev {
				f.vars[k] = prev
			}
		}
		if !thenOK {
			return false, false
		}
		afterThen := f.cloneFlow()

		// Restore pre-if state for else/fallthrough with negated narrowing
		if thenStop {
			f.prog.emit(opSetReachable, 1, 0, 0)
		}
		f.restoreFlow(before)
		if ifStmt.ElseStatement != nil {
			f.applyNegatedNarrow(ifStmt.Expression)
			f.prog.emit(opScopePush, 0, 0, 0)
			elseDepth := depth + 1
			if ifStmt.ElseStatement.Kind == ast.KindIfStatement {
				elseDepth = depth
			}
			elseOK, elseStop := f.lowerBranchStmt(ifStmt.ElseStatement, elseDepth)
			f.prog.emit(opScopePop, 0, 0, 0)
			for k := range f.vars {
				if _, existed := savedVars[k]; !existed {
					delete(f.vars, k)
				}
			}
			if !elseOK {
				return false, false
			}
			afterElse := f.cloneFlow()
			if thenStop && elseStop {
				return true, true
			}
			if elseStop {
				f.prog.emit(opSetReachable, 1, 0, 0)
				f.restoreFlow(afterThen)
			} else if !thenStop {
				f.joinFlow(afterThen, afterElse)
			}
			return true, false
		}
		if thenStop {
			f.applyNegatedNarrow(ifStmt.Expression)
		} else {
			f.applyNegatedNarrow(ifStmt.Expression)
			afterImplicitElse := f.cloneFlow()
			f.joinFlow(afterThen, afterImplicitElse)
		}
		return true, false
	case ast.KindWhileStatement:
		ws := s.AsWhileStatement()
		f.widenLoopMutatedVars(s)
		if _, ok := f.lowerExpr(ws.Expression, 0); !ok {
			return false, false
		}
		before := f.cloneFlow()
		f.applyPositiveNarrow(ws.Expression)
		f.prog.emit(opScopePush, 0, 0, 0)
		ok, _ := f.lowerBranchStmt(ws.Statement, depth+1)
		f.prog.emit(opScopePop, 0, 0, 0)
		f.restoreFlow(before)
		f.prog.emit(opSetReachable, 1, 0, 0)
		isInfTrue := ws.Expression != nil && ws.Expression.Kind == ast.KindTrueKeyword
		if isInfTrue {
			var hasBreak func(n *ast.Node) bool
			hasBreak = func(n *ast.Node) bool {
				if n == nil {
					return false
				}
				switch n.Kind {
				case ast.KindBreakStatement:
					return true
				case ast.KindWhileStatement, ast.KindDoStatement, ast.KindForStatement, ast.KindForInStatement, ast.KindForOfStatement,
					ast.KindSwitchStatement, ast.KindFunctionDeclaration, ast.KindFunctionExpression, ast.KindArrowFunction:
					return false
				}
				found := false
				n.ForEachChild(func(ch *ast.Node) bool {
					if hasBreak(ch) {
						found = true
						return true
					}
					return false
				})
				return found
			}
			if !hasBreak(ws.Statement) {
				return ok, true
			}
		}
		return ok, false
	case ast.KindDoStatement:
		ds := s.AsDoStatement()
		f.widenLoopMutatedVars(s)
		before := f.cloneFlow()
		f.prog.emit(opScopePush, 0, 0, 0)
		ok, stop := f.lowerBranchStmt(ds.Statement, depth+1)
		f.prog.emit(opScopePop, 0, 0, 0)
		if !ok {
			return false, false
		}
		if stop {
			f.prog.emit(opSetReachable, 1, 0, 0)
		}
		if _, ok := f.lowerExpr(ds.Expression, 0); !ok {
			return false, false
		}
		f.restoreFlow(before)
		return true, false
	case ast.KindForStatement:
		fs := s.AsForStatement()
		f.widenLoopMutatedVars(s)
		f.prog.emit(opScopePush, 0, 0, 0)
		saved := make(map[string]*irVar, len(f.vars))
		for k, v := range f.vars {
			saved[k] = v
		}
		if fs.Initializer != nil {
			if fs.Initializer.Kind == ast.KindVariableDeclarationList {
				if !f.lowerVarDeclList(fs.Initializer, depth+1) {
					return false, false
				}
			} else if _, ok := f.lowerExpr(fs.Initializer, 0); !ok {
				return false, false
			}
		}
		f.widenLoopMutatedVars(s)
		if fs.Condition != nil {
			if _, ok := f.lowerExpr(fs.Condition, 0); !ok {
				return false, false
			}
		}
		if fs.Incrementor != nil {
			beforeInc := f.cloneFlow()
			if fs.Condition != nil {
				f.applyPositiveNarrow(fs.Condition)
			}
			_, okInc := f.lowerExpr(fs.Incrementor, 0)
			f.restoreFlow(beforeInc)
			if !okInc {
				return false, false
			}
		}
		beforeBody := f.cloneFlow()
		if fs.Condition != nil {
			f.applyPositiveNarrow(fs.Condition)
		}
		afterNarrow := f.cloneFlow()
		ok, _ := f.lowerBranchStmt(fs.Statement, depth+1)
		for k, v := range f.vars {
			if prev, had := beforeBody[k]; had && afterNarrow[k].flowTID != prev.flowTID && v.flowTID == afterNarrow[k].flowTID {
				v.flowTID = prev.flowTID
				f.prog.emit(opNarrow, v.slot, prev.flowTID, 0)
			}
		}
		for k, st := range afterNarrow {
			if len(k) > 0 && k[0] == '\x00' {
				pk := k[1:]
				if prev, had := beforeBody[k]; had {
					if st.flowTID != prev.flowTID {
						f.propNarrows[pk] = prev.flowTID
					}
				} else {
					delete(f.propNarrows, pk)
				}
			}
		}
		for k := range f.vars {
			if _, existed := saved[k]; !existed {
				delete(f.vars, k)
			}
		}
		f.prog.emit(opScopePop, 0, 0, 0)
		f.prog.emit(opSetReachable, 1, 0, 0)
		return ok, false
	case ast.KindLabeledStatement:
		ls := s.AsLabeledStatement()
		return f.lowerStmt(ls.Statement, depth+1)
	case ast.KindForOfStatement:
		fos := s.AsForInOrOfStatement()
		preLoop := f.cloneFlow()
		preLoopOps := len(f.prog.opKinds)
		iterT, ok := f.lowerExpr(fos.Expression, 0)
		if !ok {
			return false, false
		}
		elT := f.c.iterableElemType(iterT, 0)
		if fos.AwaitModifier != nil && elT == f.c.tUnknown {
			if method, ok := f.c.lookupProp(iterT, "sym:Symbol.asyncIterator"); ok {
				if iterator, valid := f.c.arena.checkCall(method, nil, 32); valid {
					if element, known := f.c.tryIterableElemType(iterator, 0); known {
						elT = element
					}
				}
			}
		}
		runForOfBody := func() bool {
			f.prog.emit(opScopePush, 0, 0, 0)
			saved := make(map[string]*irVar, len(f.vars))
			for k, v := range f.vars {
				saved[k] = v
			}
			f.scopeDepth++
			if fos.Initializer.Kind == ast.KindVariableDeclarationList {
				ds := fos.Initializer.AsVariableDeclarationList().Declarations.Nodes
				if len(ds) != 1 {
					f.scopeDepth--
					return false
				}
				isLet := (fos.Initializer.Flags & ast.NodeFlagsBlockScoped) == ast.NodeFlagsLet
				if !f.bindPattern(ds[0].Name(), elT, isLet, depth+1) {
					f.scopeDepth--
					return false
				}
			} else if ast.IsIdentifier(fos.Initializer) {
				v := f.vars[fos.Initializer.Text()]
				if v == nil || !v.mutable {
					f.scopeDepth--
					return false
				}
				f.prog.emit(opAssign, v.slot, elT, 0)
				v.uninit = false
				v.flowTID = elT
				f.prog.emit(opNarrow, v.slot, elT, 0)
			} else {
				f.scopeDepth--
				return false
			}
			bodyOK, _ := f.lowerBranchStmt(fos.Statement, depth+1)
			if bodyOK {
				evolved := false
				for _, v := range f.vars {
					if v.isEvolving && v.evolvingElem != 0 && v.evolvingElem != f.c.tNever {
						arrT := f.c.arena.addNode(tkArray, 0, 0, v.evolvingElem, 0)
						if arrT != v.declTID {
							v.declTID = arrT
							v.flowTID = arrT
							f.prog.emit(opNarrow, v.slot, arrT, 0)
							evolved = true
						}
					}
				}
				if evolved {
					bodyOK, _ = f.lowerBranchStmt(fos.Statement, depth+1)
				}
			}
			f.scopeDepth--
			for k := range f.vars {
				if prev, existed := saved[k]; !existed {
					delete(f.vars, k)
				} else if f.vars[k] != prev {
					f.vars[k] = prev
				}
			}
			f.prog.emit(opScopePop, 0, 0, 0)
			return bodyOK
		}
		ok = runForOfBody()
		invariantHolds := ok
		if invariantHolds {
			for k, v := range f.vars {
				if st, existed := preLoop[k]; existed && v.flowTID != st.flowTID {
					if !f.c.arena.isSubtype(v.flowTID, st.flowTID, 32) {
						invariantHolds = false
						break
					}
				}
			}
		}
		if !invariantHolds {
			f.prog.opKinds = f.prog.opKinds[:preLoopOps]
			f.prog.opA = f.prog.opA[:preLoopOps]
			f.prog.opB = f.prog.opB[:preLoopOps]
			f.prog.opC = f.prog.opC[:preLoopOps]
			f.restoreFlow(preLoop)
			f.widenLoopMutatedVars(s)
			ok = runForOfBody()
		}
		if ast.IsIdentifier(fos.Initializer) {
			if v := f.vars[fos.Initializer.Text()]; v != nil {
				if st, existed := preLoop[fos.Initializer.Text()]; existed {
					v.uninit = st.uninit
					joined := f.c.addUnion(st.flowTID, v.flowTID)
					if joined != v.flowTID {
						v.flowTID = joined
						f.prog.emit(opNarrow, v.slot, joined, 0)
					}
				}
			}
		}
		f.prog.emit(opSetReachable, 1, 0, 0)
		return ok, false
	case ast.KindForInStatement:
		fis := s.AsForInOrOfStatement()
		objT, ok := f.lowerExpr(fis.Expression, 0)
		if !ok {
			return false, false
		}
		objT = f.c.stripNullish(objT, irMaskNullish)
		if objT != f.c.tNever && !f.c.arena.checkBinaryOp(bopIn, f.c.tString, objT, 32) {
			return false, false
		}
		f.prog.emit(opScopePush, 0, 0, 0)
		saved := make(map[string]*irVar, len(f.vars))
		for k, v := range f.vars {
			saved[k] = v
		}
		if fis.Initializer.Kind == ast.KindVariableDeclarationList {
			ds := fis.Initializer.AsVariableDeclarationList().Declarations.Nodes
			if len(ds) != 1 {
				return false, false
			}
			isLet := (fis.Initializer.Flags & ast.NodeFlagsBlockScoped) == ast.NodeFlagsLet
			keyT := f.c.tString
			if kt, okK := f.c.mappedKeyOf[objT]; okK {
				keyT = f.c.internNominal("keyof", f.c.tString, kt)
			}
			if !f.bindPattern(ds[0].Name(), keyT, isLet, depth+1) {
				return false, false
			}
			if ast.IsIdentifier(ds[0].Name()) && strings.HasPrefix(ds[0].Name().Text(), "_") {
				if v := f.vars[ds[0].Name().Text()]; v != nil {
					f.prog.emit(opMarkUsed, v.slot, 0, 0)
				}
			}
		} else if ast.IsIdentifier(fis.Initializer) {
			v := f.vars[fis.Initializer.Text()]
			if v == nil || !v.mutable {
				return false, false
			}
			f.prog.emit(opAssign, v.slot, f.c.tString, 0)
		} else {
			return false, false
		}
		ok, _ = f.lowerBranchStmt(fis.Statement, depth+1)
		for k := range f.vars {
			if _, existed := saved[k]; !existed {
				delete(f.vars, k)
			}
		}
		f.prog.emit(opScopePop, 0, 0, 0)
		f.prog.emit(opSetReachable, 1, 0, 0)
		return ok, false
	case ast.KindFunctionDeclaration:
		if s.Name() == nil {
			return false, false
		}
		fnName := s.Name().Text()
		if s.Body() == nil {
			// Nested function overload signature: register signature type; implementation follows.
			if s.Type() == nil {
				return false, false
			}
			ft, ok := f.c.lowerSignatureType(f.c.file, s, s.Type(), 0)
			if !ok {
				return false, false
			}
			if f.vars[fnName] == nil {
				slot := *f.nextSlot
				*f.nextSlot++
				vf := uint32(0)
				if f.reqUse != 0 && !strings.HasPrefix(fnName, "_") {
					vf |= f.reqUse
				}
				f.vars[fnName] = &irVar{slot: slot, declTID: ft, flowTID: ft, mutable: false, scopeDepth: f.scopeDepth, expandoFn: true, fnDecl: s}
				f.prog.emit(opDecl, slot, ft, (ft<<8)|vf)
			} else if f.vars[fnName].scopeDepth == f.scopeDepth {
				merged := f.c.addIntersection(f.vars[fnName].declTID, ft)
				f.vars[fnName].declTID = merged
				f.vars[fnName].flowTID = merged
			}
			return true, false
		}
		ft, ok := f.lowerFuncExpr(s, 0)
		if !ok {
			return false, false
		}
		if f.vars[fnName] == nil {
			slot := *f.nextSlot
			*f.nextSlot++
			vf := uint32(0)
			if f.reqUse != 0 && !strings.HasPrefix(fnName, "_") {
				vf |= f.reqUse
			}
			f.vars[fnName] = &irVar{slot: slot, declTID: ft, flowTID: ft, mutable: false, scopeDepth: f.scopeDepth, expandoFn: true, fnDecl: s}
			f.prog.emit(opDecl, slot, ft, (ft<<8)|vf)
		} else if s.Type() == nil && f.vars[fnName].scopeDepth == f.scopeDepth {
			f.vars[fnName].flowTID = ft
		}
		return true, false
	case ast.KindClassDeclaration:
		if s.Name() == nil || !ast.IsIdentifier(s.Name()) {
			return false, false
		}
		clsName := s.Name().Text()
		if !f.c.registerClassDeclNamed(s, clsName, false) {
			return false, false
		}
		savedMod := make(map[string]uint32, len(f.vars))
		savedExisted := make(map[string]bool, len(f.vars))
		prevLocalFns := f.c.localFnDecls
		localFns := make(map[string]*ast.Node, len(f.vars))
		for k, v := range prevLocalFns {
			localFns[k] = v
		}
		for k, v := range f.vars {
			if prev, ex := f.c.moduleVals[k]; ex {
				savedMod[k] = prev
				savedExisted[k] = true
			}
			f.c.moduleVals[k] = v.flowTID
			if v.fnDecl != nil {
				localFns[k] = v.fnDecl
			}
		}
		f.c.localFnDecls = localFns
		ok := f.c.checkClassDeclNamed(s, clsName)
		f.c.localFnDecls = prevLocalFns
		for k := range f.vars {
			if savedExisted[k] {
				f.c.moduleVals[k] = savedMod[k]
			} else {
				delete(f.c.moduleVals, k)
			}
		}
		if !ok {
			return false, false
		}
		info := f.c.classInfos[clsName]
		slot := *f.nextSlot
		*f.nextSlot++
		f.vars[clsName] = &irVar{slot: slot, declTID: info.ctorTID, flowTID: info.ctorTID, mutable: false, scopeDepth: f.scopeDepth}
		f.prog.emit(opDecl, slot, info.ctorTID, (info.ctorTID<<8)|0)
		return true, false
	case ast.KindInterfaceDeclaration:
		if s.Name() == nil || !ast.IsIdentifier(s.Name()) || len(s.TypeParameters()) > 0 {
			return false, false
		}
		if f.c.localTypeAliases == nil {
			f.c.localTypeAliases = map[string]uint32{}
		}
		ph := f.c.internNominal(s.Name().Text(), invalidIRID, invalidIRID)
		f.c.arena.addFlags(ph, flagAlias)
		f.c.resolving[s] = ph
		f.c.localTypeAliases[s.Name().Text()] = ph
		tid, ok := f.c.lowerInterface(f.c.file, s, 0)
		delete(f.c.resolving, s)
		if !ok {
			delete(f.c.localTypeAliases, s.Name().Text())
			return false, false
		}
		f.c.arena.patchDataB(ph, tid)
		f.c.localTypeAliases[s.Name().Text()] = tid
		return true, false
	case ast.KindTypeAliasDeclaration:
		if s.Name() == nil || !ast.IsIdentifier(s.Name()) || s.Type() == nil {
			return false, false
		}
		if len(s.TypeParameters()) > 0 {
			return false, false
		}
		tid, ok := f.c.lowerTypeNode(f.c.file, s.Type(), 0)
		if !ok {
			return false, false
		}
		if f.c.localTypeAliases == nil {
			f.c.localTypeAliases = map[string]uint32{}
		}
		f.c.localTypeAliases[s.Name().Text()] = tid
		return true, false
	case ast.KindSwitchStatement:
		sw := s.AsSwitchStatement()
		discT, ok := f.lowerExpr(sw.Expression, 0)
		if !ok {
			return false, false
		}
		_ = discT
		before := f.cloneFlow()
		hasDefault := false
		allStop := true
		var merged map[string]irFlowState
		var caseExprs []*ast.Node
		var seenTypeof map[string]bool
		if sw.Expression.Kind == ast.KindTypeOfExpression {
			seenTypeof = map[string]bool{}
		}
		for _, cl := range sw.CaseBlock.AsCaseBlock().Clauses.Nodes {
			f.restoreFlow(before)
			if cl.Kind == ast.KindDefaultClause {
				hasDefault = true
				if sw.Expression.Kind == ast.KindTypeOfExpression {
					for _, ce := range caseExprs {
						f.narrowTypeofCmp(sw.Expression, ce, true)
					}
				} else if ast.IsPropertyAccessExpression(sw.Expression) || ast.IsIdentifier(sw.Expression) {
					if ast.IsPropertyAccessExpression(sw.Expression) {
						for _, ce := range caseExprs {
							f.narrowDiscriminatedProp(sw.Expression, ce, true)
						}
					}
					if int(discT) < len(f.c.arena.kinds) && f.c.arena.kinds[discT] == tkUnion {
						excluded := map[uint32]bool{}
						for _, ce := range caseExprs {
							if ct, okC := f.lowerExpr(ce, 0); okC && int(ct) < len(f.c.arena.kinds) && f.c.arena.kinds[ct] == tkLiteral {
								excluded[ct] = true
							}
						}
						if len(excluded) > 0 {
							ust, ucnt := f.c.arena.dataA[discT], f.c.arena.dataB[discT]
							var kept []uint32
							for ui := uint32(0); ui < ucnt; ui++ {
								um := f.c.arena.elems[ust+ui]
								if !excluded[um] {
									kept = append(kept, um)
								}
							}
							if uint32(len(kept)) < ucnt {
								remT := f.c.addUnion(kept...)
								if ast.IsIdentifier(sw.Expression) {
									if v := f.vars[sw.Expression.Text()]; v != nil {
										v.flowTID = remT
										f.prog.emit(opNarrow, v.slot, remT, 0)
									}
								} else if key := propAccessKey(sw.Expression); key != "" {
									f.setPropNarrow(key, remT)
								}
							}
						}
					}
				}
			} else if cl.Kind == ast.KindCaseClause {
				clExpr := cl.AsCaseOrDefaultClause().Expression
				caseExprs = append(caseExprs, clExpr)
				ct, ok := f.lowerExpr(clExpr, 0)
				if !ok {
					return false, false
				}
				if !f.c.arena.checkBinaryOp(bopEq, discT, ct, 32) {
					return false, false
				}
				if sw.Expression.Kind == ast.KindTypeOfExpression {
					f.narrowTypeofCmp(sw.Expression, clExpr, false)
					if clExpr.Kind == ast.KindStringLiteral {
						switch clExpr.Text() {
						case "string", "number", "bigint", "boolean", "symbol", "undefined", "object", "function":
							seenTypeof[clExpr.Text()] = true
						}
					}
				} else if ast.IsPropertyAccessExpression(sw.Expression) {
					f.narrowDiscriminatedProp(sw.Expression, clExpr, false)
				} else if ast.IsIdentifier(sw.Expression) {
					f.narrowLiteralCmp(sw.Expression, clExpr)
					if sv := f.vars[sw.Expression.Text()]; sv != nil && sv.destructuredUnion != nil {
						dg := sv.destructuredUnion
						discProp := dg.bindings[sw.Expression.Text()]
						if discProp != "" && int(dg.unionTID) < len(f.c.arena.kinds) && f.c.arena.kinds[dg.unionTID] == tkUnion &&
							int(ct) < len(f.c.arena.kinds) && f.c.arena.kinds[ct] == tkLiteral {
							ust, ucnt := f.c.arena.dataA[dg.unionTID], f.c.arena.dataB[dg.unionTID]
							discIdx, isTupleDisc := strconv.Atoi(strings.TrimPrefix(discProp, "#"))
							if !strings.HasPrefix(discProp, "#") {
								isTupleDisc = strconv.ErrSyntax
							}
							var kept []uint32
							for ui := uint32(0); ui < ucnt; ui++ {
								m := f.c.arena.elems[ust+ui]
								var pt uint32
								var okP bool
								if isTupleDisc == nil && int(m) < len(f.c.arena.kinds) && f.c.arena.kinds[m] == tkTuple && discIdx >= 0 && uint32(discIdx) < f.c.arena.dataB[m] {
									pt, okP = f.c.arena.elems[f.c.arena.dataA[m]+uint32(discIdx)], true
								} else {
									pt, okP = f.c.lookupProp(m, discProp)
								}
								if okP && f.c.arena.checkBinaryOp(bopEq, pt, ct, 32) {
									kept = append(kept, m)
								}
							}
							if len(kept) > 0 && len(kept) < int(ucnt) {
								narrowedUnion := f.c.addUnion(kept...)
								for sibVar, sibProp := range dg.bindings {
									if sib := f.vars[sibVar]; sib != nil {
										var spt uint32
										var okS bool
										if strings.HasPrefix(sibProp, "#") {
											numStr := strings.TrimPrefix(sibProp, "#")
											if sidx, err := strconv.Atoi(numStr); err == nil && sidx >= 0 {
												spt, _, okS = f.c.checkIndexDist(narrowedUnion, f.c.addNumberLiteral(numStr), 0)
											}
										} else {
											spt, okS = f.c.lookupProp(narrowedUnion, sibProp)
										}
										if okS && spt != sib.flowTID {
											sib.flowTID = spt
											f.prog.emit(opNarrow, sib.slot, spt, 0)
										}
									}
								}
							}
						}
					}
				}
			}
			saved := make(map[string]*irVar, len(f.vars))
			for k, v := range f.vars {
				saved[k] = v
			}
			f.prog.emit(opScopePush, 0, 0, 0)
			cOK, cStop := f.lowerBlock(cl.Statements(), depth+1)
			f.prog.emit(opScopePop, 0, 0, 0)
			for k := range f.vars {
				if _, existed := saved[k]; !existed {
					delete(f.vars, k)
				}
			}
			if !cOK {
				return false, false
			}
			stmts := cl.Statements()
			if len(stmts) == 0 {
				continue
			}
			// case内のブロック末尾にあるbreakもswitchの後に制御を戻す。
			last := stmts[len(stmts)-1]
			for ast.IsBlock(last) && len(last.Statements()) > 0 {
				body := last.Statements()
				last = body[len(body)-1]
			}
			endsBreak := last.Kind == ast.KindBreakStatement && last.AsBreakStatement().Label == nil
			if !cStop || endsBreak {
				allStop = false
				afterCase := f.cloneFlow()
				if merged == nil {
					merged = afterCase
				} else {
					f.joinFlow(merged, afterCase)
					merged = f.cloneFlow()
				}
			}
			if cStop {
				f.prog.emit(opSetReachable, 1, 0, 0)
			}
		}
		isExhaustive := hasDefault || len(seenTypeof) == 8
		if isExhaustive && allStop {
			return true, true
		}
		if merged != nil {
			if !isExhaustive {
				f.joinFlow(merged, before)
			} else {
				f.restoreFlow(merged)
			}
		} else {
			f.restoreFlow(before)
		}
		return true, false
	case ast.KindTryStatement:
		tr := s.AsTryStatement()
		if !ast.IsBlock(tr.TryBlock) {
			return false, false
		}
		before := f.cloneFlow()
		savedTry := make(map[string]*irVar, len(f.vars))
		for k, v := range f.vars {
			savedTry[k] = v
		}
		f.prog.emit(opScopePush, 0, 0, 0)
		f.scopeDepth++
		ok, tryStop := f.lowerBlock(tr.TryBlock.Statements(), depth+1)
		f.scopeDepth--
		f.prog.emit(opScopePop, 0, 0, 0)
		for k := range f.vars {
			if orig, existed := savedTry[k]; existed {
				f.vars[k] = orig
			} else {
				delete(f.vars, k)
			}
		}
		if !ok {
			return false, false
		}
		afterTry := f.cloneFlow()
		catchStop := false
		var afterCatch map[string]irFlowState
		if tr.CatchClause != nil {
			cc := tr.CatchClause.AsCatchClause()
			if !ast.IsBlock(cc.Block) {
				return false, false
			}
			if tryStop {
				f.prog.emit(opSetReachable, 1, 0, 0)
			}
			f.restoreFlow(before)
			savedCatch := make(map[string]*irVar, len(f.vars))
			for k, v := range f.vars {
				savedCatch[k] = v
			}
			f.prog.emit(opScopePush, 0, 0, 0)
			f.scopeDepth++
			var catchName string
			var prevCatch *irVar
			if cc.VariableDeclaration != nil {
				vd := cc.VariableDeclaration.AsVariableDeclaration()
				if !ast.IsIdentifier(vd.Name()) {
					return false, false
				}
				catchT := f.c.tUnknown
				if f.c.program.Options().UseUnknownInCatchVariables.IsFalse() {
					catchT = f.c.tAny
				}
				if vd.Type != nil {
					var ok bool
					catchT, ok = f.c.lowerTypeNode(f.c.file, vd.Type, 0)
					if !ok || (catchT != f.c.tAny && catchT != f.c.tUnknown) {
						return false, false
					}
				}
				catchName = vd.Name().Text()
				prevCatch = f.vars[catchName]
				delete(f.vars, catchName)
				if !f.declareVar(catchName, catchT, catchT, false) {
					return false, false
				}
			}
			ok, catchStop = f.lowerBlock(cc.Block.Statements(), depth+1)
			f.scopeDepth--
			if catchName != "" {
				if prevCatch != nil {
					f.vars[catchName] = prevCatch
				} else {
					delete(f.vars, catchName)
				}
			}
			for k := range f.vars {
				if orig, existed := savedCatch[k]; existed {
					f.vars[k] = orig
				} else {
					delete(f.vars, k)
				}
			}
			f.prog.emit(opScopePop, 0, 0, 0)
			if !ok {
				return false, false
			}
			afterCatch = f.cloneFlow()
		}
		if tr.CatchClause != nil {
			if tryStop && !catchStop {
				f.restoreFlow(afterCatch)
			} else if catchStop && !tryStop {
				f.restoreFlow(afterTry)
			} else if !tryStop && !catchStop {
				f.joinFlow(afterTry, afterCatch)
			}
		} else {
			f.restoreFlow(afterTry)
		}
		if tr.FinallyBlock != nil {
			if !ast.IsBlock(tr.FinallyBlock) {
				return false, false
			}
			f.prog.emit(opSetReachable, 1, 0, 0)
			f.prog.emit(opScopePush, 0, 0, 0)
			fOK, _ := f.lowerBlock(tr.FinallyBlock.Statements(), depth+1)
			f.prog.emit(opScopePop, 0, 0, 0)
			if !fOK {
				return false, false
			}
		}
		if tryStop && (tr.CatchClause == nil || catchStop) {
			return true, true
		}
		f.prog.emit(opSetReachable, 1, 0, 0)
		return true, false
	}
	return false, false
}

func (f *irFuncCtx) lowerBranchStmt(stmt *ast.Node, depth int) (bool, bool) {
	if ast.IsBlock(stmt) {
		saved := make(map[string]*irVar, len(f.vars))
		for k, v := range f.vars {
			saved[k] = v
		}
		f.scopeDepth++
		ok, stop := f.lowerBlock(stmt.Statements(), depth)
		f.scopeDepth--
		for k := range f.vars {
			if prev, existed := saved[k]; !existed {
				delete(f.vars, k)
			} else if f.vars[k] != prev {
				f.vars[k] = prev
			}
		}
		return ok, stop
	}
	return f.lowerStmt(stmt, depth)
}

func (f *irFuncCtx) lowerVarDeclList(list *ast.Node, depth int) bool {
	ds := list.AsVariableDeclarationList().Declarations.Nodes
	flags := list.Flags & ast.NodeFlagsBlockScoped
	isUsing := flags == ast.NodeFlagsUsing || flags == ast.NodeFlagsAwaitUsing
	if flags == ast.NodeFlagsAwaitUsing && !f.isAsync {
		return false
	}
	if flags != ast.NodeFlagsConst && flags != ast.NodeFlagsLet && !isUsing && !(flags == 0 && f.scopeDepth == 0) {
		return false
	}
	isLet := flags == ast.NodeFlagsLet || flags == 0
	for _, d := range ds {
		if d.AsVariableDeclaration().ExclamationToken != nil && (d.Type() == nil || d.Initializer() != nil) {
			return false
		}
		if !ast.IsIdentifier(d.Name()) {
			if d.Initializer() == nil || d.Type() != nil {
				return false
			}
			rhs, ok := f.lowerExpr(d.Initializer(), 0)
			if !ok {
				return false
			}
			if !f.bindPattern(d.Name(), rhs, isLet, depth) {
				return false
			}
			continue
		}
		name := d.Name().Text()
		if prev := f.vars[name]; prev != nil && prev.preReg && prev.scopeDepth == f.scopeDepth && d.Initializer() != nil {
			prev.preReg = false
			var initTID uint32
			var ok bool
			expandoOK := false
			if d.Type() != nil {
				initTID, ok = f.lowerExprWithHint(d.Initializer(), prev.declTID, 0)
				if ok && d.Initializer().Kind == ast.KindObjectLiteralExpression && d.Type().Kind == ast.KindTypeReference &&
					ast.IsIdentifier(d.Type().AsTypeReferenceNode().TypeName) && len(d.Type().TypeArguments()) == 2 {
					tn := d.Type().AsTypeReferenceNode().TypeName.Text()
					var keyArg *ast.Node
					if tn == "Record" {
						keyArg = d.Type().TypeArguments()[0]
					} else if tn == "Pick" || tn == "Omit" {
						keyArg = d.Type().TypeArguments()[1]
					}
					if keyArg != nil && f.c.typeNodeRefsActiveTP(keyArg, 0) && f.c.suppressesLine(d) {
						expandoOK = true
					}
				}
			} else {
				initTID, ok = f.lowerExpr(d.Initializer(), 0)
			}
			if !ok {
				return false
			}
			if !isLet && int(initTID) < len(f.c.arena.kinds) && f.c.arena.kinds[initTID] == tkFunction &&
				int(prev.declTID) < len(f.c.arena.kinds) && f.c.arena.kinds[prev.declTID] == tkIntersection {
				// TS expando function init: `const fn: ((...) => ...) & { p: T } = (...) => ...; fn.p = ...;`
				ist, icnt := f.c.arena.dataA[prev.declTID], f.c.arena.dataB[prev.declTID]
				fnPartOK := false
				reqProps := map[uint32]bool{}
				allRecOrFn := true
				for ii := uint32(0); ii < icnt; ii++ {
					m := f.c.arena.elems[ist+ii]
					if int(m) >= len(f.c.arena.kinds) {
						allRecOrFn = false
						break
					}
					switch f.c.arena.kinds[m] {
					case tkFunction:
						if f.c.arena.isSubtype(initTID, m, 32) {
							fnPartOK = true
						}
					case tkRecord:
						rst, rcnt := f.c.arena.dataA[m], f.c.arena.dataB[m]
						for ri := uint32(0); ri < rcnt; ri++ {
							if f.c.arena.propFlags[rst+ri]&flagOptional == 0 {
								reqProps[f.c.arena.propKeys[rst+ri]] = true
							}
						}
					default:
						allRecOrFn = false
					}
				}
				if fnPartOK && allRecOrFn && len(reqProps) > 0 {
					var scanAssigned func(n *ast.Node)
					scanAssigned = func(n *ast.Node) {
						if n == nil || len(reqProps) == 0 {
							return
						}
						if n.Kind == ast.KindBinaryExpression {
							be := n.AsBinaryExpression()
							if be.OperatorToken.Kind == ast.KindEqualsToken && ast.IsPropertyAccessExpression(be.Left) {
								pa := be.Left.AsPropertyAccessExpression()
								if ast.IsIdentifier(pa.Expression) && pa.Expression.Text() == name && ast.IsIdentifier(pa.Name()) {
									delete(reqProps, f.c.internKey(pa.Name().Text()))
								}
							}
						}
						if n.Kind == ast.KindArrowFunction || n.Kind == ast.KindFunctionExpression || n.Kind == ast.KindFunctionDeclaration || n.Kind == ast.KindBlock {
							return
						}
						n.ForEachChild(func(ch *ast.Node) bool {
							scanAssigned(ch)
							return len(reqProps) == 0
						})
					}
					for _, ts := range f.tailStmts {
						scanAssigned(ts)
					}
					if len(reqProps) == 0 {
						expandoOK = true
					}
				}
			}
			if !expandoOK {
				allowNever := uint32(0)
				if initTID == f.c.tNever && (prev.declTID == f.c.tNever || (d.Initializer() != nil &&
					(d.Initializer().Kind == ast.KindElementAccessExpression || d.Initializer().Kind == ast.KindAsExpression))) {
					allowNever = 1
				}
				f.prog.emit(opCheckSubtype, initTID, prev.declTID, allowNever)
			}
			prev.flowTID = prev.declTID
			if !expandoOK && f.c.arena.kinds[prev.declTID] == tkUnion && initTID != f.c.tAny && initTID != f.c.tNever {
				if nn := f.c.stripNullish(prev.declTID, irMaskNullish); nn != prev.declTID && f.c.arena.isSubtype(initTID, nn, 32) {
					prev.flowTID = nn
					f.prog.emit(opNarrow, prev.slot, nn, 0)
				}
			}
			continue
		}
		var declTID, initTID uint32
		if d.Type() != nil {
			var ok bool
			declTID, ok = f.c.lowerTypeNode(f.c.file, d.Type(), 0)
			if !ok {
				return false
			}
		}
		usedSelf := false
		isEvolvingArr := false
		if d.Initializer() != nil {
			prevPending := f.pendingConst
			prevPendingTID := f.pendingConstTID
			prevUsed := f.pendingConstUsed
			if !isLet && d.Type() == nil {
				f.pendingConst = name
				f.pendingConstTID = invalidIRID
				f.pendingConstUsed = false
				init := ast.SkipParentheses(d.Initializer())
				if init.Kind == ast.KindArrowFunction || init.Kind == ast.KindFunctionExpression {
					if ft, okF := f.c.lowerSignatureType(f.c.file, init, init.Type(), 0); okF {
						f.pendingConstTID = ft
					}
				} else if init.Kind == ast.KindAsExpression && init.AsAsExpression().Type != nil {
					if at, okA := f.c.lowerTypeNode(f.c.file, init.AsAsExpression().Type, 0); okA {
						f.pendingConstTID = at
					}
				} else if init.Kind == ast.KindBinaryExpression && init.AsBinaryExpression().OperatorToken.Kind == ast.KindEqualsToken {
					if lt, okL := f.lowerExpr(init.AsBinaryExpression().Left, 0); okL {
						f.pendingConstTID = lt
					}
				} else if init.Kind == ast.KindNewExpression && ast.IsIdentifier(init.Expression()) && init.Expression().Text() == "Promise" && len(init.TypeArguments()) == 1 {
					if elemT, okE := f.c.lowerTypeNode(f.c.file, init.TypeArguments()[0], 0); okE {
						f.pendingConstTID = f.c.internNominal("Promise", invalidIRID, elemT)
					}
				}
			}
			var ok bool
			if d.Type() != nil {
				initTID, ok = f.lowerExprWithHint(d.Initializer(), declTID, 0)
				if ok && d.Initializer().Kind == ast.KindObjectLiteralExpression && d.Type().Kind == ast.KindTypeReference &&
					ast.IsIdentifier(d.Type().AsTypeReferenceNode().TypeName) && len(d.Type().TypeArguments()) == 2 {
					tn := d.Type().AsTypeReferenceNode().TypeName.Text()
					var keyArg *ast.Node
					if tn == "Record" {
						keyArg = d.Type().TypeArguments()[0]
					} else if tn == "Pick" || tn == "Omit" {
						keyArg = d.Type().TypeArguments()[1]
					}
					if keyArg != nil && f.c.typeNodeRefsActiveTP(keyArg, 0) && f.c.suppressesLine(d) {
						initTID = declTID
					}
				}
			} else {
				initTID, ok = f.lowerExpr(d.Initializer(), 0)
			}
			usedSelf = f.pendingConstUsed
			f.pendingConst = prevPending
			f.pendingConstTID = prevPendingTID
			f.pendingConstUsed = prevUsed
			if !ok {
				return false
			}
			if d.Type() == nil {
				declTID = initTID
				if int(declTID) < len(f.c.arena.kinds) {
					if f.c.arena.kinds[declTID] == tkArray && f.c.arena.dataA[declTID] == f.c.tNever {
						isEvolvingArr = true
					} else if isLet && (declTID == f.c.tUndefined || declTID == f.c.tNull) {
						declTID = f.c.tAny
					} else if isLet && f.c.arena.kinds[declTID] == tkLiteral {
						switch f.c.arena.masks[declTID] {
						case irMaskString:
							declTID = f.c.tString
						case irMaskNumber:
							declTID = f.c.tNumber
						case irMaskBoolean:
							declTID = f.c.tBoolean
						}
					} else if isLet && f.c.arena.kinds[declTID] == tkUnion {
						st, cnt := f.c.arena.dataA[declTID], f.c.arena.dataB[declTID]
						members := make([]uint32, 0, cnt)
						widened := false
						for ui := uint32(0); ui < cnt; ui++ {
							m := f.c.arena.elems[st+ui]
							if int(m) < len(f.c.arena.kinds) && f.c.arena.kinds[m] == tkLiteral {
								switch f.c.arena.masks[m] {
								case irMaskString:
									m = f.c.tString
									widened = true
								case irMaskNumber:
									m = f.c.tNumber
									widened = true
								case irMaskBoolean:
									m = f.c.tBoolean
									widened = true
								}
							}
							members = append(members, m)
						}
						if widened {
							declTID = f.c.addUnion(members...)
						}
					}
				}
			}
		} else {
			if !isLet {
				return false
			}
			if d.Type() == nil {
				declTID = f.c.tAny
				initTID = f.c.tAny
				isEvolvingArr = true
			} else {
				initTID = declTID
			}
		}
		if !f.declareVar(name, declTID, initTID, isLet) {
			return false
		}
		if isEvolvingArr {
			f.vars[name].isEvolving = true
			f.vars[name].evolvingElem = f.c.tNever
		}
		if !isLet && d.Type() == nil && d.Initializer() != nil {
			initExpr := ast.SkipParentheses(d.Initializer())
			if initExpr.Kind == ast.KindArrowFunction || initExpr.Kind == ast.KindFunctionExpression {
				f.vars[name].expandoFn = true
			}
		}
		if !isLet && d.Initializer() != nil && d.Type() == nil && declTID == f.c.tBoolean {
			if f.constBoolConds == nil {
				f.constBoolConds = map[string]*ast.Node{}
			}
			f.constBoolConds[name] = d.Initializer()
		}
		if usedSelf {
			f.prog.emit(opMarkUsed, f.vars[name].slot, 0, 0)
		}
		if d.Type() != nil && int(declTID) < len(f.c.arena.kinds) && f.c.arena.kinds[declTID] != tkUnion {
			f.vars[name].flowTID = declTID
		}
		if d.Initializer() == nil && d.AsVariableDeclaration().ExclamationToken == nil &&
			d.Type() != nil && !f.c.arena.isSubtype(f.c.tUndefined, declTID, 32) {
			f.vars[name].uninit = true
		}
	}
	return true
}

func (f *irFuncCtx) applyPositiveNarrow(cond *ast.Node) {
	for cond != nil && cond.Kind == ast.KindParenthesizedExpression {
		cond = cond.Expression()
	}
	if cond == nil {
		return
	}
	if ast.IsIdentifier(cond) {
		if alias := f.constBoolConds[cond.Text()]; alias != nil {
			f.applyPositiveNarrow(alias)
			return
		}
	}
	if ast.IsPrefixUnaryExpression(cond) && cond.AsPrefixUnaryExpression().Operator == ast.KindExclamationToken {
		f.applyNegatedNarrow(cond.AsPrefixUnaryExpression().Operand)
		return
	}
	if ast.IsElementAccessExpression(cond) && cond.AsElementAccessExpression().QuestionDotToken != nil {
		f.applyPositiveNarrow(cond.AsElementAccessExpression().Expression)
		return
	}
	if ast.IsPropertyAccessExpression(cond) && cond.AsPropertyAccessExpression().QuestionDotToken != nil {
		f.applyPositiveNarrow(cond.AsPropertyAccessExpression().Expression)
	}
	if ast.IsCallExpression(cond) {
		ce := cond.AsCallExpression()
		if ce.QuestionDotToken != nil {
			f.applyPositiveNarrow(ce.Expression)
		} else if ast.IsPropertyAccessExpression(ce.Expression) && ce.Expression.AsPropertyAccessExpression().QuestionDotToken != nil {
			f.applyPositiveNarrow(ce.Expression.AsPropertyAccessExpression().Expression)
		} else if ast.IsElementAccessExpression(ce.Expression) && ce.Expression.AsElementAccessExpression().QuestionDotToken != nil {
			f.applyPositiveNarrow(ce.Expression.AsElementAccessExpression().Expression)
		}
	}
	if ast.IsBinaryExpression(cond) {
		be := cond.AsBinaryExpression()
		if (be.OperatorToken.Kind == ast.KindEqualsEqualsEqualsToken || be.OperatorToken.Kind == ast.KindEqualsEqualsToken) &&
			be.Left.Kind == ast.KindTypeOfExpression && ast.IsStringLiteral(be.Right) {
			if ast.IsElementAccessExpression(be.Left.AsTypeOfExpression().Expression) {
				f.narrowTypeofCmp(be.Left, be.Right, false)
			}
			// Discriminated union narrowing: `typeof obj.prop === 'function'` narrows `obj` to members whose `.prop` can match the typeof tag!
			if ast.IsPropertyAccessExpression(be.Left.AsTypeOfExpression().Expression) {
				tpa := be.Left.AsTypeOfExpression().Expression.AsPropertyAccessExpression()
				if tpa.QuestionDotToken != nil && ast.IsIdentifier(tpa.Expression) && ast.IsIdentifier(tpa.Name()) {
					f.applyPositiveNarrow(tpa.Expression)
					if v := f.vars[tpa.Expression.Text()]; v != nil {
						if curT, okP := f.c.lookupProp(v.flowTID, tpa.Name().Text()); okP {
							k := tpa.Expression.Text() + "." + tpa.Name().Text()
							switch be.Right.Text() {
							case "function":
								if fnT := f.c.keepKindMembers(curT, tkFunction); fnT != f.c.tNever {
									f.setPropNarrow(k, fnT)
								}
							case "string":
								f.setPropNarrow(k, f.c.tString)
							case "number":
								f.setPropNarrow(k, f.c.tNumber)
							case "boolean":
								f.setPropNarrow(k, f.c.tBoolean)
							}
							return
						}
					}
				}
				if ast.IsIdentifier(tpa.Expression) && ast.IsIdentifier(tpa.Name()) {
					if v := f.vars[tpa.Expression.Text()]; v != nil && int(v.flowTID) < len(f.c.arena.kinds) && f.c.arena.kinds[v.flowTID] != tkUnion {
						if curT, okP := f.c.lookupProp(v.flowTID, tpa.Name().Text()); okP && int(curT) < len(f.c.arena.kinds) && f.c.arena.kinds[curT] == tkUnion {
							k := tpa.Expression.Text() + "." + tpa.Name().Text()
							tag := be.Right.Text()
							ust, ucnt := f.c.arena.dataA[curT], f.c.arena.dataB[curT]
							var kept []uint32
							for ui := uint32(0); ui < ucnt; ui++ {
								m := f.c.arena.elems[ust+ui]
								mk := f.c.arena.kinds[m]
								switch tag {
								case "object":
									if mk == tkRecord || mk == tkArray || mk == tkTuple || mk == tkNominal || mk == tkIntersection || m == f.c.tNull || m == f.c.tObject {
										kept = append(kept, m)
									}
								case "string":
									if (mk == tkPrim || mk == tkLiteral) && f.c.arena.masks[m]&irMaskString != 0 {
										kept = append(kept, m)
									}
								case "bigint":
									if (mk == tkPrim || mk == tkLiteral) && f.c.arena.masks[m]&irMaskBigInt != 0 {
										kept = append(kept, m)
									}
								case "number":
									if (mk == tkPrim || mk == tkLiteral) && f.c.arena.masks[m]&irMaskNumber != 0 {
										kept = append(kept, m)
									}
								case "function":
									if mk == tkFunction {
										kept = append(kept, m)
									}
								}
							}
							if len(kept) > 0 && uint32(len(kept)) < ucnt {
								f.setPropNarrow(k, f.c.addUnion(kept...))
								return
							}
						}
					}
					if v := f.vars[tpa.Expression.Text()]; v != nil && int(v.flowTID) < len(f.c.arena.kinds) && f.c.arena.kinds[v.flowTID] == tkUnion {
						tag := be.Right.Text()
						ust, ucnt := f.c.arena.dataA[v.flowTID], f.c.arena.dataB[v.flowTID]
						var kept []uint32
						for ui := uint32(0); ui < ucnt; ui++ {
							m := f.c.arena.elems[ust+ui]
							pt, okP := f.c.lookupProp(m, tpa.Name().Text())
							if !okP {
								continue
							}
							if tag == "function" {
								if pt == f.c.tUndefined || pt == f.c.tNull || pt == f.c.tString || pt == f.c.tNumber || pt == f.c.tBoolean {
									continue
								}
							} else if tag == "string" {
								if pt == f.c.tUndefined || pt == f.c.tNull || pt == f.c.tNumber || pt == f.c.tBoolean {
									continue
								}
							}
							kept = append(kept, m)
						}
						if len(kept) > 0 && uint32(len(kept)) < ucnt {
							narrowed := f.c.addUnion(kept...)
							v.flowTID = narrowed
							f.prog.emit(opNarrow, v.slot, narrowed, 0)
						}
					}
				}
			}
			if key := propAccessKey(be.Left.AsTypeOfExpression().Expression); key != "" {
				if curT, ok := f.peekPropType(be.Left.AsTypeOfExpression().Expression); ok {
					switch be.Right.Text() {
					case "string":
						f.setPropNarrow(key, f.c.tString)
					case "number":
						f.setPropNarrow(key, f.c.tNumber)
					case "boolean":
						f.setPropNarrow(key, f.c.tBoolean)
					case "function":
						if fnT := f.c.keepKindMembers(curT, tkFunction); fnT != f.c.tNever {
							f.setPropNarrow(key, fnT)
						} else {
							f.setPropNarrow(key, f.c.addFuncType([]uint32{f.c.tAny}, 0, f.c.tAny, true))
						}
					case "object":
						f.setPropNarrow(key, f.c.stripNullish(curT, irMaskNullish))
					}
					return
				}
			}
		}
		if be.OperatorToken.Kind == ast.KindExclamationEqualsEqualsToken || be.OperatorToken.Kind == ast.KindExclamationEqualsToken {
			if key := propAccessKey(be.Left); key != "" && (be.Right.Kind == ast.KindNullKeyword || (ast.IsIdentifier(be.Right) && be.Right.Text() == "undefined")) {
				if curT, ok := f.peekPropType(be.Left); ok {
					mask := irMaskNullish
					if be.OperatorToken.Kind == ast.KindExclamationEqualsEqualsToken {
						if be.Right.Kind == ast.KindNullKeyword {
							mask = irMaskNull
						} else {
							mask = irMaskUndefined
						}
					}
					f.setPropNarrow(key, f.c.stripNullish(curT, mask))
					return
				}
			}
		}
		if be.OperatorToken.Kind == ast.KindAmpersandAmpersandToken {
			f.applyPositiveNarrow(be.Left)
			f.applyPositiveNarrow(be.Right)
			return
		}
		if (be.OperatorToken.Kind == ast.KindEqualsEqualsEqualsToken || be.OperatorToken.Kind == ast.KindEqualsEqualsToken) &&
			ast.IsCallExpression(be.Left) && be.Right.Kind == ast.KindFalseKeyword {
			f.narrowTypePredicateCall(be.Left.AsCallExpression(), false)
			return
		}
		if (be.OperatorToken.Kind == ast.KindExclamationEqualsEqualsToken || be.OperatorToken.Kind == ast.KindExclamationEqualsToken) &&
			ast.IsCallExpression(be.Left) && be.Right.Kind == ast.KindTrueKeyword {
			f.narrowTypePredicateCall(be.Left.AsCallExpression(), false)
			return
		}
		if be.OperatorToken.Kind == ast.KindBarBarToken {
			before := f.cloneFlow()
			f.applyPositiveNarrow(be.Left)
			leftFlow := f.cloneFlow()
			f.restoreFlow(before)
			f.applyPositiveNarrow(be.Right)
			rightFlow := f.cloneFlow()
			f.restoreFlow(before)
			for name, v := range f.vars {
				b, okB := before[name]
				l, okL := leftFlow[name]
				r, okR := rightFlow[name]
				if okB && okL && okR && l.flowTID != b.flowTID && r.flowTID != b.flowTID {
					joined := f.c.addUnion(l.flowTID, r.flowTID)
					if joined != v.flowTID {
						v.flowTID = joined
						f.prog.emit(opNarrow, v.slot, joined, 0)
					}
				}
			}
			return
		}
		if be.OperatorToken.Kind == ast.KindInKeyword && (ast.IsStringLiteral(be.Left) || ast.IsIdentifier(be.Left)) {
			var pk uint32
			if ast.IsStringLiteral(be.Left) {
				pk = f.c.internKey(be.Left.Text())
			} else {
				pk = f.c.internKey("sym:" + be.Left.Text())
			}
			if ast.IsIdentifier(be.Right) {
				if v := f.vars[be.Right.Text()]; v != nil {
					if int(v.flowTID) < len(f.c.arena.kinds) && f.c.arena.kinds[v.flowTID] == tkUnion {
						st, cnt := f.c.arena.dataA[v.flowTID], f.c.arena.dataB[v.flowTID]
						var kept []uint32
						for i := uint32(0); i < cnt; i++ {
							m := f.c.arena.elems[st+i]
							if _, _, hasP := f.c.arena.lookupProp(m, pk, 32); hasP {
								kept = append(kept, m)
							} else if ast.IsStringLiteral(be.Left) {
								if _, hasP2 := f.c.lookupProp(m, be.Left.Text()); hasP2 {
									kept = append(kept, m)
								}
							}
						}
						if len(kept) > 0 && uint32(len(kept)) < cnt {
							narrowed := f.c.addUnion(kept...)
							v.flowTID = narrowed
							f.prog.emit(opNarrow, v.slot, narrowed, 0)
							return
						}
					} else if int(v.flowTID) < len(f.c.arena.kinds) && f.c.arena.kinds[v.flowTID] == tkTypeParam {
						if con := f.c.arena.dataB[v.flowTID]; con != invalidIRID && int(con) < len(f.c.arena.kinds) && f.c.arena.kinds[con] == tkUnion {
							st, cnt := f.c.arena.dataA[con], f.c.arena.dataB[con]
							var kept []uint32
							for i := uint32(0); i < cnt; i++ {
								m := f.c.arena.elems[st+i]
								if _, _, hasP := f.c.arena.lookupProp(m, pk, 32); hasP {
									kept = append(kept, m)
								}
							}
							if len(kept) > 0 && uint32(len(kept)) < cnt {
								narrowed := f.c.addIntersection(v.flowTID, f.c.addUnion(kept...))
								v.flowTID = narrowed
								f.prog.emit(opNarrow, v.slot, narrowed, 0)
								return
							}
						}
					} else if int(v.flowTID) < len(f.c.arena.kinds) && f.c.arena.kinds[v.flowTID] == tkIntersection {
						ist, icnt := f.c.arena.dataA[v.flowTID], f.c.arena.dataB[v.flowTID]
						changed := false
						parts := make([]uint32, 0, icnt)
						for ii := uint32(0); ii < icnt; ii++ {
							im := f.c.arena.elems[ist+ii]
							if int(im) < len(f.c.arena.kinds) && f.c.arena.kinds[im] == tkUnion {
								ust, ucnt := f.c.arena.dataA[im], f.c.arena.dataB[im]
								var kept []uint32
								for ui := uint32(0); ui < ucnt; ui++ {
									m := f.c.arena.elems[ust+ui]
									if _, _, hasP := f.c.arena.lookupProp(m, pk, 32); hasP {
										kept = append(kept, m)
									} else if ast.IsStringLiteral(be.Left) {
										if _, hasP2 := f.c.lookupProp(m, be.Left.Text()); hasP2 {
											kept = append(kept, m)
										}
									}
								}
								if len(kept) > 0 && uint32(len(kept)) < ucnt {
									parts = append(parts, f.c.addUnion(kept...))
									changed = true
									continue
								}
							}
							parts = append(parts, im)
						}
						if changed {
							narrowed := f.c.addIntersection(parts...)
							v.flowTID = narrowed
							f.prog.emit(opNarrow, v.slot, narrowed, 0)
							return
						}
					}
					_, _, hasProp := f.c.arena.lookupProp(v.flowTID, pk, 32)
					if !hasProp && ast.IsStringLiteral(be.Left) {
						_, hasProp = f.c.lookupProp(v.flowTID, be.Left.Text())
					}
					if !hasProp {
						propRec := f.c.addRecordKeys([]uint32{pk}, []uint32{f.c.tUnknown}, []uint8{0})
						narrowed := f.c.addIntersection(v.flowTID, propRec)
						v.flowTID = narrowed
						f.prog.emit(opNarrow, v.slot, narrowed, 0)
					}
				}
			} else if key := propAccessKey(be.Right); key != "" {
				if curT, ok := f.peekPropType(be.Right); ok {
					if int(curT) < len(f.c.arena.kinds) && f.c.arena.kinds[curT] == tkUnion {
						st, cnt := f.c.arena.dataA[curT], f.c.arena.dataB[curT]
						var kept []uint32
						for i := uint32(0); i < cnt; i++ {
							m := f.c.arena.elems[st+i]
							if _, _, hasP := f.c.arena.lookupProp(m, pk, 32); hasP {
								kept = append(kept, m)
							} else if ast.IsStringLiteral(be.Left) {
								if _, hasP2 := f.c.lookupProp(m, be.Left.Text()); hasP2 {
									kept = append(kept, m)
								}
							}
						}
						if len(kept) > 0 && uint32(len(kept)) < cnt {
							f.setPropNarrow(key, f.c.addUnion(kept...))
							return
						}
					}
					if _, _, hasProp := f.c.arena.lookupProp(curT, pk, 32); !hasProp {
						propRec := f.c.addRecordKeys([]uint32{pk}, []uint32{f.c.tUnknown}, []uint8{0})
						f.setPropNarrow(key, f.c.addIntersection(curT, propRec))
					}
				}
			}
			return
		}
		if be.OperatorToken.Kind == ast.KindExclamationEqualsEqualsToken || be.OperatorToken.Kind == ast.KindExclamationEqualsToken {
			f.narrowNullishCmp(be.Left, be.Right, be.OperatorToken.Kind == ast.KindExclamationEqualsToken)
			f.narrowNullishCmp(be.Right, be.Left, be.OperatorToken.Kind == ast.KindExclamationEqualsToken)
			if key := propAccessKey(be.Left); key != "" && (be.Right.Kind == ast.KindNullKeyword || (ast.IsIdentifier(be.Right) && be.Right.Text() == "undefined")) {
				if curT, ok := f.peekPropType(be.Left); ok {
					mask := irMaskNullish
					if be.OperatorToken.Kind == ast.KindExclamationEqualsEqualsToken {
						if be.Right.Kind == ast.KindNullKeyword {
							mask = irMaskNull
						} else {
							mask = irMaskUndefined
						}
					}
					f.setPropNarrow(key, f.c.stripNullish(curT, mask))
				}
			} else if be.OperatorToken.Kind == ast.KindExclamationEqualsToken &&
				(be.Right.Kind == ast.KindNullKeyword || (ast.IsIdentifier(be.Right) && be.Right.Text() == "undefined")) &&
				ast.IsPropertyAccessExpression(be.Left) && be.Left.AsPropertyAccessExpression().QuestionDotToken != nil {
				pa := be.Left.AsPropertyAccessExpression()
				if ast.IsIdentifier(pa.Expression) && ast.IsIdentifier(pa.Name()) {
					if v := f.vars[pa.Expression.Text()]; v != nil {
						strippedObj := f.c.stripNullish(v.flowTID, irMaskNullish)
						if strippedObj != v.flowTID && strippedObj != f.c.tNever {
							v.flowTID = strippedObj
							f.prog.emit(opNarrow, v.slot, strippedObj, 0)
						}
						if pt, okP := f.c.lookupProp(v.flowTID, pa.Name().Text()); okP {
							f.setPropNarrow(pa.Expression.Text()+"."+pa.Name().Text(), f.c.stripNullish(pt, irMaskNullish))
						}
					}
				}
			}
		}
		if be.OperatorToken.Kind == ast.KindEqualsEqualsEqualsToken {
			if !(ast.IsIdentifier(be.Right) && be.Right.Text() == "undefined") {
				if ast.IsElementAccessExpression(be.Left) && be.Left.AsElementAccessExpression().QuestionDotToken != nil {
					f.applyPositiveNarrow(be.Left.AsElementAccessExpression().Expression)
				} else if ast.IsPropertyAccessExpression(be.Left) && be.Left.AsPropertyAccessExpression().QuestionDotToken != nil {
					f.applyPositiveNarrow(be.Left.AsPropertyAccessExpression().Expression)
				}
			}
			f.narrowTypeofCmp(be.Left, be.Right, false)
			f.narrowTypeofCmp(be.Right, be.Left, false)
			f.narrowLiteralCmp(be.Left, be.Right)
			f.narrowLiteralCmp(be.Right, be.Left)
			f.narrowDiscriminatedProp(be.Left, be.Right, false)
			f.narrowDiscriminatedProp(be.Right, be.Left, false)
			f.narrowTupleLength(be.Left, be.Right, false)
			f.narrowTupleLength(be.Right, be.Left, false)
		}
		if be.OperatorToken.Kind == ast.KindExclamationEqualsEqualsToken {
			f.narrowLiteralNeq(be.Left, be.Right)
			f.narrowLiteralNeq(be.Right, be.Left)
			f.narrowDiscriminatedProp(be.Left, be.Right, true)
			f.narrowDiscriminatedProp(be.Right, be.Left, true)
			f.narrowTupleLength(be.Left, be.Right, true)
			f.narrowTupleLength(be.Right, be.Left, true)
		}
		if be.OperatorToken.Kind == ast.KindExclamationEqualsEqualsToken {
			f.narrowTypeofCmp(be.Left, be.Right, true)
			f.narrowTypeofCmp(be.Right, be.Left, true)
		}
		if be.OperatorToken.Kind == ast.KindInKeyword && ast.IsStringLiteral(be.Left) {
			pk := f.c.internKey(be.Left.Text())
			if ast.IsIdentifier(be.Right) {
				if v := f.vars[be.Right.Text()]; v != nil && int(v.flowTID) < len(f.c.arena.kinds) {
					unionTID := v.flowTID
					isTP := false
					if f.c.arena.kinds[unionTID] == tkTypeParam && f.c.arena.dataB[unionTID] != invalidIRID &&
						int(f.c.arena.dataB[unionTID]) < len(f.c.arena.kinds) && f.c.arena.kinds[f.c.arena.dataB[unionTID]] == tkUnion {
						unionTID = f.c.arena.dataB[unionTID]
						isTP = true
					}
					if f.c.arena.kinds[unionTID] == tkUnion {
						st, cnt := f.c.arena.dataA[unionTID], f.c.arena.dataB[unionTID]
						var kept []uint32
						changed := false
						for i := uint32(0); i < cnt; i++ {
							m := f.c.arena.elems[st+i]
							if _, pf, hasP := f.c.arena.lookupProp(m, pk, 32); !hasP || pf&flagOptional != 0 {
								if int(m) < len(f.c.arena.kinds) && f.c.arena.kinds[m] == tkIntersection {
									ist, icnt := f.c.arena.dataA[m], f.c.arena.dataB[m]
									var newInter []uint32
									interChanged := false
									interEmpty := false
									for ii := uint32(0); ii < icnt; ii++ {
										im := f.c.arena.elems[ist+ii]
										if int(im) < len(f.c.arena.kinds) && f.c.arena.kinds[im] == tkUnion {
											ust, ucnt := f.c.arena.dataA[im], f.c.arena.dataB[im]
											var uKept []uint32
											for ui := uint32(0); ui < ucnt; ui++ {
												um := f.c.arena.elems[ust+ui]
												if _, upf, uHasP := f.c.arena.lookupProp(um, pk, 32); !uHasP || upf&flagOptional != 0 {
													uKept = append(uKept, um)
												}
											}
											if len(uKept) == 0 {
												interEmpty = true
												break
											}
											if uint32(len(uKept)) < ucnt {
												interChanged = true
												newInter = append(newInter, f.c.addUnion(uKept...))
												continue
											}
										}
										newInter = append(newInter, im)
									}
									if interEmpty {
										changed = true
										continue
									}
									if interChanged {
										changed = true
										kept = append(kept, f.c.addIntersection(newInter...))
										continue
									}
								}
								kept = append(kept, m)
							} else {
								changed = true
							}
						}
						if len(kept) == 0 {
							v.flowTID = f.c.tNever
							f.prog.emit(opNarrow, v.slot, f.c.tNever, 0)
						} else if changed {
							narrowed := f.c.addUnion(kept...)
							if isTP {
								narrowed = f.c.addIntersection(v.flowTID, narrowed)
							}
							v.flowTID = narrowed
							f.prog.emit(opNarrow, v.slot, narrowed, 0)
						}
					}
				}
			} else if key := propAccessKey(be.Right); key != "" {
				if curT, ok := f.peekPropType(be.Right); ok && int(curT) < len(f.c.arena.kinds) {
					if f.c.arena.kinds[curT] == tkUnion {
						st, cnt := f.c.arena.dataA[curT], f.c.arena.dataB[curT]
						var kept []uint32
						for i := uint32(0); i < cnt; i++ {
							m := f.c.arena.elems[st+i]
							if _, pf, hasP := f.c.arena.lookupProp(m, pk, 32); !hasP || pf&flagOptional != 0 {
								kept = append(kept, m)
							}
						}
						if len(kept) == 0 {
							f.setPropNarrow(key, f.c.tNever)
						} else if uint32(len(kept)) < cnt {
							f.setPropNarrow(key, f.c.addUnion(kept...))
						}
					} else if _, pf, hasP := f.c.arena.lookupProp(curT, pk, 32); hasP && pf&flagOptional == 0 {
						f.setPropNarrow(key, f.c.tNever)
					}
				}
			}
		}
		if be.OperatorToken.Kind == ast.KindEqualsToken && ast.IsIdentifier(be.Left) {
			if v := f.vars[be.Left.Text()]; v != nil {
				savedOps := len(f.prog.opKinds)
				rt, ok := f.lowerExprWithHint(be.Right, v.declTID, 0)
				f.prog.opKinds = f.prog.opKinds[:savedOps]
				f.prog.opA = f.prog.opA[:savedOps]
				f.prog.opB = f.prog.opB[:savedOps]
				f.prog.opC = f.prog.opC[:savedOps]
				if ok {
					narrowed := f.c.stripNullish(rt, irMaskNullish|irMaskVoid)
					if narrowed != f.c.tNever {
						v.flowTID = narrowed
						v.uninit = false
						f.prog.emit(opNarrow, v.slot, narrowed, 0)
					}
				}
			}
			return
		}
		if be.OperatorToken.Kind == ast.KindInstanceOfKeyword && ast.IsPropertyAccessExpression(be.Right) && ast.IsIdentifier(be.Left) {
			f.narrowNamespaceInstance(be.Left.Text(), be.Right, false)
		}
		if be.OperatorToken.Kind == ast.KindInstanceOfKeyword && ast.IsIdentifier(be.Right) {
			if ast.IsIdentifier(be.Left) {
				f.narrowInstanceOf(be.Left.Text(), be.Right.Text(), false)
			} else if ast.IsPropertyAccessExpression(be.Left) {
				f.narrowPropInstanceOf(be.Left, be.Right.Text(), false)
			}
		}
	}
	if ast.IsCallExpression(cond) {
		f.narrowTypePredicateCall(cond.AsCallExpression(), false)
	}
	if ast.IsIdentifier(cond) {
		if v := f.vars[cond.Text()]; v != nil {
			narrowed := f.c.stripNullish(v.flowTID, irMaskNullish|irMaskVoid)
			if v.flowTID == f.c.tUnknown {
				narrowed = f.c.addRecordKeys(nil, nil, nil)
			}
			if int(narrowed) < len(f.c.arena.kinds) && f.c.arena.kinds[narrowed] == tkUnion {
				falseLit := f.c.addBoolLiteral(false)
				trueLit := f.c.addBoolLiteral(true)
				st, cnt := f.c.arena.dataA[narrowed], f.c.arena.dataB[narrowed]
				var kept []uint32
				changed := false
				for i := uint32(0); i < cnt; i++ {
					m := f.c.arena.elems[st+i]
					if m == falseLit || (int(m) < len(f.c.arena.kinds) && f.c.arena.kinds[m] == tkLiteral && f.c.arena.masks[m] == irMaskBoolean && f.c.arena.dataA[m] == 0) {
						changed = true
						continue
					}
					if m == f.c.tBoolean || (int(m) < len(f.c.arena.kinds) && f.c.arena.kinds[m] == tkPrim && f.c.arena.masks[m] == irMaskBoolean) {
						kept = append(kept, trueLit)
						changed = true
						continue
					}
					kept = append(kept, m)
				}
				if changed && len(kept) > 0 {
					narrowed = f.c.addUnion(kept...)
				}
			}
			if narrowed != v.flowTID && narrowed != f.c.tNever {
				v.flowTID = narrowed
				f.prog.emit(opNarrow, v.slot, narrowed, 0)
			}
			if v.destructuredUnion != nil {
				dg := v.destructuredUnion
				if discKey := dg.bindings[cond.Text()]; len(discKey) == 2 && discKey[0] == '#' &&
					int(dg.unionTID) < len(f.c.arena.kinds) && f.c.arena.kinds[dg.unionTID] == tkUnion {
					discIdx := uint32(discKey[1] - '0')
					ust, ucnt := f.c.arena.dataA[dg.unionTID], f.c.arena.dataB[dg.unionTID]
					var kept []uint32
					for ui := uint32(0); ui < ucnt; ui++ {
						m := f.c.arena.elems[ust+ui]
						if int(m) < len(f.c.arena.kinds) && f.c.arena.kinds[m] == tkTuple {
							if discIdx < f.c.arena.dataB[m] {
								el := f.c.arena.elems[f.c.arena.dataA[m]+discIdx]
								if el != f.c.tUndefined && el != f.c.tNull && el != f.c.tNever {
									kept = append(kept, m)
								}
							}
						} else {
							kept = append(kept, m)
						}
					}
					if len(kept) > 0 && uint32(len(kept)) < ucnt {
						for sibName, sibKey := range dg.bindings {
							if sibName == cond.Text() || len(sibKey) != 2 || sibKey[0] != '#' {
								continue
							}
							sibIdx := uint32(sibKey[1] - '0')
							if sv := f.vars[sibName]; sv != nil {
								var sibTypes []uint32
								for _, km := range kept {
									if int(km) < len(f.c.arena.kinds) && f.c.arena.kinds[km] == tkTuple {
										if sibIdx < f.c.arena.dataB[km] {
											sibTypes = append(sibTypes, f.c.arena.elems[f.c.arena.dataA[km]+sibIdx])
										} else {
											sibTypes = append(sibTypes, f.c.tUndefined)
										}
									}
								}
								if len(sibTypes) > 0 {
									sn := f.c.addUnion(sibTypes...)
									if sn != sv.flowTID {
										sv.flowTID = sn
										f.prog.emit(opNarrow, sv.slot, sn, 0)
									}
								}
							}
						}
					}
				}
			}
		} else if modT, okM := f.c.moduleVals[cond.Text()]; okM {
			narrowed := f.c.stripNullish(modT, irMaskNullish|irMaskVoid)
			if narrowed != modT && narrowed != f.c.tNever {
				f.setPropNarrow(cond.Text(), narrowed)
			}
		}
	}
	if ast.IsPropertyAccessExpression(cond) && ast.IsIdentifier(cond.Name()) {
		if ast.IsOptionalChain(cond) && ast.IsPropertyAccessExpression(cond.Expression()) {
			f.applyPositiveNarrow(cond.Expression())
			if key := propAccessKey(cond.Expression()); key != "" {
				if recv, ok := f.peekPropType(cond.Expression()); ok {
					if pt, ok := f.c.lookupProp(recv, cond.Name().Text()); ok {
						if narrowed := f.c.stripNullish(pt, irMaskNullish); narrowed != pt && narrowed != f.c.tNever {
							f.setPropNarrow(key+"."+cond.Name().Text(), narrowed)
						}
					}
				}
			}
		}
		if ast.IsIdentifier(cond.Expression()) {
			if cond.AsPropertyAccessExpression().QuestionDotToken != nil {
				if v := f.vars[cond.Expression().Text()]; v != nil {
					narrowed := f.c.stripNullish(v.flowTID, irMaskNullish)
					if narrowed != v.flowTID && narrowed != f.c.tNever {
						v.flowTID = narrowed
						f.prog.emit(opNarrow, v.slot, narrowed, 0)
					}
					if propT, okP := f.c.lookupProp(v.flowTID, cond.Name().Text()); okP {
						pn := f.c.stripNullish(propT, irMaskNullish|irMaskVoid)
						if int(pn) < len(f.c.arena.kinds) && f.c.arena.kinds[pn] == tkUnion {
							st, cnt := f.c.arena.dataA[pn], f.c.arena.dataB[pn]
							var kept []uint32
							changed := false
							for i := uint32(0); i < cnt; i++ {
								m := f.c.arena.elems[st+i]
								if m == f.c.tBoolean || (int(m) < len(f.c.arena.kinds) && f.c.arena.kinds[m] == tkPrim && f.c.arena.masks[m] == irMaskBoolean) {
									kept = append(kept, f.c.addBoolLiteral(true))
									changed = true
								} else if int(m) < len(f.c.arena.kinds) && f.c.arena.kinds[m] == tkLiteral && f.c.arena.masks[m] == irMaskBoolean && f.c.arena.dataA[m] == 0 {
									changed = true
								} else {
									kept = append(kept, m)
								}
							}
							if changed && len(kept) > 0 {
								pn = f.c.addUnion(kept...)
							}
						}
						if pn != f.c.tNever {
							f.setPropNarrow(cond.Expression().Text()+"."+cond.Name().Text(), pn)
						}
					}
				}
			} else {
				origPropT, hadOrigProp := f.peekPropType(cond)
				f.narrowRecordPropTruthy(cond.Expression().Text(), cond.Name().Text())
				if hadOrigProp {
					if key := propAccessKey(cond); key != "" {
						if pn := f.c.stripNullish(origPropT, irMaskNullish|irMaskVoid); pn != origPropT && pn != f.c.tNever {
							f.setPropNarrow(key, pn)
						}
					}
				}
			}
		} else if ast.IsPropertyAccessExpression(cond.Expression()) && cond.Expression().Expression().Kind == ast.KindThisKeyword && ast.IsIdentifier(cond.Expression().Name()) {
			// `if (this.state.matched)` -> narrow discriminated union property `this.state` on `this` where `.matched` is truthy (not literal `false`).
			if thisVar := f.vars["this"]; thisVar != nil {
				outerProp := cond.Expression().Name().Text()
				discProp := cond.Name().Text()
				if outerT, okO := f.c.lookupProp(thisVar.flowTID, outerProp); okO && int(outerT) < len(f.c.arena.kinds) && f.c.arena.kinds[outerT] == tkUnion {
					ust, ucnt := f.c.arena.dataA[outerT], f.c.arena.dataB[outerT]
					var kept []uint32
					for ui := uint32(0); ui < ucnt; ui++ {
						m := f.c.arena.elems[ust+ui]
						if dt, okD := f.c.lookupProp(m, discProp); okD && int(dt) < len(f.c.arena.kinds) &&
							f.c.arena.kinds[dt] == tkLiteral && f.c.arena.masks[dt] == irMaskBoolean && f.c.arena.dataA[dt] == 0 {
							continue
						}
						kept = append(kept, m)
					}
					if len(kept) > 0 && len(kept) < int(ucnt) {
						narrowedProp := f.c.addUnion(kept...)
						pk := f.c.internKey(outerProp)
						propRec := f.c.addRecordKeys([]uint32{pk}, []uint32{narrowedProp}, []uint8{0})
						narrowedThis := f.c.addIntersection(propRec, thisVar.flowTID)
						thisVar.flowTID = narrowedThis
						f.prog.emit(opNarrow, thisVar.slot, narrowedThis, 0)
					}
				}
			}
		}
	}
	if ast.IsElementAccessExpression(cond) {
		ea := cond.AsElementAccessExpression()
		if ast.IsIdentifier(ea.Expression) && ast.IsNumericLiteral(ea.ArgumentExpression) {
			f.narrowTupleElemNonNullish(ea.Expression.Text(), ea.ArgumentExpression.Text())
		}
	}
	if key := propAccessKey(cond); key != "" {
		if curT, ok := f.peekPropType(cond); ok {
			if narrowed := f.c.stripNullish(curT, irMaskNullish); narrowed != curT && narrowed != f.c.tNever {
				f.setPropNarrow(key, narrowed)
			}
		}
	}
}

func (f *irFuncCtx) peekPropType(e *ast.Node) (uint32, bool) {
	for e != nil && e.Kind == ast.KindParenthesizedExpression {
		e = e.Expression()
	}
	if e == nil {
		return 0, false
	}
	if ast.IsIdentifier(e) {
		if v := f.vars[e.Text()]; v != nil {
			return v.flowTID, true
		}
		if t, ok := f.c.moduleVals[e.Text()]; ok {
			return t, true
		}
		if decl := f.c.imported[e.Text()]; decl != nil {
			if t, ok := f.c.resolveDeclValueType(f.c.importFile[e.Text()], decl); ok {
				return t, true
			}
		}
		return 0, false
	}
	if e.Kind == ast.KindThisKeyword && f.thisTID != 0 && f.thisTID != invalidIRID {
		return f.thisTID, true
	}
	if ast.IsPropertyAccessExpression(e) {
		pa := e.AsPropertyAccessExpression()
		if !ast.IsIdentifier(pa.Name()) && pa.Name().Kind != ast.KindPrivateIdentifier {
			return 0, false
		}
		if key := propAccessKey(e); key != "" {
			if nt, ok := f.propNarrows[key]; ok {
				return nt, true
			}
		}
		recv, ok := f.peekPropType(pa.Expression)
		if !ok {
			return 0, false
		}
		if pa.Name().Kind == ast.KindPrivateIdentifier {
			recv = f.resolvePrivateRecv(recv)
		}
		if pa.QuestionDotToken != nil {
			nonnull := f.c.stripNullish(recv, irMaskNullish)
			if nonnull != recv {
				pt, found := f.c.lookupProp(nonnull, pa.Name().Text())
				if !found {
					return 0, false
				}
				return f.c.addUnion(pt, f.c.tUndefined), true
			}
		}
		return f.c.lookupProp(recv, pa.Name().Text())
	}
	if ast.IsElementAccessExpression(e) {
		ea := e.AsElementAccessExpression()
		if ea.QuestionDotToken != nil || ea.ArgumentExpression == nil {
			return 0, false
		}
		if key := propAccessKey(e); key != "" {
			if nt, ok := f.propNarrows[key]; ok {
				return nt, true
			}
		}
		obj, ok := f.peekPropType(ea.Expression)
		if !ok {
			return 0, false
		}
		var idx uint32
		switch ea.ArgumentExpression.Kind {
		case ast.KindNumericLiteral:
			idx = f.c.addNumberLiteral(ea.ArgumentExpression.Text())
		case ast.KindStringLiteral, ast.KindNoSubstitutionTemplateLiteral:
			idx = f.c.addStringLiteral(ea.ArgumentExpression.Text())
		case ast.KindIdentifier:
			if v := f.vars[ea.ArgumentExpression.Text()]; v != nil {
				idx = v.flowTID
			} else {
				return 0, false
			}
		default:
			return 0, false
		}
		el, pf, okI := f.c.checkIndexDist(obj, idx, 0)
		if !okI {
			return 0, false
		}
		if pf&flagOptional != 0 {
			el = f.c.addUnion(el, f.c.tUndefined)
		}
		return el, true
	}
	return 0, false
}

func (f *irFuncCtx) applyNegatedNarrow(cond *ast.Node) {
	for cond != nil && cond.Kind == ast.KindParenthesizedExpression {
		cond = cond.Expression()
	}
	if cond == nil {
		return
	}
	if ast.IsPrefixUnaryExpression(cond) && cond.AsPrefixUnaryExpression().Operator == ast.KindExclamationToken {
		inner := cond.AsPrefixUnaryExpression().Operand
		for inner != nil && inner.Kind == ast.KindParenthesizedExpression {
			inner = inner.Expression()
		}
		if inner == nil {
			return
		}
		if ast.IsCallExpression(inner) {
			f.narrowTypePredicateCall(inner.AsCallExpression(), false)
			if len(inner.Arguments()) == 1 {
				arg := inner.Arguments()[0]
				if ast.IsPropertyAccessExpression(arg) && ast.IsIdentifier(arg.Expression()) && ast.IsIdentifier(arg.Name()) {
					f.narrowRecordPropNonNullish(arg.Expression().Text(), arg.Name().Text())
				}
			}
			return
		}
		f.applyPositiveNarrow(inner)
		return
	}
	if ast.IsIdentifier(cond) {
		if alias := f.constBoolConds[cond.Text()]; alias != nil {
			f.applyNegatedNarrow(alias)
			return
		}
		if v := f.vars[cond.Text()]; v != nil && v.destructuredUnion != nil {
			dg := v.destructuredUnion
			discProp := dg.bindings[cond.Text()]
			if discProp != "" && int(dg.unionTID) < len(f.c.arena.kinds) && f.c.arena.kinds[dg.unionTID] == tkUnion {
				ust, ucnt := f.c.arena.dataA[dg.unionTID], f.c.arena.dataB[dg.unionTID]
				discIdx, isTupleDisc := strconv.Atoi(strings.TrimPrefix(discProp, "#"))
				if !strings.HasPrefix(discProp, "#") {
					isTupleDisc = strconv.ErrSyntax
				}
				var kept []uint32
				for ui := uint32(0); ui < ucnt; ui++ {
					m := f.c.arena.elems[ust+ui]
					var pt uint32
					var okP bool
					if isTupleDisc == nil && int(m) < len(f.c.arena.kinds) && f.c.arena.kinds[m] == tkTuple && discIdx >= 0 && uint32(discIdx) < f.c.arena.dataB[m] {
						pt, okP = f.c.arena.elems[f.c.arena.dataA[m]+uint32(discIdx)], true
					} else {
						pt, okP = f.c.lookupProp(m, discProp)
					}
					if okP && int(pt) < len(f.c.arena.kinds) {
						pk := f.c.arena.kinds[pt]
						if (pk == tkLiteral && f.c.arena.masks[pt] == irMaskBoolean && f.c.arena.dataA[pt] == 1) ||
							(isTupleDisc == nil && (pk == tkNominal || pk == tkRecord || pk == tkArray || pk == tkTuple || pk == tkFunction || pt == f.c.tObject)) {
							continue
						}
					}
					kept = append(kept, m)
				}
				if len(kept) > 0 && len(kept) < int(ucnt) {
					narrowedUnion := f.c.addUnion(kept...)
					for sibVar, sibProp := range dg.bindings {
						if sv := f.vars[sibVar]; sv != nil {
							var spt uint32
							var okS bool
							if strings.HasPrefix(sibProp, "#") {
								numStr := strings.TrimPrefix(sibProp, "#")
								if sidx, err := strconv.Atoi(numStr); err == nil && sidx >= 0 {
									spt, _, okS = f.c.checkIndexDist(narrowedUnion, f.c.addNumberLiteral(numStr), 0)
								}
							} else {
								spt, okS = f.c.lookupProp(narrowedUnion, sibProp)
							}
							if okS && spt != sv.flowTID {
								sv.flowTID = spt
								f.prog.emit(opNarrow, sv.slot, spt, 0)
							}
						}
					}
				}
			}
		}
		return
	}
	if ast.IsPropertyAccessExpression(cond) && ast.IsIdentifier(cond.Expression()) && ast.IsIdentifier(cond.Name()) {
		if v := f.vars[cond.Expression().Text()]; v != nil && int(v.flowTID) < len(f.c.arena.kinds) && f.c.arena.kinds[v.flowTID] == tkUnion {
			propName := cond.Name().Text()
			kid := f.c.internKey(propName)
			ust, ucnt := f.c.arena.dataA[v.flowTID], f.c.arena.dataB[v.flowTID]
			var kept []uint32
			for ui := uint32(0); ui < ucnt; ui++ {
				m := f.c.arena.elems[ust+ui]
				if pt, pf, okP := f.c.arena.lookupProp(m, kid, 8); okP && pf&flagOptional == 0 && int(pt) < len(f.c.arena.kinds) {
					pk := f.c.arena.kinds[pt]
					if pk == tkArray || pk == tkTuple || (pk == tkRecord && f.c.arena.dataB[pt] > 0) || pk == tkFunction || pk == tkNominal || pt == f.c.tObject ||
						(pk == tkLiteral && f.c.arena.masks[pt] == irMaskBoolean && f.c.arena.dataA[pt] == 1) {
						continue
					}
				}
				kept = append(kept, m)
			}
			if len(kept) > 0 && len(kept) < int(ucnt) {
				narrowed := f.c.addUnion(kept...)
				v.flowTID = narrowed
				f.prog.emit(opNarrow, v.slot, narrowed, 0)
			}
		}
		return
	}
	if ast.IsCallExpression(cond) {
		ce := cond.AsCallExpression()
		if ast.IsPropertyAccessExpression(ce.Expression) && len(ce.Arguments.Nodes) >= 1 {
			pa := ce.Expression.AsPropertyAccessExpression()
			if ast.IsIdentifier(pa.Expression) && pa.Expression.Text() == "Array" && ast.IsIdentifier(pa.Name()) && pa.Name().Text() == "isArray" {
				if arg := ce.Arguments.Nodes[0]; ast.IsIdentifier(arg) {
					if v := f.vars[arg.Text()]; v != nil {
						narrowed := f.c.stripArrayMembers(v.flowTID)
						if narrowed == v.flowTID && int(v.flowTID) < len(f.c.arena.kinds) && f.c.arena.kinds[v.flowTID] == tkTypeParam {
							if con := f.c.arena.dataB[v.flowTID]; con != invalidIRID {
								if stripped := f.c.stripArrayMembers(con); stripped != con && stripped != f.c.tNever {
									narrowed = f.c.addIntersection(v.flowTID, stripped)
								}
							}
						}
						if narrowed != v.flowTID && narrowed != f.c.tNever {
							v.flowTID = narrowed
							f.prog.emit(opNarrow, v.slot, narrowed, 0)
						}
					}
				} else if key := optionalPropKey(arg); key != "" {
					if curT, ok := f.peekPropType(arg); ok {
						narrowed := f.c.stripArrayMembers(curT)
						if narrowed != curT && narrowed != f.c.tNever {
							f.setPropNarrow(key, narrowed)
						}
					}
				}
				return
			}
		}
		f.narrowTypePredicateCallNegated(ce)
	}
	if ast.IsBinaryExpression(cond) {
		be := cond.AsBinaryExpression()
		if (be.OperatorToken.Kind == ast.KindEqualsEqualsEqualsToken || be.OperatorToken.Kind == ast.KindEqualsEqualsToken) &&
			ast.IsCallExpression(be.Left) && be.Right.Kind == ast.KindFalseKeyword {
			f.narrowTypePredicateCall(be.Left.AsCallExpression(), false)
			return
		}
		if (be.OperatorToken.Kind == ast.KindExclamationEqualsEqualsToken || be.OperatorToken.Kind == ast.KindExclamationEqualsToken) &&
			ast.IsCallExpression(be.Left) && be.Right.Kind == ast.KindTrueKeyword {
			f.narrowTypePredicateCall(be.Left.AsCallExpression(), false)
			return
		}
		if be.OperatorToken.Kind == ast.KindBarBarToken {
			f.applyNegatedNarrow(be.Left)
			f.applyNegatedNarrow(be.Right)
			f.applyNegatedNarrow(be.Left)
			return
		}
		if be.OperatorToken.Kind == ast.KindAmpersandAmpersandToken {
			before := f.cloneFlow()
			beforeProp := make(map[string]uint32, len(f.propNarrows))
			for k, v := range f.propNarrows {
				beforeProp[k] = v
			}
			f.applyNegatedNarrow(be.Left)
			leftFlow := f.cloneFlow()
			leftProp := make(map[string]uint32, len(f.propNarrows))
			for k, v := range f.propNarrows {
				leftProp[k] = v
			}
			f.restoreFlow(before)
			f.propNarrows = make(map[string]uint32, len(beforeProp))
			for k, v := range beforeProp {
				f.propNarrows[k] = v
			}
			f.applyNegatedNarrow(be.Right)
			rightFlow := f.cloneFlow()
			rightProp := make(map[string]uint32, len(f.propNarrows))
			for k, v := range f.propNarrows {
				rightProp[k] = v
			}
			f.restoreFlow(before)
			f.propNarrows = beforeProp
			for name, v := range f.vars {
				b, okB := before[name]
				l, okL := leftFlow[name]
				r, okR := rightFlow[name]
				if okB && okL && okR && l.flowTID != b.flowTID && r.flowTID != b.flowTID {
					// Only apply De Morgan union narrowing when the original type was a union/unknown/any
					// (avoid turning a mutable tuple into a union of tuples on `!t[1] && !t[2]`).
					bk := f.c.arena.kinds[b.flowTID]
					if bk != tkUnion && bk != tkUnknown && bk != tkAny {
						continue
					}
					joined := f.c.addUnion(l.flowTID, r.flowTID)
					if joined != v.flowTID {
						v.flowTID = joined
						f.prog.emit(opNarrow, v.slot, joined, 0)
					}
				}
			}
			for k, lT := range leftProp {
				if rT, okR := rightProp[k]; okR {
					bT, hadB := beforeProp[k]
					if !hadB || (lT != bT && rT != bT) {
						f.setPropNarrow(k, f.c.addUnion(lT, rT))
					}
				}
			}
			return
		}
		if be.OperatorToken.Kind == ast.KindEqualsEqualsEqualsToken || be.OperatorToken.Kind == ast.KindEqualsEqualsToken {
			f.narrowNullishCmp(be.Left, be.Right, be.OperatorToken.Kind == ast.KindEqualsEqualsToken)
			f.narrowNullishCmp(be.Right, be.Left, be.OperatorToken.Kind == ast.KindEqualsEqualsToken)
			if key := propAccessKey(be.Left); key != "" && (be.Right.Kind == ast.KindNullKeyword || (ast.IsIdentifier(be.Right) && be.Right.Text() == "undefined")) {
				if curT, ok := f.peekPropType(be.Left); ok {
					mask := irMaskNullish
					if be.OperatorToken.Kind == ast.KindEqualsEqualsEqualsToken {
						if be.Right.Kind == ast.KindNullKeyword {
							mask = irMaskNull
						} else {
							mask = irMaskUndefined
						}
					}
					f.setPropNarrow(key, f.c.stripNullish(curT, mask))
				}
			} else if be.OperatorToken.Kind == ast.KindEqualsEqualsToken &&
				(be.Right.Kind == ast.KindNullKeyword || (ast.IsIdentifier(be.Right) && be.Right.Text() == "undefined")) &&
				ast.IsPropertyAccessExpression(be.Left) && be.Left.AsPropertyAccessExpression().QuestionDotToken != nil {
				pa := be.Left.AsPropertyAccessExpression()
				if ast.IsIdentifier(pa.Expression) && ast.IsIdentifier(pa.Name()) {
					if v := f.vars[pa.Expression.Text()]; v != nil {
						strippedObj := f.c.stripNullish(v.flowTID, irMaskNullish)
						if strippedObj != v.flowTID && strippedObj != f.c.tNever {
							v.flowTID = strippedObj
							f.prog.emit(opNarrow, v.slot, strippedObj, 0)
						}
						if pt, okP := f.c.lookupProp(v.flowTID, pa.Name().Text()); okP {
							f.setPropNarrow(pa.Expression.Text()+"."+pa.Name().Text(), f.c.stripNullish(pt, irMaskNullish))
						}
					}
				}
			}
		}
		if be.OperatorToken.Kind == ast.KindEqualsEqualsEqualsToken || be.OperatorToken.Kind == ast.KindEqualsEqualsToken {
			f.narrowTypeofCmp(be.Left, be.Right, true)
			f.narrowTypeofCmp(be.Right, be.Left, true)
			if be.OperatorToken.Kind == ast.KindEqualsEqualsEqualsToken {
				f.narrowLiteralNeq(be.Left, be.Right)
				f.narrowLiteralNeq(be.Right, be.Left)
				f.narrowDiscriminatedProp(be.Left, be.Right, true)
				f.narrowDiscriminatedProp(be.Right, be.Left, true)
				f.narrowTupleLength(be.Left, be.Right, true)
				f.narrowTupleLength(be.Right, be.Left, true)
			}
		}
		if be.OperatorToken.Kind == ast.KindExclamationEqualsEqualsToken || be.OperatorToken.Kind == ast.KindExclamationEqualsToken {
			if ast.IsPropertyAccessExpression(be.Left) && be.Left.AsPropertyAccessExpression().QuestionDotToken != nil &&
				!(ast.IsIdentifier(be.Right) && be.Right.Text() == "undefined") {
				f.applyPositiveNarrow(be.Left.AsPropertyAccessExpression().Expression)
			}
			f.narrowTypeofCmp(be.Left, be.Right, false)
			f.narrowTypeofCmp(be.Right, be.Left, false)
			if be.OperatorToken.Kind == ast.KindExclamationEqualsEqualsToken {
				f.narrowLiteralCmp(be.Left, be.Right)
				f.narrowLiteralCmp(be.Right, be.Left)
				f.narrowDiscriminatedProp(be.Left, be.Right, false)
				f.narrowDiscriminatedProp(be.Right, be.Left, false)
			}
		}
		if be.OperatorToken.Kind == ast.KindInKeyword && ast.IsStringLiteral(be.Left) {
			pk := f.c.internKey(be.Left.Text())
			if ast.IsIdentifier(be.Right) {
				if v := f.vars[be.Right.Text()]; v != nil && int(v.flowTID) < len(f.c.arena.kinds) {
					unionTID := v.flowTID
					isTP := false
					if f.c.arena.kinds[unionTID] == tkTypeParam && f.c.arena.dataB[unionTID] != invalidIRID &&
						int(f.c.arena.dataB[unionTID]) < len(f.c.arena.kinds) && f.c.arena.kinds[f.c.arena.dataB[unionTID]] == tkUnion {
						unionTID = f.c.arena.dataB[unionTID]
						isTP = true
					}
					if f.c.arena.kinds[unionTID] == tkUnion {
						st, cnt := f.c.arena.dataA[unionTID], f.c.arena.dataB[unionTID]
						var kept []uint32
						changed := false
						for i := uint32(0); i < cnt; i++ {
							m := f.c.arena.elems[st+i]
							if _, pf, hasP := f.c.arena.lookupProp(m, pk, 32); !hasP || pf&flagOptional != 0 {
								if int(m) < len(f.c.arena.kinds) && f.c.arena.kinds[m] == tkIntersection {
									ist, icnt := f.c.arena.dataA[m], f.c.arena.dataB[m]
									var newInter []uint32
									interChanged := false
									interEmpty := false
									for ii := uint32(0); ii < icnt; ii++ {
										im := f.c.arena.elems[ist+ii]
										if int(im) < len(f.c.arena.kinds) && f.c.arena.kinds[im] == tkUnion {
											ust, ucnt := f.c.arena.dataA[im], f.c.arena.dataB[im]
											var uKept []uint32
											for ui := uint32(0); ui < ucnt; ui++ {
												um := f.c.arena.elems[ust+ui]
												if _, upf, uHasP := f.c.arena.lookupProp(um, pk, 32); !uHasP || upf&flagOptional != 0 {
													uKept = append(uKept, um)
												}
											}
											if len(uKept) == 0 {
												interEmpty = true
												break
											}
											if uint32(len(uKept)) < ucnt {
												interChanged = true
												newInter = append(newInter, f.c.addUnion(uKept...))
												continue
											}
										}
										newInter = append(newInter, im)
									}
									if interEmpty {
										changed = true
										continue
									}
									if interChanged {
										changed = true
										kept = append(kept, f.c.addIntersection(newInter...))
										continue
									}
								}
								kept = append(kept, m)
							} else {
								changed = true
							}
						}
						if len(kept) == 0 {
							v.flowTID = f.c.tNever
							f.prog.emit(opNarrow, v.slot, f.c.tNever, 0)
						} else if changed {
							narrowed := f.c.addUnion(kept...)
							if isTP {
								narrowed = f.c.addIntersection(v.flowTID, narrowed)
							}
							v.flowTID = narrowed
							f.prog.emit(opNarrow, v.slot, narrowed, 0)
						}
					}
				}
			} else if key := propAccessKey(be.Right); key != "" {
				if curT, ok := f.peekPropType(be.Right); ok && int(curT) < len(f.c.arena.kinds) {
					if f.c.arena.kinds[curT] == tkUnion {
						st, cnt := f.c.arena.dataA[curT], f.c.arena.dataB[curT]
						var kept []uint32
						for i := uint32(0); i < cnt; i++ {
							m := f.c.arena.elems[st+i]
							if _, pf, hasP := f.c.arena.lookupProp(m, pk, 32); !hasP || pf&flagOptional != 0 {
								kept = append(kept, m)
							}
						}
						if len(kept) == 0 {
							f.setPropNarrow(key, f.c.tNever)
						} else if uint32(len(kept)) < cnt {
							f.setPropNarrow(key, f.c.addUnion(kept...))
						}
					} else if _, pf, hasP := f.c.arena.lookupProp(curT, pk, 32); hasP && pf&flagOptional == 0 {
						f.setPropNarrow(key, f.c.tNever)
					}
				}
			}
		}
		if be.OperatorToken.Kind == ast.KindInstanceOfKeyword && ast.IsPropertyAccessExpression(be.Right) && ast.IsIdentifier(be.Left) {
			f.narrowNamespaceInstance(be.Left.Text(), be.Right, true)
		}
		if be.OperatorToken.Kind == ast.KindInstanceOfKeyword && ast.IsIdentifier(be.Right) {
			if ast.IsIdentifier(be.Left) {
				f.narrowInstanceOf(be.Left.Text(), be.Right.Text(), true)
			} else if ast.IsPropertyAccessExpression(be.Left) {
				f.narrowPropInstanceOf(be.Left, be.Right.Text(), true)
			}
		}
	}
}

func (f *irFuncCtx) narrowNullishCmp(expr, other *ast.Node, loose bool) {
	mask := uint64(0)
	if ast.IsIdentifier(other) && other.Text() == "undefined" {
		mask = irMaskUndefined | irMaskVoid
	} else if other.Kind == ast.KindNullKeyword {
		mask = irMaskNull
	} else {
		return
	}
	if loose {
		mask = irMaskNullish | irMaskVoid
	}
	if ast.IsIdentifier(expr) {
		if v := f.vars[expr.Text()]; v != nil {
			narrowed := f.c.stripNullish(v.flowTID, mask)
			if narrowed == v.flowTID && int(v.flowTID) < len(f.c.arena.kinds) && f.c.arena.kinds[v.flowTID] == tkTypeParam {
				if mask == (irMaskUndefined | irMaskVoid) {
					emptyObj := f.c.addRecord(nil, nil, nil)
					narrowed = f.c.addIntersection(v.flowTID, f.c.addUnion(emptyObj, f.c.tNull))
				}
			}
			if narrowed != v.flowTID && narrowed != f.c.tNever {
				v.flowTID = narrowed
				f.prog.emit(opNarrow, v.slot, narrowed, 0)
			}
			if v.destructuredUnion != nil {
				dg := v.destructuredUnion
				if discKey := dg.bindings[expr.Text()]; len(discKey) == 2 && discKey[0] == '#' &&
					int(dg.unionTID) < len(f.c.arena.kinds) && f.c.arena.kinds[dg.unionTID] == tkUnion {
					discIdx := uint32(discKey[1] - '0')
					ust, ucnt := f.c.arena.dataA[dg.unionTID], f.c.arena.dataB[dg.unionTID]
					var kept []uint32
					for ui := uint32(0); ui < ucnt; ui++ {
						m := f.c.arena.elems[ust+ui]
						if int(m) < len(f.c.arena.kinds) && f.c.arena.kinds[m] == tkTuple {
							if discIdx < f.c.arena.dataB[m] {
								el := f.c.arena.elems[f.c.arena.dataA[m]+discIdx]
								if el != f.c.tUndefined && el != f.c.tNull && el != f.c.tNever {
									kept = append(kept, m)
								}
							}
						} else {
							kept = append(kept, m)
						}
					}
					if len(kept) > 0 && uint32(len(kept)) < ucnt {
						for sibName, sibKey := range dg.bindings {
							if sibName == expr.Text() || len(sibKey) != 2 || sibKey[0] != '#' {
								continue
							}
							sibIdx := uint32(sibKey[1] - '0')
							if sv := f.vars[sibName]; sv != nil {
								var sibTypes []uint32
								for _, km := range kept {
									if int(km) < len(f.c.arena.kinds) && f.c.arena.kinds[km] == tkTuple {
										if sibIdx < f.c.arena.dataB[km] {
											sibTypes = append(sibTypes, f.c.arena.elems[f.c.arena.dataA[km]+sibIdx])
										} else {
											sibTypes = append(sibTypes, f.c.tUndefined)
										}
									}
								}
								if len(sibTypes) > 0 {
									sn := f.c.addUnion(sibTypes...)
									if sn != sv.flowTID {
										sv.flowTID = sn
										f.prog.emit(opNarrow, sv.slot, sn, 0)
									}
								}
							}
						}
					}
				}
			}
		} else if modT, okM := f.c.moduleVals[expr.Text()]; okM {
			narrowed := f.c.stripNullish(modT, mask)
			if narrowed != modT && narrowed != f.c.tNever {
				f.setPropNarrow(expr.Text(), narrowed)
			}
		}
	} else if ast.IsPropertyAccessExpression(expr) && ast.IsIdentifier(expr.Expression()) && ast.IsIdentifier(expr.Name()) {
		if expr.AsPropertyAccessExpression().QuestionDotToken != nil {
			if v := f.vars[expr.Expression().Text()]; v != nil {
				narrowed := f.c.stripNullish(v.flowTID, irMaskNullish)
				if narrowed != v.flowTID && narrowed != f.c.tNever {
					v.flowTID = narrowed
					f.prog.emit(opNarrow, v.slot, narrowed, 0)
				}
			}
		} else {
			f.narrowRecordPropNonNullish(expr.Expression().Text(), expr.Name().Text())
		}
	}
}

func (f *irFuncCtx) narrowDiscriminatedProp(paNode, lit *ast.Node, negated bool) {
	if !ast.IsPropertyAccessExpression(paNode) || !ast.IsIdentifier(paNode.Name()) {
		return
	}
	var v *irVar
	tupleIdx := -1
	if ast.IsIdentifier(paNode.Expression()) {
		v = f.vars[paNode.Expression().Text()]
	} else if ast.IsElementAccessExpression(paNode.Expression()) {
		ea := paNode.Expression().AsElementAccessExpression()
		if ast.IsIdentifier(ea.Expression) && ea.ArgumentExpression != nil && ea.ArgumentExpression.Kind == ast.KindNumericLiteral {
			if idx, err := strconv.Atoi(ea.ArgumentExpression.Text()); err == nil && idx >= 0 {
				v = f.vars[ea.Expression.Text()]
				tupleIdx = idx
			}
		}
	}
	if v == nil || int(v.flowTID) >= len(f.c.arena.kinds) {
		return
	}
	origFlow := v.flowTID
	if tupleIdx >= 0 {
		if f.c.arena.kinds[origFlow] != tkTuple || uint32(tupleIdx) >= f.c.arena.dataB[origFlow] {
			return
		}
		origFlow = f.c.arena.elems[f.c.arena.dataA[origFlow]+uint32(tupleIdx)]
		if int(origFlow) >= len(f.c.arena.kinds) {
			return
		}
	}
	unionTID := origFlow
	var interMembers []uint32
	interIdx := -1
	if f.c.arena.kinds[origFlow] == tkIntersection {
		ist, icnt := f.c.arena.dataA[origFlow], f.c.arena.dataB[origFlow]
		for ii := uint32(0); ii < icnt; ii++ {
			em := f.c.arena.elems[ist+ii]
			if int(em) < len(f.c.arena.kinds) && f.c.arena.kinds[em] == tkUnion {
				unionTID = em
				interIdx = int(ii)
				interMembers = make([]uint32, icnt)
				copy(interMembers, f.c.arena.elems[ist:ist+icnt])
				break
			}
		}
	}
	if int(unionTID) >= len(f.c.arena.kinds) || (f.c.arena.kinds[unionTID] != tkUnion && !(negated && f.c.arena.kinds[unionTID] == tkRecord)) {
		return
	}
	var litTID uint32
	switch lit.Kind {
	case ast.KindStringLiteral, ast.KindNoSubstitutionTemplateLiteral:
		litTID = f.c.addStringLiteral(lit.Text())
	case ast.KindNumericLiteral:
		litTID = f.c.addNumberLiteral(lit.Text())
	case ast.KindTrueKeyword:
		litTID = f.c.addBoolLiteral(true)
	case ast.KindFalseKeyword:
		litTID = f.c.addBoolLiteral(false)
	case ast.KindNullKeyword:
		litTID = f.c.tNull
	case ast.KindPropertyAccessExpression:
		if lt, okL := f.lowerExpr(lit, 0); okL && int(lt) < len(f.c.arena.kinds) {
			if f.c.arena.kinds[lt] == tkLiteral {
				litTID = lt
			} else if f.c.arena.kinds[lt] == tkNominal && f.c.arena.flags[lt]&flagAlias != 0 && f.c.arena.dataB[lt] != invalidIRID &&
				int(f.c.arena.dataB[lt]) < len(f.c.arena.kinds) && f.c.arena.kinds[f.c.arena.dataB[lt]] == tkLiteral {
				litTID = f.c.arena.dataB[lt]
			} else {
				return
			}
		} else {
			return
		}
	case ast.KindIdentifier:
		if lit.Text() == "undefined" {
			litTID = f.c.tUndefined
		} else {
			return
		}
	default:
		return
	}
	propName := paNode.Name().Text()
	var flatMembers []uint32
	var flattenU func(uint32, int)
	flattenU = func(tid uint32, d int) {
		if d > 6 || int(tid) >= len(f.c.arena.kinds) {
			return
		}
		if f.c.arena.kinds[tid] == tkNominal && f.c.arena.flags[tid]&flagAlias != 0 && f.c.arena.dataB[tid] != invalidIRID {
			flattenU(f.c.arena.dataB[tid], d+1)
			return
		}
		if f.c.arena.kinds[tid] == tkUnion {
			ust, ucnt := f.c.arena.dataA[tid], f.c.arena.dataB[tid]
			for ui := uint32(0); ui < ucnt; ui++ {
				flattenU(f.c.arena.elems[ust+ui], d+1)
			}
			return
		}
		flatMembers = append(flatMembers, tid)
	}
	flattenU(unionTID, 0)
	var kept []uint32
	for _, m := range flatMembers {
		pt, ok := f.c.lookupProp(m, propName)
		if !ok {
			if negated {
				kept = append(kept, m)
			}
			continue
		}
		overlaps := f.c.arena.checkBinaryOp(bopEq, pt, litTID, 32)
		if negated {
			// Exclude member only if its property type is strictly equal to litTID.
			exactMatch := pt != f.c.tAny && f.c.arena.isSubtype(pt, litTID, 32) && f.c.arena.isSubtype(litTID, pt, 32)
			if !exactMatch {
				kept = append(kept, m)
			}
		} else if overlaps {
			kept = append(kept, m)
		}
	}
	if len(kept) == 0 && negated {
		if tupleIdx >= 0 {
			st, cnt := f.c.arena.dataA[v.flowTID], f.c.arena.dataB[v.flowTID]
			newElems := make([]uint32, cnt)
			copy(newElems, f.c.arena.elems[st:st+cnt])
			newElems[tupleIdx] = f.c.tNever
			newSt := uint32(len(f.c.arena.elems))
			f.c.arena.elems = append(f.c.arena.elems, newElems...)
			narrowed := f.c.arena.addNode(tkTuple, f.c.arena.flags[v.flowTID], f.c.arena.masks[v.flowTID], newSt, cnt)
			v.flowTID = narrowed
			f.prog.emit(opNarrow, v.slot, narrowed, 0)
			return
		}
		v.flowTID = f.c.tNever
		f.prog.emit(opNarrow, v.slot, f.c.tNever, 0)
		return
	}
	if len(kept) > 0 {
		narrowed := f.c.addUnion(kept...)
		if interIdx >= 0 {
			interMembers[interIdx] = narrowed
			narrowed = f.c.addIntersection(interMembers...)
		}
		if tupleIdx >= 0 {
			if narrowed != origFlow {
				st, cnt := f.c.arena.dataA[v.flowTID], f.c.arena.dataB[v.flowTID]
				newElems := make([]uint32, cnt)
				copy(newElems, f.c.arena.elems[st:st+cnt])
				newElems[tupleIdx] = narrowed
				newSt := uint32(len(f.c.arena.elems))
				f.c.arena.elems = append(f.c.arena.elems, newElems...)
				nt := f.c.arena.addNode(tkTuple, f.c.arena.flags[v.flowTID], f.c.arena.masks[v.flowTID], newSt, cnt)
				v.flowTID = nt
				f.prog.emit(opNarrow, v.slot, nt, 0)
			}
			return
		}
		if narrowed != v.flowTID {
			v.flowTID = narrowed
			f.prog.emit(opNarrow, v.slot, narrowed, 0)
		}
	}
}

func (f *irFuncCtx) narrowLiteralNeq(ident, lit *ast.Node) {
	var litTID uint32
	switch lit.Kind {
	case ast.KindStringLiteral, ast.KindNoSubstitutionTemplateLiteral:
		litTID = f.c.addStringLiteral(lit.Text())
	case ast.KindNumericLiteral:
		litTID = f.c.addNumberLiteral(lit.Text())
	case ast.KindTrueKeyword:
		litTID = f.c.addBoolLiteral(true)
	case ast.KindFalseKeyword:
		litTID = f.c.addBoolLiteral(false)
	case ast.KindIdentifier:
		nm := lit.Text()
		if v := f.vars[nm]; v != nil && !v.mutable {
			if v.flowTID == f.c.tSymbol || (int(v.flowTID) < len(f.c.arena.kinds) && f.c.arena.kinds[v.flowTID] == tkLiteral) {
				litTID = v.flowTID
			} else {
				return
			}
		} else if mt, okM := f.c.moduleVals[nm]; okM && !f.c.moduleMutable[nm] {
			if mt == f.c.tSymbol || (int(mt) < len(f.c.arena.kinds) && f.c.arena.kinds[mt] == tkLiteral) {
				litTID = mt
			} else {
				return
			}
		} else if decl := f.c.imported[nm]; decl != nil && !f.c.importTypeOnly[nm] && ast.IsVariableDeclaration(decl) && decl.Parent != nil && decl.Parent.Flags&ast.NodeFlagsConst != 0 {
			if it, okI := f.c.resolveDeclValueType(f.c.importFile[nm], decl); okI && (it == f.c.tSymbol || (int(it) < len(f.c.arena.kinds) && f.c.arena.kinds[it] == tkLiteral)) {
				litTID = it
			} else {
				return
			}
		} else {
			return
		}
	default:
		return
	}
	sameLit := func(a, b uint32) bool {
		if a == b {
			return true
		}
		return int(a) < len(f.c.arena.kinds) && int(b) < len(f.c.arena.kinds) &&
			f.c.arena.kinds[a] == tkLiteral && f.c.arena.kinds[b] == tkLiteral &&
			f.c.arena.masks[a] == f.c.arena.masks[b] &&
			f.c.arena.dataA[a] == f.c.arena.dataA[b] && f.c.arena.dataB[a] == f.c.arena.dataB[b]
	}
	if ast.IsElementAccessExpression(ident) {
		ea := ident.AsElementAccessExpression()
		if ast.IsIdentifier(ea.Expression) && ea.ArgumentExpression != nil && ea.ArgumentExpression.Kind == ast.KindNumericLiteral {
			if idx, err := strconv.Atoi(ea.ArgumentExpression.Text()); err == nil && idx >= 0 {
				if ov := f.vars[ea.Expression.Text()]; ov != nil && int(ov.flowTID) < len(f.c.arena.kinds) && f.c.arena.kinds[ov.flowTID] == tkTuple {
					st, cnt := f.c.arena.dataA[ov.flowTID], f.c.arena.dataB[ov.flowTID]
					if uint32(idx) < cnt {
						elT := f.c.arena.elems[st+uint32(idx)]
						if int(elT) < len(f.c.arena.kinds) && f.c.arena.kinds[elT] == tkUnion {
							ust, ucnt := f.c.arena.dataA[elT], f.c.arena.dataB[elT]
							var kept []uint32
							removed := false
							for ui := uint32(0); ui < ucnt; ui++ {
								um := f.c.arena.elems[ust+ui]
								if sameLit(um, litTID) {
									removed = true
									continue
								}
								kept = append(kept, um)
							}
							if removed && len(kept) > 0 {
								newElems := make([]uint32, cnt)
								for i := uint32(0); i < cnt; i++ {
									newElems[i] = f.c.arena.elems[st+i]
								}
								newElems[idx] = f.c.addUnion(kept...)
								newSt := uint32(len(f.c.arena.elems))
								f.c.arena.elems = append(f.c.arena.elems, newElems...)
								narrowed := f.c.arena.addNode(tkTuple, f.c.arena.flags[ov.flowTID], f.c.arena.masks[ov.flowTID], newSt, cnt)
								ov.flowTID = narrowed
								f.prog.emit(opNarrow, ov.slot, narrowed, 0)
							}
						}
					}
				}
			}
		}
		return
	}
	if !ast.IsIdentifier(ident) {
		if key := propAccessKey(ident); key != "" {
			if curT, ok := f.peekPropType(ident); ok && int(curT) < len(f.c.arena.kinds) && f.c.arena.kinds[curT] == tkUnion {
				st, cnt := f.c.arena.dataA[curT], f.c.arena.dataB[curT]
				var kept []uint32
				removed := false
				for i := uint32(0); i < cnt; i++ {
					m := f.c.arena.elems[st+i]
					if sameLit(m, litTID) {
						removed = true
						continue
					}
					if (m == f.c.tBoolean || (int(m) < len(f.c.arena.kinds) && f.c.arena.kinds[m] == tkPrim && f.c.arena.masks[m] == irMaskBoolean)) &&
						(lit.Kind == ast.KindTrueKeyword || lit.Kind == ast.KindFalseKeyword) {
						kept = append(kept, f.c.addBoolLiteral(lit.Kind == ast.KindFalseKeyword))
						removed = true
						continue
					}
					kept = append(kept, m)
				}
				if removed && len(kept) > 0 {
					f.setPropNarrow(key, f.c.addUnion(kept...))
				}
			}
		}
		return
	}
	v := f.vars[ident.Text()]
	if v == nil || int(v.flowTID) >= len(f.c.arena.kinds) {
		return
	}
	// 最後のリテラルも厳密比較で除外された経路では値が残らない。
	if int(litTID) < len(f.c.arena.kinds) && f.c.arena.kinds[litTID] == tkLiteral && sameLit(v.flowTID, litTID) {
		v.flowTID = f.c.tNever
		f.prog.emit(opNarrow, v.slot, v.flowTID, 0)
		return
	}
	if v.destructuredUnion != nil && v.destructuredUnion.srcVar != "" {
		dg := v.destructuredUnion
		if discProp := dg.bindings[ident.Text()]; discProp != "" && !strings.HasPrefix(discProp, "#") &&
			int(dg.unionTID) < len(f.c.arena.kinds) && f.c.arena.kinds[dg.unionTID] == tkUnion {
			if srcV := f.vars[dg.srcVar]; srcV != nil && !srcV.mutable && srcV.flowTID == dg.unionTID {
				ust, ucnt := f.c.arena.dataA[dg.unionTID], f.c.arena.dataB[dg.unionTID]
				var kept []uint32
				for ui := uint32(0); ui < ucnt; ui++ {
					m := f.c.arena.elems[ust+ui]
					if pt, okP := f.c.lookupProp(m, discProp); okP {
						exact := pt != f.c.tAny && f.c.arena.isSubtype(pt, litTID, 32) && f.c.arena.isSubtype(litTID, pt, 32)
						if !exact {
							kept = append(kept, m)
						}
					} else {
						kept = append(kept, m)
					}
				}
				if len(kept) > 0 && uint32(len(kept)) < ucnt {
					narrowed := f.c.addUnion(kept...)
					if narrowed != srcV.flowTID {
						srcV.flowTID = narrowed
						f.prog.emit(opNarrow, srcV.slot, narrowed, 0)
					}
				}
			}
		}
	}
	if f.c.arena.kinds[v.flowTID] == tkUnion {
		st, cnt := f.c.arena.dataA[v.flowTID], f.c.arena.dataB[v.flowTID]
		var kept []uint32
		removed := false
		for i := uint32(0); i < cnt; i++ {
			m := f.c.arena.elems[st+i]
			if sameLit(m, litTID) {
				removed = true
				continue
			}
			kept = append(kept, m)
		}
		if removed && len(kept) > 0 {
			narrowed := f.c.addUnion(kept...)
			v.flowTID = narrowed
			f.prog.emit(opNarrow, v.slot, narrowed, 0)
		}
	}
}

func (f *irFuncCtx) narrowLiteralCmp(ident, lit *ast.Node) {
	if !ast.IsIdentifier(ident) {
		return
	}
	v := f.vars[ident.Text()]
	if v == nil {
		return
	}
	var litTID uint32
	switch lit.Kind {
	case ast.KindStringLiteral, ast.KindNoSubstitutionTemplateLiteral:
		litTID = f.c.addStringLiteral(lit.Text())
	case ast.KindNumericLiteral:
		litTID = f.c.addNumberLiteral(lit.Text())
	case ast.KindTrueKeyword:
		litTID = f.c.addBoolLiteral(true)
	case ast.KindFalseKeyword:
		litTID = f.c.addBoolLiteral(false)
	case ast.KindNullKeyword:
		litTID = f.c.tNull
	case ast.KindPropertyAccessExpression:
		if lt, okL := f.lowerExpr(lit, 0); okL && int(lt) < len(f.c.arena.kinds) {
			if f.c.arena.kinds[lt] == tkLiteral {
				litTID = lt
			} else if f.c.arena.kinds[lt] == tkNominal && f.c.arena.flags[lt]&flagAlias != 0 && f.c.arena.dataB[lt] != invalidIRID &&
				int(f.c.arena.dataB[lt]) < len(f.c.arena.kinds) && f.c.arena.kinds[f.c.arena.dataB[lt]] == tkLiteral {
				litTID = f.c.arena.dataB[lt]
			} else {
				return
			}
		} else {
			return
		}
	case ast.KindIdentifier:
		if lit.Text() == "undefined" {
			litTID = f.c.tUndefined
		} else {
			return
		}
	default:
		return
	}
	if f.c.arena.isSubtype(litTID, v.flowTID, 32) {
		v.flowTID = litTID
		f.prog.emit(opNarrow, v.slot, litTID, 0)
	} else if litTID == f.c.tNull || litTID == f.c.tUndefined {
		v.flowTID = f.c.tNever
		f.prog.emit(opNarrow, v.slot, f.c.tNever, 0)
	}
	if v.destructuredUnion != nil && v.destructuredUnion.srcVar != "" {
		dg := v.destructuredUnion
		if discProp := dg.bindings[ident.Text()]; discProp != "" && !strings.HasPrefix(discProp, "#") &&
			int(dg.unionTID) < len(f.c.arena.kinds) && f.c.arena.kinds[dg.unionTID] == tkUnion {
			if srcV := f.vars[dg.srcVar]; srcV != nil && !srcV.mutable && srcV.flowTID == dg.unionTID {
				ust, ucnt := f.c.arena.dataA[dg.unionTID], f.c.arena.dataB[dg.unionTID]
				var kept []uint32
				for ui := uint32(0); ui < ucnt; ui++ {
					m := f.c.arena.elems[ust+ui]
					if pt, okP := f.c.lookupProp(m, discProp); okP && f.c.arena.checkBinaryOp(bopEq, pt, litTID, 32) {
						kept = append(kept, m)
					}
				}
				if len(kept) > 0 && uint32(len(kept)) < ucnt {
					narrowed := f.c.addUnion(kept...)
					if narrowed != srcV.flowTID {
						srcV.flowTID = narrowed
						f.prog.emit(opNarrow, srcV.slot, narrowed, 0)
					}
				}
			}
		}
	}
}

func (f *irFuncCtx) narrowTypeofCmp(lhs, rhs *ast.Node, negated bool) {
	if lhs.Kind != ast.KindTypeOfExpression || !ast.IsStringLiteral(rhs) {
		return
	}
	target := lhs.AsTypeOfExpression().Expression
	if negated && rhs.Text() == "undefined" && ast.IsPropertyAccessExpression(target) && target.AsPropertyAccessExpression().QuestionDotToken != nil && ast.IsIdentifier(target.Expression()) {
		f.applyPositiveNarrow(target.Expression())
		if v := f.vars[target.Expression().Text()]; v != nil {
			if pt, ok := f.c.lookupProp(v.flowTID, target.Name().Text()); ok {
				f.setPropNarrow(target.Expression().Text()+"."+target.Name().Text(), f.c.stripNullish(pt, irMaskUndefined))
			}
		}
	}
	if ast.IsElementAccessExpression(target) {
		ea := target.AsElementAccessExpression()
		if ast.IsIdentifier(ea.Expression) && ea.ArgumentExpression != nil && ea.ArgumentExpression.Kind == ast.KindNumericLiteral {
			if idx, err := strconv.Atoi(ea.ArgumentExpression.Text()); err == nil && idx >= 0 {
				if v := f.vars[ea.Expression.Text()]; v != nil && int(v.flowTID) < len(f.c.arena.kinds) && f.c.arena.kinds[v.flowTID] == tkUnion {
					st, cnt := f.c.arena.dataA[v.flowTID], f.c.arena.dataB[v.flowTID]
					tag := rhs.Text()
					matchesTag := func(et uint32) bool {
						for d := 0; d < 6 && int(et) < len(f.c.arena.kinds) && f.c.arena.kinds[et] == tkNominal && f.c.arena.flags[et]&flagAlias != 0 && f.c.arena.dataB[et] != invalidIRID; d++ {
							et = f.c.arena.dataB[et]
						}
						if int(et) >= len(f.c.arena.kinds) {
							return false
						}
						switch tag {
						case "function":
							if f.c.arena.kinds[et] == tkFunction {
								return true
							}
							if f.c.arena.kinds[et] == tkIntersection {
								ist, icnt := f.c.arena.dataA[et], f.c.arena.dataB[et]
								for ii := uint32(0); ii < icnt; ii++ {
									if int(f.c.arena.elems[ist+ii]) < len(f.c.arena.kinds) && f.c.arena.kinds[f.c.arena.elems[ist+ii]] == tkFunction {
										return true
									}
								}
							}
							return false
						case "string":
							return f.c.arena.isSubtype(et, f.c.tString, 16)
						case "number":
							return f.c.arena.isSubtype(et, f.c.tNumber, 16)
						case "boolean":
							return f.c.arena.isSubtype(et, f.c.tBoolean, 16)
						case "undefined":
							return f.c.arena.isSubtype(et, f.c.tUndefined, 16)
						case "object":
							return f.c.arena.isSubtype(et, f.c.tObject, 16) || et == f.c.tNull
						}
						return false
					}
					var kept []uint32
					for i := uint32(0); i < cnt; i++ {
						m := f.c.arena.elems[st+i]
						if int(m) < len(f.c.arena.kinds) && f.c.arena.kinds[m] == tkTuple && uint32(idx) < f.c.arena.dataB[m] {
							elT := f.c.arena.elems[f.c.arena.dataA[m]+uint32(idx)]
							hit := matchesTag(elT)
							if (!negated && hit) || (negated && !hit) {
								kept = append(kept, m)
							}
						} else if negated {
							kept = append(kept, m)
						}
					}
					if len(kept) > 0 && len(kept) < int(cnt) {
						narrowed := f.c.addUnion(kept...)
						v.flowTID = narrowed
						f.prog.emit(opNarrow, v.slot, narrowed, 0)
					}
				}
			}
		}
		return
	}
	if ast.IsPropertyAccessExpression(target) && ast.IsIdentifier(target.Name()) {
		recvExpr := target.Expression()
		for recvExpr != nil && (recvExpr.Kind == ast.KindNonNullExpression || recvExpr.Kind == ast.KindParenthesizedExpression) {
			recvExpr = recvExpr.Expression()
		}
		if !ast.IsIdentifier(recvExpr) {
			return
		}
		if rhs.Text() == "object" {
			if t, ok := f.peekPropType(target); ok && int(t) < len(f.c.arena.kinds) && f.c.arena.kinds[t] == tkUnion {
				start, count := f.c.arena.dataA[t], f.c.arena.dataB[t]
				var kept []uint32
				for _, m := range f.c.arena.elems[start : start+count] {
					switch f.c.arena.kinds[m] {
					case tkArray, tkTuple:
						if !negated {
							kept = append(kept, m)
						}
					case tkNominal:
						if !negated || f.c.arena.flags[m]&flagAlias != 0 || f.c.arena.dataA[m] != f.c.nominals["Date"] {
							kept = append(kept, m)
						}
					case tkPrim, tkLiteral:
						if m == f.c.tObject || (m == f.c.tNull) != negated {
							kept = append(kept, m)
						}
					default:
						kept = append(kept, m)
					}
				}
				if len(kept) > 0 && len(kept) < int(count) {
					f.setPropNarrow(propAccessKey(target), f.c.addUnion(kept...))
				}
			}
			return
		}
		if !negated {
			var pTarget uint32
			switch rhs.Text() {
			case "string":
				pTarget = f.c.tString
			case "number":
				pTarget = f.c.tNumber
			case "boolean":
				pTarget = f.c.tBoolean
			case "undefined":
				pTarget = f.c.tUndefined
			case "symbol":
				pTarget = f.c.tSymbol
			case "bigint":
				pTarget = f.c.tBigInt
			case "function":
				if ov := f.vars[recvExpr.Text()]; ov != nil {
					pk := f.c.internKey(target.Name().Text())
					if curPT, _, okP := f.c.arena.lookupProp(ov.flowTID, pk, 32); okP && int(curPT) < len(f.c.arena.kinds) {
						if f.c.arena.kinds[curPT] == tkFunction {
							pTarget = curPT
						} else if f.c.arena.kinds[curPT] == tkUnion {
							ust, ucnt := f.c.arena.dataA[curPT], f.c.arena.dataB[curPT]
							var kept []uint32
							for ui := uint32(0); ui < ucnt; ui++ {
								um := f.c.arena.elems[ust+ui]
								if int(um) < len(f.c.arena.kinds) && f.c.arena.kinds[um] == tkFunction {
									kept = append(kept, um)
								}
							}
							if len(kept) > 0 {
								pTarget = f.c.addUnion(kept...)
							}
						}
					}
				}
			}
			if pTarget != 0 {
				if ov := f.vars[recvExpr.Text()]; ov != nil {
					pk := f.c.internKey(target.Name().Text())
					propRec := f.c.addRecordKeys([]uint32{pk}, []uint32{pTarget}, []uint8{0})
					narrowed := f.c.addIntersection(propRec, ov.flowTID)
					ov.flowTID = narrowed
					f.prog.emit(opNarrow, ov.slot, narrowed, 0)
				}
			}
		} else if key := propAccessKey(target); key != "" {
			if curT, ok := f.peekPropType(target); ok {
				if rhs.Text() == "function" && int(curT) < len(f.c.arena.kinds) && f.c.arena.kinds[curT] == tkUnion {
					ust, ucnt := f.c.arena.dataA[curT], f.c.arena.dataB[curT]
					var kept []uint32
					for ui := uint32(0); ui < ucnt; ui++ {
						um := f.c.arena.elems[ust+ui]
						if int(um) < len(f.c.arena.kinds) && f.c.arena.kinds[um] != tkFunction {
							kept = append(kept, um)
						}
					}
					if len(kept) > 0 && uint32(len(kept)) < ucnt {
						f.setPropNarrow(key, f.c.addUnion(kept...))
					}
					return
				}
				var mask uint64
				switch rhs.Text() {
				case "string":
					mask = irMaskString
				case "number":
					mask = irMaskNumber
				case "boolean":
					mask = irMaskBoolean
				case "undefined":
					mask = irMaskUndefined
				case "symbol":
					mask = irMaskSymbol
				case "bigint":
					mask = irMaskBigInt
				}
				if mask != 0 {
					narrowed := f.c.stripNullish(curT, mask)
					if narrowed != curT && narrowed != f.c.tNever {
						f.setPropNarrow(key, narrowed)
					}
				}
			}
		}
		return
	}
	if ast.IsElementAccessExpression(target) {
		ea := target.AsElementAccessExpression()
		if !negated && ast.IsIdentifier(ea.Expression) && ea.ArgumentExpression != nil && ea.ArgumentExpression.Kind == ast.KindNumericLiteral {
			if idx, err := strconv.Atoi(ea.ArgumentExpression.Text()); err == nil && idx >= 0 {
				if ov := f.vars[ea.Expression.Text()]; ov != nil && int(ov.flowTID) < len(f.c.arena.kinds) && f.c.arena.kinds[ov.flowTID] == tkTuple {
					st, cnt := f.c.arena.dataA[ov.flowTID], f.c.arena.dataB[ov.flowTID]
					if uint32(idx) < cnt {
						var pTarget uint32
						switch rhs.Text() {
						case "string":
							pTarget = f.c.tString
						case "number":
							pTarget = f.c.tNumber
						case "boolean":
							pTarget = f.c.tBoolean
						case "undefined":
							pTarget = f.c.tUndefined
						case "symbol":
							pTarget = f.c.tSymbol
						case "bigint":
							pTarget = f.c.tBigInt
						}
						if pTarget != 0 {
							newElems := make([]uint32, cnt)
							for i := uint32(0); i < cnt; i++ {
								newElems[i] = f.c.arena.elems[st+i]
							}
							newElems[idx] = pTarget
							newSt := uint32(len(f.c.arena.elems))
							f.c.arena.elems = append(f.c.arena.elems, newElems...)
							narrowed := f.c.arena.addNode(tkTuple, f.c.arena.flags[ov.flowTID], f.c.arena.masks[ov.flowTID], newSt, cnt)
							ov.flowTID = narrowed
							f.prog.emit(opNarrow, ov.slot, narrowed, 0)
						}
					}
				}
			}
		}
		return
	}
	if !ast.IsIdentifier(target) {
		return
	}
	v := f.vars[target.Text()]
	if v == nil {
		return
	}
	var targetTID uint32
	var mask uint64
	switch rhs.Text() {
	case "string":
		targetTID, mask = f.c.tString, irMaskString
	case "number":
		targetTID, mask = f.c.tNumber, irMaskNumber
	case "boolean":
		targetTID, mask = f.c.tBoolean, irMaskBoolean
	case "undefined":
		targetTID, mask = f.c.tUndefined, irMaskUndefined
	case "symbol":
		targetTID, mask = f.c.tSymbol, irMaskSymbol
	case "bigint":
		targetTID, mask = f.c.tBigInt, irMaskBigInt
	case "function":
		if int(v.flowTID) < len(f.c.arena.kinds) && f.c.arena.kinds[v.flowTID] == tkUnion {
			st, cnt := f.c.arena.dataA[v.flowTID], f.c.arena.dataB[v.flowTID]
			var kept []uint32
			for i := uint32(0); i < cnt; i++ {
				m := f.c.arena.elems[st+i]
				isFn := false
				if int(m) < len(f.c.arena.kinds) {
					switch f.c.arena.kinds[m] {
					case tkFunction:
						isFn = true
					case tkIntersection:
						ist, icnt := f.c.arena.dataA[m], f.c.arena.dataB[m]
						for ii := uint32(0); ii < icnt; ii++ {
							im := f.c.arena.elems[ist+ii]
							if int(im) < len(f.c.arena.kinds) && f.c.arena.kinds[im] == tkFunction {
								isFn = true
								break
							}
						}
					case tkRecord, tkNominal:
						if _, okC := f.c.lookupProp(m, "__call"); okC {
							isFn = true
						}
					}
				}
				if isFn != negated {
					kept = append(kept, m)
				}
			}
			if len(kept) > 0 {
				narrowed := f.c.addUnion(kept...)
				if narrowed != v.flowTID {
					v.flowTID = narrowed
					f.prog.emit(opNarrow, v.slot, narrowed, 0)
				}
			} else if !negated {
				v.flowTID = f.c.tNever
				f.prog.emit(opNarrow, v.slot, f.c.tNever, 0)
			}
		} else if !negated && (v.flowTID == f.c.tUnknown || (int(v.flowTID) < len(f.c.arena.kinds) && f.c.arena.kinds[v.flowTID] == tkRecord && f.c.arena.dataB[v.flowTID] == 0)) {
			narrowed := f.c.addFuncType([]uint32{f.c.tAny}, 0, f.c.tAny, true)
			v.flowTID = narrowed
			f.prog.emit(opNarrow, v.slot, narrowed, 0)
		}
		return
	case "object":
		if !negated {
			if v.flowTID == f.c.tUnknown {
				narrowed := f.c.addUnion(f.c.tObject, f.c.tNull)
				v.flowTID = narrowed
				f.prog.emit(opNarrow, v.slot, narrowed, 0)
				return
			}
			if int(v.flowTID) < len(f.c.arena.kinds) && f.c.arena.kinds[v.flowTID] == tkRecord && f.c.arena.dataB[v.flowTID] == 0 {
				v.flowTID = f.c.tObject
				f.prog.emit(opNarrow, v.slot, f.c.tObject, 0)
				return
			}
			if int(v.flowTID) < len(f.c.arena.kinds) && f.c.arena.kinds[v.flowTID] == tkTypeParam {
				narrowed := f.c.addIntersection(v.flowTID, f.c.tObject)
				v.flowTID = narrowed
				f.prog.emit(opNarrow, v.slot, narrowed, 0)
				return
			}
			if int(v.flowTID) < len(f.c.arena.kinds) && f.c.arena.kinds[v.flowTID] == tkUnion {
				st, cnt := f.c.arena.dataA[v.flowTID], f.c.arena.dataB[v.flowTID]
				var kept []uint32
				for i := uint32(0); i < cnt; i++ {
					m := f.c.arena.elems[st+i]
					if int(m) < len(f.c.arena.kinds) {
						mk := f.c.arena.kinds[m]
						if mk == tkRecord || mk == tkArray || mk == tkTuple || mk == tkNominal || mk == tkIntersection || m == f.c.tObject || m == f.c.tNull {
							kept = append(kept, m)
						}
					}
				}
				if len(kept) > 0 {
					narrowed := f.c.addUnion(kept...)
					if narrowed != v.flowTID {
						v.flowTID = narrowed
						f.prog.emit(opNarrow, v.slot, narrowed, 0)
					}
				}
			}
		} else if int(v.flowTID) < len(f.c.arena.kinds) && f.c.arena.kinds[v.flowTID] == tkUnion {
			st, cnt := f.c.arena.dataA[v.flowTID], f.c.arena.dataB[v.flowTID]
			var kept []uint32
			for i := uint32(0); i < cnt; i++ {
				m := f.c.arena.elems[st+i]
				if int(m) < len(f.c.arena.kinds) {
					em := m
					if f.c.arena.kinds[em] == tkNominal && f.c.arena.flags[em]&flagAlias != 0 && f.c.arena.dataB[em] != invalidIRID {
						em = f.c.arena.dataB[em]
					}
					mk := f.c.arena.kinds[em]
					isObj := mk == tkRecord || mk == tkArray || mk == tkTuple || mk == tkNominal || mk == tkIntersection || em == f.c.tObject || em == f.c.tNull
					if !isObj {
						kept = append(kept, m)
					}
				}
			}
			if len(kept) > 0 {
				narrowed := f.c.addUnion(kept...)
				if narrowed != v.flowTID {
					v.flowTID = narrowed
					f.prog.emit(opNarrow, v.slot, narrowed, 0)
				}
			} else if !negated {
				v.flowTID = f.c.tNever
				f.prog.emit(opNarrow, v.slot, f.c.tNever, 0)
			}
		}
		return
	default:
		return
	}
	if negated {
		narrowed := f.c.stripPrimMask(v.flowTID, mask)
		if narrowed != v.flowTID && narrowed != f.c.tNever {
			v.flowTID = narrowed
			f.prog.emit(opNarrow, v.slot, narrowed, 0)
		}
		return
	}
	if v.flowTID != f.c.tAny && f.c.arena.isSubtype(v.flowTID, targetTID, 32) {
		return
	}
	if int(v.flowTID) < len(f.c.arena.kinds) && f.c.arena.kinds[v.flowTID] == tkUnion {
		st, cnt := f.c.arena.dataA[v.flowTID], f.c.arena.dataB[v.flowTID]
		var kept []uint32
		for i := uint32(0); i < cnt; i++ {
			m := f.c.arena.elems[st+i]
			if f.c.arena.isSubtype(m, targetTID, 32) {
				kept = append(kept, m)
			}
		}
		if len(kept) > 0 {
			narrowed := f.c.addUnion(kept...)
			if narrowed != v.flowTID {
				v.flowTID = narrowed
				f.prog.emit(opNarrow, v.slot, narrowed, 0)
			}
			return
		}
	}
	v.flowTID = targetTID
	f.prog.emit(opNarrow, v.slot, targetTID, 0)
}

func (f *irFuncCtx) narrowTupleLength(expr, val *ast.Node, negated bool) {
	if !ast.IsPropertyAccessExpression(expr) || val.Kind != ast.KindNumericLiteral {
		return
	}
	pa := expr.AsPropertyAccessExpression()
	if !ast.IsIdentifier(pa.Expression) || !ast.IsIdentifier(pa.Name()) || pa.Name().Text() != "length" {
		return
	}
	v := f.vars[pa.Expression.Text()]
	if v == nil || int(v.flowTID) >= len(f.c.arena.kinds) {
		return
	}
	n, err := strconv.Atoi(val.Text())
	if err != nil || n < 0 {
		return
	}
	if f.c.arena.kinds[v.flowTID] == tkUnion {
		ust, ucnt := f.c.arena.dataA[v.flowTID], f.c.arena.dataB[v.flowTID]
		var kept []uint32
		for ui := uint32(0); ui < ucnt; ui++ {
			m := f.c.arena.elems[ust+ui]
			if int(m) < len(f.c.arena.kinds) && f.c.arena.kinds[m] == tkTuple {
				cnt := f.c.arena.dataB[m]
				if (!negated && cnt == uint32(n)) || (negated && cnt != uint32(n)) {
					kept = append(kept, m)
				}
			} else {
				kept = append(kept, m)
			}
		}
		if len(kept) > 0 && uint32(len(kept)) < ucnt {
			narrowed := f.c.addUnion(kept...)
			v.flowTID = narrowed
			f.prog.emit(opNarrow, v.slot, narrowed, 0)
		}
		return
	}
	if negated || f.c.arena.kinds[v.flowTID] != tkTuple {
		return
	}
	st, cnt := f.c.arena.dataA[v.flowTID], f.c.arena.dataB[v.flowTID]
	if uint32(n) > cnt {
		return
	}
	minReq := uint64(cnt)
	if f.c.arena.flags[v.flowTID]&flagOptional != 0 {
		minReq = f.c.arena.masks[v.flowTID]
	}
	if uint64(n) < minReq {
		v.flowTID = f.c.tNever
		f.prog.emit(opNarrow, v.slot, f.c.tNever, 0)
		return
	}
	newElems := make([]uint32, cnt)
	for i := uint32(0); i < cnt; i++ {
		if i < uint32(n) || f.c.arena.elems[st+i] == f.c.tAny {
			newElems[i] = f.c.arena.elems[st+i]
		} else {
			newElems[i] = f.c.tUndefined
		}
	}
	newSt := uint32(len(f.c.arena.elems))
	f.c.arena.elems = append(f.c.arena.elems, newElems...)
	narrowed := f.c.arena.addNode(tkTuple, f.c.arena.flags[v.flowTID], uint64(n), newSt, cnt)
	v.flowTID = narrowed
	f.prog.emit(opNarrow, v.slot, narrowed, 0)
}

func (f *irFuncCtx) narrowPropInstanceOf(paNode *ast.Node, className string, negated bool) {
	key := propAccessKey(paNode)
	if key == "" {
		return
	}
	curT, okP := f.peekPropType(paNode)
	if !okP {
		return
	}
	if negated {
		narrowed := f.c.stripNominal(curT, className)
		if narrowed != curT && narrowed != f.c.tNever {
			f.setPropNarrow(key, narrowed)
		}
		return
	}
	var targetTID uint32
	switch className {
	case "Uint8Array":
		targetTID = f.c.tUint8Array
	case "ArrayBuffer":
		targetTID = f.c.tArrayBuffer
	case "SharedArrayBuffer":
		targetTID = f.c.internNominal("SharedArrayBuffer", f.c.arena.dataB[f.c.tArrayBuffer], invalidIRID)
	case "Error", "TypeError", "RangeError", "SyntaxError", "DOMException":
		targetTID = f.c.tError
	case "AggregateError":
		targetTID = f.c.addIntersection(f.c.tError, f.c.addRecord([]string{"errors"}, []uint32{f.c.arena.addNode(tkArray, 0, 0, f.c.tAny, 0)}, []uint8{0}))
	case "Date":
		targetTID, _ = f.c.lowerBuiltinTypeRef(f.c.file, "Date", nil, 0)
	case "RegExp":
		targetTID = f.c.tRegExp
	case "Boolean":
		if curT == f.c.tAny || curT == f.c.tUnknown || curT == f.c.tObject ||
			(int(curT) < len(f.c.arena.kinds) && f.c.arena.kinds[curT] == tkTypeParam) {
			targetTID = f.c.addRecord([]string{"valueOf", "toString"}, []uint32{f.c.addFuncType(nil, 0, f.c.tBoolean, false), f.c.addFuncType(nil, 0, f.c.tString, false)}, []uint8{0, 0})
		}
	case "Number":
		if curT == f.c.tAny || curT == f.c.tUnknown || curT == f.c.tObject ||
			(int(curT) < len(f.c.arena.kinds) && f.c.arena.kinds[curT] == tkTypeParam) {
			targetTID = f.c.addRecord([]string{"valueOf", "toString"}, []uint32{f.c.addFuncType(nil, 0, f.c.tNumber, false), f.c.addFuncType(nil, 0, f.c.tString, false)}, []uint8{0, 0})
		}
	case "String":
		if curT == f.c.tAny || curT == f.c.tUnknown || curT == f.c.tObject ||
			(int(curT) < len(f.c.arena.kinds) && f.c.arena.kinds[curT] == tkTypeParam) {
			targetTID = f.c.tStringProto
		}
	case "Set":
		targetTID = f.c.makeSetType(f.c.tAny)
	case "Map":
		targetTID = f.c.makeMapType(f.c.tAny, f.c.tAny)
	case "Promise":
		targetTID = f.c.internNominal("Promise", invalidIRID, f.c.tAny)
	case "URL", "URLSearchParams", "Headers", "Request", "Response", "Blob", "File", "FormData", "ReadableStream":
		targetTID, _ = f.c.lowerBuiltinTypeRef(f.c.file, className, nil, 0)
	default:
		if resolved, okR := f.c.resolveDeclaredTypeIn(f.c.file, f.c.file, className, nil, 0); okR {
			targetTID = resolved
			if info := f.c.classInfos[className]; info != nil && len(info.clsNode.TypeParameters()) > 0 && targetTID == info.nomTID {
				subst := map[uint32]uint32{}
				for _, tp := range info.clsNode.TypeParameters() {
					subst[info.typeParamEnv[tp.Name().Text()]] = f.c.tAny
				}
				targetTID = f.c.internNominal(className, f.c.substType(info.instRec, subst, 0), invalidIRID)
			}
		} else if bt, okB := f.c.lowerBuiltinTypeRef(f.c.file, className, nil, 0); okB {
			targetTID = bt
		} else {
			return
		}
	}
	if targetTID != 0 {
		f.setPropNarrow(key, targetTID)
	}
}

func (f *irFuncCtx) narrowNamespaceInstance(name string, rhs *ast.Node, negative bool) {
	v := f.vars[name]
	if v == nil || !ast.IsIdentifier(rhs.Expression()) || f.vars[rhs.Expression().Text()] != nil || f.c.arena.kinds[v.flowTID] != tkUnion {
		return
	}
	ns := f.c.namespaces[rhs.Expression().Text()]
	if ns == nil {
		return
	}
	ctor, ok := f.c.resolveExportValueType(ns, rhs.Name().Text())
	if !ok {
		return
	}
	sig, _, ok := f.c.arena.lookupProp(ctor, f.c.internKey("__new"), 32)
	if !ok || f.c.arena.kinds[sig] != tkFunction {
		return
	}
	instance := f.c.arena.elems[f.c.arena.dataA[sig]+f.c.arena.dataB[sig]]
	start, count := f.c.arena.dataA[v.flowTID], f.c.arena.dataB[v.flowTID]
	var kept []uint32
	for _, m := range f.c.arena.elems[start : start+count] {
		if !negative && f.c.arena.isSubtype(instance, m, 32) {
			kept = append(kept, instance)
		} else if f.c.arena.isSubtype(m, instance, 32) != negative {
			kept = append(kept, m)
		}
	}
	if len(kept) > 0 && len(kept) < int(count) {
		v.flowTID = f.c.addUnion(kept...)
		f.prog.emit(opNarrow, v.slot, v.flowTID, 0)
	}
}

func (f *irFuncCtx) narrowInstanceOf(varName, className string, negated bool) {
	v := f.vars[varName]
	if v == nil {
		return
	}
	if negated {
		narrowed := f.c.stripNominal(v.flowTID, className)
		if narrowed != v.flowTID {
			v.flowTID = narrowed
			f.prog.emit(opNarrow, v.slot, narrowed, 0)
		}
		return
	}
	var targetTID uint32
	switch className {
	case "Uint8Array":
		targetTID = f.c.tUint8Array
	case "ArrayBuffer":
		targetTID = f.c.tArrayBuffer
	case "SharedArrayBuffer":
		targetTID = f.c.internNominal("SharedArrayBuffer", f.c.arena.dataB[f.c.tArrayBuffer], invalidIRID)
	case "Error", "TypeError", "RangeError", "SyntaxError", "DOMException":
		targetTID = f.c.tError
	case "AggregateError":
		targetTID = f.c.addIntersection(f.c.tError, f.c.addRecord([]string{"errors"}, []uint32{f.c.arena.addNode(tkArray, 0, 0, f.c.tAny, 0)}, []uint8{0}))
	case "Date":
		targetTID, _ = f.c.lowerBuiltinTypeRef(f.c.file, "Date", nil, 0)
	case "RegExp":
		targetTID = f.c.tRegExp
	case "Boolean":
		if v.flowTID == f.c.tAny || v.flowTID == f.c.tUnknown || v.flowTID == f.c.tObject ||
			(int(v.flowTID) < len(f.c.arena.kinds) && f.c.arena.kinds[v.flowTID] == tkTypeParam) {
			targetTID = f.c.addRecord([]string{"valueOf", "toString"}, []uint32{f.c.addFuncType(nil, 0, f.c.tBoolean, false), f.c.addFuncType(nil, 0, f.c.tString, false)}, []uint8{0, 0})
		}
	case "Number":
		if v.flowTID == f.c.tAny || v.flowTID == f.c.tUnknown || v.flowTID == f.c.tObject ||
			(int(v.flowTID) < len(f.c.arena.kinds) && f.c.arena.kinds[v.flowTID] == tkTypeParam) {
			targetTID = f.c.addRecord([]string{"valueOf", "toString"}, []uint32{f.c.addFuncType(nil, 0, f.c.tNumber, false), f.c.addFuncType(nil, 0, f.c.tString, false)}, []uint8{0, 0})
		}
	case "String":
		if v.flowTID == f.c.tAny || v.flowTID == f.c.tUnknown || v.flowTID == f.c.tObject ||
			(int(v.flowTID) < len(f.c.arena.kinds) && f.c.arena.kinds[v.flowTID] == tkTypeParam) {
			targetTID = f.c.tStringProto
		}
	case "Set":
		targetTID = f.c.makeSetType(f.c.tAny)
	case "Map":
		targetTID = f.c.makeMapType(f.c.tAny, f.c.tAny)
	case "Promise":
		targetTID = f.c.internNominal("Promise", invalidIRID, f.c.tAny)
	case "URL", "URLSearchParams", "Headers", "Request", "Response", "Blob", "File", "FormData", "ReadableStream":
		targetTID, _ = f.c.lowerBuiltinTypeRef(f.c.file, className, nil, 0)
	default:
		if className == "String" || className == "Number" || className == "Boolean" || className == "Object" || className == "Function" || className == "Array" {
			if v.flowTID == f.c.tUnknown {
				targetTID = f.c.tObject
				break
			}
			return
		}
		if resolved, okR := f.c.resolveDeclaredTypeIn(f.c.file, f.c.file, className, nil, 0); okR {
			targetTID = resolved
			if info := f.c.classInfos[className]; info != nil && len(info.clsNode.TypeParameters()) > 0 && targetTID == info.nomTID {
				subst := map[uint32]uint32{}
				for _, tp := range info.clsNode.TypeParameters() {
					subst[info.typeParamEnv[tp.Name().Text()]] = f.c.tAny
				}
				targetTID = f.c.internNominal(className, f.c.substType(info.instRec, subst, 0), invalidIRID)
			}
		} else if bt, okB := f.c.lowerBuiltinTypeRef(f.c.file, className, nil, 0); okB {
			targetTID = bt
		} else {
			return
		}
	}
	if v.flowTID != f.c.tAny && f.c.arena.isSubtype(v.flowTID, targetTID, 32) {
		return
	}
	if int(v.flowTID) < len(f.c.arena.kinds) && f.c.arena.kinds[v.flowTID] == tkUnion {
		st, cnt := f.c.arena.dataA[v.flowTID], f.c.arena.dataB[v.flowTID]
		var kept []uint32
		for i := uint32(0); i < cnt; i++ {
			m := f.c.arena.elems[st+i]
			if f.c.arena.isSubtype(m, targetTID, 32) {
				kept = append(kept, m)
			}
		}
		if len(kept) > 0 {
			narrowed := f.c.addUnion(kept...)
			if narrowed != v.flowTID {
				v.flowTID = narrowed
				f.prog.emit(opNarrow, v.slot, narrowed, 0)
			}
			return
		}
	}
	v.flowTID = targetTID
	f.prog.emit(opNarrow, v.slot, targetTID, 0)
}

func (f *irFuncCtx) lowerPredicateType(ce *ast.CallExpression, declFile *ast.SourceFile, fnNode, target *ast.Node) (uint32, bool) {
	// Bind explicit type arguments if present (e.g. isKeyObject<ExtractableKeyObject>(key))
	tps := fnNode.TypeParameters()
	prevEnv := f.c.typeParamEnv
	if len(tps) > 0 {
		newEnv := make(map[string]uint32, len(prevEnv)+len(tps))
		for k, val := range prevEnv {
			newEnv[k] = val
		}
		var typeArgs []*ast.Node
		if ce.TypeArguments != nil {
			typeArgs = ce.TypeArguments.Nodes
		}
		for i, param := range tps {
			tpDecl := param.AsTypeParameterDeclaration()
			var bound uint32 = f.c.tUnknown
			if i < len(typeArgs) {
				if at, ok := f.c.lowerTypeNode(f.c.file, typeArgs[i], 0); ok {
					bound = at
				}
			} else if tpDecl.DefaultType != nil {
				if dt, ok := f.c.lowerTypeNode(declFile, tpDecl.DefaultType, 0); ok {
					bound = dt
				}
			}
			newEnv[param.Name().Text()] = bound
		}
		f.c.typeParamEnv = newEnv
		defer func() { f.c.typeParamEnv = prevEnv }()
	}
	return f.c.lowerTypeNode(declFile, target, 0)
}

func (f *irFuncCtx) methodThisPredTarget(recvTID uint32, methodName string) (uint32, bool) {
	if len(f.c.thisPredTargets) == 0 {
		return 0, false
	}
	mT, ok := f.c.lookupProp(recvTID, methodName)
	if !ok || int(mT) >= len(f.c.arena.kinds) {
		return 0, false
	}
	if f.c.arena.kinds[mT] == tkFunction {
		pt, okP := f.c.thisPredTargets[mT]
		return pt, okP
	}
	if f.c.arena.kinds[mT] == tkUnion {
		st, cnt := f.c.arena.dataA[mT], f.c.arena.dataB[mT]
		if cnt == 0 {
			return 0, false
		}
		parts := make([]uint32, 0, cnt)
		for i := uint32(0); i < cnt; i++ {
			pt, okP := f.c.thisPredTargets[f.c.arena.elems[st+i]]
			if !okP {
				return 0, false
			}
			parts = append(parts, pt)
		}
		return f.c.addUnion(parts...), true
	}
	return 0, false
}

func (f *irFuncCtx) narrowTypePredicateCallNegated(ce *ast.CallExpression) {
	if ast.IsPropertyAccessExpression(ce.Expression) && ast.IsIdentifier(ce.Expression.Expression()) {
		pa := ce.Expression.AsPropertyAccessExpression()
		if v := f.vars[pa.Expression.Text()]; v != nil && int(v.flowTID) < len(f.c.arena.kinds) && f.c.arena.kinds[v.flowTID] == tkUnion {
			if predTID, ok := f.methodThisPredTarget(v.flowTID, pa.Name().Text()); ok {
				st, cnt := f.c.arena.dataA[v.flowTID], f.c.arena.dataB[v.flowTID]
				var kept []uint32
				for i := uint32(0); i < cnt; i++ {
					m := f.c.arena.elems[st+i]
					if !f.c.arena.isSubtype(m, predTID, 32) {
						kept = append(kept, m)
					}
				}
				if len(kept) < int(cnt) {
					narrowed := f.c.tNever
					if len(kept) > 0 {
						narrowed = f.c.addUnion(kept...)
					}
					v.flowTID = narrowed
					f.prog.emit(opNarrow, v.slot, narrowed, 0)
				}
				return
			}
		}
	}
	predTID, method := f.c.callPredicates[ce]
	if len(ce.Arguments.Nodes) == 0 || (!method && (!ast.IsIdentifier(ce.Expression) || ce.QuestionDotToken != nil)) {
		return
	}
	arg := ce.Arguments.Nodes[0]
	var v *irVar
	var flow uint32
	key := propAccessKey(arg)
	if ast.IsIdentifier(arg) {
		v = f.vars[arg.Text()]
		if v == nil {
			return
		}
		flow = v.flowTID
	} else if key != "" && ast.IsPropertyAccessExpression(arg) {
		var ok bool
		flow, ok = f.peekPropType(arg)
		if !ok {
			return
		}
	} else {
		return
	}
	if int(flow) >= len(f.c.arena.kinds) || f.c.arena.kinds[flow] != tkUnion {
		return
	}
	if !method {
		name := ce.Expression.Text()
		decl := f.c.imported[name]
		declFile := f.c.importFile[name]
		if decl == nil && f.vars[name] != nil && f.vars[name].fnDecl != nil {
			decl = f.vars[name].fnDecl
			declFile = f.c.file
		}
		if decl == nil && f.c.file.Locals[name] != nil && len(f.c.file.Locals[name].Declarations) > 0 {
			decl = f.c.file.Locals[name].Declarations[0]
			declFile = f.c.file
		}
		if decl == nil || declFile == nil {
			return
		}
		fnNode := decl
		if ast.IsVariableDeclaration(decl) {
			if decl.Initializer() != nil {
				init := ast.SkipParentheses(decl.Initializer())
				if init.Kind == ast.KindArrowFunction || init.Kind == ast.KindFunctionExpression {
					fnNode = init
				} else if init.Kind == ast.KindAsExpression && init.AsAsExpression().Type != nil && init.AsAsExpression().Type.Kind == ast.KindFunctionType {
					fnNode = init.AsAsExpression().Type
				}
			} else if decl.Type() != nil && decl.Type().Kind == ast.KindFunctionType {
				fnNode = decl.Type()
			}
		}
		if fnNode.Type() == nil || fnNode.Type().Kind != ast.KindTypePredicate {
			return
		}
		tp := fnNode.Type().AsTypePredicateNode()
		if v == nil {
			params := fnNode.Parameters()
			if len(fnNode.TypeParameters()) != 0 || len(params) != 1 || !ast.IsIdentifier(params[0].Name()) ||
				!ast.IsIdentifier(tp.ParameterName) || tp.ParameterName.Text() != params[0].Name().Text() {
				return
			}
		}
		if tp.Type == nil || tp.AssertsModifier != nil {
			return
		}
		var ok bool
		predTID, ok = f.lowerPredicateType(ce, declFile, fnNode, tp.Type)
		if !ok {
			return
		}
	}
	st, cnt := f.c.arena.dataA[flow], f.c.arena.dataB[flow]
	var kept []uint32
	for i := uint32(0); i < cnt; i++ {
		m := f.c.arena.elems[st+i]
		if !f.c.arena.isSubtype(m, predTID, 32) {
			kept = append(kept, m)
		}
	}
	if len(kept) > 0 && uint32(len(kept)) < cnt {
		narrowed := f.c.addUnion(kept...)
		if v == nil {
			f.setPropNarrow(key, narrowed)
			return
		}
		v.flowTID = narrowed
		f.prog.emit(opNarrow, v.slot, narrowed, 0)
	}
}

func (f *irFuncCtx) narrowTypePredicateCall(ce *ast.CallExpression, assertsOnly bool) {
	if !assertsOnly && ast.IsPropertyAccessExpression(ce.Expression) && ast.IsIdentifier(ce.Expression.Expression()) {
		pa := ce.Expression.AsPropertyAccessExpression()
		if v := f.vars[pa.Expression.Text()]; v != nil {
			if predTID, ok := f.methodThisPredTarget(v.flowTID, pa.Name().Text()); ok {
				narrowed := predTID
				if int(v.flowTID) < len(f.c.arena.kinds) && f.c.arena.kinds[v.flowTID] == tkUnion {
					st, cnt := f.c.arena.dataA[v.flowTID], f.c.arena.dataB[v.flowTID]
					var kept []uint32
					for i := uint32(0); i < cnt; i++ {
						m := f.c.arena.elems[st+i]
						if f.c.arena.isSubtype(m, predTID, 32) {
							kept = append(kept, m)
						}
					}
					if len(kept) > 0 {
						narrowed = f.c.addUnion(kept...)
					}
				}
				if narrowed != v.flowTID {
					v.flowTID = narrowed
					f.prog.emit(opNarrow, v.slot, narrowed, 0)
				}
				return
			}
		}
	}
	if len(ce.Arguments.Nodes) == 0 {
		return
	}
	// Handle `Array.isArray(x)` narrowing
	if !assertsOnly && ast.IsPropertyAccessExpression(ce.Expression) {
		pa := ce.Expression.AsPropertyAccessExpression()
		if ast.IsIdentifier(pa.Expression) && pa.Expression.Text() == "ArrayBuffer" && ast.IsIdentifier(pa.Name()) && pa.Name().Text() == "isView" {
			arg := ce.Arguments.Nodes[0]
			if ast.IsIdentifier(arg) {
				if v := f.vars[arg.Text()]; v != nil {
					if abvT, okA := f.c.lowerBuiltinTypeRef(f.c.file, "ArrayBufferView", nil, 0); okA {
						v.flowTID = abvT
						f.prog.emit(opNarrow, v.slot, abvT, 0)
					}
				}
			}
			return
		}
		if ast.IsIdentifier(pa.Expression) && pa.Expression.Text() == "Array" && ast.IsIdentifier(pa.Name()) && pa.Name().Text() == "isArray" {
			arg := ce.Arguments.Nodes[0]
			if ast.IsIdentifier(arg) {
				if v := f.vars[arg.Text()]; v != nil {
					narrowed := f.c.keepArrayMembers(v.flowTID)
					if narrowed == f.c.tNever && int(v.flowTID) < len(f.c.arena.kinds) && f.c.arena.kinds[v.flowTID] == tkTypeParam {
						if con := f.c.arena.dataB[v.flowTID]; con != invalidIRID {
							if kept := f.c.keepArrayMembers(con); kept != f.c.tNever {
								narrowed = f.c.addIntersection(v.flowTID, kept)
							}
						}
					}
					if narrowed == f.c.tNever && v.flowTID != f.c.tNever {
						narrowed = f.c.arena.addNode(tkArray, 0, 0, f.c.tAny, 0)
					}
					if narrowed != v.flowTID && narrowed != f.c.tNever {
						v.flowTID = narrowed
						f.prog.emit(opNarrow, v.slot, narrowed, 0)
					}
				}
			} else if key := propAccessKey(arg); key != "" {
				if curT, ok := f.peekPropType(arg); ok {
					narrowed := f.c.keepArrayMembers(curT)
					if narrowed == f.c.tNever && curT != f.c.tNever {
						narrowed = f.c.arena.addNode(tkArray, 0, 0, f.c.tAny, 0)
					}
					if narrowed != curT && narrowed != f.c.tNever {
						f.setPropNarrow(key, narrowed)
					}
				}
			}
			return
		}
	}
	predTID, method := f.c.callPredicates[ce]
	if (method && assertsOnly) || (!method && !ast.IsIdentifier(ce.Expression)) {
		return
	}
	arg0 := ce.Arguments.Nodes[0]
	var v *irVar
	var propKey string
	var curFlow uint32
	var optChainBase string
	if ast.IsIdentifier(arg0) {
		v = f.vars[arg0.Text()]
		if v == nil {
			return
		}
		curFlow = v.flowTID
	} else if key := propAccessKey(arg0); key != "" {
		var okP bool
		curFlow, okP = f.peekPropType(arg0)
		if !okP {
			return
		}
		propKey = key
	} else if ast.IsPropertyAccessExpression(arg0) && arg0.AsPropertyAccessExpression().QuestionDotToken != nil &&
		ast.IsIdentifier(arg0.Expression()) && ast.IsIdentifier(arg0.Name()) {
		baseName := arg0.Expression().Text()
		propName := arg0.Name().Text()
		if bv := f.vars[baseName]; bv != nil {
			stripped := f.c.stripNullish(bv.flowTID, irMaskNullish)
			if pt, okP := f.c.lookupProp(stripped, propName); okP {
				curFlow = f.c.addUnion(pt, f.c.tUndefined)
				propKey = baseName + "." + propName
				optChainBase = baseName
			} else {
				return
			}
		} else {
			return
		}
	} else {
		return
	}
	if !method {
		name := ce.Expression.Text()
		decl := f.c.imported[name]
		declFile := f.c.importFile[name]
		if decl == nil && f.vars[name] != nil && f.vars[name].fnDecl != nil {
			decl = f.vars[name].fnDecl
			declFile = f.c.file
		}
		if decl == nil && f.c.file.Locals[name] != nil && len(f.c.file.Locals[name].Declarations) > 0 {
			decl = f.c.file.Locals[name].Declarations[0]
			declFile = f.c.file
		}
		if decl == nil || declFile == nil {
			return
		}
		fnNode := decl
		if ast.IsVariableDeclaration(decl) {
			if decl.Initializer() != nil {
				init := ast.SkipParentheses(decl.Initializer())
				if init.Kind == ast.KindArrowFunction || init.Kind == ast.KindFunctionExpression {
					fnNode = init
				} else if init.Kind == ast.KindAsExpression && init.AsAsExpression().Type != nil && init.AsAsExpression().Type.Kind == ast.KindFunctionType {
					fnNode = init.AsAsExpression().Type
				}
			} else if decl.Type() != nil && decl.Type().Kind == ast.KindFunctionType {
				fnNode = decl.Type()
			}
		}
		if fnNode.Type() == nil || fnNode.Type().Kind != ast.KindTypePredicate {
			return
		}
		tp := fnNode.Type().AsTypePredicateNode()
		if tp.Type == nil {
			return
		}
		if assertsOnly && tp.AssertsModifier == nil {
			return
		}
		var ok bool
		predTID, ok = f.lowerPredicateType(ce, declFile, fnNode, tp.Type)
		if !ok {
			return
		}
	}
	if optChainBase != "" && f.c.arena.isSubtype(f.c.tUndefined, predTID, 16) {
		return
	}
	if curFlow == f.c.tAny {
		if predTID == f.c.tUnknown || predTID == f.c.tObject ||
			(int(predTID) < len(f.c.arena.kinds) && f.c.arena.kinds[predTID] == tkRecord && f.c.arena.dataB[predTID] == 0) {
			return
		}
	} else if f.c.arena.isSubtype(curFlow, predTID, 32) && !(curFlow == f.c.tObject && int(predTID) < len(f.c.arena.kinds) && f.c.arena.kinds[predTID] == tkRecord) {
		return
	}
	narrowed := predTID
	if int(curFlow) < len(f.c.arena.kinds) && f.c.arena.kinds[curFlow] == tkTypeParam {
		narrowed = f.c.addIntersection(curFlow, predTID)
	} else if int(curFlow) < len(f.c.arena.kinds) && f.c.arena.kinds[curFlow] == tkRecord && f.c.arena.dataB[curFlow] == 1 &&
		f.c.arena.kinds[predTID] == tkRecord && !f.c.program.Options().NoPropertyAccessFromIndexSignature.IsTrue() {
		// 先行する型ガードで得た文字列インデックスを保持し、明示的なプロパティを優先する。
		start := f.c.arena.dataA[curFlow]
		if f.c.arena.propKeys[start] == keyIndexString && f.c.arena.propTypes[start] == f.c.tUnknown {
			narrowed = f.c.addIntersection(predTID, curFlow)
		}
	}
	if int(curFlow) < len(f.c.arena.kinds) && f.c.arena.kinds[curFlow] == tkUnion {
		st, cnt := f.c.arena.dataA[curFlow], f.c.arena.dataB[curFlow]
		var kept []uint32
		for i := uint32(0); i < cnt; i++ {
			m := f.c.arena.elems[st+i]
			if f.c.arena.isSubtype(m, predTID, 32) {
				kept = append(kept, m)
			}
		}
		if len(kept) > 0 {
			narrowed = f.c.addUnion(kept...)
		}
	}
	if narrowed != curFlow {
		if v != nil {
			v.flowTID = narrowed
			f.prog.emit(opNarrow, v.slot, narrowed, 0)
		} else {
			f.setPropNarrow(propKey, narrowed)
		}
	}
}

func (c *irModuleChecker) narrowPropNonNullishType(tid, kid uint32) uint32 {
	if int(tid) >= len(c.arena.kinds) {
		return tid
	}
	switch c.arena.kinds[tid] {
	case tkNominal:
		if c.arena.dataB[tid] != invalidIRID {
			nb := c.narrowPropNonNullishType(c.arena.dataB[tid], kid)
			if nb == c.arena.dataB[tid] {
				return tid
			}
			return c.arena.addNode(tkNominal, c.arena.flags[tid], c.arena.masks[tid], c.arena.dataA[tid], nb)
		}
	case tkUnion:
		st, cnt := c.arena.dataA[tid], c.arena.dataB[tid]
		members := make([]uint32, 0, cnt)
		for i := uint32(0); i < cnt; i++ {
			members = append(members, c.narrowPropNonNullishType(c.arena.elems[st+i], kid))
		}
		return c.addUnion(members...)
	case tkRecord:
		start, count := c.arena.dataA[tid], c.arena.dataB[tid]
		changed := false
		for i := uint32(0); i < count; i++ {
			idx := start + i
			if c.arena.propKeys[idx] == kid {
				pt := c.arena.propTypes[idx]
				pf := c.arena.propFlags[idx]
				if c.stripNullish(pt, irMaskNullish) != pt || pf&flagOptional != 0 {
					changed = true
				}
			}
		}
		if !changed {
			return tid
		}
		newStart := uint32(len(c.arena.propKeys))
		for i := uint32(0); i < count; i++ {
			idx := start + i
			pk := c.arena.propKeys[idx]
			pt := c.arena.propTypes[idx]
			pf := c.arena.propFlags[idx]
			if pk == kid {
				pt = c.stripNullish(pt, irMaskNullish)
				pf &^= flagOptional
			}
			c.arena.propKeys = append(c.arena.propKeys, pk)
			c.arena.propTypes = append(c.arena.propTypes, pt)
			c.arena.propFlags = append(c.arena.propFlags, pf)
		}
		return c.arena.addNode(tkRecord, 0, 0, newStart, count)
	}
	return tid
}

func (f *irFuncCtx) narrowTupleElemNonNullish(varName, idxText string) {
	v := f.vars[varName]
	if v == nil || int(v.flowTID) >= len(f.c.arena.kinds) {
		return
	}
	if f.c.arena.kinds[v.flowTID] != tkTuple {
		return
	}
	var idx uint32
	for _, ch := range idxText {
		if ch < '0' || ch > '9' {
			return
		}
		idx = idx*10 + uint32(ch-'0')
	}
	st, cnt := f.c.arena.dataA[v.flowTID], f.c.arena.dataB[v.flowTID]
	if idx >= cnt {
		return
	}
	oldEl := f.c.arena.elems[st+idx]
	newEl := f.c.stripNullish(oldEl, irMaskNullish)
	if newEl == oldEl || newEl == f.c.tNever {
		return
	}
	newStart := uint32(len(f.c.arena.elems))
	for i := uint32(0); i < cnt; i++ {
		if i == idx {
			f.c.arena.elems = append(f.c.arena.elems, newEl)
		} else {
			f.c.arena.elems = append(f.c.arena.elems, f.c.arena.elems[st+i])
		}
	}
	narrowed := f.c.arena.addNode(tkTuple, f.c.arena.flags[v.flowTID], f.c.arena.masks[v.flowTID], newStart, cnt)
	v.flowTID = narrowed
	f.prog.emit(opNarrow, v.slot, narrowed, 0)
}

func (c *irModuleChecker) isDefinitelyFalsy(tid uint32, depth int) bool {
	if depth > 6 || int(tid) >= len(c.arena.kinds) {
		return false
	}
	switch c.arena.kinds[tid] {
	case tkNever:
		return true
	case tkPrim:
		return c.arena.masks[tid]&^(irMaskNull|irMaskUndefined|irMaskVoid) == 0
	case tkLiteral:
		if c.arena.masks[tid] == irMaskBoolean && c.arena.dataA[tid] == 0 {
			return true
		}
		if c.arena.masks[tid] == irMaskString && c.keyNames[c.arena.dataA[tid]] == "" {
			return true
		}
		if c.arena.masks[tid] == irMaskNumber && c.arena.dataA[tid] == 0 && c.arena.dataB[tid] == 0 {
			return true
		}
		return false
	case tkUnion:
		st, cnt := c.arena.dataA[tid], c.arena.dataB[tid]
		if cnt == 0 {
			return false
		}
		for i := uint32(0); i < cnt; i++ {
			if !c.isDefinitelyFalsy(c.arena.elems[st+i], depth+1) {
				return false
			}
		}
		return true
	}
	return false
}

func (f *irFuncCtx) narrowRecordPropTruthy(varName, propName string) {
	v := f.vars[varName]
	if v == nil || int(v.flowTID) >= len(f.c.arena.kinds) {
		return
	}
	kid := f.c.internKey(propName)
	cur := v.flowTID
	if f.c.arena.kinds[cur] == tkUnion {
		st, cnt := f.c.arena.dataA[cur], f.c.arena.dataB[cur]
		kept := make([]uint32, 0, cnt)
		for i := uint32(0); i < cnt; i++ {
			m := f.c.arena.elems[st+i]
			pt, _, ok := f.c.arena.lookupProp(m, kid, 32)
			if !ok {
				if int(m) < len(f.c.arena.kinds) && (f.c.arena.kinds[m] == tkAny || f.c.arena.kinds[m] == tkUnknown || f.c.arena.kinds[m] == tkTypeParam) {
					kept = append(kept, m)
				}
				continue
			}
			if f.c.isDefinitelyFalsy(pt, 0) {
				continue
			}
			kept = append(kept, f.c.narrowPropNonNullishType(m, kid))
		}
		if len(kept) > 0 {
			narrowed := f.c.addUnion(kept...)
			if narrowed != cur {
				v.flowTID = narrowed
				f.prog.emit(opNarrow, v.slot, narrowed, 0)
			}
			return
		}
	}
	f.narrowRecordPropNonNullish(varName, propName)
}

func (f *irFuncCtx) narrowRecordPropNonNullish(varName, propName string) {
	v := f.vars[varName]
	if v == nil || int(v.flowTID) >= len(f.c.arena.kinds) {
		return
	}
	kid := f.c.internKey(propName)
	narrowed := f.c.narrowPropNonNullishType(v.flowTID, kid)
	if narrowed != v.flowTID {
		v.flowTID = narrowed
		f.prog.emit(opNarrow, v.slot, narrowed, 0)
	}
}

func (c *irModuleChecker) omitKeysFromType(tid uint32, omit map[uint32]bool, depth int) (uint32, bool) {
	if depth > 8 || int(tid) >= len(c.arena.kinds) {
		return 0, false
	}
	switch c.arena.kinds[tid] {
	case tkAny:
		return c.tAny, true
	case tkTypeParam:
		return tid, true
	case tkNominal:
		if c.arena.dataB[tid] != invalidIRID {
			return c.omitKeysFromType(c.arena.dataB[tid], omit, depth+1)
		}
		return 0, false
	case tkRecord:
		st, cnt := c.arena.dataA[tid], c.arena.dataB[tid]
		var keys, tids []uint32
		var flags []uint8
		for i := uint32(0); i < cnt; i++ {
			pk := c.arena.propKeys[st+i]
			if omit[pk] {
				continue
			}
			keys = append(keys, pk)
			tids = append(tids, c.arena.propTypes[st+i])
			flags = append(flags, c.arena.propFlags[st+i])
		}
		newStart := uint32(len(c.arena.propKeys))
		c.arena.propKeys = append(c.arena.propKeys, keys...)
		c.arena.propTypes = append(c.arena.propTypes, tids...)
		c.arena.propFlags = append(c.arena.propFlags, flags...)
		return c.arena.addNode(tkRecord, 0, 0, newStart, uint32(len(keys))), true
	case tkIntersection:
		st, cnt := c.arena.dataA[tid], c.arena.dataB[tid]
		seen := map[uint32]int{}
		var keys, tids []uint32
		var flags []uint8
		var extra []uint32
		for i := uint32(0); i < cnt; i++ {
			m, ok := c.omitKeysFromType(c.arena.elems[st+i], omit, depth+1)
			if !ok {
				return 0, false
			}
			if int(m) < len(c.arena.kinds) && c.arena.kinds[m] == tkRecord {
				mst, mcnt := c.arena.dataA[m], c.arena.dataB[m]
				for j := uint32(0); j < mcnt; j++ {
					pk := c.arena.propKeys[mst+j]
					if idx, exists := seen[pk]; exists {
						tids[idx] = c.arena.propTypes[mst+j]
						flags[idx] &= c.arena.propFlags[mst+j]
					} else {
						seen[pk] = len(keys)
						keys = append(keys, pk)
						tids = append(tids, c.arena.propTypes[mst+j])
						flags = append(flags, c.arena.propFlags[mst+j])
					}
				}
			} else {
				extra = append(extra, m)
			}
		}
		if len(keys) == 0 && len(extra) > 0 {
			return c.addIntersection(extra...), true
		}
		newStart := uint32(len(c.arena.propKeys))
		c.arena.propKeys = append(c.arena.propKeys, keys...)
		c.arena.propTypes = append(c.arena.propTypes, tids...)
		c.arena.propFlags = append(c.arena.propFlags, flags...)
		rec := c.arena.addNode(tkRecord, 0, 0, newStart, uint32(len(keys)))
		if len(extra) > 0 {
			extra = append(extra, rec)
			return c.addIntersection(extra...), true
		}
		return rec, true
	case tkUnion:
		st, cnt := c.arena.dataA[tid], c.arena.dataB[tid]
		members := make([]uint32, 0, cnt)
		for i := uint32(0); i < cnt; i++ {
			m, ok := c.omitKeysFromType(c.arena.elems[st+i], omit, depth+1)
			if !ok {
				return 0, false
			}
			members = append(members, m)
		}
		return c.addUnion(members...), true
	}
	return 0, false
}

func (c *irModuleChecker) iterableElemType(iterT uint32, depth int) uint32 {
	if el, ok := c.tryIterableElemType(iterT, depth); ok {
		return el
	}
	return c.tUnknown
}

func (c *irModuleChecker) tryIterableElemType(iterT uint32, depth int) (uint32, bool) {
	if depth > 6 || int(iterT) >= len(c.arena.kinds) {
		return 0, false
	}
	switch c.arena.kinds[iterT] {
	case tkAny:
		return c.tAny, true
	case tkTypeParam:
		if con := c.arena.dataB[iterT]; con != invalidIRID && con != c.tUnknown {
			return c.tryIterableElemType(con, depth+1)
		}
		return 0, false
	case tkArray:
		return c.arena.dataA[iterT], true
	case tkTuple:
		st, cnt := c.arena.dataA[iterT], c.arena.dataB[iterT]
		if cnt > 0 {
			return c.addUnion(c.arena.elems[st : st+cnt]...), true
		}
		return c.tNever, true
	case tkPrim:
		if c.arena.masks[iterT] == irMaskString {
			return c.tString, true
		}
	case tkNominal:
		if c.arena.dataA[iterT] == c.nominals["Uint8Array"] {
			return c.tNumber, true
		}
		if c.arena.dataA[iterT] == c.nominals["Headers"] || c.arena.dataA[iterT] == c.nominals["URLSearchParams"] {
			st := uint32(len(c.arena.elems))
			c.arena.elems = append(c.arena.elems, c.tString, c.tString)
			return c.arena.addNode(tkTuple, 0, 0, st, 2), true
		}
		if arg := uint32(c.arena.masks[iterT]); arg != invalidIRID && int(arg) < len(c.arena.kinds) {
			return arg, true
		}
		if base := c.arena.dataB[iterT]; base != invalidIRID && int(base) < len(c.arena.kinds) {
			return c.tryIterableElemType(base, depth+1)
		}
	case tkUnion:
		st, cnt := c.arena.dataA[iterT], c.arena.dataB[iterT]
		if cnt == 0 {
			return c.tNever, true
		}
		parts := make([]uint32, 0, cnt)
		for i := uint32(0); i < cnt; i++ {
			el, ok := c.tryIterableElemType(c.arena.elems[st+i], depth+1)
			if !ok {
				return 0, false
			}
			parts = append(parts, el)
		}
		return c.addUnion(parts...), true
	case tkIntersection:
		st, cnt := c.arena.dataA[iterT], c.arena.dataB[iterT]
		for i := uint32(0); i < cnt; i++ {
			if el, ok := c.tryIterableElemType(c.arena.elems[st+i], depth+1); ok {
				return el, true
			}
		}
	}
	return 0, false
}

// JSX名前空間の型宣言だけを受理し、値を含む拡張は通常の検査に委ねる。
func (c *irModuleChecker) checkJSXAugmentation(s *ast.Node) bool {
	if !hasModifier(s, ast.KindDeclareKeyword) || (c.jsxAlias == nil && c.jsxExtra == nil) {
		return false
	}
	b := s.AsModuleDeclaration().Body
	if b == nil || b.Kind != ast.KindModuleBlock || len(b.Statements()) != 1 {
		return false
	}
	n := b.Statements()[0]
	if ast.IsGlobalScopeAugmentation(s) {
		if n.Kind != ast.KindModuleDeclaration || !ast.IsIdentifier(n.Name()) || n.Name().Text() != "JSX" {
			return false
		}
		body := n.AsModuleDeclaration().Body
		if body == nil || body.Kind != ast.KindModuleBlock || len(body.Statements()) != 1 {
			return false
		}
		d := body.Statements()[0]
		if !ast.IsInterfaceDeclaration(d) || d.Name().Text() != "Element" || len(d.TypeParameters()) != 0 {
			return false
		}
		_, ok := c.lowerInterface(c.file, d, 0)
		return ok
	}
	if !ast.IsStringLiteral(s.Name()) || c.importTarget(c.file, s.Name(), nil) != c.importFile[c.program.Options().JsxFactory] {
		return false
	}
	d := jsxAugmentation(n)
	if d == nil {
		return false
	}
	for _, m := range d.Members() {
		if c.jsxExtra[m.Name().Text()] != m {
			return false
		}
		if _, ok := c.lowerTypeNode(c.file, m.Type(), 0); !ok {
			return false
		}
	}
	return true
}
