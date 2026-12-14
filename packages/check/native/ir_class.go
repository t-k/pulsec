package main

import (
	"strings"

	"github.com/microsoft/typescript-go/internal/ast"
)

type irClassInfo struct {
	name          string
	clsNode       *ast.Node
	nomTID        uint32
	instRec       uint32
	privRec       uint32
	ctorTID       uint32
	baseCtor      uint32
	superMethods  map[uint32]uint32
	baseNom       uint32
	hasBase       bool
	staticMembers map[string]bool
	typeParamEnv  map[string]uint32
}

func (c *irModuleChecker) registerClassDecl(cls *ast.Node) bool {
	if cls == nil || cls.Name() == nil {
		return false
	}
	return c.registerClassDeclNamed(cls, cls.Name().Text(), true)
}

func (c *irModuleChecker) registerClassDeclNamed(cls *ast.Node, name string, exposeModuleVal bool) bool {
	if cls == nil || name == "" {
		return false
	}
	if c.classInfos[name] != nil {
		return true
	}
	prevEnv, ok := c.bindDeclTypeParams(c.file, cls.TypeParameters())
	if !ok {
		return false
	}
	defer func() { c.typeParamEnv = prevEnv }()
	var baseNom uint32 = invalidIRID
	var baseCtor uint32 = invalidIRID
	hasBase := false
	baseClassName := ""
	var baseClassDecl *ast.Node
	var baseClassFile *ast.SourceFile
	var baseExtTypeArgs []*ast.Node
	for _, ext := range ast.GetExtendsHeritageClauseElements(cls) {
		nameNode := ast.GetHeritageClauseElementName(ext)
		if nameNode == nil || !ast.IsIdentifier(nameNode) {
			return false
		}
		bName := nameNode.Text()
		baseClassName = bName
		hasBase = true
		if bName == "Error" || bName == "TypeError" || bName == "RangeError" || bName == "SyntaxError" || bName == "DOMException" {
			baseNom = c.tError
			baseCtor = c.addFuncType([]uint32{c.addUnion(c.tString, c.tUndefined), c.addUnion(c.tObject, c.tUndefined)}, 0, c.tError, false)
			if c.imported[bName] != nil {
				c.importUsed[bName] = true
			}
		} else if bi := c.classInfos[bName]; bi != nil {
			baseNom = bi.nomTID
			if len(ext.TypeArguments()) > 0 {
				var ok bool
				baseNom, ok = c.resolveDeclaredType(c.file, bName, ext.TypeArguments(), 0)
				if !ok {
					return false
				}
			}
			baseCtor = bi.ctorTID
			if len(ext.TypeArguments()) > 0 {
				subst := map[uint32]uint32{}
				for i, arg := range ext.TypeArguments() {
					if i >= len(bi.clsNode.TypeParameters()) {
						return false
					}
					tid, ok := c.lowerTypeNode(c.file, arg, 0)
					if !ok {
						return false
					}
					subst[bi.typeParamEnv[bi.clsNode.TypeParameters()[i].Name().Text()]] = tid
				}
				baseCtor = c.substType(baseCtor, subst, 0)
			}
		} else if decl := c.importedBaseClass(bName); decl != nil {
			c.importUsed[bName] = true
			baseClassDecl = decl
			baseClassFile = c.importFile[bName]
			baseExtTypeArgs = ext.TypeArguments()
			if resolved, okR := c.resolveDeclaredTypeIn(c.file, c.importFile[bName], bName, ext.TypeArguments(), 0); okR {
				baseNom = resolved
			} else {
				if c.jsxAlias != nil {
					return false
				}
				baseNom = c.internNominal(bName, c.tError, invalidIRID)
			}
			if ctorT, okC := c.resolveDeclValueType(c.importFile[bName], decl); okC {
				baseCtor = ctorT
			} else {
				if c.jsxAlias != nil {
					return false
				}
				baseCtor = c.addFuncType([]uint32{c.tString, c.tObject}, 0, baseNom, false)
			}
		} else if mv, ok := c.moduleVals[bName]; ok && int(mv) < len(c.arena.kinds) && c.arena.kinds[mv] == tkFunction {
			baseCtor = mv
			st, cnt := c.arena.dataA[mv], c.arena.dataB[mv]
			baseNom = c.arena.elems[st+cnt]
		} else {
			return false
		}
	}

	// Reserve nominal placeholder so self-referential methods (e.g. fluent `return this`) and circular types work.
	nomTID := c.internNominal(name, invalidIRID, invalidIRID)
	c.typeCache[cls] = nomTID
	c.resolving[cls] = nomTID
	defer delete(c.resolving, cls)
	prevPH := c.currentThisPH
	c.currentThisPH = nomTID
	defer func() { c.currentThisPH = prevPH }()
	prevThis := c.currentThisTID
	classThis := c.arena.addNode(tkTypeParam, 0, 0, c.internKey("this"), nomTID)
	c.currentThisTID = classThis
	defer func() { c.currentThisTID = prevThis }()

	var pubKeys, privKeys []uint32
	var pubTIDs, privTIDs []uint32
	var pubFlags, privFlags []uint8
	pubSeen := map[uint32]int{}
	privSeen := map[uint32]int{}

	addMember := func(keys *[]uint32, tids *[]uint32, flags *[]uint8, seen map[uint32]int, kid uint32, tid uint32, fl uint8, mergeOverload bool) {
		if idx, exists := seen[kid]; exists {
			if mergeOverload {
				(*tids)[idx] = c.addIntersection((*tids)[idx], tid)
			} else {
				(*tids)[idx] = tid
				(*flags)[idx] = fl
			}
			return
		}
		seen[kid] = len(*keys)
		*keys = append(*keys, kid)
		*tids = append(*tids, tid)
		*flags = append(*flags, fl)
	}

	// Inherit base public members if base has a record base (or intersection of record + implemented interfaces).
	baseMembers := map[uint32]uint32{}
	var selfOverrides [][2]uint32
	var inheritBaseRec func(t uint32, d int)
	inheritBaseRec = func(t uint32, d int) {
		if d > 8 || t == invalidIRID || int(t) >= len(c.arena.kinds) {
			return
		}
		switch c.arena.kinds[t] {
		case tkNominal:
			if c.arena.dataB[t] != invalidIRID {
				inheritBaseRec(c.arena.dataB[t], d+1)
			}
		case tkIntersection:
			ist, icnt := c.arena.dataA[t], c.arena.dataB[t]
			for ii := uint32(0); ii < icnt; ii++ {
				inheritBaseRec(c.arena.elems[ist+ii], d+1)
			}
		case tkRecord:
			st, cnt := c.arena.dataA[t], c.arena.dataB[t]
			for i := uint32(0); i < cnt; i++ {
				pk := c.arena.propKeys[st+i]
				pt := c.arena.propTypes[st+i]
				pf := c.arena.propFlags[st+i]
				if _, exists := baseMembers[pk]; exists {
					continue
				}
				baseMembers[pk] = pt
				addMember(&pubKeys, &pubTIDs, &pubFlags, pubSeen, pk, pt, pf, false)
				addMember(&privKeys, &privTIDs, &privFlags, privSeen, pk, pt, pf, false)
			}
		}
	}
	inheritBaseRec(baseNom, 0)
	var superMethods map[uint32]uint32
	// Also inherit `protected` members from an imported base class into `privRec` (accessible via `this` in subclasses).
	if baseClassDecl != nil && baseClassFile != nil {
		bPrevEnv := c.typeParamEnv
		bEnv := make(map[string]uint32, len(bPrevEnv)+len(baseClassDecl.TypeParameters()))
		for k, v := range bPrevEnv {
			bEnv[k] = v
		}
		for i, tp := range baseClassDecl.TypeParameters() {
			var bound uint32 = c.tAny
			if i < len(baseExtTypeArgs) {
				if at, okA := c.lowerTypeNode(c.file, baseExtTypeArgs[i], 0); okA {
					bound = at
				} else if c.jsxAlias != nil {
					return false
				}
			}
			if i >= len(baseExtTypeArgs) && ast.IsInterfaceDeclaration(c.imported[baseClassName]) {
				params := c.imported[baseClassName].TypeParameters()
				if i >= len(params) {
					return false
				}
				var ok bool
				bound, ok = c.lowerTypeNode(baseClassFile, params[i].AsTypeParameterDeclaration().DefaultType, 0)
				if !ok {
					return false
				}
			}
			bEnv[tp.Name().Text()] = bound
		}
		c.typeParamEnv = bEnv
		overloaded := make(map[uint32]bool)
		for _, bm := range baseClassDecl.Members() {
			if hasModifier(bm, ast.KindStaticKeyword) || hasModifier(bm, ast.KindPrivateKeyword) {
				continue
			}
			if bm.Name() == nil || bm.Name().Kind == ast.KindPrivateIdentifier {
				continue
			}
			isProt := hasModifier(bm, ast.KindProtectedKeyword)
			kid, okK := c.memberKeyID(baseClassFile, bm.Name())
			if !okK {
				continue
			}
			if !isProt {
				if _, exists := pubSeen[kid]; exists {
					continue
				}
			}
			switch bm.Kind {
			case ast.KindMethodDeclaration:
				if bm.Body() == nil {
					overloaded[kid] = true
				}
				if ft, okF := c.lowerSignatureType(baseClassFile, bm, bm.Type(), 0); okF {
					if isProt && !overloaded[kid] && bm.Body() != nil && bm.Type() != nil && !hasModifier(bm, ast.KindAbstractKeyword) && len(baseClassDecl.TypeParameters()) == 0 {
						if superMethods == nil {
							superMethods = make(map[uint32]uint32)
						}
						superMethods[kid] = ft
					}
					addMember(&privKeys, &privTIDs, &privFlags, privSeen, kid, ft, 0, true)
					if !isProt {
						addMember(&pubKeys, &pubTIDs, &pubFlags, pubSeen, kid, ft, 0, true)
					}
				}
			case ast.KindPropertyDeclaration:
				pd := bm.AsPropertyDeclaration()
				pt := c.tAny
				if pd.Type != nil {
					if lt, okL := c.lowerTypeNode(baseClassFile, pd.Type, 0); okL {
						pt = lt
					} else if c.jsxAlias != nil {
						return false
					}
				}
				addMember(&privKeys, &privTIDs, &privFlags, privSeen, kid, pt, 0, false)
				if !isProt {
					addMember(&pubKeys, &pubTIDs, &pubFlags, pubSeen, kid, pt, 0, false)
				}
			}
		}
		c.typeParamEnv = bPrevEnv
	}

	baseStatics := map[string]bool{}
	if hasBase && baseClassName != "" {
		if bInfo := c.classInfos[baseClassName]; bInfo != nil {
			for k := range bInfo.staticMembers {
				baseStatics[k] = true
			}
		}
	}
	staticMembers := map[string]bool{}
	for k := range baseStatics {
		staticMembers[k] = true
	}
	noImplicitOverride := c.program.Options().NoImplicitOverride.IsTrue()

	var ctorTID uint32 = c.addFuncType(nil, 0, nomTID, false)
	if hasBase && baseCtor != 0 && int(baseCtor) < len(c.arena.kinds) && c.arena.kinds[baseCtor] == tkFunction {
		bst, bcnt := c.arena.dataA[baseCtor], c.arena.dataB[baseCtor]
		bParams := make([]uint32, bcnt)
		for bi := uint32(0); bi < bcnt; bi++ {
			bParams[bi] = c.arena.elems[bst+bi]
		}
		ctorTID = c.addFuncType(bParams, c.arena.masks[baseCtor], nomTID, c.arena.flags[baseCtor]&flagRest != 0)
	}
	// Track class methods that have explicit overload signatures so the implementation signature isn't merged over them.
	methodHasOverload := map[uint32]bool{}
	for _, m := range cls.Members() {
		if m.Kind == ast.KindMethodDeclaration && !hasModifier(m, ast.KindStaticKeyword) && m.Body() == nil && m.Name() != nil {
			if kid, okK := c.memberKeyID(c.file, m.Name()); okK {
				methodHasOverload[kid] = true
			}
		}
	}
	var statKeys, statTIDs []uint32
	var statFlags []uint8
	members := make([]*ast.Node, 0, len(cls.Members()))
	for _, m := range cls.Members() {
		if m.Kind == ast.KindPropertyDeclaration {
			members = append(members, m)
		}
	}
	for _, m := range cls.Members() {
		if m.Kind != ast.KindPropertyDeclaration {
			members = append(members, m)
		}
	}
	for _, m := range members {
		if hasModifier(m, ast.KindStaticKeyword) {
			if m.Name() != nil && ast.IsIdentifier(m.Name()) {
				sn := m.Name().Text()
				if noImplicitOverride && baseStatics[sn] && !hasModifier(m, ast.KindOverrideKeyword) {
					return false
				}
				staticMembers[sn] = true
				switch m.Kind {
				case ast.KindMethodDeclaration:
					if ft, okF := c.lowerSignatureType(c.file, m, m.Type(), 0); okF {
						statKeys = append(statKeys, c.internKey(sn))
						statTIDs = append(statTIDs, ft)
						statFlags = append(statFlags, 0)
					}
				case ast.KindPropertyDeclaration:
					pd := m.AsPropertyDeclaration()
					var pt uint32
					var okP bool
					switch init := pd.Initializer; {
					case pd.Type != nil:
						pt, okP = c.lowerTypeNode(c.file, pd.Type, 0)
					case init != nil && ast.IsIdentifier(init):
						pt, okP = c.moduleVals[init.Text()]
					case init != nil && (init.Kind == ast.KindArrowFunction || init.Kind == ast.KindFunctionExpression) && init.Type() != nil:
						pt, okP = c.lowerSignatureType(c.file, init, init.Type(), 0)
					}
					if okP {
						fl := uint8(0)
						if hasModifier(m, ast.KindReadonlyKeyword) {
							fl |= flagReadonly
						}
						statKeys = append(statKeys, c.internKey(sn))
						statTIDs = append(statTIDs, pt)
						statFlags = append(statFlags, fl)

					}
				}
			}
			continue
		}
		switch m.Kind {
		case ast.KindPropertyDeclaration:
			pd := m.AsPropertyDeclaration()
			if pd.Name() == nil {
				return false
			}
			isPriv := pd.Name().Kind == ast.KindPrivateIdentifier || hasModifier(m, ast.KindPrivateKeyword)
			var kid uint32
			if pd.Name().Kind == ast.KindPrivateIdentifier {
				kid = c.internKey(pd.Name().Text())
			} else {
				var okK bool
				kid, okK = c.memberKeyID(c.file, pd.Name())
				if !okK {
					return false
				}
			}
			pt := c.tUnknown
			if pd.Type != nil {
				var ok bool
				pt, ok = c.lowerTypeNode(c.file, pd.Type, 0)
				if !ok {
					return false
				}
			} else if pd.Initializer != nil {
				if ast.IsStringLiteral(pd.Initializer) {
					pt = c.tString
				} else if ast.IsNumericLiteral(pd.Initializer) {
					pt = c.tNumber
				} else if pd.Initializer.Kind == ast.KindTrueKeyword || pd.Initializer.Kind == ast.KindFalseKeyword {
					pt = c.tBoolean
				} else if (pd.Initializer.Kind == ast.KindArrowFunction || pd.Initializer.Kind == ast.KindFunctionExpression) && (pd.Initializer.Type() != nil || c.jsxAlias != nil && ast.IsBlock(pd.Initializer.Body())) {
					if sig, okS := c.lowerSignatureType(c.file, pd.Initializer, pd.Initializer.Type(), 0); okS {
						pt = sig
					}
				} else if pd.Initializer.Kind == ast.KindNewExpression {
					ne := pd.Initializer.AsNewExpression()
					if ast.IsIdentifier(ne.Expression) {
						nm := ne.Expression.Text()
						var ta []*ast.Node
						if ne.TypeArguments != nil {
							ta = ne.TypeArguments.Nodes
						}
						if resolved, okR := c.resolveDeclaredType(c.file, nm, ta, 0); okR {
							pt = resolved
						} else if bt, okB := c.lowerBuiltinTypeRef(c.file, nm, ta, 0); okB {
							pt = bt
						}
					}
				}
			}
			var fl uint8
			if pd.QuestionToken() != nil {
				fl |= flagOptional
			}
			if hasModifier(m, ast.KindReadonlyKeyword) {
				fl |= flagReadonly
			}
			addMember(&privKeys, &privTIDs, &privFlags, privSeen, kid, pt, fl, false)
			if !isPriv {
				addMember(&pubKeys, &pubTIDs, &pubFlags, pubSeen, kid, pt, fl, false)
			}
		case ast.KindMethodDeclaration:
			md := m.AsMethodDeclaration()
			if md.Name() == nil {
				return false
			}
			isPriv := md.Name().Kind == ast.KindPrivateIdentifier || hasModifier(m, ast.KindPrivateKeyword)
			var kid uint32
			if md.Name().Kind == ast.KindPrivateIdentifier {
				kid = c.internKey(md.Name().Text())
			} else {
				var okK bool
				kid, okK = c.memberKeyID(c.file, md.Name())
				if !okK {
					return false
				}
			}
			if methodHasOverload[kid] && md.Body != nil {
				continue
			}
			retNode := md.Type
			prevThisCon := c.arena.dataB[classThis]
			if len(privKeys) > 0 {
				c.arena.patchDataB(classThis, c.addRecordKeys(privKeys, privTIDs, privFlags))
			}
			var ft uint32
			if retNode != nil {
				var ok bool
				ft, ok = c.lowerSignatureType(c.file, m, retNode, 0)
				c.arena.patchDataB(classThis, prevThisCon)
				if !ok {
					return false
				}
			} else {
				var ok bool
				ft, ok = c.lowerSignatureType(c.file, m, nil, 0)
				c.arena.patchDataB(classThis, prevThisCon)
				if !ok {
					return false
				}
				// Infer return type for simple delegating methods (`return this`, `return this.#field`, `return this.#field.method(...)`).
				if md.Body != nil && ast.IsBlock(md.Body) && len(md.Body.Statements()) >= 1 {
					stmts := md.Body.Statements()
					last := stmts[len(stmts)-1]
					var infRet uint32
					if last.Kind == ast.KindReturnStatement && last.Expression() != nil {
						re := last.Expression()
						if re.Kind == ast.KindThisKeyword {
							infRet = classThis
						} else if len(stmts) == 1 && ast.IsPropertyAccessExpression(re) && re.Expression().Kind == ast.KindThisKeyword && re.Name() != nil {
							if idx, exists := privSeen[c.internKey(re.Name().Text())]; exists {
								infRet = privTIDs[idx]
							}
						} else if len(stmts) == 1 && ast.IsPropertyAccessExpression(re) && ast.IsPropertyAccessExpression(re.Expression()) && re.Expression().Expression().Kind == ast.KindThisKeyword {
							if idx, exists := privSeen[c.internKey(re.Expression().Name().Text())]; exists {
								if t, ok := c.lookupProp(privTIDs[idx], re.Name().Text()); ok {
									infRet = t
								}
							}
						} else if len(stmts) == 1 && ast.IsCallExpression(re) && ast.IsPropertyAccessExpression(re.Expression()) {
							cpa := re.Expression().AsPropertyAccessExpression()
							if ast.IsPropertyAccessExpression(cpa.Expression) && cpa.Expression.Expression().Kind == ast.KindThisKeyword && cpa.Expression.Name() != nil {
								if idx, exists := privSeen[c.internKey(cpa.Expression.Name().Text())]; exists {
									if mT, okM := c.lookupProp(privTIDs[idx], cpa.Name().Text()); okM && int(mT) < len(c.arena.kinds) && c.arena.kinds[mT] == tkFunction {
										mst, mcnt := c.arena.dataA[mT], c.arena.dataB[mT]
										infRet = c.arena.elems[mst+mcnt]
									}
								}
							}
						}
					}
					if infRet != 0 && int(ft) < len(c.arena.kinds) && c.arena.kinds[ft] == tkFunction {
						fst, fcnt := c.arena.dataA[ft], c.arena.dataB[ft]
						c.arena.patchElem(fst+fcnt, infRet)
					}
				}
			}
			if baseMT, overrides := baseMembers[kid]; overrides {
				if c.arena.kinds[ft] == tkFunction && c.arena.elems[c.arena.dataA[ft]+c.arena.dataB[ft]] == nomTID {
					selfOverrides = append(selfOverrides, [2]uint32{ft, baseMT})
				} else if !c.arena.isSubtype(ft, baseMT, 32) {
					return false
				}
			}
			addMember(&privKeys, &privTIDs, &privFlags, privSeen, kid, ft, 0, true)
			if !isPriv {
				addMember(&pubKeys, &pubTIDs, &pubFlags, pubSeen, kid, ft, 0, true)
			}
		case ast.KindGetAccessor:
			ga := m.AsGetAccessorDeclaration()
			if ga.Name() == nil {
				return false
			}
			var pt uint32
			if ga.Type != nil {
				var ok bool
				pt, ok = c.lowerTypeNode(c.file, ga.Type, 0)
				if !ok {
					return false
				}
			} else if ga.Body != nil && ast.IsBlock(ga.Body) && len(ga.Body.Statements()) > 0 && ga.Body.Statements()[len(ga.Body.Statements())-1].Kind == ast.KindReturnStatement {
				retExpr := ga.Body.Statements()[len(ga.Body.Statements())-1].AsReturnStatement().Expression
				if retExpr == nil {
					return false
				}
				var chain []string
				cur := ast.SkipParentheses(retExpr)
				called := cur.Kind == ast.KindCallExpression && len(cur.AsCallExpression().Arguments.Nodes) == 0 && ast.IsPropertyAccessExpression(cur.Expression()) && ast.IsPropertyAccessExpression(cur.Expression().Expression())
				if called {
					cur = cur.Expression()
				}
				for ast.IsPropertyAccessExpression(cur) {
					pa := cur.AsPropertyAccessExpression()
					if !ast.IsIdentifier(pa.Name()) {
						return false
					}
					chain = append(chain, pa.Name().Text())
					cur = ast.SkipParentheses(pa.Expression)
				}
				if inferred, ok := c.inferBlockReturnType(c.file, m, 0); ok {
					pt = inferred
				} else if ast.IsIdentifier(cur) {
					for _, st := range ga.Body.Statements() {
						if st.Kind == ast.KindVariableStatement {
							for _, v := range st.AsVariableStatement().DeclarationList.AsVariableDeclarationList().Declarations.Nodes {
								if ast.IsIdentifier(v.Name()) && v.Name().Text() == cur.Text() && v.Type() != nil {
									var ok bool
									pt, ok = c.lowerTypeNode(c.file, v.Type(), 0)
									if !ok {
										return false
									}
								}
							}
						}
					}
					if pt == 0 {
						return false
					}
				} else if cur.Kind == ast.KindThisKeyword && len(chain) > 0 {
					curT := c.addRecordKeys(privKeys, privTIDs, privFlags)
					for i := len(chain) - 1; i >= 0; i-- {
						nt, okP := c.lookupProp(curT, chain[i])
						if !okP {
							return false
						}
						curT = nt
					}
					pt = curT
					if called {
						var ok bool
						pt, ok = c.arena.checkCall(curT, nil, 32)
						if !ok {
							return false
						}
					}
				} else if cur.Kind == ast.KindCallExpression && ast.IsPropertyAccessExpression(cur.AsCallExpression().Expression) &&
					cur.AsCallExpression().Expression.Expression().Kind == ast.KindThisKeyword &&
					ast.IsIdentifier(cur.AsCallExpression().Expression.Name()) {
					mName := cur.AsCallExpression().Expression.Name().Text()
					if idx, exists := privSeen[c.internKey(mName)]; exists {
						mt := privTIDs[idx]
						if int(mt) < len(c.arena.kinds) && c.arena.kinds[mt] == tkIntersection && c.arena.dataB[mt] > 0 {
							mt = c.arena.elems[c.arena.dataA[mt]]
						}
						if int(mt) < len(c.arena.kinds) && c.arena.kinds[mt] == tkFunction {
							pt = c.arena.elems[c.arena.dataA[mt]+c.arena.dataB[mt]]
						} else {
							return false
						}
					} else {
						return false
					}
				} else if kid0, okK0 := c.memberKeyID(c.file, ga.Name()); okK0 {
					if basePT, okB := baseMembers[kid0]; okB {
						pt = basePT
					} else {
						return false
					}
				} else {
					return false
				}
			} else {
				return false
			}
			kid, okK := c.memberKeyID(c.file, ga.Name())
			if !okK {
				return false
			}
			addMember(&privKeys, &privTIDs, &privFlags, privSeen, kid, pt, flagReadonly, false)
			if !hasModifier(m, ast.KindPrivateKeyword) {
				addMember(&pubKeys, &pubTIDs, &pubFlags, pubSeen, kid, pt, flagReadonly, false)
			}
		case ast.KindSetAccessor:
			sa := m.AsSetAccessorDeclaration()
			if sa.Name() == nil {
				return false
			}
			kid, okK := c.memberKeyID(c.file, sa.Name())
			if !okK {
				return false
			}
			if idx, exists := privSeen[kid]; exists {
				privFlags[idx] &^= flagReadonly
			}
			if idx, exists := pubSeen[kid]; exists {
				pubFlags[idx] &^= flagReadonly
			}
		case ast.KindConstructor:
			// Parameter properties (`constructor(private x: number)`)
			for _, p := range m.Parameters() {
				if hasModifier(p, ast.KindPrivateKeyword) || hasModifier(p, ast.KindPublicKeyword) || hasModifier(p, ast.KindProtectedKeyword) || hasModifier(p, ast.KindReadonlyKeyword) {
					if !ast.IsIdentifier(p.Name()) || p.Type() == nil {
						return false
					}
					pt, ok := c.lowerTypeNode(c.file, p.Type(), 0)
					if !ok {
						return false
					}
					kid := c.internKey(p.Name().Text())
					addMember(&privKeys, &privTIDs, &privFlags, privSeen, kid, pt, 0, false)
					if !hasModifier(p, ast.KindPrivateKeyword) {
						addMember(&pubKeys, &pubTIDs, &pubFlags, pubSeen, kid, pt, 0, false)
					}
				}
			}
			params := m.Parameters()
			pTIDs := make([]uint32, 0, len(params))
			req := uint64(0)
			hasRest := false
			for _, p := range params {
				pd := p.AsParameterDeclaration()
				var pt uint32
				if p.Type() != nil {
					var ok bool
					pt, ok = c.lowerTypeNode(c.file, p.Type(), 0)
					if !ok {
						return false
					}
				} else if p.Initializer() != nil {
					switch p.Initializer().Kind {
					case ast.KindTrueKeyword, ast.KindFalseKeyword:
						pt = c.tBoolean
					case ast.KindStringLiteral, ast.KindNoSubstitutionTemplateLiteral:
						pt = c.tString
					case ast.KindNumericLiteral:
						pt = c.tNumber
					default:
						return false
					}
				} else {
					return false
				}
				if pd.DotDotDotToken != nil {
					hasRest = true
				} else if p.QuestionToken() != nil || p.Initializer() != nil {
					pt = c.addUnion(pt, c.tUndefined)
				} else {
					req++
				}
				pTIDs = append(pTIDs, pt)
			}
			ctorTID = c.addFuncType(pTIDs, req, nomTID, hasRest)
		}
	}

	for _, m := range cls.Members() {
		if m.Kind != ast.KindPropertyDeclaration || m.Type() != nil || hasModifier(m, ast.KindStaticKeyword) {
			continue
		}
		init := m.Initializer()
		if init == nil || !ast.IsPropertyAccessExpression(init) || init.Expression().Kind != ast.KindThisKeyword {
			continue
		}
		kid, ok := c.memberKeyID(c.file, m.Name())
		if !ok {
			continue
		}
		if src, ok := privSeen[c.internKey(init.Name().Text())]; ok {
			if i, ok := privSeen[kid]; ok {
				privTIDs[i] = privTIDs[src]
			}
			if i, ok := pubSeen[kid]; ok {
				pubTIDs[i] = privTIDs[src]
			}
		}
	}
	instRec := c.addRecordKeys(pubKeys, pubTIDs, pubFlags)
	privRec := c.addRecordKeys(privKeys, privTIDs, privFlags)
	c.arena.patchDataB(nomTID, instRec)

	// Verify `implements` clauses via verified PulsecTypeIR.isSubtype!
	var implIfaces []uint32
	for _, impl := range ast.GetImplementsHeritageClauseElements(cls) {
		nameNode := ast.GetHeritageClauseElementName(impl)
		if nameNode == nil || !ast.IsIdentifier(nameNode) {
			return false
		}
		ifaceTID, ok := c.resolveDeclaredType(c.file, nameNode.Text(), impl.TypeArguments(), 0)
		if !ok {
			return false
		}
		prevConstraint := c.arena.dataB[classThis]
		c.arena.patchDataB(classThis, c.internNominal(nameNode.Text(), ifaceTID, invalidIRID))
		okImpl := c.arena.isSubtype(instRec, ifaceTID, 32)
		c.arena.patchDataB(classThis, prevConstraint)
		if !okImpl {
			if irTraceEnabled && int(ifaceTID) < len(c.arena.kinds) && c.arena.kinds[ifaceTID] == tkRecord {
				ist, icnt := c.arena.dataA[ifaceTID], c.arena.dataB[ifaceTID]
				for ii := uint32(0); ii < icnt; ii++ {
					dk := c.arena.propKeys[ist+ii]
					dt := c.arena.propTypes[ist+ii]
					st2, _, ok2 := c.arena.lookupProp(instRec, dk, 32)
					if !ok2 || !c.arena.isSubtype(st2, dt, 32) {
						if ok2 {
							c.traceRecDiff(st2, dt, 0)
						}
						irTrace(c.file, "  implements prop %q failed: ok=%v st=%d (k=%d b=%d) dt=%d (k=%d b=%d)",
							c.keyNames[dk], ok2, st2, c.arena.kinds[st2], c.arena.dataB[st2], dt, c.arena.kinds[dt], c.arena.dataB[dt])
					}
				}
			}
			irTrace(c.file, "class %s fails implements %s", name, nameNode.Text())
			return false
		}
		implIfaces = append(implIfaces, ifaceTID)
	}
	if len(implIfaces) > 0 || (hasBase && baseNom != invalidIRID) {
		baseWithImpls := instRec
		if hasBase && baseNom != invalidIRID {
			baseWithImpls = c.addIntersection(baseWithImpls, baseNom)
		}
		for _, ifaceTID := range implIfaces {
			baseWithImpls = c.addIntersection(baseWithImpls, ifaceTID)
		}
		c.arena.patchDataB(nomTID, baseWithImpls)
	}

	// 自クラスを返すメソッドは継承元が確定してから照合する。
	for _, pair := range selfOverrides {
		if !c.arena.isSubtype(pair[0], pair[1], 32) {
			return false
		}
	}
	c.classInfos[name] = &irClassInfo{
		name:          name,
		clsNode:       cls,
		nomTID:        nomTID,
		instRec:       instRec,
		privRec:       privRec,
		ctorTID:       ctorTID,
		baseCtor:      baseCtor,
		superMethods:  superMethods,
		baseNom:       baseNom,
		hasBase:       hasBase,
		staticMembers: staticMembers,
		typeParamEnv:  c.typeParamEnv,
	}
	if exposeModuleVal {
		if len(statKeys) > 0 {
			c.moduleVals[name] = c.addIntersection(ctorTID, c.addRecordKeys(statKeys, statTIDs, statFlags))
		} else {
			c.moduleVals[name] = ctorTID
		}
	}
	return true
}

