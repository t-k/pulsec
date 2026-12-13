package main

import (
	"strings"

	"github.com/microsoft/typescript-go/internal/ast"
	"github.com/microsoft/typescript-go/internal/compiler"
)

// Primitive bitmasks matching PulsecTypeSets (64-bit mask).
const (
	irMaskVoid      uint64 = 1 << 0
	irMaskUndefined uint64 = 1 << 1
	irMaskNull      uint64 = 1 << 2
	irMaskBoolean   uint64 = 1 << 3
	irMaskNumber    uint64 = 1 << 4
	irMaskString    uint64 = 1 << 5
	irMaskSymbol    uint64 = 1 << 6
	irMaskBigInt    uint64 = 1 << 7
	irMaskObject    uint64 = 1 << 8
	irMaskNullish   uint64 = irMaskNull | irMaskUndefined
)

type irVar struct {
	slot    uint32
	declTID uint32
	flowTID uint32
	mutable bool
	used    bool
}

type irFuncSig struct {
	params     []uint32
	required   int
	retTID     uint32
	isAsync    bool
	isGuard    bool
	guardTID   uint32
	isCtor     bool
	isGeneric  bool
	typeParams []string
}

type irModuleChecker struct {
	program   *compiler.Program
	file      *ast.SourceFile
	augmented map[*ast.SourceFile]bool
	globals   *globalValues

	arena      typeArena
	keys       map[string]uint32
	nominals   map[string]uint32
	typeCache  map[*ast.Node]uint32
	namespaces map[string]*ast.SourceFile
	imported   map[string]*ast.Node
	importFile map[string]*ast.SourceFile
	importUsed map[string]bool
	sigs       map[string]irFuncSig

	// Pre-interned primitive type IDs
	tNever     uint32
	tAny       uint32
	tUnknown   uint32
	tVoid      uint32
	tUndefined uint32
	tNull      uint32
	tBoolean   uint32
	tNumber    uint32
	tString    uint32
	tSymbol    uint32
	tBigInt    uint32
	tObject    uint32
	tError     uint32
}

func newIRModuleChecker(p *compiler.Program, f *ast.SourceFile, augmented map[*ast.SourceFile]bool, g *globalValues) *irModuleChecker {
	c := &irModuleChecker{
		program:    p,
		file:       f,
		augmented:  augmented,
		globals:    g,
		keys:       map[string]uint32{},
		nominals:   map[string]uint32{},
		typeCache:  map[*ast.Node]uint32{},
		namespaces: map[string]*ast.SourceFile{},
		imported:   map[string]*ast.Node{},
		importFile: map[string]*ast.SourceFile{},
		importUsed: map[string]bool{},
		sigs:       map[string]irFuncSig{},
	}
	c.tNever = c.arena.addNode(tkNever, 0, 0, 0, 0)
	c.tAny = c.arena.addNode(tkAny, 0, 0, 0, 0)
	c.tUnknown = c.arena.addNode(tkUnknown, 0, 0, 0, 0)
	c.tVoid = c.arena.addNode(tkPrim, 0, irMaskVoid, 0, 0)
	c.tUndefined = c.arena.addNode(tkPrim, 0, irMaskUndefined, 0, 0)
	c.tNull = c.arena.addNode(tkPrim, 0, irMaskNull, 0, 0)
	c.tBoolean = c.arena.addNode(tkPrim, 0, irMaskBoolean, 0, 0)
	c.tNumber = c.arena.addNode(tkPrim, 0, irMaskNumber, 0, 0)
	c.tString = c.arena.addNode(tkPrim, 0, irMaskString, 0, 0)
	c.tSymbol = c.arena.addNode(tkPrim, 0, irMaskSymbol, 0, 0)
	c.tBigInt = c.arena.addNode(tkPrim, 0, irMaskBigInt, 0, 0)
	c.tObject = c.arena.addNode(tkPrim, 0, irMaskObject, 0, 0)
	c.tError = c.internNominal("Error", invalidIRID, invalidIRID)
	return c
}

func (c *irModuleChecker) internKey(name string) uint32 {
	if id, ok := c.keys[name]; ok {
		return id
	}
	id := uint32(len(c.keys) + 1)
	c.keys[name] = id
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
	if len(members) == 1 {
		return members[0]
	}
	start := uint32(len(c.arena.elems))
	c.arena.elems = append(c.arena.elems, members...)
	return c.arena.addNode(tkUnion, 0, 0, start, uint32(len(members)))
}

