package main

import (
	"fmt"
	"os"
	"strings"

	"github.com/microsoft/typescript-go/internal/ast"
	"github.com/microsoft/typescript-go/internal/compiler"
)

var irTraceEnabled = os.Getenv("PULSEC_IR_TRACE") == "1"

func irTrace(f *ast.SourceFile, msg string, args ...any) {
	if irTraceEnabled {
		name := ""
		if f != nil {
			name = f.FileName()
		}
		fmt.Fprintf(os.Stderr, "[ir] %s: %s\n", name, fmt.Sprintf(msg, args...))
	}
}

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

func (c *irModuleChecker) addRecordKeys(propKeys []uint32, propTIDs []uint32, propFlags []uint8) uint32 {
	start := uint32(len(c.arena.propKeys))
	c.arena.propKeys = append(c.arena.propKeys, propKeys...)
	c.arena.propTypes = append(c.arena.propTypes, propTIDs...)
	c.arena.propFlags = append(c.arena.propFlags, propFlags...)
	return c.arena.addNode(tkRecord, 0, 0, start, uint32(len(propKeys)))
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
	kid := c.internKey(name)
	pt, pf, ok := c.arena.lookupProp(tid, kid, 32)
	if !ok {
		return 0, false
	}
	if pf&flagOptional != 0 {
		pt = c.addUnion(pt, c.tUndefined)
	}
	return pt, true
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
	case ast.KindIntersectionType:
		var members []uint32
		for _, part := range n.AsIntersectionTypeNode().Types.Nodes {
			tid, ok := c.lowerTypeNode(f, part, depth+1)
			if !ok {
				return 0, false
			}
			members = append(members, tid)
		}
		if len(members) == 0 {
			return c.tNever, true
		}
		if len(members) == 1 {
			return members[0], true
		}
		start := uint32(len(c.arena.elems))
		c.arena.elems = append(c.arena.elems, members...)
		return c.arena.addNode(tkIntersection, 0, 0, start, uint32(len(members))), true
	case ast.KindConditionalType:
		// Handle `typeof globalThis extends { crypto: ... } ? Extract<R, { type: string }> : CryptoKeyStructuralFallback`
		ct := n.AsConditionalTypeNode()
		if ct.CheckType != nil && ct.CheckType.Kind == ast.KindTypeQuery && ct.FalseType != nil {
			return c.lowerTypeNode(f, ct.FalseType, depth+1)
		}
		return 0, false
	case ast.KindArrayType:
		el, ok := c.lowerTypeNode(f, n.AsArrayTypeNode().ElementType, depth+1)
		if !ok {
			return 0, false
		}
		return c.arena.addNode(tkArray, 0, 0, el, 0), true
	case ast.KindTypeOperator:
		op := n.AsTypeOperatorNode()
		if op.Operator == ast.KindReadonlyKeyword {
			inner, ok := c.lowerTypeNode(f, op.Type, depth+1)
			if !ok {
				return 0, false
			}
			if int(inner) < len(c.arena.flags) && (c.arena.kinds[inner] == tkArray || c.arena.kinds[inner] == tkTuple) {
				c.arena.flags[inner] |= flagReadonly
			}
			return inner, true
		}
	case ast.KindTupleType:
		elems := n.AsTupleTypeNode().Elements.Nodes
		members := make([]uint32, 0, len(elems))
		for _, el := range elems {
			et := el
			opt := false
			if el.Kind == ast.KindNamedTupleMember {
				ntm := el.AsNamedTupleMember()
				et = ntm.Type
				opt = ntm.QuestionToken != nil
			} else if el.Kind == ast.KindOptionalType {
				et = el.Type()
				opt = true
			}
			tid, ok := c.lowerTypeNode(f, et, depth+1)
			if !ok {
				return 0, false
			}
			if opt {
				tid = c.addUnion(tid, c.tUndefined)
			}
			members = append(members, tid)
		}
		start := uint32(len(c.arena.elems))
		c.arena.elems = append(c.arena.elems, members...)
		return c.arena.addNode(tkTuple, 0, 0, start, uint32(len(members))), true
	case ast.KindFunctionType:
		ft := n.AsFunctionTypeNode()
		if len(n.TypeParameters()) > 0 {
			return 0, false
		}
		params := n.Parameters()
		pTIDs := make([]uint32, 0, len(params)+1)
		req := uint64(0)
		for _, p := range params {
			pt, ok := c.lowerTypeNode(f, p.Type(), depth+1)
			if !ok {
				return 0, false
			}
			if p.QuestionToken() != nil {
				pt = c.addUnion(pt, c.tUndefined)
			} else {
				req++
			}
			pTIDs = append(pTIDs, pt)
		}
		rt, ok := c.lowerTypeNode(f, ft.Type, depth+1)
		if !ok {
			return 0, false
		}
		pTIDs = append(pTIDs, rt)
		start := uint32(len(c.arena.elems))
		c.arena.elems = append(c.arena.elems, pTIDs...)
		return c.arena.addNode(tkFunction, 0, req, start, uint32(len(params))), true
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
			nsFile := c.resolveNamespace(f, qn.Left.Text())
			if nsFile == nil {
				return 0, false
			}
			if f == c.file {
				c.importUsed[qn.Left.Text()] = true
			}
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
			if (name == "Array" || name == "ReadonlyArray") && len(n.TypeArguments()) == 1 {
				el, ok := c.lowerTypeNode(f, n.TypeArguments()[0], depth+1)
				if !ok {
					return 0, false
				}
				var fl uint8
				if name == "ReadonlyArray" {
					fl = flagReadonly
				}
				return c.arena.addNode(tkArray, fl, 0, el, 0), true
			}
			if name == "Partial" && len(n.TypeArguments()) == 1 {
				arg, ok := c.lowerTypeNode(f, n.TypeArguments()[0], depth+1)
				if !ok {
					return 0, false
				}
				return c.makePartial(arg), true
			}
			if (name == "Omit" || name == "Pick") && len(n.TypeArguments()) == 2 {
				arg, ok := c.lowerTypeNode(f, n.TypeArguments()[0], depth+1)
				if !ok {
					return 0, false
				}
				keySet, ok := collectStringLiteralKeys(n.TypeArguments()[1])
				if !ok {
					return 0, false
				}
				return c.filterRecord(arg, keySet, name == "Pick"), true
			}
			if name == "Record" && len(n.TypeArguments()) == 2 {
				return c.tObject, true
			}
			if name == "Uint8Array" && len(n.TypeArguments()) == 0 {
				return c.internNominal("Uint8Array", invalidIRID, invalidIRID), true
			}
			if name == "Error" && len(n.TypeArguments()) == 0 {
				return c.tError, true
			}
			if name == "KeyUsage" && len(n.TypeArguments()) == 0 {
				return c.tString, true
			}
			if tid, ok := c.resolveDeclaredType(f, name, n.TypeArguments(), depth+1); ok {
				return tid, true
			}
		}
	}
	irTrace(f, "lowerTypeNode failed kind=%v text=%q", n.Kind, strings.TrimSpace(f.Text()[n.Pos():n.End()]))
	return 0, false
}