func (c *irModuleChecker) checkClassDecl(cls *ast.Node) bool {
	if cls == nil || cls.Name() == nil {
		return false
	}
	return c.checkClassDeclNamed(cls, cls.Name().Text())
}

func (c *irModuleChecker) checkClassDeclNamed(cls *ast.Node, name string) bool {
	if cls == nil || name == "" {
		return false
	}
	info := c.classInfos[name]
	if info == nil {
		return false
	}
	prevEnv := c.typeParamEnv
	if info.typeParamEnv != nil {
		c.typeParamEnv = info.typeParamEnv
	}
	defer func() { c.typeParamEnv = prevEnv }()
	prevThis := c.currentThisTID
	c.currentThisTID = info.nomTID
	defer func() { c.currentThisTID = prevThis }()
	reqUse := uint32(0)
	if c.program.Options().NoUnusedLocals.IsTrue() {
		reqUse = uint32(vfRequireUsed)
	}
	thisNom := c.internNominal(info.name, info.privRec, invalidIRID)
	if c.classDeclByType != nil {
		c.classDeclByType[thisNom] = info.clsNode
	}
	strictPropInit := c.program.Options().GetStrictOptionValue(c.program.Options().StrictPropertyInitialization)
	uninitProps := map[string]bool{}
	if strictPropInit {
		for _, m := range cls.Members() {
			if m.Kind != ast.KindPropertyDeclaration || hasModifier(m, ast.KindStaticKeyword) || hasModifier(m, ast.KindDeclareKeyword) || hasModifier(m, ast.KindAbstractKeyword) {
				continue
			}
			pd := m.AsPropertyDeclaration()
			if pd.Initializer != nil || pd.PostfixToken != nil || pd.Type == nil || pd.Name() == nil || pd.Name().Kind == ast.KindComputedPropertyName {
				continue
			}
			if pt, ok := c.lowerTypeNode(c.file, pd.Type, 0); ok && !c.arena.isSubtype(c.tUndefined, pt, 32) {
				uninitProps[pd.Name().Text()] = true
			}
		}
	}
	for _, m := range cls.Members() {
		switch m.Kind {
		case ast.KindPropertyDeclaration:
			pd := m.AsPropertyDeclaration()
			if pd.Initializer != nil {
				var prog stmtProgram
				nextSlot := uint32(1)
				vars := map[string]*irVar{"this": {slot: 0, declTID: thisNom, flowTID: thisNom}}
				prog.emit(opDecl, 0, thisNom, (thisNom<<8)|0)
				ctx := &irFuncCtx{c: c, prog: &prog, vars: vars, nextSlot: &nextSlot, thisTID: thisNom, superCtor: info.baseCtor}
				var declT uint32 = invalidIRID
				if pd.Type != nil {
					var ok bool
					declT, ok = c.lowerTypeNode(c.file, pd.Type, 0)
					if !ok {
						return false
					}
				}
				var initT uint32
				var ok bool
				if declT != invalidIRID && pd.Type != nil && pd.Type.Kind == ast.KindTypeQuery &&
					ast.IsIdentifier(pd.Initializer) && ast.IsIdentifier(pd.Type.AsTypeQueryNode().ExprName) &&
					pd.Initializer.Text() == pd.Type.AsTypeQueryNode().ExprName.Text() {
					initT, ok = declT, true
				} else {
					initT, ok = ctx.lowerExprWithHint(pd.Initializer, declT, 0)
				}
				if !ok {
					irTrace(c.file, "class %s prop %s init failed", info.name, pd.Name().Text())
					return false
				}
				if declT != invalidIRID {
					prog.emit(opCheckSubtype, initT, declT, 0)
				}
				if !prog.run(&c.arena, nextSlot, 32) {
					irTrace(c.file, "class %s prop %s prog.run failed: init=%d(k=%d) decl=%d(k=%d)",
						info.name, pd.Name().Text(), initT, c.arena.kinds[initT], declT, c.arena.kinds[declT])
					return false
				}
				if declT == invalidIRID && initT != invalidIRID && !hasModifier(m, ast.KindStaticKeyword) {
					if kid, okK := c.memberKeyID(c.file, m.Name()); okK {
						records := []uint32{info.instRec}
						if c.jsxAlias != nil {
							records = append(records, info.privRec)
						}
						for _, rec := range records {
							if int(rec) >= len(c.arena.kinds) || c.arena.kinds[rec] != tkRecord {
								continue
							}
							pst, pcnt := c.arena.dataA[rec], c.arena.dataB[rec]
							for pi := uint32(0); pi < pcnt; pi++ {
								if c.arena.propKeys[pst+pi] == kid {
									c.arena.patchProp(pst+pi, initT)
									clear(c.argMemo)
									break
								}
							}
						}
					}
				}
			}
		case ast.KindConstructor, ast.KindMethodDeclaration, ast.KindGetAccessor:
			body := m.Body()
			if body == nil || !ast.IsBlock(body) {
				continue
			}
			mPrevEnv, okMTP := c.bindDeclTypeParams(c.file, m.TypeParameters())
			if !okMTP {
				return false
			}
			isAsync := hasModifier(m, ast.KindAsyncKeyword)
			isGenMethod := m.Kind == ast.KindMethodDeclaration && m.AsMethodDeclaration().AsteriskToken != nil
			inferRet := m.Kind == ast.KindConstructor || m.Type() == nil
			var expectedRet uint32 = c.tVoid
			expectedYield := uint32(invalidIRID)
			if !inferRet {
				if isGenMethod && m.Type().Kind == ast.KindTypeReference {
					tr := m.Type().AsTypeReferenceNode()
					iterator := isAsync && ast.IsIdentifier(tr.TypeName) && tr.TypeName.Text() == "AsyncIterableIterator" && c.file.Locals[tr.TypeName.Text()] == nil
					if iterator || ast.IsIdentifier(tr.TypeName) && (tr.TypeName.Text() == "Generator" || tr.TypeName.Text() == "AsyncGenerator") {
						if tr.TypeArguments != nil && len(tr.TypeArguments.Nodes) > 0 {
							var okY bool
							expectedYield, okY = c.lowerTypeNode(c.file, tr.TypeArguments.Nodes[0], 0)
							if !okY {
								c.typeParamEnv = mPrevEnv
								return false
							}
						}
						if tr.TypeArguments != nil && len(tr.TypeArguments.Nodes) >= 2 {
							rt, okR := c.lowerTypeNode(c.file, tr.TypeArguments.Nodes[1], 0)
							if !okR {
								c.typeParamEnv = mPrevEnv
								return false
							}
							expectedRet = rt
						} else if iterator {
							expectedRet = c.tVoid
						} else {
							expectedRet = c.tAny
						}
					} else {
						var ok bool
						expectedRet, ok = c.lowerTypeNode(c.file, m.Type(), 0)
						if !ok {
							c.typeParamEnv = mPrevEnv
							return false
						}
					}
				} else {
					var ok bool
					expectedRet, ok = c.lowerTypeNode(c.file, m.Type(), 0)
					if !ok {
						c.typeParamEnv = mPrevEnv
						return false
					}
					if isAsync {
						u, ok := c.unwrapPromise(expectedRet)
						if !ok {
							c.typeParamEnv = mPrevEnv
							return false
						}
						expectedRet = u
					}
				}
			}
			var prog stmtProgram
			vars := map[string]*irVar{"this": {slot: 0, declTID: thisNom, flowTID: thisNom}}
			prog.emit(opDecl, 0, thisNom, (thisNom<<8)|0)
			nextSlot := uint32(1)
			for _, p := range m.Parameters() {
				if c.jsxAlias != nil && p.Name().Kind == ast.KindObjectBindingPattern && p.Initializer() == nil && p.QuestionToken() == nil {
					if p.Type() == nil && len(p.Name().AsBindingPattern().Elements.Nodes) == 0 {
						continue
					}
					pt, ok := c.lowerTypeNode(c.file, p.Type(), 0)
					tmp := &irFuncCtx{c: c, prog: &prog, vars: vars, nextSlot: &nextSlot, thisTID: thisNom}
					if !ok || !tmp.bindPattern(p.Name(), pt, true, 0) {
						return false
					}
					continue
				}
				if !ast.IsIdentifier(p.Name()) {
					return false
				}
				pd := p.AsParameterDeclaration()
				var pt uint32
				if p.Type() != nil {
					var ok bool
					pt, ok = c.lowerTypeNode(c.file, p.Type(), 0)
					if !ok {
						return false
					}
					if p.Initializer() != nil {
						tmpCtx := &irFuncCtx{c: c, prog: &prog, vars: vars, nextSlot: &nextSlot, thisTID: thisNom}
						initT, okI := tmpCtx.lowerExprWithHint(p.Initializer(), pt, 0)
						// 単項コールバックの引数型で既定値の型変数を具体化する。
						if okI && c.arena.kinds[pt] == tkFunction && c.arena.dataB[pt] == 1 && c.arena.kinds[initT] == tkFunction && len(c.fnTypeParams[initT]) == 1 {
							tp := c.fnTypeParams[initT][0]
							if c.arena.dataB[initT] == 1 && c.arena.elems[c.arena.dataA[initT]] == tp && (c.arena.dataB[tp] == invalidIRID || c.arena.dataB[tp] == c.tUnknown) {
								initT = c.substType(initT, map[uint32]uint32{tp: c.arena.elems[c.arena.dataA[pt]]}, 0)
							}
						}
						if !okI || !c.arena.isSubtype(initT, pt, 32) {
							return false
						}
					}
				} else if p.Initializer() != nil {
					tmpCtx := &irFuncCtx{c: c, prog: &prog, vars: vars, nextSlot: &nextSlot, thisTID: thisNom}
					var ok bool
					pt, ok = tmpCtx.lowerExpr(p.Initializer(), 0)
					if !ok {
						return false
					}
				} else {
					return false
				}
				if p.QuestionToken() != nil && p.Initializer() == nil && pd.DotDotDotToken == nil {
					pt = c.addUnion(pt, c.tUndefined)
				}
				slot := nextSlot
				nextSlot++
				vars[p.Name().Text()] = &irVar{slot: slot, declTID: pt, flowTID: pt, mutable: true}
				pFlags := uint32(vfMutable)
				isParamProp := m.Kind == ast.KindConstructor && (hasModifier(p, ast.KindPrivateKeyword) || hasModifier(p, ast.KindPublicKeyword) || hasModifier(p, ast.KindProtectedKeyword) || hasModifier(p, ast.KindReadonlyKeyword))
				if !isParamProp && c.program.Options().NoUnusedParameters.IsTrue() && !strings.HasPrefix(p.Name().Text(), "_") {
					pFlags |= uint32(vfRequireUsed)
				}
				prog.emit(opDecl, slot, pt, (pt<<8)|pFlags)
			}
			ctx := &irFuncCtx{
				c:             c,
				prog:          &prog,
				vars:          vars,
				nextSlot:      &nextSlot,
				expectedRet:   expectedRet,
				isGenerator:   isGenMethod,
				expectedYield: expectedYield,
				isAsync:       isAsync,
				reqUse:        reqUse,
				inferRet:      inferRet,
				thisTID:       thisNom,
				superCtor:     info.baseCtor,
				inCtor:        m.Kind == ast.KindConstructor,
			}
			if !hasModifier(m, ast.KindStaticKeyword) {
				ctx.superMethods = info.superMethods
			}
			ok, stopped := ctx.lowerBlock(body.Statements(), 0)
			if !ok || (!inferRet && !stopped && !isGenMethod && expectedRet != c.tVoid && !c.arena.isSubtype(c.tUndefined, expectedRet, 32)) {
				irTrace(c.file, "class %s method failed (ok=%v stopped=%v)", info.name, ok, stopped)
				return false
			}
			if !prog.run(&c.arena, nextSlot, 32) {
				if irTraceEnabled {
					mName := "<ctor>"
					if m.Name() != nil && (ast.IsIdentifier(m.Name()) || m.Name().Kind == ast.KindPrivateIdentifier || m.Name().Kind == ast.KindStringLiteral) {
						mName = m.Name().Text()
					}
					for oi, k := range prog.opKinds {
						irTrace(c.file, "class %s.%s op[%d] k=%d a=%d b=%d c=%d",
							info.name, mName, oi, k, prog.opA[oi], prog.opB[oi], prog.opC[oi])
						if k == opCheckSubtype && !c.arena.isSubtype(prog.opA[oi], prog.opB[oi], 32) {
							a, b := prog.opA[oi], prog.opB[oi]
							irTrace(c.file, "  FAIL sub: %d(k=%d a=%d b=%d) not <: %d(k=%d a=%d b=%d)",
								a, c.arena.kinds[a], c.arena.dataA[a], c.arena.dataB[a],
								b, c.arena.kinds[b], c.arena.dataA[b], c.arena.dataB[b])
							if c.arena.kinds[b] == tkRecord {
								st, cnt := c.arena.dataA[b], c.arena.dataB[b]
								for pi := uint32(0); pi < cnt; pi++ {
									pk := c.arena.propKeys[st+pi]
									pt := c.arena.propTypes[st+pi]
									at, _, okA := c.arena.lookupProp(a, pk, 32)
									irTrace(c.file, "    prop %q: ok=%v at=%d(k=%d) pt=%d(k=%d) sub=%v",
										c.keyNames[pk], okA, at, c.arena.kinds[at], pt, c.arena.kinds[pt], okA && c.arena.isSubtype(at, pt, 32))
								}
							}
						} else if k == opDecl {
							initT := prog.opC[oi] >> 8
							declT := prog.opB[oi]
							if !c.arena.isSubtype(initT, declT, 32) {
								irTrace(c.file, "  FAIL decl[%d]: slot=%d init=%d(k=%d) not <: decl=%d(k=%d)",
									oi, prog.opA[oi], initT, c.arena.kinds[initT], declT, c.arena.kinds[declT])
							}
						} else if k == opAssign {
							slot := prog.opA[oi]
							rhs := prog.opB[oi]
							for dj := oi - 1; dj >= 0; dj-- {
								if prog.opKinds[dj] == opDecl && prog.opA[dj] == slot {
									if !c.arena.isSubtype(rhs, prog.opB[dj], 32) {
										irTrace(c.file, "  FAIL assign[%d]: slot=%d rhs=%d(k=%d) not <: decl=%d(k=%d)",
											oi, slot, rhs, c.arena.kinds[rhs], prog.opB[dj], c.arena.kinds[prog.opB[dj]])
									}
									break
								}
							}
						}
					}
					irTrace(c.file, "class %s.%s prog.run failed (nOps=%d nSlots=%d)", info.name, mName, len(prog.opKinds), nextSlot)
				}
				return false
			}
			if m.Kind == ast.KindMethodDeclaration && inferRet && len(ctx.inferredRet) > 0 && m.Name() != nil {
				infRet := c.addUnion(ctx.inferredRet...)
				if isAsync {
					infRet = c.internNominal("Promise", invalidIRID, infRet)
				}
				if kid, okK := c.memberKeyID(c.file, m.Name()); okK {
					for _, rec := range []uint32{info.instRec, info.privRec} {
						if mt, _, okM := c.arena.lookupProp(rec, kid, 8); okM && int(mt) < len(c.arena.kinds) && c.arena.kinds[mt] == tkFunction {
							c.arena.patchElem(c.arena.dataA[mt]+c.arena.dataB[mt], infRet)
						}
					}
				}
			}
			if m.Kind == ast.KindConstructor && len(uninitProps) > 0 {
				straightLine := true
				for _, st := range body.Statements() {
					if st.Kind == ast.KindIfStatement && straightLine {
						branch := st.AsIfStatement()
						left, right := straightLineAssignments(branch.ThenStatement), straightLineAssignments(branch.ElseStatement)
						for k := range left {
							if right[k] {
								delete(uninitProps, k)
							}
						}
					} else if key, ok := thisAssignment(st); ok {
						delete(uninitProps, key)
					}
					straightLine = straightLine && st.Kind == ast.KindExpressionStatement
				}
			}
			c.typeParamEnv = mPrevEnv
		}
	}
	if len(uninitProps) > 0 {
		return false
	}
	return true
}