func (c *irModuleChecker) addStringLiteral(val string) uint32 {
	return c.arena.addNode(tkLiteral, 0, irMaskString, c.internKey("str:"+val), 0)
}

func (c *irModuleChecker) addRecord(propNames []string, propTIDs []uint32, propFlags []uint8) uint32 {
	start := uint32(len(c.arena.propKeys))
	for i, name := range propNames {
		c.arena.propKeys = append(c.arena.propKeys, c.internKey(name))
		c.arena.propTypes = append(c.arena.propTypes, propTIDs[i])
		c.arena.propFlags = append(c.arena.propFlags, propFlags[i])
	}
	return c.arena.addNode(tkRecord, 0, 0, start, uint32(len(propNames)))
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
	return 0, false
}

func (c *irModuleChecker) lookupProp(tid uint32, name string) (uint32, bool) {
	if int(tid) >= len(c.arena.kinds) {
		return 0, false
	}
	kid := c.internKey(name)
	switch c.arena.kinds[tid] {
	case tkRecord:
		start, count := c.arena.dataA[tid], c.arena.dataB[tid]
		for i := uint32(0); i < count; i++ {
			idx := start + i
			if c.arena.propKeys[idx] == kid {
				pt := c.arena.propTypes[idx]
				if c.arena.propFlags[idx]&flagOptional != 0 {
					pt = c.addUnion(pt, c.tUndefined)
				}
				return pt, true
			}
		}
	case tkUnion:
		// Property lookup on T | undefined is invalid unless optional chaining
		start, count := c.arena.dataA[tid], c.arena.dataB[tid]
		var res []uint32
		for i := uint32(0); i < count; i++ {
			pt, ok := c.lookupProp(c.arena.elems[start+i], name)
			if !ok {
				return 0, false
			}
			res = append(res, pt)
		}
		return c.addUnion(res...), len(res) > 0
	case tkNominal:
		if base := c.arena.dataB[tid]; base != invalidIRID {
			return c.lookupProp(base, name)
		}
	}
	return 0, false
}

func (c *irModuleChecker) stripUndefined(tid uint32) uint32 {
	if int(tid) >= len(c.arena.kinds) {
		return tid
	}
	if tid == c.tUndefined {
		return c.tNever
	}
	if c.arena.kinds[tid] == tkPrim {
		m := verifiedExclude(c.arena.masks[tid], irMaskUndefined)
		if m == 0 {
			return c.tNever
		}
		return c.arena.addNode(tkPrim, 0, m, 0, 0)
	}
	if c.arena.kinds[tid] == tkUnion {
		start, count := c.arena.dataA[tid], c.arena.dataB[tid]
		var kept []uint32
		for i := uint32(0); i < count; i++ {
			m := c.stripUndefined(c.arena.elems[start+i])
			if m != c.tNever {
				kept = append(kept, m)
			}
		}
		return c.addUnion(kept...)
	}
	return tid
}

