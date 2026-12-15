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
	// 巨大な再帰型の展開で外部の型が名目型に省略される前に、直接呼ぶ関数の引数型を解決する。
	var visit func(*ast.Node) bool
	visit = func(n *ast.Node) bool {
		if ast.IsCallExpression(n) && ast.IsIdentifier(n.Expression()) {
			name := n.Expression().Text()
			if d := c.imported[name]; d != nil && d.Kind == ast.KindFunctionDeclaration && len(d.TypeParameters()) == 0 && len(d.Parameters()) == 1 && d.Parameters()[0].Type() != nil {
				param := d.Parameters()[0]
				if (param.Type().Kind == ast.KindTypeReference && len(param.Type().TypeArguments()) > 0) || (param.AsParameterDeclaration().DotDotDotToken != nil && param.Type().Kind == ast.KindUnionType) {
					c.resolveDeclValueType(c.importFile[name], d)
				}
			}
		}
		return n.ForEachChild(visit)
	}
	cls.ForEachChild(visit)
	if len(cls.TypeParameters()) > 0 {
		if _, active := c.resolving[cls]; !active {
			ph := c.internNominal(name, c.tObject, invalidIRID)
			c.resolving[cls] = ph
			defer delete(c.resolving, cls)
		}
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
		} else if bName == "Map" {
			kt, vt := c.tAny, c.tAny
			if len(ext.TypeArguments()) == 2 {
				if k, ok1 := c.lowerTypeNode(c.file, ext.TypeArguments()[0], 0); ok1 {
					if v, ok2 := c.lowerTypeNode(c.file, ext.TypeArguments()[1], 0); ok2 {
						kt, vt = k, v
					}
				}
			}
			entryTupleSt := uint32(len(c.arena.elems))
			c.arena.elems = append(c.arena.elems, kt, vt)
			entryTuple := c.arena.addNode(tkTuple, 0, 0, entryTupleSt, 2)
			mkIter := func(tArg uint32) uint32 {
				resT := c.addUnion(
					c.addRecord([]string{"done", "value"}, []uint32{c.addBoolLiteral(false), tArg}, []uint8{flagOptional, 0}),
					c.addRecord([]string{"done", "value"}, []uint32{c.addBoolLiteral(true), c.tAny}, []uint8{0, 0}),
				)
				itNom := c.internNominal("IterableIterator", invalidIRID, tArg)
				c.arena.addFlags(itNom, flagAlias)
				itRec := c.addRecord(
					[]string{"next", "return", "throw", "sym:Symbol.iterator"},
					[]uint32{
						c.addFuncType([]uint32{c.tAny}, 0, resT, true),
						c.addFuncType([]uint32{c.tAny}, 0, resT, false),
						c.addFuncType([]uint32{c.tAny}, 0, resT, false),
						c.addFuncType(nil, 0, itNom, false),
					},
					[]uint8{0, flagOptional, flagOptional, 0},
				)
				c.arena.patchDataB(itNom, itRec)
				return itNom
			}
			baseNom = c.internNominal("Map", c.addRecord(
				[]string{"size", "get", "set", "has", "delete", "clear", "entries", "keys", "values", "forEach"},
				[]uint32{
					c.tNumber,
					c.addFuncType([]uint32{kt}, 1, c.addUnion(vt, c.tUndefined), false),
					c.addFuncType([]uint32{kt, vt}, 2, c.tObject, false),
					c.addFuncType([]uint32{kt}, 1, c.tBoolean, false),
					c.addFuncType([]uint32{kt}, 1, c.tBoolean, false),
					c.addFuncType(nil, 0, c.tVoid, false),
					c.addFuncType(nil, 0, mkIter(entryTuple), false),
					c.addFuncType(nil, 0, mkIter(kt), false),
					c.addFuncType(nil, 0, mkIter(vt), false),
					c.addFuncType([]uint32{c.addFuncType([]uint32{vt, kt, c.tAny}, 0, c.tVoid, false), c.tAny}, 1, c.tVoid, false),
				},
				[]uint8{flagReadonly, 0, 0, 0, 0, 0, 0, 0, 0, 0},
			), entryTuple)
			baseCtor = c.addFuncType([]uint32{c.tAny}, 0, baseNom, false)
		} else if bName == "Set" {
			et := c.tAny
			if len(ext.TypeArguments()) == 1 {
				if e, ok1 := c.lowerTypeNode(c.file, ext.TypeArguments()[0], 0); ok1 {
					et = e
				}
			}
			entryTupleSt := uint32(len(c.arena.elems))
			c.arena.elems = append(c.arena.elems, et, et)
			entryTuple := c.arena.addNode(tkTuple, 0, 0, entryTupleSt, 2)
			mkIter := func(tArg uint32) uint32 {
				resT := c.addUnion(
					c.addRecord([]string{"done", "value"}, []uint32{c.addBoolLiteral(false), tArg}, []uint8{flagOptional, 0}),
					c.addRecord([]string{"done", "value"}, []uint32{c.addBoolLiteral(true), c.tAny}, []uint8{0, 0}),
				)
				itNom := c.internNominal("IterableIterator", invalidIRID, tArg)
				c.arena.addFlags(itNom, flagAlias)
				itRec := c.addRecord(
					[]string{"next", "return", "throw", "sym:Symbol.iterator"},
					[]uint32{
						c.addFuncType([]uint32{c.tAny}, 0, resT, true),
						c.addFuncType([]uint32{c.tAny}, 0, resT, false),
						c.addFuncType([]uint32{c.tAny}, 0, resT, false),
						c.addFuncType(nil, 0, itNom, false),
					},
					[]uint8{0, flagOptional, flagOptional, 0},
				)
				c.arena.patchDataB(itNom, itRec)
				return itNom
			}
			baseNom = c.internNominal("Set", c.addRecord(
				[]string{"size", "add", "has", "delete", "clear", "entries", "keys", "values", "forEach"},
				[]uint32{
					c.tNumber,
					c.addFuncType([]uint32{et}, 1, c.tObject, false),
					c.addFuncType([]uint32{et}, 1, c.tBoolean, false),
					c.addFuncType([]uint32{et}, 1, c.tBoolean, false),
					c.addFuncType(nil, 0, c.tVoid, false),
					c.addFuncType(nil, 0, mkIter(entryTuple), false),
					c.addFuncType(nil, 0, mkIter(et), false),
					c.addFuncType(nil, 0, mkIter(et), false),
					c.addFuncType([]uint32{c.addFuncType([]uint32{et, et, c.tAny}, 0, c.tVoid, false), c.tAny}, 1, c.tVoid, false),
				},
				[]uint8{flagReadonly, 0, 0, 0, 0, 0, 0, 0, 0},
			), et)
			baseCtor = c.addFuncType([]uint32{c.tAny}, 0, baseNom, false)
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
	declaredMethods := map[uint32]bool{}
	methodHasOverload := map[uint32]bool{}
	var selfMethods map[uint32]*ast.Node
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
				case ast.KindGetAccessor:
					ga := m.AsGetAccessorDeclaration()
					if ga.Type != nil {
						if pt, okP := c.lowerTypeNode(c.file, ga.Type, 0); okP {
							statKeys = append(statKeys, c.internKey(sn))
							statTIDs = append(statTIDs, pt)
							statFlags = append(statFlags, flagReadonly)
						}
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
			returnsSelf := c.arena.kinds[ft] == tkFunction && (c.arena.elems[c.arena.dataA[ft]+c.arena.dataB[ft]] == nomTID || c.arena.elems[c.arena.dataA[ft]+c.arena.dataB[ft]] == classThis)
			if !isPriv && returnsSelf && retNode != nil && retNode.Kind == ast.KindTypeReference {
				if selfMethods == nil {
					selfMethods = make(map[uint32]*ast.Node)
				}
				selfMethods[ft] = m
			}
			if baseMT, overrides := baseMembers[kid]; overrides && !methodHasOverload[kid] {
				if returnsSelf {
					selfOverrides = append(selfOverrides, [2]uint32{ft, baseMT})
				} else if !c.arena.isSubtype(ft, baseMT, 32) {
					irTrace(c.file, "class %s method %s override failed: %d(k=%d) not <: %d(k=%d)", name, c.keyNames[kid], ft, c.arena.kinds[ft], baseMT, c.arena.kinds[baseMT])
					return false
				}
			}
			// 継承したシグネチャは最初のオーバーライドで置き換え、同じクラスのオーバーロードだけを合成する。
			merge := declaredMethods[kid]
			declaredMethods[kid] = true
			addMember(&privKeys, &privTIDs, &privFlags, privSeen, kid, ft, 0, merge)
			if !isPriv {
				addMember(&pubKeys, &pubTIDs, &pubFlags, pubSeen, kid, ft, 0, merge)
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
					if !ast.IsIdentifier(pa.Name()) && pa.Name().Kind != ast.KindPrivateIdentifier {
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
			private := ga.Name().Kind == ast.KindPrivateIdentifier
			kid, okK := c.memberKeyID(c.file, ga.Name())
			if private {
				kid, okK = c.internKey(ga.Name().Text()), true
			}
			if !okK {
				return false
			}
			addMember(&privKeys, &privTIDs, &privFlags, privSeen, kid, pt, flagReadonly, false)
			if !private && !hasModifier(m, ast.KindPrivateKeyword) {
				addMember(&pubKeys, &pubTIDs, &pubFlags, pubSeen, kid, pt, flagReadonly, false)
			}
		case ast.KindSetAccessor:
			sa := m.AsSetAccessorDeclaration()
			if sa.Name() == nil {
				return false
			}
			private := sa.Name().Kind == ast.KindPrivateIdentifier
			kid, okK := c.memberKeyID(c.file, sa.Name())
			if private {
				kid, okK = c.internKey(sa.Name().Text()), true
			}
			if !okK {
				return false
			}
			if idx, exists := privSeen[kid]; exists {
				privFlags[idx] &^= flagReadonly
			}
			if idx, exists := pubSeen[kid]; exists && !private {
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
		if !okImpl && c.arena.kinds[ifaceTID] == tkIntersection {
			ist, icnt := c.arena.dataA[ifaceTID], c.arena.dataB[ifaceTID]
			allOK := icnt > 0
			for ii := uint32(0); ii < icnt; ii++ {
				em := c.arena.elems[ist+ii]
				if c.arena.isSubtype(instRec, em, 32) {
					continue
				}
				if int(em) < len(c.arena.kinds) && c.arena.kinds[em] == tkNominal && c.arena.dataB[em] == invalidIRID && c.nominals["Promise"] != 0 && c.arena.dataA[em] == c.nominals["Promise"] {
					thenT, _, okT := c.arena.lookupProp(instRec, c.internKey("then"), 16)
					catchT, _, okC := c.arena.lookupProp(instRec, c.internKey("catch"), 16)
					finT, _, okF := c.arena.lookupProp(instRec, c.internKey("finally"), 16)
					if okT && okC && okF &&
						int(thenT) < len(c.arena.kinds) && c.arena.kinds[thenT] == tkFunction &&
						int(catchT) < len(c.arena.kinds) && c.arena.kinds[catchT] == tkFunction &&
						int(finT) < len(c.arena.kinds) && c.arena.kinds[finT] == tkFunction {
						instRec = c.addIntersection(instRec, em)
						c.arena.patchDataB(nomTID, instRec)
						c.arena.addFlags(nomTID, flagAlias)
						continue
					}
				}
				allOK = false
				break
			}
			okImpl = allOK
		}
		if !okImpl && c.arena.kinds[ifaceTID] == tkRecord {
			proof := classMethodProof{irModuleChecker: c, self: nomTID, methods: selfMethods, active: make(map[uint32]bool)}
			okImpl = proof.checkClassMethods(ifaceTID)
		}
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
			if baseClassName == "Map" || baseClassName == "Set" {
				privRec = c.addIntersection(privRec, baseNom)
			}
		}
		for _, ifaceTID := range implIfaces {
			baseWithImpls = c.addIntersection(baseWithImpls, ifaceTID)
		}
		c.arena.patchDataB(nomTID, baseWithImpls)
	}

	// 自クラスを返すメソッドは継承元が確定してから照合する。
	for _, key := range privKeys {
		if base, ok := baseMembers[key]; ok && declaredMethods[key] && methodHasOverload[key] {
			selfOverrides = append(selfOverrides, [2]uint32{privTIDs[privSeen[key]], base})
		}
	}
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
	if strictPropInit && !hasModifier(cls, ast.KindDeclareKeyword) {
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
	// 呼び出し側の検査前に非公開メソッドの戻り値を確定する。
	var methods, others []*ast.Node
	for _, m := range cls.Members() {
		if m.Kind == ast.KindMethodDeclaration && m.Type() == nil && m.Name() != nil && m.Name().Kind == ast.KindPrivateIdentifier && !hasModifier(m, ast.KindStaticKeyword) {
			methods = append(methods, m)
		} else {
			others = append(others, m)
		}
	}
	for _, m := range append(methods, others...) {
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
				if !c.runProgram(&prog, nextSlot, 32) {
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
				if p.Name().Kind == ast.KindObjectBindingPattern && p.QuestionToken() == nil {
					if p.Type() == nil && len(p.Name().AsBindingPattern().Elements.Nodes) == 0 && p.Initializer() == nil {
						continue
					}
					if p.Type() == nil {
						return false
					}
					pt, ok := c.lowerTypeNode(c.file, p.Type(), 0)
					tmp := &irFuncCtx{c: c, prog: &prog, vars: vars, nextSlot: &nextSlot, thisTID: thisNom}
					if !ok {
						return false
					}
					if p.Initializer() != nil {
						initT, okI := tmp.lowerExprWithHint(p.Initializer(), pt, 0)
						if !okI || !c.arena.isSubtype(initT, pt, 32) {
							return false
						}
					}
					if !tmp.bindPattern(p.Name(), pt, true, 0) {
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
			prevVars := c.currentFuncVars
			c.currentFuncVars = vars
			ok, stopped := ctx.lowerBlock(body.Statements(), 0)
			c.currentFuncVars = prevVars
			if !ok || (!inferRet && !stopped && !isGenMethod && expectedRet != c.tVoid && !c.arena.isSubtype(c.tUndefined, expectedRet, 32)) {
				irTrace(c.file, "class %s method failed (ok=%v stopped=%v)", info.name, ok, stopped)
				return false
			}
			if !c.runProgram(&prog, nextSlot, 32) {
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
							c.traceRecDiff(a, b, 0)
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
				kid, okK := c.memberKeyID(c.file, m.Name())
				if m.Name().Kind == ast.KindPrivateIdentifier {
					kid, okK = c.internKey(m.Name().Text()), true
				}
				if okK {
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

// 再帰展開で戻り値の型引数が仮ノードに集約された場合は、宣言元の環境で再評価する。
func (c *irModuleChecker) classMethodTarget(iface, key, fn uint32) (uint32, bool) {
	a := &c.arena
	if a.kinds[fn] == tkIntersection {
		var parts []uint32
		for _, t := range a.elems[a.dataA[fn] : a.dataA[fn]+a.dataB[fn]] {
			v, ok := c.classMethodTarget(iface, key, t)
			if !ok {
				return 0, false
			}
			parts = append(parts, v)
		}
		return c.addIntersection(parts...), true
	}
	inst := c.interfaceInstanceAt(iface)
	if inst.decl == nil || len(inst.args) != len(inst.decl.TypeParameters()) || a.kinds[fn] != tkFunction || a.flags[fn]&flagMethod == 0 {
		return 0, false
	}
	ret := a.elems[a.dataA[fn]+a.dataB[fn]]
	if a.kinds[ret] != tkNominal || a.dataB[ret] != iface || c.interfaceInstanceAt(ret).decl != inst.decl {
		return 0, false
	}
	var method *ast.Node
	for _, m := range inst.decl.Members() {
		if m.Kind == ast.KindMethodSignature && ast.IsIdentifier(m.Name()) && m.Name().Text() == c.keyNames[key] {
			if origin, ok := c.methodOrigin[fn]; ok && origin.node != m {
				continue
			}
			if method != nil {
				return 0, false
			}
			method = m
		}
	}
	if method == nil || method.Type() == nil || method.Type().Kind != ast.KindTypeReference {
		return 0, false
	}
	prev, prevThis, prevPH := c.typeParamEnv, c.currentThisTID, c.currentThisPH
	defer func() { c.typeParamEnv, c.currentThisTID, c.currentThisPH = prev, prevThis, prevPH }()
	c.typeParamEnv = make(map[string]uint32, len(inst.args))
	for i, tp := range inst.decl.TypeParameters() {
		c.typeParamEnv[tp.Name().Text()] = inst.args[i]
	}
	c.currentThisTID, c.currentThisPH = ret, ret
	fresh, ok := c.lowerSignatureType(ast.GetSourceFileOfNode(method), method, method.Type(), 0)
	if !ok || a.kinds[fresh] != tkFunction {
		return 0, false
	}
	result := a.elems[a.dataA[fresh]+a.dataB[fresh]]
	return fresh, c.interfaceInstanceAt(result).decl == inst.decl
}

// 比較中の組は常に同じクラスの公開レコードと具体化済みのインターフェース。
type classMethodProof struct {
	*irModuleChecker
	self    uint32
	methods map[uint32]*ast.Node
	active  map[uint32]bool
}

func (c *classMethodProof) checkClassMethods(dst uint32) bool {
	active := c.active
	src := c.arena.dataB[c.self]
	// 引数の照合を終えた自己戻り値からだけ再入する。別の具体化は別の型IDとして全メンバーを検査する。
	if active[dst] {
		return true
	}
	if len(active) >= 12 || c.interfaceInstanceAt(dst).decl == nil {
		return false
	}
	active[dst] = true
	defer delete(active, dst)
	a := &c.arena
	start, n := a.dataA[dst], a.dataB[dst]
	var types []uint32
	for i := uint32(0); i < n; i++ {
		key, target := a.propKeys[start+i], a.propTypes[start+i]
		actual, _, ok := a.lookupProp(src, key, 32)
		if !ok || a.isSubtype(actual, target, 32) {
			continue
		}
		fresh, ok := c.classMethodTarget(dst, key, target)
		if !ok || !a.isSubtype(actual, fresh, 32) {
			if ok {
				target = fresh
			}
			if !c.classOverloads(actual, target, 0) {
				return false
			}
			// ここまでで証明したメソッドだけを置換し、必須性などレコード全体の条件も再検査する。
			fresh = actual
		}
		if types == nil {
			types = append([]uint32(nil), a.propTypes[start:start+n]...)
		}
		types[i] = fresh
	}
	return types != nil && a.isSubtype(src, c.addRecordKeys(a.propKeys[start:start+n], types, a.propFlags[start:start+n]), 32)
}

// 要求側の各シグネチャについて、実装側に適合する候補が少なくとも1つ必要。
func (c *classMethodProof) classOverloads(src, dst uint32, depth int) bool {
	a := &c.arena
	if depth > 24 {
		return false
	}
	if a.kinds[dst] == tkIntersection {
		x, n := a.dataA[dst], a.dataB[dst]
		for _, t := range a.elems[x : x+n] {
			if !c.classOverloads(src, t, depth+1) {
				return false
			}
		}
		return n > 0
	}
	if a.kinds[src] == tkIntersection {
		x, n := a.dataA[src], a.dataB[src]
		for _, t := range a.elems[x : x+n] {
			if c.classOverloads(t, dst, depth+1) {
				return true
			}
		}
		return false
	}
	if a.kinds[src] != tkFunction || a.kinds[dst] != tkFunction || a.flags[src]&flagMethod == 0 || a.flags[dst]&flagMethod == 0 {
		return false
	}
	if a.isSubtype(src, dst, 32) {
		return true
	}
	x, n := a.dataA[src], a.dataB[src]
	y, m := a.dataA[dst], a.dataB[dst]
	method := c.methods[src]
	st, dt := c.fnTypeParams[src], c.fnTypeParams[dst]
	// TypeScriptのsignaturesRelatedToと同じく、オーバーロードの候補比較時だけメソッド固有の型引数を消去する。
	if depth > 0 && (len(st) != 0 || len(dt) != 0) {
		src = c.eraseOverload(src, method != nil)
		dst = c.eraseOverload(dst, method != nil)
		if a.isSubtype(src, dst, 32) {
			return true
		}
		x, n = a.dataA[src], a.dataB[src]
		y, m = a.dataA[dst], a.dataB[dst]
	} else if len(st) > 0 {
		subst := map[uint32]uint32{}
		for i, t := range st {
			var arg uint32
			if len(dt) == len(st) {
				arg = dt[i]
			} else {
				for j := uint32(0); j < n && j < m; j++ {
					from, to := a.elems[x+j], a.elems[y+j]
					if a.kinds[from] == tkArray && a.kinds[to] == tkArray {
						from, to = a.dataA[from], a.dataA[to]
					}
					if from == t {
						arg = to
						break
					}
				}
				if arg == 0 {
					return false
				}
			}
			subst[t] = arg
		}
		for _, t := range st {
			if con := a.dataB[t]; con != invalidIRID && !a.isSubtype(subst[t], c.substType(con, subst, 0), 32) {
				return false
			}
		}
		src = c.substType(src, subst, 0)
		if a.isSubtype(src, dst, 32) {
			return true
		}
		x, n = a.dataA[src], a.dataB[src]
	}
	if method == nil || a.elems[x+n] != c.self {
		return false
	}
	want := a.elems[y+m]
	if a.kinds[want] == tkNominal && a.flags[want]&flagAlias != 0 {
		want = a.dataB[want]
	}
	if int(want) >= len(a.kinds) || a.kinds[want] != tkRecord {
		return false
	}
	sig := c.addFuncType(a.elems[x:x+n], a.masks[src], a.elems[y+m], a.flags[src]&flagRest != 0)
	a.addFlags(sig, flagMethod)
	if !a.isSubtype(sig, dst, 32) {
		return false
	}
	return c.stableSelfMethods(method, want) && c.checkClassMethods(want)
}

func (c *classMethodProof) eraseOverload(fn uint32, recursive bool) uint32 {
	tps := c.fnTypeParams[fn]
	if len(tps) == 0 {
		return fn
	}
	subst := make(map[uint32]uint32, len(tps))
	for _, tp := range tps {
		subst[tp] = c.tAny
	}
	if !recursive {
		return c.substType(fn, subst, 0)
	}
	// 自己戻り値は元の型IDで再帰検証する。置換で別のレコードを作ると再入を検出できない。
	a := &c.arena
	start, count := a.dataA[fn], a.dataB[fn]
	params := make([]uint32, count)
	for i := range params {
		params[i] = c.substType(a.elems[start+uint32(i)], subst, 0)
	}
	sig := c.addFuncType(params, a.masks[fn], a.elems[start+count], a.flags[fn]&flagRest != 0)
	a.addFlags(sig, flagMethod)
	return sig
}

// 自クラスの再帰参照は型引数を共有する。戻り値で変化する型引数に照合対象のメンバーが依存する場合は、この仮ノードを再利用できない。
func (c *classMethodProof) stableSelfMethods(method *ast.Node, want uint32) bool {
	tps, args := method.Parent.TypeParameters(), method.Type().TypeArguments()
	if len(tps) != len(args) {
		return false
	}
	changed := map[uint32]bool{}
	for i, tp := range tps {
		name := tp.Name().Text()
		if args[i].Kind == ast.KindTypeReference && ast.IsIdentifier(args[i].AsTypeReferenceNode().TypeName) && args[i].AsTypeReferenceNode().TypeName.Text() == name && len(args[i].TypeArguments()) == 0 {
			for _, own := range method.TypeParameters() {
				if own.Name().Text() == name {
					return false
				}
			}
			continue
		}
		id, ok := c.typeParamEnv[name]
		if !ok {
			return false
		}
		changed[id] = true
	}
	if len(changed) == 0 {
		return true
	}
	a := &c.arena
	x, n := a.dataA[want], a.dataB[want]
	var pending []uint32
	for _, k := range a.propKeys[x : x+n] {
		t, _, ok := a.lookupProp(a.dataB[c.self], k, 32)
		if !ok {
			return false
		}
		pending = append(pending, t)
	}
	// 型IDは連番なので、訪問済み集合をアリーナの大きさに合わせて確保する。
	seen := make([]uint64, (len(a.kinds)+63)/64)
	for len(pending) > 0 {
		t := pending[len(pending)-1]
		pending = pending[:len(pending)-1]
		if t == c.self || t == invalidIRID {
			continue
		}
		if int(t) >= len(a.kinds) {
			return false
		}
		bit := uint64(1) << (t % 64)
		if seen[t/64]&bit != 0 {
			continue
		}
		if changed[t] {
			return false
		}
		seen[t/64] |= bit
		start, count := a.dataA[t], a.dataB[t]
		switch a.kinds[t] {
		case tkTypeParam:
			pending = append(pending, count)
		case tkNominal:
			pending = append(pending, uint32(a.masks[t]), count)
		case tkArray:
			pending = append(pending, start)
		case tkRecord:
			pending = append(pending, a.propTypes[start:start+count]...)
		case tkFunction:
			pending = append(pending, c.fnTypeParams[t]...)
			pending = append(pending, a.elems[start+count])
			fallthrough
		case tkUnion, tkIntersection, tkTuple:
			pending = append(pending, a.elems[start:start+count]...)
		case tkAny, tkUnknown, tkNever, tkPrim, tkLiteral:
		default:
			return false
		}
	}
	return true
}