// クラスと同名のインターフェースが先に宣言されていても、extendsでは値側を参照する。
func (c *irModuleChecker) importedBaseClass(name string) *ast.Node {
	d := c.imported[name]
	if d == nil || c.importTypeOnly[name] {
		return nil
	}
	if ast.IsClassDeclaration(d) {
		return d
	}
	file := c.importFile[name]
	if ast.IsInterfaceDeclaration(d) && file != nil && file.Symbol != nil && file.IsDeclarationFile && c.jsxAlias != nil {
		if sym := file.Symbol.Exports[d.Name().Text()]; sym != nil && len(sym.Declarations) == 2 {
			for _, item := range sym.Declarations {
				if ast.IsClassDeclaration(item) {
					return item
				}
			}
		}
	}
	return nil
}

// 途中で制御が移る可能性がある文以降の代入は保証しない。
func straightLineAssignments(st *ast.Node) map[string]bool {
	if st == nil {
		return nil
	}
	stmts := []*ast.Node{st}
	if st.Kind == ast.KindBlock {
		stmts = st.Statements()
	}
	keys := map[string]bool{}
	for _, stmt := range stmts {
		if stmt.Kind != ast.KindExpressionStatement {
			break
		}
		if k, ok := thisAssignment(stmt); ok {
			keys[k] = true
		}
	}
	return keys
}

func thisAssignment(st *ast.Node) (string, bool) {
	if st.Kind == ast.KindExpressionStatement && ast.IsBinaryExpression(st.Expression()) {
		be := st.Expression().AsBinaryExpression()
		if be.OperatorToken.Kind == ast.KindEqualsToken && ast.IsElementAccessExpression(be.Left) {
			ea := be.Left.AsElementAccessExpression()
			if ea.Expression.Kind == ast.KindThisKeyword && ast.IsStringLiteral(ea.ArgumentExpression) {
				return ea.ArgumentExpression.Text(), true
			}
		}
		if be.OperatorToken.Kind == ast.KindEqualsToken && ast.IsPropertyAccessExpression(be.Left) {
			pa := be.Left.AsPropertyAccessExpression()
			if pa.Expression.Kind == ast.KindThisKeyword && pa.Name() != nil {
				return pa.Name().Text(), true
			}
		}
	}
	return "", false
}