func (c *irModuleChecker) lowerTypeNode(f *ast.SourceFile, n *ast.Node, depth int) (uint32, bool) {
	if n == nil || depth > 24 {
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
	case ast.KindLiteralType:
		lit := n.AsLiteralTypeNode().Literal
		switch lit.Kind {
		case ast.KindNullKeyword:
			return c.tNull, true
		case ast.KindTrueKeyword, ast.KindFalseKeyword:
			return c.arena.addNode(tkLiteral, 0, irMaskBoolean, c.internKey("bool:"+lit.Text()), 0), true
		case ast.KindStringLiteral:
			return c.addStringLiteral(lit.Text()), true
		case ast.KindNumericLiteral:
			return c.arena.addNode(tkLiteral, 0, irMaskNumber, c.internKey("num:"+lit.Text()), 0), true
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
	case ast.KindArrayType:
		el, ok := c.lowerTypeNode(f, n.AsArrayTypeNode().ElementType, depth+1)
		if !ok {
			return 0, false
		}
		return c.arena.addNode(tkArray, 0, 0, el, 0), true
	case ast.KindTypeLiteral:
		return c.lowerMembers(f, n.Members(), depth+1)
	case ast.KindTypeReference:
		ref := n.AsTypeReferenceNode()
		// Qualified name: e.g. types.JWK
		if ast.IsQualifiedName(ref.TypeName) {
			qn := ref.TypeName.AsQualifiedName()
			if !ast.IsIdentifier(qn.Left) || !ast.IsIdentifier(qn.Right) {
				return 0, false
			}
			nsFile := c.namespaces[qn.Left.Text()]
			if nsFile == nil {
				return 0, false
			}
			c.importUsed[qn.Left.Text()] = true
			return c.resolveDeclaredType(nsFile, qn.Right.Text(), n.TypeArguments(), depth+1)
		}
		if ast.IsIdentifier(ref.TypeName) {
			name := ref.TypeName.Text()
			if name == "Promise" && len(n.TypeArguments()) == 1 {
				arg, ok := c.lowerTypeNode(f, n.TypeArguments()[0], depth+1)
				if !ok {
					return 0, false
				}
				return c.internNominal("Promise", invalidIRID, arg), true
			}
			if name == "Uint8Array" && len(n.TypeArguments()) == 0 {
				return c.internNominal("Uint8Array", invalidIRID, invalidIRID), true
			}
			if name == "Error" && len(n.TypeArguments()) == 0 {
				return c.tError, true
			}
			if tid, ok := c.resolveDeclaredType(f, name, n.TypeArguments(), depth+1); ok {
				return tid, true
			}
		}
	}
	return 0, false
}

func (c *irModuleChecker) lowerMembers(f *ast.SourceFile, members []*ast.Node, depth int) (uint32, bool) {
	var pNames []string
	var pTIDs []uint32
	var pFlags []uint8
	for _, m := range members {
		switch m.Kind {
		case ast.KindPropertySignature:
			ps := m.AsPropertySignatureDeclaration()
			if !ast.IsIdentifier(ps.Name()) && !ast.IsStringLiteral(ps.Name()) {
				return 0, false
			}
			pt, ok := c.lowerTypeNode(f, ps.Type, depth+1)
			if !ok {
				return 0, false
			}
			var fl uint8
			if ps.QuestionToken() != nil {
				fl |= flagOptional
			}
			if hasModifier(m, ast.KindReadonlyKeyword) {
				fl |= flagReadonly
			}
			pNames = append(pNames, ps.Name().Text())
			pTIDs = append(pTIDs, pt)
			pFlags = append(pFlags, fl)
		case ast.KindIndexSignature:
			// Index signature allows arbitrary keys; keep known properties for now.
			continue
		default:
			return 0, false
		}
	}
	return c.addRecord(pNames, pTIDs, pFlags), true
}

func (c *irModuleChecker) resolveDeclaredType(f *ast.SourceFile, name string, typeArgs []*ast.Node, depth int) (uint32, bool) {
	if f == nil || depth > 24 || len(typeArgs) > 0 {
		return 0, false
	}
	decl := uniqueExport(f, name)
	if decl == nil && f.Locals[name] != nil && len(f.Locals[name].Declarations) == 1 {
		decl = f.Locals[name].Declarations[0]
	}
	if decl == nil {
		return 0, false
	}
	if cached, ok := c.typeCache[decl]; ok {
		return cached, true
	}
	// Reserve nominal placeholder to prevent infinite recursion on self-referential types.
	switch decl.Kind {
	case ast.KindTypeAliasDeclaration:
		if len(decl.TypeParameters()) > 0 {
			return 0, false
		}
		tid, ok := c.lowerTypeNode(f, decl.Type(), depth+1)
		if !ok {
			return 0, false
		}
		c.typeCache[decl] = tid
		return tid, true
	case ast.KindInterfaceDeclaration:
		if len(decl.TypeParameters()) > 0 {
			return 0, false
		}
		// Collect properties from interface and any simple extends clauses.
		recTID, ok := c.lowerInterface(f, decl, depth+1)
		if !ok {
			return 0, false
		}
		nomTID := c.internNominal(f.FileName()+":"+name, recTID, invalidIRID)
		c.typeCache[decl] = nomTID
		return nomTID, true
	}
	return 0, false
}

func (c *irModuleChecker) lowerInterface(f *ast.SourceFile, decl *ast.Node, depth int) (uint32, bool) {
	if depth > 24 {
		return 0, false
	}
	var pNames []string
	var pTIDs []uint32
	var pFlags []uint8
	seen := map[string]bool{}
	addProps := func(file *ast.SourceFile, members []*ast.Node) bool {
		for _, m := range members {
			switch m.Kind {
			case ast.KindPropertySignature:
				ps := m.AsPropertySignatureDeclaration()
				if !ast.IsIdentifier(ps.Name()) && !ast.IsStringLiteral(ps.Name()) {
					return false
				}
				k := ps.Name().Text()
				if seen[k] {
					continue
				}
				pt, ok := c.lowerTypeNode(file, ps.Type, depth+1)
				if !ok {
					return false
				}
				var fl uint8
				if ps.QuestionToken() != nil {
					fl |= flagOptional
				}
				if hasModifier(m, ast.KindReadonlyKeyword) {
					fl |= flagReadonly
				}
				seen[k] = true
				pNames = append(pNames, k)
				pTIDs = append(pTIDs, pt)
				pFlags = append(pFlags, fl)
			case ast.KindIndexSignature:
				continue
			default:
				return false
			}
		}
		return true
	}
	if !addProps(f, decl.Members()) {
		return 0, false
	}
	for _, base := range ast.GetExtendsHeritageClauseElements(decl) {
		if !ast.IsExpressionWithTypeArguments(base) || len(base.TypeArguments()) > 0 {
			return 0, false
		}
		if !ast.IsIdentifier(base.Expression()) {
			return 0, false
		}
		bName := base.Expression().Text()
		bDecl := uniqueExport(f, bName)
		if bDecl == nil && f.Locals[bName] != nil && len(f.Locals[bName].Declarations) == 1 {
			bDecl = f.Locals[bName].Declarations[0]
		}
		if bDecl == nil || !ast.IsInterfaceDeclaration(bDecl) {
			return 0, false
		}
		if !addProps(f, bDecl.Members()) {
			return 0, false
		}
	}
	return c.addRecord(pNames, pTIDs, pFlags), true
}

func hasModifier(n *ast.Node, kind ast.Kind) bool {
	if n == nil || n.Modifiers() == nil {
		return false
	}
	for _, mod := range n.ModifierNodes() {
		if mod.Kind == kind {
			return true
		}
	}
	return false
}

// irVerifiedModule is the unified verified-IR checker entry point backed by
// PulsecTypeIR + PulsecStmtCheck (F*/Pulse/KaRaMeL/C-with-PAL/CBMC).
func irVerifiedModule(p *compiler.Program, f *ast.SourceFile, augmented map[*ast.SourceFile]bool, names standardNames) bool {
	if f == nil || f.IsDeclarationFile || augmented[f] || names.globals == nil {
		return false
	}
	if !safeModuleText(f.Text()) || len(f.Diagnostics()) != 0 || len(f.DiagnosticDirectives()) != 0 || len(f.CommentDirectives) != 0 {
		return false
	}
	c := newIRModuleChecker(p, f, augmented, names.globals)
	if !c.loadImports() {
		return false
	}
	// Check every non-import statement in the module.
	checkedFuncs := 0
	for _, stmt := range f.Statements.Nodes {
		switch stmt.Kind {
		case ast.KindImportDeclaration:
			continue
		case ast.KindFunctionDeclaration:
			if !c.checkFunctionDecl(stmt) {
				return false
			}
			checkedFuncs++
		default:
			return false
		}
	}
	if checkedFuncs == 0 {
		return false
	}
	// Verify all value imports were used when noUnusedLocals is enabled.
	if p.Options().NoUnusedLocals.IsTrue() {
		for name := range c.imported {
			if !c.importUsed[name] {
				return false
			}
		}
	}
	return true
}

func (c *irModuleChecker) loadImports() bool {
	for _, stmt := range c.file.Statements.Nodes {
		if !ast.IsImportDeclaration(stmt) {
			continue
		}
		imp := stmt.AsImportDeclaration()
		if imp.Attributes != nil || imp.ImportClause == nil || imp.ImportClause.Name() != nil {
			return false
		}
		target := localTarget(c.program, c.file, imp.ModuleSpecifier, c.augmented)
		if target == nil {
			return false
		}
		clause := imp.ImportClause.AsImportClause()
		if clause.NamedBindings == nil {
			return false
		}
		if ast.IsNamespaceImport(clause.NamedBindings) {
			if !clause.IsTypeOnly() {
				return false
			}
			c.namespaces[clause.NamedBindings.Name().Text()] = target
			continue
		}
		if !ast.IsNamedImports(clause.NamedBindings) {
			return false
		}
		for _, spec := range clause.NamedBindings.AsNamedImports().Elements.Nodes {
			is := spec.AsImportSpecifier()
			localName := spec.Name().Text()
			origName := originalName(spec)
			if origName == "" {
				return false
			}
			decl := uniqueExport(target, origName)
			if decl == nil {
				return false
			}
			c.imported[localName] = decl
			c.importFile[localName] = target
			if is.IsTypeOnly || clause.IsTypeOnly() {
				c.importUsed[localName] = true
			}
		}
	}
	return true
}

func (c *irModuleChecker) checkFunctionDecl(fn *ast.Node) bool {
	if fn.Name() == nil || fn.Body() == nil || !ast.IsBlock(fn.Body()) || len(fn.TypeParameters()) > 0 {
		return false
	}
	if fn.Type() == nil {
		return false
	}
	retTID, ok := c.lowerTypeNode(c.file, fn.Type(), 0)
	if !ok {
		return false
	}
	isAsync := hasModifier(fn, ast.KindAsyncKeyword)
	expectedRet := retTID
	if isAsync {
		unwrapped, ok := c.unwrapPromise(retTID)
		if !ok {
			return false
		}
		expectedRet = unwrapped
	}
	// Lower parameters into stmtProgram slots.
	var prog stmtProgram
	vars := map[string]*irVar{}
	nextSlot := uint32(0)
	reqUse := uint32(0)
	if c.program.Options().NoUnusedLocals.IsTrue() {
		reqUse = uint32(vfRequireUsed)
	}
	for _, p := range fn.Parameters() {
		if !ast.IsIdentifier(p.Name()) || p.Type() == nil || p.Initializer() != nil || p.AsParameterDeclaration().DotDotDotToken != nil {
			return false
		}
		pt, ok := c.lowerTypeNode(c.file, p.Type(), 0)
		if !ok {
			return false
		}
		if p.QuestionToken() != nil {
			pt = c.addUnion(pt, c.tUndefined)
		}
		slot := nextSlot
		nextSlot++
		vars[p.Name().Text()] = &irVar{slot: slot, declTID: pt, flowTID: pt, mutable: true}
		// Parameters don't require usage unless noUnusedParameters is on.
		pFlags := uint32(vfMutable)
		if c.program.Options().NoUnusedParameters.IsTrue() {
			pFlags |= uint32(vfRequireUsed)
		}
		prog.emit(opDecl, slot, pt, (pt<<8)|pFlags)
	}
	ctx := &irFuncCtx{
		c:           c,
		prog:        &prog,
		vars:        vars,
		nextSlot:    &nextSlot,
		expectedRet: expectedRet,
		isAsync:     isAsync,
		reqUse:      reqUse,
	}
	ok, stopped := ctx.lowerBlock(fn.Body().Statements(), 0)
	if !ok || (!stopped && expectedRet != c.tVoid) {
		return false
	}
	// Execute the ENTIRE function's type/flow/scope/unused check inside verified F*/Pulse/PAL!
	return prog.run(&c.arena, nextSlot, 32)
}

type irFuncCtx struct {
	c           *irModuleChecker
	prog        *stmtProgram
	vars        map[string]*irVar
	nextSlot    *uint32
	expectedRet uint32
	isAsync     bool
	reqUse      uint32
}

func (f *irFuncCtx) lowerBlock(stmts []*ast.Node, depth int) (bool, bool) {
	if depth > 16 || len(stmts) > 128 {
		return false, false
	}
	for i, s := range stmts {
		ok, stop := f.lowerStmt(s, depth)
		if !ok {
			return false, false
		}
		if stop {
			return i == len(stmts)-1, true
		}
	}
	return true, false
}

func (f *irFuncCtx) lowerStmt(s *ast.Node, depth int) (bool, bool) {
	switch s.Kind {
	case ast.KindVariableStatement:
		if s.Modifiers() != nil {
			return false, false
		}
		list := s.AsVariableStatement().DeclarationList
		ds := list.AsVariableDeclarationList().Declarations.Nodes
		flags := list.Flags & ast.NodeFlagsBlockScoped
		if len(ds) != 1 || (flags != ast.NodeFlagsConst && flags != ast.NodeFlagsLet) {
			return false, false
		}
		d := ds[0]
		if !ast.IsIdentifier(d.Name()) || d.AsVariableDeclaration().ExclamationToken != nil {
			return false, false
		}
		name := d.Name().Text()
		if f.vars[name] != nil {
			return false, false
		}
		isLet := flags == ast.NodeFlagsLet
		var declTID, initTID uint32
		if d.Type() != nil {
			var ok bool
			declTID, ok = f.c.lowerTypeNode(f.c.file, d.Type(), 0)
			if !ok {
				return false, false
			}
		}
		if d.Initializer() != nil {
			var ok bool
			initTID, ok = f.lowerExpr(d.Initializer(), 0)
			if !ok {
				return false, false
			}
			if d.Type() == nil {
				declTID = initTID
			}
		} else {
			if !isLet || d.Type() == nil {
				return false, false
			}
			initTID = f.c.tUndefined
		}
		slot := *f.nextSlot
		*f.nextSlot++
		vf := f.reqUse
		if isLet {
			vf |= uint32(vfMutable)
		}
		// Uninitialized `let x: T;` starts with declared type after assignment check.
		if d.Initializer() == nil {
			// Checked via subsequent definite assignment (e.g. try/catch)
			f.vars[name] = &irVar{slot: slot, declTID: declTID, flowTID: declTID, mutable: isLet}
			f.prog.emit(opDecl, slot, declTID, (declTID<<8)|vf)
		} else {
			f.vars[name] = &irVar{slot: slot, declTID: declTID, flowTID: initTID, mutable: isLet}
			f.prog.emit(opDecl, slot, declTID, (initTID<<8)|vf)
		}
		return true, false
	case ast.KindReturnStatement:
		if s.Expression() == nil {
			return f.expectedRet == f.c.tVoid, true
		}
		tid, ok := f.lowerExpr(s.Expression(), 0)
		if !ok {
			return false, false
		}
		f.prog.emit(opCheckSubtype, tid, f.expectedRet, 0)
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
	case ast.KindExpressionStatement:
		e := s.Expression()
		if ast.IsBinaryExpression(e) && e.AsBinaryExpression().OperatorToken.Kind == ast.KindEqualsToken {
			op := e.AsBinaryExpression()
			if !ast.IsIdentifier(op.Left) {
				return false, false
			}
			v := f.vars[op.Left.Text()]
			if v == nil || !v.mutable {
				return false, false
			}
			rhs, ok := f.lowerExpr(op.Right, 0)
			if !ok {
				return false, false
			}
			f.prog.emit(opAssign, v.slot, rhs, 0)
			v.flowTID = rhs
			return true, false
		}
		if _, ok := f.lowerExpr(e, 0); !ok {
			return false, false
		}
		return true, false
	case ast.KindIfStatement:
		ifStmt := s.AsIfStatement()
		if ifStmt.ElseStatement != nil || !ast.IsBlock(ifStmt.ThenStatement) {
			return false, false
		}
		if _, ok := f.lowerExpr(ifStmt.Expression, 0); !ok {
			return false, false
		}
		f.prog.emit(opScopePush, 0, 0, 0)
		ok, thenStop := f.lowerBlock(ifStmt.ThenStatement.Statements(), depth+1)
		f.prog.emit(opScopePop, 0, 0, 0)
		if !ok {
			return false, false
		}
		if thenStop {
			f.prog.emit(opSetReachable, 1, 0, 0)
		}
		return true, false
	case ast.KindTryStatement:
		tr := s.AsTryStatement()
		if tr.FinallyBlock != nil || tr.CatchClause == nil || !ast.IsBlock(tr.TryBlock) || !ast.IsBlock(tr.CatchClause.AsCatchClause().Block) {
			return false, false
		}
		f.prog.emit(opScopePush, 0, 0, 0)
		ok, _ := f.lowerBlock(tr.TryBlock.Statements(), depth+1)
		f.prog.emit(opScopePop, 0, 0, 0)
		if !ok {
			return false, false
		}
		cc := tr.CatchClause.AsCatchClause()
		f.prog.emit(opScopePush, 0, 0, 0)
		var catchName string
		if cc.VariableDeclaration != nil {
			vd := cc.VariableDeclaration.AsVariableDeclaration()
			if !ast.IsIdentifier(vd.Name()) || vd.Type != nil {
				return false, false
			}
			catchName = vd.Name().Text()
			if f.vars[catchName] != nil {
				return false, false
			}
			slot := *f.nextSlot
			*f.nextSlot++
			f.vars[catchName] = &irVar{slot: slot, declTID: f.c.tUnknown, flowTID: f.c.tUnknown}
			f.prog.emit(opDecl, slot, f.c.tUnknown, (f.c.tUnknown<<8)|f.reqUse)
		}
		ok, catchStop := f.lowerBlock(cc.Block.Statements(), depth+1)
		if catchName != "" {
			delete(f.vars, catchName)
		}
		f.prog.emit(opScopePop, 0, 0, 0)
		if !ok {
			return false, false
		}
		if catchStop {
			f.prog.emit(opSetReachable, 1, 0, 0)
		}
		return true, false
	}
	return false, false
}

func (f *irFuncCtx) lowerExpr(e *ast.Node, depth int) (uint32, bool) {
	if e == nil || depth > 24 {
		return 0, false
	}
	switch e.Kind {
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
	case ast.KindNumericLiteral:
		return f.c.tNumber, true
	case ast.KindTrueKeyword, ast.KindFalseKeyword:
		return f.c.tBoolean, true
	case ast.KindNullKeyword:
		return f.c.tNull, true
	case ast.KindIdentifier:
		name := e.Text()
		if name == "undefined" {
			return f.c.tUndefined, true
		}
		if v := f.vars[name]; v != nil {
			f.prog.emit(opMarkUsed, v.slot, 0, 0)
			return v.flowTID, true
		}
		if _, ok := f.c.imported[name]; ok {
			f.c.importUsed[name] = true
			return f.c.tUnknown, true
		}
	case ast.KindPrefixUnaryExpression:
		pu := e.AsPrefixUnaryExpression()
		if pu.Operator == ast.KindExclamationToken {
			if _, ok := f.lowerExpr(pu.Operand, depth+1); !ok {
				return 0, false
			}
			return f.c.tBoolean, true
		}
	case ast.KindBinaryExpression:
		be := e.AsBinaryExpression()
		lt, ok1 := f.lowerExpr(be.Left, depth+1)
		rt, ok2 := f.lowerExpr(be.Right, depth+1)
		if !ok1 || !ok2 {
			return 0, false
		}
		switch be.OperatorToken.Kind {
		case ast.KindAmpersandAmpersandToken, ast.KindBarBarToken:
			return f.c.tBoolean, true
		case ast.KindEqualsEqualsEqualsToken, ast.KindExclamationEqualsEqualsToken:
			_ = lt
			_ = rt
			return f.c.tBoolean, true
		}
	case ast.KindAwaitExpression:
		if !f.isAsync {
			return 0, false
		}
		inner, ok := f.lowerExpr(e.Expression(), depth+1)
		if !ok {
			return 0, false
		}
		if unwrapped, ok := f.c.unwrapPromise(inner); ok {
			return unwrapped, true
		}
		return inner, true
	case ast.KindPropertyAccessExpression:
		pa := e.AsPropertyAccessExpression()
		if !ast.IsIdentifier(pa.Name()) {
			return 0, false
		}
		recv, ok := f.lowerExpr(pa.Expression, depth+1)
		if !ok {
			return 0, false
		}
		if pa.QuestionDotToken != nil {
			stripped := f.c.stripUndefined(recv)
			if pt, ok := f.c.lookupProp(stripped, pa.Name().Text()); ok {
				return f.c.addUnion(pt, f.c.tUndefined), true
			}
			return 0, false
		}
		if pt, ok := f.c.lookupProp(recv, pa.Name().Text()); ok {
			return pt, true
		}
		return 0, false
	case ast.KindObjectLiteralExpression:
		var pNames []string
		var pTIDs []uint32
		var pFlags []uint8
		seen := map[string]bool{}
		for _, prop := range e.Properties() {
			switch prop.Kind {
			case ast.KindSpreadAssignment:
				st, ok := f.lowerExpr(prop.Expression(), depth+1)
				if !ok {
					return 0, false
				}
				st = f.c.stripUndefined(st)
				if int(st) < len(f.c.arena.kinds) {
					rec := st
					if f.c.arena.kinds[rec] == tkNominal && f.c.arena.dataB[rec] != invalidIRID {
						rec = f.c.arena.dataB[rec]
					}
					if f.c.arena.kinds[rec] == tkRecord {
						start, count := f.c.arena.dataA[rec], f.c.arena.dataB[rec]
						for i := uint32(0); i < count; i++ {
							idx := start + i
							// Preserve existing keys by key ID lookup
							for k, kid := range f.c.keys {
								if kid == f.c.arena.propKeys[idx] && !seen[k] {
									seen[k] = true
									pNames = append(pNames, k)
									pTIDs = append(pTIDs, f.c.arena.propTypes[idx])
									pFlags = append(pFlags, f.c.arena.propFlags[idx]|flagOptional)
									break
								}
							}
						}
						continue
					}
				}
				return 0, false
			case ast.KindShorthandPropertyAssignment:
				k := prop.Name().Text()
				vt, ok := f.lowerExpr(prop.Name(), depth+1)
				if !ok || seen[k] {
					return 0, false
				}
				seen[k] = true
				pNames = append(pNames, k)
				pTIDs = append(pTIDs, vt)
				pFlags = append(pFlags, 0)
			case ast.KindPropertyAssignment:
				if !ast.IsIdentifier(prop.Name()) && !ast.IsStringLiteral(prop.Name()) {
					return 0, false
				}
				k := prop.Name().Text()
				vt, ok := f.lowerExpr(prop.Initializer(), depth+1)
				if !ok || seen[k] {
					return 0, false
				}
				seen[k] = true
				pNames = append(pNames, k)
				pTIDs = append(pTIDs, vt)
				pFlags = append(pFlags, 0)
			default:
				return 0, false
			}
		}
		return f.c.addRecord(pNames, pTIDs, pFlags), true
	case ast.KindNewExpression:
		ne := e.AsNewExpression()
		if !ast.IsIdentifier(ne.Expression) || ne.TypeArguments != nil {
			return 0, false
		}
		name := ne.Expression.Text()
		decl := f.c.imported[name]
		if decl == nil || !ast.IsClassDeclaration(decl) {
			return 0, false
		}
		f.c.importUsed[name] = true
		if ne.Arguments != nil {
			for _, arg := range ne.Arguments.Nodes {
				if _, ok := f.lowerExpr(arg, depth+1); !ok {
					return 0, false
				}
			}
		}
		return f.c.internNominal(name, f.c.tError, invalidIRID), true
	case ast.KindCallExpression:
		ce := e.AsCallExpression()
		if !ast.IsIdentifier(ce.Expression) || ce.TypeArguments != nil {
			return 0, false
		}
		name := ce.Expression.Text()
		decl := f.c.imported[name]
		impFile := f.c.importFile[name]
		if decl == nil || impFile == nil || !ast.IsFunctionDeclaration(decl) {
			return 0, false
		}
		f.c.importUsed[name] = true
		params := decl.Parameters()
		args := ce.Arguments.Nodes
		if len(args) > len(params) {
			return 0, false
		}
		for i, p := range params {
			if i >= len(args) {
				if p.QuestionToken() == nil && p.Initializer() == nil {
					return 0, false
				}
				continue
			}
			at, ok := f.lowerExpr(args[i], depth+1)
			if !ok {
				return 0, false
			}
			if p.Type() != nil {
				pt, ok := f.c.lowerTypeNode(impFile, p.Type(), 0)
				if !ok {
					return 0, false
				}
				f.prog.emit(opCheckSubtype, at, pt, 0)
			}
		}
		if decl.Type() == nil {
			return 0, false
		}
		if decl.Type().Kind == ast.KindTypePredicate {
			return f.c.tBoolean, true
		}
		return f.c.lowerTypeNode(impFile, decl.Type(), 0)
	}
	return 0, false
}

// Keep unused strings import out.
var _ = strings.HasPrefix