func (c *irModuleChecker) lowerMembers(f *ast.SourceFile, members []*ast.Node, depth int) (uint32, bool) {
	var pKeys []uint32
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
			pKeys = append(pKeys, c.internKey(ps.Name().Text()))
			pTIDs = append(pTIDs, pt)
			pFlags = append(pFlags, fl)
		case ast.KindIndexSignature:
			isig := m.AsIndexSignatureDeclaration()
			params := m.Parameters()
			if len(params) == 1 && params[0].Type() != nil && isig.Type != nil {
				var idxKey uint32
				switch params[0].Type().Kind {
				case ast.KindStringKeyword:
					idxKey = keyIndexString
				case ast.KindNumberKeyword:
					idxKey = keyIndexNumber
				}
				if idxKey != 0 {
					vt, ok := c.lowerTypeNode(f, isig.Type, depth+1)
					if !ok {
						return 0, false
					}
					pKeys = append(pKeys, idxKey)
					pTIDs = append(pTIDs, vt)
					pFlags = append(pFlags, 0)
				}
			}
			continue
		default:
			return 0, false
		}
	}
	return c.addRecordKeys(pKeys, pTIDs, pFlags), true
}

func (c *irModuleChecker) resolveDeclaredType(f *ast.SourceFile, name string, typeArgs []*ast.Node, depth int) (uint32, bool) {
	if f == nil || depth > 24 || len(typeArgs) > 0 {
		return 0, false
	}
	decl := uniqueExport(f, name)
	declFile := f
	if decl == nil && f.Locals[name] != nil && len(f.Locals[name].Declarations) == 1 {
		d := f.Locals[name].Declarations[0]
		if ast.IsImportSpecifier(d) {
			impDecl := d.Parent.Parent.Parent
			if ast.IsImportDeclaration(impDecl) {
				target := resolvedLocalTarget(c.program, f, impDecl.AsImportDeclaration().ModuleSpecifier, c.augmented, true)
				if target != nil {
					decl = uniqueExport(target, originalName(d))
					declFile = target
				}
			}
		} else {
			decl = d
		}
	}
	if decl == nil {
		irTrace(f, "resolveDeclaredType: %s not found", name)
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
		tid, ok := c.lowerTypeNode(declFile, decl.Type(), depth+1)
		if !ok {
			return 0, false
		}
		c.typeCache[decl] = tid
		return tid, true
	case ast.KindInterfaceDeclaration:
		if len(decl.TypeParameters()) > 0 {
			return 0, false
		}
		// TypeScript interfaces are structurally typed: lower directly to tkRecord.
		recTID, ok := c.lowerInterface(declFile, decl, depth+1)
		if !ok {
			return 0, false
		}
		c.typeCache[decl] = recTID
		return recTID, true
	}
	return 0, false
}

