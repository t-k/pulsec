package main

import (
	"slices"
	"strconv"
	"strings"

	"github.com/microsoft/typescript-go/internal/ast"
	"github.com/microsoft/typescript-go/internal/bundled"
	"github.com/microsoft/typescript-go/internal/core"
)

func (f *irFuncCtx) lowerExpr(e *ast.Node, depth int) (uint32, bool) {
	return f.lowerExprReceiver(e, depth, nil)
}

// メソッド呼び出しでは、式を再評価せずに受信側の具体的な型引数も引き継ぐ。
func (f *irFuncCtx) lowerExprReceiver(e *ast.Node, depth int, receiver *uint32) (uint32, bool) {
	tid, ok := f.lowerExprInner(e, depth, receiver)
	if !ok && f.c.suppressesLine(e) {
		return f.c.tAny, true
	}
	return tid, ok
}

func (f *irFuncCtx) lowerExprInner(e *ast.Node, depth int, receiver *uint32) (uint32, bool) {
	// 長いメソッドチェーンでは呼び出しとプロパティ参照が交互に深さを消費する。
	if e == nil || depth > 64 {
		return 0, false
	}
	switch e.Kind {
	case ast.KindJsxElement, ast.KindJsxSelfClosingElement, ast.KindJsxFragment:
		return f.lowerIntrinsicJSX(e, depth)
	case ast.KindParenthesizedExpression:
		return f.lowerExpr(e.AsParenthesizedExpression().Expression, depth+1)
	case ast.KindStringLiteral, ast.KindNoSubstitutionTemplateLiteral:
		return f.c.addStringLiteral(e.Text()), true
	case ast.KindTemplateExpression:
		te := e.AsTemplateExpression()
		for _, span := range te.TemplateSpans.Nodes {
			if _, ok := f.lowerExpr(span.AsTemplateSpan().Expression, depth+1); !ok {
				return 0, false
			}
		}
		return f.c.tString, true
	case ast.KindTaggedTemplateExpression:
		return f.lowerTaggedTemplate(e, invalidIRID, depth)
	case ast.KindNumericLiteral:
		return f.c.addNumberLiteral(e.Text()), true
	case ast.KindBigIntLiteral:
		return f.c.tBigInt, true
	case ast.KindRegularExpressionLiteral:
		// Validate regex flags (reject duplicate/unknown flags like `/ii`, TS1500/TS1499).
		txt := e.Text()
		slash := -1
		for i := len(txt) - 1; i >= 0; i-- {
			if txt[i] == '/' {
				slash = i
				break
			}
		}
		if slash < 1 {
			return 0, false
		}
		var seen uint32
		for _, ch := range txt[slash+1:] {
			var bit uint32
			switch ch {
			case 'd':
				bit = 1 << 0
			case 'g':
				bit = 1 << 1
			case 'i':
				bit = 1 << 2
			case 'm':
				bit = 1 << 3
			case 's':
				bit = 1 << 4
			case 'u':
				bit = 1 << 5
			case 'v':
				bit = 1 << 6
			case 'y':
				bit = 1 << 7
			default:
				return 0, false
			}
			if seen&bit != 0 {
				return 0, false
			}
			seen |= bit
		}
		if seen&(1<<5) != 0 && seen&(1<<6) != 0 {
			return 0, false
		}
		return f.c.tRegExp, true
	case ast.KindTrueKeyword:
		return f.c.addBoolLiteral(true), true
	case ast.KindFalseKeyword:
		return f.c.addBoolLiteral(false), true
	case ast.KindNullKeyword:
		return f.c.tNull, true
	case ast.KindThisKeyword:
		if v := f.vars["this"]; v != nil {
			return v.flowTID, true
		}
		if f.thisTID == 0 {
			if !f.c.program.Options().GetStrictOptionValue(f.c.program.Options().NoImplicitThis) {
				return f.c.tAny, true
			}
			return 0, false
		}
		return f.thisTID, true
	case ast.KindSuperKeyword:
		if f.superCtor == 0 || f.superCtor == invalidIRID {
			return 0, false
		}
		return f.superCtor, true
	case ast.KindMetaProperty:
		mp := e.AsMetaProperty()
		if mp.KeywordToken == ast.KindNewKeyword && mp.Name() != nil && ast.IsIdentifier(mp.Name()) && mp.Name().Text() == "target" {
			nt := f.c.addRecord([]string{"prototype", "name"}, []uint32{f.c.tAny, f.c.tString}, []uint8{0, flagReadonly})
			if f.inCtor {
				return nt, true
			}
			return f.c.addUnion(nt, f.c.tUndefined), true
		}
		return 0, false
	case ast.KindIdentifier:
		return f.lowerIdentifier(e.Text())
	case ast.KindTypeOfExpression:
		if d, _ := f.ambientClass(e.AsTypeOfExpression().Expression); d != nil {
			return f.c.tString, true
		}
		if _, ok := f.lowerExpr(e.AsTypeOfExpression().Expression, depth+1); !ok {
			return 0, false
		}
		return f.c.tString, true
	case ast.KindVoidExpression:
		if _, ok := f.lowerExpr(e.Expression(), depth+1); !ok {
			return 0, false
		}
		return f.c.tUndefined, true
	case ast.KindDeleteExpression:
		delT, ok := f.lowerExpr(e.Expression(), depth+1)
		if !ok {
			return 0, false
		}
		if !f.c.arena.isSubtype(f.c.tUndefined, delT, 32) {
			f.c.suppressesLine(e)
		}
		return f.c.tBoolean, true
	case ast.KindNonNullExpression:
		if ast.IsIdentifier(e.Expression()) {
			if v := f.vars[e.Expression().Text()]; v != nil && v.uninit && v.assignedInClosure {
				f.prog.emit(opMarkUsed, v.slot, 0, 0)
				return f.c.stripNullish(v.declTID, irMaskNullish), true
			}
		}
		inner, ok := f.lowerExpr(e.Expression(), depth+1)
		if !ok {
			return 0, false
		}
		return f.c.stripNullish(inner, irMaskNullish), true
	case ast.KindAsExpression:
		ae := e.AsAsExpression()
		if ae.Type.Kind == ast.KindTypeReference && ast.IsIdentifier(ae.Type.AsTypeReferenceNode().TypeName) && ae.Type.AsTypeReferenceNode().TypeName.Text() == "const" {
			if ct, okC := f.c.lowerConstValueExpr(f.c.file, ae.Expression, 0); okC {
				return ct, true
			}
			if ae.Expression.Kind == ast.KindArrayLiteralExpression {
				elems := ae.Expression.AsArrayLiteralExpression().Elements.Nodes
				tupTIDs := make([]uint32, 0, len(elems))
				allOK := true
				for _, el := range elems {
					if el.Kind == ast.KindSpreadElement {
						allOK = false
						break
					}
					et, okE := f.lowerExpr(el, depth+1)
					if !okE {
						allOK = false
						break
					}
					tupTIDs = append(tupTIDs, et)
				}
				if allOK {
					st := uint32(len(f.c.arena.elems))
					f.c.arena.elems = append(f.c.arena.elems, tupTIDs...)
					return f.c.arena.addNode(tkTuple, flagReadonly, 0, st, uint32(len(tupTIDs))), true
				}
			}
			return f.lowerExpr(ae.Expression, depth+1)
		}
		dstT, ok := f.c.lowerTypeNode(f.c.file, ae.Type, 0)
		if !ok {
			return 0, false
		}
		if e.Parent != nil && e.Parent.Kind == ast.KindVariableDeclaration && e.Parent.Initializer() == e && f.pendingConst != "" {
			f.pendingConstTID = dstT
		}
		srcT, ok := f.lowerExprWithHint(ae.Expression, dstT, depth+1)
		if !ok {
			return 0, false
		}
		// TypeScript requires `as` target to overlap with source (unless unknown/any/never, unconstrained type param, or both object types).
		if dstT != f.c.tUnknown && dstT != f.c.tAny && dstT != f.c.tNever && srcT != f.c.tUnknown && srcT != f.c.tAny && srcT != f.c.tNever {
			dstIsFreeTP := (int(dstT) < len(f.c.arena.kinds) && f.c.arena.kinds[dstT] == tkTypeParam && f.c.arena.dataB[dstT] == invalidIRID) ||
				(srcT == f.c.tVoid && f.c.containsTypeParam(dstT))
			if !dstIsFreeTP && !f.c.arena.checkBinaryOp(bopEq, srcT, dstT, 32) &&
				!f.c.arena.isSubtype(dstT, srcT, 32) && !f.c.arena.isSubtype(srcT, dstT, 32) {
				effDst := dstT
				if int(effDst) < len(f.c.arena.kinds) && f.c.arena.kinds[effDst] == tkTypeParam && f.c.arena.dataB[effDst] != invalidIRID {
					effDst = f.c.arena.dataB[effDst]
				}
				srcNonNull := f.c.stripNullish(srcT, irMaskNullish)
				bothObj := srcNonNull != f.c.tNever && f.c.arena.isSubtype(srcNonNull, f.c.tObject, 32) && f.c.arena.isSubtype(effDst, f.c.tObject, 32)
				overlapConstraint := effDst != dstT && (f.c.arena.isSubtype(srcT, effDst, 32) || f.c.arena.isSubtype(effDst, srcT, 32))
				litOverlap := false
				if int(srcT) < len(f.c.arena.kinds) && f.c.arena.kinds[srcT] == tkLiteral {
					var wide uint32 = invalidIRID
					switch f.c.arena.masks[srcT] {
					case irMaskString:
						wide = f.c.tString
					case irMaskNumber:
						wide = f.c.tNumber
					case irMaskBoolean:
						wide = f.c.tBoolean
					}
					if wide != invalidIRID && f.c.arena.isSubtype(effDst, wide, 32) {
						litOverlap = true
					}
				}
				if bothObj && f.c.recordsHaveDisjointProp(srcNonNull, effDst) {
					bothObj = false
				}
				unconstrainedTP := int(srcT) < len(f.c.arena.kinds) && f.c.arena.kinds[srcT] == tkTypeParam && f.c.arena.dataB[srcT] == invalidIRID
				if f.c.arena.kinds[srcT] == tkTypeParam && !unconstrainedTP {
					con := f.c.arena.dataB[srcT]
					overlapConstraint = overlapConstraint || f.c.arena.isSubtype(con, effDst, 32) || f.c.arena.isSubtype(effDst, con, 32)
				}
				if !bothObj && !overlapConstraint && !litOverlap && !unconstrainedTP {
					if f.c.suppressesLine(e) {
						return dstT, true
					}
					return 0, false
				}
			}
		}
		return dstT, true
	case ast.KindSatisfiesExpression:
		se := e.AsSatisfiesExpression()
		srcT, ok := f.lowerExpr(se.Expression, depth+1)
		if !ok {
			return 0, false
		}
		dstT, ok := f.c.lowerTypeNode(f.c.file, se.Type, 0)
		if !ok {
			return 0, false
		}
		allowNever := uint32(0)
		if srcT == f.c.tNever && dstT == f.c.tNever {
			allowNever = 1
		}
		f.prog.emit(opCheckSubtype, srcT, dstT, allowNever)
		return srcT, true
	case ast.KindPrefixUnaryExpression:
		pu := e.AsPrefixUnaryExpression()
		ot, ok := f.lowerExpr(pu.Operand, depth+1)
		if !ok {
			return 0, false
		}
		switch pu.Operator {
		case ast.KindExclamationToken:
			return f.c.tBoolean, true
		case ast.KindPlusToken:
			// Unary `+x` converts string/number/boolean/Date/any to number in TypeScript.
			isDate := int(ot) < len(f.c.arena.kinds) && f.c.arena.kinds[ot] == tkNominal && f.c.nominals["Date"] != 0 && f.c.arena.dataA[ot] == f.c.nominals["Date"]
			if !isDate && !f.c.arena.isSubtype(ot, f.c.addUnion(f.c.tNumber, f.c.tString, f.c.tBoolean), 32) {
				return 0, false
			}
			return f.c.tNumber, true
		case ast.KindMinusToken, ast.KindTildeToken:
			if pu.Operator == ast.KindMinusToken && pu.Operand.Kind == ast.KindNumericLiteral {
				return f.c.addNumberLiteral("-" + pu.Operand.Text()), true
			}
			if ot == f.c.tBigInt {
				return f.c.tBigInt, true
			}
			if !f.c.arena.checkBinaryOp(bopArith, ot, f.c.tNumber, 32) && !(ot != f.c.tNever && f.c.arena.isSubtype(ot, f.c.tNumber, 32)) {
				return 0, false
			}
			return f.c.tNumber, true
		case ast.KindPlusPlusToken, ast.KindMinusMinusToken:
			if !f.c.arena.checkBinaryOp(bopArith, ot, f.c.tNumber, 32) && !(ot != f.c.tNever && f.c.arena.isSubtype(ot, f.c.tNumber, 32)) {
				return 0, false
			}
			if ast.IsPropertyAccessExpression(pu.Operand) {
				pa := pu.Operand.AsPropertyAccessExpression()
				if pa.QuestionDotToken != nil || (!ast.IsIdentifier(pa.Name()) && pa.Name().Kind != ast.KindPrivateIdentifier) {
					return 0, false
				}
				recv, okR := f.lowerExpr(pa.Expression, depth+1)
				if !okR {
					return 0, false
				}
				if pa.Name().Kind == ast.KindPrivateIdentifier {
					recv = f.resolvePrivateRecv(recv)
				}
				pt, pf, okP := f.c.arena.lookupProp(recv, f.c.internKey(pa.Name().Text()), 32)
				if !okP || (pf&flagReadonly != 0 && !f.inCtor) || !f.c.arena.isSubtype(f.c.tNumber, pt, 32) {
					return 0, false
				}
				return f.c.tNumber, true
			}
			if !ast.IsIdentifier(pu.Operand) {
				return 0, false
			}
			v := f.vars[pu.Operand.Text()]
			if v == nil {
				if modTID, okM := f.c.moduleVals[pu.Operand.Text()]; okM && f.c.moduleMutable[pu.Operand.Text()] && f.c.arena.isSubtype(f.c.tNumber, modTID, 32) {
					return f.c.tNumber, true
				}
				return 0, false
			}
			if !v.mutable {
				return 0, false
			}
			assignT := f.c.tNumber
			if !f.c.arena.isSubtype(f.c.tNumber, v.declTID, 32) && f.c.arena.isSubtype(ot, f.c.tNumber, 32) {
				assignT = ot
			}
			f.prog.emit(opAssign, v.slot, assignT, 0)
			return f.c.tNumber, true
		}
	case ast.KindPostfixUnaryExpression:
		pu := e.AsPostfixUnaryExpression()
		ot, ok := f.lowerExpr(pu.Operand, depth+1)
		if !ok {
			return 0, false
		}
		if !f.c.arena.checkBinaryOp(bopArith, ot, f.c.tNumber, 32) && !(ot != f.c.tNever && f.c.arena.isSubtype(ot, f.c.tNumber, 32)) {
			return 0, false
		}
		operand := pu.Operand
		for operand != nil && (operand.Kind == ast.KindNonNullExpression || operand.Kind == ast.KindParenthesizedExpression) {
			operand = operand.Expression()
		}
		if ast.IsIdentifier(operand) {
			v := f.vars[operand.Text()]
			if v == nil {
				if modTID, okM := f.c.moduleVals[operand.Text()]; okM && f.c.moduleMutable[operand.Text()] && (f.c.arena.isSubtype(f.c.tNumber, modTID, 32) || f.c.arena.isSubtype(ot, f.c.tNumber, 32)) {
					return f.c.tNumber, true
				}
				return 0, false
			}
			if !v.mutable {
				return 0, false
			}
			assignT := f.c.tNumber
			if !f.c.arena.isSubtype(f.c.tNumber, v.declTID, 32) && f.c.arena.isSubtype(ot, f.c.tNumber, 32) {
				assignT = ot
			}
			f.prog.emit(opAssign, v.slot, assignT, 0)
			return f.c.tNumber, true
		}
		if ast.IsPropertyAccessExpression(operand) {
			pa := operand.AsPropertyAccessExpression()
			objT, okO := f.lowerExpr(pa.Expression, depth+1)
			if !okO {
				return 0, false
			}
			if pa.Name().Kind == ast.KindPrivateIdentifier {
				objT = f.resolvePrivateRecv(objT)
			}
			_, fl, okP := f.c.arena.lookupProp(objT, f.c.internKey(pa.Name().Text()), 32)
			if !okP || fl&flagReadonly != 0 {
				return 0, false
			}
			return f.c.tNumber, true
		}
		if ast.IsElementAccessExpression(operand) {
			ea := operand.AsElementAccessExpression()
			objT, okO := f.lowerExpr(ea.Expression, depth+1)
			idxT, okI := f.lowerExpr(ea.ArgumentExpression, depth+1)
			if !okO || !okI {
				return 0, false
			}
			_, fl, okE := f.c.checkIndexDist(objT, idxT, 0)
			if !okE || fl&flagReadonly != 0 {
				return 0, false
			}
			return f.c.tNumber, true
		}
		return 0, false
	case ast.KindConditionalExpression:
		ce := e.AsConditionalExpression()
		if _, ok := f.lowerExpr(ce.Condition, depth+1); !ok {
			return 0, false
		}
		before := f.cloneFlow()
		f.applyPositiveNarrow(ce.Condition)
		tt, ok1 := f.lowerExpr(ce.WhenTrue, depth+1)
		f.restoreFlow(before)
		f.applyNegatedNarrow(ce.Condition)
		ft, ok2 := f.lowerExpr(ce.WhenFalse, depth+1)
		f.restoreFlow(before)
		if !ok1 || !ok2 {
			return 0, false
		}
		if ce.WhenTrue.Kind == ast.KindObjectLiteralExpression && len(ce.WhenTrue.Properties()) == 0 && f.c.arena.isSubtype(tt, ft, 16) {
			return ft, true
		}
		if ce.WhenFalse.Kind == ast.KindObjectLiteralExpression && len(ce.WhenFalse.Properties()) == 0 && f.c.arena.isSubtype(ft, tt, 16) {
			return tt, true
		}
		if int(tt) < len(f.c.arena.kinds) && int(ft) < len(f.c.arena.kinds) &&
			f.c.arena.kinds[tt] == tkArray && f.c.arena.kinds[ft] == tkArray {
			if f.c.arena.isSubtype(ft, tt, 16) {
				return tt, true
			}
			if f.c.arena.isSubtype(tt, ft, 16) {
				return ft, true
			}
		}
		if int(tt) < len(f.c.arena.kinds) && int(ft) < len(f.c.arena.kinds) &&
			f.c.arena.kinds[tt] == tkRecord && f.c.arena.kinds[ft] == tkRecord &&
			ast.SkipParentheses(ce.WhenTrue).Kind == ast.KindObjectLiteralExpression &&
			ast.SkipParentheses(ce.WhenFalse).Kind == ast.KindObjectLiteralExpression {
			// TypeScript normalizes unions of fresh object literals by adding optional `undefined` properties for disjoint keys.
			padRec := func(src, other uint32) uint32 {
				sst, scnt := f.c.arena.dataA[src], f.c.arena.dataB[src]
				ost, ocnt := f.c.arena.dataA[other], f.c.arena.dataB[other]
				has := make(map[uint32]bool, scnt)
				for i := uint32(0); i < scnt; i++ {
					has[f.c.arena.propKeys[sst+i]] = true
				}
				var extraKeys []uint32
				for i := uint32(0); i < ocnt; i++ {
					k := f.c.arena.propKeys[ost+i]
					if !has[k] {
						extraKeys = append(extraKeys, k)
					}
				}
				if len(extraKeys) == 0 {
					return src
				}
				keys := make([]uint32, 0, int(scnt)+len(extraKeys))
				tids := make([]uint32, 0, int(scnt)+len(extraKeys))
				flags := make([]uint8, 0, int(scnt)+len(extraKeys))
				for i := uint32(0); i < scnt; i++ {
					keys = append(keys, f.c.arena.propKeys[sst+i])
					tids = append(tids, f.c.arena.propTypes[sst+i])
					flags = append(flags, f.c.arena.propFlags[sst+i])
				}
				for _, k := range extraKeys {
					keys = append(keys, k)
					tids = append(tids, f.c.tUndefined)
					flags = append(flags, flagOptional)
				}
				return f.c.addRecordKeys(keys, tids, flags)
			}
			tt = padRec(tt, ft)
			ft = padRec(ft, tt)
		}
		return f.c.addUnion(tt, ft), true
	case ast.KindBinaryExpression:
		return f.lowerBinaryExpr(e.AsBinaryExpression(), depth+1)
	case ast.KindAwaitExpression:
		if !f.isAsync {
			return 0, false
		}
		inner, ok := f.lowerExpr(e.Expression(), depth+1)
		if !ok {
			return 0, false
		}
		return f.c.unwrapAwaited(inner), true
	case ast.KindPropertyAccessExpression:
		pa := e.AsPropertyAccessExpression()
		if d, sf := f.ambientClass(pa.Expression); d != nil && ast.IsIdentifier(pa.Name()) {
			var method *ast.Node
			for _, m := range d.Members() {
				if !hasModifier(m, ast.KindStaticKeyword) || m.Name() == nil || !ast.IsIdentifier(m.Name()) || m.Name().Text() != pa.Name().Text() {
					continue
				}
				if method != nil || m.Kind != ast.KindMethodDeclaration || m.Type() == nil || hasModifier(m, ast.KindPrivateKeyword) || hasModifier(m, ast.KindProtectedKeyword) || m.QuestionToken() != nil {
					return 0, false
				}
				method = m
			}
			if method != nil {
				return f.c.lowerSignatureType(sf, method, method.Type(), depth+1)
			}
		}
		if !ast.IsIdentifier(pa.Name()) && pa.Name().Kind != ast.KindPrivateIdentifier {
			return 0, false
		}
		if pa.Expression.Kind == ast.KindSuperKeyword && ast.IsIdentifier(pa.Name()) {
			if method, ok := f.superMethods[f.c.internKey(pa.Name().Text())]; ok {
				return method, true
			}
		}
		// Namespace property access: `ns.foo` (only if not shadowed by a local variable/param)
		if ast.IsIdentifier(pa.Expression) && f.vars[pa.Expression.Text()] == nil {
			if nsFile := f.c.namespaces[pa.Expression.Text()]; nsFile != nil {
				f.c.importUsed[pa.Expression.Text()] = true
				return f.c.resolveExportValueType(nsFile, pa.Name().Text())
			}
		}
		recv, ok := f.lowerExpr(pa.Expression, depth+1)
		if !ok {
			return 0, false
		}
		if key := optionalPropKey(e); key != "" {
			if nt, okN := f.propNarrows[key]; okN {
				return nt, true
			}
		}
		if pa.QuestionDotToken != nil || ast.IsOptionalChain(e) {
			mask := irMaskUndefined
			if pa.QuestionDotToken != nil {
				mask = irMaskNullish
			}
			stripped := f.c.stripNullish(recv, mask)
			if stripped == f.c.tNever {
				if recv == f.c.tNever || f.c.suppressesLine(e) || pa.Name().Text() == "toString" {
					return f.c.tUndefined, true
				}
				return 0, false
			}
			if pt, ok := f.c.lookupProp(stripped, pa.Name().Text()); ok {
				if stripped == recv && ast.IsIdentifier(pa.Expression) {
					if nt, ok := f.propNarrows[pa.Expression.Text()+"."+pa.Name().Text()]; ok {
						return nt, true
					}
				}
				if stripped == recv && !f.c.arena.isSubtype(f.c.tUndefined, recv, 16) && !f.c.arena.isSubtype(f.c.tNull, recv, 16) {
					return pt, true
				}
				return f.c.addUnion(pt, f.c.tUndefined), true
			}
			return 0, false
		}
		if pa.Name().Kind == ast.KindPrivateIdentifier {
			recv = f.resolvePrivateRecv(recv)
		}
		if pt, ok := f.c.lookupProp(recv, pa.Name().Text()); ok {
			if pa.Expression.Kind != ast.KindThisKeyword && f.c.protectedMembers != nil && int(recv) < len(f.c.arena.kinds) && f.c.arena.kinds[recv] == tkNominal {
				if pm := f.c.protectedMembers[f.c.arena.dataA[recv]]; pm != nil && pm[pa.Name().Text()] {
					sameClass := f.thisTID != 0 && f.thisTID != invalidIRID && int(f.thisTID) < len(f.c.arena.kinds) && f.c.arena.kinds[f.thisTID] == tkNominal && f.c.arena.dataA[f.thisTID] == f.c.arena.dataA[recv]
					if !sameClass && !f.c.suppressesLine(e) {
						return 0, false
					}
				}
			}
			if receiver != nil {
				*receiver = recv
			}
			return pt, true
		}
		if pt, valid := f.c.lookupDeferred(recv, pa.Name().Text()); valid {
			if receiver != nil {
				*receiver = recv
			}
			return pt, true
		}
		if pa.Name().Text() == "toReversed" && f.c.arena.kinds[recv] == tkArray && f.c.program != nil && slices.ContainsFunc(f.c.program.GetSourceFiles(), func(sf *ast.SourceFile) bool { return sf.FileName() == bundled.LibPath()+"/lib.es2023.array.d.ts" }) {
			arr := f.c.arena.addNode(tkArray, 0, 0, f.c.arena.dataA[recv], 0)
			return f.c.addFuncType(nil, 0, arr, false), true
		}
		if recv == f.c.tString && pa.Name().Text() == "localeCompare" {
			return f.c.addFuncType([]uint32{f.c.tString}, 1, f.c.tNumber, false), true
		}
		if privRecv := f.resolvePrivateRecv(recv); privRecv != recv {
			if pt, ok := f.c.lookupProp(privRecv, pa.Name().Text()); ok {
				return pt, true
			}
		}
		if irTraceEnabled && int(recv) < len(f.c.arena.kinds) {
			irTrace(f.c.file, "prop %q not found on recv=%d (k=%d)", pa.Name().Text(), recv, f.c.arena.kinds[recv])
		}
		return 0, false
	case ast.KindElementAccessExpression:
		if key := propAccessKey(e); key != "" {
			if nt, okN := f.propNarrows[key]; okN {
				return nt, true
			}
		}
		ea := e.AsElementAccessExpression()
		obj, ok1 := f.lowerExpr(ea.Expression, depth+1)
		idx, ok2 := f.lowerExpr(ea.ArgumentExpression, depth+1)
		if !ok1 || !ok2 {
			return 0, false
		}
		isOptChain := ea.QuestionDotToken != nil || ast.IsOptionalChain(e)
		if ea.QuestionDotToken != nil {
			obj = f.c.stripNullish(obj, irMaskNullish)
		} else if isOptChain {
			obj = f.c.stripNullish(obj, irMaskUndefined)
		}
		if isOptChain && obj == f.c.tNever {
			return f.c.tUndefined, true
		}
		el, pf, ok := f.c.checkIndexDist(obj, idx, 0)
		if !ok && int(idx) < len(f.c.arena.kinds) && f.c.arena.kinds[idx] == tkTypeParam {
			if con := f.c.arena.dataB[idx]; con != invalidIRID && con != f.c.tUnknown {
				el, pf, ok = f.c.checkIndexDist(obj, con, 0)
			}
		}
		if !ok && idx == f.c.tSymbol {
			if ast.IsPropertyAccessExpression(ea.ArgumentExpression) {
				spa := ea.ArgumentExpression.AsPropertyAccessExpression()
				if ast.IsIdentifier(spa.Expression) && ast.IsIdentifier(spa.Name()) {
					el, pf, ok = f.c.arena.lookupProp(obj, f.c.internKey("sym:"+spa.Expression.Text()+"."+spa.Name().Text()), 32)
					if !ok {
						el, pf, ok = f.c.arena.lookupProp(obj, f.c.internKey("sym:"+spa.Name().Text()), 32)
					}
					if !ok && spa.Expression.Text() == "Symbol" && spa.Name().Text() == "iterator" {
						if elemT := f.c.iterableElemType(obj, 0); elemT != invalidIRID {
							iterT := f.c.makeIteratorObject(elemT)
							el, pf, ok = f.c.addFuncType(nil, 0, iterT, false), 0, true
						}
					}
					if !ok && spa.Expression.Text() == "Symbol" && spa.Name().Text() == "asyncIterator" {
						if elemT, okA := f.c.tryIterableElemType(obj, 0); okA {
							iterT := f.c.makeAsyncGenerator(elemT, f.c.tAny, elemT)
							el, pf, ok = f.c.addFuncType(nil, 0, iterT, false), 0, true
						}
					}
				}
			} else if ast.IsIdentifier(ea.ArgumentExpression) {
				symKey := f.c.internKey("sym:" + ea.ArgumentExpression.Text())
				el, pf, ok = f.c.arena.lookupProp(obj, symKey, 32)
				if !ok && int(obj) < len(f.c.arena.kinds) && f.c.arena.kinds[obj] == tkUnion {
					st, cnt := f.c.arena.dataA[obj], f.c.arena.dataB[obj]
					if cnt > 0 {
						parts := make([]uint32, 0, cnt)
						allOK := true
						var combinedFlags uint8
						for ui := uint32(0); ui < cnt; ui++ {
							uel, upf, uok := f.c.arena.lookupProp(f.c.arena.elems[st+ui], symKey, 32)
							if !uok {
								allOK = false
								break
							}
							parts = append(parts, uel)
							combinedFlags |= upf & flagOptional
						}
						if allOK {
							el, pf, ok = f.c.addUnion(parts...), combinedFlags, true
						}
					}
				}
			}
		}
		if !ok && ast.SkipParentheses(ea.Expression).Kind == ast.KindObjectLiteralExpression &&
			int(obj) < len(f.c.arena.kinds) && f.c.arena.kinds[obj] == tkRecord &&
			f.c.arena.isSubtype(idx, f.c.tString, 32) {
			st, cnt := f.c.arena.dataA[obj], f.c.arena.dataB[obj]
			if cnt > 0 {
				vals := make([]uint32, 0, cnt+1)
				for i := uint32(0); i < cnt; i++ {
					vals = append(vals, f.c.arena.propTypes[st+i])
				}
				vals = append(vals, f.c.tUndefined)
				el, pf, ok = f.c.addUnion(vals...), 0, true
			}
		}
		if !ok {
			if f.c.suppressesLine(e) {
				return f.c.tAny, true
			}
			irTrace(f.c.file, "index access rejected: obj=%d (k=%d) idx=%d (k=%d m=%x)",
				obj, f.c.arena.kinds[obj], idx, f.c.arena.kinds[idx], f.c.arena.masks[idx])
			return 0, false
		}
		if pf&flagOptional != 0 || isOptChain {
			el = f.c.addUnion(el, f.c.tUndefined)
		}
		return el, true
	case ast.KindArrayLiteralExpression:
		elems := e.AsArrayLiteralExpression().Elements.Nodes
		if len(elems) == 0 {
			return f.c.arena.addNode(tkArray, 0, 0, f.c.tNever, 0), true
		}
		if len(elems) == 1 && elems[0].Kind == ast.KindSpreadElement {
			if st, ok := f.lowerExpr(elems[0].Expression(), depth+1); ok && int(st) < len(f.c.arena.kinds) && f.c.arena.kinds[st] == tkTuple {
				return f.c.arena.addNode(tkTuple, f.c.arena.flags[st]&^flagReadonly, f.c.arena.masks[st], f.c.arena.dataA[st], f.c.arena.dataB[st]), true
			}
		}
		var memberTypes []uint32
		for _, el := range elems {
			if el.Kind == ast.KindSpreadElement {
				st, ok := f.lowerExpr(el.Expression(), depth+1)
				if !ok {
					return 0, false
				}
				if elT, okE := f.c.tryIterableElemType(st, 0); okE {
					memberTypes = append(memberTypes, elT)
					continue
				}
				return 0, false
			}
			et, ok := f.lowerExpr(el, depth+1)
			if !ok {
				return 0, false
			}
			// Widen fresh literal elements in mutable array literals (`['a', 'b']` -> `string[]`),
			// but preserve non-fresh literal types from identifiers/const-assertions (e.g. `[...METHODS, METHOD_NAME_ALL_LOWERCASE]`).
			if (ast.IsStringLiteral(el) || ast.IsNumericLiteral(el) || el.Kind == ast.KindTrueKeyword || el.Kind == ast.KindFalseKeyword) &&
				int(et) < len(f.c.arena.kinds) && f.c.arena.kinds[et] == tkLiteral {
				switch f.c.arena.masks[et] {
				case irMaskString:
					et = f.c.tString
				case irMaskNumber:
					et = f.c.tNumber
				case irMaskBoolean:
					et = f.c.tBoolean
				}
			}
			memberTypes = append(memberTypes, et)
		}
		return f.c.arena.addNode(tkArray, 0, 0, f.c.addUnion(memberTypes...), 0), true
	case ast.KindObjectLiteralExpression:
		return f.lowerObjectLiteral(e, depth+1)
	case ast.KindNewExpression:
		return f.lowerNewExpr(e.AsNewExpression(), depth+1)
	case ast.KindCallExpression:
		return f.lowerCallExpr(e.AsCallExpression(), depth+1)
	case ast.KindYieldExpression:
		ye := e.AsYieldExpression()
		yt := f.c.tUndefined
		if ye.Expression != nil {
			var ok bool
			yt, ok = f.lowerExpr(ye.Expression, depth+1)
			if !ok {
				return 0, false
			}
		}
		if f.isGenerator && f.expectedYield != invalidIRID && ye.AsteriskToken == nil {
			if f.isAsync {
				yt = f.c.unwrapAwaited(yt)
			}
			dst := f.expectedYield
			if !f.c.arena.isSubtype(yt, dst, 32) {
				return 0, false
			}
			// 同名のクラスでも型引数の置換後にメンバーが異なる場合がある。
			if decl := f.c.classDeclByType[yt]; decl != nil && decl == f.c.classDeclByType[dst] && len(decl.TypeParameters()) > 0 {
				srcRec, dstRec := f.c.arena.dataB[yt], f.c.arena.dataB[dst]
				if srcRec != invalidIRID && dstRec != invalidIRID && !f.c.arena.isSubtype(srcRec, dstRec, 32) {
					return 0, false
				}
			}
		}
		f.inferredYield = append(f.inferredYield, yt)
		return f.c.tAny, true
	case ast.KindArrowFunction, ast.KindFunctionExpression:
		return f.lowerFuncExpr(e, depth+1)
	case ast.KindClassExpression:
		name := "__cls_" + strconv.Itoa(e.Pos())
		if !f.c.registerClassDeclNamed(e, name, false) || !f.c.checkClassDeclNamed(e, name) {
			ce := e.AsClassExpression()
			if ce.Members == nil || len(ce.Members.Nodes) == 0 {
				if ce.HeritageClauses != nil && len(ce.HeritageClauses.Nodes) == 1 {
					hc := ce.HeritageClauses.Nodes[0].AsHeritageClause()
					if hc.Token == ast.KindExtendsKeyword && hc.Types != nil && len(hc.Types.Nodes) == 1 {
						if baseT, okB := f.lowerExpr(hc.Types.Nodes[0].AsExpressionWithTypeArguments().Expression, depth+1); okB {
							return baseT, true
						}
					}
				}
			}
			return 0, false
		}
		return f.c.classInfos[name].ctorTID, true
	}
	return 0, false
}

func (f *irFuncCtx) lowerIdentifier(name string) (uint32, bool) {
	if name == "undefined" {
		return f.c.tUndefined, true
	}
	if v := f.vars[name]; v != nil {
		if v.uninit {
			return 0, false
		}
		f.prog.emit(opMarkUsed, v.slot, 0, 0)
		return v.flowTID, true
	}
	if tid, ok := f.c.moduleVals[name]; ok {
		if nt, okN := f.propNarrows[name]; okN {
			return nt, true
		}
		return tid, true
	}
	if decl := f.c.imported[name]; decl != nil {
		if f.c.importTypeOnly[name] {
			return 0, false
		}
		f.c.importUsed[name] = true
		impFile := f.c.importFile[name]
		if (decl.Kind == ast.KindInterfaceDeclaration || decl.Kind == ast.KindTypeAliasDeclaration) &&
			impFile != nil && impFile.Symbol != nil && decl.Name() != nil && ast.IsIdentifier(decl.Name()) {
			if esym := impFile.Symbol.Exports[decl.Name().Text()]; esym != nil {
				for _, d := range esym.Declarations {
					if d.Kind != ast.KindTypeAliasDeclaration && d.Kind != ast.KindInterfaceDeclaration {
						return f.c.resolveDeclValueType(impFile, d)
					}
				}
			}
		}
		if ast.IsFunctionDeclaration(decl) && impFile != nil && impFile.Symbol != nil && decl.Name() != nil && ast.IsIdentifier(decl.Name()) {
			if esym := impFile.Symbol.Exports[decl.Name().Text()]; esym != nil && len(esym.Declarations) > 1 {
				if ft, okF := f.c.resolveExportValueType(impFile, decl.Name().Text()); okF {
					return ft, true
				}
			}
		}
		return f.c.resolveDeclValueType(impFile, decl)
	}
	if nsFile := f.c.namespaces[name]; nsFile != nil {
		f.c.importUsed[name] = true
		return f.c.resolveNamespaceRecord(nsFile)
	}
	// Built-in global value identifiers (unless shadowed by a local declaration in the same file)
	if f.c.file.Locals[name] == nil {
		if tid, ok := f.c.lookupBuiltinGlobal(name); ok {
			return tid, true
		}
		if d, sf := f.c.resolveAmbientDecl("var:" + name); d != nil {
			return f.c.lowerTypeNode(sf, d.Type(), 0)
		}
	}
	return 0, false
}

func (c *irModuleChecker) compatibleOverloads(src, dst uint32, depth int) bool {
	if depth > 8 {
		return false
	}
	if c.arena.kinds[dst] == tkIntersection {
		start, count := c.arena.dataA[dst], c.arena.dataB[dst]
		for _, m := range c.arena.elems[start : start+count] {
			if !c.compatibleOverloads(src, m, depth+1) {
				return false
			}
		}
		return count > 0
	}
	if c.arena.kinds[dst] != tkFunction || c.arena.flags[dst]&flagMethod == 0 {
		return false
	}
	st, n := c.arena.dataA[src], c.arena.dataB[src]
	ret := c.arena.elems[st+n]
	want := c.arena.elems[c.arena.dataA[dst]+c.arena.dataB[dst]]
	a, b := c.interfaceInstanceAt(ret), c.interfaceInstanceAt(want)
	if a.decl == nil || a.decl != b.decl || len(a.args) != len(b.args) {
		return false
	}
	for i, t := range a.args {
		if t != c.tAny || !c.arena.isSubtype(t, b.args[i], 32) || !c.arena.isSubtype(b.args[i], t, 32) {
			return false
		}
	}
	sig := c.addFuncType(c.arena.elems[st:st+n], c.arena.masks[src], want, c.arena.flags[src]&flagRest != 0)
	return c.arena.isSubtype(sig, dst, 32)
}

func (f *irFuncCtx) lowerBinaryExpr(be *ast.BinaryExpression, depth int) (uint32, bool) {
	op := be.OperatorToken.Kind
	// Assignment operators
	if op == ast.KindEqualsToken {
		if ast.IsIdentifier(be.Left) {
			f.clearPropNarrowsPrefix(be.Left.Text())
			v := f.vars[be.Left.Text()]
			if v == nil {
				if modTID, okM := f.c.moduleVals[be.Left.Text()]; okM && f.c.moduleMutable[be.Left.Text()] {
					rhs, ok := f.lowerExprWithHint(be.Right, modTID, depth+1)
					if !ok {
						return 0, false
					}
					f.prog.emit(opCheckSubtype, rhs, modTID, 0)
					return rhs, true
				}
				return 0, false
			}
			if !v.mutable {
				return 0, false
			}
			rhs, ok := f.lowerExprWithHint(be.Right, v.declTID, depth+1)
			if !ok {
				return 0, false
			}
			if (be.Right.Kind == ast.KindObjectLiteralExpression && len(be.Right.Properties()) == 0) ||
				(be.Right.Kind == ast.KindArrayLiteralExpression && len(be.Right.AsArrayLiteralExpression().Elements.Nodes) == 0) {
				nonNullDecl := f.c.stripNullish(v.declTID, irMaskNullish)
				if nonNullDecl != f.c.tNever && f.c.arena.isSubtype(rhs, nonNullDecl, 32) {
					rhs = nonNullDecl
				} else if be.Right.Kind == ast.KindArrayLiteralExpression && int(nonNullDecl) < len(f.c.arena.kinds) && f.c.arena.kinds[nonNullDecl] == tkIntersection {
					// Empty array `[]` is assignable to `Array<T> & { opt?: ... }` when every record member has only optional properties.
					ist, icnt := f.c.arena.dataA[nonNullDecl], f.c.arena.dataB[nonNullDecl]
					hasArr, allOptOK := false, true
					for ii := uint32(0); ii < icnt; ii++ {
						m := f.c.arena.elems[ist+ii]
						if int(m) >= len(f.c.arena.kinds) {
							allOptOK = false
							break
						}
						switch f.c.arena.kinds[m] {
						case tkArray:
							if f.c.arena.isSubtype(rhs, m, 32) {
								hasArr = true
							} else {
								allOptOK = false
							}
						case tkRecord:
							rst, rcnt := f.c.arena.dataA[m], f.c.arena.dataB[m]
							for ri := uint32(0); ri < rcnt; ri++ {
								if f.c.arena.propFlags[rst+ri]&flagOptional == 0 {
									allOptOK = false
									break
								}
							}
						default:
							allOptOK = false
						}
					}
					if hasArr && allOptOK {
						rhs = nonNullDecl
					}
				}
			}
			if !f.c.arena.isSubtype(rhs, v.declTID, 32) && f.c.suppressesLine(be.Left) {
				v.flowTID = v.declTID
				v.uninit = false
				return rhs, true
			}
			assigned := rhs
			if f.c.covariantBase(rhs, v.declTID, 0) {
				assigned = v.declTID
			}
			f.prog.emit(opAssign, v.slot, assigned, 0)
			if int(v.declTID) < len(f.c.arena.kinds) && f.c.arena.kinds[v.declTID] != tkUnion && f.c.arena.kinds[v.declTID] != tkUnknown && !(f.c.arena.kinds[v.declTID] == tkAny && v.isEvolving && rhs != f.c.tUnknown) {
				v.flowTID = v.declTID
			} else {
				v.flowTID = rhs
			}
			v.uninit = false
			return rhs, true
		}
		if ast.IsPropertyAccessExpression(be.Left) {
			pa := be.Left.AsPropertyAccessExpression()
			if !ast.IsIdentifier(pa.Name()) && pa.Name().Kind != ast.KindPrivateIdentifier {
				return 0, false
			}
			recv, ok := f.lowerExpr(pa.Expression, depth+1)
			if !ok {
				return 0, false
			}
			if pa.Name().Kind == ast.KindPrivateIdentifier {
				recv = f.resolvePrivateRecv(recv)
			}
			pt, pf, ok := f.c.arena.lookupProp(recv, f.c.internKey(pa.Name().Text()), 32)
			if ok && pf&flagReadonly != 0 && int(recv) < len(f.c.arena.kinds) && f.c.arena.kinds[recv] == tkIntersection {
				ist, icnt := f.c.arena.dataA[recv], f.c.arena.dataB[recv]
				kid := f.c.internKey(pa.Name().Text())
				for ii := uint32(0); ii < icnt; ii++ {
					if mt, mf, okM := f.c.arena.lookupProp(f.c.arena.elems[ist+ii], kid, 32); okM && mf&flagReadonly == 0 {
						pt = f.c.addIntersection(pt, mt)
						pf &^= flagReadonly
						break
					}
				}
			}
			if !ok {
				if privRecv := f.resolvePrivateRecv(recv); privRecv != recv {
					pt, pf, ok = f.c.arena.lookupProp(privRecv, f.c.internKey(pa.Name().Text()), 32)
				}
			}
			if !ok && int(recv) < len(f.c.arena.kinds) && f.c.arena.kinds[recv] == tkUnion {
				if upt, okU := f.c.lookupProp(recv, pa.Name().Text()); okU {
					pt, pf, ok = upt, 0, true
				}
			}
			if !ok && pa.Name().Text() == "toString" && int(recv) < len(f.c.arena.kinds) {
				rk := f.c.arena.kinds[recv]
				if rk == tkRecord || rk == tkNominal || rk == tkIntersection || rk == tkArray || rk == tkTuple {
					pt, pf, ok = f.c.addFuncType(nil, 0, f.c.tString, false), 0, true
				}
			}
			if !ok && pa.Name().Text() == "length" && int(recv) < len(f.c.arena.kinds) && f.c.arena.kinds[recv] == tkArray && f.c.arena.flags[recv]&flagReadonly == 0 {
				pt, pf, ok = f.c.tNumber, 0, true
			}
			if ast.IsIdentifier(pa.Expression) {
				if v := f.vars[pa.Expression.Text()]; v != nil && v.declTID != recv {
					strippedDecl := f.c.stripNullish(v.declTID, irMaskNullish)
					if !ok || f.c.arena.kinds[strippedDecl] == tkRecord || f.c.arena.kinds[strippedDecl] == tkNominal {
						declBase := v.declTID
						if f.c.stripNullish(recv, irMaskNullish) == recv {
							declBase = strippedDecl
						}
						if dt, df, found := f.c.arena.lookupProp(declBase, f.c.internKey(pa.Name().Text()), 32); found {
							pt, pf, ok = dt, df, true
						}
					}
				}
			}
			if ok && pf&flagOptional == 0 && f.c.arena.kinds[pt] == tkFunction && f.c.arena.flags[pt]&flagMethod != 0 {
				if resolved, found := f.c.lookupProp(recv, pa.Name().Text()); found {
					pt = resolved
				}
			}
			if !ok && int(recv) < len(f.c.arena.kinds) && f.c.arena.kinds[recv] == tkFunction && pa.Name().Text() == "prototype" {
				pt, pf, ok = f.c.tAny, 0, true
			}
			if !ok && ast.IsIdentifier(pa.Expression) {
				if v := f.vars[pa.Expression.Text()]; v != nil && v.expandoFn && !v.mutable && int(recv) < len(f.c.arena.kinds) {
					isFn := f.c.arena.kinds[recv] == tkFunction
					if !isFn && f.c.arena.kinds[recv] == tkIntersection {
						ist, icnt := f.c.arena.dataA[recv], f.c.arena.dataB[recv]
						for ii := uint32(0); ii < icnt; ii++ {
							m := f.c.arena.elems[ist+ii]
							if int(m) < len(f.c.arena.kinds) && f.c.arena.kinds[m] == tkFunction {
								isFn = true
								break
							}
						}
					}
					if isFn {
						rhs, okR := f.lowerExpr(be.Right, depth+1)
						if !okR {
							return 0, false
						}
						propKey := f.c.internKey(pa.Name().Text())
						// Merge expando properties into a single tkRecord alongside tkFunction so
						// multi-property expandos (e.g. `fn.cancel = ...; fn.flush = ...`) satisfy `Fn & { cancel; flush }`.
						var fnParts []uint32
						var pKeys, pTIDs []uint32
						var pFlags []uint8
						var collectFnExpando func(t uint32)
						collectFnExpando = func(t uint32) {
							if int(t) >= len(f.c.arena.kinds) {
								return
							}
							switch f.c.arena.kinds[t] {
							case tkIntersection:
								ist, icnt := f.c.arena.dataA[t], f.c.arena.dataB[t]
								for ii := uint32(0); ii < icnt; ii++ {
									collectFnExpando(f.c.arena.elems[ist+ii])
								}
							case tkRecord:
								rst, rcnt := f.c.arena.dataA[t], f.c.arena.dataB[t]
								for ri := uint32(0); ri < rcnt; ri++ {
									pKeys = append(pKeys, f.c.arena.propKeys[rst+ri])
									pTIDs = append(pTIDs, f.c.arena.propTypes[rst+ri])
									pFlags = append(pFlags, f.c.arena.propFlags[rst+ri])
								}
							default:
								fnParts = append(fnParts, t)
							}
						}
						collectFnExpando(v.declTID)
						pKeys = append(pKeys, propKey)
						pTIDs = append(pTIDs, rhs)
						pFlags = append(pFlags, 0)
						expRec := f.c.addRecordKeys(pKeys, pTIDs, pFlags)
						merged := f.c.addIntersection(append(fnParts, expRec)...)
						v.declTID = merged
						v.flowTID = merged
						return rhs, true
					}
				}
			}
			if !ok || (pf&flagReadonly != 0 && !f.inCtor && !f.c.suppressesDiagnostic(be.Left, true)) {
				return 0, false
			}
			if pf&flagOptional != 0 {
				pt = f.c.addUnion(pt, f.c.tUndefined)
			}
			var rhs uint32
			rhsOK := false
			if be.Right.Kind == ast.KindArrayLiteralExpression && int(pt) < len(f.c.arena.kinds) && f.c.arena.kinds[pt] == tkTuple {
				elems := be.Right.AsArrayLiteralExpression().Elements.Nodes
				tupTIDs := make([]uint32, 0, len(elems))
				allOK := true
				for _, el := range elems {
					if el.Kind == ast.KindSpreadElement {
						allOK = false
						break
					}
					et, okE := f.lowerExpr(el, depth+1)
					if !okE {
						allOK = false
						break
					}
					tupTIDs = append(tupTIDs, et)
				}
				if allOK {
					tStart := uint32(len(f.c.arena.elems))
					f.c.arena.elems = append(f.c.arena.elems, tupTIDs...)
					rhs = f.c.arena.addNode(tkTuple, 0, 0, tStart, uint32(len(tupTIDs)))
					rhsOK = true
				}
			}
			if !rhsOK {
				if be.Right.Kind == ast.KindFunctionExpression && f.thisTID == 0 {
					prevThis := f.thisTID
					f.thisTID = recv
					rhs, rhsOK = f.lowerExprWithHint(be.Right, pt, depth+1)
					f.thisTID = prevThis
				} else {
					rhs, rhsOK = f.lowerExprWithHint(be.Right, pt, depth+1)
				}
			}
			if !rhsOK {
				return 0, false
			}
			allowNever := uint32(0)
			if rhs == f.c.tNever {
				rn := be.Right
				for rn != nil && rn.Kind == ast.KindParenthesizedExpression {
					rn = rn.Expression()
				}
				if rn != nil && rn.Kind == ast.KindAsExpression && rn.Type() != nil && rn.Type().Kind == ast.KindNeverKeyword {
					allowNever = 1
				}
			}
			if !f.c.arena.isSubtype(rhs, pt, 32) && f.c.suppressesDiagnostic(be.Left, true) {
				if key := propAccessKey(be.Left); key != "" {
					delete(f.propNarrows, key)
				}
				return rhs, true
			}
			if f.c.arena.kinds[rhs] == tkFunction && f.c.arena.kinds[pt] == tkIntersection && !f.c.arena.isSubtype(rhs, pt, 32) && f.c.compatibleOverloads(rhs, pt, 0) {
				f.setPropNarrow(propAccessKey(be.Left), rhs)
				return rhs, true
			}
			f.prog.emit(opCheckSubtype, rhs, pt, allowNever)
			if key := propAccessKey(be.Left); key != "" {
				if pt == f.c.tUnknown || pt == f.c.tAny || (be.Right.Kind == ast.KindObjectLiteralExpression && len(be.Right.Properties()) == 0 && f.c.arena.kinds[pt] == tkRecord) {
					delete(f.propNarrows, key)
				} else {
					narrowVal := rhs
					if be.Right.Kind == ast.KindNewExpression {
						if nonNullPT := f.c.stripNullish(pt, irMaskNullish); nonNullPT != pt && nonNullPT != f.c.tNever && f.c.arena.isSubtype(rhs, nonNullPT, 32) {
							narrowVal = nonNullPT
						}
					}
					f.setPropNarrow(key, narrowVal)
				}
			}
			return rhs, true
		}
		if ast.IsElementAccessExpression(be.Left) {
			ea := be.Left.AsElementAccessExpression()
			obj, ok1 := f.lowerExpr(ea.Expression, depth+1)
			idx, ok2 := f.lowerExpr(ea.ArgumentExpression, depth+1)
			if !ok1 || !ok2 {
				return 0, false
			}
			if ast.IsIdentifier(ea.Expression) {
				if v := f.vars[ea.Expression.Text()]; v != nil && v.isEvolving && f.c.arena.isSubtype(idx, f.c.tNumber, 32) {
					rhs, okR := f.lowerExpr(be.Right, depth+1)
					if !okR {
						return 0, false
					}
					at := rhs
					if int(at) < len(f.c.arena.kinds) && f.c.arena.kinds[at] == tkLiteral {
						switch f.c.arena.masks[at] {
						case irMaskString:
							at = f.c.tString
						case irMaskNumber:
							at = f.c.tNumber
						case irMaskBoolean:
							at = f.c.tBoolean
						}
					}
					if v.evolvingElem == 0 || v.evolvingElem == f.c.tNever {
						v.evolvingElem = at
					} else {
						v.evolvingElem = f.c.addUnion(v.evolvingElem, at)
					}
					arrT := f.c.arena.addNode(tkArray, 0, 0, v.evolvingElem, 0)
					v.flowTID = arrT
					f.prog.emit(opNarrow, v.slot, arrT, 0)
					return rhs, true
				}
			}
			el, pf, ok := f.c.checkIndexDist(obj, idx, 0)
		if !ok && int(idx) < len(f.c.arena.kinds) && f.c.arena.kinds[idx] == tkTypeParam {
			if con := f.c.arena.dataB[idx]; con != invalidIRID && con != f.c.tUnknown {
				el, pf, ok = f.c.checkIndexDist(obj, con, 0)
			}
		}
			if !ok && ast.IsPropertyAccessExpression(ea.ArgumentExpression) {
				spa := ea.ArgumentExpression.AsPropertyAccessExpression()
				if ast.IsIdentifier(spa.Expression) && ast.IsIdentifier(spa.Name()) {
					el, pf, ok = f.c.arena.lookupProp(obj, f.c.internKey("sym:"+spa.Expression.Text()+"."+spa.Name().Text()), 32)
				}
			} else if !ok && ast.IsIdentifier(ea.ArgumentExpression) {
				if idx == f.c.tSymbol {
					el, pf, ok = f.c.arena.lookupProp(obj, f.c.internKey("sym:"+ea.ArgumentExpression.Text()), 32)
				} else if int(idx) < len(f.c.arena.kinds) && f.c.arena.kinds[idx] == tkIntersection {
					el, pf, ok = f.c.arena.lookupProp(obj, f.c.internKey("sym:"+ea.ArgumentExpression.Text()), 32)
					if !ok {
						ist, icnt := f.c.arena.dataA[idx], f.c.arena.dataB[idx]
						for ii := uint32(0); ii < icnt && !ok; ii++ {
							im := f.c.arena.elems[ist+ii]
							if int(im) < len(f.c.arena.kinds) && f.c.arena.kinds[im] == tkLiteral {
								el, pf, ok = f.c.checkIndexDist(obj, im, 0)
							}
						}
					}
				}
			}
			if !ok || pf&flagReadonly != 0 {
				return 0, false
			}
			rhs, ok := f.lowerExprWithHint(be.Right, el, depth+1)
			if !ok {
				return 0, false
			}
			allowNever := uint32(0)
			if rhs == f.c.tNever {
				rn := be.Right
				for rn != nil && rn.Kind == ast.KindParenthesizedExpression {
					rn = rn.Expression()
				}
				if rn != nil && rn.Kind == ast.KindAsExpression && rn.Type() != nil && rn.Type().Kind == ast.KindNeverKeyword {
					allowNever = 1
				}
			}
			if rhs == f.c.tNever && el == f.c.tNever {
				allowNever = 1
				f.c.suppressesLine(be.Left)
			}
			if !f.c.arena.isSubtype(rhs, el, 32) && f.c.suppressesLine(be.Left) {
				if key := propAccessKey(be.Left); key != "" {
					delete(f.propNarrows, key)
				}
				return rhs, true
			}
			f.prog.emit(opCheckSubtype, rhs, el, allowNever)
			if key := propAccessKey(be.Left); key != "" {
				f.setPropNarrow(key, rhs)
			}
			return rhs, true
		}
		if be.Left.Kind == ast.KindArrayLiteralExpression {
			rhs, ok := f.lowerExpr(be.Right, depth+1)
			if !ok {
				return 0, false
			}
			for i, el := range be.Left.AsArrayLiteralExpression().Elements.Nodes {
				if el.Kind == ast.KindOmittedExpression {
					continue
				}
				idxTID := f.c.addNumberLiteral(string(rune('0' + i)))
				if i >= 10 {
					idxTID = f.c.tNumber
				}
				et, pf, okI := f.c.checkIndexDist(rhs, idxTID, 0)
				if !okI {
					return 0, false
				}
				if pf&flagOptional != 0 {
					et = f.c.addUnion(et, f.c.tUndefined)
				}
				if ast.IsIdentifier(el) {
					v := f.vars[el.Text()]
					if v == nil || !v.mutable {
						return 0, false
					}
					f.prog.emit(opAssign, v.slot, et, 0)
					v.flowTID = et
					v.uninit = false
				} else if ast.IsElementAccessExpression(el) {
					ea := el.AsElementAccessExpression()
					obj, ok1 := f.lowerExpr(ea.Expression, depth+1)
					idx, ok2 := f.lowerExpr(ea.ArgumentExpression, depth+1)
					if !ok1 || !ok2 {
						return 0, false
					}
					targetEl, targetPF, okT := f.c.checkIndexDist(obj, idx, 0)
					if !okT || targetPF&flagReadonly != 0 {
						return 0, false
					}
					if targetPF&flagOptional != 0 {
						targetEl = f.c.addUnion(targetEl, f.c.tUndefined)
					}
					f.prog.emit(opCheckSubtype, et, targetEl, 0)
				} else {
					return 0, false
				}
			}
			return rhs, true
		}
		if be.Left.Kind == ast.KindObjectLiteralExpression {
			rhs, ok := f.lowerExpr(be.Right, depth+1)
			if !ok {
				return 0, false
			}
			for _, prop := range be.Left.Properties() {
				var propName, targetName string
				if prop.Kind == ast.KindShorthandPropertyAssignment && ast.IsIdentifier(prop.Name()) {
					propName = prop.Name().Text()
					targetName = propName
				} else if prop.Kind == ast.KindPropertyAssignment && ast.IsIdentifier(prop.Name()) && ast.IsIdentifier(prop.Initializer()) {
					propName = prop.Name().Text()
					targetName = prop.Initializer().Text()
				} else {
					return 0, false
				}
				v := f.vars[targetName]
				if v == nil || !v.mutable {
					return 0, false
				}
				pt, okP := f.c.lookupProp(rhs, propName)
				if !okP {
					return 0, false
				}
				f.prog.emit(opAssign, v.slot, pt, 0)
				v.flowTID = pt
				v.uninit = false
			}
			return rhs, true
		}
		return 0, false
	}
	if op == ast.KindPlusEqualsToken || op == ast.KindMinusEqualsToken || op == ast.KindAsteriskEqualsToken ||
		op == ast.KindSlashEqualsToken || op == ast.KindPercentEqualsToken || op == ast.KindBarEqualsToken ||
		op == ast.KindAmpersandEqualsToken || op == ast.KindCaretEqualsToken ||
		op == ast.KindLessThanLessThanEqualsToken || op == ast.KindGreaterThanGreaterThanEqualsToken ||
		op == ast.KindGreaterThanGreaterThanGreaterThanEqualsToken || op == ast.KindAsteriskAsteriskEqualsToken {
		rhs, ok := f.lowerExpr(be.Right, depth+1)
		if !ok {
			return 0, false
		}
		if ast.IsPropertyAccessExpression(be.Left) {
			pa := be.Left.AsPropertyAccessExpression()
			objT, okO := f.lowerExpr(pa.Expression, depth+1)
			if !okO {
				return 0, false
			}
			pt, fl, okP := f.c.arena.lookupProp(objT, f.c.internKey(pa.Name().Text()), 32)
			if !okP || fl&flagReadonly != 0 {
				return 0, false
			}
			res := rhs
			if op == ast.KindPlusEqualsToken {
				if !f.c.arena.checkBinaryOp(bopAdd, pt, rhs, 32) {
					return 0, false
				}
				if int(pt) < len(f.c.arena.masks) && f.c.arena.masks[pt] == irMaskString {
					res = f.c.tString
				} else {
					res = f.c.tNumber
				}
			} else {
				if !f.c.arena.checkBinaryOp(bopArith, pt, rhs, 32) {
					return 0, false
				}
				res = f.c.tNumber
			}
			if !f.c.arena.isSubtype(res, pt, 32) {
				return 0, false
			}
			return res, true
		}
		lhsExpr := ast.SkipParentheses(be.Left)
		if lhsExpr.Kind == ast.KindAsExpression {
			lhsT, okL := f.lowerExpr(lhsExpr, depth+1)
			if !okL {
				return 0, false
			}
			res := rhs
			if op == ast.KindPlusEqualsToken {
				if !f.c.arena.checkBinaryOp(bopAdd, lhsT, rhs, 32) {
					return 0, false
				}
				if (int(lhsT) < len(f.c.arena.masks) && f.c.arena.masks[lhsT] == irMaskString) ||
					(int(rhs) < len(f.c.arena.masks) && f.c.arena.masks[rhs] == irMaskString) {
					res = f.c.tString
				} else if f.c.arena.isSubtype(lhsT, f.c.tBigInt, 16) && f.c.arena.isSubtype(rhs, f.c.tBigInt, 16) {
					res = f.c.tBigInt
				} else {
					res = f.c.tNumber
				}
			} else {
				if !f.c.arena.checkBinaryOp(bopArith, lhsT, rhs, 32) {
					return 0, false
				}
				res = f.c.tNumber
			}
			return res, true
		}
		if ast.IsElementAccessExpression(be.Left) {
			ea := be.Left.AsElementAccessExpression()
			obj, ok1 := f.lowerExpr(ea.Expression, depth+1)
			idx, ok2 := f.lowerExpr(ea.ArgumentExpression, depth+1)
			if !ok1 || !ok2 {
				return 0, false
			}
			el, pf, ok := f.c.checkIndexDist(obj, idx, 0)
		if !ok && int(idx) < len(f.c.arena.kinds) && f.c.arena.kinds[idx] == tkTypeParam {
			if con := f.c.arena.dataB[idx]; con != invalidIRID && con != f.c.tUnknown {
				el, pf, ok = f.c.checkIndexDist(obj, con, 0)
			}
		}
			if !ok || pf&flagReadonly != 0 {
				return 0, false
			}
			res := rhs
			if op == ast.KindPlusEqualsToken {
				if !f.c.arena.checkBinaryOp(bopAdd, el, rhs, 32) {
					return 0, false
				}
				if el == f.c.tAny || rhs == f.c.tAny {
					res = f.c.tAny
				} else if (int(el) < len(f.c.arena.masks) && f.c.arena.masks[el] == irMaskString) ||
					(int(rhs) < len(f.c.arena.masks) && f.c.arena.masks[rhs] == irMaskString) {
					res = f.c.tString
				} else if f.c.arena.isSubtype(el, f.c.tBigInt, 16) && f.c.arena.isSubtype(rhs, f.c.tBigInt, 16) {
					res = f.c.tBigInt
				} else {
					res = f.c.tNumber
				}
			} else {
				if !f.c.arena.checkBinaryOp(bopArith, el, rhs, 32) {
					return 0, false
				}
				if f.c.arena.isSubtype(el, f.c.tBigInt, 16) && f.c.arena.isSubtype(rhs, f.c.tBigInt, 16) {
					res = f.c.tBigInt
				} else {
					res = f.c.tNumber
				}
			}
			f.prog.emit(opCheckSubtype, res, el, 0)
			return res, true
		}
		if !ast.IsIdentifier(be.Left) {
			return 0, false
		}
		v := f.vars[be.Left.Text()]
		if v == nil {
			if modTID, okM := f.c.moduleVals[be.Left.Text()]; okM && f.c.moduleMutable[be.Left.Text()] {
				rhs, ok := f.lowerExprWithHint(be.Right, modTID, depth+1)
				if !ok {
					return 0, false
				}
				f.prog.emit(opCheckSubtype, rhs, modTID, 0)
				if op == ast.KindBarBarEqualsToken || op == ast.KindQuestionQuestionEqualsToken {
					narrowed := f.c.addUnion(f.c.stripNullish(modTID, irMaskNullish), rhs)
					f.setPropNarrow(be.Left.Text(), narrowed)
					return narrowed, true
				}
				return modTID, true
			}
			return 0, false
		}
		if !v.mutable {
			return 0, false
		}
		res := rhs
		if op == ast.KindPlusEqualsToken {
			if !f.c.arena.checkBinaryOp(bopAdd, v.flowTID, rhs, 32) {
				return 0, false
			}
			if int(v.flowTID) < len(f.c.arena.masks) && f.c.arena.masks[v.flowTID] == irMaskString {
				res = f.c.tString
			} else if f.c.arena.isSubtype(v.flowTID, f.c.tBigInt, 16) && f.c.arena.isSubtype(rhs, f.c.tBigInt, 16) {
				res = f.c.tBigInt
			} else {
				res = f.c.tNumber
			}
		} else if op == ast.KindQuestionQuestionEqualsToken || op == ast.KindBarBarEqualsToken {
			res = f.c.addUnion(f.c.stripNullish(v.flowTID, irMaskNullish), rhs)
		} else if op == ast.KindAmpersandAmpersandEqualsToken {
			res = f.c.addUnion(v.flowTID, rhs)
		} else {
			if !f.c.arena.checkBinaryOp(bopArith, v.flowTID, rhs, 32) {
				return 0, false
			}
			if f.c.arena.isSubtype(v.flowTID, f.c.tBigInt, 16) && f.c.arena.isSubtype(rhs, f.c.tBigInt, 16) {
				res = f.c.tBigInt
			} else {
				res = f.c.tNumber
			}
		}
		f.prog.emit(opAssign, v.slot, res, 0)
		v.flowTID = res
		return res, true
	}
	if op == ast.KindQuestionQuestionEqualsToken || op == ast.KindBarBarEqualsToken || op == ast.KindAmpersandAmpersandEqualsToken {
		if ast.IsPropertyAccessExpression(be.Left) {
			pa := be.Left.AsPropertyAccessExpression()
			if !ast.IsIdentifier(pa.Name()) && pa.Name().Kind != ast.KindPrivateIdentifier {
				return 0, false
			}
			recv, ok := f.lowerExpr(pa.Expression, depth+1)
			if !ok {
				return 0, false
			}
			if pa.Name().Kind == ast.KindPrivateIdentifier {
				recv = f.resolvePrivateRecv(recv)
			}
			pt, pf, ok := f.c.arena.lookupProp(recv, f.c.internKey(pa.Name().Text()), 32)
			if ok && pf&flagReadonly != 0 && int(recv) < len(f.c.arena.kinds) && f.c.arena.kinds[recv] == tkIntersection {
				ist, icnt := f.c.arena.dataA[recv], f.c.arena.dataB[recv]
				kid := f.c.internKey(pa.Name().Text())
				for ii := uint32(0); ii < icnt; ii++ {
					if mt, mf, okM := f.c.arena.lookupProp(f.c.arena.elems[ist+ii], kid, 32); okM && mf&flagReadonly == 0 {
						pt = f.c.addIntersection(pt, mt)
						pf &^= flagReadonly
						break
					}
				}
			}
			if !ok {
				if privRecv := f.resolvePrivateRecv(recv); privRecv != recv {
					pt, pf, ok = f.c.arena.lookupProp(privRecv, f.c.internKey(pa.Name().Text()), 32)
				}
			}
			if !ok && int(recv) < len(f.c.arena.kinds) && f.c.arena.kinds[recv] == tkUnion {
				if upt, okU := f.c.lookupProp(recv, pa.Name().Text()); okU {
					pt, pf, ok = upt, 0, true
				}
			}
			if !ok && pa.Name().Text() == "toString" && int(recv) < len(f.c.arena.kinds) {
				rk := f.c.arena.kinds[recv]
				if rk == tkRecord || rk == tkNominal || rk == tkIntersection || rk == tkArray || rk == tkTuple {
					pt, pf, ok = f.c.addFuncType(nil, 0, f.c.tString, false), 0, true
				}
			}
			if !ok && int(recv) < len(f.c.arena.kinds) && f.c.arena.kinds[recv] == tkFunction && pa.Name().Text() == "prototype" {
				pt, pf, ok = f.c.tAny, 0, true
			}
			if !ok || (pf&flagReadonly != 0 && !f.inCtor && !f.c.suppressesDiagnostic(be.Left, true)) {
				return 0, false
			}
			if pf&flagOptional != 0 {
				pt = f.c.addUnion(pt, f.c.tUndefined)
			}
			rhs, ok := f.lowerExprWithHint(be.Right, f.c.stripNullish(pt, irMaskNullish), depth+1)
			if !ok {
				return 0, false
			}
			allowNever := uint32(0)
			if rhs == f.c.tNever {
				rn := be.Right
				for rn != nil && rn.Kind == ast.KindParenthesizedExpression {
					rn = rn.Expression()
				}
				if rn != nil && rn.Kind == ast.KindAsExpression && rn.Type() != nil && rn.Type().Kind == ast.KindNeverKeyword {
					allowNever = 1
				}
			}
			if !f.c.arena.isSubtype(rhs, pt, 32) && f.c.suppressesLine(be.Left) {
				if key := propAccessKey(be.Left); key != "" {
					f.setPropNarrow(key, rhs)
				}
				return rhs, true
			}
			f.prog.emit(opCheckSubtype, rhs, pt, allowNever)
			if op == ast.KindAmpersandAmpersandEqualsToken {
				return f.c.addUnion(pt, rhs), true
			}
			stripped := f.c.stripNullish(pt, irMaskNullish)
			res := f.c.addUnion(stripped, rhs)
			if stripped != f.c.tNever && f.c.arena.isSubtype(rhs, stripped, 16) {
				res = stripped
			}
			if key := propAccessKey(be.Left); key != "" {
				f.setPropNarrow(key, res)
			}
			return res, true
		}
		if ast.IsElementAccessExpression(be.Left) {
			ea := be.Left.AsElementAccessExpression()
			obj, ok1 := f.lowerExpr(ea.Expression, depth+1)
			idx, ok2 := f.lowerExpr(ea.ArgumentExpression, depth+1)
			if !ok1 || !ok2 {
				return 0, false
			}
			el, pf, ok := f.c.checkIndexDist(obj, idx, 0)
		if !ok && int(idx) < len(f.c.arena.kinds) && f.c.arena.kinds[idx] == tkTypeParam {
			if con := f.c.arena.dataB[idx]; con != invalidIRID && con != f.c.tUnknown {
				el, pf, ok = f.c.checkIndexDist(obj, con, 0)
			}
		}
			if !ok || pf&flagReadonly != 0 {
				return 0, false
			}
			rhs, ok := f.lowerExprWithHint(be.Right, el, depth+1)
			if !ok {
				return 0, false
			}
			allowNever := uint32(0)
			if rhs == f.c.tNever {
				rn := be.Right
				for rn != nil && rn.Kind == ast.KindParenthesizedExpression {
					rn = rn.Expression()
				}
				if rn != nil && rn.Kind == ast.KindAsExpression && rn.Type() != nil && rn.Type().Kind == ast.KindNeverKeyword {
					allowNever = 1
				}
			}
			if rhs == f.c.tNever && el == f.c.tNever {
				allowNever = 1
				f.c.suppressesLine(be.Left)
			}
			if !f.c.arena.isSubtype(rhs, el, 32) && f.c.suppressesLine(be.Left) {
				if key := propAccessKey(be.Left); key != "" {
					delete(f.propNarrows, key)
				}
				return rhs, true
			}
			f.prog.emit(opCheckSubtype, rhs, el, allowNever)
			if op == ast.KindAmpersandAmpersandEqualsToken {
				return f.c.addUnion(el, rhs), true
			}
			stripped := f.c.stripNullish(el, irMaskNullish)
			if stripped != f.c.tNever && f.c.arena.isSubtype(rhs, stripped, 16) {
				return stripped, true
			}
			return f.c.addUnion(stripped, rhs), true
		}
		if !ast.IsIdentifier(be.Left) {
			return 0, false
		}
		v := f.vars[be.Left.Text()]
		if v == nil {
			if modTID, okM := f.c.moduleVals[be.Left.Text()]; okM && f.c.moduleMutable[be.Left.Text()] {
				rhs, ok := f.lowerExprWithHint(be.Right, modTID, depth+1)
				if !ok {
					return 0, false
				}
				f.prog.emit(opCheckSubtype, rhs, modTID, 0)
				if op == ast.KindBarBarEqualsToken || op == ast.KindQuestionQuestionEqualsToken {
					narrowed := f.c.addUnion(f.c.stripNullish(modTID, irMaskNullish), rhs)
					f.setPropNarrow(be.Left.Text(), narrowed)
					return narrowed, true
				}
				return modTID, true
			}
			return 0, false
		}
		if !v.mutable {
			return 0, false
		}
		rhsHint := v.flowTID
		if op != ast.KindAmpersandAmpersandEqualsToken {
			rhsHint = f.c.stripNullish(v.flowTID, irMaskNullish)
		}
		rhs, ok := f.lowerExprWithHint(be.Right, rhsHint, depth+1)
		if !ok {
			return 0, false
		}
		var res uint32
		if op == ast.KindAmpersandAmpersandEqualsToken {
			res = f.c.addUnion(v.flowTID, rhs)
		} else {
			stripped := f.c.stripNullish(v.flowTID, irMaskNullish)
			if stripped != f.c.tNever && f.c.arena.isSubtype(rhs, stripped, 16) {
				res = stripped
			} else {
				res = f.c.addUnion(stripped, rhs)
			}
		}
		f.prog.emit(opAssign, v.slot, rhs, 0)
		f.prog.emit(opNarrow, v.slot, res, 0)
		v.flowTID = res
		return res, true
	}

	lt, ok1 := f.lowerExpr(be.Left, depth+1)
	if !ok1 {
		return 0, false
	}
	// Short-circuit narrowing for && and ||
	var rt uint32
	var ok2 bool
	if op == ast.KindAmpersandAmpersandToken {
		before := f.cloneFlow()
		f.applyPositiveNarrow(be.Left)
		rt, ok2 = f.lowerExpr(be.Right, depth+1)
		f.restoreFlow(before)
	} else if op == ast.KindBarBarToken {
		before := f.cloneFlow()
		f.applyNegatedNarrow(be.Left)
		rhs := ast.SkipParentheses(be.Right)
		if lhs := f.c.stripNullish(lt, irMaskNullish); f.c.arena.kinds[lhs] == tkFunction && (rhs.Kind == ast.KindArrowFunction || rhs.Kind == ast.KindFunctionExpression) {
			rt, ok2 = f.lowerExprWithHint(rhs, lhs, depth+1)
		} else {
			rt, ok2 = f.lowerExpr(be.Right, depth+1)
		}
		f.restoreFlow(before)
	} else {
		rt, ok2 = f.lowerExpr(be.Right, depth+1)
	}
	if !ok2 {
		return 0, false
	}
	switch op {
	case ast.KindAmpersandAmpersandToken:
		return rt, true
	case ast.KindBarBarToken, ast.KindQuestionQuestionToken:
		lhs := f.c.stripNullish(lt, irMaskNullish)
		if op == ast.KindBarBarToken && lhs == f.c.tBoolean {
			lhs = f.c.addBoolLiteral(true)
		}
		if lhs == f.c.tAny || rt == f.c.tAny {
			return f.c.tAny, true
		}
		if lhs == lt && f.c.arena.kinds[lt] == tkUnion {
			allObjects := true
			for i := uint32(0); i < f.c.arena.dataB[lt]; i++ {
				switch f.c.arena.kinds[f.c.arena.elems[f.c.arena.dataA[lt]+i]] {
				case tkRecord, tkTuple, tkArray, tkFunction:
				default:
					allObjects = false
				}
			}
			if allObjects {
				return lt, true
			}
		}
		if lhs == lt {
			u := lt
			for d := 0; d < 6 && int(u) < len(f.c.arena.kinds) && f.c.arena.kinds[u] == tkNominal && f.c.arena.flags[u]&flagAlias != 0 && f.c.arena.dataB[u] != invalidIRID; d++ {
				u = f.c.arena.dataB[u]
			}
			if int(u) < len(f.c.arena.kinds) {
				switch f.c.arena.kinds[u] {
				case tkFunction, tkRecord, tkArray, tkTuple, tkIntersection:
					return lt, true
				}
			}
		}
		if f.c.arena.kinds[lhs] == tkFunction && f.c.arena.kinds[rt] == tkFunction && f.c.arena.isSubtype(rt, lhs, 32) && f.c.arena.isSubtype(lhs, rt, 32) {
			return lhs, true
		}
		hasFnMember := func(t uint32) bool {
			if int(t) >= len(f.c.arena.kinds) {
				return false
			}
			if f.c.arena.kinds[t] == tkFunction {
				return true
			}
			if f.c.arena.kinds[t] == tkUnion {
				st, cnt := f.c.arena.dataA[t], f.c.arena.dataB[t]
				for i := uint32(0); i < cnt; i++ {
					m := f.c.arena.elems[st+i]
					if int(m) < len(f.c.arena.kinds) && f.c.arena.kinds[m] == tkFunction {
						return true
					}
				}
			}
			return false
		}
		if !hasFnMember(lhs) && !hasFnMember(rt) {
			if f.c.arena.isSubtype(rt, lhs, 16) {
				return lhs, true
			}
		}
		if int(rt) < len(f.c.arena.kinds) && f.c.arena.kinds[rt] == tkArray && f.c.arena.dataA[rt] == f.c.tNever &&
			int(lhs) < len(f.c.arena.kinds) && f.c.arena.kinds[lhs] == tkRecord && f.c.arena.dataB[lhs] == 1 &&
			f.c.arena.propKeys[f.c.arena.dataA[lhs]] == keyIndexNumber {
			return lhs, true
		}
		if !hasFnMember(lhs) && !hasFnMember(rt) {
			if f.c.arena.kinds[rt] == tkRecord && f.c.arena.dataB[rt] == 0 && lhs != f.c.tNever {
				return f.c.addUnion(lhs, rt), true
			}
			if f.c.arena.isSubtype(lhs, rt, 16) {
				return rt, true
			}
		}
		return f.c.addUnion(lhs, rt), true
	case ast.KindEqualsEqualsEqualsToken, ast.KindExclamationEqualsEqualsToken,
		ast.KindEqualsEqualsToken, ast.KindExclamationEqualsToken:
		if lt != f.c.tUndefined && lt != f.c.tNull && rt != f.c.tUndefined && rt != f.c.tNull {
			effL, effR := lt, rt
			if int(effL) < len(f.c.arena.kinds) && f.c.arena.kinds[effL] == tkTypeParam && f.c.arena.dataB[effL] != invalidIRID && f.c.arena.dataB[effL] != f.c.tUnknown {
				effL = f.c.arena.dataB[effL]
			}
			if int(effR) < len(f.c.arena.kinds) && f.c.arena.kinds[effR] == tkTypeParam && f.c.arena.dataB[effR] != invalidIRID && f.c.arena.dataB[effR] != f.c.tUnknown {
				effR = f.c.arena.dataB[effR]
			}
			if !f.c.arena.checkBinaryOp(bopEq, effL, effR, 32) {
				isCallableAny := func(tid uint32) bool {
					t := f.c.stripNullish(tid, irMaskNullish)
					if int(t) >= len(f.c.arena.kinds) {
						return false
					}
					if f.c.arena.kinds[t] == tkFunction {
						return true
					}
					if f.c.arena.kinds[t] == tkRecord || f.c.arena.kinds[t] == tkNominal {
						if f.c.arena.kinds[t] == tkNominal {
							nomID := f.c.arena.dataA[t]
							if (f.c.nominals["MapCtor"] != 0 && nomID == f.c.nominals["MapCtor"]) ||
								(f.c.nominals["SetCtor"] != 0 && nomID == f.c.nominals["SetCtor"]) ||
								(f.c.nominals["WeakMapCtor"] != 0 && nomID == f.c.nominals["WeakMapCtor"]) ||
								(f.c.nominals["WeakSetCtor"] != 0 && nomID == f.c.nominals["WeakSetCtor"]) {
								return true
							}
						}
						if _, okN := f.c.lookupProp(t, "__new"); okN {
							return true
						}
						if _, okC := f.c.lookupProp(t, "__call"); okC {
							return true
						}
					}
					if f.c.arena.kinds[t] == tkIntersection {
						ist, icnt := f.c.arena.dataA[t], f.c.arena.dataB[t]
						for ii := uint32(0); ii < icnt; ii++ {
							m := f.c.arena.elems[ist+ii]
							if int(m) < len(f.c.arena.kinds) && f.c.arena.kinds[m] == tkFunction {
								return true
							}
						}
					}
					return false
				}
				if !(isCallableAny(effL) && isCallableAny(effR)) {
					irTrace(f.c.file, "binary eq rejected: %d vs %d", lt, rt)
					return 0, false
				}
			}
		}
		return f.c.tBoolean, true
	case ast.KindLessThanToken, ast.KindLessThanEqualsToken,
		ast.KindGreaterThanToken, ast.KindGreaterThanEqualsToken:
		if !f.c.arena.checkBinaryOp(bopRel, lt, rt, 32) {
			// In TypeScript, relational operators (<, <=, >, >=) allow Date (via valueOf(): number) and
			// unions/type params of comparable types (string | number | bigint | boolean | Date).
			var coerceRel func(tid uint32, d int) uint32
			coerceRel = func(tid uint32, d int) uint32 {
				if d > 4 || int(tid) >= len(f.c.arena.kinds) {
					return tid
				}
				switch f.c.arena.kinds[tid] {
				case tkTypeParam:
					if con := f.c.arena.dataB[tid]; con != invalidIRID && con != f.c.tUnknown {
						return coerceRel(con, d+1)
					}
				case tkNominal:
					if f.c.nominals["Date"] != 0 && f.c.arena.dataA[tid] == f.c.nominals["Date"] {
						return f.c.tNumber
					}
				case tkUnion:
					st, cnt := f.c.arena.dataA[tid], f.c.arena.dataB[tid]
					if cnt > 0 {
						ms := make([]uint32, cnt)
						changed := false
						for i := uint32(0); i < cnt; i++ {
							m := f.c.arena.elems[st+i]
							cm := coerceRel(m, d+1)
							if cm != m {
								changed = true
							}
							ms[i] = cm
						}
						if changed {
							return f.c.addUnion(ms...)
						}
					}
				}
				return tid
			}
			cl, cr := coerceRel(lt, 0), coerceRel(rt, 0)
			relComparable := f.c.addUnion(f.c.tString, f.c.tNumber, f.c.tBigInt, f.c.tBoolean)
			if !f.c.arena.checkBinaryOp(bopRel, cl, cr, 32) &&
				!(f.c.arena.isSubtype(cl, relComparable, 32) && f.c.arena.isSubtype(cr, relComparable, 32)) {
				return 0, false
			}
		}
		return f.c.tBoolean, true
	case ast.KindPlusToken:
		if !f.c.arena.checkBinaryOp(bopAdd, lt, rt, 32) {
			return 0, false
		}
		if (int(lt) < len(f.c.arena.masks) && f.c.arena.masks[lt] == irMaskString) ||
			(int(rt) < len(f.c.arena.masks) && f.c.arena.masks[rt] == irMaskString) {
			return f.c.tString, true
		}
		if f.c.arena.isSubtype(lt, f.c.tBigInt, 16) && f.c.arena.isSubtype(rt, f.c.tBigInt, 16) {
			return f.c.tBigInt, true
		}
		return f.c.tNumber, true
	case ast.KindMinusToken, ast.KindAsteriskToken, ast.KindSlashToken, ast.KindPercentToken,
		ast.KindAsteriskAsteriskToken, ast.KindAmpersandToken, ast.KindBarToken, ast.KindCaretToken,
		ast.KindLessThanLessThanToken, ast.KindGreaterThanGreaterThanToken, ast.KindGreaterThanGreaterThanGreaterThanToken:
		if !f.c.arena.checkBinaryOp(bopArith, lt, rt, 32) {
			return 0, false
		}
		if f.c.arena.isSubtype(lt, f.c.tBigInt, 16) && f.c.arena.isSubtype(rt, f.c.tBigInt, 16) {
			return f.c.tBigInt, true
		}
		return f.c.tNumber, true
	case ast.KindInKeyword:
		if !f.c.arena.checkBinaryOp(bopIn, lt, rt, 32) {
			propKeyT := f.c.addUnion(f.c.tString, f.c.tNumber, f.c.tSymbol)
			if !(f.c.arena.isSubtype(lt, propKeyT, 32) && f.c.arena.isSubtype(rt, f.c.tObject, 32)) {
				irTrace(f.c.file, "binary in rejected: lt=%d (k=%d m=%x) rt=%d (k=%d m=%x)",
					lt, f.c.arena.kinds[lt], f.c.arena.masks[lt], rt, f.c.arena.kinds[rt], f.c.arena.masks[rt])
				return 0, false
			}
		}
		return f.c.tBoolean, true
	case ast.KindCommaToken:
		if _, ok := f.lowerExpr(be.Left, depth+1); !ok {
			return 0, false
		}
		return f.lowerExpr(be.Right, depth+1)
	case ast.KindInstanceOfKeyword:
		if !f.c.arena.checkBinaryOp(bopInstanceof, lt, rt, 32) {
			if newFn, _, okN := f.c.arena.lookupProp(rt, f.c.internKey("__new"), 32); !okN || !f.c.arena.checkBinaryOp(bopInstanceof, lt, newFn, 32) {
				return 0, false
			}
		}
		return f.c.tBoolean, true
	}
	return 0, false
}

func (f *irFuncCtx) lowerObjectLiteral(e *ast.Node, depth int) (uint32, bool) {
	return f.lowerObjectLiteralWithHint(e, invalidIRID, depth)
}

func (f *irFuncCtx) lowerTaggedTemplate(e *ast.Node, hint uint32, depth int) (uint32, bool) {
	tte := e.AsTaggedTemplateExpression()
	tagT, ok := f.lowerExpr(tte.Tag, depth+1)
	if !ok {
		return 0, false
	}
	tsaT, okT := f.c.lowerBuiltinTypeRef(f.c.file, "TemplateStringsArray", nil, 0)
	if !okT {
		return 0, false
	}
	argTIDs := []uint32{tsaT}
	if tte.Template.Kind == ast.KindTemplateExpression {
		for _, span := range tte.Template.AsTemplateExpression().TemplateSpans.Nodes {
			st, okS := f.lowerExpr(span.AsTemplateSpan().Expression, depth+1)
			if !okS {
				return 0, false
			}
			argTIDs = append(argTIDs, st)
		}
	}
	if tte.TypeArguments != nil {
		var args []uint32
		for _, n := range tte.TypeArguments.Nodes {
			t, ok := f.c.lowerTypeNode(f.c.file, n, 0)
			if !ok {
				return 0, false
			}
			args = append(args, t)
		}
		if call, found := f.c.lookupProp(tagT, "__call"); found {
			tagT = call
		}
		return f.checkExplicitSignature(tagT, args, argTIDs)
	}
	if rt, okC := f.c.arena.checkCall(tagT, argTIDs, 32); okC {
		if f.c.contextualTagResult(tagT, tsaT, rt, hint) {
			return hint, true
		}
		return rt, true
	}
	return f.checkCallWithCalleeTypeParams(tagT, argTIDs)
}

// 引数から推論する型変数を持たず、戻り値だけが型引数に依存するタグを扱う。
func (c *irModuleChecker) contextualTagResult(fn, template, result, hint uint32) bool {
	got, want := c.interfaceInstanceAt(result), c.interfaceInstanceAt(hint)
	if got.decl == nil || got.decl != want.decl || len(got.args) != 1 || len(want.args) != 1 {
		return false
	}
	if c.arena.kinds[fn] == tkIntersection {
		start, count := c.arena.dataA[fn], c.arena.dataB[fn]
		if count != 2 || c.arena.kinds[c.arena.elems[start+1]] != tkRecord {
			return false
		}
		fn = c.arena.elems[start]
	}
	tps := c.fnTypeParams[fn]
	if len(tps) != 1 || tps[0] != got.args[0] || c.arena.dataB[tps[0]] != invalidIRID {
		return false
	}
	start, count := c.arena.dataA[fn], c.arena.dataB[fn]
	for _, param := range c.arena.elems[start : start+count] {
		if param != template && param != c.tUnknown {
			return false
		}
	}
	return true
}

func (f *irFuncCtx) lowerExprWithHint(e *ast.Node, hintTID uint32, depth int) (uint32, bool) {
	if e == nil || depth > 24 {
		return 0, false
	}
	if hintTID == invalidIRID || int(hintTID) >= len(f.c.arena.kinds) {
		return f.lowerExpr(e, depth)
	}
	for e.Kind == ast.KindParenthesizedExpression {
		e = e.Expression()
	}
	effHint := f.c.stripNullish(hintTID, irMaskNullish)
	switch e.Kind {
	case ast.KindTaggedTemplateExpression:
		return f.lowerTaggedTemplate(e, effHint, depth)
	case ast.KindObjectLiteralExpression:
		return f.lowerObjectLiteralWithHint(e, effHint, depth+1)
	case ast.KindAwaitExpression:
		ae := e.AsAwaitExpression()
		innerHint := f.c.internNominal("Promise", invalidIRID, effHint)
		if inner, ok := f.lowerExprWithHint(ae.Expression, innerHint, depth+1); ok {
			if un, okU := f.c.unwrapPromise(inner); okU {
				return un, true
			}
			return inner, true
		}
	case ast.KindArrayLiteralExpression:
		elems := e.AsArrayLiteralExpression().Elements.Nodes
		var tupleHint uint32 = invalidIRID
		if int(effHint) < len(f.c.arena.kinds) && f.c.arena.kinds[effHint] == tkTuple && uint32(len(elems)) <= f.c.arena.dataB[effHint] {
			tupleHint = effHint
		} else if int(effHint) < len(f.c.arena.kinds) && f.c.arena.kinds[effHint] == tkUnion {
			ust, ucnt := f.c.arena.dataA[effHint], f.c.arena.dataB[effHint]
			for ui := uint32(0); ui < ucnt; ui++ {
				um := f.c.arena.elems[ust+ui]
				if int(um) < len(f.c.arena.kinds) && f.c.arena.kinds[um] == tkTuple && uint32(len(elems)) <= f.c.arena.dataB[um] {
					tupleHint = um
					break
				}
			}
		}
		if tupleHint != invalidIRID {
			tst, tcnt := f.c.arena.dataA[tupleHint], f.c.arena.dataB[tupleHint]
			hintHasRest := f.c.arena.flags[tupleHint]&flagRest != 0
			members := make([]uint32, 0, len(elems))
			allOK := true
			outIdx := uint32(0)
			resFlags := uint8(0)
			for idxEl, el := range elems {
				if el.Kind == ast.KindSpreadElement {
					st, sOK := f.lowerExpr(el.Expression(), depth+1)
					if sOK && int(st) < len(f.c.arena.kinds) && f.c.arena.kinds[st] == tkTuple && f.c.arena.flags[st]&flagRest == 0 {
						sst, scnt := f.c.arena.dataA[st], f.c.arena.dataB[st]
						for si := uint32(0); si < scnt; si++ {
							members = append(members, f.c.arena.elems[sst+si])
							outIdx++
						}
						continue
					}
					if sOK && hintHasRest && idxEl == len(elems)-1 && int(st) < len(f.c.arena.kinds) && f.c.arena.kinds[st] == tkArray {
						members = append(members, f.c.arena.dataA[st])
						resFlags |= flagRest
						continue
					}
					allOK = false
					break
				}
				var elHint uint32 = invalidIRID
				if outIdx < tcnt {
					elHint = f.c.arena.elems[tst+outIdx]
				}
				et, eOK := f.lowerExprWithHint(el, elHint, depth+1)
				if !eOK {
					allOK = false
					break
				}
				members = append(members, et)
				outIdx++
			}
			if allOK {
				st := uint32(len(f.c.arena.elems))
				f.c.arena.elems = append(f.c.arena.elems, members...)
				return f.c.arena.addNode(tkTuple, resFlags, 0, st, uint32(len(members))), true
			}
		}
		var arrHint uint32 = invalidIRID
		if int(effHint) < len(f.c.arena.kinds) && f.c.arena.kinds[effHint] == tkArray {
			arrHint = effHint
		} else if int(effHint) < len(f.c.arena.kinds) && f.c.arena.kinds[effHint] == tkUnion {
			ust, ucnt := f.c.arena.dataA[effHint], f.c.arena.dataB[effHint]
			for ui := uint32(0); ui < ucnt; ui++ {
				um := f.c.arena.elems[ust+ui]
				if int(um) < len(f.c.arena.kinds) && f.c.arena.kinds[um] == tkArray {
					arrHint = um
					break
				}
			}
		}
		if arrHint != invalidIRID && len(elems) > 0 {
			elHint := f.c.arena.dataA[arrHint]
			var memberTypes []uint32
			allOK := true
			for _, el := range elems {
				if el.Kind == ast.KindSpreadElement {
					st, sOK := f.lowerExpr(el.Expression(), depth+1)
					if !sOK {
						allOK = false
						break
					}
					if spEl := f.c.iterableElemType(st, 0); spEl != invalidIRID {
						memberTypes = append(memberTypes, spEl)
						continue
					}
					allOK = false
					break
				}
				et, eOK := f.lowerExprWithHint(el, elHint, depth+1)
				if !eOK {
					allOK = false
					break
				}
				memberTypes = append(memberTypes, et)
			}
			if allOK {
				return f.c.arena.addNode(tkArray, 0, 0, f.c.addUnion(memberTypes...), 0), true
			}
		}
		return f.lowerExpr(e, depth)
	case ast.KindConditionalExpression:
		ce := e.AsConditionalExpression()
		if _, ok := f.lowerExpr(ce.Condition, depth+1); !ok {
			return 0, false
		}
		before := f.cloneFlow()
		f.applyPositiveNarrow(ce.Condition)
		t1, ok1 := f.lowerExprWithHint(ce.WhenTrue, hintTID, depth+1)
		f.restoreFlow(before)
		f.applyNegatedNarrow(ce.Condition)
		t2, ok2 := f.lowerExprWithHint(ce.WhenFalse, hintTID, depth+1)
		f.restoreFlow(before)
		if !ok1 || !ok2 {
			return 0, false
		}
		if int(t1) < len(f.c.arena.kinds) && int(t2) < len(f.c.arena.kinds) &&
			f.c.arena.kinds[t1] == tkRecord && f.c.arena.kinds[t2] == tkRecord &&
			ast.SkipParentheses(ce.WhenTrue).Kind == ast.KindObjectLiteralExpression &&
			ast.SkipParentheses(ce.WhenFalse).Kind == ast.KindObjectLiteralExpression {
			padRec := func(src, other uint32) uint32 {
				sst, scnt := f.c.arena.dataA[src], f.c.arena.dataB[src]
				ost, ocnt := f.c.arena.dataA[other], f.c.arena.dataB[other]
				has := make(map[uint32]bool, scnt)
				for i := uint32(0); i < scnt; i++ {
					has[f.c.arena.propKeys[sst+i]] = true
				}
				var extraKeys []uint32
				for i := uint32(0); i < ocnt; i++ {
					k := f.c.arena.propKeys[ost+i]
					if !has[k] {
						extraKeys = append(extraKeys, k)
					}
				}
				if len(extraKeys) == 0 {
					return src
				}
				keys := make([]uint32, 0, int(scnt)+len(extraKeys))
				tids := make([]uint32, 0, int(scnt)+len(extraKeys))
				flags := make([]uint8, 0, int(scnt)+len(extraKeys))
				for i := uint32(0); i < scnt; i++ {
					keys = append(keys, f.c.arena.propKeys[sst+i])
					tids = append(tids, f.c.arena.propTypes[sst+i])
					flags = append(flags, f.c.arena.propFlags[sst+i])
				}
				for _, k := range extraKeys {
					keys = append(keys, k)
					tids = append(tids, f.c.tUndefined)
					flags = append(flags, flagOptional)
				}
				return f.c.addRecordKeys(keys, tids, flags)
			}
			t1 = padRec(t1, t2)
			t2 = padRec(t2, t1)
		}
		return f.c.addUnion(t1, t2), true
	case ast.KindBinaryExpression:
		be := e.AsBinaryExpression()
		if be.OperatorToken.Kind == ast.KindAmpersandAmpersandToken {
			lt, ok1 := f.lowerExpr(be.Left, depth+1)
			if !ok1 {
				return 0, false
			}
			before := f.cloneFlow()
			f.applyPositiveNarrow(be.Left)
			rt, ok2 := f.lowerExprWithHint(be.Right, hintTID, depth+1)
			f.restoreFlow(before)
			if !ok2 {
				return 0, false
			}
			res := rt
			if f.c.arena.isSubtype(f.c.tNull, lt, 16) && lt != f.c.tAny {
				res = f.c.addUnion(f.c.tNull, res)
			}
			if f.c.arena.isSubtype(f.c.tUndefined, lt, 16) && lt != f.c.tAny {
				res = f.c.addUnion(f.c.tUndefined, res)
			}
			return res, true
		}
		if be.OperatorToken.Kind == ast.KindQuestionQuestionToken || be.OperatorToken.Kind == ast.KindBarBarToken {
			lt, ok1 := f.lowerExpr(be.Left, depth+1)
			if !ok1 {
				return 0, false
			}
			var rt uint32
			var ok2 bool
			if be.OperatorToken.Kind == ast.KindBarBarToken {
				before := f.cloneFlow()
				f.applyNegatedNarrow(be.Left)
				rt, ok2 = f.lowerExprWithHint(be.Right, effHint, depth+1)
				f.restoreFlow(before)
			} else {
				rt, ok2 = f.lowerExprWithHint(be.Right, effHint, depth+1)
			}
			if !ok2 {
				return 0, false
			}
			lhs := f.c.stripNullish(lt, irMaskNullish)
			if (f.c.arena.kinds[lhs] == tkArray || f.c.arena.kinds[lhs] == tkRecord) && f.c.arena.kinds[rt] == f.c.arena.kinds[lhs] && f.c.arena.isSubtype(rt, lhs, 32) {
				return lhs, true
			}
			return f.c.addUnion(lhs, rt), true
		}
		return f.lowerExpr(e, depth)
	case ast.KindNewExpression:
		ne := e.AsNewExpression()
		retT, ok := f.lowerNewExprWithHint(ne, effHint, depth+1)
		if !ok {
			return 0, false
		}
		if ast.IsIdentifier(ne.Expression) && ne.TypeArguments == nil && (ne.Arguments == nil || len(ne.Arguments.Nodes) == 0) {
			nm := ne.Expression.Text()
			unwrappedHint := f.c.stripNullish(effHint, irMaskNullish)
			for d := 0; d < 6 && int(unwrappedHint) < len(f.c.arena.kinds) && f.c.arena.kinds[unwrappedHint] == tkNominal && f.c.arena.flags[unwrappedHint]&flagAlias != 0 && f.c.arena.dataB[unwrappedHint] != invalidIRID; d++ {
				unwrappedHint = f.c.arena.dataB[unwrappedHint]
			}
			if int(unwrappedHint) < len(f.c.arena.kinds) && f.c.arena.kinds[unwrappedHint] == tkNominal &&
				f.c.nominals[nm] != 0 && f.c.arena.dataA[unwrappedHint] == f.c.nominals[nm] {
				return unwrappedHint, true
			}
		}
		return retT, true
	case ast.KindIdentifier:
		if int(effHint) < len(f.c.arena.kinds) && f.c.arena.kinds[effHint] == tkFunction {
			idT, ok := f.lowerExpr(e, depth)
			if !ok {
				return 0, false
			}
			effID := idT
			for d0 := 0; d0 < 6 && int(effID) < len(f.c.arena.kinds) && f.c.arena.kinds[effID] == tkNominal && f.c.arena.flags[effID]&flagAlias != 0 && f.c.arena.dataB[effID] != invalidIRID; d0++ {
				effID = f.c.arena.dataB[effID]
			}
			if int(effID) < len(f.c.arena.kinds) {
				tryInstFn := func(fnT uint32) (uint32, bool) {
					if int(fnT) >= len(f.c.arena.kinds) || f.c.arena.kinds[fnT] != tkFunction || len(f.c.fnTypeParams[fnT]) == 0 {
						return 0, false
					}
					tps := f.c.fnTypeParams[fnT]
					tpSet := make(map[uint32]bool, len(tps))
					for _, tp := range tps {
						tpSet[tp] = true
					}
					subst := map[uint32]uint32{}
					ist, icnt := f.c.arena.dataA[fnT], f.c.arena.dataB[fnT]
					hst, hcnt := f.c.arena.dataA[effHint], f.c.arena.dataB[effHint]
					for i := uint32(0); i < icnt && i < hcnt; i++ {
						p := f.c.arena.elems[ist+i]
						if tpSet[p] {
							if _, exists := subst[p]; !exists {
								subst[p] = f.c.arena.elems[hst+i]
							}
						}
					}
					if retP := f.c.arena.elems[ist+icnt]; tpSet[retP] {
						if _, exists := subst[retP]; !exists {
							subst[retP] = f.c.arena.elems[hst+hcnt]
						}
					}
					if len(subst) > 0 {
						for tp, arg := range subst {
							if con := f.c.arena.dataB[tp]; con != invalidIRID && !f.c.arena.isSubtype(arg, con, 32) {
								return 0, false
							}
						}
						return f.c.substType(fnT, subst, 0), true
					}
					return 0, false
				}
				if inst, okI := tryInstFn(effID); okI {
					return inst, true
				}
				if f.c.arena.kinds[effID] == tkIntersection {
					ist, icnt := f.c.arena.dataA[effID], f.c.arena.dataB[effID]
					for ii := uint32(0); ii < icnt; ii++ {
						if inst, okI := tryInstFn(f.c.arena.elems[ist+ii]); okI && f.c.arena.isSubtype(inst, effHint, 32) {
							return inst, true
						}
					}
				}
			}
			return idT, true
		}
	case ast.KindCallExpression:
		return f.lowerCallExprWithHint(e.AsCallExpression(), hintTID, depth+1)
	case ast.KindArrowFunction, ast.KindFunctionExpression:
		if ep, retHint, okH := f.c.extractContextualFnHint(effHint, len(e.Parameters())); okH {
			if e.Kind == ast.KindFunctionExpression {
				findThis := func(t uint32) (uint32, bool) {
					for d := 0; d < 6 && int(t) < len(f.c.arena.kinds) && f.c.arena.kinds[t] == tkNominal && f.c.arena.flags[t]&flagAlias != 0 && f.c.arena.dataB[t] != invalidIRID; d++ {
						t = f.c.arena.dataB[t]
					}
					if r, ok := f.c.jsxThis[t]; ok {
						return r, true
					}
					if int(t) < len(f.c.arena.kinds) && f.c.arena.kinds[t] == tkIntersection {
						ist, icnt := f.c.arena.dataA[t], f.c.arena.dataB[t]
						for ii := uint32(0); ii < icnt; ii++ {
							m := f.c.arena.elems[ist+ii]
							for d := 0; d < 6 && int(m) < len(f.c.arena.kinds) && f.c.arena.kinds[m] == tkNominal && f.c.arena.flags[m]&flagAlias != 0 && f.c.arena.dataB[m] != invalidIRID; d++ {
								m = f.c.arena.dataB[m]
							}
							if r, ok := f.c.jsxThis[m]; ok {
								return r, true
							}
						}
					}
					return 0, false
				}
				if receiver, found := findThis(effHint); found {
					prev := f.thisTID
					f.thisTID = receiver
					defer func() { f.thisTID = prev }()
				} else if e.Parent != nil && e.Parent.Kind == ast.KindJsxExpression {
					irTrace(f.c.file, "JSX this missing hint=%d", effHint)
					return 0, false
				} else if e.Parent != nil && e.Parent.Kind == ast.KindAsExpression {
					prev := f.thisTID
					f.thisTID = 0
					defer func() { f.thisTID = prev }()
				}
			}
			return f.lowerFuncExprContextualWithRet(e, ep, retHint, false, depth+1)
		}
		return f.lowerFuncExpr(e, depth+1)
	}
	return f.lowerExpr(e, depth)
}

func (c *irModuleChecker) contextualThis(hintTID uint32) uint32 {
	if ttID := c.nominals["ThisType"]; ttID != 0 {
		var findThisType func(tid uint32, d int) uint32
		findThisType = func(tid uint32, d int) uint32 {
			if d > 4 || int(tid) >= len(c.arena.kinds) {
				return invalidIRID
			}
			if c.arena.kinds[tid] == tkNominal && c.arena.dataA[tid] == ttID && c.arena.masks[tid] != uint64(invalidIRID) {
				return uint32(c.arena.masks[tid])
			}
			if c.arena.kinds[tid] == tkIntersection {
				ist, icnt := c.arena.dataA[tid], c.arena.dataB[tid]
				for ii := uint32(0); ii < icnt; ii++ {
					if r := findThisType(c.arena.elems[ist+ii], d+1); r != invalidIRID {
						return r
					}
				}
			}
			return invalidIRID
		}
		return findThisType(hintTID, 0)
	}
	return invalidIRID
}

func (f *irFuncCtx) lowerObjectLiteralWithHint(e *ast.Node, hintTID uint32, depth int) (uint32, bool) {
	if len(e.Properties()) == 0 && hintTID != invalidIRID && int(hintTID) < len(f.c.arena.kinds) && f.c.arena.kinds[hintTID] == tkRecord {
		rst, rcnt := f.c.arena.dataA[hintTID], f.c.arena.dataB[hintTID]
		if rcnt > 0 {
			onlyIndex := true
			for ri := uint32(0); ri < rcnt; ri++ {
				pk := f.c.arena.propKeys[rst+ri]
				if pk != keyIndexString && pk != keyIndexNumber {
					onlyIndex = false
					break
				}
			}
			if onlyIndex {
				return hintTID, true
			}
		}
	}
	// Distributive object spread over a non-nullish discriminated union:
	// `{ ...u, k1: v1, ... }` where `u: A | B` distributes to `{ ...A, k1: v1 } | { ...B, k1: v1 }`.
	if props := e.Properties(); len(props) >= 1 && props[0].Kind == ast.KindSpreadAssignment {
		onlyFirstSpread := true
		for _, p := range props[1:] {
			if p.Kind == ast.KindSpreadAssignment || (p.Modifiers() != nil && len(p.Modifiers().Nodes) > 0) ||
				(p.Kind != ast.KindPropertyAssignment && p.Kind != ast.KindShorthandPropertyAssignment) {
				onlyFirstSpread = false
				break
			}
		}
		if onlyFirstSpread {
			if st, okS := f.lowerExpr(props[0].Expression(), depth+1); okS {
				stUnwrap := st
				for d := 0; d < 6 && int(stUnwrap) < len(f.c.arena.kinds) && f.c.arena.kinds[stUnwrap] == tkNominal && f.c.arena.flags[stUnwrap]&flagAlias != 0 && f.c.arena.dataB[stUnwrap] != invalidIRID; d++ {
					stUnwrap = f.c.arena.dataB[stUnwrap]
				}
				if int(stUnwrap) < len(f.c.arena.kinds) && f.c.arena.kinds[stUnwrap] == tkIntersection {
					ist, icnt := f.c.arena.dataA[stUnwrap], f.c.arena.dataB[stUnwrap]
					unionIdx := -1
					for ii := uint32(0); ii < icnt; ii++ {
						im := f.c.arena.elems[ist+ii]
						for d := 0; d < 4 && int(im) < len(f.c.arena.kinds) && f.c.arena.kinds[im] == tkNominal && f.c.arena.flags[im]&flagAlias != 0 && f.c.arena.dataB[im] != invalidIRID; d++ {
							im = f.c.arena.dataB[im]
						}
						if int(im) < len(f.c.arena.kinds) && f.c.arena.kinds[im] == tkUnion {
							unionIdx = int(ii)
							break
						}
					}
					if unionIdx >= 0 {
						um := f.c.arena.elems[ist+uint32(unionIdx)]
						for d := 0; d < 4 && int(um) < len(f.c.arena.kinds) && f.c.arena.kinds[um] == tkNominal && f.c.arena.flags[um]&flagAlias != 0 && f.c.arena.dataB[um] != invalidIRID; d++ {
							um = f.c.arena.dataB[um]
						}
						ust0, ucnt0 := f.c.arena.dataA[um], f.c.arena.dataB[um]
						if ucnt0 >= 2 && ucnt0 <= 32 {
							distU := make([]uint32, 0, ucnt0)
							for ui := uint32(0); ui < ucnt0; ui++ {
								parts := make([]uint32, 0, icnt)
								for ii := uint32(0); ii < icnt; ii++ {
									if int(ii) == unionIdx {
										parts = append(parts, f.c.arena.elems[ust0+ui])
									} else {
										parts = append(parts, f.c.arena.elems[ist+ii])
									}
								}
								distU = append(distU, f.c.addIntersection(parts...))
							}
							stUnwrap = f.c.addUnion(distU...)
						}
					}
				}
				if int(stUnwrap) < len(f.c.arena.kinds) && f.c.arena.kinds[stUnwrap] == tkUnion &&
					f.c.stripNullish(stUnwrap, irMaskNullish) == stUnwrap {
					ust, ucnt := f.c.arena.dataA[stUnwrap], f.c.arena.dataB[stUnwrap]
					if ucnt >= 2 && ucnt <= 32 {
						if len(props) == 1 {
							return st, true
						}
					var ovrKeys, ovrTIDs []uint32
					var ovrFlags []uint8
					ovrOK := true
					for _, p := range props[1:] {
						var kid uint32
						var vt uint32
						var okV bool
						if p.Kind == ast.KindShorthandPropertyAssignment {
							kid = f.c.internKey(p.Name().Text())
							vt, okV = f.lowerExpr(p.Name(), depth+1)
						} else if ast.IsIdentifier(p.Name()) || ast.IsStringLiteral(p.Name()) || ast.IsNumericLiteral(p.Name()) {
							kid = f.c.internKey(p.Name().Text())
							var propHint uint32 = invalidIRID
							if hintTID != invalidIRID && int(hintTID) < len(f.c.arena.kinds) {
								if pt, _, okH := f.c.arena.lookupProp(hintTID, kid, 32); okH {
									propHint = pt
								}
							}
							vt, okV = f.lowerExprWithHint(p.Initializer(), propHint, depth+1)
						} else {
							ovrOK = false
							break
						}
						if !okV {
							ovrOK = false
							break
						}
						ovrKeys = append(ovrKeys, kid)
						ovrTIDs = append(ovrTIDs, vt)
						ovrFlags = append(ovrFlags, 0)
					}
					if ovrOK {
						distMembers := make([]uint32, 0, ucnt)
						distAllOK := true
						for ui := uint32(0); ui < ucnt; ui++ {
							m := f.c.arena.elems[ust+ui]
							var mKeys, mTIDs []uint32
							var mFlags []uint8
							mSeen := map[uint32]int{}
							setM := func(k, t uint32, fl uint8) {
								if idx, ex := mSeen[k]; ex {
									mTIDs[idx] = t
									mFlags[idx] = fl
								} else {
									mSeen[k] = len(mKeys)
									mKeys = append(mKeys, k)
									mTIDs = append(mTIDs, t)
									mFlags = append(mFlags, fl)
								}
							}
							var collectM func(uint32, int) bool
							collectM = func(tid uint32, d int) bool {
								if d > 8 || int(tid) >= len(f.c.arena.kinds) {
									return false
								}
								switch f.c.arena.kinds[tid] {
								case tkNominal:
									if f.c.arena.dataB[tid] != invalidIRID {
										return collectM(f.c.arena.dataB[tid], d+1)
									}
									return false
								case tkRecord:
									rStart, rCnt := f.c.arena.dataA[tid], f.c.arena.dataB[tid]
									for ri := uint32(0); ri < rCnt; ri++ {
										idx := rStart + ri
										setM(f.c.arena.propKeys[idx], f.c.arena.propTypes[idx], f.c.arena.propFlags[idx])
									}
									return true
								case tkIntersection:
									iStart, iCnt := f.c.arena.dataA[tid], f.c.arena.dataB[tid]
									anyOK := false
									for ii := uint32(0); ii < iCnt; ii++ {
										if collectM(f.c.arena.elems[iStart+ii], d+1) {
											anyOK = true
										}
									}
									return anyOK
								}
								return false
							}
							if !collectM(m, 0) {
								distAllOK = false
								break
							}
							for oi := range ovrKeys {
								setM(ovrKeys[oi], ovrTIDs[oi], ovrFlags[oi])
							}
							distMembers = append(distMembers, f.c.addRecordKeys(mKeys, mTIDs, mFlags))
						}
						if distAllOK {
							res := f.c.addUnion(distMembers...)
							if int(st) < len(f.c.arena.kinds) && f.c.arena.kinds[st] == tkIntersection {
								var tps []uint32
								ist, icnt := f.c.arena.dataA[st], f.c.arena.dataB[st]
								for ii := uint32(0); ii < icnt; ii++ {
									im := f.c.arena.elems[ist+ii]
									if int(im) < len(f.c.arena.kinds) && f.c.arena.kinds[im] == tkTypeParam {
										tps = append(tps, im)
									}
								}
								if len(tps) > 0 {
									return f.c.addIntersection(append(tps, res)...), true
								}
							}
							return res, true
						}
					}
				}
			}
			}
		}
	}
	// Narrow a union contextual hint using literal discriminant properties in the object literal
	// (e.g. `{ done: false, value: [a, b] }` against `IteratorResult<[any, any], any>`).
	if hintTID != invalidIRID && int(hintTID) < len(f.c.arena.kinds) && f.c.arena.kinds[hintTID] == tkUnion {
		for _, prop := range e.Properties() {
			if prop.Kind != ast.KindPropertyAssignment {
				continue
			}
			pa := prop.AsPropertyAssignment()
			kid, okK := f.c.memberKeyID(f.c.file, pa.Name())
			if !okK {
				continue
			}
			init := ast.SkipParentheses(pa.Initializer)
			var litT uint32 = invalidIRID
			switch init.Kind {
			case ast.KindTrueKeyword:
				litT = f.c.addBoolLiteral(true)
			case ast.KindFalseKeyword:
				litT = f.c.addBoolLiteral(false)
			case ast.KindStringLiteral, ast.KindNoSubstitutionTemplateLiteral:
				litT = f.c.addStringLiteral(init.Text())
			case ast.KindNumericLiteral:
				litT = f.c.addNumberLiteral(init.Text())
			}
			if litT == invalidIRID {
				continue
			}
			ust, ucnt := f.c.arena.dataA[hintTID], f.c.arena.dataB[hintTID]
			var kept []uint32
			for ui := uint32(0); ui < ucnt; ui++ {
				m := f.c.arena.elems[ust+ui]
				if pt, _, okP := f.c.arena.lookupProp(m, kid, 16); okP {
					if f.c.arena.isSubtype(litT, pt, 16) {
						kept = append(kept, m)
					}
				}
			}
			if len(kept) > 0 && uint32(len(kept)) < ucnt {
				hintTID = f.c.addUnion(kept...)
				if int(hintTID) >= len(f.c.arena.kinds) || f.c.arena.kinds[hintTID] != tkUnion {
					break
				}
			}
		}
	}
	var pKeys []uint32
	var pTIDs []uint32
	var pFlags []uint8
	seen := map[uint32]int{}
	explicitSeen := map[uint32]bool{}
	setProp := func(kid uint32, pt uint32, fl uint8) {
		if idx, exists := seen[kid]; exists {
			pTIDs[idx] = pt
			pFlags[idx] = fl
		} else {
			seen[kid] = len(pKeys)
			pKeys = append(pKeys, kid)
			pTIDs = append(pTIDs, pt)
			pFlags = append(pFlags, fl)
		}
	}
	var spreadTPs, alternatives []uint32
	for _, prop := range e.Properties() {
		if prop.Modifiers() != nil && len(prop.Modifiers().Nodes) > 0 {
			onlyAsyncMethod := prop.Kind == ast.KindMethodDeclaration && len(prop.Modifiers().Nodes) == 1 && prop.Modifiers().Nodes[0].Kind == ast.KindAsyncKeyword
			if !onlyAsyncMethod {
				return 0, false
			}
		}
		switch prop.Kind {
		case ast.KindSpreadAssignment:
			var st uint32
			var ok bool
			if ast.SkipParentheses(prop.Expression()).Kind == ast.KindConditionalExpression {
				spreadHint := hintTID
				if len(pKeys) > 0 && (spreadHint == invalidIRID || spreadHint == f.c.tAny || spreadHint == f.c.tUnknown) {
					spreadHint = f.c.addRecordKeys(pKeys, pTIDs, pFlags)
				}
				st, ok = f.lowerExprWithHint(prop.Expression(), spreadHint, depth+1)
			} else {
				st, ok = f.lowerExpr(prop.Expression(), depth+1)
			}
			if !ok {
				return 0, false
			}
			if len(e.Properties()) == 1 && st == f.c.tAny {
				return f.c.tAny, true
			}
			origSt := st
			st = f.c.stripNullish(st, irMaskNullish)
			extraFlag := uint8(0)
			if st != origSt {
				extraFlag = flagOptional
			}
			if extraFlag == 0 && int(st) < len(f.c.arena.kinds) {
				if f.c.arena.kinds[st] == tkTypeParam {
					spreadTPs = append(spreadTPs, st)
				} else if f.c.arena.kinds[st] == tkIntersection {
					ist, icnt := f.c.arena.dataA[st], f.c.arena.dataB[st]
					for ii := uint32(0); ii < icnt; ii++ {
						im := f.c.arena.elems[ist+ii]
						if int(im) < len(f.c.arena.kinds) && f.c.arena.kinds[im] == tkTypeParam {
							spreadTPs = append(spreadTPs, im)
						}
					}
				}
			}
			var spreadProps func(uint32, uint8, int) bool
			spreadProps = func(tid uint32, fl uint8, d int) bool {
				if d > 8 || int(tid) >= len(f.c.arena.kinds) {
					return false
				}
				switch f.c.arena.kinds[tid] {
				case tkNominal:
					if f.c.arena.dataB[tid] != invalidIRID {
						return spreadProps(f.c.arena.dataB[tid], fl, d+1)
					}
					return false
				case tkTypeParam:
					if f.c.arena.dataB[tid] != invalidIRID && f.c.arena.dataB[tid] != f.c.tUnknown && f.c.arena.dataB[tid] != f.c.tObject {
						return spreadProps(f.c.arena.dataB[tid], fl, d+1)
					}
					return true
				case tkRecord:
					start, count := f.c.arena.dataA[tid], f.c.arena.dataB[tid]
					for i := uint32(0); i < count; i++ {
						idx := start + i
						pk := f.c.arena.propKeys[idx]
						pf := f.c.arena.propFlags[idx]
						if pk != keyIndexString && pk != keyIndexNumber {
							pf |= fl
						}
						pt := f.c.arena.propTypes[idx]
						if pf&flagOptional != 0 {
							if existIdx, exists := seen[pk]; exists {
								nonUndef := f.c.stripUndefined(pt)
								if nonUndef != f.c.tNever {
									pTIDs[existIdx] = f.c.addUnion(pTIDs[existIdx], nonUndef)
								}
								continue
							}
						}
						setProp(pk, pt, pf)
					}
					return true
				case tkAny:
					setProp(keyIndexString, f.c.tAny, 0)
					return true
				case tkFunction, tkArray:
					return true
				case tkPrim:
					return tid == f.c.tObject
				case tkIntersection:
					start, count := f.c.arena.dataA[tid], f.c.arena.dataB[tid]
					anyOK := false
					for i := uint32(0); i < count; i++ {
						if spreadProps(f.c.arena.elems[start+i], fl, d+1) {
							anyOK = true
						}
					}
					return anyOK
				case tkUnion:
					start, count := f.c.arena.dataA[tid], f.c.arena.dataB[tid]
					hasNullishMember := false
					var objMembers []uint32
					for i := uint32(0); i < count; i++ {
						m := f.c.arena.elems[start+i]
						if m == f.c.tUndefined || m == f.c.tNull || m == f.c.tNever {
							hasNullishMember = true
							continue
						}
						objMembers = append(objMembers, m)
					}
					if !hasNullishMember && fl&flagOptional == 0 && len(objMembers) >= 2 {
						type uProp struct {
							tids  []uint32
							count int
							opt   bool
						}
						uMap := map[uint32]*uProp{}
						var uOrder []uint32
						allRecs := true
						for _, m := range objMembers {
							cur := m
							for d2 := 0; d2 < 6 && int(cur) < len(f.c.arena.kinds) && f.c.arena.kinds[cur] == tkNominal && f.c.arena.dataB[cur] != invalidIRID; d2++ {
								cur = f.c.arena.dataB[cur]
							}
							if int(cur) >= len(f.c.arena.kinds) || f.c.arena.kinds[cur] != tkRecord {
								allRecs = false
								break
							}
							rs, rc := f.c.arena.dataA[cur], f.c.arena.dataB[cur]
							for ri := uint32(0); ri < rc; ri++ {
								pk := f.c.arena.propKeys[rs+ri]
								pt := f.c.arena.propTypes[rs+ri]
								pf := f.c.arena.propFlags[rs+ri]
								up, ex := uMap[pk]
								if !ex {
									up = &uProp{}
									uMap[pk] = up
									uOrder = append(uOrder, pk)
								}
								up.tids = append(up.tids, pt)
								up.count++
								if pf&flagOptional != 0 {
									up.opt = true
								}
							}
						}
						if allRecs {
							for _, pk := range uOrder {
								up := uMap[pk]
								pf := fl
								if up.opt || up.count < len(objMembers) {
									if pk != keyIndexString && pk != keyIndexNumber {
										pf |= flagOptional
									}
								}
								pt := f.c.addUnion(up.tids...)
								if idx, exists := seen[pk]; exists && pf&flagOptional != 0 && pFlags[idx]&flagOptional == 0 {
									pTIDs[idx] = f.c.addUnion(pTIDs[idx], f.c.stripUndefined(pt))
									continue
								}
								if pf&flagOptional != 0 && !f.c.program.Options().ExactOptionalPropertyTypes.IsTrue() {
									pt = f.c.addUnion(pt, f.c.tUndefined)
								}
								setProp(pk, pt, pf)
							}
							return true
						}
					}
					for _, m := range objMembers {
						if !spreadProps(m, fl|flagOptional, d+1) {
							return false
						}
					}
					return true
				}
				return false
			}
			// Keep correlated keys together when a conditional spread has disjoint siblings.
			if extraFlag == 0 && ast.SkipParentheses(prop.Expression()).Kind == ast.KindConditionalExpression && int(st) < len(f.c.arena.kinds) && f.c.arena.kinds[st] == tkUnion && f.c.arena.dataB[st] == 2 {
				start := f.c.arena.dataA[st]
				branches := f.c.arena.elems[start : start+2]
				disjoint := true
				for _, m := range branches {
					if f.c.arena.kinds[m] != tkRecord {
						disjoint = false
						break
					}
					for _, other := range e.Properties() {
						if other == prop {
							continue
						}
						if (other.Kind != ast.KindPropertyAssignment && other.Kind != ast.KindShorthandPropertyAssignment) || !ast.IsIdentifier(other.Name()) {
							disjoint = false
							break
						}
						key := f.c.internKey(other.Name().Text())
						rs, rc := f.c.arena.dataA[m], f.c.arena.dataB[m]
						for _, k := range f.c.arena.propKeys[rs : rs+rc] {
							if k == key {
								disjoint = false
								break
							}
						}
					}
				}
				if disjoint {
					alternatives = branches
					continue
				}
			}
			if spreadProps(st, extraFlag, 0) {
				continue
			}
			// Sole `{ ...x }` where `x: T` (unconstrained type parameter) preserves type `T` (TS 3.2+ object spread of generic).
			if len(e.Properties()) == 1 && int(st) < len(f.c.arena.kinds) && f.c.arena.kinds[st] == tkTypeParam && f.c.arena.dataB[st] == invalidIRID {
				return st, true
			}
			irTrace(f.c.file, "spreadProps failed: st=%d (k=%d)", st, f.c.arena.kinds[st])
			return 0, false
		case ast.KindShorthandPropertyAssignment:
			k := prop.Name().Text()
			vt, ok := f.lowerExpr(prop.Name(), depth+1)
			if !ok {
				irTrace(f.c.file, "shorthand prop %q failed", k)
				return 0, false
			}
			kid := f.c.internKey(k)
			if explicitSeen[kid] {
				return 0, false
			}
			explicitSeen[kid] = true
			setProp(kid, vt, 0)
		case ast.KindPropertyAssignment:
			var kid uint32
			if prop.Name().Kind == ast.KindComputedPropertyName {
				kt, ok := f.lowerExpr(prop.Name().AsComputedPropertyName().Expression, depth+1)
				if !ok {
					irTrace(f.c.file, "obj lit computed prop expr failed")
					return 0, false
				}
				kid, ok = f.c.memberKeyID(f.c.file, prop.Name())
				if !ok {
					if f.c.arena.isSubtype(kt, f.c.tString, 32) {
						kid = keyIndexString
					} else if f.c.arena.isSubtype(kt, f.c.tNumber, 32) {
						kid = keyIndexNumber
					} else {
						irTrace(f.c.file, "obj lit computed prop kt=%d(k=%d m=%x) not string/number", kt, f.c.arena.kinds[kt], f.c.arena.masks[kt])
						return 0, false
					}
				}
			} else if ast.IsIdentifier(prop.Name()) || ast.IsStringLiteral(prop.Name()) || ast.IsNumericLiteral(prop.Name()) {
				kid = f.c.internKey(prop.Name().Text())
			} else {
				return 0, false
			}
			var propHint uint32 = invalidIRID
			if hintTID != invalidIRID && int(hintTID) < len(f.c.arena.kinds) {
				if pt, _, okH := f.c.arena.lookupProp(hintTID, kid, 32); okH {
					propHint = pt
				}
			}
			prevThis := f.thisTID
			if prop.Initializer().Kind == ast.KindFunctionExpression {
				f.thisTID = f.c.contextualThis(hintTID)
			}
			prevPending := f.pendingConstTID
			if f.pendingConst != "" && (f.pendingConstTID == invalidIRID || f.pendingConstTID == f.c.tUndefined) && len(pKeys) > 0 &&
				(prop.Initializer().Kind == ast.KindArrowFunction || prop.Initializer().Kind == ast.KindFunctionExpression) {
				f.pendingConstTID = f.c.addRecordKeys(pKeys, pTIDs, pFlags)
			}
			vt, ok := f.lowerExprWithHint(prop.Initializer(), propHint, depth+1)
			f.pendingConstTID = prevPending
			f.thisTID = prevThis
			if !ok {
				if f.c.suppressesLine(prop) {
					continue
				}
				irTrace(f.c.file, "obj lit prop %q failed", f.c.keyNames[kid])
				return 0, false
			}
			if hintTID != invalidIRID && propHint != invalidIRID && !f.c.arena.isSubtype(vt, propHint, 32) {
				if f.c.suppressesLine(prop) || f.c.suppressesLine(prop.Initializer()) {
					vt = propHint
				}
			}
			isConstObj := e.Parent != nil && e.Parent.Kind == ast.KindAsExpression && e.Parent.AsAsExpression().Type.Kind == ast.KindTypeReference &&
				ast.IsIdentifier(e.Parent.AsAsExpression().Type.AsTypeReferenceNode().TypeName) && e.Parent.AsAsExpression().Type.AsTypeReferenceNode().TypeName.Text() == "const"
			if !isConstObj && hintTID == invalidIRID && prop.Name().Kind != ast.KindComputedPropertyName && (prop.Initializer().Kind == ast.KindTrueKeyword || prop.Initializer().Kind == ast.KindFalseKeyword) {
				vt = f.c.tBoolean
			}
			if explicitSeen[kid] {
				return 0, false
			}
			explicitSeen[kid] = true
			setProp(kid, vt, 0)
		case ast.KindMethodDeclaration:
			kid, okK := f.c.memberKeyID(f.c.file, prop.Name())
			if !okK {
				return 0, false
			}
			var vt uint32
			var okM bool
			prevThis := f.thisTID
			triedCtx := false
			if hintTID != invalidIRID && int(hintTID) < len(f.c.arena.kinds) {
				if ctxThis := f.c.contextualThis(hintTID); ctxThis != invalidIRID {
					f.thisTID = ctxThis
				} else {
					f.thisTID = hintTID
				}
				pt, _, okH := f.c.arena.lookupProp(hintTID, kid, 32)
				if !okH && int(kid) < len(f.c.keyNames) {
					pt, okH = f.c.lookupProp(hintTID, f.c.keyNames[kid])
				}
				if okH {
					eff := f.c.stripNullish(pt, irMaskNullish)
					if int(eff) < len(f.c.arena.kinds) && f.c.arena.kinds[eff] == tkFunction {
						triedCtx = true
						fst, fcnt := f.c.arena.dataA[eff], f.c.arena.dataB[eff]
						ep := make([]uint32, fcnt)
						for i := uint32(0); i < fcnt; i++ {
							ep[i] = f.c.arena.elems[fst+i]
						}
						vt, okM = f.lowerContextualFunction(prop, ep, f.c.arena.elems[fst+fcnt], hasModifier(prop, ast.KindAsyncKeyword), depth+1, f.c.arena.flags[eff]&flagRest != 0)
					} else if int(eff) < len(f.c.arena.kinds) && (f.c.arena.kinds[eff] == tkUnion || f.c.arena.kinds[eff] == tkIntersection) {
						ust, ucnt := f.c.arena.dataA[eff], f.c.arena.dataB[eff]
						allFn := ucnt > 0
						maxP := uint32(0)
						for ui := uint32(0); ui < ucnt; ui++ {
							m := f.c.arena.elems[ust+ui]
							if int(m) >= len(f.c.arena.kinds) || f.c.arena.kinds[m] != tkFunction {
								allFn = false
								break
							}
							if f.c.arena.dataB[m] > maxP {
								maxP = f.c.arena.dataB[m]
							}
						}
						if allFn {
							triedCtx = true
							ep := make([]uint32, maxP)
							retParts := make([]uint32, 0, ucnt)
							for pi := uint32(0); pi < maxP; pi++ {
								var pParts []uint32
								for ui := uint32(0); ui < ucnt; ui++ {
									m := f.c.arena.elems[ust+ui]
									fst, fcnt := f.c.arena.dataA[m], f.c.arena.dataB[m]
									if pi < fcnt {
										pParts = append(pParts, f.c.arena.elems[fst+pi])
									}
								}
								ep[pi] = f.c.addUnion(pParts...)
							}
							for ui := uint32(0); ui < ucnt; ui++ {
								m := f.c.arena.elems[ust+ui]
								retParts = append(retParts, f.c.arena.elems[f.c.arena.dataA[m]+f.c.arena.dataB[m]])
							}
							vt, okM = f.lowerFuncExprContextualWithRet(prop, ep, f.c.addUnion(retParts...), hasModifier(prop, ast.KindAsyncKeyword), depth+1)
						}
					}
				}
			}
			if !okM && !triedCtx {
				vt, okM = f.lowerFuncExpr(prop, depth+1)
			}
			f.thisTID = prevThis
			if !okM {
				return 0, false
			}
			if int(vt) < len(f.c.arena.kinds) && f.c.arena.kinds[vt] == tkFunction {
				f.c.arena.addFlags(vt, flagMethod)
			}
			setProp(kid, vt, 0)
		case ast.KindGetAccessor:
			kid, okK := f.c.memberKeyID(f.c.file, prop.Name())
			if !okK {
				return 0, false
			}
			var propHint uint32 = invalidIRID
			if hintTID != invalidIRID && int(hintTID) < len(f.c.arena.kinds) {
				if pt, _, okH := f.c.arena.lookupProp(hintTID, kid, 32); okH {
					propHint = pt
				}
			}
			prevThis := f.thisTID
			if ctx := f.c.contextualThis(hintTID); ctx != invalidIRID {
				f.thisTID = ctx
			} else {
				f.thisTID = f.c.addRecordKeys(pKeys, pTIDs, pFlags)
			}
			ft, okG := f.lowerFuncExprContextualWithRet(prop, nil, propHint, false, depth+1)
			f.thisTID = prevThis
			if !okG || int(ft) >= len(f.c.arena.kinds) || f.c.arena.kinds[ft] != tkFunction {
				return 0, false
			}
			retT := f.c.arena.elems[f.c.arena.dataA[ft]+f.c.arena.dataB[ft]]
			setProp(kid, retT, 0)
		case ast.KindSetAccessor:
			kid, okK := f.c.memberKeyID(f.c.file, prop.Name())
			if !okK {
				return 0, false
			}
			var expParams []uint32
			if hintTID != invalidIRID && int(hintTID) < len(f.c.arena.kinds) {
				if pt, _, okH := f.c.arena.lookupProp(hintTID, kid, 32); okH {
					expParams = []uint32{pt}
				}
			}
			prevThis := f.thisTID
			f.thisTID = 0
			if ctx := f.c.contextualThis(hintTID); ctx != invalidIRID {
				f.thisTID = ctx
			}
			ft, okS := f.lowerFuncExprContextualWithRet(prop, expParams, f.c.tVoid, false, depth+1)
			f.thisTID = prevThis
			if !okS || int(ft) >= len(f.c.arena.kinds) || f.c.arena.kinds[ft] != tkFunction {
				return 0, false
			}
			if _, exists := seen[kid]; !exists && f.c.arena.dataB[ft] > 0 {
				setProp(kid, f.c.arena.elems[f.c.arena.dataA[ft]], 0)
			}
		default:
			return 0, false
		}
	}
	if hintTID != invalidIRID && int(hintTID) < len(f.c.arena.kinds) {
		var lookupExplicitProp func(tid, pk uint32, d int) (uint32, bool)
		lookupExplicitProp = func(tid, pk uint32, d int) (uint32, bool) {
			if d <= 0 || int(tid) >= len(f.c.arena.kinds) {
				return 0, false
			}
			switch f.c.arena.kinds[tid] {
			case tkRecord:
				st := int(f.c.arena.dataA[tid])
				cnt := int(f.c.arena.dataB[tid])
				for i := 0; i < cnt; i++ {
					if f.c.arena.propKeys[st+i] == pk {
						return f.c.arena.propTypes[st+i], true
					}
				}
			case tkNominal:
				if f.c.arena.dataB[tid] != invalidIRID {
					return lookupExplicitProp(f.c.arena.dataB[tid], pk, d-1)
				}
			case tkIntersection:
				st := int(f.c.arena.dataA[tid])
				cnt := int(f.c.arena.dataB[tid])
				for i := 0; i < cnt; i++ {
					if pt, ok := lookupExplicitProp(f.c.arena.elems[st+i], pk, d-1); ok {
						return pt, true
					}
				}
			}
			return 0, false
		}
		protoChecks := []struct {
			name string
			tid  uint32
		}{
			{"toString", f.c.addFuncType(nil, 0, f.c.tString, false)},
			{"valueOf", f.c.addFuncType(nil, 0, f.c.tObject, false)},
			{"hasOwnProperty", f.c.addFuncType([]uint32{f.c.addUnion(f.c.tString, f.c.tNumber, f.c.tSymbol)}, 1, f.c.tBoolean, false)},
		}
		for _, pc := range protoChecks {
			pk := f.c.internKey(pc.name)
			if _, hasOwn := seen[pk]; !hasOwn {
				if dstT, okH := lookupExplicitProp(hintTID, pk, 16); okH {
					if !f.c.arena.isSubtype(pc.tid, dstT, 32) {
						return 0, false
					}
				}
			}
		}
	}
	// Fresh object literals have an implicit string index signature in TypeScript when assigned to a target
	// requiring `[key: string]: V` (e.g. `Record<string, unknown>` / `RawIssue`), provided every property value is `<: V`.
	if hintTID != invalidIRID && len(spreadTPs) == 0 && len(pKeys) > 0 {
		if _, hasStrIdx := seen[keyIndexString]; !hasStrIdx {
			var findStrIdx func(t uint32, d int) (uint32, bool)
			findStrIdx = func(t uint32, d int) (uint32, bool) {
				if d > 6 || int(t) >= len(f.c.arena.kinds) {
					return 0, false
				}
				switch f.c.arena.kinds[t] {
				case tkRecord:
					st, cnt := f.c.arena.dataA[t], f.c.arena.dataB[t]
					for i := uint32(0); i < cnt; i++ {
						if f.c.arena.propKeys[st+i] == keyIndexString {
							return f.c.arena.propTypes[st+i], true
						}
					}
				case tkNominal:
					if f.c.arena.dataB[t] != invalidIRID {
						return findStrIdx(f.c.arena.dataB[t], d+1)
					}
				case tkIntersection:
					st, cnt := f.c.arena.dataA[t], f.c.arena.dataB[t]
					for i := uint32(0); i < cnt; i++ {
						if v, ok := findStrIdx(f.c.arena.elems[st+i], d+1); ok {
							return v, true
						}
					}
				case tkUnion:
					st, cnt := f.c.arena.dataA[t], f.c.arena.dataB[t]
					for i := uint32(0); i < cnt; i++ {
						if v, ok := findStrIdx(f.c.arena.elems[st+i], d+1); ok {
							return v, true
						}
					}
				}
				return 0, false
			}
			if idxValT, okIdx := findStrIdx(hintTID, 0); okIdx {
				allSub := true
				for _, pt := range pTIDs {
					if !f.c.arena.isSubtype(pt, idxValT, 32) {
						allSub = false
						break
					}
				}
				if allSub {
					pKeys = append(pKeys, keyIndexString)
					pTIDs = append(pTIDs, idxValT)
					pFlags = append(pFlags, 0)
				}
			}
		}
	}
	if len(alternatives) > 0 {
		var records []uint32
		for _, m := range alternatives {
			start, count := f.c.arena.dataA[m], f.c.arena.dataB[m]
			records = append(records, f.c.addRecordKeys(append(pKeys, f.c.arena.propKeys[start:start+count]...), append(pTIDs, f.c.arena.propTypes[start:start+count]...), append(pFlags, f.c.arena.propFlags[start:start+count]...)))
		}
		res := f.c.addUnion(records...)
		if len(spreadTPs) > 0 {
			return f.c.addIntersection(append(spreadTPs, res)...), true
		}
		return res, true
	}
	rec := f.c.addRecordKeys(pKeys, pTIDs, pFlags)
	if len(spreadTPs) > 0 {
		return f.c.addIntersection(append(spreadTPs, rec)...), true
	}
	if hintTID == invalidIRID || (int(hintTID) < len(f.c.arena.kinds) && (f.c.arena.kinds[hintTID] == tkUnion || f.c.arena.kinds[hintTID] == tkIntersection) && !f.c.arena.isSubtype(rec, hintTID, 32)) {
		var discCands []int
		for i, pt := range pTIDs {
			if int(pt) < len(f.c.arena.kinds) && f.c.arena.kinds[pt] == tkUnion && f.c.arena.dataB[pt] <= 8 {
				ust, ucnt := f.c.arena.dataA[pt], f.c.arena.dataB[pt]
				allLit := ucnt > 0
				for ui := uint32(0); ui < ucnt; ui++ {
					um := f.c.arena.elems[ust+ui]
					if int(um) >= len(f.c.arena.kinds) || f.c.arena.kinds[um] != tkLiteral {
						allLit = false
						break
					}
				}
				if allLit {
					discCands = append(discCands, i)
				}
			}
		}
		if hintTID == invalidIRID && len(discCands) == 1 {
			di := discCands[0]
			ust, ucnt := f.c.arena.dataA[pTIDs[di]], f.c.arena.dataB[pTIDs[di]]
			branches := make([]uint32, 0, ucnt)
			tmpTIDs := make([]uint32, len(pTIDs))
			copy(tmpTIDs, pTIDs)
			for ui := uint32(0); ui < ucnt; ui++ {
				tmpTIDs[di] = f.c.arena.elems[ust+ui]
				branches = append(branches, f.c.addRecordKeys(pKeys, tmpTIDs, pFlags))
			}
			return f.c.addUnion(branches...), true
		}
		if hintTID != invalidIRID {
			for _, di := range discCands {
				ust, ucnt := f.c.arena.dataA[pTIDs[di]], f.c.arena.dataB[pTIDs[di]]
				branches := make([]uint32, 0, ucnt)
				tmpTIDs := make([]uint32, len(pTIDs))
				copy(tmpTIDs, pTIDs)
				for ui := uint32(0); ui < ucnt; ui++ {
					tmpTIDs[di] = f.c.arena.elems[ust+ui]
					branches = append(branches, f.c.addRecordKeys(pKeys, tmpTIDs, pFlags))
				}
				distU := f.c.addUnion(branches...)
				if f.c.arena.isSubtype(distU, hintTID, 32) {
					return distU, true
				}
			}
		}
	}
	return rec, true
}

// 制約が一致するだけでは不十分なので、交差型に同一の型パラメーターが含まれることを確認する。
func (c *irModuleChecker) hasIntersectionParam(t, param uint32) bool {
	if int(t) >= len(c.arena.kinds) || c.arena.kinds[t] != tkIntersection ||
		int(param) >= len(c.arena.kinds) || c.arena.kinds[param] != tkTypeParam {
		return false
	}
	start, count := c.arena.dataA[t], c.arena.dataB[t]
	return slices.Contains(c.arena.elems[start:start+count], param)
}

func (c *irModuleChecker) mergeRecordIntersection(t uint32) uint32 {
	if int(t) >= len(c.arena.kinds) || c.arena.kinds[t] != tkIntersection {
		return t
	}
	st, n := c.arena.dataA[t], c.arena.dataB[t]
	var keys, types []uint32
	var flags []uint8
	seen := map[uint32]int{}
	for _, m := range c.arena.elems[st : st+n] {
		if c.arena.kinds[m] != tkRecord {
			return t
		}
		rs, rc := c.arena.dataA[m], c.arena.dataB[m]
		for j := rs; j < rs+rc; j++ {
			k, pt, pf := c.arena.propKeys[j], c.arena.propTypes[j], c.arena.propFlags[j]
			if i, ok := seen[k]; ok {
				if pf&flagOptional != 0 && flags[i]&flagOptional == 0 && !c.arena.isSubtype(c.tUndefined, types[i], 32) {
					pt = c.stripUndefined(pt)
				}
				if c.arena.isSubtype(pt, types[i], 32) {
					types[i] = pt
				} else if !c.arena.isSubtype(types[i], pt, 32) {
					return t
				}
				flags[i] &= pf
			} else {
				seen[k] = len(keys)
				keys = append(keys, k)
				types = append(types, pt)
				flags = append(flags, pf)
			}
		}
	}
	return c.addRecordKeys(keys, types, flags)
}

func (f *irFuncCtx) lowerNewExpr(ne *ast.NewExpression, depth int) (uint32, bool) {
	return f.lowerNewExprWithHint(ne, invalidIRID, depth)
}

// 同じクラスの具体化が文脈から分かる場合は、その型引数で公開コンストラクターを検査する。
func (c *irModuleChecker) contextualConstructor(file *ast.SourceFile, inst interfaceInstance) (uint32, bool) {
	var ctor *ast.Node
	for _, m := range inst.decl.Members() {
		if m.Kind == ast.KindConstructor {
			if ctor != nil || hasModifier(m, ast.KindPrivateKeyword) || hasModifier(m, ast.KindProtectedKeyword) {
				return 0, false
			}
			ctor = m
		}
	}
	if ctor == nil || hasModifier(inst.decl, ast.KindAbstractKeyword) {
		return 0, false
	}
	prev, constraints := c.typeParamEnv, c.typeParamConstraints
	defer func() { c.typeParamEnv, c.typeParamConstraints = prev, constraints }()
	c.typeParamEnv = make(map[string]uint32)
	c.typeParamConstraints = make(map[string]uint32)
	for i, tp := range inst.decl.TypeParameters() {
		c.typeParamEnv[tp.Name().Text()] = inst.args[i]
	}
	return c.lowerSignatureType(file, ctor, nil, 0)
}

// 検査済みのimplementsで型変数を同じ順に渡すときだけ、戻り値の型引数をコンストラクタに伝える。
func (c *irModuleChecker) contextualClassArgs(info *irClassInfo, hint uint32) []uint32 {
	inst := c.interfaceInstanceAt(hint)
	tps := info.clsNode.TypeParameters()
	if inst.decl == nil || len(inst.args) != len(tps) {
		return nil
	}
	for _, impl := range ast.GetImplementsHeritageClauseElements(info.clsNode) {
		n := ast.GetHeritageClauseElementName(impl)
		if n == nil || !ast.IsIdentifier(n) || len(impl.TypeArguments()) != len(tps) {
			continue
		}
		sym := c.file.Locals[n.Text()]
		if sym == nil || len(sym.Declarations) != 1 || sym.Declarations[0] != inst.decl {
			continue
		}
		for i, a := range impl.TypeArguments() {
			if a.Kind != ast.KindTypeReference || !ast.IsIdentifier(a.AsTypeReferenceNode().TypeName) || a.AsTypeReferenceNode().TypeName.Text() != tps[i].Name().Text() || len(a.TypeArguments()) != 0 {
				return nil
			}
		}
		return inst.args
	}
	return nil
}

func (f *irFuncCtx) lowerNewExprWithHint(ne *ast.NewExpression, hintTID uint32, depth int) (uint32, bool) {
	ctorExpr := ast.SkipParentheses(ne.Expression)
	if ast.IsPropertyAccessExpression(ctorExpr) {
		pa := ctorExpr.AsPropertyAccessExpression()
		if ast.IsIdentifier(pa.Expression) && pa.Expression.Text() == "Intl" && ast.IsIdentifier(pa.Name()) && pa.Name().Text() == "Segmenter" {
			if ne.Arguments != nil {
				for _, arg := range ne.Arguments.Nodes {
					if _, ok := f.lowerExpr(arg, depth+1); !ok {
						return 0, false
					}
				}
			}
			return f.c.makeIntlSegmenter(), true
		}
	}
	if !ast.IsIdentifier(ctorExpr) {
		ctorT, ok := f.lowerExpr(ctorExpr, depth+1)
		if !ok {
			return 0, false
		}
		sig, _, hasNew := f.c.arena.lookupProp(ctorT, f.c.internKey("__new"), 32)
		if !hasNew {
			sig = ctorT
		}
		contextResult := uint32(invalidIRID)
		if inst, found := f.c.importedClassInstances[hintTID]; found && ne.TypeArguments == nil && f.c.valCache[inst.decl] == sig {
			if specialized, valid := f.c.contextualConstructor(ast.GetSourceFileOfNode(inst.decl), inst); valid {
				sig = specialized
				contextResult = hintTID
			}
		}
		var argTIDs []uint32
		if ne.Arguments != nil {
			for i, arg := range ne.Arguments.Nodes {
				hint := invalidIRID
				if (arg.Kind == ast.KindObjectLiteralExpression || arg.Kind == ast.KindArrowFunction || arg.Kind == ast.KindFunctionExpression) && ne.TypeArguments == nil &&
					int(sig) < len(f.c.arena.kinds) && f.c.arena.kinds[sig] == tkFunction && uint32(i) < f.c.arena.dataB[sig] {
					hint = f.c.arena.elems[f.c.arena.dataA[sig]+uint32(i)]
				}
				at, okA := f.lowerExprWithHint(arg, hint, depth+1)
				if !okA {
					return 0, false
				}
				argTIDs = append(argTIDs, at)
			}
		}
		if ctorT == f.c.tAny {
			return f.c.tAny, true
		}
		if ne.TypeArguments != nil {
			var explicit []uint32
			for _, ta := range ne.TypeArguments.Nodes {
				t, valid := f.c.lowerTypeNode(f.c.file, ta, 0)
				if !valid {
					return 0, false
				}
				explicit = append(explicit, t)
			}
			return f.checkExplicitSignature(sig, explicit, argTIDs)
		}
		if hasNew || (int(sig) < len(f.c.arena.kinds) && f.c.arena.kinds[sig] == tkFunction) {
			result, valid := f.c.arena.checkCall(sig, argTIDs, 32)
			if valid && contextResult != invalidIRID {
				return contextResult, true
			}
			return result, valid
		}
		return 0, false
	}
	name := ctorExpr.Text()
	var typeArgs []*ast.Node
	if ne.TypeArguments != nil {
		typeArgs = ne.TypeArguments.Nodes
	}
	if name == "Boolean" || name == "Number" || name == "String" {
		if ne.Arguments != nil {
			for _, arg := range ne.Arguments.Nodes {
				if _, ok := f.lowerExpr(arg, depth+1); !ok {
					return 0, false
				}
			}
		}
		if name == "Boolean" {
			return f.c.addRecord([]string{"valueOf", "toString"}, []uint32{f.c.addFuncType(nil, 0, f.c.tBoolean, false), f.c.addFuncType(nil, 0, f.c.tString, false)}, []uint8{0, 0}), true
		}
		if name == "Number" {
			return f.c.addRecord([]string{"valueOf", "toString"}, []uint32{f.c.addFuncType(nil, 0, f.c.tNumber, false), f.c.addFuncType(nil, 0, f.c.tString, false)}, []uint8{0, 0}), true
		}
		return f.c.tStringProto, true
	}
	if name == "Promise" {
		resElem := f.c.tAny
		if len(typeArgs) == 1 {
			var ok bool
			resElem, ok = f.c.lowerTypeNode(f.c.file, typeArgs[0], 0)
			if !ok {
				return 0, false
			}
		} else if hintTID != invalidIRID {
			if unwrapped, okP := f.c.unwrapPromise(f.c.stripNullish(hintTID, irMaskNullish)); okP {
				resElem = unwrapped
			}
		}
		resolveFn := f.c.addFuncType([]uint32{f.c.addUnion(resElem, f.c.internNominal("Promise", invalidIRID, resElem))}, 0, f.c.tVoid, false)
		rejectFn := f.c.addFuncType([]uint32{f.c.tAny}, 0, f.c.tVoid, false)
		if ne.Arguments != nil && len(ne.Arguments.Nodes) == 1 {
			execArg := ne.Arguments.Nodes[0]
			if execArg.Kind == ast.KindArrowFunction || execArg.Kind == ast.KindFunctionExpression {
				if _, ok := f.lowerFuncExprContextualSync(execArg, []uint32{resolveFn, rejectFn}, true, depth+1); !ok {
					return 0, false
				}
			} else if execT, ok := f.lowerExpr(execArg, depth+1); !ok {
				return 0, false
			} else if len(typeArgs) == 0 && resElem == f.c.tAny && int(execT) < len(f.c.arena.kinds) && f.c.arena.kinds[execT] == tkFunction && f.c.arena.dataB[execT] >= 1 {
				resParam := f.c.arena.elems[f.c.arena.dataA[execT]]
				if int(resParam) < len(f.c.arena.kinds) && f.c.arena.kinds[resParam] == tkFunction && f.c.arena.dataB[resParam] >= 1 {
					resElem = f.c.arena.elems[f.c.arena.dataA[resParam]]
				}
			}
		} else {
			return 0, false
		}
		return f.c.internNominal("Promise", invalidIRID, resElem), true
	}
	if name == "ReadableStream" {
		elemT := f.c.tAny
		if len(typeArgs) == 1 {
			var ok bool
			elemT, ok = f.c.lowerTypeNode(f.c.file, typeArgs[0], 0)
			if !ok {
				return 0, false
			}
		}
		ctrlRec := f.c.addRecord(
			[]string{"enqueue", "close", "error", "desiredSize"},
			[]uint32{
				f.c.addFuncType([]uint32{elemT}, 0, f.c.tVoid, false),
				f.c.addFuncType(nil, 0, f.c.tVoid, false),
				f.c.addFuncType([]uint32{f.c.tAny}, 0, f.c.tVoid, false),
				f.c.addUnion(f.c.tNumber, f.c.tNull),
			},
			[]uint8{0, 0, 0, flagReadonly},
		)
		voidOrProm := f.c.addUnion(f.c.tVoid, f.c.internNominal("Promise", invalidIRID, f.c.tAny))
		srcRec := f.c.addRecord(
			[]string{"start", "pull", "cancel", "type", "autoAllocateChunkSize"},
			[]uint32{
				f.c.addFuncType([]uint32{ctrlRec}, 1, voidOrProm, false),
				f.c.addFuncType([]uint32{ctrlRec}, 1, voidOrProm, false),
				f.c.addFuncType([]uint32{f.c.tAny}, 0, voidOrProm, false),
				f.c.tString,
				f.c.tNumber,
			},
			[]uint8{flagOptional, flagOptional, flagOptional, flagOptional, flagOptional},
		)
		if ne.Arguments != nil {
			if len(ne.Arguments.Nodes) > 2 {
				return 0, false
			}
			if len(ne.Arguments.Nodes) >= 1 {
				at, ok := f.lowerExprWithHint(ne.Arguments.Nodes[0], srcRec, depth+1)
				if !ok || !f.c.arena.isSubtype(at, f.c.addUnion(srcRec, f.c.tUndefined), 32) {
					return 0, false
				}
			}
			if len(ne.Arguments.Nodes) >= 2 {
				if _, ok := f.lowerExpr(ne.Arguments.Nodes[1], depth+1); !ok {
					return 0, false
				}
			}
		}
		if len(typeArgs) > 0 {
			return f.c.lowerBuiltinTypeRef(f.c.file, "ReadableStream", typeArgs, 0)
		}
		if hintTID != invalidIRID && int(hintTID) < len(f.c.arena.kinds) && f.c.arena.kinds[hintTID] == tkNominal && f.c.arena.dataA[hintTID] == f.c.nominals["ReadableStream"] {
			return hintTID, true
		}
		return f.c.lowerBuiltinTypeRef(f.c.file, "ReadableStream", nil, 0)
	}
	if name == "WritableStream" {
		elemT := f.c.tAny
		if len(typeArgs) >= 1 {
			if t0, ok0 := f.c.lowerTypeNode(f.c.file, typeArgs[0], 0); ok0 {
				elemT = t0
			}
		}
		ctrlRec := f.c.addRecord(
			[]string{"error", "signal"},
			[]uint32{
				f.c.addFuncType([]uint32{f.c.tAny}, 0, f.c.tVoid, false),
				f.c.tObject,
			},
			[]uint8{0, flagReadonly},
		)
		voidOrProm := f.c.addUnion(f.c.tVoid, f.c.internNominal("Promise", invalidIRID, f.c.tVoid))
		sinkHint := f.c.addRecord(
			[]string{"start", "write", "close", "abort"},
			[]uint32{
				f.c.addFuncType([]uint32{ctrlRec}, 0, f.c.tAny, false),
				f.c.addFuncType([]uint32{elemT, ctrlRec}, 0, voidOrProm, false),
				f.c.addFuncType(nil, 0, voidOrProm, false),
				f.c.addFuncType([]uint32{f.c.tAny}, 0, voidOrProm, false),
			},
			[]uint8{flagOptional, flagOptional, flagOptional, flagOptional},
		)
		if ne.Arguments != nil {
			if len(ne.Arguments.Nodes) > 2 {
				return 0, false
			}
			for i, a := range ne.Arguments.Nodes {
				var argT uint32
				var okA bool
				if i == 0 {
					argT, okA = f.lowerExprWithHint(a, sinkHint, depth+1)
					if !okA || !f.c.arena.isSubtype(argT, sinkHint, 32) {
						return 0, false
					}
				} else {
					argT, okA = f.lowerExpr(a, depth+1)
					if !okA || !f.c.arena.isSubtype(argT, f.c.tObject, 32) {
						return 0, false
					}
				}
			}
		}
		wsRec := f.c.addRecord(
			[]string{"locked", "abort", "close", "getWriter"},
			[]uint32{
				f.c.tBoolean,
				f.c.addFuncType([]uint32{f.c.tAny}, 0, f.c.internNominal("Promise", invalidIRID, f.c.tVoid), false),
				f.c.addFuncType(nil, 0, f.c.internNominal("Promise", invalidIRID, f.c.tVoid), false),
				f.c.addFuncType(nil, 0, f.c.tObject, false),
			},
			[]uint8{flagReadonly, 0, 0, 0},
		)
		wsNom := f.c.internNominal("WritableStream", wsRec, elemT)
		f.c.arena.addFlags(wsNom, flagAlias)
		return wsNom, true
	}
	if name == "TransformStream" {
		inT, outT := f.c.tAny, f.c.tAny
		if len(typeArgs) >= 1 {
			if t0, ok := f.c.lowerTypeNode(f.c.file, typeArgs[0], 0); ok {
				inT = t0
			}
		}
		if len(typeArgs) >= 2 {
			if t1, ok := f.c.lowerTypeNode(f.c.file, typeArgs[1], 0); ok {
				outT = t1
			}
		}
		ctrlRec := f.c.addRecord(
			[]string{"enqueue", "terminate", "error", "desiredSize"},
			[]uint32{
				f.c.addFuncType([]uint32{outT}, 0, f.c.tVoid, false),
				f.c.addFuncType(nil, 0, f.c.tVoid, false),
				f.c.addFuncType([]uint32{f.c.tAny}, 0, f.c.tVoid, false),
				f.c.addUnion(f.c.tNumber, f.c.tNull),
			},
			[]uint8{0, 0, 0, flagReadonly},
		)
		if ne.Arguments != nil && len(ne.Arguments.Nodes) > 0 {
			if len(ne.Arguments.Nodes) > 3 || ne.Arguments.Nodes[0].Kind != ast.KindObjectLiteralExpression {
				return 0, false
			}
			for _, prop := range ne.Arguments.Nodes[0].Properties() {
				if prop.Name() == nil || !ast.IsIdentifier(prop.Name()) {
					return 0, false
				}
				pn := prop.Name().Text()
				var fnNode *ast.Node
				if prop.Kind == ast.KindMethodDeclaration {
					fnNode = prop
				} else if prop.Kind == ast.KindPropertyAssignment && (prop.Initializer().Kind == ast.KindArrowFunction || prop.Initializer().Kind == ast.KindFunctionExpression) {
					fnNode = prop.Initializer()
				}
				if fnNode != nil && (pn == "start" || pn == "transform" || pn == "flush") {
					var ep []uint32
					if pn == "transform" {
						ep = []uint32{inT, ctrlRec}
					} else {
						ep = []uint32{ctrlRec}
					}
					if _, ok := f.lowerFuncExprContextual(fnNode, ep, depth+1); !ok {
						return 0, false
					}
				} else {
					return 0, false
				}
			}
			for _, extra := range ne.Arguments.Nodes[1:] {
				et, okE := f.lowerExpr(extra, depth+1)
				if !okE || !f.c.arena.isSubtype(et, f.c.tObject, 32) {
					return 0, false
				}
			}
		}
		if len(typeArgs) > 0 {
			return f.c.lowerBuiltinTypeRef(f.c.file, "TransformStream", typeArgs, 0)
		}
		return f.c.lowerBuiltinTypeRef(f.c.file, "TransformStream", nil, 0)
	}
	if name == "Set" || name == "Map" || name == "WeakMap" || name == "WeakSet" {
		var argTIDs []uint32
		if ne.Arguments != nil {
			for _, arg := range ne.Arguments.Nodes {
				at, ok := f.lowerExpr(arg, depth+1)
				if !ok {
					return 0, false
				}
				argTIDs = append(argTIDs, at)
			}
		}
		if len(typeArgs) > 0 {
			return f.c.lowerBuiltinTypeRef(f.c.file, name, typeArgs, 0)
		}
		if name == "Set" {
			elT := f.c.tAny
			if len(argTIDs) == 1 && int(argTIDs[0]) < len(f.c.arena.kinds) {
				a0 := argTIDs[0]
				switch f.c.arena.kinds[a0] {
				case tkArray:
					elT = f.c.arena.dataA[a0]
				case tkTuple:
					st, cnt := f.c.arena.dataA[a0], f.c.arena.dataB[a0]
					if cnt > 0 {
						elT = f.c.addUnion(f.c.arena.elems[st : st+cnt]...)
					}
				case tkPrim, tkLiteral:
					if f.c.arena.masks[a0]&irMaskString != 0 {
						elT = f.c.tString
					}
				}
			}
			return f.c.makeSetType(elT), true
		}
		if name == "Map" {
			return f.c.makeMapType(f.c.tAny, f.c.tAny), true
		}
		if name == "WeakMap" {
			kT, vT := f.c.tAny, f.c.tAny
			if len(typeArgs) == 2 {
				if kt, ok1 := f.c.lowerTypeNode(f.c.file, typeArgs[0], depth+1); ok1 {
					if vt, ok2 := f.c.lowerTypeNode(f.c.file, typeArgs[1], depth+1); ok2 {
						kT, vT = kt, vt
					}
				}
			}
			wmNom := f.c.internNominal("WeakMap", invalidIRID, kT)
			wmRec := f.c.addRecord(
				[]string{"get", "set", "has", "delete", "sym:Symbol.toStringTag"},
				[]uint32{
					f.c.addFuncType([]uint32{kT}, 1, f.c.addUnion(vT, f.c.tUndefined), false),
					f.c.addFuncType([]uint32{kT, vT}, 2, wmNom, false),
					f.c.addFuncType([]uint32{kT}, 1, f.c.tBoolean, false),
					f.c.addFuncType([]uint32{kT}, 1, f.c.tBoolean, false),
					f.c.tString,
				},
				[]uint8{0, 0, 0, 0, flagReadonly},
			)
			f.c.arena.patchDataB(wmNom, wmRec)
			return wmNom, true
		}
		if name == "WeakSet" {
			elT := f.c.tAny
			if len(typeArgs) == 1 {
				if et, ok1 := f.c.lowerTypeNode(f.c.file, typeArgs[0], depth+1); ok1 {
					elT = et
				}
			}
			wsNom := f.c.internNominal("WeakSet", invalidIRID, elT)
			wsRec := f.c.addRecord(
				[]string{"add", "has", "delete", "sym:Symbol.toStringTag"},
				[]uint32{
					f.c.addFuncType([]uint32{elT}, 1, wsNom, false),
					f.c.addFuncType([]uint32{elT}, 1, f.c.tBoolean, false),
					f.c.addFuncType([]uint32{elT}, 1, f.c.tBoolean, false),
					f.c.tString,
				},
				[]uint8{0, 0, 0, flagReadonly},
			)
			f.c.arena.patchDataB(wsNom, wsRec)
			return wsNom, true
		}
		return f.c.internNominal(name, f.c.tObject, invalidIRID), true
	}
	if info := f.c.classInfos[name]; info != nil && f.vars[name] == nil {
		ctorToCheck := info.ctorTID
		contextual := false
		isGenericClass := info.clsNode != nil && len(info.clsNode.TypeParameters()) > 0
		if isGenericClass && len(typeArgs) == 0 {
			if inferred := f.c.contextualClassArgs(info, hintTID); inferred != nil {
				subst := make(map[uint32]uint32, len(inferred))
				for i, tp := range info.clsNode.TypeParameters() {
					subst[info.typeParamEnv[tp.Name().Text()]] = inferred[i]
				}
				for tp, arg := range subst {
					if con := f.c.arena.dataB[tp]; con != invalidIRID && !f.c.arena.isSubtype(arg, f.c.substType(con, subst, 0), 32) {
						return 0, false
					}
				}
				var valid bool
				ctorToCheck, valid = f.c.contextualConstructor(f.c.file, interfaceInstance{info.clsNode, inferred})
				if !valid {
					return 0, false
				}
				contextual = true
			}
		}
		if isGenericClass && !contextual {
			tps := info.clsNode.TypeParameters()
			if len(typeArgs) > len(tps) {
				return 0, false
			}
			prevEnv := f.c.typeParamEnv
			newEnv := make(map[string]uint32, len(prevEnv)+len(tps))
			for k, v := range prevEnv {
				newEnv[k] = v
			}
			for i, tp := range tps {
				var bound uint32 = f.c.tAny
				if i < len(typeArgs) {
					var okT bool
					bound, okT = f.c.lowerTypeNode(f.c.file, typeArgs[i], 0)
					if !okT {
						return 0, false
					}
				}
				newEnv[tp.Name().Text()] = bound
			}
			var ctorNode *ast.Node
			for _, m := range info.clsNode.Members() {
				if m.Kind == ast.KindConstructor {
					ctorNode = m
					break
				}
			}
			if ctorNode != nil {
				f.c.typeParamEnv = newEnv
				instCtor, okC := f.c.lowerSignatureType(f.c.file, ctorNode, nil, 0)
				f.c.typeParamEnv = prevEnv
				if !okC {
					return 0, false
				}
				ctorToCheck = instCtor
			} else if info.hasBase {
				subst := map[uint32]uint32{}
				for _, tp := range tps {
					subst[info.typeParamEnv[tp.Name().Text()]] = newEnv[tp.Name().Text()]
				}
				ctorToCheck = f.c.substType(ctorToCheck, subst, 0)
			} else {
				if ne.Arguments != nil && len(ne.Arguments.Nodes) != 0 {
					return 0, false
				}
				return info.nomTID, true
			}
		} else if len(typeArgs) > 0 {
			return 0, false
		}
		argTIDs := make([]uint32, 0)
		if ne.Arguments != nil {
			var pStart, pCnt uint32
			if int(ctorToCheck) < len(f.c.arena.kinds) && f.c.arena.kinds[ctorToCheck] == tkFunction {
				pStart, pCnt = f.c.arena.dataA[ctorToCheck], f.c.arena.dataB[ctorToCheck]
			}
			for i, arg := range ne.Arguments.Nodes {
				var argHint uint32 = invalidIRID
				if uint32(i) < pCnt {
					argHint = f.c.arena.elems[pStart+uint32(i)]
				}
				at, ok := f.lowerExprWithHint(arg, argHint, depth+1)
				if !ok {
					return 0, false
				}
				// thisの非公開メンバー用レコードにないimplementsの情報は公開型から検証する。
				if arg.Kind == ast.KindThisKeyword && at == f.thisTID && argHint != invalidIRID && int(f.c.currentThisTID) < len(f.c.arena.kinds) && f.c.arena.kinds[at] == tkNominal {
					pub := f.c.currentThisTID
					if f.c.arena.kinds[pub] == tkNominal && f.c.arena.dataA[at] == f.c.arena.dataA[pub] && f.c.arena.isSubtype(pub, argHint, 32) {
						at = pub
					}
				}
				argTIDs = append(argTIDs, at)
			}
		}
		retT, ok := f.c.arena.checkCall(ctorToCheck, argTIDs, 32)
		if !ok {
			if irTraceEnabled && int(ctorToCheck) < len(f.c.arena.kinds) && f.c.arena.kinds[ctorToCheck] == tkFunction {
				cst, ccnt := f.c.arena.dataA[ctorToCheck], f.c.arena.dataB[ctorToCheck]
				for ai, at := range argTIDs {
					if uint32(ai) < ccnt {
						pt := f.c.arena.elems[cst+uint32(ai)]
						if !f.c.arena.isSubtype(at, pt, 32) {
							irTrace(f.c.file, "new %s arg[%d] failed: %d(k=%d) not <: %d(k=%d)", name, ai, at, f.c.arena.kinds[at], pt, f.c.arena.kinds[pt])
						}
					}
				}
			}
			irTrace(f.c.file, "new %s checkCall failed: ctor=%d nArgs=%d", name, ctorToCheck, len(argTIDs))
			return 0, false
		}
		if contextual {
			return hintTID, true
		}
		// 明示引数が検査済みのimplementsと完全に一致する場合に限り、その具体化を返す。
		if isGenericClass && len(typeArgs) == len(info.clsNode.TypeParameters()) {
			result, valid := f.c.resolveDeclaredType(f.c.file, name, typeArgs, 0)
			if valid {
				if want := f.c.contextualClassArgs(info, hintTID); want != nil {
					for i, arg := range typeArgs {
						t, ok := f.c.lowerTypeNode(f.c.file, arg, 0)
						if !ok || f.c.genericArgID(t, 4) != f.c.genericArgID(want[i], 4) {
							return result, true
						}
					}
					return hintTID, true
				}
			}
			return result, valid
		}
		if isGenericClass {
			return info.nomTID, true
		}
		return retT, true
	}
	if name == "Proxy" && ne.Arguments != nil && len(ne.Arguments.Nodes) == 2 {
		targetT, ok0 := f.lowerExpr(ne.Arguments.Nodes[0], depth+1)
		if !ok0 {
			return 0, false
		}
		strSym := f.c.addUnion(f.c.tString, f.c.tSymbol)
		anyArr := f.c.arena.addNode(tkArray, 0, 0, f.c.tAny, 0)
		mkMethod := func(params []uint32, minArgs uint64, ret uint32) uint32 {
			fn := f.c.addFuncType(params, minArgs, ret, false)
			f.c.arena.addFlags(fn, flagMethod)
			return fn
		}
		handlerHint := f.c.addRecord(
			[]string{"get", "set", "apply", "has", "construct", "deleteProperty", "ownKeys", "getOwnPropertyDescriptor", "getPrototypeOf", "setPrototypeOf", "defineProperty", "isExtensible", "preventExtensions"},
			[]uint32{
				mkMethod([]uint32{targetT, strSym, f.c.tAny}, 0, f.c.tAny),
				mkMethod([]uint32{targetT, strSym, f.c.tAny, f.c.tAny}, 0, f.c.tBoolean),
				mkMethod([]uint32{targetT, f.c.tAny, anyArr}, 0, f.c.tAny),
				mkMethod([]uint32{targetT, strSym}, 0, f.c.tBoolean),
				mkMethod([]uint32{targetT, anyArr, f.c.tAny}, 0, f.c.tObject),
				mkMethod([]uint32{targetT, strSym}, 0, f.c.tBoolean),
				mkMethod([]uint32{targetT}, 0, f.c.arena.addNode(tkArray, 0, 0, strSym, 0)),
				mkMethod([]uint32{targetT, strSym}, 0, f.c.tAny),
				mkMethod([]uint32{targetT}, 0, f.c.addUnion(f.c.tObject, f.c.tNull)),
				mkMethod([]uint32{targetT, f.c.addUnion(f.c.tObject, f.c.tNull)}, 0, f.c.tBoolean),
				mkMethod([]uint32{targetT, strSym, f.c.tAny}, 0, f.c.tBoolean),
				mkMethod([]uint32{targetT}, 0, f.c.tBoolean),
				mkMethod([]uint32{targetT}, 0, f.c.tBoolean),
			},
			[]uint8{flagOptional, flagOptional, flagOptional, flagOptional, flagOptional, flagOptional, flagOptional, flagOptional, flagOptional, flagOptional, flagOptional, flagOptional, flagOptional},
		)
		handlerT, ok1 := f.lowerExprWithHint(ne.Arguments.Nodes[1], handlerHint, depth+1)
		if !ok1 || !f.c.arena.isSubtype(handlerT, handlerHint, 32) {
			return 0, false
		}
		return targetT, true
	}
	if len(typeArgs) > 0 && name != "Uint8Array" && name != "Array" && name != "Promise" && name != "ReadableStream" && name != "TransformStream" &&
		f.vars[name] == nil && (f.c.imported[name] == nil || !ast.IsClassDeclaration(f.c.imported[name])) {
		return 0, false
	}
	v := f.vars[name]
	if v == nil {
		if tid, found := f.c.moduleVals[name]; found {
			if _, _, constructible := f.c.arena.lookupProp(tid, f.c.internKey("__new"), 32); constructible {
				v = &irVar{flowTID: tid}
			}
		}
	} else {
		f.prog.emit(opMarkUsed, v.slot, 0, 0)
	}
	if v != nil {
		argTIDs := make([]uint32, 0)
		if ne.Arguments != nil {
			var pStart, pCnt uint32
			var ctorSubst map[uint32]uint32
			ctorT := v.flowTID
			for d := 0; d < 6 && int(ctorT) < len(f.c.arena.kinds) && f.c.arena.kinds[ctorT] == tkNominal && f.c.arena.flags[ctorT]&flagAlias != 0 && f.c.arena.dataB[ctorT] != invalidIRID; d++ {
				ctorT = f.c.arena.dataB[ctorT]
			}
			if newFn, _, okN := f.c.arena.lookupProp(ctorT, f.c.internKey("__new"), 32); okN {
				ctorT = newFn
			}
			if int(ctorT) < len(f.c.arena.kinds) && f.c.arena.kinds[ctorT] == tkFunction {
				pStart, pCnt = f.c.arena.dataA[ctorT], f.c.arena.dataB[ctorT]
				if len(typeArgs) == 0 && hintTID != invalidIRID && int(hintTID) < len(f.c.arena.kinds) && f.c.arena.kinds[hintTID] == tkNominal {
					if hta := uint32(f.c.arena.masks[hintTID]); hta != invalidIRID {
						if tps := f.c.fnTypeParams[ctorT]; len(tps) == 1 {
							ctorSubst = map[uint32]uint32{tps[0]: hta}
						}
					}
				}
			}
			for ai, arg := range ne.Arguments.Nodes {
				if arg.Kind == ast.KindSpreadElement {
					st, okS := f.lowerExpr(arg.Expression(), depth+1)
					if !okS {
						return 0, false
					}
					if int(st) < len(f.c.arena.kinds) && f.c.arena.kinds[st] == tkArray && int(v.flowTID) < len(f.c.arena.kinds) {
						hasRestFn := f.c.arena.kinds[v.flowTID] == tkFunction && f.c.arena.flags[v.flowTID]&flagRest != 0
						if !hasRestFn && f.c.arena.kinds[v.flowTID] == tkIntersection {
							ist, icnt := f.c.arena.dataA[v.flowTID], f.c.arena.dataB[v.flowTID]
							for ii := uint32(0); ii < icnt; ii++ {
								im := f.c.arena.elems[ist+ii]
								if int(im) < len(f.c.arena.kinds) && f.c.arena.kinds[im] == tkFunction && f.c.arena.flags[im]&flagRest != 0 {
									hasRestFn = true
									break
								}
							}
						}
						if hasRestFn {
							argTIDs = append(argTIDs, f.c.arena.dataA[st])
							continue
						}
					}
					return 0, false
				}
				var argHint uint32 = invalidIRID
				if uint32(ai) < pCnt {
					argHint = f.c.arena.elems[pStart+uint32(ai)]
					if ctorSubst != nil {
						argHint = f.c.substType(argHint, ctorSubst, 0)
					}
				}
				at, ok := f.lowerExprWithHint(arg, argHint, depth+1)
				if !ok {
					return 0, false
				}
				if argHint != invalidIRID && f.c.arena.kinds[at] == tkIntersection && !f.c.arena.isSubtype(at, argHint, 32) {
					if merged := f.c.mergeRecordIntersection(at); merged != at && f.c.arena.isSubtype(merged, argHint, 32) {
						at = merged
					}
				}
				argTIDs = append(argTIDs, at)
			}
		}
		// Handle union of constructors (e.g. `typeof JWEInvalid | typeof JWSInvalid`).
		if int(v.flowTID) < len(f.c.arena.kinds) && f.c.arena.kinds[v.flowTID] == tkUnion {
			st, cnt := f.c.arena.dataA[v.flowTID], f.c.arena.dataB[v.flowTID]
			if cnt == 0 {
				return 0, false
			}
			rets := make([]uint32, 0, cnt)
			for i := uint32(0); i < cnt; i++ {
				rt, ok := f.c.arena.checkCall(f.c.arena.elems[st+i], argTIDs, 32)
				if !ok {
					return 0, false
				}
				rets = append(rets, rt)
			}
			return f.c.addUnion(rets...), true
		}
		var retT uint32
		var ok bool
		callTarget := v.flowTID
		if newFn, _, okN := f.c.arena.lookupProp(callTarget, f.c.internKey("__new"), 32); okN {
			callTarget = newFn
		}
		if len(typeArgs) > 0 {
			var expTA []uint32
			for _, ta := range typeArgs {
				if tid, okT := f.c.lowerTypeNode(f.c.file, ta, 0); okT {
					expTA = append(expTA, tid)
				} else {
					return 0, false
				}
			}
			if rtG, okG := f.checkCallWithCalleeTypeParamsExplicit(callTarget, argTIDs, expTA); okG {
				retT, ok = rtG, true
			}
		}
		if !ok {
			retT, ok = f.c.arena.checkCall(callTarget, argTIDs, 32)
		}
		if !ok || (len(typeArgs) == 0 && hintTID != invalidIRID && int(hintTID) < len(f.c.arena.kinds) && f.c.arena.kinds[hintTID] == tkNominal && uint32(f.c.arena.masks[hintTID]) != invalidIRID && !f.c.arena.isSubtype(retT, hintTID, 32)) {
			var expTA []uint32
			if hintTID != invalidIRID && int(hintTID) < len(f.c.arena.kinds) && f.c.arena.kinds[hintTID] == tkNominal {
				if hta := uint32(f.c.arena.masks[hintTID]); hta != invalidIRID {
					expTA = []uint32{hta}
				}
			}
			if rtG, okG := f.checkCallWithCalleeTypeParamsExplicit(callTarget, argTIDs, expTA); okG {
				retT, ok = rtG, true
			}
		}
		if !ok {
			return 0, false
		}
		return retT, true
	}
	argTIDs := make([]uint32, 0)
	if ne.Arguments != nil {
		for _, arg := range ne.Arguments.Nodes {
			if arg.Kind == ast.KindSpreadElement {
				st, ok := f.lowerExpr(arg.Expression(), depth+1)
				if !ok || int(st) >= len(f.c.arena.kinds) {
					return 0, false
				}
				if f.c.arena.kinds[st] == tkTuple {
					tst, tcnt := f.c.arena.dataA[st], f.c.arena.dataB[st]
					for ti := uint32(0); ti < tcnt; ti++ {
						argTIDs = append(argTIDs, f.c.arena.elems[tst+ti])
					}
					continue
				}
				if f.c.arena.kinds[st] == tkArray && f.c.arena.dataA[st] == f.c.tAny {
					argTIDs = append(argTIDs, f.c.tAny)
					continue
				}
				return 0, false
			}
			at, ok := f.lowerExpr(arg, depth+1)
			if !ok {
				return 0, false
			}
			argTIDs = append(argTIDs, at)
		}
	}
	if decl := f.c.imported[name]; decl != nil && ast.IsClassDeclaration(decl) {
		f.c.importUsed[name] = true
		if inst, found := f.c.importedClassInstances[hintTID]; found && inst.decl == decl && ne.TypeArguments == nil {
			if ctor, ok := f.c.contextualConstructor(f.c.importFile[name], inst); ok {
				if _, valid := f.c.arena.checkCall(ctor, argTIDs, 32); !valid {
					return 0, false
				}
				return hintTID, true
			}
		}
		ctorT, ok := f.c.resolveDeclValueType(f.c.importFile[name], decl)
		if !ok {
			return 0, false
		}
		retT, ok := f.c.arena.checkCall(ctorT, argTIDs, 32)
		if !ok {
			if rt, okG := f.checkCallWithCalleeTypeParams(ctorT, argTIDs); okG {
				retT, ok = rt, true
			} else {
				return 0, false
			}
		}
		if len(typeArgs) > 0 {
			if instT, okI := f.c.resolveDeclaredTypeIn(f.c.file, f.c.importFile[name], name, typeArgs, 0); okI {
				return instT, true
			}
		} else if len(decl.TypeParameters()) > 0 {
			if instT, okI := f.c.instantiateClassWithAny(f.c.importFile[name], decl); okI {
				return instT, true
			}
		}
		return retT, true
	}
	switch name {
	case "Uint8Array":
		if len(typeArgs) == 1 {
			return f.c.lowerBuiltinTypeRef(f.c.file, "Uint8Array", typeArgs, 0)
		}
		if len(argTIDs) == 0 || (len(argTIDs) >= 1 && (f.c.arena.isSubtype(argTIDs[0], f.c.tNumber, 32) || argTIDs[0] == f.c.tArrayBuffer ||
			(int(argTIDs[0]) < len(f.c.arena.kinds) && (f.c.arena.kinds[argTIDs[0]] == tkArray || f.c.arena.kinds[argTIDs[0]] == tkTuple)))) {
			return f.c.internNominal("Uint8Array", f.c.arena.dataB[f.c.tUint8Array], f.c.tArrayBuffer), true
		}
		return f.c.tUint8Array, true
	case "String":
		return f.c.internNominal("String", f.c.tStringProto, invalidIRID), true
	case "Int8Array", "Int16Array", "Int32Array", "Uint16Array", "Uint32Array", "Uint8ClampedArray", "Float32Array", "Float64Array":
		if len(typeArgs) == 1 {
			return f.c.lowerBuiltinTypeRef(f.c.file, name, typeArgs, 0)
		}
		return f.c.internNominal(name, f.c.arena.dataB[f.c.tUint8Array], f.c.tArrayBuffer), true
	case "Array":
		elemT := f.c.tAny
		if len(typeArgs) == 1 {
			var ok bool
			elemT, ok = f.c.lowerTypeNode(f.c.file, typeArgs[0], 0)
			if !ok {
				return 0, false
			}
			if len(argTIDs) == 1 {
				if !f.c.arena.isSubtype(argTIDs[0], f.c.tNumber, 32) && !f.c.arena.isSubtype(argTIDs[0], elemT, 32) {
					return 0, false
				}
			} else if len(argTIDs) > 1 {
				for _, at := range argTIDs {
					if !f.c.arena.isSubtype(at, elemT, 32) {
						return 0, false
					}
				}
			}
		} else if len(argTIDs) > 1 {
			elemT = f.c.addUnion(argTIDs...)
		}
		return f.c.arena.addNode(tkArray, 0, 0, elemT, 0), true
	case "ArrayBuffer":
		if len(argTIDs) > 2 || (len(argTIDs) >= 1 && !f.c.arena.isSubtype(argTIDs[0], f.c.tNumber, 32)) {
			return 0, false
		}
		return f.c.tArrayBuffer, true
	case "Error", "TypeError", "RangeError", "SyntaxError", "DOMException", "AggregateError":
		return f.c.tError, true
	case "RegExp":
		return f.c.tRegExp, true
	case "Date":
		dateT, _ := f.c.lowerBuiltinTypeRef(f.c.file, "Date", nil, 0)
		if len(argTIDs) == 1 {
			validArg := f.c.addUnion(f.c.tString, f.c.tNumber, dateT)
			if !f.c.arena.isSubtype(argTIDs[0], validArg, 32) {
				if !f.c.suppressesLine(ne.AsNode()) && !f.c.suppressesLine(ne.Arguments.Nodes[0]) {
					return 0, false
				}
			}
		} else if len(argTIDs) > 1 {
			if len(argTIDs) > 7 {
				return 0, false
			}
			for _, at := range argTIDs {
				if !f.c.arena.isSubtype(at, f.c.tNumber, 32) {
					if !f.c.suppressesLine(ne.AsNode()) {
						return 0, false
					}
					break
				}
			}
		}
		return dateT, true
	case "TextEncoder":
		t, _ := f.c.lowerBuiltinTypeRef(f.c.file, "TextEncoder", nil, 0)
		return t, true
	case "CompressionStream", "DecompressionStream":
		fmtT := f.c.addUnion(f.c.addStringLiteral("deflate"), f.c.addStringLiteral("deflate-raw"), f.c.addStringLiteral("gzip"))
		if len(argTIDs) != 1 || !f.c.arena.isSubtype(argTIDs[0], fmtT, 32) {
			return 0, false
		}
		t, _ := f.c.lowerBuiltinTypeRef(f.c.file, name, nil, 0)
		return t, true
	case "TextDecoder", "TextEncoderStream", "TextDecoderStream":
		t, _ := f.c.lowerBuiltinTypeRef(f.c.file, name, nil, 0)
		return t, true
	case "Response":
		resT, ok := f.c.lowerBuiltinTypeRef(f.c.file, "Response", nil, 0)
		if !ok {
			return 0, false
		}
		if len(argTIDs) > 2 {
			return 0, false
		}
		if len(argTIDs) >= 1 {
			blobT, _ := f.c.lowerBuiltinTypeRef(f.c.file, "Blob", nil, 0)
			fdT, _ := f.c.lowerBuiltinTypeRef(f.c.file, "FormData", nil, 0)
			uspT, _ := f.c.lowerBuiltinTypeRef(f.c.file, "URLSearchParams", nil, 0)
			rsT, _ := f.c.lowerBuiltinTypeRef(f.c.file, "ReadableStream", nil, 0)
			dvT, _ := f.c.lowerBuiltinTypeRef(f.c.file, "DataView", nil, 0)
			bodyInitT := f.c.addUnion(f.c.tString, blobT, f.c.tArrayBuffer, f.c.tUint8Array, dvT, fdT, uspT, rsT, f.c.tNull, f.c.tUndefined)
			if !f.c.arena.isSubtype(argTIDs[0], bodyInitT, 32) {
				irTrace(f.c.file, "new Response body failed: arg0=%d(k=%d) not <: bodyInit=%d", argTIDs[0], f.c.arena.kinds[argTIDs[0]], bodyInitT)
				return 0, false
			}
		}
		if len(argTIDs) >= 2 {
			hdrT, _ := f.c.lowerBuiltinTypeRef(f.c.file, "Headers", nil, 0)
			pairStart := uint32(len(f.c.arena.elems))
			f.c.arena.elems = append(f.c.arena.elems, f.c.tString, f.c.tString)
			hdrPairs := f.c.arena.addNode(tkArray, 0, 0, f.c.arena.addNode(tkTuple, 0, 0, pairStart, 2), 0)
			hdrRec := f.c.addRecordKeys([]uint32{keyIndexString}, []uint32{f.c.tString}, []uint8{0})
			hdrInitT := f.c.addUnion(hdrT, hdrPairs, hdrRec, f.c.tUndefined)
			initRec := f.c.addRecord(
				[]string{"status", "statusText", "headers"},
				[]uint32{f.c.addUnion(f.c.tNumber, f.c.tUndefined), f.c.addUnion(f.c.tString, f.c.tUndefined), hdrInitT},
				[]uint8{flagOptional, flagOptional, flagOptional},
			)
			initT := f.c.addUnion(initRec, f.c.tUndefined)
			if !f.c.arena.isSubtype(argTIDs[1], initT, 32) {
				irTrace(f.c.file, "new Response init failed: arg1=%d(k=%d) not <: init=%d", argTIDs[1], f.c.arena.kinds[argTIDs[1]], initT)
				return 0, false
			}
		}
		return resT, true
	case "Request":
		reqT, ok := f.c.lowerBuiltinTypeRef(f.c.file, "Request", nil, 0)
		if !ok {
			return 0, false
		}
		if len(argTIDs) < 1 || len(argTIDs) > 2 {
			return 0, false
		}
		urlT, _ := f.c.lowerBuiltinTypeRef(f.c.file, "URL", nil, 0)
		if !f.c.arena.isSubtype(argTIDs[0], f.c.addUnion(f.c.tString, urlT, reqT), 32) {
			return 0, false
		}
		if len(argTIDs) >= 2 {
			blobT, _ := f.c.lowerBuiltinTypeRef(f.c.file, "Blob", nil, 0)
			fdT, _ := f.c.lowerBuiltinTypeRef(f.c.file, "FormData", nil, 0)
			uspT, _ := f.c.lowerBuiltinTypeRef(f.c.file, "URLSearchParams", nil, 0)
			rsT, _ := f.c.lowerBuiltinTypeRef(f.c.file, "ReadableStream", nil, 0)
			dvT, _ := f.c.lowerBuiltinTypeRef(f.c.file, "DataView", nil, 0)
			bodyInitT := f.c.addUnion(f.c.tString, blobT, f.c.tArrayBuffer, f.c.tUint8Array, dvT, fdT, uspT, rsT, f.c.tNull, f.c.tUndefined)
			hdrT, _ := f.c.lowerBuiltinTypeRef(f.c.file, "Headers", nil, 0)
			sigT, _ := f.c.lowerBuiltinTypeRef(f.c.file, "AbortSignal", nil, 0)
			pairStart := uint32(len(f.c.arena.elems))
			f.c.arena.elems = append(f.c.arena.elems, f.c.tString, f.c.tString)
			hdrPairs := f.c.arena.addNode(tkArray, 0, 0, f.c.arena.addNode(tkTuple, 0, 0, pairStart, 2), 0)
			hdrRec := f.c.addRecordKeys([]uint32{keyIndexString}, []uint32{f.c.tString}, []uint8{0})
			hdrInitT := f.c.addUnion(hdrT, hdrPairs, hdrRec, f.c.tUndefined)
			initRec := f.c.addRecord(
				[]string{"body", "headers", "method", "signal", "cache", "credentials", "integrity", "keepalive", "mode", "redirect", "referrer", "referrerPolicy", "duplex"},
				[]uint32{
					bodyInitT,
					hdrInitT,
					f.c.addUnion(f.c.tString, f.c.tUndefined),
					f.c.addUnion(sigT, f.c.tNull, f.c.tUndefined),
					f.c.addUnion(f.c.tString, f.c.tUndefined),
					f.c.addUnion(f.c.tString, f.c.tUndefined),
					f.c.addUnion(f.c.tString, f.c.tUndefined),
					f.c.addUnion(f.c.tBoolean, f.c.tUndefined),
					f.c.addUnion(f.c.tString, f.c.tUndefined),
					f.c.addUnion(f.c.tString, f.c.tUndefined),
					f.c.addUnion(f.c.tString, f.c.tUndefined),
					f.c.addUnion(f.c.tString, f.c.tUndefined),
					f.c.addUnion(f.c.tString, f.c.tUndefined),
				},
				[]uint8{flagOptional, flagOptional, flagOptional, flagOptional, flagOptional, flagOptional, flagOptional, flagOptional, flagOptional, flagOptional, flagOptional, flagOptional, flagOptional},
			)
			initT := f.c.addUnion(initRec, f.c.tUndefined)
			if !f.c.arena.isSubtype(argTIDs[1], initT, 32) {
				irTrace(f.c.file, "new Response init failed: arg1=%d(k=%d) not <: init=%d", argTIDs[1], f.c.arena.kinds[argTIDs[1]], initT)
				return 0, false
			}
		}
		return reqT, true
	case "WebSocket":
		if len(argTIDs) < 1 || len(argTIDs) > 2 {
			return 0, false
		}
		urlT, _ := f.c.lowerBuiltinTypeRef(f.c.file, "URL", nil, 0)
		if !f.c.arena.isSubtype(argTIDs[0], f.c.addUnion(f.c.tString, urlT), 32) {
			return 0, false
		}
		if len(argTIDs) == 2 {
			protoT := f.c.addUnion(f.c.tString, f.c.arena.addNode(tkArray, 0, 0, f.c.tString, 0), f.c.tUndefined)
			if !f.c.arena.isSubtype(argTIDs[1], protoT, 32) {
				return 0, false
			}
		}
		if wsT, ok := f.c.resolveDeclaredType(f.c.file, "WebSocket", nil, 0); ok {
			return wsT, true
		}
		return f.c.internNominal("WebSocket", f.c.tObject, invalidIRID), true
	case "Headers", "URL", "URLSearchParams", "AbortController", "Blob", "File", "FormData", "DataView", "MessageEvent", "Event", "CustomEvent":
		t, ok := f.c.lowerBuiltinTypeRef(f.c.file, name, nil, 0)
		if !ok {
			return 0, false
		}
		return t, true
	case "ReadableStream", "TransformStream", "Promise":
		if len(typeArgs) > 0 {
			return f.c.lowerBuiltinTypeRef(f.c.file, name, typeArgs, 0)
		}
		t, ok := f.c.lowerBuiltinTypeRef(f.c.file, name, nil, 0)
		if !ok {
			return 0, false
		}
		return t, true
	}
	return 0, false
}

// 引数から推論できないAsyncIterableIterator<I<T>>のTを代入先の同じインターフェースから求める。
func (c *irModuleChecker) contextualIteratorSignature(fn, hint uint32) uint32 {
	tps := c.fnTypeParams[fn]
	a := &c.arena
	if len(tps) != 1 || a.kinds[fn] != tkFunction || a.dataB[tps[0]] != invalidIRID {
		return fn
	}
	start, count := a.dataA[fn], a.dataB[fn]
	result := a.elems[start+count]
	if a.kinds[result] != tkNominal || (a.dataA[result] != c.nominals["AsyncGenerator"] && a.dataA[result] != c.nominals["AsyncIterableIterator"]) || a.dataB[result] == invalidIRID {
		return fn
	}
	target := c.stripNullish(hint, irMaskNullish)
	if a.kinds[target] != tkNominal || a.dataA[target] != a.dataA[result] {
		return fn
	}
	src := c.interfaceInstanceAt(uint32(a.masks[result]))
	dst := c.interfaceInstanceAt(uint32(a.masks[target]))
	if src.decl == nil || src.decl != dst.decl || len(src.args) != 1 || len(dst.args) != 1 || src.args[0] != tps[0] {
		return fn
	}
	subst := map[uint32]uint32{tps[0]: dst.args[0]}
	for _, param := range a.elems[start : start+count] {
		if c.substType(param, subst, 0) != param {
			return fn
		}
	}
	// nextと非同期イテレータの自己参照にも同じ置換を適用する。
	element := c.substType(uint32(a.masks[result]), subst, 0)
	gen := a.addNode(tkNominal, a.flags[result], uint64(element), a.dataA[result], invalidIRID)
	subst[result] = gen
	rec := c.substType(a.dataB[result], subst, 0)
	a.patchDataB(gen, rec)
	return c.substType(fn, subst, 0)
}

func (f *irFuncCtx) lowerCallExpr(ce *ast.CallExpression, depth int) (uint32, bool) {
	return f.lowerCallExprWithHint(ce, invalidIRID, depth)
}

func (f *irFuncCtx) lowerCallExprWithHint(ce *ast.CallExpression, retHint uint32, depth int) (uint32, bool) {
	delete(f.c.callPredicates, ce)
	if ce.Expression.Kind == ast.KindImportKeyword {
		// 非リテラルの文字列を使う動的importはモジュールを静的に特定できない。
		// 固定パスやオプション付きの呼び出しは共有チェッカーで解決する。
		if f.c.program == nil || f.c.program.Options().Module != core.ModuleKindESNext ||
			f.c.names.globals == nil || !f.c.names.globals.promiseConstructor || !f.c.names.globals.unmodified("Promise") ||
			!f.c.names.globals.unmodified("PromiseConstructor") || ce.Arguments == nil ||
			len(ce.Arguments.Nodes) != 1 || ce.TypeArguments != nil || !ast.IsIdentifier(ce.Arguments.Nodes[0]) {
			return 0, false
		}
		path, ok := f.lowerExpr(ce.Arguments.Nodes[0], depth+1)
		if !ok || path != f.c.tString {
			return 0, false
		}
		return f.c.internNominal("Promise", invalidIRID, f.c.tAny), true
	}
	if ast.IsPropertyAccessExpression(ce.Expression) && ast.IsIdentifier(ce.Expression.Expression()) &&
		ce.Expression.Expression().Text() == "Iterator" && ast.IsIdentifier(ce.Expression.Name()) &&
		ce.Expression.Name().Text() == "from" && len(ce.Arguments.Nodes) == 1 && f.vars["Iterator"] == nil {
		argT, okA := f.lowerExpr(ce.Arguments.Nodes[0], depth+1)
		if okA {
			elT := f.c.iterableElemType(argT, 0)
			if elT == f.c.tUnknown {
				if nextFn, okN := f.c.lookupProp(argT, "next"); okN && int(nextFn) < len(f.c.arena.kinds) && f.c.arena.kinds[nextFn] == tkFunction {
					resT := f.c.arena.elems[f.c.arena.dataA[nextFn]+f.c.arena.dataB[nextFn]]
					if vt, okV := f.c.lookupProp(resT, "value"); okV {
						elT = vt
					}
				}
			}
			if elT != f.c.tUnknown {
				return f.c.makeIteratorObject(elT), true
			}
		}
	}
	// Object.entries(record) / Object.values(record) preserve value type V for Record<string, V>.
	if ast.IsPropertyAccessExpression(ce.Expression) && ast.IsIdentifier(ce.Expression.Expression()) &&
		ce.Expression.Expression().Text() == "Object" && ast.IsIdentifier(ce.Expression.Name()) &&
		(ce.Expression.Name().Text() == "entries" || ce.Expression.Name().Text() == "values") && ce.TypeArguments == nil &&
		ce.Arguments != nil && len(ce.Arguments.Nodes) == 1 && ce.Arguments.Nodes[0].Kind != ast.KindSpreadElement {
		if argT, okA := f.lowerExpr(ce.Arguments.Nodes[0], depth+1); okA && int(argT) < len(f.c.arena.kinds) {
			eff := argT
			if f.c.arena.kinds[eff] == tkTypeParam && f.c.arena.dataB[eff] != invalidIRID {
				eff = f.c.arena.dataB[eff]
			}
			if int(eff) < len(f.c.arena.kinds) && f.c.arena.kinds[eff] == tkNominal && f.c.arena.dataB[eff] != invalidIRID {
				eff = f.c.arena.dataB[eff]
			}
			if int(eff) < len(f.c.arena.kinds) && f.c.arena.kinds[eff] == tkRecord {
				if valT, _, okV := f.c.arena.lookupProp(eff, keyIndexString, 16); okV {
					if ce.Expression.Name().Text() == "values" {
						return f.c.arena.addNode(tkArray, 0, 0, valT, 0), true
					}
					pairSt := uint32(len(f.c.arena.elems))
					f.c.arena.elems = append(f.c.arena.elems, f.c.tString, valT)
					pairT := f.c.arena.addNode(tkTuple, 0, 0, pairSt, 2)
					return f.c.arena.addNode(tkArray, 0, 0, pairT, 0), true
				}
			}
		}
	}
	if ast.IsPropertyAccessExpression(ce.Expression) && ast.IsIdentifier(ce.Expression.Name()) && ce.TypeArguments == nil {
		mName := ce.Expression.Name().Text()
		if mName == "pipeThrough" && ce.Arguments != nil && len(ce.Arguments.Nodes) >= 1 && len(ce.Arguments.Nodes) <= 2 && ce.Arguments.Nodes[0].Kind != ast.KindSpreadElement {
			if recvT, okR := f.lowerExpr(ce.Expression.Expression(), depth+1); okR &&
				int(recvT) < len(f.c.arena.kinds) && f.c.arena.kinds[recvT] == tkNominal &&
				f.c.nominals["ReadableStream"] != 0 && f.c.arena.dataA[recvT] == f.c.nominals["ReadableStream"] {
				if trT, okT := f.lowerExpr(ce.Arguments.Nodes[0], depth+1); okT {
					outReadable, okOut := f.c.lookupProp(trT, "readable")
					inWritable, okW := f.c.lookupProp(trT, "writable")
					if okOut && okW && int(inWritable) < len(f.c.arena.kinds) && f.c.arena.kinds[inWritable] == tkNominal &&
						f.c.nominals["WritableStream"] != 0 && f.c.arena.dataA[inWritable] == f.c.nominals["WritableStream"] {
						rsElem := uint32(f.c.arena.masks[recvT])
						wsElem := uint32(f.c.arena.masks[inWritable])
						elemOK := rsElem == invalidIRID || wsElem == invalidIRID || f.c.arena.isSubtype(rsElem, wsElem, 32)
						if elemOK {
							if len(ce.Arguments.Nodes) == 2 {
								optT, okO := f.lowerExpr(ce.Arguments.Nodes[1], depth+1)
								pipeOpts := f.c.addRecord(
									[]string{"preventClose", "preventAbort", "preventCancel", "signal"},
									[]uint32{f.c.tBoolean, f.c.tBoolean, f.c.tBoolean, f.c.tObject},
									[]uint8{flagOptional, flagOptional, flagOptional, flagOptional},
								)
								if !okO || !f.c.arena.isSubtype(optT, pipeOpts, 32) {
									return 0, false
								}
							}
							return outReadable, true
						}
					}
				}
			}
		}
		if mName == "call" && len(ce.Arguments.Nodes) == 2 && f.vars["Array"] == nil && f.c.file.Locals["Array"] == nil && ast.IsPropertyAccessExpression(ce.Expression.Expression()) {
			innerPA := ce.Expression.Expression().AsPropertyAccessExpression()
			if ast.IsIdentifier(innerPA.Name()) && innerPA.Name().Text() == "map" && ast.IsPropertyAccessExpression(innerPA.Expression) {
				protoPA := innerPA.Expression.AsPropertyAccessExpression()
				if ast.IsIdentifier(protoPA.Expression) && protoPA.Expression.Text() == "Array" && ast.IsIdentifier(protoPA.Name()) && protoPA.Name().Text() == "prototype" {
					if thisArgT, okT := f.lowerExpr(ce.Arguments.Nodes[0], depth+1); okT {
						if elT := f.c.iterableElemType(thisArgT, 0); elT != invalidIRID {
							cbArg := ce.Arguments.Nodes[1]
							var cbT uint32
							var okCB bool
							if cbArg.Kind == ast.KindArrowFunction || cbArg.Kind == ast.KindFunctionExpression {
								cbT, okCB = f.lowerFuncExprContextualSync(cbArg, []uint32{elT, f.c.tNumber, thisArgT}, true, depth+1)
							} else {
								cbT, okCB = f.lowerExpr(cbArg, depth+1)
								expectedCb := f.c.addFuncType([]uint32{elT, f.c.tNumber, thisArgT}, 1, f.c.tAny, false)
								if okCB && !f.c.arena.isSubtype(cbT, expectedCb, 32) {
									return 0, false
								}
							}
							if okCB && int(cbT) < len(f.c.arena.kinds) && f.c.arena.kinds[cbT] == tkFunction {
								cbRet := f.c.arena.elems[f.c.arena.dataA[cbT]+f.c.arena.dataB[cbT]]
								return f.c.arena.addNode(tkArray, 0, 0, cbRet, 0), true
							}
						}
					}
				}
			}
		}
		if (mName == "map" || mName == "flatMap" || mName == "reduce") && len(ce.Arguments.Nodes) >= 1 {
			if recvT, okR := f.lowerExpr(ce.Expression.Expression(), depth+1); okR &&
				int(recvT) < len(f.c.arena.kinds) && f.c.arena.kinds[recvT] == tkNominal &&
				f.c.nominals["IteratorObject"] != 0 && f.c.arena.dataA[recvT] == f.c.nominals["IteratorObject"] &&
				f.c.arena.masks[recvT] != uint64(invalidIRID) {
				elT := uint32(f.c.arena.masks[recvT])
				cbArg := ce.Arguments.Nodes[0]
				if mName == "map" && len(ce.Arguments.Nodes) == 1 {
					var cbT uint32
					var okCB bool
					if cbArg.Kind == ast.KindArrowFunction || cbArg.Kind == ast.KindFunctionExpression {
						cbT, okCB = f.lowerFuncExprContextualSync(cbArg, []uint32{elT, f.c.tNumber}, true, depth+1)
					} else {
						cbT, okCB = f.lowerExpr(cbArg, depth+1)
					}
					if okCB && int(cbT) < len(f.c.arena.kinds) && f.c.arena.kinds[cbT] == tkFunction {
						cbRet := f.c.arena.elems[f.c.arena.dataA[cbT]+f.c.arena.dataB[cbT]]
						return f.c.makeIteratorObject(cbRet), true
					}
				} else if mName == "flatMap" && len(ce.Arguments.Nodes) == 1 {
					var cbT uint32
					var okCB bool
					if cbArg.Kind == ast.KindArrowFunction || cbArg.Kind == ast.KindFunctionExpression {
						cbT, okCB = f.lowerFuncExprContextualSync(cbArg, []uint32{elT, f.c.tNumber}, true, depth+1)
					} else {
						cbT, okCB = f.lowerExpr(cbArg, depth+1)
					}
					if okCB && int(cbT) < len(f.c.arena.kinds) && f.c.arena.kinds[cbT] == tkFunction {
						cbRet := f.c.arena.elems[f.c.arena.dataA[cbT]+f.c.arena.dataB[cbT]]
						innerEl := f.c.iterableElemType(cbRet, 0)
						if innerEl == f.c.tUnknown {
							if nextFn, okN := f.c.lookupProp(cbRet, "next"); okN && int(nextFn) < len(f.c.arena.kinds) && f.c.arena.kinds[nextFn] == tkFunction {
								resT := f.c.arena.elems[f.c.arena.dataA[nextFn]+f.c.arena.dataB[nextFn]]
								if vt, okV := f.c.lookupProp(resT, "value"); okV {
									innerEl = vt
								}
							}
						}
						if innerEl != f.c.tUnknown {
							return f.c.makeIteratorObject(innerEl), true
						}
					}
				} else if mName == "reduce" && len(ce.Arguments.Nodes) <= 2 {
					accT := elT
					if len(ce.Arguments.Nodes) == 2 {
						var okI bool
						accT, okI = f.lowerExpr(ce.Arguments.Nodes[1], depth+1)
						if !okI {
							accT = invalidIRID
						}
					}
					if accT != invalidIRID {
						var cbT uint32
						var okCB bool
						if cbArg.Kind == ast.KindArrowFunction || cbArg.Kind == ast.KindFunctionExpression {
							cbT, okCB = f.lowerFuncExprContextualSync(cbArg, []uint32{accT, elT, f.c.tNumber}, true, depth+1)
						} else {
							cbT, okCB = f.lowerExpr(cbArg, depth+1)
						}
						for d := 0; okCB && d < 6 && int(cbT) < len(f.c.arena.kinds) && f.c.arena.kinds[cbT] == tkNominal && f.c.arena.flags[cbT]&flagAlias != 0 && f.c.arena.dataB[cbT] != invalidIRID; d++ {
							cbT = f.c.arena.dataB[cbT]
						}
						if okCB && int(cbT) < len(f.c.arena.kinds) && f.c.arena.kinds[cbT] == tkFunction {
							cbRet := f.c.arena.elems[f.c.arena.dataA[cbT]+f.c.arena.dataB[cbT]]
							if f.c.arena.isSubtype(cbRet, accT, 32) {
								return accT, true
							}
							if len(ce.Arguments.Nodes) == 2 {
								return cbRet, true
							}
						}
					}
				}
			}
		}
	}
	// Immediately Invoked Function Expression (IIFE): `((x) => ...)(arg)`
	if calleeExpr := ast.SkipParentheses(ce.Expression); calleeExpr != nil &&
		(calleeExpr.Kind == ast.KindArrowFunction || calleeExpr.Kind == ast.KindFunctionExpression) &&
		len(calleeExpr.TypeParameters()) == 0 {
		var argTIDs []uint32
		if ce.Arguments != nil {
			for _, a := range ce.Arguments.Nodes {
				if a.Kind == ast.KindSpreadElement {
					argTIDs = nil
					break
				}
				at, ok := f.lowerExpr(a, depth+1)
				if !ok {
					return 0, false
				}
				argTIDs = append(argTIDs, at)
			}
		}
		if ce.Arguments == nil || len(argTIDs) == len(ce.Arguments.Nodes) {
			fnT, ok := f.lowerFuncExprContextualWithRet(calleeExpr, argTIDs, retHint, true, depth+1)
			if !ok {
				return 0, false
			}
			return f.c.arena.checkCall(fnT, argTIDs, 32)
		}
	}
	// Evolving empty array `arr.push(x)` / `arr.unshift(x)` (TypeScript evolving array type inference)
	if ast.IsPropertyAccessExpression(ce.Expression) && ast.IsIdentifier(ce.Expression.Expression()) && ast.IsIdentifier(ce.Expression.Name()) {
		mName := ce.Expression.Name().Text()
		if mName == "push" || mName == "unshift" {
			if v := f.vars[ce.Expression.Expression().Text()]; v != nil && v.isEvolving && ce.Arguments != nil && len(ce.Arguments.Nodes) > 0 {
				f.prog.emit(opMarkUsed, v.slot, 0, 0)
				for _, a := range ce.Arguments.Nodes {
					if a.Kind == ast.KindSpreadElement {
						return 0, false
					}
					at, ok := f.lowerExpr(a, depth+1)
					if !ok {
						return 0, false
					}
					if int(at) < len(f.c.arena.kinds) && f.c.arena.kinds[at] == tkLiteral {
						switch f.c.arena.masks[at] {
						case irMaskString:
							at = f.c.tString
						case irMaskNumber:
							at = f.c.tNumber
						case irMaskBoolean:
							at = f.c.tBoolean
						}
					}
					if v.evolvingElem == 0 || v.evolvingElem == f.c.tNever {
						v.evolvingElem = at
					} else {
						v.evolvingElem = f.c.addUnion(v.evolvingElem, at)
					}
				}
				arrT := f.c.arena.addNode(tkArray, 0, 0, v.evolvingElem, 0)
				v.flowTID = arrT
				f.prog.emit(opNarrow, v.slot, arrT, 0)
				return f.c.tNumber, true
			}
		}
	}
	// Promise.resolve(x) / Promise.all([a, b]) / Promise.all(arr) precise return types
	if ast.IsPropertyAccessExpression(ce.Expression) && ast.IsIdentifier(ce.Expression.Expression()) &&
		ce.Expression.Expression().Text() == "Promise" && ast.IsIdentifier(ce.Expression.Name()) {
		mName := ce.Expression.Name().Text()
		if mName == "resolve" {
			if ce.Arguments == nil || len(ce.Arguments.Nodes) == 0 {
				return f.c.internNominal("Promise", invalidIRID, f.c.tVoid), true
			}
			if len(ce.Arguments.Nodes) == 1 {
				at, ok := f.lowerExpr(ce.Arguments.Nodes[0], depth+1)
				if !ok {
					return 0, false
				}
				return f.c.internNominal("Promise", invalidIRID, f.c.unwrapAwaited(at)), true
			}
		} else if mName == "race" && ce.TypeArguments == nil && f.vars["Promise"] == nil && f.c.file.Locals["Promise"] == nil && ce.Arguments != nil && len(ce.Arguments.Nodes) == 1 && ce.Arguments.Nodes[0].Kind == ast.KindArrayLiteralExpression {
			elems := ce.Arguments.Nodes[0].AsArrayLiteralExpression().Elements.Nodes
			var parts []uint32
			allOK := true
			for _, el := range elems {
				if el.Kind == ast.KindSpreadElement {
					allOK = false
					break
				}
				et, okE := f.lowerExpr(el, depth+1)
				if !okE {
					return 0, false
				}
				parts = append(parts, f.c.unwrapAwaited(et))
			}
			if allOK && len(parts) > 0 {
				return f.c.internNominal("Promise", invalidIRID, f.c.addUnion(parts...)), true
			}
		} else if ce.Arguments != nil && len(ce.Arguments.Nodes) == 1 && (mName == "all" || (mName == "allSettled" && ce.Arguments.Nodes[0].Kind == ast.KindArrayLiteralExpression)) {
			arg0 := ce.Arguments.Nodes[0]
			if mName == "allSettled" {
				g := f.c.names.globals
				if f.c.program == nil || !slices.ContainsFunc(f.c.program.GetSourceFiles(), func(sf *ast.SourceFile) bool {
					return sf.FileName() == bundled.LibPath()+"/lib.es2020.promise.d.ts"
				}) {
					return 0, false
				}
				if g == nil || !g.promiseConstructor || !g.unmodified("Promise") || !g.unmodified("PromiseConstructor") || f.vars["Promise"] != nil || f.c.file.Locals["Promise"] != nil || ce.TypeArguments != nil {
					return 0, false
				}
			}
			if arg0.Kind == ast.KindArrayLiteralExpression {
				elems := arg0.AsArrayLiteralExpression().Elements.Nodes
				allSimple := true
				tup := make([]uint32, 0, len(elems))
				for _, el := range elems {
					if el.Kind == ast.KindSpreadElement {
						allSimple = false
						break
					}
					et, ok := f.lowerExpr(el, depth+1)
					if !ok {
						return 0, false
					}
					value := f.c.unwrapAwaited(et)
					if mName == "allSettled" {
						fulfilled := f.c.addRecord([]string{"status", "value"}, []uint32{f.c.addStringLiteral("fulfilled"), value}, []uint8{0, 0})
						rejected := f.c.addRecord([]string{"status", "reason"}, []uint32{f.c.addStringLiteral("rejected"), f.c.tAny}, []uint8{0, 0})
						value = f.c.addUnion(fulfilled, rejected)
					}
					tup = append(tup, value)
				}
				if allSimple {
					st := uint32(len(f.c.arena.elems))
					f.c.arena.elems = append(f.c.arena.elems, tup...)
					tupT := f.c.arena.addNode(tkTuple, 0, 0, st, uint32(len(tup)))
					return f.c.internNominal("Promise", invalidIRID, tupT), true
				}
			} else {
				at, ok := f.lowerExpr(arg0, depth+1)
				if !ok {
					return 0, false
				}
				if int(at) < len(f.c.arena.kinds) && f.c.arena.kinds[at] == tkArray {
					elT := f.c.unwrapAwaited(f.c.arena.dataA[at])
					return f.c.internNominal("Promise", invalidIRID, f.c.arena.addNode(tkArray, 0, 0, elT, 0)), true
				}
			}
		}
	}
	// Promise.prototype.then(onFulfilled, onRejected?) precise return type: Promise<Awaited<R1> | Awaited<R2>>
	if ast.IsPropertyAccessExpression(ce.Expression) && ast.IsIdentifier(ce.Expression.Name()) &&
		ce.Expression.Name().Text() == "then" && ce.Arguments != nil && len(ce.Arguments.Nodes) >= 1 && len(ce.Arguments.Nodes) <= 2 &&
		(ce.Expression.AsPropertyAccessExpression().QuestionDotToken == nil || ce.TypeArguments == nil) {
		// ?.thenでも受信側がすべてPromiseなら短絡は発生しない。
		if recvT, okR := f.lowerExpr(ce.Expression.Expression(), depth+1); okR && int(recvT) < len(f.c.arena.kinds) {
			var valT uint32 = invalidIRID
			var customThenRet uint32 = invalidIRID
			var customThenPromArg uint32 = invalidIRID
			if f.c.arena.kinds[recvT] == tkNominal && f.c.arena.dataA[recvT] == f.c.nominals["Promise"] {
				valT = uint32(f.c.arena.masks[recvT])
				if valT == invalidIRID || int(valT) >= len(f.c.arena.kinds) {
					valT = f.c.tUnknown
				}
			} else if f.c.arena.kinds[recvT] == tkIntersection {
				ist, icnt := f.c.arena.dataA[recvT], f.c.arena.dataB[recvT]
				for ii := uint32(0); ii < icnt; ii++ {
					im := f.c.arena.elems[ist+ii]
					if int(im) < len(f.c.arena.kinds) && f.c.arena.kinds[im] == tkNominal && f.c.arena.dataA[im] == f.c.nominals["Promise"] {
						vt := uint32(f.c.arena.masks[im])
						if vt == invalidIRID || int(vt) >= len(f.c.arena.kinds) {
							vt = f.c.tUnknown
						}
						valT = vt
						break
					}
				}
				if valT != invalidIRID {
					if thenFn, okT := f.c.lookupProp(recvT, "then"); okT && int(thenFn) < len(f.c.arena.kinds) && f.c.arena.kinds[thenFn] == tkFunction {
						thenRet := f.c.arena.elems[f.c.arena.dataA[thenFn]+f.c.arena.dataB[thenFn]]
						if int(thenRet) < len(f.c.arena.kinds) && f.c.arena.kinds[thenRet] == tkIntersection {
							rst, rcnt := f.c.arena.dataA[thenRet], f.c.arena.dataB[thenRet]
							for ri := uint32(0); ri < rcnt; ri++ {
								rm := f.c.arena.elems[rst+ri]
								if int(rm) < len(f.c.arena.kinds) && f.c.arena.kinds[rm] == tkNominal && f.c.arena.dataA[rm] == f.c.nominals["Promise"] {
									customThenRet = thenRet
									customThenPromArg = uint32(f.c.arena.masks[rm])
									break
								}
							}
						}
					}
				}
			} else if f.c.arena.kinds[recvT] == tkUnion {
				ust, ucnt := f.c.arena.dataA[recvT], f.c.arena.dataB[recvT]
				var vals []uint32
				allProm := ucnt > 0
				for ui := uint32(0); ui < ucnt; ui++ {
					um := f.c.arena.elems[ust+ui]
					if int(um) < len(f.c.arena.kinds) && f.c.arena.kinds[um] == tkNominal && f.c.arena.dataA[um] == f.c.nominals["Promise"] {
						vt := uint32(f.c.arena.masks[um])
						if vt == invalidIRID || int(vt) >= len(f.c.arena.kinds) {
							vt = f.c.tUnknown
						}
						vals = append(vals, vt)
					} else {
						allProm = false
						break
					}
				}
				if allProm {
					valT = f.c.addUnion(vals...)
				}
			}
			if valT != invalidIRID {
			var cbRetHint uint32 = invalidIRID
			if retHint != invalidIRID {
				if u, okU := f.c.unwrapPromise(retHint); okU {
					cbRetHint = u
				}
			}
			arg0 := ce.Arguments.Nodes[0]
			var fulRet uint32 = invalidIRID
			ok0 := false
			if arg0.Kind == ast.KindNullKeyword || (ast.IsIdentifier(arg0) && arg0.Text() == "undefined") {
				fulRet = valT
				ok0 = true
			} else if arg0.Kind == ast.KindArrowFunction || arg0.Kind == ast.KindFunctionExpression {
				if cbT, okCB := f.lowerFuncExprContextualWithRet(arg0, []uint32{valT}, cbRetHint, false, depth+1); okCB &&
					int(cbT) < len(f.c.arena.kinds) && f.c.arena.kinds[cbT] == tkFunction {
					fulRet = f.c.unwrapAwaited(f.c.arena.elems[f.c.arena.dataA[cbT]+f.c.arena.dataB[cbT]])
					ok0 = true
				}
			} else if cbT, okCB := f.lowerExpr(arg0, depth+1); okCB {
				if rt, okC := f.c.arena.checkCall(f.c.stripNullish(cbT, irMaskNullish), []uint32{valT}, 32); okC {
					fulRet = f.c.unwrapAwaited(rt)
					ok0 = true
				}
			}
			if ok0 {
				resVal := fulRet
				ok1 := true
				if len(ce.Arguments.Nodes) == 2 {
					arg1 := ce.Arguments.Nodes[1]
					if arg1.Kind == ast.KindNullKeyword || (ast.IsIdentifier(arg1) && arg1.Text() == "undefined") {
						// no-op
					} else if arg1.Kind == ast.KindArrowFunction || arg1.Kind == ast.KindFunctionExpression {
						if cbT, okCB := f.lowerFuncExprContextualWithRet(arg1, []uint32{f.c.tAny}, cbRetHint, false, depth+1); okCB &&
							int(cbT) < len(f.c.arena.kinds) && f.c.arena.kinds[cbT] == tkFunction {
							rejRet := f.c.unwrapAwaited(f.c.arena.elems[f.c.arena.dataA[cbT]+f.c.arena.dataB[cbT]])
							resVal = f.c.addUnion(resVal, rejRet)
						} else {
							ok1 = false
						}
					} else if cbT, okCB := f.lowerExpr(arg1, depth+1); okCB {
						if rt, okC := f.c.arena.checkCall(f.c.stripNullish(cbT, irMaskNullish), []uint32{f.c.tAny}, 32); okC {
							resVal = f.c.addUnion(resVal, f.c.unwrapAwaited(rt))
						} else {
							ok1 = false
						}
					} else {
						ok1 = false
					}
				}
				if ok1 {
					promRet := f.c.internNominal("Promise", invalidIRID, resVal)
					if customThenRet != invalidIRID && customThenPromArg != invalidIRID &&
						int(customThenRet) < len(f.c.arena.kinds) && f.c.arena.kinds[customThenRet] == tkIntersection {
						rst, rcnt := f.c.arena.dataA[customThenRet], f.c.arena.dataB[customThenRet]
						parts := make([]uint32, 0, rcnt)
						for ri := uint32(0); ri < rcnt; ri++ {
							rm := f.c.arena.elems[rst+ri]
							if int(rm) < len(f.c.arena.kinds) && f.c.arena.kinds[rm] == tkNominal && f.c.arena.dataA[rm] == f.c.nominals["Promise"] {
								parts = append(parts, promRet)
							} else if int(rm) < len(f.c.arena.kinds) && f.c.arena.kinds[rm] == tkRecord {
								pst, pcnt := f.c.arena.dataA[rm], f.c.arena.dataB[rm]
								pks := make([]uint32, pcnt)
								pts := make([]uint32, pcnt)
								pfs := make([]uint8, pcnt)
								for pi := uint32(0); pi < pcnt; pi++ {
									pk := f.c.arena.propKeys[pst+pi]
									pks[pi] = pk
									pfs[pi] = f.c.arena.propFlags[pst+pi]
									kn := f.c.keyNames[pk]
									if kn == "then" || kn == "catch" || kn == "finally" {
										if pmt, okPM := f.c.lookupProp(promRet, kn); okPM {
											origPt := f.c.arena.propTypes[pst+pi]
											if kn == "then" && int(pmt) < len(f.c.arena.kinds) && f.c.arena.kinds[pmt] == tkFunction &&
												int(origPt) < len(f.c.arena.kinds) && f.c.arena.kinds[origPt] == tkFunction {
												pmSt, pmCnt := f.c.arena.dataA[pmt], f.c.arena.dataB[pmt]
												origRet := f.c.arena.elems[f.c.arena.dataA[origPt]+f.c.arena.dataB[origPt]]
												pmParams := make([]uint32, pmCnt)
												copy(pmParams, f.c.arena.elems[pmSt:pmSt+pmCnt])
												pts[pi] = f.c.addFuncType(pmParams, f.c.arena.masks[pmt], origRet, f.c.arena.flags[pmt]&flagRest != 0)
												continue
											}
											pts[pi] = pmt
											continue
										}
									}
									pts[pi] = f.c.arena.propTypes[pst+pi]
								}
								parts = append(parts, f.c.addRecordKeys(pks, pts, pfs))
							} else {
								parts = append(parts, rm)
							}
						}
						return f.c.addIntersection(parts...), true
					}
					return promRet, true
				}
			}
			}
		}
	}
	// Precise `Promise<T>.catch(onRejected)` return type: `Promise<T | Awaited<R>>`.
	if ast.IsPropertyAccessExpression(ce.Expression) && ast.IsIdentifier(ce.Expression.Name()) &&
		ce.Expression.Name().Text() == "catch" && ce.TypeArguments == nil &&
		ce.Arguments != nil && len(ce.Arguments.Nodes) == 1 {
		if recvT, okR := f.lowerExpr(ce.Expression.Expression(), depth+1); okR {
			effRecv := recvT
			isOptCatch := ce.QuestionDotToken != nil || ast.IsOptionalChain(ce.AsNode()) ||
				ce.Expression.AsPropertyAccessExpression().QuestionDotToken != nil
			if isOptCatch {
				effRecv = f.c.stripNullish(effRecv, irMaskNullish|irMaskVoid)
			}
			if valT, okP := f.c.unwrapPromise(effRecv); okP && valT != effRecv {
				var cbRetHint uint32 = invalidIRID
				if retHint != invalidIRID {
					if u, okU := f.c.unwrapPromise(retHint); okU && u != retHint {
						cbRetHint = u
					}
				}
				arg0 := ce.Arguments.Nodes[0]
				resVal := valT
				ok0 := false
				if arg0.Kind == ast.KindNullKeyword || (ast.IsIdentifier(arg0) && arg0.Text() == "undefined") {
					ok0 = true
				} else if arg0.Kind == ast.KindArrowFunction || arg0.Kind == ast.KindFunctionExpression {
					if cbT, okCB := f.lowerFuncExprContextualWithRet(arg0, []uint32{f.c.tAny}, cbRetHint, false, depth+1); okCB &&
						int(cbT) < len(f.c.arena.kinds) && f.c.arena.kinds[cbT] == tkFunction {
						rejRet := f.c.unwrapAwaited(f.c.arena.elems[f.c.arena.dataA[cbT]+f.c.arena.dataB[cbT]])
						resVal = f.c.addUnion(resVal, rejRet)
						ok0 = true
					}
				} else if cbT, okCB := f.lowerExpr(arg0, depth+1); okCB {
					if rt, okC := f.c.arena.checkCall(cbT, []uint32{f.c.tAny}, 32); okC {
						resVal = f.c.addUnion(resVal, f.c.unwrapAwaited(rt))
						ok0 = true
					}
				}
				if ok0 {
					out := f.c.internNominal("Promise", invalidIRID, resVal)
					if isOptCatch {
						out = f.c.addUnion(out, f.c.tUndefined)
					}
					return out, true
				}
			}
		}
	}
	// Generic function/method call instantiation (both explicit `fn<T>(...)` and inferred `fn(arg)`).
	var genFnDecl *ast.Node
	var genFnFile *ast.SourceFile
	var genFnName string
	if ast.IsPropertyAccessExpression(ce.Expression) && ce.Expression.Expression().Kind == ast.KindThisKeyword && ce.Expression.Name() != nil {
		mName := ce.Expression.Name().Text()
		for _, ci := range f.c.classInfos {
			if ci.clsNode != nil && (ci.nomTID == f.thisTID || (f.thisTID != invalidIRID && int(ci.nomTID) < len(f.c.arena.kinds) && int(f.thisTID) < len(f.c.arena.kinds) && f.c.arena.kinds[ci.nomTID] == tkNominal && f.c.arena.kinds[f.thisTID] == tkNominal && f.c.arena.dataA[ci.nomTID] == f.c.arena.dataA[f.thisTID])) {
				for _, cm := range ci.clsNode.Members() {
					if cm.Name() == nil || (!ast.IsIdentifier(cm.Name()) && cm.Name().Kind != ast.KindPrivateIdentifier) || cm.Name().Text() != mName {
						continue
					}
					if cm.Kind == ast.KindPropertyDeclaration && cm.AsPropertyDeclaration().Type == nil && cm.Initializer() != nil &&
						(cm.Initializer().Kind == ast.KindArrowFunction || cm.Initializer().Kind == ast.KindFunctionExpression) &&
						len(cm.Initializer().TypeParameters()) > 0 {
						genFnDecl = cm.Initializer()
						genFnFile = f.c.file
						genFnName = mName
						break
					}
					if cm.Kind == ast.KindMethodDeclaration && len(cm.TypeParameters()) > 0 {
						genFnDecl = cm
						genFnFile = f.c.file
						genFnName = mName
						break
					}
				}
				break
			}
		}
	} else if ast.IsPropertyAccessExpression(ce.Expression) && ast.IsIdentifier(ce.Expression.Expression()) && ast.IsIdentifier(ce.Expression.Name()) && f.vars[ce.Expression.Expression().Text()] == nil {
		nsName := ce.Expression.Expression().Text()
		mName := ce.Expression.Name().Text()
		var mDecl *ast.Node
		var mFile *ast.SourceFile
		var clsDecl *ast.Node
		var clsFile *ast.SourceFile
		if imp := f.c.imported[nsName]; imp != nil && ast.IsClassDeclaration(imp) {
			clsDecl = imp
			clsFile = f.c.importFile[nsName]
		} else if sym := f.c.file.Locals[nsName]; sym != nil {
			for _, d := range sym.Declarations {
				if ast.IsClassDeclaration(d) {
					clsDecl = d
					clsFile = f.c.file
					break
				}
			}
		}
		if clsDecl != nil {
			for _, cm := range clsDecl.Members() {
				if !hasModifier(cm, ast.KindStaticKeyword) || cm.Name() == nil || !ast.IsIdentifier(cm.Name()) || cm.Name().Text() != mName {
					continue
				}
				if cm.Kind == ast.KindMethodDeclaration && len(cm.TypeParameters()) > 0 {
					if clsFile != f.c.file {
						f.c.importUsed[nsName] = true
					}
					genFnDecl = cm
					genFnFile = clsFile
					genFnName = mName
					break
				}
			}
		}
		if genFnDecl == nil {
			if d, mf := f.c.resolveLocalNamespaceValueMember(f.c.file, nsName, mName); d != nil {
				mDecl, mFile = d, mf
			} else if nsFile := f.c.namespaces[nsName]; nsFile != nil {
			if d := uniqueExport(nsFile, mName); d != nil {
				mDecl, mFile = d, nsFile
			} else if d, mf := f.c.resolveExportDecl(nsFile, mName, 0); d != nil {
				if (d.Kind == ast.KindInterfaceDeclaration || d.Kind == ast.KindTypeAliasDeclaration) && mf != nil && mf.Symbol != nil {
					if esym := mf.Symbol.Exports[mName]; esym != nil {
						for _, ed := range esym.Declarations {
							if ast.IsFunctionDeclaration(ed) || ast.IsVariableStatement(ed) || ast.IsVariableDeclaration(ed) {
								d = ed
								break
							}
						}
					}
				}
				mDecl, mFile = d, mf
			} else if nsFile.Symbol != nil && nsFile.Symbol.Exports != nil {
				if sym := nsFile.Symbol.Exports[mName]; sym != nil {
					for _, d := range sym.Declarations {
						if ast.IsFunctionDeclaration(d) || ast.IsVariableStatement(d) || ast.IsVariableDeclaration(d) {
							mDecl, mFile = d, nsFile
							break
						}
					}
				}
			}
		}
		}
		if mDecl != nil {
			if ast.IsVariableStatement(mDecl) {
				for _, vd := range mDecl.AsVariableStatement().DeclarationList.AsVariableDeclarationList().Declarations.Nodes {
					if ast.IsIdentifier(vd.Name()) && vd.Name().Text() == mName {
						mDecl = vd
						break
					}
				}
			}
			if ast.IsFunctionDeclaration(mDecl) && len(mDecl.TypeParameters()) > 0 {
				genFnDecl, genFnFile, genFnName = mDecl, mFile, mName
			} else if ast.IsVariableDeclaration(mDecl) && mDecl.Type() == nil && mDecl.Initializer() != nil &&
				(mDecl.Initializer().Kind == ast.KindArrowFunction || mDecl.Initializer().Kind == ast.KindFunctionExpression) &&
				len(mDecl.Initializer().TypeParameters()) > 0 {
				genFnDecl, genFnFile, genFnName = mDecl.Initializer(), mFile, mName
			}
		}
	}
	if ast.IsIdentifier(ce.Expression) || genFnDecl != nil {
		fnName := genFnName
		var candDecls []*ast.Node
		fnFile := genFnFile
		if genFnDecl != nil {
			if genFnFile != nil && genFnFile.Symbol != nil && genFnFile.Symbol.Exports != nil {
				if sym := genFnFile.Symbol.Exports[genFnName]; sym != nil && len(sym.Declarations) > 1 {
					for _, d := range sym.Declarations {
						if ast.IsFunctionDeclaration(d) && d.Body() == nil && len(d.TypeParameters()) > 0 {
							candDecls = append(candDecls, d)
						}
					}
					if len(candDecls) == 0 {
						for _, d := range sym.Declarations {
							if ast.IsFunctionDeclaration(d) && len(d.TypeParameters()) > 0 {
								candDecls = append(candDecls, d)
							}
						}
					}
				}
			}
			if len(candDecls) == 0 {
				candDecls = []*ast.Node{genFnDecl}
			}
		}
		if ast.IsIdentifier(ce.Expression) {
			fnName = ce.Expression.Text()
		}
		if len(candDecls) == 0 {
			if lv := f.vars[fnName]; lv != nil && lv.fnDecl != nil && len(lv.fnDecl.TypeParameters()) > 0 {
				candDecls = []*ast.Node{lv.fnDecl}
				fnFile = f.c.file
			} else if ld := f.c.localFnDecls[fnName]; ld != nil && len(ld.TypeParameters()) > 0 {
				candDecls = []*ast.Node{ld}
				fnFile = f.c.file
			}
		}
		if len(candDecls) == 0 {
			if d := f.c.imported[fnName]; d != nil {
				if (ast.IsInterfaceDeclaration(d) || ast.IsTypeAliasDeclaration(d)) && d.Name() != nil {
					if file := f.c.importFile[fnName]; file != nil && file.Symbol != nil {
						if sym := file.Symbol.Exports[d.Name().Text()]; sym != nil {
							for _, candidate := range sym.Declarations {
								if ast.IsFunctionDeclaration(candidate) || ast.IsVariableDeclaration(candidate) {
									d = candidate
									break
								}
							}
						}
					}
				}
				if ast.IsFunctionDeclaration(d) && (len(d.TypeParameters()) > 0 || f.c.jsxOverloads(fnName, d)) {
					fnFile = f.c.importFile[fnName]
					declName := fnName
					if d.Name() != nil && ast.IsIdentifier(d.Name()) {
						declName = d.Name().Text()
					}
					if fnFile != nil && fnFile.Locals[declName] != nil && len(fnFile.Locals[declName].Declarations) > 1 {
						hasOverloadSig := false
						for _, od := range fnFile.Locals[declName].Declarations {
							if ast.IsFunctionDeclaration(od) && od.Body() == nil {
								hasOverloadSig = true
								break
							}
						}
						for _, od := range fnFile.Locals[declName].Declarations {
							if ast.IsFunctionDeclaration(od) && len(od.TypeParameters()) > 0 {
								if hasOverloadSig && od.Body() != nil {
									continue
								}
								candDecls = append(candDecls, od)
							}
						}
					}
					if len(candDecls) == 0 {
						candDecls = []*ast.Node{d}
					}
				} else if ast.IsVariableDeclaration(d) && d.Type() == nil && d.Initializer() != nil &&
					(d.Initializer().Kind == ast.KindArrowFunction || d.Initializer().Kind == ast.KindFunctionExpression) &&
					len(d.Initializer().TypeParameters()) > 0 {
					candDecls = []*ast.Node{d.Initializer()}
					fnFile = f.c.importFile[fnName]
				}
			} else if sym := f.c.file.Locals[fnName]; sym != nil && len(sym.Declarations) >= 1 {
				hasOverloadSig := false
				for _, d := range sym.Declarations {
					if ast.IsFunctionDeclaration(d) && d.Body() == nil {
						hasOverloadSig = true
						break
					}
				}
				var fnDecls []*ast.Node
				for _, d := range sym.Declarations {
					if ast.IsFunctionDeclaration(d) && len(d.TypeParameters()) > 0 {
						if hasOverloadSig && d.Body() != nil {
							continue
						}
						fnDecls = append(fnDecls, d)
					} else if ast.IsVariableDeclaration(d) && d.Type() == nil && d.Initializer() != nil &&
						(d.Initializer().Kind == ast.KindArrowFunction || d.Initializer().Kind == ast.KindFunctionExpression) &&
						len(d.Initializer().TypeParameters()) > 0 {
						fnDecls = append(fnDecls, d.Initializer())
					}
				}
				// Keep overloads strictly in declaration order (matching TypeScript overload resolution).
				candDecls = append(candDecls, fnDecls...)
				if len(candDecls) > 0 {
					fnFile = f.c.file
				}
			}
		}
		if len(candDecls) > 0 && fnFile != nil {
			for candIdx, fnDecl := range candDecls {
			if fnDecl.Kind == ast.KindFunctionDeclaration && f.vars[fnName] != nil {
				break
			}
			isLastCand := candIdx == len(candDecls)-1
			if fnFile != f.c.file {
				f.c.importUsed[fnName] = true
			}
			args := ce.Arguments.Nodes
			tps := fnDecl.TypeParameters()
			prevEnv := f.c.typeParamEnv
			newEnv := make(map[string]uint32, len(prevEnv)+len(tps))
			for k, v := range prevEnv {
				newEnv[k] = v
			}
			// Explicit type args first
			var explicitArgs []uint32
			explicitOK := true
			if ce.TypeArguments != nil {
				for _, ta := range ce.TypeArguments.Nodes {
					var tArg uint32
					var okT bool
					if ta.Kind == ast.KindTypeQuery && ta.AsTypeQueryNode().TypeArguments == nil && ast.IsIdentifier(ta.AsTypeQueryNode().ExprName) {
						if v := f.vars[ta.AsTypeQueryNode().ExprName.Text()]; v != nil {
							tArg, okT = v.flowTID, true
						}
					}
					if !okT {
						tArg, okT = f.c.lowerTypeNode(f.c.file, ta, 0)
					}
					if !okT {
						explicitOK = false
						break
					}
					explicitArgs = append(explicitArgs, tArg)
				}
			}
			// Infer omitted type args from retHint when return type is `T` or `Record<string, T>`
			retInferred := map[string]uint32{}
			if retHint != invalidIRID && fnDecl.Type() != nil && fnDecl.Type().Kind == ast.KindTypeReference {
				rtr := fnDecl.Type().AsTypeReferenceNode()
				if ast.IsIdentifier(rtr.TypeName) {
					if len(fnDecl.Type().TypeArguments()) == 0 {
						retInferred[rtr.TypeName.Text()] = retHint
					} else if rtr.TypeName.Text() == "Promise" && len(fnDecl.Type().TypeArguments()) == 1 {
						valArg := fnDecl.Type().TypeArguments()[0]
						if valArg.Kind == ast.KindTypeReference && ast.IsIdentifier(valArg.AsTypeReferenceNode().TypeName) && len(valArg.TypeArguments()) == 0 {
							tpName := valArg.AsTypeReferenceNode().TypeName.Text()
							if u, okP := f.c.unwrapPromise(retHint); okP {
								if int(u) < len(f.c.arena.kinds) && f.c.arena.kinds[u] == tkUnion {
									// Contextual union of overloaded generic Promise<T_i> returns (e.g. ParseBody):
									// only erase to `any` if every T_i satisfies the callee type parameter's constraint.
									var conT uint32 = invalidIRID
									for _, tp := range tps {
										if tp.Name().Text() == tpName && tp.AsTypeParameterDeclaration().Constraint != nil {
											if ct, okC := f.c.lowerTypeNode(fnFile, tp.AsTypeParameterDeclaration().Constraint, 0); okC {
												conT = ct
											}
											break
										}
									}
									ust, ucnt := f.c.arena.dataA[u], f.c.arena.dataB[u]
									allCompat := ucnt > 0
									for ui := uint32(0); ui < ucnt; ui++ {
										m := f.c.arena.elems[ust+ui]
										if int(m) >= len(f.c.arena.kinds) || f.c.arena.kinds[m] != tkTypeParam {
											allCompat = false
											break
										}
										if conT != invalidIRID && !f.c.arena.isSubtype(m, conT, 32) {
											allCompat = false
											break
										}
									}
									if allCompat {
										retInferred[tpName] = f.c.tAny
									} else {
										retInferred[tpName] = u
									}
								} else {
									retInferred[tpName] = u
								}
							}
						}
					} else if rtr.TypeName.Text() == "Record" && len(fnDecl.Type().TypeArguments()) == 2 {
						valArg := fnDecl.Type().TypeArguments()[1]
						if valArg.Kind == ast.KindTypeReference && ast.IsIdentifier(valArg.AsTypeReferenceNode().TypeName) {
							if valT, _, okV := f.c.arena.lookupProp(retHint, keyIndexString, 32); okV {
								retInferred[valArg.AsTypeReferenceNode().TypeName.Text()] = valT
							}
						}
					} else if rtr.TypeName.Text() == "IteratorObject" && len(fnDecl.Type().TypeArguments()) >= 1 &&
						int(retHint) < len(f.c.arena.kinds) && f.c.arena.kinds[retHint] == tkNominal &&
						f.c.nominals["IteratorObject"] != 0 && f.c.arena.dataA[retHint] == f.c.nominals["IteratorObject"] {
						if hElem := uint32(f.c.arena.masks[retHint]); hElem != invalidIRID && int(hElem) < len(f.c.arena.kinds) {
							elArg := fnDecl.Type().TypeArguments()[0]
							if elArg.Kind == ast.KindTypeReference && ast.IsIdentifier(elArg.AsTypeReferenceNode().TypeName) && len(elArg.TypeArguments()) == 0 {
								retInferred[elArg.AsTypeReferenceNode().TypeName.Text()] = hElem
							}
						}
					}
				}
				// General structural inference from retHint against generic return type (e.g. `$constructor<T, D>`).
				if len(retInferred) == 0 && len(fnDecl.Type().TypeArguments()) > 0 &&
					!(ast.IsIdentifier(rtr.TypeName) && (rtr.TypeName.Text() == "Promise" || rtr.TypeName.Text() == "Array" || rtr.TypeName.Text() == "ReadonlyArray")) {
					prevEnv := f.c.typeParamEnv
					patEnv := make(map[string]uint32, len(prevEnv)+len(tps))
					for k, v := range prevEnv {
						patEnv[k] = v
					}
					symToTP := make(map[uint32]string, len(tps))
					f.c.typeParamEnv = patEnv
					savedPending := f.c.pendingConstraintSubs
					f.c.pendingConstraintSubs = nil
					for _, tp := range tps {
						nm := tp.Name().Text()
						sid := f.c.internKey("retpat:" + nm)
						symToTP[sid] = nm
						var conTID uint32 = invalidIRID
						if tp.AsTypeParameterDeclaration().Constraint != nil {
							if ct, okC := f.c.lowerTypeNode(fnFile, tp.AsTypeParameterDeclaration().Constraint, 0); okC {
								conTID = ct
							}
						}
						patEnv[nm] = f.c.arena.addNode(tkTypeParam, 0, 0, sid, conTID)
					}
					retPat, okRP := f.c.lowerTypeNode(fnFile, fnDecl.Type(), 0)
					f.c.typeParamEnv = prevEnv
					f.c.pendingConstraintSubs = savedPending
					if okRP {
						// 同じ型の組は、前回より深く探索できる場合だけ再訪する。
						visited := make(map[[2]uint32]int)
						var matchRet func(pat, act uint32, d int)
						matchRet = func(pat, act uint32, d int) {
							if d > 8 || int(pat) >= len(f.c.arena.kinds) || int(act) >= len(f.c.arena.kinds) {
								return
							}
							if f.c.arena.kinds[pat] == tkTypeParam {
								if nm, ok := symToTP[f.c.arena.dataA[pat]]; ok {
									if act != f.c.tAny && act != f.c.tUnknown && act != f.c.tNever {
										if _, exists := retInferred[nm]; !exists {
											retInferred[nm] = act
										}
									}
								}
								return
							}
							pair := [2]uint32{pat, act}
							if prev, seen := visited[pair]; seen && prev <= d {
								return
							}
							visited[pair] = d
							// 同じインターフェースの具体化同士では再帰的なメンバーより先に型引数を照合する。
							p, a := f.c.interfaceInstanceAt(pat), f.c.interfaceInstanceAt(act)
							if p.decl != nil && p.decl == a.decl && len(p.args) == len(a.args) {
								for i, arg := range p.args {
									matchRet(arg, a.args[i], d+1)
								}
							}
							if f.c.arena.kinds[pat] == tkNominal && f.c.arena.kinds[act] == tkNominal &&
								f.c.arena.dataA[pat] == f.c.arena.dataA[act] &&
								uint32(f.c.arena.masks[pat]) != invalidIRID && uint32(f.c.arena.masks[act]) != invalidIRID {
								matchRet(uint32(f.c.arena.masks[pat]), uint32(f.c.arena.masks[act]), d+1)
							}
							if f.c.arena.kinds[pat] == tkNominal && f.c.arena.dataB[pat] != invalidIRID {
								pat = f.c.arena.dataB[pat]
							}
							if f.c.arena.kinds[act] == tkNominal && f.c.arena.dataB[act] != invalidIRID {
								act = f.c.arena.dataB[act]
							}
							if int(pat) >= len(f.c.arena.kinds) || int(act) >= len(f.c.arena.kinds) {
								return
							}
							pk, ak := f.c.arena.kinds[pat], f.c.arena.kinds[act]
							switch pk {
							case tkFunction:
								if ak == tkFunction {
									pst, pcnt := f.c.arena.dataA[pat], f.c.arena.dataB[pat]
									ast0, acnt := f.c.arena.dataA[act], f.c.arena.dataB[act]
									matchRet(f.c.arena.elems[pst+pcnt], f.c.arena.elems[ast0+acnt], d+1)
									n := pcnt
									if acnt < n {
										n = acnt
									}
									for i := uint32(0); i < n; i++ {
										matchRet(f.c.arena.elems[pst+i], f.c.arena.elems[ast0+i], d+1)
									}
								}
							case tkRecord:
								pst, pcnt := f.c.arena.dataA[pat], f.c.arena.dataB[pat]
								for i := uint32(0); i < pcnt; i++ {
									pKey := f.c.arena.propKeys[pst+i]
									if at, _, okA := f.c.arena.lookupProp(act, pKey, 16); okA {
										matchRet(f.c.arena.propTypes[pst+i], at, d+1)
									}
								}
							case tkArray:
								if ak == tkArray {
									matchRet(f.c.arena.dataA[pat], f.c.arena.dataA[act], d+1)
								}
							case tkTuple:
								if ak == tkTuple && f.c.arena.dataB[pat] == f.c.arena.dataB[act] {
									pst, ast0, cnt := f.c.arena.dataA[pat], f.c.arena.dataB[act], f.c.arena.dataB[pat]
									ast0 = f.c.arena.dataA[act]
									for i := uint32(0); i < cnt; i++ {
										matchRet(f.c.arena.elems[pst+i], f.c.arena.elems[ast0+i], d+1)
									}
								}
							}
						}
						matchRet(retPat, retHint, 0)
					}
				}
			}
			if len(args) == 0 && len(retInferred) == 0 && retHint != invalidIRID && len(explicitArgs) == 0 {
				f.inferGetterResult(ce, fnDecl, retInferred)
				if len(retInferred) == 0 && fnDecl.Type() == nil {
					prevEnv2 := f.c.typeParamEnv
					tmpEnv := make(map[string]uint32, len(prevEnv2)+len(tps))
					for k, v := range prevEnv2 {
						tmpEnv[k] = v
					}
					symToTP2 := make(map[uint32]string, len(tps))
					for idxTP, tp := range tps {
						sk := f.c.internKey("retinf:" + strconv.Itoa(idxTP))
						tmpEnv[tp.Name().Text()] = f.c.internTypeParam(sk, invalidIRID)
						symToTP2[sk] = tp.Name().Text()
					}
					f.c.typeParamEnv = tmpEnv
					retPat2, okRP2 := f.c.inferBlockReturnType(fnFile, fnDecl, 0)
					f.c.typeParamEnv = prevEnv2
					if okRP2 {
						strippedHint := f.c.stripNullish(retHint, irMaskNullish)
						var matchR func(pat, act uint32, d int)
						matchR = func(pat, act uint32, d int) {
							if d > 8 || int(pat) >= len(f.c.arena.kinds) || int(act) >= len(f.c.arena.kinds) {
								return
							}
							if f.c.arena.kinds[pat] == tkTypeParam {
								if nm, ok := symToTP2[f.c.arena.dataA[pat]]; ok && act != f.c.tAny && act != f.c.tUnknown && act != f.c.tNever {
									if _, ex := retInferred[nm]; !ex {
										retInferred[nm] = act
									}
								}
								return
							}
							if f.c.arena.kinds[pat] == tkNominal && f.c.arena.kinds[act] == tkNominal && f.c.arena.dataA[pat] == f.c.arena.dataA[act] {
								pa, aa := uint32(f.c.arena.masks[pat]), uint32(f.c.arena.masks[act])
								if pa != invalidIRID && aa != invalidIRID {
									matchR(pa, aa, d+1)
								}
							}
							if f.c.arena.kinds[pat] == tkRecord && f.c.arena.kinds[act] == tkRecord {
								pst, pcnt := f.c.arena.dataA[pat], f.c.arena.dataB[pat]
								for i := uint32(0); i < pcnt; i++ {
									if apt, _, okA := f.c.arena.lookupProp(act, f.c.arena.propKeys[pst+i], 16); okA {
										matchR(f.c.arena.propTypes[pst+i], apt, d+1)
									}
								}
							}
						}
						matchR(retPat2, strippedHint, 0)
					}
				}
			}
			allKnownUpfront := explicitOK && len(explicitArgs) <= len(tps)
			if allKnownUpfront {
				for i, tp := range tps {
					tpDecl := tp.AsTypeParameterDeclaration()
					if i >= len(explicitArgs) && retInferred[tp.Name().Text()] == 0 && tpDecl.DefaultType == nil {
						allKnownUpfront = false
						break
					}
					if i >= len(explicitArgs) && retInferred[tp.Name().Text()] != 0 && tpDecl.Constraint != nil {
						if ct, okC := f.c.lowerTypeNode(fnFile, tpDecl.Constraint, 0); okC && !f.c.arena.isSubtype(retInferred[tp.Name().Text()], ct, 32) {
							delete(retInferred, tp.Name().Text())
							allKnownUpfront = false
							break
						}
					}
				}
			}
			// コールバックの既定値を選ぶ前に、??の左辺の関数型から型引数を推論する。
			if allKnownUpfront && len(explicitArgs) < len(tps) {
				for i, arg := range args {
					if i >= len(fnDecl.Parameters()) || arg.Kind != ast.KindBinaryExpression || arg.AsBinaryExpression().OperatorToken.Kind != ast.KindQuestionQuestionToken {
						continue
					}
					if param := fnDecl.Parameters()[i].Type(); param != nil && param.Kind == ast.KindFunctionType {
						allKnownUpfront = false
						break
					}
				}
			}
			var argTIDs []uint32
			allArgsOK := true
			hasUnannotatedCallback := false
			if !allKnownUpfront {
				argTIDs = make([]uint32, len(args))
				for ai, a := range args {
					if a.Kind == ast.KindSpreadElement {
						allArgsOK = false
						break
					}
					if (a.Kind == ast.KindArrowFunction || a.Kind == ast.KindFunctionExpression) && len(a.Parameters()) > 0 && a.Parameters()[0].Type() == nil {
						hasUnannotatedCallback = true
						argTIDs[ai] = invalidIRID
						continue
					}
					argHint := invalidIRID
					if ai < len(fnDecl.Parameters()) && fnDecl.Parameters()[ai].Type() != nil {
						ptN := fnDecl.Parameters()[ai].Type()
						if a.Kind == ast.KindObjectLiteralExpression && len(retInferred) > 0 {
							prevEnv := f.c.typeParamEnv
							tmpEnv := make(map[string]uint32, len(prevEnv)+len(tps))
							for k, v := range prevEnv {
								tmpEnv[k] = v
							}
							for _, tp := range tps {
								nm := tp.Name().Text()
								if rt, ok := retInferred[nm]; ok {
									tmpEnv[nm] = rt
								} else {
									tmpEnv[nm] = f.c.tAny
								}
							}
							f.c.typeParamEnv = tmpEnv
							savedPend := f.c.pendingConstraintSubs
							f.c.pendingConstraintSubs = nil
							if h, okH := f.c.lowerTypeNode(fnFile, ptN, 0); okH {
								argHint = h
							}
							f.c.pendingConstraintSubs = savedPend
							f.c.typeParamEnv = prevEnv
						}
						if argHint == invalidIRID && ptN.Kind == ast.KindTypeReference && ast.IsIdentifier(ptN.AsTypeReferenceNode().TypeName) && len(ptN.TypeArguments()) == 0 {
							tpName := ptN.AsTypeReferenceNode().TypeName.Text()
							// Readonly<T>の戻り値に対する文脈型をオブジェクトリテラルの各プロパティに伝える。
							if a.Kind == ast.KindObjectLiteralExpression && int(retHint) < len(f.c.arena.kinds) && f.c.arena.kinds[retHint] == tkRecord && len(tps) == 1 && tps[0].Name().Text() == tpName && f.c.readonlyResult(fnFile, fnDecl.Type(), tpName) {
								argHint = retHint
							}
							for _, tp := range tps {
								if tp.Name().Text() == tpName && tp.AsTypeParameterDeclaration().Constraint != nil {
									conNode := tp.AsTypeParameterDeclaration().Constraint
									if conNode.Kind == ast.KindTypeOperator && conNode.AsTypeOperatorNode().Operator == ast.KindReadonlyKeyword {
										conNode = conNode.AsTypeOperatorNode().Type
									}
									if a.Kind == ast.KindArrayLiteralExpression && conNode.Kind == ast.KindTupleType {
										elems := a.AsArrayLiteralExpression().Elements.Nodes
										tupTIDs := make([]uint32, 0, len(elems))
										allLitOK := len(elems) > 0
										for _, el := range elems {
											if el.Kind == ast.KindSpreadElement {
												allLitOK = false
												break
											}
											if ast.IsStringLiteral(el) {
												tupTIDs = append(tupTIDs, f.c.addStringLiteral(el.Text()))
											} else if ast.IsNumericLiteral(el) {
												tupTIDs = append(tupTIDs, f.c.addNumberLiteral(el.Text()))
											} else if el.Kind == ast.KindTrueKeyword {
												tupTIDs = append(tupTIDs, f.c.addBoolLiteral(true))
											} else if el.Kind == ast.KindFalseKeyword {
												tupTIDs = append(tupTIDs, f.c.addBoolLiteral(false))
											} else {
												allLitOK = false
												break
											}
										}
										if allLitOK {
											st := uint32(len(f.c.arena.elems))
											f.c.arena.elems = append(f.c.arena.elems, tupTIDs...)
											argTIDs[ai] = f.c.arena.addNode(tkTuple, 0, uint64(len(tupTIDs)), st, uint32(len(tupTIDs)))
											argHint = 0xFFFFFFFE // sentinel: already lowered
											break
										}
									}
									if ct, okC := f.c.lowerTypeNode(fnFile, tp.AsTypeParameterDeclaration().Constraint, 0); okC {
										argHint = ct
									}
									break
								}
							}
						}
					}
					if argHint == 0xFFFFFFFE {
						continue
					}
					at, okA := f.lowerExprWithHint(a, argHint, depth+1)
					if !okA {
						allArgsOK = false
						break
					}
					argTIDs[ai] = at
				}
			}
			if allArgsOK && explicitOK && len(explicitArgs) <= len(tps) {
				inferred := map[string]uint32{}
				if !allKnownUpfront {
					for pi, p := range fnDecl.Parameters() {
						if pi >= len(argTIDs) || argTIDs[pi] == invalidIRID || p.Type() == nil {
							continue
						}
						ptNode := p.Type()
						if p.AsParameterDeclaration().DotDotDotToken != nil && ptNode.Kind == ast.KindTypeReference {
							tr := ptNode.AsTypeReferenceNode()
							if ast.IsIdentifier(tr.TypeName) && len(ptNode.TypeArguments()) == 0 {
								restElems := argTIDs[pi:]
								rst := uint32(len(f.c.arena.elems))
								f.c.arena.elems = append(f.c.arena.elems, restElems...)
								inferred[tr.TypeName.Text()] = f.c.arena.addNode(tkTuple, 0, 0, rst, uint32(len(restElems)))
								continue
							}
						}
						if ptNode.Kind == ast.KindTypeReference && ast.IsIdentifier(ptNode.AsTypeReferenceNode().TypeName) &&
							ptNode.AsTypeReferenceNode().TypeName.Text() == "Record" && len(ptNode.TypeArguments()) == 2 {
							kArgN, vArgN := ptNode.TypeArguments()[0], ptNode.TypeArguments()[1]
							effRec := argTIDs[pi]
							if int(effRec) < len(f.c.arena.kinds) && f.c.arena.kinds[effRec] == tkTypeParam && f.c.arena.dataB[effRec] != invalidIRID {
								effRec = f.c.arena.dataB[effRec]
							}
							if kArgN.Kind == ast.KindTypeReference && ast.IsIdentifier(kArgN.AsTypeReferenceNode().TypeName) && len(kArgN.TypeArguments()) == 0 {
								if int(effRec) < len(f.c.arena.kinds) && f.c.arena.kinds[effRec] == tkRecord {
									if idxVal, _, hasStrIdx := f.c.arena.lookupProp(effRec, keyIndexString, 16); hasStrIdx {
										kName := kArgN.AsTypeReferenceNode().TypeName.Text()
										if _, exists := inferred[kName]; !exists {
											inferred[kName] = f.c.tString
										}
										if vArgN.Kind == ast.KindTypeReference && ast.IsIdentifier(vArgN.AsTypeReferenceNode().TypeName) && len(vArgN.TypeArguments()) == 0 {
											vName := vArgN.AsTypeReferenceNode().TypeName.Text()
											if _, exists := inferred[vName]; !exists {
												inferred[vName] = idxVal
											}
										}
									}
								}
							}
						}
						if ptNode.Kind == ast.KindTypeReference && ast.IsIdentifier(ptNode.AsTypeReferenceNode().TypeName) && len(ptNode.TypeArguments()) == 0 {
							inferred[ptNode.AsTypeReferenceNode().TypeName.Text()] = argTIDs[pi]
						} else if (ptNode.Kind == ast.KindTypeReference && len(ptNode.TypeArguments()) > 0) ||
							ptNode.Kind == ast.KindUnionType || ptNode.Kind == ast.KindIntersectionType || ptNode.Kind == ast.KindFunctionType ||
							ptNode.Kind == ast.KindArrayType || ptNode.Kind == ast.KindTypeOperator || ptNode.Kind == ast.KindTupleType {
							{
								// Structural/nominal type parameter inference for `param: Wrapper<T>`, union, intersection, or function types.
								markerEnv := make(map[string]uint32, len(prevEnv)+len(tps))
								for k, v := range prevEnv {
									markerEnv[k] = v
								}
								markerToName := make(map[uint32]string, len(tps))
								for _, tp := range tps {
									tpN := tp.Name().Text()
									var con uint32 = invalidIRID
									if tp.AsTypeParameterDeclaration().Constraint != nil {
										f.c.typeParamEnv = markerEnv
										if ct, okC := f.c.lowerTypeNode(fnFile, tp.AsTypeParameterDeclaration().Constraint, 0); okC {
											con = ct
										}
										f.c.typeParamEnv = prevEnv
									}
									mk := f.c.arena.addNode(tkTypeParam, 0, 0, f.c.internKey("__inf:"+tpN), con)
									markerEnv[tpN] = mk
									markerToName[mk] = tpN
								}
								f.c.typeParamEnv = markerEnv
								patTID, okPat := f.c.lowerTypeNode(fnFile, ptNode, 0)
								f.c.typeParamEnv = prevEnv
								if okPat {
									var matchPat func(pat, arg uint32, d int)
									matchPat = func(pat, arg uint32, d int) {
										if d > 8 || int(pat) >= len(f.c.arena.kinds) || int(arg) >= len(f.c.arena.kinds) {
											return
										}
										if nm, isMk := markerToName[pat]; isMk {
											if _, exists := inferred[nm]; !exists {
												inferred[nm] = arg
											}
											return
										}
										pk := f.c.arena.kinds[pat]
										ak := f.c.arena.kinds[arg]
										switch pk {
										case tkArray:
											effA := arg
											for d0 := 0; d0 < 4 && int(effA) < len(f.c.arena.kinds) && f.c.arena.kinds[effA] == tkNominal && f.c.arena.flags[effA]&flagAlias != 0 && f.c.arena.dataB[effA] != invalidIRID; d0++ {
												effA = f.c.arena.dataB[effA]
											}
											if int(effA) < len(f.c.arena.kinds) {
												switch f.c.arena.kinds[effA] {
												case tkArray:
													matchPat(f.c.arena.dataA[pat], f.c.arena.dataA[effA], d+1)
												case tkTuple:
													ast2, acnt := f.c.arena.dataA[effA], f.c.arena.dataB[effA]
													if acnt > 0 {
														matchPat(f.c.arena.dataA[pat], f.c.addUnion(f.c.arena.elems[ast2:ast2+acnt]...), d+1)
													}
												case tkUnion:
													ust, ucnt := f.c.arena.dataA[effA], f.c.arena.dataB[effA]
													var els []uint32
													for ui := uint32(0); ui < ucnt; ui++ {
														um := f.c.arena.elems[ust+ui]
														if int(um) < len(f.c.arena.kinds) {
															if f.c.arena.kinds[um] == tkArray {
																els = append(els, f.c.arena.dataA[um])
															} else if f.c.arena.kinds[um] == tkTuple && f.c.arena.dataB[um] > 0 {
																tst, tcnt := f.c.arena.dataA[um], f.c.arena.dataB[um]
																els = append(els, f.c.arena.elems[tst:tst+tcnt]...)
															}
														}
													}
													if len(els) > 0 {
														matchPat(f.c.arena.dataA[pat], f.c.addUnion(els...), d+1)
													}
												}
											}
										case tkNominal:
											if ak == tkNominal && f.c.arena.dataA[pat] == f.c.arena.dataA[arg] {
												pta, ata := uint32(f.c.arena.masks[pat]), uint32(f.c.arena.masks[arg])
												if pta != invalidIRID && ata != invalidIRID {
													matchPat(pta, ata, d+1)
												}
											}
											if f.c.arena.dataB[pat] != invalidIRID {
												matchPat(f.c.arena.dataB[pat], arg, d+1)
											}
										case tkRecord:
											pst, pcnt := f.c.arena.dataA[pat], f.c.arena.dataB[pat]
											for i := uint32(0); i < pcnt; i++ {
												pkID := f.c.arena.propKeys[pst+i]
												if apt, _, okA := f.c.arena.lookupProp(arg, pkID, 16); okA {
													matchPat(f.c.arena.propTypes[pst+i], apt, d+1)
												}
											}
										case tkUnion:
											pst, pcnt := f.c.arena.dataA[pat], f.c.arena.dataB[pat]
											// Strip concrete null/undefined from arg when pat includes them (e.g. `T | null` vs `HTMLFormElement | null`).
											stripMask := uint64(0)
											for i := uint32(0); i < pcnt; i++ {
												pm := f.c.arena.elems[pst+i]
												if pm == f.c.tNull {
													stripMask |= irMaskNull
												} else if pm == f.c.tUndefined {
													stripMask |= irMaskUndefined
												}
											}
											effArg := arg
											if stripMask != 0 {
												effArg = f.c.stripNullish(arg, stripMask)
											}
											for i := uint32(0); i < pcnt; i++ {
												pm := f.c.arena.elems[pst+i]
												if pm == f.c.tNull || pm == f.c.tUndefined {
													continue
												}
												if int(effArg) < len(f.c.arena.kinds) && f.c.arena.kinds[effArg] == tkUnion {
													ast2, acnt := f.c.arena.dataA[effArg], f.c.arena.dataB[effArg]
													for j := uint32(0); j < acnt; j++ {
														am := f.c.arena.elems[ast2+j]
														if am != f.c.tNull && am != f.c.tUndefined && !f.c.recordsHaveDisjointLiteralProp(pm, am) {
															matchPat(pm, am, d+1)
														}
													}
												} else if effArg != f.c.tNever {
													matchPat(pm, effArg, d+1)
												}
											}
										case tkIntersection:
											pst, pcnt := f.c.arena.dataA[pat], f.c.arena.dataB[pat]
											for i := uint32(0); i < pcnt; i++ {
												pm := f.c.arena.elems[pst+i]
												if ak == tkIntersection {
													ast2, acnt := f.c.arena.dataA[arg], f.c.arena.dataB[arg]
													for j := uint32(0); j < acnt; j++ {
														matchPat(pm, f.c.arena.elems[ast2+j], d+1)
													}
												} else {
													matchPat(pm, arg, d+1)
												}
											}
										case tkTuple:
											if ak == tkTuple {
												pst, pcnt := f.c.arena.dataA[pat], f.c.arena.dataB[pat]
												ast2, acnt := f.c.arena.dataA[arg], f.c.arena.dataB[arg]
												for i := uint32(0); i < pcnt && i < acnt; i++ {
													matchPat(f.c.arena.elems[pst+i], f.c.arena.elems[ast2+i], d+1)
												}
											}
										case tkFunction:
											if ak == tkUnion {
												start, count := f.c.arena.dataA[arg], f.c.arena.dataB[arg]
												for _, member := range f.c.arena.elems[start : start+count] {
													matchPat(pat, member, d+1)
												}
											}
											if ak == tkFunction {
												pst, pcnt := f.c.arena.dataA[pat], f.c.arena.dataB[pat]
												ast2, acnt := f.c.arena.dataA[arg], f.c.arena.dataB[arg]
												patRest := f.c.arena.flags[pat]&flagRest != 0
												argRest := f.c.arena.flags[arg]&flagRest != 0
												if patRest && pcnt > 0 && int(f.c.arena.elems[pst+pcnt-1]) < len(f.c.arena.kinds) && f.c.arena.kinds[f.c.arena.elems[pst+pcnt-1]] == tkTypeParam {
													fixed := pcnt - 1
													for i := uint32(0); i < fixed && i < acnt; i++ {
														matchPat(f.c.arena.elems[pst+i], f.c.arena.elems[ast2+i], d+1)
													}
													restPat := f.c.arena.elems[pst+fixed]
													if argRest && acnt == pcnt {
														matchPat(restPat, f.c.arena.elems[ast2+fixed], d+1)
													} else if acnt >= fixed {
														rem := make([]uint32, 0, acnt-fixed)
														for i := fixed; i < acnt; i++ {
															rem = append(rem, f.c.arena.elems[ast2+i])
														}
														tStart := uint32(len(f.c.arena.elems))
														f.c.arena.elems = append(f.c.arena.elems, rem...)
														matchPat(restPat, f.c.arena.addNode(tkTuple, 0, 0, tStart, uint32(len(rem))), d+1)
													} else {
														matchPat(restPat, f.c.arena.addNode(tkTuple, 0, 0, uint32(len(f.c.arena.elems)), 0), d+1)
													}
												} else {
													for i := uint32(0); i < pcnt && i < acnt; i++ {
														matchPat(f.c.arena.elems[pst+i], f.c.arena.elems[ast2+i], d+1)
													}
												}
												matchPat(f.c.arena.elems[pst+pcnt], f.c.arena.elems[ast2+acnt], d+1)
											}
										}
									}
									matchPat(patTID, argTIDs[pi], 0)
								}
							}
						} else if ptNode.Kind == ast.KindArrayType || (ptNode.Kind == ast.KindTypeOperator && ptNode.AsTypeOperatorNode().Operator == ast.KindReadonlyKeyword && ptNode.AsTypeOperatorNode().Type != nil && ptNode.AsTypeOperatorNode().Type.Kind == ast.KindArrayType) {
							arrN := ptNode
							if arrN.Kind == ast.KindTypeOperator {
								arrN = arrN.AsTypeOperatorNode().Type
							}
							elN := arrN.AsArrayTypeNode().ElementType
							if elN != nil && elN.Kind == ast.KindTypeReference && ast.IsIdentifier(elN.AsTypeReferenceNode().TypeName) && len(elN.TypeArguments()) == 0 {
								if int(argTIDs[pi]) < len(f.c.arena.kinds) && f.c.arena.kinds[argTIDs[pi]] == tkArray {
									inferred[elN.AsTypeReferenceNode().TypeName.Text()] = f.c.arena.dataA[argTIDs[pi]]
								}
							}
						} else if ptNode.Kind == ast.KindFunctionType && int(argTIDs[pi]) < len(f.c.arena.kinds) && f.c.arena.kinds[argTIDs[pi]] == tkFunction {
							ftNode := ptNode.AsFunctionTypeNode()
							retN := ftNode.Type
							if retN != nil && retN.Kind == ast.KindTypeOperator && retN.AsTypeOperatorNode().Operator == ast.KindReadonlyKeyword {
								retN = retN.AsTypeOperatorNode().Type
							}
							fst, fcnt := f.c.arena.dataA[argTIDs[pi]], f.c.arena.dataB[argTIDs[pi]]
							argRet := f.c.arena.elems[fst+fcnt]
							if retN != nil && retN.Kind == ast.KindArrayType {
								elN := retN.AsArrayTypeNode().ElementType
								if elN != nil && elN.Kind == ast.KindTypeReference && ast.IsIdentifier(elN.AsTypeReferenceNode().TypeName) && len(elN.TypeArguments()) == 0 {
									if int(argRet) < len(f.c.arena.kinds) && f.c.arena.kinds[argRet] == tkArray {
										inferred[elN.AsTypeReferenceNode().TypeName.Text()] = f.c.arena.dataA[argRet]
									}
								}
							} else if retN != nil && retN.Kind == ast.KindTypeReference && ast.IsIdentifier(retN.AsTypeReferenceNode().TypeName) && len(retN.TypeArguments()) == 0 {
								inferred[retN.AsTypeReferenceNode().TypeName.Text()] = argRet
							}
						}
					}
					if hasUnannotatedCallback {
						f.c.typeParamEnv = newEnv
						for _, tp := range tps {
							tpName := tp.Name().Text()
							if inf, has := inferred[tpName]; has {
								newEnv[tpName] = inf
							} else if rinf, has := retInferred[tpName]; has {
								newEnv[tpName] = rinf
							} else {
								newEnv[tpName] = f.c.tUnknown
							}
						}
						for pi, a := range args {
							if argTIDs[pi] != invalidIRID {
								continue
							}
							var ep []uint32
							var cbRetHint uint32 = invalidIRID
							if pi < len(fnDecl.Parameters()) && fnDecl.Parameters()[pi].Type() != nil {
								ptN := fnDecl.Parameters()[pi].Type()
								// Unwrap `predicate extends (value: input) => unknown` via tp constraint!
								if ptN.Kind == ast.KindTypeReference && ast.IsIdentifier(ptN.AsTypeReferenceNode().TypeName) {
									for _, tp := range tps {
										if tp.Name().Text() == ptN.AsTypeReferenceNode().TypeName.Text() && tp.AsTypeParameterDeclaration().Constraint != nil {
											ptN = tp.AsTypeParameterDeclaration().Constraint
											break
										}
									}
								}
								if ptN.Kind == ast.KindFunctionType {
									for _, cp := range ptN.Parameters() {
										if cp.Type() != nil {
											if cpt, okC := f.c.lowerTypeNode(fnFile, cp.Type(), 0); okC {
												ep = append(ep, cpt)
											}
										}
									}
									if retHint != invalidIRID && fnDecl.Type() != nil && fnDecl.Type().Kind == ast.KindTypeReference &&
										ast.IsIdentifier(fnDecl.Type().AsTypeReferenceNode().TypeName) &&
										fnDecl.Type().AsTypeReferenceNode().TypeName.Text() == "IteratorObject" &&
										len(fnDecl.Type().TypeArguments()) >= 1 &&
										int(retHint) < len(f.c.arena.kinds) && f.c.arena.kinds[retHint] == tkNominal &&
										f.c.nominals["IteratorObject"] != 0 && f.c.arena.dataA[retHint] == f.c.nominals["IteratorObject"] {
										if hElem := uint32(f.c.arena.masks[retHint]); hElem != invalidIRID && int(hElem) < len(f.c.arena.kinds) {
											rt0 := fnDecl.Type().TypeArguments()[0]
											if rt0.Kind == ast.KindTypeReference && ast.IsIdentifier(rt0.AsTypeReferenceNode().TypeName) && len(rt0.TypeArguments()) == 0 {
												tpN := rt0.AsTypeReferenceNode().TypeName.Text()
												if _, exists := inferred[tpN]; !exists {
													inferred[tpN] = hElem
													newEnv[tpN] = hElem
												}
											}
										}
									}
									if cbRetN := ptN.AsFunctionTypeNode().Type; cbRetN != nil {
										if crt, okR := f.c.lowerTypeNode(fnFile, cbRetN, 0); okR {
											cbRetHint = crt
										}
									}
								}
							}
							prevPending := f.pendingConstTID
							if parent := ce.AsNode().Parent; f.pendingConst != "" && (f.pendingConstTID == invalidIRID || f.pendingConstTID == f.c.tUndefined) &&
								parent != nil && parent.Kind == ast.KindVariableDeclaration && parent.Initializer() == ce.AsNode() {
								if fnDecl.Type() != nil {
									if rtP, okRP := f.c.lowerTypeNode(fnFile, fnDecl.Type(), 0); okRP && rtP != f.c.tVoid {
										f.pendingConstTID = rtP
									}
								} else if rtP, okRP := f.c.inferBlockReturnType(fnFile, fnDecl, 0); okRP && rtP != f.c.tVoid {
									f.pendingConstTID = rtP
								}
							}
							f.c.typeParamEnv = prevEnv
							var at uint32
							var okA bool
							if cbRetHint != invalidIRID {
								at, okA = f.lowerFuncExprContextualWithRet(a, ep, cbRetHint, hasModifier(a, ast.KindAsyncKeyword), depth+1)
							} else {
								at, okA = f.lowerFuncExprContextualSync(a, ep, true, depth+1)
							}
							f.pendingConstTID = prevPending
							f.c.typeParamEnv = newEnv
							if !okA {
								allArgsOK = false
								break
							}
							argTIDs[pi] = at
							if pi < len(fnDecl.Parameters()) && fnDecl.Parameters()[pi].Type() != nil {
								origPT := fnDecl.Parameters()[pi].Type()
								if origPT.Kind == ast.KindTypeReference && ast.IsIdentifier(origPT.AsTypeReferenceNode().TypeName) && len(origPT.TypeArguments()) == 0 {
									inferred[origPT.AsTypeReferenceNode().TypeName.Text()] = at
								}
							}
							if pi < len(fnDecl.Parameters()) && fnDecl.Parameters()[pi].Type() != nil && fnDecl.Parameters()[pi].Type().Kind == ast.KindFunctionType &&
								int(at) < len(f.c.arena.kinds) && f.c.arena.kinds[at] == tkFunction {
								retN := fnDecl.Parameters()[pi].Type().AsFunctionTypeNode().Type
								if retN != nil && retN.Kind == ast.KindTypeOperator && retN.AsTypeOperatorNode().Operator == ast.KindReadonlyKeyword {
									retN = retN.AsTypeOperatorNode().Type
								}
								fst, fcnt := f.c.arena.dataA[at], f.c.arena.dataB[at]
								argRet := f.c.arena.elems[fst+fcnt]
								// コールバックがPromise<T>を返す場合は解決値からTを推論する。
								if retN != nil && retN.Kind == ast.KindTypeReference && ast.IsIdentifier(retN.AsTypeReferenceNode().TypeName) &&
									retN.AsTypeReferenceNode().TypeName.Text() == "Promise" && len(retN.TypeArguments()) == 1 {
									if value, ok := f.c.unwrapPromise(argRet); ok {
										retN, argRet = retN.TypeArguments()[0], value
									}
								}
								if retN != nil && retN.Kind == ast.KindArrayType {
									elN := retN.AsArrayTypeNode().ElementType
									if elN != nil && elN.Kind == ast.KindTypeReference && ast.IsIdentifier(elN.AsTypeReferenceNode().TypeName) && len(elN.TypeArguments()) == 0 {
										if int(argRet) < len(f.c.arena.kinds) && f.c.arena.kinds[argRet] == tkArray {
											inferred[elN.AsTypeReferenceNode().TypeName.Text()] = f.c.arena.dataA[argRet]
										}
									}
								} else if retN != nil && retN.Kind == ast.KindTypeReference && ast.IsIdentifier(retN.AsTypeReferenceNode().TypeName) &&
									retN.AsTypeReferenceNode().TypeArguments == nil && argRet != invalidIRID && argRet != f.c.tUnknown {
									tpName := retN.AsTypeReferenceNode().TypeName.Text()
									for _, tp := range tps {
										if tp.Name().Text() == tpName {
											if _, exists := inferred[tpName]; !exists {
												inferred[tpName] = argRet
											}
											break
										}
									}
								} else if retN != nil && retN.Kind == ast.KindTypeReference && ast.IsIdentifier(retN.AsTypeReferenceNode().TypeName) &&
									retN.AsTypeReferenceNode().TypeName.Text() == "IteratorResult" && len(retN.TypeArguments()) >= 1 {
									elN := retN.TypeArguments()[0]
									if elN.Kind == ast.KindTypeReference && ast.IsIdentifier(elN.AsTypeReferenceNode().TypeName) && len(elN.TypeArguments()) == 0 {
										tpName := elN.AsTypeReferenceNode().TypeName.Text()
										var vals []uint32
										var collectYield func(tid uint32, d int)
										collectYield = func(tid uint32, d int) {
											if d > 4 || int(tid) >= len(f.c.arena.kinds) {
												return
											}
											if f.c.arena.kinds[tid] == tkUnion {
												ust, ucnt := f.c.arena.dataA[tid], f.c.arena.dataB[tid]
												for ui := uint32(0); ui < ucnt; ui++ {
													collectYield(f.c.arena.elems[ust+ui], d+1)
												}
												return
											}
											if dt, _, okD := f.c.arena.lookupProp(tid, f.c.internKey("done"), 8); okD {
												if int(dt) < len(f.c.arena.kinds) && f.c.arena.kinds[dt] == tkLiteral && f.c.arena.masks[dt] == irMaskBoolean && f.c.arena.dataA[dt] == 1 {
													return
												}
											}
											if vt, _, okV := f.c.arena.lookupProp(tid, f.c.internKey("value"), 8); okV {
												vals = append(vals, vt)
											}
										}
										collectYield(argRet, 0)
										if len(vals) > 0 {
											inferred[tpName] = f.c.addUnion(vals...)
										}
									}
								}
							}
						}
						f.c.typeParamEnv = prevEnv
					}
				}
				if !allArgsOK {
					goto fallbackCall
				}
				f.c.typeParamEnv = newEnv
				bindOK := true
				for i, tp := range tps {
					tpDecl := tp.AsTypeParameterDeclaration()
					tpName := tp.Name().Text()
					var bound uint32
					if i < len(explicitArgs) {
						bound = explicitArgs[i]
					} else if inf, has := inferred[tpName]; has {
						bound = inf
							if f.c.jsxAlias != nil && len(args) == 1 && len(fnDecl.Parameters()) == 1 && tpDecl.Constraint == nil && !hasModifier(tp, ast.KindConstKeyword) {
								pt := fnDecl.Parameters()[0].Type()
								if pt != nil && pt.Kind == ast.KindTypeReference && ast.IsIdentifier(pt.AsTypeReferenceNode().TypeName) && pt.AsTypeReferenceNode().TypeName.Text() == tpName {
									if args[0].Kind == ast.KindAsExpression {
										newEnv[tpName] = bound
										continue
									}
									if args[0].Kind == ast.KindObjectLiteralExpression && f.c.arena.kinds[bound] == tkRecord {
										st := f.c.arena.dataA[bound]
										for _, p := range args[0].Properties() {
											if p.Kind == ast.KindPropertyAssignment && ast.IsIdentifier(p.Name()) && ast.IsStringLiteral(p.Initializer()) {
												for j := st; j < st+f.c.arena.dataB[bound]; j++ {
													if f.c.arena.propKeys[j] == f.c.internKey(p.Name().Text()) {
														f.c.arena.patchProp(j, f.c.tString)
													}
												}
											}
										}
									}
								}
							}
						if tpDecl.Constraint == nil && !hasModifier(tp, ast.KindConstKeyword) &&
							int(bound) < len(f.c.arena.kinds) && f.c.arena.kinds[bound] == tkLiteral {
							switch f.c.arena.masks[bound] {
							case irMaskString:
								bound = f.c.tString
							case irMaskNumber:
								bound = f.c.tNumber
							case irMaskBoolean:
								bound = f.c.tBoolean
							}
						}
					} else if rinf, has := retInferred[tpName]; has {
						bound = rinf
					} else if tpDecl.DefaultType != nil {
						var okD bool
						bound, okD = f.c.lowerTypeNode(fnFile, tpDecl.DefaultType, 0)
						if !okD {
							bindOK = false
							break
						}
					} else if tpDecl.Constraint != nil {
						ct, okC := f.c.lowerTypeNode(fnFile, tpDecl.Constraint, 0)
						if !okC {
							bindOK = false
							break
						}
						bound = ct
					} else {
						bound = f.c.tUnknown
					}
					newEnv[tpName] = bound
					if tpDecl.Constraint != nil {
						ct, okC := f.c.lowerTypeNode(fnFile, tpDecl.Constraint, 0)
						if !okC || !f.c.arena.isSubtype(bound, ct, 32) {
							irTrace(f.c.file, "generic call constraint failed: fn=%s tp=%s okC=%v bound=%d(k=%d) ct=%d(k=%d)",
								fnName, tpName, okC, bound, f.c.arena.kinds[bound], ct, f.c.arena.kinds[ct])
							bindOK = false
							break
						}
					}
				}
				if bindOK {
					pTIDs := make([]uint32, 0, len(fnDecl.Parameters()))
					req := uint64(0)
					hasRest := false
					sigOK := true
					for pi, p := range fnDecl.Parameters() {
						pd := p.AsParameterDeclaration()
						contextual := false
						if allKnownUpfront && pi < len(args) && args[pi].Kind == ast.KindObjectLiteralExpression {
							for _, prop := range args[pi].Properties() {
								if prop.Kind == ast.KindGetAccessor || prop.Kind == ast.KindSetAccessor || prop.Kind == ast.KindMethodDeclaration {
									contextual = true
									break
								}
							}
						}
						if !contextual && pi >= len(argTIDs) && pd.DotDotDotToken == nil && (p.QuestionToken() != nil || p.Initializer() != nil) {
							pTIDs = append(pTIDs, f.c.tUnknown)
							continue
						}
						var pt uint32
						if p.Type() != nil {
							var okP bool
							pt, okP = f.c.lowerTypeNode(fnFile, p.Type(), 0)
							if !okP {
								sigOK = false
								break
							}
						} else if p.Initializer() != nil && p.Initializer().Kind == ast.KindAsExpression {
							var okP bool
							pt, okP = f.c.lowerTypeNode(fnFile, p.Initializer().AsAsExpression().Type, 0)
							if !okP {
								sigOK = false
								break
							}
						} else {
							sigOK = false
							break
						}
						if pd.DotDotDotToken != nil {
							if int(pt) < len(f.c.arena.kinds) && f.c.arena.kinds[pt] == tkTuple {
								tst, tcnt := f.c.arena.dataA[pt], f.c.arena.dataB[pt]
								tHasOpt := f.c.arena.flags[pt]&flagOptional != 0
								tMinReq := uint64(tcnt)
								if tHasOpt {
									tMinReq = f.c.arena.masks[pt]
								}
								for ti := uint32(0); ti < tcnt; ti++ {
									pTIDs = append(pTIDs, f.c.arena.elems[tst+ti])
								}
								req += tMinReq
								continue
							}
							hasRest = true
							if int(pt) < len(f.c.arena.kinds) && f.c.arena.kinds[pt] == tkArray {
								pt = f.c.arena.dataA[pt]
							}
						} else if p.QuestionToken() != nil || p.Initializer() != nil {
							pt = f.c.addUnion(pt, f.c.tUndefined)
						} else {
							req++
						}
						pTIDs = append(pTIDs, pt)
					}
					var rt uint32 = f.c.tVoid
					if sigOK && fnDecl.Type() != nil {
						var okR bool
						rt, okR = f.c.lowerTypeNode(fnFile, fnDecl.Type(), 0)
						if !okR {
							sigOK = false
						}
					} else if sigOK && fnDecl.Type() == nil {
						if body := fnDecl.Body(); body != nil && body.Kind == ast.KindArrowFunction && body.Type() != nil {
							rt, sigOK = f.c.lowerSignatureType(fnFile, body, body.Type(), 0)
						} else if fnDecl.Body() != nil && fnDecl.Body().Kind == ast.KindAsExpression && fnDecl.Body().Type() != nil {
							var okR bool
							rt, okR = f.c.lowerTypeNode(fnFile, fnDecl.Body().Type(), 0)
							if !okR {
								sigOK = false
							}
						} else if inferred, okI := f.c.inferBlockReturnType(fnFile, fnDecl, 0); okI {
							rt = inferred
						} else if mv, okM := f.c.moduleVals[fnName]; okM && int(mv) < len(f.c.arena.kinds) && f.c.arena.kinds[mv] == tkFunction {
							rt = f.c.arena.elems[f.c.arena.dataA[mv]+f.c.arena.dataB[mv]]
						}
					}
					f.c.typeParamEnv = prevEnv
					if sigOK && allKnownUpfront {
						argTIDs = make([]uint32, 0, len(args))
						for ai, a := range args {
							if a.Kind == ast.KindSpreadElement {
								sigOK = false
								break
							}
							var hint uint32 = invalidIRID
							if ai < len(pTIDs) {
								hint = pTIDs[ai]
							}
							prevPending := f.pendingConstTID
							if parent := ce.AsNode().Parent; f.pendingConst != "" && parent != nil && parent.Kind == ast.KindVariableDeclaration && parent.Initializer() == ce.AsNode() && rt != f.c.tVoid && (a.Kind == ast.KindArrowFunction || a.Kind == ast.KindFunctionExpression) {
								f.pendingConstTID = rt
							}
							at, okA := f.lowerExprWithHint(a, hint, depth+1)
							f.pendingConstTID = prevPending
							if !okA {
								if irTraceEnabled && int(hint) < len(f.c.arena.kinds) {
									irTrace(f.c.file, "generic call allKnownUpfront arg[%d] failed: fn=%s hint=%d(k=%d)", ai, fnName, hint, f.c.arena.kinds[hint])
								}
								sigOK = false
								break
							}
							argTIDs = append(argTIDs, at)
						}
					}
					if sigOK {
						instCallee := f.c.addFuncType(pTIDs, req, rt, hasRest)
						// 呼び出しと引数の展開後もisSubtypeと同じ深さで検査する。
						retT, okCall := f.c.arena.checkCall(instCallee, argTIDs, 66)
						if !okCall && !allKnownUpfront {
							relowered := false
							for ai, a := range args {
								if ai < len(pTIDs) &&
									(a.Kind == ast.KindObjectLiteralExpression || a.Kind == ast.KindArrayLiteralExpression || a.Kind == ast.KindConditionalExpression) &&
									!f.c.arena.isSubtype(argTIDs[ai], pTIDs[ai], 32) {
									if atH, okH := f.lowerExprWithHint(a, pTIDs[ai], depth+1); okH {
										argTIDs[ai] = atH
										relowered = true
									}
								}
							}
							if relowered {
								retT, okCall = f.c.arena.checkCall(instCallee, argTIDs, 32)
							}
						}
						if okCall {
							// Readonlyの展開で交差型中の型パラメーターが制約に置き換わる前の同一性を保つ。
							if ce.AsNode().Parent != nil && ce.AsNode().Parent.Kind == ast.KindReturnStatement &&
								len(tps) == 1 && len(explicitArgs) == 0 && f.c.hasIntersectionParam(newEnv[tps[0].Name().Text()], retHint) &&
								f.c.readonlyResult(fnFile, fnDecl.Type(), tps[0].Name().Text()) {
								retT = f.c.addIntersection(retT, retHint)
							}
							if ce.QuestionDotToken != nil {
								return f.c.addUnion(retT, f.c.tUndefined), true
							}
							return retT, true
						}
						if irTraceEnabled && len(argTIDs) > 0 && len(pTIDs) > 0 {
							irTrace(f.c.file, "generic checkCall rejected: fn=%s callee=%d nArgs=%d nParams=%d",
								fnName, instCallee, len(argTIDs), len(pTIDs))
							for ai, at := range argTIDs {
								if ai < len(pTIDs) && !f.c.arena.isSubtype(at, pTIDs[ai], 32) {
									irTrace(f.c.file, "  gen arg[%d] %d(k=%d) not <: p[%d] %d(k=%d)",
										ai, at, f.c.arena.kinds[at], ai, pTIDs[ai], f.c.arena.kinds[pTIDs[ai]])
									f.c.traceRecDiff(at, pTIDs[ai], 0)
								}
							}
						}
						if !isLastCand {
							continue
						}
						if uint64(len(argTIDs)) >= req && (hasRest || len(argTIDs) <= len(pTIDs)) {
							anyBad := false
							allSup := true
							for ai, at := range argTIDs {
								var pt uint32
								if ai < len(pTIDs) {
									pt = pTIDs[ai]
								} else if hasRest && len(pTIDs) > 0 {
									pt = pTIDs[len(pTIDs)-1]
								} else {
									allSup = false
									break
								}
								if !f.c.arena.isSubtype(at, pt, 32) {
									anyBad = true
									if ai >= len(args) || (!f.c.suppressesLine(args[ai]) && !f.c.suppressesLine(ce.AsNode())) {
										allSup = false
										break
									}
								}
							}
							if anyBad && allSup {
								if ce.QuestionDotToken != nil {
									return f.c.addUnion(rt, f.c.tUndefined), true
								}
								return rt, true
							}
						}
						if len(explicitArgs) > 0 {
							return 0, false
						}
						goto fallbackCall
					}
				} else {
					f.c.typeParamEnv = prevEnv
					if !isLastCand {
						continue
					}
					irTrace(f.c.file, "generic call sigOK=false: %s", fnName)
					return 0, false
				}
			}
			}
		}
	}
fallbackCall:
	var explicitTypeArgs []uint32
	if ce.TypeArguments != nil {
		// Support generic `arr.reduce<Acc>(cb, init)`!
		if ast.IsPropertyAccessExpression(ce.Expression) && ast.IsIdentifier(ce.Expression.Name()) &&
			ce.Expression.Name().Text() == "reduce" && len(ce.TypeArguments.Nodes) == 1 && len(ce.Arguments.Nodes) == 2 {
			recvT, okR := f.lowerExpr(ce.Expression.Expression(), depth+1)
			accT, okA := f.c.lowerTypeNode(f.c.file, ce.TypeArguments.Nodes[0], 0)
			if okR && okA && int(recvT) < len(f.c.arena.kinds) {
				var elT uint32 = invalidIRID
				if f.c.arena.kinds[recvT] == tkArray {
					elT = f.c.arena.dataA[recvT]
				} else if f.c.arena.kinds[recvT] == tkTuple || f.c.arena.kinds[recvT] == tkTypeParam {
					elT = f.c.iterableElemType(recvT, 0)
				}
				if elT != invalidIRID {
					cbArg := ce.Arguments.Nodes[0]
					initArg := ce.Arguments.Nodes[1]
					var cbT uint32
					var okCB bool
					if cbArg.Kind == ast.KindArrowFunction || cbArg.Kind == ast.KindFunctionExpression {
						cbT, okCB = f.lowerFuncExprContextualSync(cbArg, []uint32{accT, elT, f.c.tNumber, recvT}, true, depth+1)
					} else {
						cbT, okCB = f.lowerExpr(cbArg, depth+1)
					}
					initT, okI := f.lowerExprWithHint(initArg, accT, depth+1)
					if okCB && okI && f.c.arena.isSubtype(initT, accT, 32) && int(cbT) < len(f.c.arena.kinds) && f.c.arena.kinds[cbT] == tkFunction {
						cbRet := f.c.arena.elems[f.c.arena.dataA[cbT]+f.c.arena.dataB[cbT]]
						if f.c.arena.isSubtype(cbRet, accT, 32) {
							return accT, true
						}
					}
				}
			}
		}
		// Support `arr.filter<T>(pred)`
		if ast.IsPropertyAccessExpression(ce.Expression) && ast.IsIdentifier(ce.Expression.Name()) &&
			ce.Expression.Name().Text() == "filter" && len(ce.TypeArguments.Nodes) == 1 && len(ce.Arguments.Nodes) == 1 {
			recvT, okR := f.lowerExpr(ce.Expression.Expression(), depth+1)
			guardT, okG := f.c.lowerTypeNode(f.c.file, ce.TypeArguments.Nodes[0], 0)
			if okR && okG && int(recvT) < len(f.c.arena.kinds) && f.c.arena.kinds[recvT] == tkArray {
				elT := f.c.arena.dataA[recvT]
				if f.c.arena.isSubtype(guardT, elT, 32) {
					cbArg := ce.Arguments.Nodes[0]
					var okCB bool
					if cbArg.Kind == ast.KindArrowFunction || cbArg.Kind == ast.KindFunctionExpression {
						_, okCB = f.lowerFuncExprContextualSync(cbArg, []uint32{elT, f.c.tNumber, recvT}, true, depth+1)
					} else {
						_, okCB = f.lowerExpr(cbArg, depth+1)
					}
					if okCB {
						return f.c.arena.addNode(tkArray, 0, 0, guardT, 0), true
					}
				}
			}
		}
		// Support `document.querySelector<T>(sel)` / `el.querySelectorAll<T>(sel)`
		if ast.IsPropertyAccessExpression(ce.Expression) && ast.IsIdentifier(ce.Expression.Name()) &&
			len(ce.TypeArguments.Nodes) == 1 && len(ce.Arguments.Nodes) == 1 {
			mName := ce.Expression.Name().Text()
			if mName == "map" {
				if recvT, okR := f.lowerExpr(ce.Expression.Expression(), depth+1); okR {
					if elT := f.c.iterableElemType(recvT, 0); elT != invalidIRID {
						if dstT, okT := f.c.lowerTypeNode(f.c.file, ce.TypeArguments.Nodes[0], 0); okT {
							arg0 := ce.Arguments.Nodes[0]
							var cbT uint32
							var okCB bool
							if arg0.Kind == ast.KindArrowFunction || arg0.Kind == ast.KindFunctionExpression {
								cbT, okCB = f.lowerFuncExprContextualWithRet(arg0, []uint32{elT, f.c.tNumber, recvT}, dstT, true, depth+1)
							} else {
								cbT, okCB = f.lowerExpr(arg0, depth+1)
							}
							for d := 0; okCB && d < 6 && int(cbT) < len(f.c.arena.kinds) && f.c.arena.kinds[cbT] == tkNominal && f.c.arena.flags[cbT]&flagAlias != 0 && f.c.arena.dataB[cbT] != invalidIRID; d++ {
							cbT = f.c.arena.dataB[cbT]
						}
						if okCB && int(cbT) < len(f.c.arena.kinds) && f.c.arena.kinds[cbT] == tkFunction {
								cbRet := f.c.arena.elems[f.c.arena.dataA[cbT]+f.c.arena.dataB[cbT]]
								if f.c.arena.isSubtype(cbRet, dstT, 32) {
									return f.c.arena.addNode(tkArray, 0, 0, dstT, 0), true
								}
							}
						}
					}
				}
			}
			if mName == "querySelector" || mName == "querySelectorAll" {
				if _, okR := f.lowerExpr(ce.Expression.Expression(), depth+1); okR {
					if selT, okS := f.lowerExpr(ce.Arguments.Nodes[0], depth+1); okS && f.c.arena.isSubtype(selT, f.c.tString, 32) {
						if elT, okT := f.c.lowerTypeNode(f.c.file, ce.TypeArguments.Nodes[0], 0); okT {
							if mName == "querySelector" {
								return f.c.addUnion(elT, f.c.tNull), true
							}
							return f.c.internNominal("NodeListOf", f.c.arena.addNode(tkArray, 0, 0, elT, 0), elT), true
						}
					}
				}
			}
		}
		// Generic call with explicit type arguments (e.g. isKeyObject<ExtractableKeyObject>(key), parseBody<Record<string, string>>(req))
		if !ast.IsIdentifier(ce.Expression) && !ast.IsPropertyAccessExpression(ce.Expression) {
			return 0, false
		}
		explicitTypeArgs = make([]uint32, 0, len(ce.TypeArguments.Nodes))
		for _, ta := range ce.TypeArguments.Nodes {
			taT, ok := f.c.lowerTypeNode(f.c.file, ta, 0)
			if !ok {
				return 0, false
			}
			explicitTypeArgs = append(explicitTypeArgs, taT)
		}
	}
	var receiver uint32
	calleeT, ok := f.lowerExprReceiver(ce.Expression, depth+1, &receiver)
	if !ok {
		return 0, false
	}
	if len(explicitTypeArgs) == 0 && ast.IsPropertyAccessExpression(ce.Expression) && len(ce.Arguments.Nodes) == 1 && ce.Arguments.Nodes[0].Kind == ast.KindArrowFunction {
		if fresh, ok := f.c.expandedCallbackParam(receiver, ce.Expression.Name().Text(), calleeT); ok {
			calleeT = fresh
		}
	}
	if len(explicitTypeArgs) > 0 && ast.IsPropertyAccessExpression(ce.Expression) {
		if ast.IsOptionalChain(ce.AsNode()) {
			return 0, false
		}
		var args []uint32
		for _, arg := range ce.Arguments.Nodes {
			at, ok := f.lowerExpr(arg, depth+1)
			if !ok {
				return 0, false
			}
			args = append(args, at)
		}
		ret, ok := f.checkExplicitSignature(calleeT, explicitTypeArgs, args)
		if ok && len(args) == 0 && receiver != 0 {
			if fresh, found := f.c.classCallResult(receiver, ce.Expression.Name().Text(), explicitTypeArgs, false); found {
				return fresh, true
			}
			if fresh, found := f.c.explicitMethodResult(receiver, ce.Expression.Name().Text(), explicitTypeArgs, ast.KindUnknown); found {
				return fresh, true
			}
		}
		return ret, ok
	}
	isOptChain := ce.QuestionDotToken != nil || ast.IsOptionalChain(ce.AsNode()) || (ast.IsPropertyAccessExpression(ce.Expression) && ce.Expression.AsPropertyAccessExpression().QuestionDotToken != nil)
	if isOptChain {
		mask := irMaskUndefined
		if ce.QuestionDotToken != nil || (ast.IsPropertyAccessExpression(ce.Expression) && ce.Expression.AsPropertyAccessExpression().QuestionDotToken != nil) {
			mask = irMaskNullish | irMaskVoid
		}
		calleeT = f.c.stripNullish(calleeT, mask)
		if calleeT == f.c.tNever {
			return f.c.tUndefined, true
		}
	}
	for d := 0; d < 6 && int(calleeT) < len(f.c.arena.kinds) && f.c.arena.kinds[calleeT] == tkNominal && f.c.arena.flags[calleeT]&flagAlias != 0 && f.c.arena.dataB[calleeT] != invalidIRID; d++ {
		calleeT = f.c.arena.dataB[calleeT]
	}
	if int(calleeT) < len(f.c.arena.kinds) && (f.c.arena.kinds[calleeT] == tkRecord || f.c.arena.kinds[calleeT] == tkNominal) {
		if callSig, okC := f.c.lookupProp(calleeT, "__call"); okC {
			calleeT = callSig
		}
	}
	if !isOptChain && ce.TypeArguments == nil && retHint != invalidIRID {
		calleeT = f.c.contextualIteratorSignature(calleeT, retHint)
	}
	args := ce.Arguments.Nodes
	argTIDs := make([]uint32, 0, len(args))
	for i, a := range args {
		if a.Kind == ast.KindSpreadElement {
			st, okS := f.lowerExpr(a.Expression(), depth+1)
			if !okS {
				return 0, false
			}
			if int(st) < len(f.c.arena.kinds) && f.c.arena.kinds[st] == tkTuple {
				tst, tcnt := f.c.arena.dataA[st], f.c.arena.dataB[st]
				for ti := uint32(0); ti < tcnt; ti++ {
					argTIDs = append(argTIDs, f.c.arena.elems[tst+ti])
				}
				continue
			}
			if calleeT == f.c.tAny {
				argTIDs = append(argTIDs, f.c.tAny)
				continue
			}
			effCalleeT := calleeT
			if int(effCalleeT) < len(f.c.arena.kinds) && f.c.arena.kinds[effCalleeT] == tkTypeParam && f.c.arena.dataB[effCalleeT] != invalidIRID {
				effCalleeT = f.c.arena.dataB[effCalleeT]
			}
			calleeHasRest := int(effCalleeT) < len(f.c.arena.kinds) && f.c.arena.kinds[effCalleeT] == tkFunction &&
				f.c.arena.flags[effCalleeT]&flagRest != 0 && uint64(len(argTIDs)) >= f.c.arena.masks[effCalleeT]
			if !calleeHasRest && int(effCalleeT) < len(f.c.arena.kinds) && f.c.arena.kinds[effCalleeT] == tkIntersection {
				ist, icnt := f.c.arena.dataA[effCalleeT], f.c.arena.dataB[effCalleeT]
				for mi := uint32(0); mi < icnt; mi++ {
					m := f.c.arena.elems[ist+mi]
					if int(m) < len(f.c.arena.kinds) && f.c.arena.kinds[m] == tkFunction &&
						f.c.arena.flags[m]&flagRest != 0 && uint64(len(argTIDs)) >= f.c.arena.masks[m] {
						calleeHasRest = true
						break
					}
				}
			}
			if calleeHasRest {
				effSt := st
				if int(effSt) < len(f.c.arena.kinds) && f.c.arena.kinds[effSt] == tkTypeParam && f.c.arena.dataB[effSt] != invalidIRID {
					effSt = f.c.arena.dataB[effSt]
				}
				if !isOptChain && len(args) == 1 && len(f.c.fnTypeParams[effCalleeT]) == 0 && f.c.arena.kinds[effCalleeT] == tkFunction && f.c.arena.dataB[effCalleeT] == 1 {
					p := f.c.arena.elems[f.c.arena.dataA[effCalleeT]]
					stIsIter := int(effSt) < len(f.c.arena.kinds) && (f.c.arena.kinds[effSt] == tkArray || f.c.arena.kinds[effSt] == tkTuple)
					if stIsIter && (st == p || (f.c.arena.kinds[effSt] == tkArray && f.c.arena.isSubtype(f.c.arena.dataA[effSt], p, 32))) {
						return f.c.arena.elems[f.c.arena.dataA[effCalleeT]+1], true
					}
				}
				if int(effSt) < len(f.c.arena.kinds) && f.c.arena.kinds[effSt] == tkArray {
					argTIDs = append(argTIDs, f.c.arena.dataA[effSt])
					continue
				}
			}
			// タプルの共用体を展開する前に引数の個数と位置の相関を検査する。
			if !isOptChain && calleeHasRest && len(args) == 1 && len(f.c.fnTypeParams[calleeT]) == 0 && f.c.arena.kinds[calleeT] == tkFunction && f.c.arena.dataB[calleeT] == 1 && f.c.arena.kinds[st] == tkUnion {
				a := &f.c.arena
				p := a.elems[a.dataA[calleeT]]
				if a.kinds[p] == tkUnion {
					all := true
					for _, u := range a.elems[a.dataA[p] : a.dataA[p]+a.dataB[p]] {
						if a.kinds[u] != tkTuple {
							all = false
						}
					}
					if all {
						if !a.isSubtype(st, p, 32) {
							return 0, false
						}
						return a.elems[a.dataA[calleeT]+1], true
					}
				}
			}
			if calleeHasRest {
				if int(st) < len(f.c.arena.kinds) && f.c.arena.kinds[st] == tkArray {
					argTIDs = append(argTIDs, f.c.arena.dataA[st])
					continue
				}
				if int(st) < len(f.c.arena.kinds) && f.c.arena.kinds[st] == tkUnion {
					ust, ucnt := f.c.arena.dataA[st], f.c.arena.dataB[st]
					var elemsU []uint32
					allIter := ucnt > 0
					for ui := uint32(0); ui < ucnt; ui++ {
						um := f.c.arena.elems[ust+ui]
						if int(um) < len(f.c.arena.kinds) && f.c.arena.kinds[um] == tkArray {
							elemsU = append(elemsU, f.c.arena.dataA[um])
						} else if int(um) < len(f.c.arena.kinds) && f.c.arena.kinds[um] == tkTuple {
							tst, tcnt := f.c.arena.dataA[um], f.c.arena.dataB[um]
							for ti := uint32(0); ti < tcnt; ti++ {
								elemsU = append(elemsU, f.c.arena.elems[tst+ti])
							}
						} else {
							allIter = false
							break
						}
					}
					if allIter {
						if len(elemsU) == 0 {
							argTIDs = append(argTIDs, f.c.tNever)
						} else {
							argTIDs = append(argTIDs, f.c.addUnion(elemsU...))
						}
						continue
					}
				}
				if elT := f.c.iterableElemType(st, 0); elT != f.c.tUnknown {
					argTIDs = append(argTIDs, elT)
					continue
				}
			}
			return 0, false
		}
		var at uint32
		if a.Kind == ast.KindArrowFunction || a.Kind == ast.KindFunctionExpression {
			var expectedParamType uint32 = invalidIRID
			var findExpectedParam func(uint32) uint32
			findExpectedParam = func(cand uint32) uint32 {
				if f.c.arena.kinds[cand] == tkIntersection {
					a := &f.c.arena
					for _, m := range a.elems[a.dataA[cand] : a.dataA[cand]+a.dataB[cand]] {
						if a.kinds[m] == tkFunction && int(a.masks[m]) <= len(args) && (int(a.dataB[m]) >= len(args) || a.flags[m]&flagRest != 0) {
							if p := findExpectedParam(m); p != invalidIRID {
								if a.kinds[p] == tkTypeParam && a.dataB[p] != invalidIRID {
									return a.dataB[p]
								}
								return p
							}
						}
					}
					return invalidIRID
				}

				for d := 0; d < 6 && int(cand) < len(f.c.arena.kinds) && f.c.arena.kinds[cand] == tkNominal && f.c.arena.flags[cand]&flagAlias != 0 && f.c.arena.dataB[cand] != invalidIRID; d++ {
					cand = f.c.arena.dataB[cand]
				}
				if int(cand) >= len(f.c.arena.kinds) {
					return invalidIRID
				}
				if f.c.arena.kinds[cand] == tkRecord || f.c.arena.kinds[cand] == tkNominal {
					if cs, okC := f.c.lookupProp(cand, "__call"); okC {
						cand = cs
					}
				}
				if int(cand) >= len(f.c.arena.kinds) || f.c.arena.kinds[cand] != tkFunction {
					return invalidIRID
				}
				st, cnt := f.c.arena.dataA[cand], f.c.arena.dataB[cand]
				if uint32(i) < cnt {
					return f.c.arena.elems[st+uint32(i)]
				}
				if f.c.arena.flags[cand]&flagRest != 0 && cnt > 0 {
					return f.c.arena.elems[st+cnt-1]
				}
				return invalidIRID
			}
			if int(calleeT) < len(f.c.arena.kinds) {
				switch f.c.arena.kinds[calleeT] {
				case tkFunction, tkRecord, tkNominal, tkIntersection:
					expectedParamType = findExpectedParam(calleeT)
				case tkUnion:
					ust, ucnt := f.c.arena.dataA[calleeT], f.c.arena.dataB[calleeT]
					var parts []uint32
					for ui := uint32(0); ui < ucnt; ui++ {
						if ef := findExpectedParam(f.c.arena.elems[ust+ui]); ef != invalidIRID {
							parts = append(parts, ef)
						}
					}
					if len(parts) > 0 {
						expectedParamType = f.c.addUnion(parts...)
					}
				}
			}
			if expectedParamType != invalidIRID {
				if expectedParams, cbRetHint, okH := f.c.extractContextualFnHint(expectedParamType, len(a.Parameters())); okH {
					syncCB := false
					if ast.IsPropertyAccessExpression(ce.Expression) && ast.IsIdentifier(ce.Expression.Name()) {
						mName := ce.Expression.Name().Text()
						switch mName {
						case "map", "filter", "some", "every", "forEach", "find", "findIndex", "reduce", "flatMap":
							syncCB = true
						}
						if mName == "map" && (cbRetHint == invalidIRID || cbRetHint == f.c.tAny || cbRetHint == f.c.tUnknown) &&
							retHint != invalidIRID && int(retHint) < len(f.c.arena.kinds) {
							if f.c.arena.kinds[retHint] == tkArray {
								cbRetHint = f.c.arena.dataA[retHint]
							} else if f.c.arena.kinds[retHint] == tkUnion {
								ust, ucnt := f.c.arena.dataA[retHint], f.c.arena.dataB[retHint]
								var elHints []uint32
								for ui := uint32(0); ui < ucnt; ui++ {
									um := f.c.arena.elems[ust+ui]
									if int(um) < len(f.c.arena.kinds) && f.c.arena.kinds[um] == tkArray {
										elHints = append(elHints, f.c.arena.dataA[um])
									}
								}
								if len(elHints) > 0 {
									cbRetHint = f.c.addUnion(elHints...)
								}
							}
						}
					}
					prevPending := f.pendingConstTID
					if parent := ce.AsNode().Parent; f.pendingConst != "" && (f.pendingConstTID == invalidIRID || f.pendingConstTID == f.c.tUndefined) &&
						parent != nil && parent.Kind == ast.KindVariableDeclaration && parent.Initializer() == ce.AsNode() &&
						int(calleeT) < len(f.c.arena.kinds) && f.c.arena.kinds[calleeT] == tkFunction {
						cRet := f.c.arena.elems[f.c.arena.dataA[calleeT]+f.c.arena.dataB[calleeT]]
						if cRet != f.c.tVoid {
							f.pendingConstTID = cRet
						}
					}
					at, ok = f.lowerFuncExprContextualWithRet(a, expectedParams, cbRetHint, syncCB, depth+1)
					f.pendingConstTID = prevPending
					if !ok {
						irTrace(f.c.file, "lowerFuncExprContextualSync failed for arg[%d]", i)
						return 0, false
					}
					argTIDs = append(argTIDs, at)
					continue
				}
			}
		}
		if a.Kind == ast.KindArrayLiteralExpression {
			var expectedArg uint32 = invalidIRID
			if int(calleeT) < len(f.c.arena.kinds) && f.c.arena.kinds[calleeT] == tkFunction {
				st, cnt := f.c.arena.dataA[calleeT], f.c.arena.dataB[calleeT]
				if uint32(i) < cnt {
					expectedArg = f.c.arena.elems[st+uint32(i)]
				}
			} else if int(calleeT) < len(f.c.arena.kinds) && f.c.arena.kinds[calleeT] == tkIntersection && slices.ContainsFunc(a.AsArrayLiteralExpression().Elements.Nodes, ast.IsArrowFunction) {
				// 配列を受け取るオーバーロードが一意なら、その要素型でコールバックを検査する。
				expectedArg = f.c.arrayOverloadHint(calleeT, i, len(args))
			} else if int(calleeT) < len(f.c.arena.kinds) && f.c.arena.kinds[calleeT] == tkUnion {
				ust, ucnt := f.c.arena.dataA[calleeT], f.c.arena.dataB[calleeT]
				var candTuples []uint32
				allTuple := ucnt > 0
				tupLen := uint32(0)
				for ui := uint32(0); ui < ucnt; ui++ {
					um := f.c.arena.elems[ust+ui]
					if int(um) >= len(f.c.arena.kinds) || f.c.arena.kinds[um] != tkFunction {
						allTuple = false
						break
					}
					fst, fcnt := f.c.arena.dataA[um], f.c.arena.dataB[um]
					var pArg uint32 = invalidIRID
					if uint32(i) < fcnt {
						pArg = f.c.arena.elems[fst+uint32(i)]
					} else if f.c.arena.flags[um]&flagRest != 0 && fcnt > 0 {
						pArg = f.c.arena.elems[fst+fcnt-1]
					}
					if pArg == invalidIRID || int(pArg) >= len(f.c.arena.kinds) || f.c.arena.kinds[pArg] != tkTuple {
						allTuple = false
						break
					}
					if ui == 0 {
						tupLen = f.c.arena.dataB[pArg]
					} else if f.c.arena.dataB[pArg] != tupLen {
						allTuple = false
						break
					}
					candTuples = append(candTuples, pArg)
				}
				if allTuple && tupLen > 0 {
					merged := make([]uint32, tupLen)
					for ti := uint32(0); ti < tupLen; ti++ {
						parts := make([]uint32, len(candTuples))
						for ci, ct := range candTuples {
							parts[ci] = f.c.arena.elems[f.c.arena.dataA[ct]+ti]
						}
						merged[ti] = f.c.addIntersection(parts...)
					}
					tst := uint32(len(f.c.arena.elems))
					f.c.arena.elems = append(f.c.arena.elems, merged...)
					expectedArg = f.c.arena.addNode(tkTuple, 0, 0, tst, tupLen)
				}
			} else if len(explicitTypeArgs) == 1 && i == 0 && int(explicitTypeArgs[0]) < len(f.c.arena.kinds) && f.c.arena.kinds[explicitTypeArgs[0]] == tkTuple {
				expectedArg = explicitTypeArgs[0]
			}
			if expectedArg != invalidIRID {
				if f.c.arena.kinds[expectedArg] == tkTypeParam && f.c.arena.dataB[expectedArg] != invalidIRID {
					expectedArg = f.c.arena.dataB[expectedArg]
				}
				wantTuple := int(expectedArg) < len(f.c.arena.kinds) && f.c.arena.kinds[expectedArg] == tkTuple
				if !wantTuple && int(expectedArg) < len(f.c.arena.kinds) && f.c.arena.kinds[expectedArg] == tkUnion {
					ust, ucnt := f.c.arena.dataA[expectedArg], f.c.arena.dataB[expectedArg]
					for ui := uint32(0); ui < ucnt; ui++ {
						um := f.c.arena.elems[ust+ui]
						if int(um) < len(f.c.arena.kinds) && f.c.arena.kinds[um] == tkTuple {
							wantTuple = true
							break
						}
					}
				}
				if wantTuple {
					elems := a.AsArrayLiteralExpression().Elements.Nodes
					if len(elems) == 1 && elems[0].Kind == ast.KindSpreadElement {
						if st, okS := f.lowerExpr(elems[0].Expression(), depth+1); okS && int(st) < len(f.c.arena.kinds) && f.c.arena.kinds[st] == tkTuple {
							argTIDs = append(argTIDs, f.c.arena.addNode(tkTuple, f.c.arena.flags[st]&^flagReadonly, f.c.arena.masks[st], f.c.arena.dataA[st], f.c.arena.dataB[st]))
							continue
						}
					}
					var tupleHint uint32 = invalidIRID
					if int(expectedArg) < len(f.c.arena.kinds) && f.c.arena.kinds[expectedArg] == tkTuple {
						tupleHint = expectedArg
					} else if int(expectedArg) < len(f.c.arena.kinds) && f.c.arena.kinds[expectedArg] == tkUnion {
						ust, ucnt := f.c.arena.dataA[expectedArg], f.c.arena.dataB[expectedArg]
						for ui := uint32(0); ui < ucnt; ui++ {
							um := f.c.arena.elems[ust+ui]
							if int(um) < len(f.c.arena.kinds) && f.c.arena.kinds[um] == tkTuple {
								tupleHint = um
								break
							}
						}
					}
					tupTIDs := make([]uint32, 0, len(elems))
					allOK := true
					outIdx := uint32(0)
					for _, el := range elems {
						if el.Kind == ast.KindSpreadElement {
							st, sOK := f.lowerExpr(el.Expression(), depth+1)
							if sOK && int(st) < len(f.c.arena.kinds) && f.c.arena.kinds[st] == tkTuple && f.c.arena.flags[st]&flagRest == 0 {
								sst, scnt := f.c.arena.dataA[st], f.c.arena.dataB[st]
								for si := uint32(0); si < scnt; si++ {
									tupTIDs = append(tupTIDs, f.c.arena.elems[sst+si])
									outIdx++
								}
								continue
							}
							allOK = false
							break
						}
						var elHint uint32 = invalidIRID
						if tupleHint != invalidIRID && outIdx < f.c.arena.dataB[tupleHint] {
							elHint = f.c.arena.elems[f.c.arena.dataA[tupleHint]+outIdx]
						}
						et, okE := f.lowerExprWithHint(el, elHint, depth+1)
						if !okE {
							allOK = false
							break
						}
						tupTIDs = append(tupTIDs, et)
						outIdx++
					}
					if allOK {
						tStart := uint32(len(f.c.arena.elems))
						f.c.arena.elems = append(f.c.arena.elems, tupTIDs...)
						argTIDs = append(argTIDs, f.c.arena.addNode(tkTuple, 0, 0, tStart, uint32(len(tupTIDs))))
						continue
					}
				} else if atH, okH := f.lowerExprWithHint(a, expectedArg, depth+1); okH {
					argTIDs = append(argTIDs, atH)
					continue
				}
			}
		}
		if a.Kind == ast.KindObjectLiteralExpression && int(calleeT) < len(f.c.arena.kinds) {
			var objHint uint32 = invalidIRID
			pickObjParam := func(cand uint32) uint32 {
				if int(cand) >= len(f.c.arena.kinds) || f.c.arena.kinds[cand] != tkFunction {
					return invalidIRID
				}
				fst, fcnt := f.c.arena.dataA[cand], f.c.arena.dataB[cand]
				var pt uint32 = invalidIRID
				if uint32(i) < fcnt {
					pt = f.c.arena.elems[fst+uint32(i)]
				} else if f.c.arena.flags[cand]&flagRest != 0 && fcnt > 0 {
					pt = f.c.arena.elems[fst+fcnt-1]
				}
				if pt == invalidIRID {
					return invalidIRID
				}
				eff := f.c.stripNullish(pt, irMaskNullish)
				if int(eff) < len(f.c.arena.kinds) {
					switch f.c.arena.kinds[eff] {
					case tkRecord, tkNominal, tkIntersection:
						return eff
					case tkUnion:
						ust, ucnt := f.c.arena.dataA[eff], f.c.arena.dataB[eff]
						best, score := invalidIRID, 0
						for _, member := range f.c.arena.elems[ust : ust+ucnt] {
							if f.c.arena.kinds[member] != tkRecord {
								continue
							}
							matches := 0
							for _, prop := range a.Properties() {
								if prop.Kind != ast.KindPropertyAssignment || !ast.IsIdentifier(prop.Name()) {
									continue
								}
								var lit uint32
								switch prop.Initializer().Kind {
								case ast.KindStringLiteral:
									lit = f.c.addStringLiteral(prop.Initializer().Text())
								case ast.KindTrueKeyword, ast.KindFalseKeyword:
									lit = f.c.addBoolLiteral(prop.Initializer().Kind == ast.KindTrueKeyword)
								default:
									continue
								}
								if want, _, ok := f.c.arena.lookupProp(member, f.c.internKey(prop.Name().Text()), 16); ok && f.c.arena.kinds[want] == tkLiteral {
									if !f.c.arena.isSubtype(lit, want, 16) {
										matches = 0
										break
									}
									matches++
								}
							}
							if matches > score {
								best, score = member, matches
							}
						}
						if best != invalidIRID {
							return best
						}
						for ui := uint32(0); ui < ucnt; ui++ {
							um := f.c.arena.elems[ust+ui]
							if int(um) < len(f.c.arena.kinds) && (f.c.arena.kinds[um] == tkRecord || f.c.arena.kinds[um] == tkNominal || f.c.arena.kinds[um] == tkIntersection) {
								return um
							}
						}
					}
				}
				return invalidIRID
			}
			if f.c.arena.kinds[calleeT] == tkFunction {
				objHint = pickObjParam(calleeT)
			} else if f.c.arena.kinds[calleeT] == tkIntersection {
				ist, icnt := f.c.arena.dataA[calleeT], f.c.arena.dataB[calleeT]
				for ii := uint32(0); ii < icnt; ii++ {
					if h := pickObjParam(f.c.arena.elems[ist+ii]); h != invalidIRID {
						objHint = h
						break
					}
				}
			}
			if objHint != invalidIRID {
				if atH, okH := f.lowerExprWithHint(a, objHint, depth+1); okH {
					argTIDs = append(argTIDs, atH)
					continue
				}
			}
		}
		if (a.Kind == ast.KindIdentifier || a.Kind == ast.KindTaggedTemplateExpression || a.Kind == ast.KindCallExpression || a.Kind == ast.KindNewExpression || a.Kind == ast.KindConditionalExpression || a.Kind == ast.KindBinaryExpression) && int(calleeT) < len(f.c.arena.kinds) && f.c.arena.kinds[calleeT] == tkFunction {
			st, cnt := f.c.arena.dataA[calleeT], f.c.arena.dataB[calleeT]
			if uint32(i) < cnt {
				at, ok = f.lowerExprWithHint(a, f.c.arena.elems[st+uint32(i)], depth+1)
				if !ok {
					return 0, false
				}
				argTIDs = append(argTIDs, at)
				continue
			}
		}
		at, ok = f.lowerExpr(a, depth+1)
		if !ok {
			return 0, false
		}
		argTIDs = append(argTIDs, at)
	}
	// Verify call arity and argument subtyping inside verified PulsecTypeOps!
	var retT uint32
	if int(calleeT) < len(f.c.arena.kinds) && f.c.arena.kinds[calleeT] == tkUnion {
		ust, ucnt := f.c.arena.dataA[calleeT], f.c.arena.dataB[calleeT]
		if ucnt == 0 {
			return 0, false
		}
		rets := make([]uint32, 0, ucnt)
		ok = true
		unwrapAliasFn := func(t uint32) uint32 {
			for d := 0; d < 6 && int(t) < len(f.c.arena.kinds) && f.c.arena.kinds[t] == tkNominal && f.c.arena.flags[t]&flagAlias != 0 && f.c.arena.dataB[t] != invalidIRID; d++ {
				t = f.c.arena.dataB[t]
			}
			return t
		}
		anyAcceptedFull := false
		for ui := uint32(0); ui < ucnt; ui++ {
			m := unwrapAliasFn(f.c.arena.elems[ust+ui])
			if int(m) < len(f.c.arena.kinds) && f.c.arena.kinds[m] == tkFunction &&
				(f.c.arena.flags[m]&flagRest != 0 || uint32(len(argTIDs)) <= f.c.arena.dataB[m]) {
				anyAcceptedFull = true
				break
			}
		}
		for ui := uint32(0); ui < ucnt; ui++ {
			m := unwrapAliasFn(f.c.arena.elems[ust+ui])
			callArgs := argTIDs
			if anyAcceptedFull && int(m) < len(f.c.arena.kinds) && f.c.arena.kinds[m] == tkFunction &&
				f.c.arena.flags[m]&flagRest == 0 && uint32(len(argTIDs)) > f.c.arena.dataB[m] {
				callArgs = argTIDs[:f.c.arena.dataB[m]]
			}
			rt, okU := f.c.arena.checkCall(m, callArgs, 32)
			if !okU {
				rt, okU = f.checkCallWithCalleeTypeParamsExplicit(m, callArgs, explicitTypeArgs)
			}
			if !okU {
				ok = false
				break
			}
			rets = append(rets, rt)
		}
		if ok {
			retT = f.c.addUnion(rets...)
		}
	} else {
		ok = false
		if len(explicitTypeArgs) > 0 {
			if rt, okG := f.checkCallWithCalleeTypeParamsExplicit(calleeT, argTIDs, explicitTypeArgs); okG {
				retT, ok = rt, true
			}
		}
		if !ok {
			if len(explicitTypeArgs) == 0 && len(argTIDs) > 0 && f.c.arena.kinds[calleeT] == tkFunction && len(f.c.fnTypeParams[calleeT]) == 1 && f.c.arena.dataB[calleeT] > 0 {
				p := f.c.arena.elems[f.c.arena.dataA[calleeT]]
				pat, act := f.c.interfaceInstanceAt(p), f.c.interfaceInstanceAt(argTIDs[0])
				if pat.decl != nil && pat.decl == act.decl && len(pat.args) == 1 && len(act.args) == 1 && pat.args[0] == f.c.fnTypeParams[calleeT][0] {
					if r, okI := f.checkExplicitSignature(calleeT, act.args, argTIDs); okI {
						retT, ok = r, true
					}
				}
			}
			if !ok {
				retT, ok = f.c.arena.checkCall(calleeT, argTIDs, 32)
			}
			if !ok && f.c.arena.kinds[calleeT] == tkFunction {
				var checked []uint32
				for i, a := range argTIDs {
					if uint32(i) >= f.c.arena.dataB[calleeT] {
						break
					}
					p := f.c.arena.elems[f.c.arena.dataA[calleeT]+uint32(i)]
					if f.c.domNodeAssignable(a, p) || f.c.covariantBase(a, p, 0) || f.c.anyClassInstance[p] && f.c.checkConstraintSubtype(a, p, 32) {
						if checked == nil {
							checked = append([]uint32(nil), argTIDs...)
						}
						checked[i] = p
					}
				}
				if checked != nil {
					retT, ok = f.c.arena.checkCall(calleeT, checked, 32)
				}
			}
		}
		if !ok {
			if rt, okG := f.checkCallWithCalleeTypeParamsExplicit(calleeT, argTIDs, explicitTypeArgs); okG {
				retT, ok = rt, true
			}
		}
	}
	if ok && receiver != 0 && !isOptChain && len(explicitTypeArgs) == 0 && len(args) > 0 && len(args) == len(argTIDs) && ast.IsPropertyAccessExpression(ce.Expression) {
		if r, valid := f.c.inferredMethodResult(receiver, calleeT, ce.Expression.Name().Text(), args, argTIDs); valid {
			retT = r
		}
	}
	// 実際に選ばれた単一引数のメソッドが持つ型述語を、条件分岐で再利用する。
	if ok && len(argTIDs) == 1 && ast.IsPropertyAccessExpression(ce.Expression) && ce.QuestionDotToken == nil && ce.Expression.AsPropertyAccessExpression().QuestionDotToken == nil {
		if target, found := f.c.firstArgPredicates[calleeT]; found {
			if f.c.callPredicates == nil {
				f.c.callPredicates = make(map[*ast.CallExpression]uint32)
			}
			f.c.callPredicates[ce] = target
		}
	}
	if ok && len(explicitTypeArgs) == 0 && len(argTIDs) > 0 && f.c.readonlyFirstArg[calleeT] && int(argTIDs[0]) < len(f.c.arena.kinds) && f.c.arena.kinds[argTIDs[0]] == tkRecord {
		retT = f.c.makeRecordFlag(argTIDs[0], flagReadonly, true)
	}
	if !ok {
		// Check if the call only failed due to argument type mismatch(es) on argument(s) explicitly suppressed by `@ts-expect-error`.
		checkSuppressedFn := func(fn uint32, cArgs []uint32) (uint32, bool) {
			for d := 0; d < 6 && int(fn) < len(f.c.arena.kinds) && f.c.arena.kinds[fn] == tkNominal && f.c.arena.dataB[fn] != invalidIRID; d++ {
				fn = f.c.arena.dataB[fn]
			}
			if int(fn) >= len(f.c.arena.kinds) || f.c.arena.kinds[fn] != tkFunction {
				return 0, false
			}
			st, cnt := f.c.arena.dataA[fn], f.c.arena.dataB[fn]
			req := f.c.arena.masks[fn]
			hasRest := f.c.arena.flags[fn]&flagRest != 0
			if uint64(len(cArgs)) < req || (!hasRest && uint32(len(cArgs)) > cnt) {
				return 0, false
			}
			anyBad := false
			for ai, at := range cArgs {
				if ai >= len(args) {
					return 0, false
				}
				var pt uint32
				if uint32(ai) < cnt {
					pt = f.c.arena.elems[st+uint32(ai)]
				} else if hasRest && cnt > 0 {
					pt = f.c.arena.elems[st+cnt-1]
				} else {
					return 0, false
				}
				if !f.c.arena.isSubtype(at, pt, 32) {
					anyBad = true
					if !f.c.suppressesLine(args[ai]) {
						return 0, false
					}
				}
			}
			if !anyBad {
				return 0, false
			}
			return f.c.arena.elems[st+cnt], true
		}
		if int(calleeT) < len(f.c.arena.kinds) && f.c.arena.kinds[calleeT] == tkFunction {
			if rt, okS := checkSuppressedFn(calleeT, argTIDs); okS {
				retT, ok = rt, true
			}
		} else if int(calleeT) < len(f.c.arena.kinds) && f.c.arena.kinds[calleeT] == tkIntersection {
			ist, icnt := f.c.arena.dataA[calleeT], f.c.arena.dataB[calleeT]
			for ii := uint32(0); ii < icnt; ii++ {
				if rt, okS := checkSuppressedFn(f.c.arena.elems[ist+ii], argTIDs); okS {
					retT, ok = rt, true
					break
				}
			}
		} else if int(calleeT) < len(f.c.arena.kinds) && f.c.arena.kinds[calleeT] == tkUnion {
			ust, ucnt := f.c.arena.dataA[calleeT], f.c.arena.dataB[calleeT]
			if ucnt > 0 {
				var rets []uint32
				allOK := true
				for ui := uint32(0); ui < ucnt; ui++ {
					m := f.c.arena.elems[ust+ui]
					if rt, okU := f.c.arena.checkCall(m, argTIDs, 32); okU {
						rets = append(rets, rt)
					} else if rt, okS := checkSuppressedFn(m, argTIDs); okS {
						rets = append(rets, rt)
					} else {
						allOK = false
						break
					}
				}
				if allOK {
					retT, ok = f.c.addUnion(rets...), true
				}
			}
		}
	}
	if !ok {
		if irTraceEnabled && int(calleeT) < len(f.c.arena.kinds) && f.c.arena.kinds[calleeT] == tkFunction {
			st, cnt := f.c.arena.dataA[calleeT], f.c.arena.dataB[calleeT]
			for ai, at := range argTIDs {
				if uint32(ai) < cnt {
					pt := f.c.arena.elems[st+uint32(ai)]
					if !f.c.arena.isSubtype(at, pt, 32) {
						irTrace(f.c.file, "checkCall arg[%d] failed: %d (k=%d) not <: %d (k=%d)",
							ai, at, f.c.arena.kinds[at], pt, f.c.arena.kinds[pt])
						f.c.traceRecDiff(at, pt, 0)
						if f.c.arena.kinds[at] == tkUnion {
							ust, ucnt := f.c.arena.dataA[at], f.c.arena.dataB[at]
							for ui := uint32(0); ui < ucnt; ui++ {
								um := f.c.arena.elems[ust+ui]
								irTrace(f.c.file, "  arg[%d] union[%d]: %d(k=%d f=%d m=%x a=%d b=%d)", ai, ui, um, f.c.arena.kinds[um], f.c.arena.flags[um], f.c.arena.masks[um], f.c.arena.dataA[um], f.c.arena.dataB[um])
							}
						}
					}
				}
			}
		}
		irTrace(f.c.file, "checkCall rejected callee=%d(k=%d) nArgs=%d", calleeT, f.c.arena.kinds[calleeT], len(argTIDs))
		return 0, false
	}
	// Refine return type for `structuredClone(x)` -> `T`, `Array.from(x)`, `.map(cb)`, `.filter((x): x is S => ...)`!
	if ast.IsIdentifier(ce.Expression) && ce.Expression.Text() == "structuredClone" && len(argTIDs) >= 1 {
		return argTIDs[0], true
	}
	if ast.IsPropertyAccessExpression(ce.Expression) && len(args) >= 1 && len(argTIDs) >= 1 {
		pa := ce.Expression.AsPropertyAccessExpression()
		mName := pa.Name().Text()
		if mName == "from" && ast.IsIdentifier(pa.Expression) && pa.Expression.Text() == "Array" {
			if int(argTIDs[0]) < len(f.c.arena.kinds) && f.c.arena.kinds[argTIDs[0]] == tkArray {
				return argTIDs[0], true
			}
		}
		if calleeT != f.c.tAny && mName == "map" && int(argTIDs[0]) < len(f.c.arena.kinds) && f.c.arena.kinds[argTIDs[0]] == tkFunction {
			st, cnt := f.c.arena.dataA[argTIDs[0]], f.c.arena.dataB[argTIDs[0]]
			cbRet := f.c.arena.elems[st+cnt]
			return f.c.arena.addNode(tkArray, 0, 0, cbRet, 0), true
		}
		if (mName == "reduce" || mName == "reduceRight") && (len(argTIDs) == 1 || len(argTIDs) == 2) && retT == f.c.tAny {
			cbT := argTIDs[0]
			for d := 0; d < 6 && int(cbT) < len(f.c.arena.kinds) && f.c.arena.kinds[cbT] == tkNominal && f.c.arena.flags[cbT]&flagAlias != 0 && f.c.arena.dataB[cbT] != invalidIRID; d++ {
				cbT = f.c.arena.dataB[cbT]
			}
			if int(cbT) < len(f.c.arena.kinds) && f.c.arena.kinds[cbT] == tkFunction {
				cbRet := f.c.arena.elems[f.c.arena.dataA[cbT]+f.c.arena.dataB[cbT]]
				if len(argTIDs) == 1 {
					return cbRet, true
				}
				if f.c.arena.isSubtype(cbRet, argTIDs[1], 32) {
					retT = argTIDs[1]
				}
			}
		}
		if mName == "filter" && (args[0].Kind == ast.KindArrowFunction || args[0].Kind == ast.KindFunctionExpression) {
			if args[0].Type() != nil && args[0].Type().Kind == ast.KindTypePredicate {
				tp := args[0].Type().AsTypePredicateNode()
				if tp.Type != nil {
					if predT, okP := f.c.lowerTypeNode(f.c.file, tp.Type, 0); okP {
						return f.c.arena.addNode(tkArray, 0, 0, predT, 0), true
					}
				}
			} else if int(retT) < len(f.c.arena.kinds) && f.c.arena.kinds[retT] == tkArray && len(args[0].Parameters()) >= 1 && ast.IsIdentifier(args[0].Parameters()[0].Name()) {
				// TypeScript 5.5+ inferred type predicate for `.filter((x) => !!x)` / `x !== undefined` / `x != null`.
				pName := args[0].Parameters()[0].Name().Text()
				body := args[0].Body()
				if body != nil && !ast.IsBlock(body) {
					b := ast.SkipParentheses(body)
					var stripMask uint64
					if b.Kind == ast.KindPrefixUnaryExpression && b.AsPrefixUnaryExpression().Operator == ast.KindExclamationToken {
						inner := ast.SkipParentheses(b.AsPrefixUnaryExpression().Operand)
						if inner.Kind == ast.KindPrefixUnaryExpression && inner.AsPrefixUnaryExpression().Operator == ast.KindExclamationToken {
							if op2 := ast.SkipParentheses(inner.AsPrefixUnaryExpression().Operand); ast.IsIdentifier(op2) && op2.Text() == pName {
								stripMask = irMaskNullish
							}
						}
					} else if ast.IsIdentifier(b) && b.Text() == pName {
						stripMask = irMaskNullish
					} else if b.Kind == ast.KindBinaryExpression {
						be := b.AsBinaryExpression()
						if be.OperatorToken.Kind == ast.KindExclamationEqualsEqualsToken || be.OperatorToken.Kind == ast.KindExclamationEqualsToken {
							l, r := ast.SkipParentheses(be.Left), ast.SkipParentheses(be.Right)
							if ast.IsIdentifier(r) && r.Text() == pName {
								l, r = r, l
							}
							if ast.IsIdentifier(l) && l.Text() == pName {
								if r.Kind == ast.KindNullKeyword {
									if be.OperatorToken.Kind == ast.KindExclamationEqualsToken {
										stripMask = irMaskNullish
									} else {
										stripMask = irMaskNull
									}
								} else if ast.IsIdentifier(r) && r.Text() == "undefined" {
									if be.OperatorToken.Kind == ast.KindExclamationEqualsToken {
										stripMask = irMaskNullish
									} else {
										stripMask = irMaskUndefined
									}
								}
							}
						}
					}
					if stripMask != 0 {
						elT := f.c.arena.dataA[retT]
						stripped := f.c.stripNullish(elT, stripMask)
						if stripped != elT {
							return f.c.arena.addNode(tkArray, 0, 0, stripped, 0), true
						}
					}
				}
			}
		}
	}
	if receiver != 0 && int(retT) < len(f.c.arena.kinds) && f.c.arena.kinds[retT] == tkNominal && f.c.arena.dataB[retT] == f.c.tObject && ast.IsPropertyAccessExpression(ce.Expression) && len(argTIDs) == 1 && len(explicitTypeArgs) == 0 {
		if r, ok := f.c.expandMethodResult(receiver, ce.Expression.Name().Text(), argTIDs[0], retT); ok {
			retT = r
		}
	}
	if isOptChain {
		return f.c.addUnion(retT, f.c.tUndefined), true
	}
	return retT, true
}

func (f *irFuncCtx) checkCallWithCalleeTypeParams(calleeT uint32, argTIDs []uint32) (uint32, bool) {
	return f.checkCallWithCalleeTypeParamsExplicit(calleeT, argTIDs, nil)
}

func (f *irFuncCtx) checkCallWithCalleeTypeParamsExplicit(calleeT uint32, argTIDs []uint32, explicitTypeArgs []uint32) (uint32, bool) {
	for d := 0; d < 6 && int(calleeT) < len(f.c.arena.kinds) && f.c.arena.kinds[calleeT] == tkNominal && f.c.arena.dataB[calleeT] != invalidIRID; d++ {
		calleeT = f.c.arena.dataB[calleeT]
	}
	if int(calleeT) >= len(f.c.arena.kinds) {
		return 0, false
	}
	if f.c.arena.kinds[calleeT] == tkIntersection {
		ist, icnt := f.c.arena.dataA[calleeT], f.c.arena.dataB[calleeT]
		for ii := uint32(0); ii < icnt; ii++ {
			if rt, ok := f.checkCallWithCalleeTypeParamsExplicit(f.c.arena.elems[ist+ii], argTIDs, explicitTypeArgs); ok {
				return rt, true
			}
		}
		return 0, false
	}
	if f.c.arena.kinds[calleeT] != tkFunction {
		return 0, false
	}
	outerTPs := map[uint32]bool{}
	for _, tid := range f.c.typeParamEnv {
		outerTPs[tid] = true
	}
	calleeOwnTPs := map[uint32]bool{}
	for _, tid := range f.c.fnTypeParams[calleeT] {
		calleeOwnTPs[tid] = true
	}
	st, cnt := f.c.arena.dataA[calleeT], f.c.arena.dataB[calleeT]
	req := f.c.arena.masks[calleeT]
	hasRest := f.c.arena.flags[calleeT]&flagRest != 0
	retT := f.c.arena.elems[st+cnt]
	inferred := map[uint32]uint32{}
	// Collect free type params in order if explicit type arguments are provided.
	if len(explicitTypeArgs) > 0 {
		var freeTPs []uint32
		if declaredTPs := f.c.fnTypeParams[calleeT]; len(declaredTPs) > 0 {
			freeTPs = declaredTPs
		} else {
		seenTP := map[uint32]bool{}
		var collectTPs func(t uint32, d int)
		collectTPs = func(t uint32, d int) {
			if d > 8 || int(t) >= len(f.c.arena.kinds) {
				return
			}
			switch f.c.arena.kinds[t] {
			case tkTypeParam:
				if !outerTPs[t] && !seenTP[t] && !(int(f.c.arena.dataA[t]) < len(f.c.keyNames) && strings.HasPrefix(f.c.keyNames[f.c.arena.dataA[t]], "Extract:")) {
					seenTP[t] = true
					freeTPs = append(freeTPs, t)
				}
			case tkArray:
				collectTPs(f.c.arena.dataA[t], d+1)
			case tkNominal:
				if ta := uint32(f.c.arena.masks[t]); ta != invalidIRID {
					collectTPs(ta, d+1)
				}
				if f.c.arena.flags[t]&flagAlias != 0 && f.c.arena.dataB[t] != invalidIRID {
					collectTPs(f.c.arena.dataB[t], d+1)
				}
			case tkUnion, tkIntersection, tkTuple:
				ust, ucnt := f.c.arena.dataA[t], f.c.arena.dataB[t]
				for i := uint32(0); i < ucnt; i++ {
					collectTPs(f.c.arena.elems[ust+i], d+1)
				}
			case tkRecord:
				rst, rcnt := f.c.arena.dataA[t], f.c.arena.dataB[t]
				for i := uint32(0); i < rcnt; i++ {
					collectTPs(f.c.arena.propTypes[rst+i], d+1)
				}
			case tkFunction:
				fst, fcnt := f.c.arena.dataA[t], f.c.arena.dataB[t]
				for i := uint32(0); i <= fcnt; i++ {
					collectTPs(f.c.arena.elems[fst+i], d+1)
				}
			}
		}
		for i := uint32(0); i <= cnt; i++ {
			collectTPs(f.c.arena.elems[st+i], 0)
		}
		}
		if len(explicitTypeArgs) > len(freeTPs) || (len(freeTPs) > 0 && len(explicitTypeArgs) < len(freeTPs)) {
			// When explicit type arguments don't match this overload's type param count, try other overloads.
			irTrace(f.c.file, "explicitCall skip: len(exp)=%d len(free)=%d callee=%d", len(explicitTypeArgs), len(freeTPs), calleeT)
			return 0, false
		}
		for i, ta := range explicitTypeArgs {
			if i < len(freeTPs) {
				tp := freeTPs[i]
				con := f.c.arena.dataB[tp]
				if con != invalidIRID && con != f.c.tUnknown && con != f.c.tAny && !f.c.arena.isSubtype(ta, con, 32) {
					irTrace(f.c.file, "explicitCall con fail: ta=%d(k=%d) not <: con=%d(k=%d)", ta, f.c.arena.kinds[ta], con, f.c.arena.kinds[con])
					return 0, false
				}
				inferred[tp] = ta
			}
		}
	}
	// 戻り値に同じジェネリックメソッドが再登場しても、その型引数を今回の引数で固定しない。
	var protected map[uint32]uint32
	memoBindings := 0
	substResult := func(t uint32) uint32 {
		if len(calleeOwnTPs) == 0 {
			return f.c.substType(t, inferred, 0)
		}
		if protected == nil || memoBindings != len(inferred) {
			memoBindings = len(inferred)
			protected = map[uint32]uint32{}
			for fn, params := range f.c.fnTypeParams {
				for _, tp := range params {
					if calleeOwnTPs[tp] {
						protected[fn] = fn
						break
					}
				}
			}
		}
		return f.c.substTypeMemo(t, inferred, protected, 0)
	}
	var replaceCalleeTP func(t uint32, arg uint32, d int) (uint32, bool)
	replaceCalleeTP = func(t uint32, arg uint32, d int) (uint32, bool) {
		if d > 8 || int(t) >= len(f.c.arena.kinds) {
			return t, false
		}
		switch f.c.arena.kinds[t] {
		case tkTypeParam:
			if (outerTPs[t] && !calleeOwnTPs[t]) || (int(f.c.arena.dataA[t]) < len(f.c.keyNames) && strings.HasPrefix(f.c.keyNames[f.c.arena.dataA[t]], "Extract:")) {
				return t, false
			}
			if bound, okB := inferred[t]; okB && arg == invalidIRID {
				return bound, true
			}
			con := f.c.arena.dataB[t]
			if con == invalidIRID {
				con = f.c.tUnknown
			}
			if bound, okB := inferred[t]; okB {
				return bound, true
			}
			if arg != invalidIRID && f.c.arena.kinds[con] == tkTuple {
				subst := map[uint32]uint32{}
				for i := uint32(0); i < f.c.arena.dataB[con]; i++ {
					el := f.c.arena.elems[f.c.arena.dataA[con]+i]
					if f.c.arena.kinds[el] == tkTypeParam && !outerTPs[el] {
						if b, ok := inferred[el]; ok {
							subst[el] = b
						} else if bound := f.c.arena.dataB[el]; bound != invalidIRID {
							subst[el] = bound
						}
					}
				}
				if len(subst) > 0 {
					con = f.c.substType(con, subst, 0)
				}
			}
			if arg != invalidIRID && !f.c.checkConstraintSubtype(arg, con, 32) {
				return t, false
			}
			if prev, exists := inferred[t]; exists && arg != invalidIRID {
				if !f.c.arena.isSubtype(arg, prev, 32) && !f.c.arena.isSubtype(prev, arg, 32) {
					return t, false
				}
			} else if arg != invalidIRID {
				wArg := arg
				if (con == invalidIRID || con == f.c.tUnknown || con == f.c.tAny) && int(wArg) < len(f.c.arena.kinds) && f.c.arena.kinds[wArg] == tkLiteral {
					switch f.c.arena.masks[wArg] {
					case irMaskString:
						wArg = f.c.tString
					case irMaskNumber:
						wArg = f.c.tNumber
					case irMaskBoolean:
						wArg = f.c.tBoolean
					}
				}
				inferred[t] = wArg
			}
			return con, true
		case tkArray:
			var argEl uint32 = invalidIRID
			if arg != invalidIRID && int(arg) < len(f.c.arena.kinds) && f.c.arena.kinds[arg] == tkArray {
				argEl = f.c.arena.dataA[arg]
			}
			if ne, ch := replaceCalleeTP(f.c.arena.dataA[t], argEl, d+1); ch {
				return f.c.arena.addNode(tkArray, f.c.arena.flags[t], 0, ne, 0), true
			}
		case tkNominal:
			ta := uint32(f.c.arena.masks[t])
			db := f.c.arena.dataB[t]
			changed := false
			newTA := ta
			if ta != invalidIRID {
				var argTA uint32 = invalidIRID
				if arg != invalidIRID && int(arg) < len(f.c.arena.kinds) && f.c.arena.kinds[arg] == tkNominal && f.c.arena.dataA[arg] == f.c.arena.dataA[t] {
					argTA = uint32(f.c.arena.masks[arg])
				}
				if nta, ch := replaceCalleeTP(ta, argTA, d+1); ch {
					newTA = nta
					changed = true
				}
			}
			newDB := db
			if db != invalidIRID {
				if ndb, ch := replaceCalleeTP(db, invalidIRID, d+1); ch {
					newDB = ndb
					changed = true
				}
			}
			if changed {
				return f.c.arena.addNode(tkNominal, f.c.arena.flags[t], uint64(newTA), f.c.arena.dataA[t], newDB), true
			}
		case tkRecord:
			rst, rcnt := f.c.arena.dataA[t], f.c.arena.dataB[t]
			changed := false
			pKeys := make([]uint32, rcnt)
			pTypes := make([]uint32, rcnt)
			pFlags := make([]uint8, rcnt)
			for i := uint32(0); i < rcnt; i++ {
				pKeys[i] = f.c.arena.propKeys[rst+i]
				pFlags[i] = f.c.arena.propFlags[rst+i]
				var argP uint32 = invalidIRID
				if arg != invalidIRID {
					if ap, _, okP := f.c.arena.lookupProp(arg, pKeys[i], 16); okP {
						argP = ap
					}
				}
				nt, ch := replaceCalleeTP(f.c.arena.propTypes[rst+i], argP, d+1)
				pTypes[i] = nt
				if ch {
					changed = true
				}
			}
			if changed {
				if arg == invalidIRID && len(inferred) > 0 && len(f.c.interfaceBases[t]) > 0 {
					return substResult(t), true
				}
				return f.c.addRecordKeys(pKeys, pTypes, pFlags), true
			}
		case tkIntersection:
			ist, icnt := f.c.arena.dataA[t], f.c.arena.dataB[t]
			changed := false
			members := make([]uint32, icnt)
			for i := uint32(0); i < icnt; i++ {
				nm, ch := replaceCalleeTP(f.c.arena.elems[ist+i], invalidIRID, d+1)
				members[i] = nm
				if ch {
					changed = true
				}
			}
			if changed {
				return f.c.addIntersection(members...), true
			}
		case tkFunction:
			effArg := arg
			if effArg != invalidIRID && int(effArg) < len(f.c.arena.kinds) && f.c.arena.kinds[effArg] == tkUnion {
				ust, ucnt := f.c.arena.dataA[effArg], f.c.arena.dataB[effArg]
				for ui := uint32(0); ui < ucnt; ui++ {
					um := f.c.arena.elems[ust+ui]
					if int(um) < len(f.c.arena.kinds) && f.c.arena.kinds[um] == tkFunction {
						effArg = um
						break
					}
				}
			}
			if effArg == invalidIRID || int(effArg) >= len(f.c.arena.kinds) || f.c.arena.kinds[effArg] != tkFunction {
				if effArg == invalidIRID && len(inferred) > 0 {
					nt := substResult(t)
					return nt, nt != t
				}
				return t, false
			}
			arg = effArg
			fst, fcnt := f.c.arena.dataA[t], f.c.arena.dataB[t]
			fReq := f.c.arena.masks[t]
			fRest := f.c.arena.flags[t]&flagRest != 0
			fRet := f.c.arena.elems[fst+fcnt]
			ast0, acnt := f.c.arena.dataA[arg], f.c.arena.dataB[arg]
			argRet := f.c.arena.elems[ast0+acnt]
			argParams := f.c.arena.elems[ast0 : ast0+acnt]
			changed := false
			nps := make([]uint32, fcnt)
			for i := uint32(0); i < fcnt; i++ {
				var ap uint32 = invalidIRID
				if int(i) < len(argParams) {
					ap = argParams[i]
				}
				// 文脈から得た同一の引数型を再帰的に推論すると、内部の型変数が自分自身に束縛される。
				if len(explicitTypeArgs) == 0 && ap == f.c.arena.elems[fst+i] {
					nps[i] = ap
					continue
				}
				np, ch := replaceCalleeTP(f.c.arena.elems[fst+i], ap, d+1)
				nps[i] = np
				if ch {
					changed = true
				}
			}
			nRet, chR := replaceCalleeTP(fRet, argRet, d+1)
			if chR {
				changed = true
			}
			if changed {
				return f.c.addFuncType(nps, fReq, nRet, fRest), true
			}
		case tkTuple:
			tst, tcnt := f.c.arena.dataA[t], f.c.arena.dataB[t]
			changed := false
			members := make([]uint32, tcnt)
			for i := uint32(0); i < tcnt; i++ {
				var argEl uint32 = invalidIRID
				if arg != invalidIRID && int(arg) < len(f.c.arena.kinds) && f.c.arena.kinds[arg] == tkTuple && i < f.c.arena.dataB[arg] {
					argEl = f.c.arena.elems[f.c.arena.dataA[arg]+i]
				}
				nm, ch := replaceCalleeTP(f.c.arena.elems[tst+i], argEl, d+1)
				members[i] = nm
				if ch {
					changed = true
				}
			}
			if changed {
				nst := uint32(len(f.c.arena.elems))
				f.c.arena.elems = append(f.c.arena.elems, members...)
				return f.c.arena.addNode(tkTuple, f.c.arena.flags[t], f.c.arena.masks[t], nst, tcnt), true
			}
		case tkUnion:
			ust, ucnt := f.c.arena.dataA[t], f.c.arena.dataB[t]
			changed := false
			members := make([]uint32, ucnt)
			for i := uint32(0); i < ucnt; i++ {
				m := f.c.arena.elems[ust+i]
				nm, ch := replaceCalleeTP(m, arg, d+1)
				members[i] = nm
				if ch {
					changed = true
				}
			}
			if changed {
				return f.c.addUnion(members...), true
			}
		}
		return t, false
	}
	newParams := make([]uint32, cnt)
	changed := false
	for i := uint32(0); i < cnt; i++ {
		p := f.c.arena.elems[st+i]
		var arg uint32 = invalidIRID
		if int(i) < len(argTIDs) {
			arg = argTIDs[i]
		}
		np, ch := replaceCalleeTP(p, arg, 0)
		newParams[i] = np
		if ch {
			changed = true
		}
	}
	hasGenericCBArg := false
	for _, at := range argTIDs {
		if int(at) < len(f.c.arena.kinds) && f.c.arena.kinds[at] == tkFunction && len(f.c.fnTypeParams[at]) > 0 {
			hasGenericCBArg = true
			break
		}
	}
	if !changed && len(inferred) == 0 && !hasGenericCBArg {
		return 0, false
	}
	if infRet, okInf := inferred[retT]; okInf {
		retT = infRet
	} else if nr, chR := replaceCalleeTP(retT, invalidIRID, 0); chR {
		retT = nr
	}
	instFn := f.c.addFuncType(newParams, req, retT, hasRest)
	if rt, okC := f.c.arena.checkCall(instFn, argTIDs, 32); okC {
		return rt, true
	}
	// If any argument is a generic function passed as a callback, instantiate it against
	// the expected callback parameter types (verifying its own type parameter constraints).
	instArgs := make([]uint32, len(argTIDs))
	copy(instArgs, argTIDs)
	anyInstCB := false
	for i := 0; i < len(argTIDs) && i < len(newParams); i++ {
		at := argTIDs[i]
		pt := newParams[i]
		if int(at) >= len(f.c.arena.kinds) || f.c.arena.kinds[at] != tkFunction || len(f.c.fnTypeParams[at]) == 0 {
			continue
		}
		if int(pt) >= len(f.c.arena.kinds) || f.c.arena.kinds[pt] != tkFunction {
			continue
		}
		pst, pcnt := f.c.arena.dataA[pt], f.c.arena.dataB[pt]
		ast0, acnt := f.c.arena.dataA[at], f.c.arena.dataB[at]
		aReq := f.c.arena.masks[at]
		if aReq > uint64(pcnt) {
			continue
		}
		callCnt := acnt
		if callCnt > pcnt {
			callCnt = pcnt
		}
		cbArgs := make([]uint32, callCnt)
		for j := uint32(0); j < callCnt; j++ {
			cbArgs[j] = f.c.arena.elems[pst+j]
		}
		cbRet, okCB := f.checkCallWithCalleeTypeParamsExplicit(at, cbArgs, nil)
		if !okCB {
			continue
		}
		instArgs[i] = f.c.addFuncType(cbArgs, aReq, cbRet, false)
		anyInstCB = true
		// Re-infer callee's callback return type param if it was a free type parameter.
		origP := f.c.arena.elems[st+uint32(i)]
		if int(origP) < len(f.c.arena.kinds) && f.c.arena.kinds[origP] == tkFunction {
			origPRet := f.c.arena.elems[f.c.arena.dataA[origP]+f.c.arena.dataB[origP]]
			if int(origPRet) < len(f.c.arena.kinds) && f.c.arena.kinds[origPRet] == tkTypeParam && (!outerTPs[origPRet] || calleeOwnTPs[origPRet]) {
				inferred[origPRet] = cbRet
			}
		}
		_ = ast0
	}
	if anyInstCB {
		origRetT := f.c.arena.elems[st+cnt]
		newRetT := retT
		if infRet, okInf := inferred[origRetT]; okInf {
			newRetT = infRet
		} else if nr, chR := replaceCalleeTP(origRetT, invalidIRID, 0); chR {
			newRetT = nr
		}
		for i := uint32(0); i < cnt; i++ {
			if np, ch := replaceCalleeTP(f.c.arena.elems[st+i], invalidIRID, 0); ch {
				newParams[i] = np
			}
		}
		instFn2 := f.c.addFuncType(newParams, req, newRetT, hasRest)
		return f.c.arena.checkCall(instFn2, instArgs, 32)
	}
	return 0, false
}

func (f *irFuncCtx) lowerFuncExpr(fn *ast.Node, depth int) (uint32, bool) {
	return f.lowerFuncExprContextual(fn, nil, depth)
}

func (f *irFuncCtx) lowerFuncExprContextual(fn *ast.Node, expectedParams []uint32, depth int) (uint32, bool) {
	return f.lowerFuncExprContextualSync(fn, expectedParams, false, depth)
}

func (f *irFuncCtx) lowerFuncExprContextualSync(fn *ast.Node, expectedParams []uint32, syncCB bool, depth int) (uint32, bool) {
	return f.lowerFuncExprContextualWithRet(fn, expectedParams, invalidIRID, syncCB, depth)
}

func (f *irFuncCtx) lowerFuncExprContextualWithRet(fn *ast.Node, expectedParams []uint32, retHint uint32, syncCB bool, depth int) (uint32, bool) {
	return f.lowerContextualFunction(fn, expectedParams, retHint, syncCB, depth, false)
}

func (f *irFuncCtx) lowerContextualFunction(fn *ast.Node, expectedParams []uint32, retHint uint32, syncCB bool, depth int, rest bool) (uint32, bool) {
	if fn.Kind == ast.KindArrowFunction {
		af := fn.AsArrowFunction()
		if af.EqualsGreaterThanToken != nil {
			txt := f.c.file.Text()
			pos := af.EqualsGreaterThanToken.Pos()
			end := af.EqualsGreaterThanToken.End()
			if pos >= 0 && end <= len(txt) {
				leading := txt[pos:end]
				if strings.ContainsAny(leading, "\r\n") {
					return 0, false
				}
			}
		}
	}
	prevEnv := f.c.typeParamEnv
	var fnTPs []uint32
	if tps := fn.TypeParameters(); len(tps) > 0 {
		env := make(map[string]uint32, len(prevEnv)+len(tps))
		for k, v := range prevEnv {
			env[k] = v
		}
		f.c.typeParamEnv = env
		for idxTP, tp := range tps {
			tpDecl := tp.AsTypeParameterDeclaration()
			var constraintTID uint32 = invalidIRID
			if tpDecl.Constraint != nil {
				var okC bool
				constraintTID, okC = f.c.lowerTypeNode(f.c.file, tpDecl.Constraint, 0)
				if !okC {
					f.c.typeParamEnv = prevEnv
					return 0, false
				}
			}
			if tpDecl.DefaultType != nil {
				defTID, okD := f.c.lowerTypeNode(f.c.file, tpDecl.DefaultType, 0)
				if !okD {
					f.c.typeParamEnv = prevEnv
					return 0, false
				}
				if constraintTID != invalidIRID && !f.c.arena.isSubtype(defTID, constraintTID, 32) {
					f.c.typeParamEnv = prevEnv
					return 0, false
				}
			}
			tpNode := f.c.internTypeParam(f.c.internKey("sig:"+string(rune('0'+idxTP))), constraintTID)
			env[tp.Name().Text()] = tpNode
			fnTPs = append(fnTPs, tpNode)
		}
	}
	defer func() { f.c.typeParamEnv = prevEnv }()
	params := fn.Parameters()
	pTIDs := make([]uint32, 0, len(params))
	req := uint64(0)
	hasRest := false
	subProg := stmtProgram{}
	subVars := make(map[string]*irVar, len(f.vars)+len(params))
	nextSlot := uint32(0)
	// Capture outer variables: preserve narrowing (`flowTID`) for immutable `const` bindings,
	// synchronous array callbacks, or `let` variables never reassigned in the closure or remaining statements (TS 5.4).
	for name, v := range f.vars {
		slot := nextSlot
		nextSlot++
		capFlow := v.declTID
		if !v.mutable || syncCB || (v.flowTID != v.declTID && v.flowTID != f.c.tUndefined && v.flowTID != f.c.tNull && !nodeAssignsIdent(fn.Body(), name) && !stmtsAssignIdent(f.tailStmts, name)) {
			capFlow = v.flowTID
		}
		var capDG *irDestructuredUnion
		if !v.mutable {
			capDG = v.destructuredUnion
		}
		subVars[name] = &irVar{slot: slot, declTID: v.declTID, flowTID: capFlow, mutable: v.mutable, scopeDepth: -1, fnDecl: v.fnDecl, destructuredUnion: capDG}
		vf := uint32(0)
		if v.mutable {
			vf |= uint32(vfMutable)
		}
		subProg.emit(opDecl, slot, v.declTID, (v.declTID<<8)|vf)
		if capFlow != v.declTID {
			subProg.emit(opNarrow, slot, capFlow, 0)
		}
	}
	if f.pendingConst != "" && subVars[f.pendingConst] == nil {
		slot := nextSlot
		nextSlot++
		pt := f.c.tUnknown
		if f.pendingConstTID != 0 && f.pendingConstTID != invalidIRID {
			pt = f.pendingConstTID
		} else if mv, okM := f.c.moduleVals[f.pendingConst]; okM {
			pt = mv
		}
		subVars[f.pendingConst] = &irVar{slot: slot, declTID: pt, flowTID: pt, mutable: false, scopeDepth: -1}
		subProg.emit(opDecl, slot, pt, (pt<<8)|0)
	}
	// Forward-declared block const/let bindings captured by a closure declared earlier in the same block
	// (e.g. `const handler = useCallback(() => { setState(...) }, []); const [state, setState] = useState(...)`).
	if len(f.tailStmts) > 0 && fn.Body() != nil {
		var collectBindingNames func(n *ast.Node, out *[]string)
		collectBindingNames = func(n *ast.Node, out *[]string) {
			if n == nil {
				return
			}
			if ast.IsIdentifier(n) {
				*out = append(*out, n.Text())
				return
			}
			switch n.Kind {
			case ast.KindArrayBindingPattern, ast.KindObjectBindingPattern:
				for _, el := range n.Elements() {
					if el.Kind == ast.KindBindingElement {
						collectBindingNames(el.Name(), out)
					}
				}
			}
		}
		var bodyUsesAny func(n *ast.Node, want map[string]bool) bool
		bodyUsesAny = func(n *ast.Node, want map[string]bool) bool {
			if n == nil {
				return false
			}
			if ast.IsIdentifier(n) && want[n.Text()] {
				return true
			}
			found := false
			n.ForEachChild(func(ch *ast.Node) bool {
				if bodyUsesAny(ch, want) {
					found = true
					return true
				}
				return false
			})
			return found
		}
		for _, ts := range f.tailStmts {
			if ts == nil || ts.Kind != ast.KindVariableStatement {
				continue
			}
			dl := ts.AsVariableStatement().DeclarationList
			if dl == nil {
				continue
			}
			isLet := dl.Flags&ast.NodeFlagsConst == 0
			for _, d := range dl.AsVariableDeclarationList().Declarations.Nodes {
				if d.Name() == nil || d.Initializer() == nil {
					continue
				}
				var bnames []string
				collectBindingNames(d.Name(), &bnames)
				want := map[string]bool{}
				for _, bn := range bnames {
					if subVars[bn] == nil {
						want[bn] = true
					}
				}
				if len(want) == 0 || !bodyUsesAny(fn.Body(), want) {
					continue
				}
				scratchNext := *f.nextSlot
				scratchVars := make(map[string]*irVar, len(f.vars))
				for k, v := range f.vars {
					vv := *v
					scratchVars[k] = &vv
				}
				scratchCtx := &irFuncCtx{
					c:              f.c,
					prog:           &stmtProgram{},
					vars:           scratchVars,
					nextSlot:       &scratchNext,
					expectedRet:    f.expectedRet,
					thisTID:        f.thisTID,
					scopeDepth:     f.scopeDepth,
					propNarrows:    map[string]uint32{},
					constBoolConds: map[string]*ast.Node{},
				}
				var rhs uint32
				var okR bool
				if d.Type() != nil {
					rhs, okR = f.c.lowerTypeNode(f.c.file, d.Type(), 0)
				} else {
					rhs, okR = scratchCtx.lowerExpr(d.Initializer(), depth+1)
				}
				if !okR {
					continue
				}
				if ast.IsIdentifier(d.Name()) {
					bn := d.Name().Text()
					if want[bn] {
						slot := nextSlot
						nextSlot++
						vf := uint32(0)
						if isLet {
							vf |= uint32(vfMutable)
						}
						subVars[bn] = &irVar{slot: slot, declTID: rhs, flowTID: rhs, mutable: isLet, scopeDepth: -1}
						subProg.emit(opDecl, slot, rhs, (rhs<<8)|vf)
					}
				} else if scratchCtx.bindPattern(d.Name(), rhs, isLet, depth+1) {
					for bn := range want {
						if sv := scratchCtx.vars[bn]; sv != nil {
							slot := nextSlot
							nextSlot++
							vf := uint32(0)
							if isLet {
								vf |= uint32(vfMutable)
							}
							subVars[bn] = &irVar{slot: slot, declTID: sv.declTID, flowTID: sv.declTID, mutable: isLet, scopeDepth: -1}
							subProg.emit(opDecl, slot, sv.declTID, (sv.declTID<<8)|vf)
						}
					}
				}
			}
		}
	}
	if fn.Kind == ast.KindFunctionExpression && subVars["arguments"] == nil {
		argSlot := nextSlot
		nextSlot++
		argT := f.c.addRecordKeys([]uint32{f.c.internKey("length"), keyIndexNumber}, []uint32{f.c.tNumber, f.c.tAny}, []uint8{0, 0})
		subVars["arguments"] = &irVar{slot: argSlot, declTID: argT, flowTID: argT, mutable: false, scopeDepth: -1}
		subProg.emit(opDecl, argSlot, argT, (argT<<8)|0)
	}
	for i, p := range params {
		isObjBind := p.Name() != nil && p.Name().Kind == ast.KindObjectBindingPattern
		isArrBind := p.Name() != nil && p.Name().Kind == ast.KindArrayBindingPattern
		if !ast.IsIdentifier(p.Name()) && !isObjBind && !isArrBind {
			return 0, false
		}
		pd := p.AsParameterDeclaration()
		var pt uint32
		if p.Type() != nil {
			var ok bool
			pt, ok = f.c.lowerTypeNode(f.c.file, p.Type(), 0)
			if !ok {
				return 0, false
			}
			if p.Initializer() != nil {
				initCtx := *f
				initCtx.vars = subVars
				initCtx.prog = &subProg
				initCtx.nextSlot = &nextSlot
				initT, okI := initCtx.lowerExprWithHint(p.Initializer(), pt, depth+1)
				if !okI || !f.c.arena.isSubtype(initT, pt, 32) {
					return 0, false
				}
			}
		} else if p.Initializer() != nil && i < len(expectedParams) {
			pt = expectedParams[i]
			target := f.c.stripUndefined(pt)
			initCtx := *f
			initCtx.vars = subVars
			initCtx.prog = &subProg
			initCtx.nextSlot = &nextSlot
			initT, okI := initCtx.lowerExprWithHint(p.Initializer(), target, depth+1)
			if !okI || !f.c.arena.isSubtype(initT, target, 32) {
				return 0, false
			}
			pt = target
		} else if p.Initializer() != nil {
			initCtx := *f
			initCtx.vars = subVars
			initCtx.prog = &subProg
			initCtx.nextSlot = &nextSlot
			var ok bool
			pt, ok = initCtx.lowerExpr(p.Initializer(), depth+1)
			if !ok {
				return 0, false
			}
			if int(pt) < len(f.c.arena.kinds) && f.c.arena.kinds[pt] == tkLiteral {
				switch f.c.arena.masks[pt] {
				case irMaskString:
					pt = f.c.tString
				case irMaskNumber:
					pt = f.c.tNumber
				case irMaskBoolean:
					pt = f.c.tBoolean
				}
			}
		} else if i < len(expectedParams) {
			pt = expectedParams[i]
		} else if pd.DotDotDotToken != nil && !rest && expectedParams != nil && i == len(expectedParams) && i == len(params)-1 {
			// 固定長の文脈シグネチャで残りの引数がない場合、残余引数は空タプルになる。
			pt = f.c.arena.addNode(tkTuple, 0, 0, uint32(len(f.c.arena.elems)), 0)
		} else {
			irTrace(f.c.file, "lowerFuncExpr unannotated param i=%d len(ep)=%d", i, len(expectedParams))
			return 0, false
		}
		if p.Name() != nil && ast.IsIdentifier(p.Name()) && p.Name().Text() == "this" {
			slot := nextSlot
			nextSlot++
			subProg.emit(opDecl, slot, pt, 0)
			subProg.emit(opMarkUsed, slot, 0, 0)
			subVars["this"] = &irVar{slot: slot, declTID: pt, flowTID: pt, mutable: false, scopeDepth: 0}
			continue
		}
		bodyPT := pt
		expandedRestTuple := false
		var expandedExplicitTuple []uint32
		if pd.DotDotDotToken != nil {
			if rest && p.Type() == nil && i == len(expectedParams)-1 {
				hasRest = true
				bodyPT = f.c.arena.addNode(tkArray, 0, 0, pt, 0)
			} else if p.Type() == nil && i < len(expectedParams) {
				restElems := expectedParams[i:]
				tStart := uint32(len(f.c.arena.elems))
				f.c.arena.elems = append(f.c.arena.elems, restElems...)
				bodyPT = f.c.arena.addNode(tkTuple, 0, 0, tStart, uint32(len(restElems)))
				expandedRestTuple = true
			} else if p.Type() == nil && i == len(expectedParams) {
				expandedRestTuple = true
			} else if int(pt) < len(f.c.arena.kinds) && f.c.arena.kinds[pt] == tkTuple && f.c.arena.flags[pt]&flagRest == 0 {
				tst, tcnt := f.c.arena.dataA[pt], f.c.arena.dataB[pt]
				for ti := uint32(0); ti < tcnt; ti++ {
					expandedExplicitTuple = append(expandedExplicitTuple, f.c.arena.elems[tst+ti])
				}
				tMinReq := uint64(tcnt)
				if f.c.arena.flags[pt]&flagOptional != 0 {
					tMinReq = f.c.arena.masks[pt]
				} else {
					for tMinReq > 0 && f.c.arena.isSubtype(f.c.tUndefined, f.c.arena.elems[tst+uint32(tMinReq-1)], 8) {
						tMinReq--
					}
				}
				req += tMinReq
			} else {
				hasRest = true
				if int(pt) < len(f.c.arena.kinds) && f.c.arena.kinds[pt] == tkArray {
					pt = f.c.arena.dataA[pt]
				}
			}
		} else if p.QuestionToken() != nil || p.Initializer() != nil {
			pt = f.c.addUnion(pt, f.c.tUndefined)
			if p.QuestionToken() != nil && p.Initializer() == nil {
				bodyPT = pt
			}
		} else {
			req++
		}
		if isObjBind {
			var omittedKeys []uint32
			for _, elem := range p.Name().Elements() {
				be := elem.AsBindingElement()
				if be.Name() == nil || !ast.IsIdentifier(be.Name()) {
					return 0, false
				}
				if be.DotDotDotToken != nil {
					restT := f.c.omitRecordKeys(bodyPT, omittedKeys)
					slot := nextSlot
					nextSlot++
					subVars[be.Name().Text()] = &irVar{slot: slot, declTID: restT, flowTID: restT, mutable: true}
					subProg.emit(opDecl, slot, restT, (restT<<8)|uint32(vfMutable))
					continue
				}
				propName := be.Name().Text()
				if be.PropertyName != nil {
					if ast.IsIdentifier(be.PropertyName) || ast.IsStringLiteral(be.PropertyName) {
						propName = be.PropertyName.Text()
					} else if be.PropertyName.Kind == ast.KindComputedPropertyName {
						ce := be.PropertyName.Expression()
						if ast.IsIdentifier(ce) {
							propName = "sym:" + ce.Text()
						} else if ast.IsStringLiteral(ce) {
							propName = ce.Text()
						} else {
							return 0, false
						}
					} else {
						return 0, false
					}
				}
				omittedKeys = append(omittedKeys, f.c.internKey(propName))
				propT, okP := f.c.lookupProp(bodyPT, propName)
				if !okP {
					return 0, false
				}
				if be.Initializer != nil {
					defT, okD := f.lowerExprWithHint(be.Initializer, propT, depth+1)
					if !okD {
						return 0, false
					}
					stripped := f.c.stripUndefined(propT)
					if stripped == f.c.tNever {
						propT = defT
					} else if f.c.arena.isSubtype(defT, stripped, 32) {
						propT = stripped
					} else if p.Type() != nil {
						return 0, false
					} else {
						propT = f.c.addUnion(stripped, defT)
					}
				}
				slot := nextSlot
				nextSlot++
				subVars[be.Name().Text()] = &irVar{slot: slot, declTID: propT, flowTID: propT, mutable: true}
				subProg.emit(opDecl, slot, propT, (propT<<8)|uint32(vfMutable))
			}
		} else if isArrBind {
			var dg *irDestructuredUnion
			if int(bodyPT) < len(f.c.arena.kinds) && f.c.arena.kinds[bodyPT] == tkUnion {
				dg = &irDestructuredUnion{unionTID: bodyPT, bindings: make(map[string]string, len(p.Name().Elements()))}
			}
			for idxEl, elem := range p.Name().Elements() {
				if elem.Kind == ast.KindOmittedExpression || elem.Name() == nil {
					continue
				}
				be := elem.AsBindingElement()
				if be.DotDotDotToken != nil || be.Name() == nil || !ast.IsIdentifier(be.Name()) {
					return 0, false
				}
				elT, _, okE := f.c.checkIndexDist(bodyPT, f.c.addNumberLiteral(strconv.Itoa(idxEl)), 0)
				if !okE {
					return 0, false
				}
				if be.Initializer != nil {
					defT, okD := f.lowerExprWithHint(be.Initializer, elT, depth+1)
					if !okD {
						return 0, false
					}
					elT = f.c.addUnion(f.c.stripNullish(elT, irMaskUndefined), defT)
				}
				slot := nextSlot
				nextSlot++
				bName := be.Name().Text()
				if dg != nil && be.Initializer == nil {
					dg.bindings[bName] = "#" + strconv.Itoa(idxEl)
				}
				subVars[bName] = &irVar{slot: slot, declTID: elT, flowTID: elT, mutable: true, destructuredUnion: dg}
				pFlags := uint32(vfMutable)
				if f.c.program.Options().NoUnusedParameters.IsTrue() && !strings.HasPrefix(bName, "_") {
					pFlags |= uint32(vfRequireUsed)
				}
				subProg.emit(opDecl, slot, elT, (elT<<8)|pFlags)
			}
		} else {
			slot := nextSlot
			nextSlot++
			subVars[p.Name().Text()] = &irVar{slot: slot, declTID: bodyPT, flowTID: bodyPT, mutable: true}
			subProg.emit(opDecl, slot, bodyPT, (bodyPT<<8)|uint32(vfMutable))
		}
		if len(expandedExplicitTuple) > 0 {
			pTIDs = append(pTIDs, expandedExplicitTuple...)
		} else if expandedRestTuple {
			pTIDs = append(pTIDs, expectedParams[i:]...)
		} else {
			pTIDs = append(pTIDs, pt)
		}
	}
	isAsync := hasModifier(fn, ast.KindAsyncKeyword)
	isGen := (fn.Kind == ast.KindFunctionExpression && fn.AsFunctionExpression().AsteriskToken != nil) ||
		(fn.Kind == ast.KindFunctionDeclaration && fn.AsFunctionDeclaration().AsteriskToken != nil) ||
		(fn.Kind == ast.KindMethodDeclaration && hasModifier(fn, ast.KindAsyncKeyword) && fn.AsMethodDeclaration().AsteriskToken != nil)
	var expectedRet uint32
	expectedYield := invalidIRID
	inferRet := fn.Type() == nil
	if !inferRet {
		if fn.Type().Kind == ast.KindTypePredicate {
			pn := fn.Type().AsTypePredicateNode().ParameterName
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
		expectedRet, ok = f.c.lowerTypeNode(f.c.file, fn.Type(), 0)
		if !ok {
			return 0, false
		}
		if isGen {
			if el, okE := f.c.tryIterableElemType(expectedRet, 0); okE {
				expectedYield = el
			} else {
				expectedYield = f.c.tAny
			}
			expectedRet = f.c.tAny
			if fn.Type().Kind == ast.KindTypeReference && len(fn.Type().TypeArguments()) >= 2 {
				if rt2, ok2 := f.c.lowerTypeNode(f.c.file, fn.Type().TypeArguments()[1], 0); ok2 {
					expectedRet = rt2
				}
			}
		} else if isAsync {
			if u, ok := f.c.unwrapPromise(expectedRet); ok {
				expectedRet = u
			} else {
				return 0, false
			}
		}
	}
	if fn.Kind == ast.KindFunctionExpression && fn.Parent != nil && fn.Parent.Kind == ast.KindJsxExpression {
		delete(subVars, "this")
	}
	subThis := uint32(0)
	if fn.Kind == ast.KindArrowFunction || fn.Kind == ast.KindMethodDeclaration || fn.Kind == ast.KindGetAccessor || fn.Kind == ast.KindSetAccessor || (fn.Kind == ast.KindFunctionExpression && fn.Parent != nil && (fn.Parent.Kind == ast.KindPropertyAssignment || fn.Parent.Kind == ast.KindJsxExpression || fn.Parent.Kind == ast.KindBinaryExpression || fn.Parent.Kind == ast.KindAsExpression) && f.thisTID != invalidIRID) {
		subThis = f.thisTID
	}
	if fn.Kind == ast.KindFunctionExpression && fn.Name() != nil && ast.IsIdentifier(fn.Name()) {
		fnName := fn.Name().Text()
		selfRet := expectedRet
		if isAsync {
			selfRet = f.c.internNominal("Promise", invalidIRID, selfRet)
		}
		selfFn := f.c.addFuncType(pTIDs, req, selfRet, hasRest)
		slot := nextSlot
		nextSlot++
		subVars[fnName] = &irVar{slot: slot, declTID: selfFn, flowTID: selfFn, mutable: false, scopeDepth: -1}
		subProg.emit(opDecl, slot, selfFn, (selfFn<<8)|0)
	}
	bodyExpectedRet := expectedRet
	if !inferRet && fn.Type() == nil && expectedRet == f.c.tVoid {
		bodyExpectedRet = f.c.tAny
	}
	prevFuncVars := f.c.currentFuncVars
	f.c.currentFuncVars = subVars
	defer func() {
		f.c.currentFuncVars = prevFuncVars
	}()
	bodyRetHint := retHint
	if isAsync && bodyRetHint != invalidIRID {
		if u, okU := f.c.unwrapPromise(bodyRetHint); okU {
			bodyRetHint = u
		}
	}
	subCtx := &irFuncCtx{
		c:              f.c,
		prog:           &subProg,
		vars:           subVars,
		nextSlot:       &nextSlot,
		expectedRet:    bodyExpectedRet,
		retHint:        bodyRetHint,
		isAsync:        isAsync,
		isGenerator:    isGen,
		expectedYield:  expectedYield,
		constBoolConds: f.constBoolConds,
		reqUse:         f.reqUse,
		inferRet:       inferRet,
		thisTID:        subThis,
	}
	body := fn.Body()
	bodyStopped := false
	if ast.IsBlock(body) {
		ok, stopped := subCtx.lowerBlock(body.Statements(), 0)
		bodyStopped = stopped
		if !ok {
			return 0, false
		}
		if !inferRet && !stopped && !isGen && expectedRet != f.c.tVoid {
			if f.c.program.Options().NoImplicitReturns.IsTrue() || !f.c.arena.isSubtype(f.c.tUndefined, expectedRet, 32) {
				return 0, false
			}
		}
	} else {
		bodyHint := bodyRetHint
		if bodyHint == invalidIRID && !inferRet {
			bodyHint = expectedRet
		}
		bt, ok := subCtx.lowerExprWithHint(body, bodyHint, 0)
		if !ok {
			if f.c.suppressesLine(body) {
				for _, sv := range subVars {
					subProg.emit(opMarkUsed, sv.slot, 0, 0)
				}
				bt = f.c.tAny
			} else {
				return 0, false
			}
		}
		if inferRet {
			subCtx.inferredRet = append(subCtx.inferredRet, bt)
		} else {
			subProg.emit(opCheckSubtype, bt, bodyExpectedRet, 0)
		}
	}
	if !f.c.runProgram(&subProg, nextSlot, 32) {
		if irTraceEnabled {
			for oi, k := range subProg.opKinds {
				irTrace(f.c.file, "  subProg op[%d] k=%d a=%d b=%d c=%d", oi, k, subProg.opA[oi], subProg.opB[oi], subProg.opC[oi])
				if k == opCheckSubtype && !f.c.arena.isSubtype(subProg.opA[oi], subProg.opB[oi], 32) {
					a, b := subProg.opA[oi], subProg.opB[oi]
					irTrace(f.c.file, "    FAIL sub: %d(k=%d a=%d b=%d m=%d) not <: %d(k=%d a=%d b=%d m=%d)",
						a, f.c.arena.kinds[a], f.c.arena.dataA[a], f.c.arena.dataB[a], f.c.arena.masks[a],
						b, f.c.arena.kinds[b], f.c.arena.dataA[b], f.c.arena.dataB[b], f.c.arena.masks[b])
					if f.c.arena.kinds[a] == tkFunction && f.c.arena.kinds[b] == tkFunction {
						sa, sb := f.c.arena.dataA[a], f.c.arena.dataA[b]
						ca, cb := f.c.arena.dataB[a], f.c.arena.dataB[b]
						ra, rb := f.c.arena.elems[sa+ca], f.c.arena.elems[sb+cb]
						irTrace(f.c.file, "      ret: %d(k=%d) <: %d(k=%d) = %v", ra, f.c.arena.kinds[ra], rb, f.c.arena.kinds[rb], f.c.arena.isSubtype(ra, rb, 32))
						for pi := uint32(0); pi < ca && pi < cb; pi++ {
							pa, pb := f.c.arena.elems[sa+pi], f.c.arena.elems[sb+pi]
							irTrace(f.c.file, "      p[%d]: %d(k=%d) <: %d(k=%d) = %v", pi, pb, f.c.arena.kinds[pb], pa, f.c.arena.kinds[pa], f.c.arena.isSubtype(pb, pa, 32))
						}
					} else {
						f.c.traceRecDiff(a, b, 0)
					}
				} else if k == opDecl {
					initT := subProg.opC[oi] >> 8
					declT := subProg.opB[oi]
					if !f.c.arena.isSubtype(initT, declT, 32) {
						irTrace(f.c.file, "    FAIL decl[%d]: init=%d(k=%d f=%d) not <: decl=%d(k=%d f=%d)",
							oi, initT, f.c.arena.kinds[initT], f.c.arena.flags[initT], declT, f.c.arena.kinds[declT], f.c.arena.flags[declT])
					}
				} else if k == opAssign {
					slot := subProg.opA[oi]
					valT := subProg.opB[oi]
					for dj := 0; dj < oi; dj++ {
						if subProg.opKinds[dj] == opDecl && subProg.opA[dj] == slot {
							declT := subProg.opB[dj]
							if !f.c.arena.isSubtype(valT, declT, 32) {
								irTrace(f.c.file, "    FAIL assign[%d]: slot=%d val=%d(k=%d) not <: decl=%d(k=%d)",
									oi, slot, valT, f.c.arena.kinds[valT], declT, f.c.arena.kinds[declT])
								f.c.traceRecDiff(valT, declT, 0)
							}
							break
						}
					}
				}
			}
		}
		irTrace(f.c.file, "lowerFuncExpr subProg.run failed")
		return 0, false
	}
	// Propagate captured outer variable uses and closure assignments from subProg to outer f.prog.
	usedSubSlots := make(map[uint32]bool)
	assignedSubSlots := make(map[uint32]bool)
	for i, k := range subProg.opKinds {
		if k == opMarkUsed {
			usedSubSlots[subProg.opA[i]] = true
		} else if k == opAssign {
			assignedSubSlots[subProg.opA[i]] = true
		}
	}
	for name, outerV := range f.vars {
		if sv := subVars[name]; sv != nil {
			if usedSubSlots[sv.slot] {
				f.prog.emit(opMarkUsed, outerV.slot, 0, 0)
			}
			if assignedSubSlots[sv.slot] {
				outerV.assignedInClosure = true
			}
		}
		if (syncCB || outerV.flowTID == f.c.tNull || outerV.flowTID == f.c.tUndefined || outerV.flowTID == f.c.tSymbol || (int(outerV.flowTID) < len(f.c.arena.kinds) && f.c.arena.kinds[outerV.flowTID] == tkLiteral)) && outerV.mutable && nodeAssignsIdent(body, name) {
			outerV.flowTID = outerV.declTID
		}
	}
	if f.pendingConst != "" {
		if sv := subVars[f.pendingConst]; sv != nil && usedSubSlots[sv.slot] {
			f.pendingConstUsed = true
		}
	}
	retT := expectedRet
	if inferRet {
		if len(subCtx.inferredRet) == 0 {
			if bodyStopped {
				retT = f.c.tNever
			} else if retHint != invalidIRID && retHint != f.c.tAny && retHint != f.c.tUnknown && f.c.arena.isSubtype(f.c.tUndefined, retHint, 32) {
				retT = f.c.tUndefined
			} else {
				retT = f.c.tVoid
			}
		} else {
			unwrapped := make([]uint32, 0, len(subCtx.inferredRet))
			for _, rtItem := range subCtx.inferredRet {
				if rtItem == f.c.tVoid && len(subCtx.inferredRet) > 1 {
					rtItem = f.c.tUndefined
				}
				if isAsync && !isGen {
					if uw, okU := f.c.unwrapPromise(rtItem); okU && uw != rtItem {
						rtItem = uw
					}
				}
				unwrapped = append(unwrapped, rtItem)
			}
			retT = f.c.addUnion(unwrapped...)
			if retHint == f.c.tVoid && fn.Type() == nil {
				retT = f.c.tVoid
			}
		}
	}
	if isGen {
		yieldT := f.c.tNever
		if len(subCtx.inferredYield) > 0 {
			yieldT = f.c.addUnion(subCtx.inferredYield...)
		}
		if isAsync {
			retT = f.c.makeAsyncGenerator(yieldT, retT, yieldT)
		} else {
			retT = f.c.internNominal("Generator", f.c.tObject, yieldT)
		}
	} else if isAsync {
		retT = f.c.internNominal("Promise", invalidIRID, f.c.unwrapAwaited(retT))
	}
	ft := f.c.addFuncType(pTIDs, req, retT, hasRest)
	if len(fnTPs) > 0 {
		if f.c.fnTypeParams == nil {
			f.c.fnTypeParams = map[uint32][]uint32{}
		}
		f.c.fnTypeParams[ft] = fnTPs
	}
	return ft, true
}

func (c *irModuleChecker) checkIndexDist(obj, idx uint32, depth int) (uint32, uint8, bool) {
	if depth > 8 {
		return 0, 0, false
	}
	if obj == c.tNever || (idx == c.tNever && obj != c.tNull && obj != c.tUndefined) {
		return c.tNever, 0, true
	}
	if int(idx) < len(c.arena.kinds) && c.hasKeyOf(idx, obj) {
		if int(obj) < len(c.arena.kinds) && c.arena.kinds[obj] == tkRecord {
			if el, pf, ok := c.arena.lookupProp(obj, keyIndexString, 32); ok {
				return el, pf, true
			}
		}
		if v, okV := c.collectIndexedValues(obj, 0); okV {
			return v, 0, true
		}
		return c.tUnknown, 0, true
	}
	if int(obj) < len(c.arena.kinds) && c.arena.kinds[obj] == tkTypeParam {
		if con := c.arena.dataB[obj]; con != invalidIRID && con != c.tUnknown {
			return c.checkIndexDist(con, idx, depth+1)
		}
	}
	if int(obj) < len(c.arena.kinds) && c.arena.kinds[obj] == tkIntersection {
		ist, icnt := c.arena.dataA[obj], c.arena.dataB[obj]
		for ii := uint32(0); ii < icnt; ii++ {
			em := c.arena.elems[ist+ii]
			if int(idx) < len(c.arena.kinds) && c.hasKeyOf(idx, em) {
				if v, okV := c.collectIndexedValues(em, 0); okV {
					return v, 0, true
				}
				return c.tUnknown, 0, true
			}
		}
	}
	if int(idx) < len(c.arena.kinds) && c.arena.kinds[idx] == tkAny && int(obj) < len(c.arena.kinds) {
		ok := c.arena.kinds[obj]
		if ok == tkRecord || ok == tkArray || ok == tkTuple || ok == tkNominal || ok == tkIntersection {
			return c.tAny, 0, true
		}
		if ok == tkPrim && c.arena.masks[obj]&(irMaskNull|irMaskUndefined) == 0 {
			return c.tAny, 0, true
		}
	}
	if int(idx) < len(c.arena.kinds) && c.arena.kinds[idx] == tkNominal && c.nominals["keyof"] != 0 && c.arena.dataA[idx] == c.nominals["keyof"] && c.arena.dataB[idx] != invalidIRID {
		return c.checkIndexDist(obj, c.arena.dataB[idx], depth+1)
	}
	if idx == c.tSymbol && int(obj) < len(c.arena.kinds) {
		if c.arena.kinds[obj] == tkRecord {
			if el, pf, ok := c.arena.lookupProp(obj, keyIndexString, 32); ok {
				return el, pf, true
			}
		} else if c.arena.kinds[obj] == tkAny {
			return c.tAny, 0, true
		}
	}
	if int(obj) < len(c.arena.kinds) && (c.arena.kinds[obj] == tkPrim || c.arena.kinds[obj] == tkLiteral) && c.arena.masks[obj] == irMaskString &&
		c.arena.isSubtype(idx, c.tNumber, 32) {
		return c.tString, flagReadonly, true
	}
	if int(obj) < len(c.arena.kinds) && c.arena.kinds[obj] == tkTuple && idx == c.tNumber {
		st, cnt := c.arena.dataA[obj], c.arena.dataB[obj]
		if cnt == 0 {
			return c.tNever, 0, true
		}
		return c.addUnion(c.arena.elems[st : st+cnt]...), 0, true
	}
	if int(obj) < len(c.arena.kinds) && c.arena.kinds[obj] == tkIntersection {
		st, cnt := c.arena.dataA[obj], c.arena.dataB[obj]
		isStrLit := int(idx) < len(c.arena.kinds) && c.arena.kinds[idx] == tkLiteral && c.arena.masks[idx] == irMaskString
		if isStrLit {
			var found []uint32
			allOpt := true
			var firstPF uint8
			for i := uint32(0); i < cnt; i++ {
				if el, pf, ok := c.checkIndexDist(c.arena.elems[st+i], idx, depth+1); ok {
					if len(found) == 0 {
						firstPF = pf
					}
					if pf&flagOptional == 0 {
						allOpt = false
					}
					found = append(found, el)
				}
			}
			if len(found) == 1 {
				return found[0], firstPF, true
			}
			if len(found) > 1 {
				allRec := true
				for _, fe := range found {
					u := fe
					if int(u) < len(c.arena.kinds) && c.arena.kinds[u] == tkNominal && c.arena.dataB[u] != invalidIRID {
						u = c.arena.dataB[u]
					}
					if int(u) >= len(c.arena.kinds) || c.arena.kinds[u] != tkRecord {
						allRec = false
						break
					}
				}
				if allRec {
					pf := firstPF
					if !allOpt {
						pf &^= flagOptional
					}
					return c.addIntersection(found...), pf, true
				}
				return found[0], firstPF, true
			}
		} else {
			for i := uint32(0); i < cnt; i++ {
				if el, pf, ok := c.checkIndexDist(c.arena.elems[st+i], idx, depth+1); ok {
					return el, pf, true
				}
			}
		}
	}
	if int(obj) < len(c.arena.kinds) && c.arena.kinds[obj] == tkUnion {
		st, cnt := c.arena.dataA[obj], c.arena.dataB[obj]
		if cnt == 0 {
			return 0, 0, false
		}
		res := make([]uint32, 0, cnt)
		var flags uint8
		allTuples := true
		anyShortTuple := false
		for i := uint32(0); i < cnt; i++ {
			m := c.arena.elems[st+i]
			el, pf, ok := c.checkIndexDist(m, idx, depth+1)
			if !ok {
				if int(idx) < len(c.arena.kinds) && c.arena.kinds[idx] == tkLiteral && c.arena.masks[idx] == irMaskNumber &&
					int(m) < len(c.arena.kinds) && c.arena.kinds[m] == tkTuple {
					anyShortTuple = true
					continue
				}
				allTuples = false
				return 0, 0, false
			}
			if int(m) >= len(c.arena.kinds) || c.arena.kinds[m] != tkTuple {
				allTuples = false
			}
			res = append(res, el)
			flags |= pf
		}
		if anyShortTuple {
			if !allTuples || len(res) == 0 {
				return 0, 0, false
			}
			res = append(res, c.tUndefined)
		}
		return c.addUnion(res...), flags, true
	}
	if int(idx) < len(c.arena.kinds) && c.arena.kinds[idx] == tkUnion {
		st, cnt := c.arena.dataA[idx], c.arena.dataB[idx]
		if cnt == 0 {
			return 0, 0, false
		}
		res := make([]uint32, 0, cnt)
		var flags uint8
		for i := uint32(0); i < cnt; i++ {
			el, pf, ok := c.checkIndexDist(obj, c.arena.elems[st+i], depth+1)
			if !ok {
				return 0, 0, false
			}
			res = append(res, el)
			flags |= pf
		}
		return c.addUnion(res...), flags, true
	}
	if int(idx) < len(c.arena.kinds) && c.arena.kinds[idx] == tkIntersection {
		if c.arena.isSubtype(idx, c.tString, 32) {
			return c.arena.checkIndex(obj, c.tString, 32)
		}
		if c.arena.isSubtype(idx, c.tNumber, 32) {
			return c.arena.checkIndex(obj, c.tNumber, 32)
		}
	}
	if int(obj) < len(c.arena.kinds) && c.arena.kinds[obj] == tkTypeParam {
		if c.hasKeyOf(idx, obj) || (int(idx) < len(c.arena.kinds) && c.arena.kinds[idx] == tkTypeParam && c.arena.dataB[idx] != invalidIRID && c.hasKeyOf(c.arena.dataB[idx], obj)) {
			if con := c.arena.dataB[obj]; con != invalidIRID && int(con) < len(c.arena.kinds) && c.arena.kinds[con] == tkRecord {
				if el, pf, ok := c.arena.lookupProp(con, keyIndexString, 32); ok {
					return el, pf, true
				}
			}
			return c.tUnknown, 0, true
		}
	}
	if int(obj) < len(c.arena.kinds) && c.arena.kinds[obj] == tkRecord &&
		int(idx) < len(c.arena.kinds) && c.arena.kinds[idx] == tkTypeParam {
		if el, pf, ok := c.arena.lookupProp(obj, keyIndexString, 32); ok {
			return el, pf, true
		}
		if con := c.arena.dataB[idx]; con != invalidIRID && int(con) < len(c.arena.kinds) {
			if (c.arena.kinds[con] == tkNominal && c.nominals["keyof:$"] != 0 && c.arena.dataA[con] == c.nominals["keyof:$"]) ||
				(c.arena.kinds[con] == tkNominal && c.nominals["keyof"] != 0 && c.arena.dataA[con] == c.nominals["keyof"] && c.arena.masks[con] != uint64(invalidIRID)) {
				if el, pf, ok := c.arena.lookupProp(obj, keyIndexDollar, 32); ok {
					return el, pf, true
				}
			}
		}
	}
	if int(idx) < len(c.arena.kinds) && c.arena.kinds[idx] == tkLiteral && c.arena.masks[idx] == irMaskString {
		if el, pf, ok := c.arena.lookupProp(obj, c.arena.dataA[idx], 32); ok {
			return el, pf, true
		}
		if name, okN := c.keyNames[c.arena.dataA[idx]]; okN && strings.HasPrefix(name, "$") {
			if el, pf, ok := c.arena.lookupProp(obj, keyIndexDollar, 32); ok {
				return el, pf, true
			}
		}
	}
	effObj := obj
	for d := 0; d < 4 && int(effObj) < len(c.arena.kinds) && (c.arena.kinds[effObj] == tkNominal || c.arena.kinds[effObj] == tkTypeParam) && c.arena.dataB[effObj] != invalidIRID; d++ {
		effObj = c.arena.dataB[effObj]
	}
	if int(effObj) < len(c.arena.kinds) && c.arena.kinds[effObj] == tkRecord &&
		int(idx) < len(c.arena.kinds) && c.arena.kinds[idx] == tkNominal && c.nominals["keyof:$"] != 0 && c.arena.dataA[idx] == c.nominals["keyof:$"] {
		if el, pf, ok := c.arena.lookupProp(effObj, keyIndexDollar, 32); ok {
			return el, pf, true
		}
	}
	return c.arena.checkIndex(obj, idx, 32)
}

func (f *irFuncCtx) resolvePrivateRecv(recv uint32) uint32 {
	if f.thisTID == invalidIRID || int(recv) >= len(f.c.arena.kinds) || int(f.thisTID) >= len(f.c.arena.kinds) {
		return recv
	}
	if recv == f.thisTID {
		return recv
	}
	base := recv
	if f.c.arena.kinds[base] == tkTypeParam && f.c.arena.dataB[base] != invalidIRID && int(f.c.arena.dataB[base]) < len(f.c.arena.kinds) {
		base = f.c.arena.dataB[base]
	}
	if f.c.arena.kinds[f.thisTID] == tkNominal && f.c.arena.kinds[base] == tkNominal &&
		f.c.arena.dataA[f.thisTID] == f.c.arena.dataA[base] {
		return f.thisTID
	}
	return recv
}

// A closed props shape avoids approximating overload selection, managed
// attributes or index signatures. Unknown shapes go to the compiler.
func (f *jsxScope) jsxProps(tag *ast.Node) (*ast.Node, string) {
	if !ast.IsIdentifier(tag) || tag.Text() == "" {
		return nil, ""
	}
	name := tag.Text()
	if name[0] >= 'a' && name[0] <= 'z' || strings.Contains(name, "-") {
		if f.intrinsic != nil {
			for _, m := range f.intrinsic.Members() {
				if m.Kind != ast.KindPropertySignature || !(ast.IsIdentifier(m.Name()) || ast.IsStringLiteral(m.Name())) {
					return nil, ""
				}
				if m.Name().Text() == name && m.QuestionToken() == nil {
					if f.c.jsxExtra[name] != nil {
						return nil, ""
					}
					return m.Type(), ""
				}
			}
		}
		if m := f.c.jsxExtra[name]; m != nil {
			return m.Type(), ""
		}
		return nil, ""
	}
	if f.value == nil || name[0] < 'A' || name[0] > 'Z' {
		return nil, ""
	}
	sym := f.value(name)
	if sym == nil || len(sym.Declarations) != 1 {
		return nil, ""
	}
	d := sym.Declarations[0]
	param := ""
	switch d.Kind {
	case ast.KindFunctionDeclaration:
		if d.Type() == nil || f.checker.GetTypeFromTypeNode(d.Type()) != f.element {
			return nil, ""
		}
		if tps := d.TypeParameters(); len(tps) != 0 {
			if len(tps) != 1 || tps[0].AsTypeParameterDeclaration().Constraint != nil || tps[0].AsTypeParameterDeclaration().DefaultType != nil {
				return nil, ""
			}
			param = tps[0].Name().Text()
		}
	case ast.KindClassDeclaration:
		if hasModifier(d, ast.KindAbstractKeyword) || len(d.TypeParameters()) != 0 || d.AsClassDeclaration().HeritageClauses != nil || len(d.Members()) != 1 || d.Members()[0].Kind != ast.KindConstructor || len(d.Members()[0].ModifierNodes()) != 0 {
			return nil, ""
		}
		d = d.Members()[0]
	default:
		return nil, ""
	}
	if len(d.Parameters()) != 1 || d.Parameters()[0].AsParameterDeclaration().DotDotDotToken != nil || !ast.IsIdentifier(d.Parameters()[0].Name()) || d.Parameters()[0].Name().Text() == "this" {
		return nil, ""
	}
	return d.Parameters()[0].Type(), param
}

func (f *jsxScope) lowerJSX(e *ast.Node, depth int) (uint32, bool) {
	if e == nil || depth > 24 {
		return 0, false
	}
	var tag, attrs *ast.Node
	var children []*ast.Node
	switch e.Kind {
	case ast.KindParenthesizedExpression:
		return f.lowerJSX(e.AsParenthesizedExpression().Expression, depth+1)
	case ast.KindJsxElement:
		x := e.AsJsxElement()
		open := x.OpeningElement.AsJsxOpeningElement()
		if open.TypeArguments != nil {
			return 0, false
		}
		tag, attrs, children = open.TagName, open.Attributes, x.Children.Nodes
	case ast.KindJsxSelfClosingElement:
		x := e.AsJsxSelfClosingElement()
		if x.TypeArguments != nil {
			return 0, false
		}
		tag, attrs = x.TagName, x.Attributes
	case ast.KindJsxFragment:
		if !f.fragment {
			return 0, false
		}
		for _, child := range e.AsJsxFragment().Children.Nodes {
			if _, ok := f.jsxValue(child, depth+1); !ok {
				return 0, false
			}
		}
		return f.c.tObject, true
	default:
		return 0, false
	}
	props, generic := f.jsxProps(tag)
	if props == nil || props.Kind != ast.KindTypeLiteral || attrs.Kind != ast.KindJsxAttributes {
		return 0, false
	}
	values := map[string]uint32{}
	put := func(name, init *ast.Node) bool {
		if !ast.IsIdentifier(name) {
			return false
		}
		key := name.Text()
		if _, dup := values[key]; dup || key == "__proto__" {
			return false
		}
		if init == nil {
			values[key] = f.c.tBoolean
			return true
		}
		t, ok := f.jsxValue(init, depth+1)
		values[key] = t
		return ok
	}
	for _, a := range attrs.AsJsxAttributes().Properties.Nodes {
		switch a.Kind {
		case ast.KindJsxAttribute:
			if !put(a.Name(), a.AsJsxAttribute().Initializer) {
				return 0, false
			}
		case ast.KindJsxSpreadAttribute:
			obj := a.AsJsxSpreadAttribute().Expression
			if !ast.IsObjectLiteralExpression(obj) {
				return 0, false
			}
			for _, p := range obj.Properties() {
				if !ast.IsPropertyAssignment(p) || !put(p.Name(), p.Initializer()) {
					return 0, false
				}
			}
		default:
			return 0, false
		}
	}
	for _, child := range children {
		if child.Kind == ast.KindJsxText && child.AsJsxText().ContainsOnlyTriviaWhiteSpaces {
			continue
		}
		if child.Kind == ast.KindJsxExpression && child.AsJsxExpression().Expression == nil {
			continue
		}
		if _, dup := values["children"]; dup || !f.children {
			return 0, false
		}
		t, ok := f.jsxValue(child, depth+1)
		if !ok {
			return 0, false
		}
		values["children"] = t
	}
	var inferred uint32
	for _, m := range props.Members() {
		if m.Kind != ast.KindPropertySignature || !ast.IsIdentifier(m.Name()) || m.Type() == nil {
			return 0, false
		}
		key := m.Name().Text()
		actual, present := values[key]
		if !present {
			if m.QuestionToken() == nil {
				return 0, false
			}
			continue
		}
		delete(values, key)
		var expected uint32
		switch m.Type().Kind {
		case ast.KindStringKeyword:
			expected = f.c.tString
		case ast.KindNumberKeyword:
			expected = f.c.tNumber
		case ast.KindBooleanKeyword:
			expected = f.c.tBoolean
		case ast.KindTypeReference:
			ref := m.Type().AsTypeReferenceNode()
			if generic != "" && ast.IsIdentifier(ref.TypeName) && ref.TypeName.Text() == generic && ref.TypeArguments == nil {
				if inferred == 0 {
					inferred = actual
				}
				expected = inferred
			} else if f.checker != nil && f.checker.GetTypeFromTypeNode(m.Type()) == f.element {
				expected = f.c.tObject
			} else {
				return 0, false
			}
		default:
			return 0, false
		}
		if actual != expected {
			return 0, false
		}
	}
	if len(values) != 0 {
		return 0, false
	}
	return f.c.tObject, true
}

func (f *jsxScope) jsxValue(e *ast.Node, depth int) (uint32, bool) {
	if e == nil || depth > 24 {
		return 0, false
	}
	switch e.Kind {
	case ast.KindJsxExpression:
		x := e.AsJsxExpression()
		if x.DotDotDotToken != nil {
			return 0, false
		}
		return f.jsxValue(x.Expression, depth+1)
	case ast.KindJsxText, ast.KindStringLiteral:
		return f.c.tString, true
	case ast.KindTrueKeyword, ast.KindFalseKeyword:
		return f.c.tBoolean, true
	case ast.KindNumericLiteral:
		return f.c.tNumber, true
	default:
		return f.lowerJSX(e, depth+1)
	}
}

// keyofとタグの解決で同じ表を使い、参照されないタグの属性型の展開を避ける。
type jsxTagIndex struct {
	members map[string]*ast.Node
	keys    uint32
}

func (c *irModuleChecker) jsxTagIndex(file *ast.SourceFile, decl *ast.Node) *jsxTagIndex {
	if decl == nil || c.jsxAlias == nil {
		return nil
	}
	if cached := c.jsxTags[decl]; cached != nil {
		return cached
	}
	members := map[string]*ast.Node{}
	var keys []uint32
	add := func(m *ast.Node) bool {
		if m.Kind != ast.KindPropertySignature || m.Type() == nil || m.QuestionToken() != nil || (!ast.IsIdentifier(m.Name()) && !ast.IsStringLiteral(m.Name())) {
			return false
		}
		name := m.Name().Text()
		if members[name] != nil {
			return false
		}
		members[name] = m
		keys = append(keys, c.addStringLiteral(name))
		return true
	}
	var visit func(*ast.Node, int) bool
	visit = func(d *ast.Node, depth int) bool {
		if depth > 12 || d == nil || !ast.IsInterfaceDeclaration(d) || len(d.TypeParameters()) != 0 {
			return false
		}
		for _, m := range d.Members() {
			if !add(m) {
				return false
			}
		}
		for _, base := range ast.GetExtendsHeritageClauseElements(d) {
			name := ast.GetHeritageClauseElementName(base)
			if name == nil || !ast.IsIdentifier(name) || len(base.TypeArguments()) != 0 {
				return false
			}
			parent, _ := c.jsxAliasMember(file, c.jsxAlias, name.Text())
			if !visit(parent, depth+1) {
				return false
			}
		}
		return true
	}
	if !visit(decl, 0) {
		return nil
	}
	if decl.Name().Text() == "IntrinsicElements" {
		for _, m := range c.jsxExtra {
			if !add(m) {
				return nil
			}
		}
	}
	if c.jsxTags == nil {
		c.jsxTags = map[*ast.Node]*jsxTagIndex{}
	}
	table := &jsxTagIndex{members, c.addUnion(keys...)}
	c.jsxTags[decl] = table
	return table
}

func (c *irModuleChecker) jsxIndexForType(file *ast.SourceFile, n *ast.Node) *jsxTagIndex {
	if c.jsxAlias == nil || file != c.importFile[c.program.Options().JsxFactory] || n.Kind != ast.KindTypeReference || len(n.TypeArguments()) != 0 {
		return nil
	}
	ref := n.AsTypeReferenceNode().TypeName
	if !ast.IsQualifiedName(ref) {
		return nil
	}
	q := ref.AsQualifiedName()
	ns := c.jsxAlias.AsImportEqualsDeclaration().ModuleReference
	if !ast.IsIdentifier(ns) || !ast.IsIdentifier(q.Left) || q.Left.Text() != ns.Text() || q.Right.Text() != "IntrinsicElements" && q.Right.Text() != "IntrinsicSVGElements" {
		return nil
	}
	d, _ := c.jsxAliasMember(file, c.jsxAlias, q.Right.Text())
	return c.jsxTagIndex(file, d)
}

// 省略された任意属性の型は展開しない。必須属性は継承元も含めて照合する。
func (c *irModuleChecker) jsxInterfaceProps(d *ast.Node, args []uint32, values map[string]*ast.Node, props map[string]uint32, depth int) bool {
	if depth > 32 || d == nil || !ast.IsInterfaceDeclaration(d) || len(args) > len(d.TypeParameters()) {
		return false
	}
	file := ast.GetSourceFileOfNode(d)
	prev := c.typeParamEnv
	defer func() { c.typeParamEnv = prev }()
	c.typeParamEnv = map[string]uint32{}
	for i, tp := range d.TypeParameters() {
		var t uint32
		if i < len(args) {
			t = args[i]
		} else {
			var ok bool
			t, ok = c.lowerTypeNode(file, tp.AsTypeParameterDeclaration().DefaultType, depth+1)
			if !ok {
				return false
			}
		}
		c.typeParamEnv[tp.Name().Text()] = t
	}
	for _, m := range d.Members() {
		if m.Kind != ast.KindPropertySignature || (!ast.IsIdentifier(m.Name()) && !ast.IsStringLiteral(m.Name())) {
			return false
		}
		key := m.Name().Text()
		if _, present := values[key]; !present {
			if m.QuestionToken() == nil {
				return false
			}
			continue
		}
		if _, dup := props[key]; dup {
			if !file.IsDeclarationFile || depth == 0 {
				return false
			}
			continue
		}
		t, ok := c.lowerTypeNode(file, m.Type(), depth+1)
		if !ok {
			return false
		}
		props[key] = t
	}
	for _, base := range ast.GetExtendsHeritageClauseElements(d) {
		n := ast.GetHeritageClauseElementName(base)
		if n == nil || !ast.IsIdentifier(n) {
			return false
		}
		bd, _ := c.resolveExportDecl(file, n.Text(), 0)
		if bd == nil {
			sym := file.Locals[n.Text()]
			if sym == nil || len(sym.Declarations) != 1 {
				return false
			}
			bd = sym.Declarations[0]
			if ast.IsImportSpecifier(bd) {
				imp := bd.Parent.Parent.Parent.AsImportDeclaration()
				target := c.localTarget(file, imp.ModuleSpecifier)
				if target == nil {
					return false
				}
				bd, _ = c.resolveExportDecl(target, originalName(bd), 0)
			}
		}
		var types []uint32
		for _, a := range base.TypeArguments() {
			t, ok := c.lowerTypeNode(file, a, depth+1)
			if !ok {
				return false
			}
			types = append(types, t)
		}
		if !c.jsxInterfaceProps(bd, types, values, props, depth+1) {
			return false
		}
	}
	return true
}

func (f *irFuncCtx) lowerAliasedJSX(e *ast.Node, file *ast.SourceFile, alias *ast.Node, depth int) (uint32, bool) {
	c := f.c
	var tag, attrs *ast.Node
	var children []*ast.Node
	if e.Kind == ast.KindJsxFragment {
		name := c.program.Options().JsxFragmentFactory
		if name == "" || c.imported[name] == nil || c.importTypeOnly[name] || f.vars[name] != nil {
			return 0, false
		}
		tag = c.imported[name].Name()
		children = e.AsJsxFragment().Children.Nodes
	} else if ast.IsJsxElement(e) {
		x := e.AsJsxElement()
		o := x.OpeningElement.AsJsxOpeningElement()
		if o.TypeArguments != nil {
			return 0, false
		}
		tag, attrs, children = o.TagName, o.Attributes, x.Children.Nodes
	} else {
		o := e.AsJsxSelfClosingElement()
		if o.TypeArguments != nil {
			return 0, false
		}
		tag, attrs = o.TagName, o.Attributes
	}
	if tag == nil || (!ast.IsIdentifier(tag) && !ast.IsPropertyAccessExpression(tag)) {
		return 0, false
	}
	el, ef := c.jsxAliasMember(file, alias, "Element")
	if el == nil {
		return 0, false
	}
	values := map[string]*ast.Node{}
	var order []string
	var attributes []*ast.Node
	if attrs != nil {
		attributes = attrs.AsJsxAttributes().Properties.Nodes
	}
	for _, a := range attributes {
		if a.Kind != ast.KindJsxAttribute || !ast.IsIdentifier(a.Name()) {
			return 0, false
		}
		key := a.Name().Text()
		if _, dup := values[key]; dup {
			return 0, false
		}
		init := a.AsJsxAttribute().Initializer
		if init != nil && init.Kind == ast.KindJsxExpression {
			init = init.AsJsxExpression().Expression
			if init == nil {
				return 0, false
			}
		}
		order = append(order, key)
		values[key] = init
	}
	var parts []*ast.Node
	for _, ch := range children {
		if ch.Kind == ast.KindJsxText && ch.AsJsxText().ContainsOnlyTriviaWhiteSpaces {
			continue
		}
		if ch.Kind == ast.KindJsxExpression {
			je := ch.AsJsxExpression()
			if je.DotDotDotToken != nil {
				return 0, false
			}
			ch = je.Expression
			if ch == nil {
				continue
			}
		}
		if _, dup := values["children"]; dup {
			return 0, false
		}
		parts = append(parts, ch)
	}
	if len(parts) > 0 {
		order = append(order, "children")
		values["children"] = parts[0]
	}
	props := map[string]uint32{}
	var target uint32 = invalidIRID
	if ast.IsIdentifier(tag) && tag.Text() != "" && tag.Text()[0] >= 'a' && tag.Text()[0] <= 'z' {
		intrinsic, _ := c.jsxAliasMember(file, alias, "IntrinsicElements")
		table := c.jsxTagIndex(file, intrinsic)
		if table == nil {
			return 0, false
		}
		member := table.members[tag.Text()]
		if member == nil {
			return 0, false
		}
		var ok bool
		mf := ast.GetSourceFileOfNode(member)
		if member.Type().Kind == ast.KindTypeReference && ast.IsQualifiedName(member.Type().AsTypeReferenceNode().TypeName) {
			q := member.Type().AsTypeReferenceNode().TypeName.AsQualifiedName()
			if !ast.IsIdentifier(q.Left) {
				return 0, false
			}
			ns := c.resolveNamespace(mf, q.Left.Text())
			if ns == nil {
				return 0, false
			}
			d, _ := c.resolveExportDecl(ns, q.Right.Text(), 0)
			var args []uint32
			for _, a := range member.Type().TypeArguments() {
				t, ok := c.lowerTypeNode(mf, a, depth+1)
				if !ok {
					return 0, false
				}
				args = append(args, t)
			}
			if d != nil && ast.IsTypeAliasDeclaration(d) {
				target, ok = c.jsxIntersectionProps(d, args, values, props)
				if !ok {
					return 0, false
				}
			} else if !c.jsxInterfaceProps(d, args, values, props, 0) {
				return 0, false
			}
		} else {
			target, ok = c.lowerTypeNode(mf, member.Type(), depth+1)
			if !ok {
				return 0, false
			}
		}
	} else {
		var ok bool
		target, ok = f.jsxComponentProps(file, alias, tag, depth+1)
		if !ok {
			irTrace(c.file, "JSX component failed %s", tag.Kind)
			return 0, false
		}
	}
	var keys []string
	var types []uint32
	var variantKeys []string
	if target != invalidIRID {
		if target == c.tAny || target == c.tUnknown {
			return 0, false
		}
		for _, k := range order {
			if _, known := props[k]; known {
				continue
			}
			variantKeys = append(variantKeys, k)
			pt, ok := c.jsxPropHint(target, k, 0)
			if !ok {
				irTrace(c.file, "JSX unknown %s", k)
				return 0, false
			}
			props[k] = pt
		}
	}
	mismatch := false
	for _, k := range order {
		v := values[k]
		hint, ok := props[k]
		if !ok {
			return 0, false
		}
		actual := c.addBoolLiteral(true)
		if k == "children" && len(parts) > 1 {
			var elems []uint32
			for _, ch := range parts {
				t := c.tString
				if ch.Kind != ast.KindJsxText {
					t, ok = f.lowerExpr(ch, depth+1)
					if !ok {
						return 0, false
					}
				}
				elems = append(elems, t)
			}
			actual = c.arena.addNode(tkArray, 0, 0, c.addUnion(elems...), 0)
		} else if v != nil {
			if v.Kind == ast.KindJsxText {
				actual = c.tString
			} else {
				actual, ok = f.lowerExprWithHint(v, hint, depth+1)
				if !ok {
					return 0, false
				}
			}
		}
		if !c.arena.isSubtype(actual, hint, 32) {
			mismatch = true
		}
		keys = append(keys, k)
		types = append(types, actual)
	}
	if mismatch || target != invalidIRID && !c.jsxRecordAssignable(keys, types, target, variantKeys) {
		if !c.suppressesDiagnostic(e, true) {
			irTrace(c.file, "JSX mismatch %d", e.Pos())
			return 0, false
		}
	}
	c.importUsed[c.program.Options().JsxFactory] = true
	return c.lowerNamespaceMemberType(c.file, ef, el, nil, depth+1)
}

func (f *irFuncCtx) jsxComponentProps(file *ast.SourceFile, alias, tag *ast.Node, depth int) (uint32, bool) {
	c := f.c
	decl, df := c.jsxAliasMember(file, alias, "ElementClass")
	if decl == nil {
		return 0, false
	}
	expected, ok := c.lowerNamespaceMemberType(c.file, df, decl, nil, depth+1)
	if !ok {
		return 0, false
	}
	if ast.IsIdentifier(tag) && c.classInfos[tag.Text()] != nil {
		info := c.classInfos[tag.Text()]
		if f.vars[tag.Text()] != nil || hasModifier(info.clsNode, ast.KindAbstractKeyword) || !c.arena.isSubtype(info.nomTID, expected, 32) {
			return 0, false
		}
		props, ok := c.lookupProp(info.nomTID, "props")
		if !ok {
			return 0, false
		}
		if !info.staticMembers["defaultProps"] {
			return props, true
		}
		managed, mf := c.jsxAliasMember(file, alias, "LibraryManagedAttributes")
		if managed == nil || !ast.IsTypeAliasDeclaration(managed) || len(managed.TypeParameters()) != 2 {
			return 0, false
		}
		for _, m := range info.clsNode.Members() {
			if m.Kind == ast.KindPropertyDeclaration && hasModifier(m, ast.KindStaticKeyword) && ast.IsIdentifier(m.Name()) && m.Name().Text() == "defaultProps" && m.Initializer() != nil && m.Initializer().Kind == ast.KindObjectLiteralExpression {
				defaults, ok := f.lowerExpr(m.Initializer(), depth+1)
				if !ok {
					return 0, false
				}
				props, ok = c.jsxVariants(props, 0)
				if !ok {
					return 0, false
				}
				prev := c.typeParamEnv
				defer func() { c.typeParamEnv = prev }()
				c.typeParamEnv = map[string]uint32{managed.TypeParameters()[0].Name().Text(): c.addRecord([]string{"defaultProps"}, []uint32{defaults}, []uint8{0}), managed.TypeParameters()[1].Name().Text(): props}
				if managed.Type().Kind != ast.KindConditionalType {
					return 0, false
				}
				cond := managed.Type().AsConditionalTypeNode()
				if cond.CheckType.Kind != ast.KindTypeReference || !ast.IsIdentifier(cond.CheckType.AsTypeReferenceNode().TypeName) || cond.CheckType.AsTypeReferenceNode().TypeName.Text() != managed.TypeParameters()[0].Name().Text() || cond.ExtendsType.Kind != ast.KindTypeLiteral || len(cond.ExtendsType.Members()) != 1 {
					return 0, false
				}
				prop := cond.ExtendsType.Members()[0]
				if prop.Kind != ast.KindPropertySignature || !ast.IsIdentifier(prop.Name()) || prop.Name().Text() != "defaultProps" || prop.Type() == nil || prop.Type().Kind != ast.KindInferType {
					return 0, false
				}
				c.typeParamEnv[prop.Type().AsInferTypeNode().TypeParameter.Name().Text()] = defaults
				return c.lowerTypeNode(mf, cond.TrueType, depth+1)
			}
		}
		return 0, false
	}
	t, ok := f.lowerExpr(tag, depth+1)
	if !ok || t == c.tAny || !c.arena.isSubtype(t, expected, 32) {
		return 0, false
	}
	params, _, ok := c.extractContextualFnHint(t, 1)
	if !ok || len(params) == 0 {
		return 0, false
	}
	return params[0], true
}

// Omit<Base<T>, K> & Variantでは、基底のK以外の属性を検査し、共用体全体との代入互換性を後で確認する。
func (c *irModuleChecker) jsxIntersectionProps(d *ast.Node, args []uint32, values map[string]*ast.Node, props map[string]uint32) (uint32, bool) {
	if d.Type().Kind != ast.KindIntersectionType || len(d.TypeParameters()) != 1 || len(args) != 1 {
		return 0, false
	}
	parts := d.Type().AsIntersectionTypeNode().Types.Nodes
	if len(parts) != 2 || parts[0].Kind != ast.KindTypeReference {
		return 0, false
	}
	omit := parts[0].AsTypeReferenceNode().TypeName
	ta := parts[0].TypeArguments()
	if !ast.IsIdentifier(omit) || omit.Text() != "Omit" || len(ta) != 2 || ta[0].Kind != ast.KindTypeReference {
		return 0, false
	}
	keys, ok := collectStringLiteralKeys(ta[1])
	if !ok {
		return 0, false
	}
	ref := ta[0].AsTypeReferenceNode().TypeName
	params := ta[0].TypeArguments()
	if !ast.IsIdentifier(ref) || len(params) != 1 || params[0].Kind != ast.KindTypeReference || !ast.IsIdentifier(params[0].AsTypeReferenceNode().TypeName) || params[0].AsTypeReferenceNode().TypeName.Text() != d.TypeParameters()[0].Name().Text() {
		return 0, false
	}
	file := ast.GetSourceFileOfNode(d)
	if file.Locals["Omit"] != nil {
		return 0, false
	}
	base, _ := c.resolveExportDecl(file, ref.Text(), 0)
	filtered := map[string]*ast.Node{}
	for k, v := range values {
		if !keys[k] {
			filtered[k] = v
		}
	}
	if !c.jsxInterfaceProps(base, args, filtered, props, 0) {
		return 0, false
	}
	prev := c.typeParamEnv
	defer func() { c.typeParamEnv = prev }()
	c.typeParamEnv = map[string]uint32{d.TypeParameters()[0].Name().Text(): args[0]}
	return c.lowerTypeNode(file, parts[1], 0)
}

func (c *irModuleChecker) jsxPropHint(t uint32, key string, depth int) (uint32, bool) {
	if depth > 16 || int(t) >= len(c.arena.kinds) {
		return 0, false
	}
	if pt, ok := c.lookupProp(t, key); ok {
		return pt, true
	}
	switch c.arena.kinds[t] {
	case tkNominal:
		return c.jsxPropHint(c.arena.dataB[t], key, depth+1)
	case tkUnion, tkIntersection:
		var types []uint32
		for i := uint32(0); i < c.arena.dataB[t]; i++ {
			if pt, ok := c.jsxPropHint(c.arena.elems[c.arena.dataA[t]+i], key, depth+1); ok {
				types = append(types, pt)
			}
		}
		if len(types) > 0 {
			return c.addUnion(types...), true
		}
	}
	return 0, false
}

// 判別属性自体が共用体なら、各候補を残りの属性と組み合わせて検査する。
func (c *irModuleChecker) jsxRecordAssignable(keys []string, types []uint32, target uint32, variantKeys []string) bool {
	matches := func() bool {
		record := c.addRecord(keys, types, make([]uint8, len(keys)))
		if c.arena.kinds[target] != tkUnion {
			return c.arena.isSubtype(record, target, 32)
		}
		for i := uint32(0); i < c.arena.dataB[target]; i++ {
			variant := c.arena.elems[c.arena.dataA[target]+i]
			if !c.arena.isSubtype(record, variant, 32) {
				continue
			}
			valid := true
			for _, k := range variantKeys {
				if _, ok := c.lookupProp(variant, k); !ok {
					valid = false
					break
				}
			}
			if valid {
				return true
			}
		}
		return false
	}
	if matches() {
		return true
	}
	for i := 0; i < len(types); i++ {
		t := types[i]
		if c.arena.kinds[t] != tkUnion || c.arena.dataB[t] > 16 {
			continue
		}
		for j := uint32(0); j < c.arena.dataB[t]; j++ {
			item := c.arena.elems[c.arena.dataA[t]+j]
			if c.arena.kinds[item] != tkLiteral {
				return false
			}
			types[i] = item
			ok := matches()
			types[i] = t
			if !ok {
				return false
			}
		}
		return true
	}
	return false
}

// 共通の属性を各候補に分配してからkeyofとPickを評価する。
func (c *irModuleChecker) jsxVariants(t uint32, depth int) (uint32, bool) {
	if depth > 12 {
		return 0, false
	}
	switch c.arena.kinds[t] {
	case tkRecord, tkUnion:
		return t, true
	case tkIntersection:
		rows := []uint32{c.addRecord(nil, nil, nil)}
		for i := uint32(0); i < c.arena.dataB[t]; i++ {
			part, ok := c.jsxVariants(c.arena.elems[c.arena.dataA[t]+i], depth+1)
			if !ok {
				return 0, false
			}
			variants := []uint32{part}
			if c.arena.kinds[part] == tkUnion {
				st := c.arena.dataA[part]
				variants = c.arena.elems[st : st+c.arena.dataB[part]]
			}
			if len(rows)*len(variants) > 32 {
				return 0, false
			}
			var next []uint32
			for _, r := range rows {
				for _, v := range variants {
					merged := c.mergeRecordIntersection(c.addIntersection(r, v))
					if c.arena.kinds[merged] != tkRecord {
						return 0, false
					}
					next = append(next, merged)
				}
			}
			rows = next
		}
		return c.addUnion(rows...), true
	}
	return 0, false
}

// 先頭の宣言が非ジェネリックでも、同じ名前の後続のオーバーロードを調べる。
func (c *irModuleChecker) jsxOverloads(name string, decl *ast.Node) bool {
	if c.jsxAlias == nil || decl.Name() == nil || c.importTypeOnly[name] {
		return false
	}
	file := c.importFile[name]
	if file == nil || file != c.importFile[c.program.Options().JsxFactory] {
		return false
	}
	sym := file.Locals[decl.Name().Text()]
	return sym != nil && len(sym.Declarations) > 1
}

func (f *irFuncCtx) ambientClass(e *ast.Node) (*ast.Node, *ast.SourceFile) {
	if !ast.IsIdentifier(e) || f.vars[e.Text()] != nil || f.c.file.Locals[e.Text()] != nil {
		return nil, nil
	}
	return f.c.resolveAmbientDecl("class:" + e.Text())
}

// オーバーロードごとに型引数の個数と制約を確認し、具体化したシグネチャで検査する。
func (f *irFuncCtx) checkExplicitSignature(calleeT uint32, explicitTypeArgs, args []uint32) (uint32, bool) {
	if f.c.arena.kinds[calleeT] == tkUnion {
		start, count := f.c.arena.dataA[calleeT], f.c.arena.dataB[calleeT]
		var results []uint32
		for _, member := range f.c.arena.elems[start : start+count] {
			ret, ok := f.checkExplicitSignature(member, explicitTypeArgs, args)
			if !ok {
				return 0, false
			}
			results = append(results, ret)
		}
		if len(results) == 0 {
			return 0, false
		}
		return f.c.addUnion(results...), true
	}
	if f.c.arena.kinds[calleeT] == tkIntersection {
		start, count := f.c.arena.dataA[calleeT], f.c.arena.dataB[calleeT]
		for _, m := range f.c.arena.elems[start : start+count] {
			if ret, ok := f.checkExplicitSignature(m, explicitTypeArgs, args); ok {
				return ret, true
			}
		}
		return 0, false
	}
	tps := f.c.fnTypeParams[calleeT]
	if len(tps) != len(explicitTypeArgs) || f.c.arena.kinds[calleeT] != tkFunction {
		return 0, false
	}
	subst := map[uint32]uint32{}
	for i, tp := range tps {
		con := f.c.arena.dataB[tp]
		if con != invalidIRID && !f.c.arena.isSubtype(explicitTypeArgs[i], f.c.substType(con, subst, 0), 32) {
			return 0, false
		}
		subst[tp] = explicitTypeArgs[i]
	}
	fn := f.c.substType(calleeT, subst, 0)
	return f.c.arena.checkCall(fn, args, 32)
}

// 再帰参照で省略された戻り値を、呼び出しの検査後に各インターフェースの型引数で具体化する。
func (c *irModuleChecker) explicitMethodResult(receiver uint32, name string, args []uint32, argument ast.Kind) (uint32, bool) {
	a := &c.arena
	array := argument == ast.KindArrayLiteralExpression
	if a.kinds[receiver] == tkUnion {
		var results []uint32
		for _, t := range a.elems[a.dataA[receiver] : a.dataA[receiver]+a.dataB[receiver]] {
			r, ok := c.explicitMethodResult(t, name, args, argument)
			if !ok {
				return 0, false
			}
			results = append(results, r)
		}
		return c.addUnion(results...), len(results) > 0
	}
	t := receiver
	if a.kinds[t] == tkNominal {
		t = a.dataB[t]
	}
	inst := c.interfaceInstanceAt(t)
	if inst.decl == nil || inst.decl.Name() == nil || len(inst.args) != len(inst.decl.TypeParameters()) {
		return 0, false
	}
	var method *ast.Node
	for _, m := range inst.decl.Members() {
		if m.Kind == ast.KindMethodSignature && ast.IsIdentifier(m.Name()) && m.Name().Text() == name {
			if argument == ast.KindStringLiteral {
				if len(m.Parameters()) > 1 && m.Parameters()[1].AsParameterDeclaration().QuestionToken == nil && m.Parameters()[1].AsParameterDeclaration().DotDotDotToken == nil {
					continue
				}
				if len(m.Parameters()) == 0 || len(m.Parameters()) > 2 || len(m.TypeParameters()) != 1 {
					return 0, false
				}
				p := m.Parameters()[0].Type()
				if !isBareTypeParameter(p, m.TypeParameters()[0].Name().Text()) {
					if p != nil && p.Kind == ast.KindTypeReference && ast.IsIdentifier(p.AsTypeReferenceNode().TypeName) && p.AsTypeReferenceNode().TypeName.Text() == "ReadonlyArray" && ast.GetSourceFileOfNode(m).Locals["ReadonlyArray"] == nil {
						continue
					}
					return 0, false
				}
				con := m.TypeParameters()[0].AsTypeParameterDeclaration().Constraint
				if con == nil {
					return 0, false
				}
				prev := c.typeParamEnv
				c.typeParamEnv = map[string]uint32{}
				for i, tp := range inst.decl.TypeParameters() {
					c.typeParamEnv[tp.Name().Text()] = inst.args[i]
				}
				bound, valid := c.lowerTypeNode(ast.GetSourceFileOfNode(m), con, 0)
				c.typeParamEnv = prev
				if !valid {
					return 0, false
				}
				if !a.isSubtype(args[0], bound, 32) {
					continue
				}
				method = m
				break
			}
			if array {
				if len(m.Parameters()) != 1 || len(m.TypeParameters()) != 1 || m.TypeParameters()[0].AsTypeParameterDeclaration().Constraint == nil {
					return 0, false
				}
				p := m.Parameters()[0].Type()
				if p == nil || p.Kind != ast.KindTypeReference || !ast.IsIdentifier(p.AsTypeReferenceNode().TypeName) || p.AsTypeReferenceNode().TypeName.Text() != "ReadonlyArray" || len(p.TypeArguments()) != 1 {
					return 0, false
				}
				el := p.TypeArguments()[0]
				if el.Kind != ast.KindTypeReference || !ast.IsIdentifier(el.AsTypeReferenceNode().TypeName) || el.AsTypeReferenceNode().TypeName.Text() != m.TypeParameters()[0].Name().Text() {
					return 0, false
				}
				method = m
				break
			}
			if method != nil {
				return 0, false
			}
			method = m
		}
	}
	if method == nil || len(method.TypeParameters()) != len(args) || method.Type() == nil || method.Type().Kind != ast.KindTypeReference || !ast.IsIdentifier(method.Type().AsTypeReferenceNode().TypeName) || method.Type().AsTypeReferenceNode().TypeName.Text() != inst.decl.Name().Text() {
		return 0, false
	}
	prev := c.typeParamEnv
	defer func() { c.typeParamEnv = prev }()
	c.typeParamEnv = map[string]uint32{}
	for i, tp := range inst.decl.TypeParameters() {
		v := inst.args[i]
		if a.kinds[v] == tkIntersection && a.dataB[v] == 2 {
			x, y := a.elems[a.dataA[v]], a.elems[a.dataA[v]+1]
			if a.kinds[x] == tkRecord && a.dataB[x] == 0 && a.kinds[y] == tkRecord {
				v = y
			}
		}
		c.typeParamEnv[tp.Name().Text()] = v
	}
	for i, tp := range method.TypeParameters() {
		if con := tp.AsTypeParameterDeclaration().Constraint; array && con != nil {
			bound, ok := c.lowerTypeNode(ast.GetSourceFileOfNode(method), con, 0)
			if !ok || !c.arena.isSubtype(args[i], bound, 32) {
				return 0, false
			}
		}
		c.typeParamEnv[tp.Name().Text()] = args[i]
	}
	file := ast.GetSourceFileOfNode(method)
	result := method.Type()
	if argument == ast.KindUnknown && len(result.TypeArguments()) > 0 && ast.IsIdentifier(result.AsTypeReferenceNode().TypeName) {
		params := slices.Clone(result.TypeArguments())
		for i, p := range params {
			if id, ok := c.finiteMappedArgument(file, p); ok {
				factory := ast.NewNodeFactory(ast.NodeFactoryHooks{})
				c.typeParamEnv["#mapped"] = id
				params[i] = factory.NewTypeReferenceNode(factory.NewIdentifier("#mapped"), nil)
				return c.resolveDeclaredType(file, result.AsTypeReferenceNode().TypeName.Text(), params, 0)
			}
		}
	}
	return c.lowerTypeNode(file, result, 0)
}

// keyof Tが文字列リテラルだけなら、keyof T & stringをkeyof Tに簡約して各キーの値型を評価できる。元の構文木は変更しない。
func (c *irModuleChecker) finiteMappedArgument(file *ast.SourceFile, p *ast.Node) (uint32, bool) {
	if p.Kind != ast.KindTypeReference || len(p.TypeArguments()) == 0 || !ast.IsIdentifier(p.AsTypeReferenceNode().TypeName) {
		return 0, false
	}
	sym := file.Locals[p.AsTypeReferenceNode().TypeName.Text()]
	if sym == nil || len(sym.Declarations) != 1 {
		return 0, false
	}
	d := sym.Declarations[0]
	if !ast.IsImportSpecifier(d) || !ast.IsImportDeclaration(d.Parent.Parent.Parent) {
		return 0, false
	}
	target := c.localTarget(file, d.Parent.Parent.Parent.AsImportDeclaration().ModuleSpecifier)
	decl, sf := c.resolveExportDecl(target, originalName(d), 0)
	if decl == nil || !ast.IsTypeAliasDeclaration(decl) || len(decl.TypeParameters()) != len(p.TypeArguments()) {
		return 0, false
	}
	env := map[string]uint32{}
	for i, tp := range decl.TypeParameters() {
		if tp.AsTypeParameterDeclaration().Constraint != nil {
			return 0, false
		}
		v, ok := c.lowerTypeNode(file, p.TypeArguments()[i], 0)
		if !ok {
			return 0, false
		}
		env[tp.Name().Text()] = v
	}
	prev := c.typeParamEnv
	c.typeParamEnv = env
	defer func() { c.typeParamEnv = prev }()
	var visitor *ast.NodeVisitor
	visitor = ast.NewNodeVisitor(func(n *ast.Node) *ast.Node {
		if n.Kind == ast.KindIntersectionType && n.Parent != nil && n.Parent.Kind == ast.KindTypeParameter && n.Parent.Parent != nil && n.Parent.Parent.Kind == ast.KindMappedType {
			parts := n.AsIntersectionTypeNode().Types.Nodes
			if len(parts) == 2 && parts[0].Kind == ast.KindTypeOperator && parts[0].AsTypeOperatorNode().Operator == ast.KindKeyOfKeyword && parts[1].Kind == ast.KindStringKeyword {
				obj := parts[0].AsTypeOperatorNode().Type
				if obj.Kind != ast.KindTypeReference || !ast.IsIdentifier(obj.AsTypeReferenceNode().TypeName) || len(obj.TypeArguments()) != 0 {
					return n
				}
				v, known := env[obj.AsTypeReferenceNode().TypeName.Text()]
				if !known || c.arena.kinds[v] != tkRecord {
					return n
				}
				keys := c.evalKeyOf(v)
				if _, finite := c.extractStringLiteralKeyIDs(keys); finite && c.arena.isSubtype(keys, c.tString, 32) {
					return parts[0]
				}
			}
		}
		return n.VisitEachChild(visitor)
	}, ast.NewNodeFactory(ast.NodeFactoryHooks{}), ast.NodeVisitorHooks{})
	body := visitor.VisitNode(decl.Type())
	if body == decl.Type() {
		return 0, false
	}
	return c.lowerTypeNode(sf, body, 0)
}

func uniqueInstanceMethod(decl *ast.Node, name string) *ast.Node {
	var method *ast.Node
	for _, m := range decl.Members() {
		if m.Kind == ast.KindMethodDeclaration && !hasModifier(m, ast.KindStaticKeyword) && ast.IsIdentifier(m.Name()) && m.Name().Text() == name {
			if method != nil {
				return nil
			}
			method = m
		}
	}
	return method
}

// 外部クラスの展開が名目型で止まった場合だけ、宣言と実引数から戻り値を再計算する。
func (c *irModuleChecker) expandMethodResult(recv uint32, name string, arg, ret uint32) (uint32, bool) {
	for decl, id := range c.classDefaultCache {
		if id != recv || !ast.IsClassDeclaration(decl) {
			continue
		}
		method := uniqueInstanceMethod(decl, name)
		if method == nil || len(method.TypeParameters()) != 1 || len(method.Parameters()) != 1 || method.Type() == nil || method.Type().Kind != ast.KindTypeReference {
			return 0, false
		}
		tp := method.TypeParameters()[0]
		p := method.Parameters()[0].Type()
		if p == nil || p.Kind != ast.KindTypeReference || !ast.IsIdentifier(p.AsTypeReferenceNode().TypeName) || p.AsTypeReferenceNode().TypeName.Text() != tp.Name().Text() {
			return 0, false
		}
		prev := c.typeParamEnv
		defer func() { c.typeParamEnv = prev }()
		c.typeParamEnv = map[string]uint32{tp.Name().Text(): arg}
		sf := ast.GetSourceFileOfNode(method)
		if con := tp.AsTypeParameterDeclaration().Constraint; con != nil {
			bound, ok := c.lowerTypeNode(sf, con, 0)
			if !ok || !c.arena.isSubtype(arg, bound, 32) {
				return 0, false
			}
		}
		r, ok := c.lowerTypeNode(sf, method.Type(), 0)
		return r, ok && c.arena.kinds[r] == tkNominal && c.arena.dataA[r] == c.arena.dataA[ret]
	}
	return 0, false
}

// コールバックの引数が名目型に省略されていた場合は、受信側の型引数で宣言を再評価する。
func (c *irModuleChecker) expandedCallbackParam(receiver uint32, name string, t uint32) (uint32, bool) {
	a := &c.arena
	inst := c.importedClassInstances[receiver]
	if inst.decl == nil || len(inst.args) != len(inst.decl.TypeParameters()) || a.kinds[t] != tkFunction || a.dataB[t] != 1 {
		return 0, false
	}
	param := a.elems[a.dataA[t]]
	if a.kinds[param] != tkFunction || a.dataB[param] != 1 {
		return 0, false
	}
	v := a.elems[a.dataA[param]]
	if a.kinds[v] != tkNominal || a.dataB[v] != c.tObject {
		return 0, false
	}
	method := uniqueInstanceMethod(inst.decl, name)
	if method == nil || len(method.Parameters()) != 1 {
		return 0, false
	}
	cb := method.Parameters()[0].Type()
	if cb == nil || cb.Kind != ast.KindFunctionType || len(cb.Parameters()) != 1 {
		return 0, false
	}
	prev := c.typeParamEnv
	defer func() { c.typeParamEnv = prev }()
	c.typeParamEnv = map[string]uint32{}
	for i, tp := range inst.decl.TypeParameters() {
		c.typeParamEnv[tp.Name().Text()] = inst.args[i]
	}
	r, ok := c.lowerTypeNode(ast.GetSourceFileOfNode(method), cb.Parameters()[0].Type(), 0)
	if !ok || a.kinds[r] != tkNominal || a.dataA[r] != a.dataA[v] || c.importedClassInstances[r].decl == nil {
		return 0, false
	}
	return c.substType(t, map[uint32]uint32{v: r}, 0), true
}

// 引数のないファクトリでは、ゲッターの宣言から推論候補を取り出す。制約と戻り値は通常の呼び出しと同様に検査する。
func (f *irFuncCtx) inferGetterResult(ce *ast.CallExpression, fn *ast.Node, inferred map[string]uint32) {
	st := ce.AsNode().Parent
	if st == nil || st.Kind != ast.KindReturnStatement || st.Parent == nil || st.Parent.Parent == nil || st.Parent.Parent.Kind != ast.KindGetAccessor {
		return
	}
	target, pat := st.Parent.Parent.Type(), fn.Type()
	if target == nil || pat == nil || target.Kind != ast.KindTypeReference || pat.Kind != ast.KindTypeReference || len(target.TypeArguments()) != len(pat.TypeArguments()) {
		return
	}
	left, right := target.AsTypeReferenceNode().TypeName, pat.AsTypeReferenceNode().TypeName
	if !ast.IsIdentifier(left) || !ast.IsIdentifier(right) || left.Text() != right.Text() {
		return
	}
	for i, t := range pat.TypeArguments() {
		if t.Kind != ast.KindTypeReference || !ast.IsIdentifier(t.AsTypeReferenceNode().TypeName) || len(t.TypeArguments()) != 0 {
			continue
		}
		name := t.AsTypeReferenceNode().TypeName.Text()
		if !slices.ContainsFunc(fn.TypeParameters(), func(tp *ast.Node) bool { return tp.Name().Text() == name }) {
			continue
		}
		if x, ok := f.c.lowerTypeNode(f.c.file, target.TypeArguments()[i], 0); ok {
			inferred[name] = x
		}
	}
}

// 引数の個数だけで候補が一意になり、戻り値が先頭の型変数だけに依存する場合に再評価する。
func (c *irModuleChecker) literalOverloadResult(fn uint32, args []uint32, lit uint32) (uint32, bool) {
	a := &c.arena
	var match uint32
	for _, m := range a.elems[a.dataA[fn] : a.dataA[fn]+a.dataB[fn]] {
		if a.kinds[m] != tkFunction || a.flags[m]&flagRest != 0 || a.masks[m] != uint64(a.dataB[m]) {
			return 0, false
		}
		if int(a.dataB[m]) == len(args) {
			if match != 0 {
				return 0, false
			}
			match = m
		}
	}
	origin, ok := c.methodOrigin[match]
	if !ok || origin.node.Kind != ast.KindMethodSignature || len(origin.node.TypeParameters()) != len(args) || len(origin.node.Parameters()) != len(args) {
		return 0, false
	}
	tp := origin.node.TypeParameters()[0]
	t := origin.node.Parameters()[0].Type()
	if !isBareTypeParameter(t, tp.Name().Text()) {
		return 0, false
	}
	old := c.typeParamEnv
	defer func() { c.typeParamEnv = old }()
	c.typeParamEnv = map[string]uint32{}
	for k, v := range origin.env {
		c.typeParamEnv[k] = v
	}
	c.typeParamEnv[tp.Name().Text()] = lit
	if con := tp.AsTypeParameterDeclaration().Constraint; con != nil {
		b, ok := c.lowerTypeNode(origin.file, con, 0)
		if !ok || !a.isSubtype(lit, b, 32) {
			return 0, false
		}
	}
	for _, other := range origin.node.TypeParameters()[1:] {
		key := other.Name().Text()
		var refers func(*ast.Node) bool
		refers = func(n *ast.Node) bool { return ast.IsIdentifier(n) && n.Text() == key || n.ForEachChild(refers) }
		if refers(origin.node.Type()) {
			return 0, false
		}
	}
	return c.lowerTypeNode(origin.file, origin.node.Type(), 0)
}

// クラスの再帰参照で省略された型引数を、明示引数または文字列リテラルから復元する。
func (c *irModuleChecker) classCallResult(recv uint32, name string, args []uint32, literal bool) (uint32, bool) {
	inst := c.importedClassInstances[recv]
	if inst.decl == nil {
		inst = c.deferredInstances[recv]
	}
	if inst.decl == nil || inst.decl.Kind != ast.KindClassDeclaration || len(inst.decl.TypeParameters()) != len(inst.args) {
		return 0, false
	}
	old := c.typeParamEnv
	defer func() { c.typeParamEnv = old }()
	c.typeParamEnv = map[string]uint32{}
	for i, tp := range inst.decl.TypeParameters() {
		c.typeParamEnv[tp.Name().Text()] = inst.args[i]
	}
	sf := ast.GetSourceFileOfNode(inst.decl)
	for _, m := range inst.decl.Members() {
		if m.Kind != ast.KindMethodDeclaration || hasModifier(m, ast.KindStaticKeyword) || !ast.IsIdentifier(m.Name()) || m.Name().Text() != name {
			continue
		}
		if len(m.TypeParameters()) != len(args) || m.Type() == nil || m.Type().Kind != ast.KindTypeReference {
			return 0, false
		}
		if literal {
			if len(m.Parameters()) != 1 {
				return 0, false
			}
			p := m.Parameters()[0].Type()
			if !isBareTypeParameter(p, m.TypeParameters()[0].Name().Text()) || m.TypeParameters()[0].AsTypeParameterDeclaration().Constraint == nil {
				return 0, false
			}
		} else if len(m.Parameters()) != 0 {
			return 0, false
		}
		for i, tp := range m.TypeParameters() {
			if con := tp.AsTypeParameterDeclaration().Constraint; con != nil {
				b, ok := c.lowerTypeNode(sf, con, 0)
				if !ok || !c.arena.isSubtype(args[i], b, 32) {
					return 0, false
				}
			}
			c.typeParamEnv[tp.Name().Text()] = args[i]
		}
		return c.lowerTypeNode(sf, m.Type(), 0)
	}
	return 0, false
}

// 呼び出し自体の検査後、再帰展開で失われたリテラルやコールバックの型引数を宣言元で束縛し直す。
func (c *irModuleChecker) inferredMethodResult(receiver, fn uint32, name string, args []*ast.Node, types []uint32) (uint32, bool) {
	first := args[0]
	if !ast.IsStringLiteral(first) && first.Kind != ast.KindArrayLiteralExpression {
		return 0, false
	}
	if len(args) >= 2 && ast.IsStringLiteral(first) && c.arena.kinds[fn] == tkIntersection {
		return c.literalOverloadResult(fn, types, c.addStringLiteral(first.Text()))
	}
	if origin, ok := c.methodOrigin[fn]; ok && origin.node.Kind == ast.KindMethodDeclaration && len(args) == len(origin.node.Parameters()) && len(args) == len(origin.node.TypeParameters()) {
		if len(args) > 2 || len(args) == 2 && (!ast.IsStringLiteral(first) || !ast.IsArrowFunction(args[1])) {
			return 0, false
		}
		for _, v := range origin.env {
			if v == c.tAny {
				return 0, false
			}
		}
		prev := c.typeParamEnv
		defer func() { c.typeParamEnv = prev }()
		c.typeParamEnv = make(map[string]uint32)
		for k, v := range origin.env {
			c.typeParamEnv[k] = v
		}
		for i, tp := range origin.node.TypeParameters() {
			p := origin.node.Parameters()[i].Type()
			key := tp.Name().Text()
			if len(args) == 2 && i == 0 && p != nil && p.Kind == ast.KindUnionType {
				parts := p.AsUnionTypeNode().Types.Nodes
				if len(parts) != 2 || parts[1].Kind != ast.KindTypeReference {
					return 0, false
				}
				c.typeParamEnv[key] = c.addStringLiteral(args[i].Text())
				other, valid := c.lowerTypeNode(origin.file, parts[1], 0)
				if !valid || c.arena.kinds[other] != tkFunction {
					return 0, false
				}
				p = parts[0]
			}
			if !isBareTypeParameter(p, key) {
				return 0, false
			}
			v := types[i]
			if ast.IsStringLiteral(args[i]) {
				v = c.addStringLiteral(args[i].Text())
			}
			if con := tp.AsTypeParameterDeclaration().Constraint; con != nil {
				bound, valid := c.lowerTypeNode(origin.file, con, 0)
				if !valid || !c.arena.isSubtype(v, bound, 32) {
					return 0, false
				}
			}
			c.typeParamEnv[key] = v
		}
		return c.lowerTypeNode(origin.file, origin.node.Type(), 0)
	}
	if len(args) != 1 {
		return 0, false
	}
	if ast.IsStringLiteral(first) {
		lit := []uint32{c.addStringLiteral(first.Text())}
		if r, ok := c.classCallResult(receiver, name, lit, true); ok {
			return r, true
		}
		return c.explicitMethodResult(receiver, name, lit, ast.KindStringLiteral)
	}
	var elements []uint32
	for _, el := range first.AsArrayLiteralExpression().Elements.Nodes {
		if !ast.IsStringLiteral(el) {
			if c.arena.kinds[types[0]] != tkArray {
				return 0, false
			}
			elem := c.arena.dataA[types[0]]
			if c.arena.kinds[elem] != tkUnion {
				return 0, false
			}
			elements = []uint32{elem}
			break
		}
		elements = append(elements, c.addStringLiteral(el.Text()))
	}
	if len(elements) == 0 {
		return 0, false
	}
	return c.explicitMethodResult(receiver, name, []uint32{c.addUnion(elements...)}, ast.KindArrayLiteralExpression)
}

func isBareTypeParameter(n *ast.Node, name string) bool {
	return n != nil && n.Kind == ast.KindTypeReference && len(n.TypeArguments()) == 0 && ast.IsIdentifier(n.AsTypeReferenceNode().TypeName) && n.AsTypeReferenceNode().TypeName.Text() == name
}

func (c *irModuleChecker) arrayOverloadHint(fn uint32, index, count int) uint32 {
	a := &c.arena
	hint := invalidIRID
	var visit func(uint32, int) bool
	visit = func(t uint32, d int) bool {
		if d > 8 {
			return false
		}
		st, n := a.dataA[t], a.dataB[t]
		if a.kinds[t] == tkIntersection {
			for _, part := range a.elems[st : st+n] {
				if !visit(part, d+1) {
					return false
				}
			}
		}
		if a.kinds[t] == tkFunction && uint32(index) < n && int(a.masks[t]) <= count && (count <= int(n) || a.flags[t]&flagRest != 0) {
			p := a.elems[st+uint32(index)]
			if a.kinds[p] == tkArray {
				if hint != invalidIRID && hint != p {
					return false
				}
				hint = p
			}
		}
		return true
	}
	if !visit(fn, 0) {
		return invalidIRID
	}
	return hint
}