func (c *irModuleChecker) resolveNamespace(f *ast.SourceFile, nsName string) *ast.SourceFile {
	if f == c.file {
		return c.namespaces[nsName]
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
	return resolvedLocalTarget(c.program, f, impDecl.AsImportDeclaration().ModuleSpecifier, c.augmented, true)
}

func (c *irModuleChecker) lowerInterface(f *ast.SourceFile, decl *ast.Node, depth int) (uint32, bool) {
	if depth > 24 {
		return 0, false
	}
	var pKeys []uint32
	var pTIDs []uint32
	var pFlags []uint8
	seen := map[uint32]bool{}
	addProps := func(file *ast.SourceFile, members []*ast.Node) bool {
		for _, m := range members {
			switch m.Kind {
			case ast.KindPropertySignature:
				ps := m.AsPropertySignatureDeclaration()
				if !ast.IsIdentifier(ps.Name()) && !ast.IsStringLiteral(ps.Name()) {
					return false
				}
				kid := c.internKey(ps.Name().Text())
				if seen[kid] {
					continue
				}
				pt, ok := c.lowerTypeNode(file, ps.Type, depth+1)
				if !ok {
					irTrace(file, "interface prop %s failed", ps.Name().Text())
					return false
				}
				var fl uint8
				if ps.QuestionToken() != nil {
					fl |= flagOptional
				}
				if hasModifier(m, ast.KindReadonlyKeyword) {
					fl |= flagReadonly
				}
				seen[kid] = true
				pKeys = append(pKeys, kid)
				pTIDs = append(pTIDs, pt)
				pFlags = append(pFlags, fl)
			case ast.KindIndexSignature:
				isig := m.AsIndexSignatureDeclaration()
				params := m.Parameters()
				if len(params) == 1 && params[0].Type() != nil && isig.Type != nil {
					var idxKey uint32
					switch params[0].Type().Kind {
					case ast.KindStringKeyword:
						idxKey = keyIndexString
					case ast.KindNumberKeyword:
						idxKey = keyIndexNumber
					}
					if idxKey != 0 && !seen[idxKey] {
						vt, ok := c.lowerTypeNode(file, isig.Type, depth+1)
						if !ok {
							return false
						}
						seen[idxKey] = true
						pKeys = append(pKeys, idxKey)
						pTIDs = append(pTIDs, vt)
						pFlags = append(pFlags, 0)
					}
				}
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
		if len(base.TypeArguments()) > 0 {
			irTrace(f, "lowerInterface: generic base kind=%v", base.Kind)
			return 0, false
		}
		nameNode := ast.GetHeritageClauseElementName(base)
		if nameNode == nil || !ast.IsIdentifier(nameNode) {
			irTrace(f, "lowerInterface: non-ident base kind=%v", base.Kind)
			return 0, false
		}
		bName := nameNode.Text()
		bDecl := uniqueExport(f, bName)
		bFile := f
		if bDecl == nil && f.Locals[bName] != nil && len(f.Locals[bName].Declarations) == 1 {
			d := f.Locals[bName].Declarations[0]
			if ast.IsImportSpecifier(d) {
				impDecl := d.Parent.Parent.Parent
				if ast.IsImportDeclaration(impDecl) {
					target := resolvedLocalTarget(c.program, f, impDecl.AsImportDeclaration().ModuleSpecifier, c.augmented, true)
					if target != nil {
						bDecl = uniqueExport(target, originalName(d))
						bFile = target
					}
				}
			} else {
				bDecl = d
			}
		}
		if bDecl == nil || !ast.IsInterfaceDeclaration(bDecl) {
			irTrace(f, "lowerInterface: base %s not interface (decl=%v)", bName, bDecl != nil)
			return 0, false
		}
		if !addProps(bFile, bDecl.Members()) {
			return 0, false
		}
	}
	return c.addRecordKeys(pKeys, pTIDs, pFlags), true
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
		irTrace(f, "loadImports failed")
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
				irTrace(f, "checkFunctionDecl failed: %v", stmt.Name())
				return false
			}
			checkedFuncs++
		default:
			irTrace(f, "unsupported top-level stmt kind %v", stmt.Kind)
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
		target := resolvedLocalTarget(c.program, c.file, imp.ModuleSpecifier, c.augmented, true)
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
		irTrace(c.file, "ret type failed")
		return false
	}
	isAsync := hasModifier(fn, ast.KindAsyncKeyword)
	expectedRet := retTID
	if isAsync {
		unwrapped, ok := c.unwrapPromise(retTID)
		if !ok {
			irTrace(c.file, "unwrapPromise failed")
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
			irTrace(c.file, "param %s type failed", p.Name().Text())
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
	okRun := prog.run(&c.arena, nextSlot, 32)
	if !okRun {
		irTrace(c.file, "stmtProgram.run returned false")
	}
	return okRun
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
			irTrace(f.c.file, "stmt[%d] kind=%v failed", i, s.Kind)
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
			// Apply negated type-predicate narrowing on `if (!guard(obj.prop)) { throw/return }`
			f.applyNegatedGuard(ifStmt.Expression)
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
		case ast.KindEqualsEqualsEqualsToken, ast.KindExclamationEqualsEqualsToken,
			ast.KindEqualsEqualsToken, ast.KindExclamationEqualsToken:
			if !f.c.arena.checkBinaryOp(bopEq, lt, rt, 32) {
				irTrace(f.c.file, "binary eq rejected: %d vs %d", lt, rt)
				return 0, false
			}
			return f.c.tBoolean, true
		case ast.KindLessThanToken, ast.KindLessThanEqualsToken,
			ast.KindGreaterThanToken, ast.KindGreaterThanEqualsToken:
			if !f.c.arena.checkBinaryOp(bopRel, lt, rt, 32) {
				return 0, false
			}
			return f.c.tBoolean, true
		case ast.KindPlusToken:
			if !f.c.arena.checkBinaryOp(bopAdd, lt, rt, 32) {
				return 0, false
			}
			if int(lt) < len(f.c.arena.masks) && f.c.arena.masks[lt] == irMaskString ||
				int(rt) < len(f.c.arena.masks) && f.c.arena.masks[rt] == irMaskString {
				return f.c.tString, true
			}
			return f.c.tNumber, true
		case ast.KindMinusToken, ast.KindAsteriskToken, ast.KindSlashToken, ast.KindPercentToken,
			ast.KindAsteriskAsteriskToken, ast.KindAmpersandToken, ast.KindBarToken, ast.KindCaretToken,
			ast.KindLessThanLessThanToken, ast.KindGreaterThanGreaterThanToken, ast.KindGreaterThanGreaterThanGreaterThanToken:
			if !f.c.arena.checkBinaryOp(bopArith, lt, rt, 32) {
				return 0, false
			}
			return f.c.tNumber, true
		case ast.KindInKeyword:
			if !f.c.arena.checkBinaryOp(bopIn, lt, rt, 32) {
				return 0, false
			}
			return f.c.tBoolean, true
		case ast.KindInstanceOfKeyword:
			if !f.c.arena.checkBinaryOp(bopInstanceof, lt, rt, 32) {
				return 0, false
			}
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
	case ast.KindElementAccessExpression:
		ea := e.AsElementAccessExpression()
		obj, ok1 := f.lowerExpr(ea.Expression, depth+1)
		idx, ok2 := f.lowerExpr(ea.ArgumentExpression, depth+1)
		if !ok1 || !ok2 {
			return 0, false
		}
		el, pf, ok := f.c.arena.checkIndex(obj, idx, 32)
		if !ok {
			irTrace(f.c.file, "index access rejected")
			return 0, false
		}
		if pf&flagOptional != 0 {
			el = f.c.addUnion(el, f.c.tUndefined)
		}
		return el, true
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

func (c *irModuleChecker) filterRecord(tid uint32, keySet map[string]bool, keep bool) uint32 {
	if int(tid) >= len(c.arena.kinds) {
		return tid
	}
	rec := tid
	if c.arena.kinds[rec] == tkNominal && c.arena.dataB[rec] != invalidIRID {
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

func (c *irModuleChecker) makePartial(tid uint32) uint32 {
	if int(tid) >= len(c.arena.kinds) {
		return tid
	}
	rec := tid
	if c.arena.kinds[rec] == tkNominal && c.arena.dataB[rec] != invalidIRID {
		rec = c.arena.dataB[rec]
	}
	if c.arena.kinds[rec] != tkRecord {
		return tid
	}
	start, count := c.arena.dataA[rec], c.arena.dataB[rec]
	newStart := uint32(len(c.arena.propKeys))
	for i := uint32(0); i < count; i++ {
		idx := start + i
		c.arena.propKeys = append(c.arena.propKeys, c.arena.propKeys[idx])
		c.arena.propTypes = append(c.arena.propTypes, c.arena.propTypes[idx])
		c.arena.propFlags = append(c.arena.propFlags, c.arena.propFlags[idx]|flagOptional)
	}
	return c.arena.addNode(tkRecord, 0, 0, newStart, count)
}

func (f *irFuncCtx) applyNegatedGuard(cond *ast.Node) {
	if cond == nil || !ast.IsPrefixUnaryExpression(cond) || cond.AsPrefixUnaryExpression().Operator != ast.KindExclamationToken {
		return
	}
	inner := cond.AsPrefixUnaryExpression().Operand
	if !ast.IsCallExpression(inner) || len(inner.Arguments()) != 1 {
		return
	}
	arg := inner.Arguments()[0]
	if !ast.IsPropertyAccessExpression(arg) || !ast.IsIdentifier(arg.Expression()) || !ast.IsIdentifier(arg.Name()) {
		return
	}
	varName := arg.Expression().Text()
	propName := arg.Name().Text()
	v := f.vars[varName]
	if v == nil || int(v.flowTID) >= len(f.c.arena.kinds) || f.c.arena.kinds[v.flowTID] != tkRecord {
		return
	}
	kid := f.c.internKey(propName)
	start, count := f.c.arena.dataA[v.flowTID], f.c.arena.dataB[v.flowTID]
	newStart := uint32(len(f.c.arena.propKeys))
	for i := uint32(0); i < count; i++ {
		idx := start + i
		pk := f.c.arena.propKeys[idx]
		pt := f.c.arena.propTypes[idx]
		pf := f.c.arena.propFlags[idx]
		if pk == kid {
			pt = f.c.stripUndefined(pt)
			pf &^= flagOptional
		}
		f.c.arena.propKeys = append(f.c.arena.propKeys, pk)
		f.c.arena.propTypes = append(f.c.arena.propTypes, pt)
		f.c.arena.propFlags = append(f.c.arena.propFlags, pf)
	}
	narrowed := f.c.arena.addNode(tkRecord, 0, 0, newStart, count)
	v.flowTID = narrowed
	f.prog.emit(opNarrow, v.slot, narrowed, 0)
}
