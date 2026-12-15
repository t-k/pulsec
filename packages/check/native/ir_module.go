package main

import (
	"context"
	"fmt"
	"os"
	"slices"
	"strconv"
	"strings"
	"sync"

	"github.com/microsoft/typescript-go/internal/ast"
	"github.com/microsoft/typescript-go/internal/bundled"
	"github.com/microsoft/typescript-go/internal/checker"
	"github.com/microsoft/typescript-go/internal/compiler"
	"github.com/microsoft/typescript-go/internal/core"
	"github.com/microsoft/typescript-go/internal/scanner"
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

type irDestructuredUnion struct {
	unionTID uint32
	bindings map[string]string // varName -> propName
	srcVar   string            // optional source variable name (e.g. `const { status } = settlement`)
}

type irVar struct {
	slot              uint32
	declTID           uint32
	flowTID           uint32
	mutable           bool
	used              bool
	uninit            bool
	preReg            bool
	scopeDepth        int
	isEvolving        bool
	expandoFn         bool
	assignedInClosure bool
	fnDecl            *ast.Node
	evolvingElem      uint32
	destructuredUnion *irDestructuredUnion
}

type tpCacheKey struct {
	sym, constraint uint32
}

type genericCacheKey struct {
	direct                 bool
	decl                   *ast.Node
	n                      int
	a0, a1, a2, a3, a4, a5 uint32
}

type interfaceInstance struct {
	decl *ast.Node
	args []uint32
}

// レコードと再帰参照の仮ノードで同じ具体化情報を共有する。
// 型IDの上位部分ごとに必要なページだけを確保する。
func (c *irModuleChecker) setInterfaceInstance(id uint32, inst *interfaceInstance) {
	page := id / 256
	for len(c.interfaceInstances) <= int(page) {
		c.interfaceInstances = append(c.interfaceInstances, nil)
	}
	if c.interfaceInstances[page] == nil {
		c.interfaceInstances[page] = new([256]*interfaceInstance)
	}
	c.interfaceInstances[page][id%256] = inst
}

func (c *irModuleChecker) interfaceInstanceAt(id uint32) interfaceInstance {
	page := id / 256
	if int(page) < len(c.interfaceInstances) && c.interfaceInstances[page] != nil {
		if inst := c.interfaceInstances[page][id%256]; inst != nil {
			return *inst
		}
	}
	return interfaceInstance{}
}

type irModuleChecker struct {
	indexFailures     map[*ast.Node]int
	indexLimitReached bool

	interfaceBases     map[uint32][]uint32
	interfaceInstances []*[256]*interfaceInstance
	classDeclByType    map[uint32]*ast.Node
	anyClassInstance   map[uint32]bool
	program            *compiler.Program
	file               *ast.SourceFile
	domStyle           uint32
	domNode            uint32
	jsxThis            map[uint32]uint32
	jsxAlias           *ast.Node
	jsxTags            map[*ast.Node]*jsxTagIndex
	jsxExtra           map[string]*ast.Node
	augmented          map[*ast.SourceFile]bool
	globals            *globalValues
	names              standardNames

	arena                 moduleArena
	keys                  map[string]uint32
	keyNames              map[uint32]string
	nominals              map[string]uint32
	litStrCache           map[uint32]uint32
	litNumCache           map[uint32]uint32
	litBoolCache          [2]uint32
	tpCache               map[tpCacheKey]uint32
	union2Cache           map[uint64]uint32
	union3Cache           map[[3]uint32]uint32
	inter2Cache           map[uint64]uint32
	typeCache             map[*ast.Node]uint32
	methodSigCache        map[*ast.Node]uint32
	methodSigPureCache    map[*ast.Node]int8
	firstArgPredicates    map[uint32]uint32
	callPredicates        map[*ast.CallExpression]uint32
	thisPredTargets       map[uint32]uint32
	cycleBreakGen         int
	deferredInstances     map[uint32]interfaceInstance
	importedClassInstances map[uint32]interfaceInstance
	genericCache          map[genericCacheKey]uint32
	unaryInstances        map[*ast.Node]map[uint32]uint32
	readonlyFirstArg      map[uint32]bool
	fnTypeParams          map[uint32][]uint32
	methodOrigin          map[uint32]irMethodOrigin
	argShapes             map[string]uint32
	fixedTuples           map[string]uint32
	bindingDecls          map[*ast.Node]exportDeclVal
	plainRefs             map[*ast.Node]*plainReference
	signatureSymbols      []uint32
	constructorSymbols    []uint32
	argMemo               []argMemoEntry
	interfacePool         []*interfaceScratch
	envPool               []map[string]uint32
	substMemo             map[uint32]uint32
	localTargets          map[localTargetKey]*ast.SourceFile
	iterYieldTypes        map[uint32]uint32
	condCheckNarrows      map[string]uint32
	resolving             map[*ast.Node]uint32
	pickingInterface      bool
	activeIfaceThis       map[*ast.Node]uint32
	exportDeclCache       map[exportDeclKey]exportDeclVal
	exportStarTargets     map[*ast.SourceFile][]*ast.SourceFile
	resolvingGeneric      map[genericCacheKey]uint32
	resolvingDeclCnt      map[*ast.Node]int
	resolvingOuterIsTP    map[*ast.Node]bool
	inForeignMethodSig    int
	inTPConstraint        int
	conservativeDeferral  bool
	directAlias           map[*ast.Node]int
	guardedDepth          int
	valCache              map[*ast.Node]uint32
	fnSymCache            map[string]uint32
	fnValResolving        map[string]uint32
	pendingFnSubs         []deferredIfaceSub
	pendingConstraintSubs []deferredIfaceSub
	typeParamEnv          map[string]uint32
	typeParamConstraints  map[string]uint32
	namespaces            map[string]*ast.SourceFile
	imported              map[string]*ast.Node
	importFile            map[string]*ast.SourceFile
	importUsed            map[string]bool
	importTypeOnly        map[string]bool
	moduleVals            map[string]uint32
	moduleMutable         map[string]bool
	builtins              map[string]uint32
	builtinTypeCache      map[string]uint32
	classDefaultCache     map[*ast.Node]uint32
	classInfos            map[string]*irClassInfo
	sharedAmb             *sharedAmbientIndex
	ambientDecls          map[string]*ast.Node
	ambientFiles          map[string]*ast.SourceFile
	currentThisTID        uint32
	currentThisPH         uint32

	// Pre-interned primitive & stdlib type IDs
	tNever           uint32
	tAny             uint32
	tUnknown         uint32
	tVoid            uint32
	tUndefined       uint32
	tNull            uint32
	tBoolean         uint32
	tNumber          uint32
	tString          uint32
	tSymbol          uint32
	tBigInt          uint32
	tObject          uint32
	tStringProto     uint32
	tArrayBuffer     uint32
	tUint8Array      uint32
	tRegExp          uint32
	tError           uint32
	tThisParam       uint32
	predTargets      map[uint32]uint32
	keyofCache       map[uint32]uint32
	keyOrigins       map[uint32]uint32
	mappedDomains    map[uint32]uint32
	mappedKeyOf      map[uint32]uint32
	currentNS        *ast.Node
	currentFuncVars  map[string]*irVar
	localTypeAliases map[string]uint32
	localFnDecls     map[string]*ast.Node
	starExports      map[string]*ast.SourceFile
	ignoredLines     map[int]bool
	expectErrorLines map[int]bool
	protectedMembers map[uint32]map[string]bool
}

type localTargetKey struct {
	file *ast.SourceFile
	spec *ast.Node
}

// TSXの宣言ファイルはpathsやパッケージのtypesを含むコンパイラの解決結果を使う。
func (c *irModuleChecker) importTarget(file *ast.SourceFile, spec *ast.Node, augmented map[*ast.SourceFile]bool) *ast.SourceFile {
	if target := resolvedLocalTarget(c.program, file, spec, augmented, true); target != nil || c.file.ScriptKind != core.ScriptKindTSX || spec == nil || !ast.IsStringLiteral(spec) {
		return target
	}
	if strings.HasSuffix(spec.Text(), ".ts") || strings.HasSuffix(spec.Text(), ".tsx") || strings.HasSuffix(spec.Text(), ".mts") || strings.HasSuffix(spec.Text(), ".cts") {
		return nil
	}
	mod := c.program.GetResolvedModuleFromModuleSpecifier(file, spec)
	if mod == nil || mod.ResolvedFileName == "" || mod.IsExternalLibraryImport || len(mod.ResolutionDiagnostics) != 0 || mod.OriginalPath != "" {
		return nil
	}
	target := c.program.GetSourceFile(mod.ResolvedFileName)
	if target == nil || target == file || !target.IsDeclarationFile || augmented[target] || target.Symbol == nil || !ast.IsExternalModule(target) || len(target.Diagnostics()) != 0 || len(target.BindDiagnostics()) != 0 {
		return nil
	}
	for _, stmt := range target.Statements.Nodes {
		if ast.IsExportAssignment(stmt) && stmt.AsExportAssignment().IsExportEquals {
			return nil
		}
	}
	return target
}

func (c *irModuleChecker) localTarget(file *ast.SourceFile, spec *ast.Node) *ast.SourceFile {
	key := localTargetKey{file, spec}
	if target, ok := c.localTargets[key]; ok {
		return target
	}
	if c.localTargets == nil {
		c.localTargets = make(map[localTargetKey]*ast.SourceFile)
	}
	target := c.importTarget(file, spec, c.augmented)
	if target == nil && c.jsxAlias != nil && c.jsxExtra != nil {
		if candidate := c.importTarget(file, spec, nil); candidate != nil && candidate == c.importFile[c.program.Options().JsxFactory] && c.onlyJSXAugmentations(candidate) {
			target = candidate
		}
	}
	c.localTargets[key] = target
	return target
}

// モジュール間で数値配列と空にしたテーブルを再利用する。ASTへの参照は残さない。
type irScratch struct {
	arena       typeArena
	generic     map[genericCacheKey]uint32
	params      map[uint32][]uint32
	origins     map[uint32]irMethodOrigin
	keys        map[string]uint32
	keyNames    map[uint32]string
	nominals    map[string]uint32
	litStr      map[uint32]uint32
	litNum      map[uint32]uint32
	tpCache     map[tpCacheKey]uint32
	union2      map[uint64]uint32
	union3      map[[3]uint32]uint32
	inter2      map[uint64]uint32
	typeCache   map[*ast.Node]uint32
	exportDecl  map[exportDeclKey]exportDeclVal
	valCache    map[*ast.Node]uint32
	classDef    map[*ast.Node]uint32
}

var arenaPool sync.Pool

func (c *irModuleChecker) releaseArena() {
	a := &c.arena
	if cap(a.kinds) > 1<<20 || cap(a.propKeys) > 1<<20 || cap(a.elems) > 1<<20 {
		return
	}
	b := &irScratch{}
	if len(c.genericCache) <= 32768 && len(c.fnTypeParams) <= 32768 && len(c.methodOrigin) <= 32768 {
		clear(c.genericCache)
		clear(c.fnTypeParams)
		clear(c.methodOrigin)
		b.generic, b.params, b.origins = c.genericCache, c.fnTypeParams, c.methodOrigin
	}
	if len(c.keys) <= 16384 && len(c.typeCache) <= 32768 && len(c.union2Cache) <= 32768 {
		clear(c.keys)
		clear(c.keyNames)
		clear(c.nominals)
		clear(c.litStrCache)
		clear(c.litNumCache)
		clear(c.tpCache)
		clear(c.union2Cache)
		clear(c.union3Cache)
		clear(c.inter2Cache)
		clear(c.typeCache)
		clear(c.exportDeclCache)
		clear(c.valCache)
		clear(c.classDefaultCache)
		b.keys, b.keyNames, b.nominals = c.keys, c.keyNames, c.nominals
		b.litStr, b.litNum, b.tpCache = c.litStrCache, c.litNumCache, c.tpCache
		b.union2, b.union3, b.inter2 = c.union2Cache, c.union3Cache, c.inter2Cache
		b.typeCache, b.exportDecl, b.valCache, b.classDef = c.typeCache, c.exportDeclCache, c.valCache, c.classDefaultCache
	}
	b.arena = typeArena{
		kinds: a.kinds[:0], flags: a.flags[:0], masks: a.masks[:0],
		dataA: a.dataA[:0], dataB: a.dataB[:0], elems: a.elems[:0],
		propKeys: a.propKeys[:0], propTypes: a.propTypes[:0], propFlags: a.propFlags[:0],
		sub: a.sub, gen: a.gen + 1,
	}
	arenaPool.Put(b)
}

func newIRModuleChecker(p *compiler.Program, f *ast.SourceFile, augmented map[*ast.SourceFile]bool, names standardNames) *irModuleChecker {
	c := &irModuleChecker{
		program:              p,
		file:                 f,
		augmented:            augmented,
		globals:              names.globals,
		names:                names,
		predTargets:          map[uint32]uint32{},
		keyofCache:           map[uint32]uint32{},
		mappedKeyOf:          map[uint32]uint32{},
		resolving:            map[*ast.Node]uint32{},
		exportStarTargets:    map[*ast.SourceFile][]*ast.SourceFile{},
		resolvingGeneric:     map[genericCacheKey]uint32{},
		resolvingDeclCnt:     map[*ast.Node]int{},
		resolvingOuterIsTP:   map[*ast.Node]bool{},
		interfaceBases:       map[uint32][]uint32{},
		directAlias:          map[*ast.Node]int{},
		fnSymCache:           map[string]uint32{},
		fnValResolving:       map[string]uint32{},
		typeParamEnv:         map[string]uint32{},
		typeParamConstraints: map[string]uint32{},
		namespaces:           map[string]*ast.SourceFile{},
		imported:             map[string]*ast.Node{},
		importFile:           map[string]*ast.SourceFile{},
		importUsed:           map[string]bool{},
		importTypeOnly:       map[string]bool{},
		moduleVals:           map[string]uint32{},
		moduleMutable:        map[string]bool{},
		builtins:             map[string]uint32{},
		builtinTypeCache:     map[string]uint32{},
		classInfos:           map[string]*irClassInfo{},
		starExports:          map[string]*ast.SourceFile{},
		ignoredLines:         map[int]bool{},
		expectErrorLines:     map[int]bool{},
	}
	c.arena.owner = c
	if b, ok := arenaPool.Get().(*irScratch); ok {
		c.arena.typeArena = b.arena
		c.genericCache, c.fnTypeParams, c.methodOrigin = b.generic, b.params, b.origins
		c.keys, c.keyNames, c.nominals = b.keys, b.keyNames, b.nominals
		c.litStrCache, c.litNumCache, c.tpCache = b.litStr, b.litNum, b.tpCache
		c.union2Cache, c.union3Cache, c.inter2Cache = b.union2, b.union3, b.inter2
		c.typeCache, c.exportDeclCache, c.valCache, c.classDefaultCache = b.typeCache, b.exportDecl, b.valCache, b.classDef
	}
	if c.genericCache == nil {
		c.genericCache = map[genericCacheKey]uint32{}
	}
	if c.keys == nil {
		c.keys = map[string]uint32{}
		c.keyNames = map[uint32]string{}
		c.nominals = map[string]uint32{}
		c.litStrCache = map[uint32]uint32{}
		c.litNumCache = map[uint32]uint32{}
		c.tpCache = map[tpCacheKey]uint32{}
		c.union2Cache = map[uint64]uint32{}
		c.union3Cache = map[[3]uint32]uint32{}
		c.inter2Cache = map[uint64]uint32{}
		c.typeCache = map[*ast.Node]uint32{}
		c.exportDeclCache = map[exportDeclKey]exportDeclVal{}
		c.valCache = map[*ast.Node]uint32{}
		c.classDefaultCache = map[*ast.Node]uint32{}
	}

	c.tNever = c.arena.addNode(tkNever, 0, 0, 0, 0)
	c.tAny = c.arena.addNode(tkAny, 0, 0, 0, 0)
	c.tUnknown = c.arena.addNode(tkUnknown, 0, 0, 0, 0)
	c.tVoid = c.arena.addNode(tkPrim, 0, irMaskVoid|irMaskUndefined, 0, 0)
	c.tUndefined = c.arena.addNode(tkPrim, 0, irMaskUndefined, 0, 0)
	c.tNull = c.arena.addNode(tkPrim, 0, irMaskNull, 0, 0)
	c.tBoolean = c.arena.addNode(tkPrim, 0, irMaskBoolean, 0, 0)
	c.tNumber = c.arena.addNode(tkPrim, 0, irMaskNumber, 0, 0)
	c.tString = c.arena.addNode(tkPrim, 0, irMaskString, 0, 0)
	c.tSymbol = c.arena.addNode(tkPrim, 0, irMaskSymbol, 0, 0)
	c.tBigInt = c.arena.addNode(tkPrim, 0, irMaskBigInt, 0, 0)
	c.tObject = c.arena.addNode(tkPrim, 0, irMaskObject, 0, 0)
	c.initStdlibTypes()
	return c
}

func hasUnusedTypeParam(decl *ast.Node) bool {
	tps := decl.TypeParameters()
	if len(tps) == 0 {
		return false
	}
	tpNames := make(map[string]bool, len(tps))
	for _, tp := range tps {
		if tp.Name() != nil {
			name := tp.Name().Text()
			if len(name) > 0 && name[0] != '_' {
				tpNames[name] = false
			}
		}
	}
	if len(tpNames) == 0 {
		return false
	}
	var walk func(n *ast.Node)
	walk = func(n *ast.Node) {
		if n == nil {
			return
		}
		if n.Kind == ast.KindTypeReference {
			tn := n.AsTypeReferenceNode().TypeName
			for tn != nil && tn.Kind == ast.KindQualifiedName {
				tn = tn.AsQualifiedName().Left
			}
			if ast.IsIdentifier(tn) {
				if _, ok := tpNames[tn.Text()]; ok {
					tpNames[tn.Text()] = true
				}
			}
		}
		n.ForEachChild(func(child *ast.Node) bool {
			walk(child)
			return false
		})
	}
	walk(decl)
	for _, used := range tpNames {
		if !used {
			return true
		}
	}
	return false
}

func hasModifier(n *ast.Node, kind ast.Kind) bool {
	if n == nil || n.Modifiers() == nil {
		return false
	}
	for _, mod := range n.Modifiers().Nodes {
		if mod.Kind == kind {
			return true
		}
	}
	return false
}

type deferredIfaceSub struct {
	derived uint32
	base    uint32
}

func (c *irModuleChecker) traceRecDiff(a, b uint32, d int) {
	if !irTraceEnabled || d > 6 || int(a) >= len(c.arena.kinds) || int(b) >= len(c.arena.kinds) {
		return
	}
	if c.arena.kinds[a] == tkNominal && c.arena.kinds[b] == tkNominal && c.arena.dataA[a] == c.arena.dataA[b] && c.arena.dataB[a] == invalidIRID && c.arena.dataB[b] == invalidIRID {
		ma, mb := uint32(c.arena.masks[a]), uint32(c.arena.masks[b])
		if ma != invalidIRID && mb != invalidIRID {
			c.traceRecDiff(ma, mb, d+1)
			return
		}
	}
	if c.arena.kinds[a] == tkNominal && c.arena.dataB[a] != invalidIRID {
		a = c.arena.dataB[a]
	}
	if c.arena.kinds[b] == tkNominal && c.arena.dataB[b] != invalidIRID {
		b = c.arena.dataB[b]
	}
	if c.arena.kinds[a] == tkFunction && c.arena.kinds[b] == tkFunction {
		ast0, acnt := c.arena.dataA[a], c.arena.dataB[a]
		bst0, bcnt := c.arena.dataA[b], c.arena.dataB[b]
		if !c.arena.isSubtype(c.arena.elems[ast0+acnt], c.arena.elems[bst0+bcnt], 32) {
			irTrace(c.file, "  diff[%d]: fn ret %d(k=%d) not <: %d(k=%d)", d, c.arena.elems[ast0+acnt], c.arena.kinds[c.arena.elems[ast0+acnt]], c.arena.elems[bst0+bcnt], c.arena.kinds[c.arena.elems[bst0+bcnt]])
			c.traceRecDiff(c.arena.elems[ast0+acnt], c.arena.elems[bst0+bcnt], d+1)
		}
		for i := uint32(0); i < acnt && i < bcnt; i++ {
			if !c.arena.isSubtype(c.arena.elems[bst0+i], c.arena.elems[ast0+i], 32) {
				irTrace(c.file, "  diff[%d]: fn param[%d] dst %d(k=%d) not <: src %d(k=%d)", d, i, c.arena.elems[bst0+i], c.arena.kinds[c.arena.elems[bst0+i]], c.arena.elems[ast0+i], c.arena.kinds[c.arena.elems[ast0+i]])
				c.traceRecDiff(c.arena.elems[bst0+i], c.arena.elems[ast0+i], d+1)
			}
		}
		return
	}
	if c.arena.kinds[a] == tkArray && c.arena.kinds[b] == tkArray {
		irTrace(c.file, "  diff[%d]: arr elem %d(k=%d f=%d a=%d b=%d) not <: %d(k=%d f=%d a=%d b=%d)",
			d, c.arena.dataA[a], c.arena.kinds[c.arena.dataA[a]], c.arena.flags[c.arena.dataA[a]], c.arena.dataA[c.arena.dataA[a]], c.arena.dataB[c.arena.dataA[a]],
			c.arena.dataA[b], c.arena.kinds[c.arena.dataA[b]], c.arena.flags[c.arena.dataA[b]], c.arena.dataA[c.arena.dataA[b]], c.arena.dataB[c.arena.dataA[b]])
		c.traceRecDiff(c.arena.dataA[a], c.arena.dataA[b], d+1)
		return
	}
	if c.arena.kinds[a] == tkUnion {
		ast0, acnt := c.arena.dataA[a], c.arena.dataB[a]
		for i := uint32(0); i < acnt; i++ {
			am := c.arena.elems[ast0+i]
			if !c.arena.isSubtype(am, b, 32) {
				irTrace(c.file, "  diff[%d]: union lhs[%d/%d] %d(k=%d f=%d a=%d b=%d) not <: %d(k=%d b=%d)",
					d, i, acnt, am, c.arena.kinds[am], c.arena.flags[am], c.arena.dataA[am], c.arena.dataB[am], b, c.arena.kinds[b], c.arena.dataB[b])
				if c.arena.kinds[b] == tkUnion && i < c.arena.dataB[b] {
					c.traceRecDiff(am, c.arena.elems[c.arena.dataA[b]+i], d+1)
				}
				break
			}
		}
		return
	}
	if c.arena.kinds[b] == tkIntersection {
		bst, bcnt := c.arena.dataA[b], c.arena.dataB[b]
		for i := uint32(0); i < bcnt; i++ {
			bm := c.arena.elems[bst+i]
			if !c.arena.isSubtype(a, bm, 32) {
				irTrace(c.file, "  diff[%d]: inter rhs[%d] %d(k=%d f=%d a=%d b=%d) failed", d, i, bm, c.arena.kinds[bm], c.arena.flags[bm], c.arena.dataA[bm], c.arena.dataB[bm])
				c.traceRecDiff(a, bm, d+1)
			}
		}
		return
	}
	if c.arena.kinds[b] == tkUnion && c.arena.dataB[b] > 0 {
		c.traceRecDiff(a, c.arena.elems[c.arena.dataA[b]], d+1)
		return
	}
	if c.arena.kinds[a] == tkTuple && c.arena.kinds[b] == tkTuple {
		ast0, acnt := c.arena.dataA[a], c.arena.dataB[a]
		bst0, bcnt := c.arena.dataA[b], c.arena.dataB[b]
		for i := uint32(0); i < acnt && i < bcnt; i++ {
			ae, be := c.arena.elems[ast0+i], c.arena.elems[bst0+i]
			if !c.arena.isSubtype(ae, be, 32) {
				irTrace(c.file, "  diff[%d]: tuple[%d] %d(k=%d) not <: %d(k=%d)", d, i, ae, c.arena.kinds[ae], be, c.arena.kinds[be])
				c.traceRecDiff(ae, be, d+1)
			}
		}
		return
	}
	if c.arena.kinds[a] == tkIntersection && c.arena.kinds[b] == tkFunction {
		ast0, acnt := c.arena.dataA[a], c.arena.dataB[a]
		for i := uint32(0); i < acnt; i++ {
			am := c.arena.elems[ast0+i]
			if c.arena.kinds[am] == tkFunction {
				c.traceRecDiff(am, b, d+1)
			}
		}
		return
	}
	if c.arena.kinds[a] == tkTuple && c.arena.kinds[b] == tkArray {
		ast0, acnt := c.arena.dataA[a], c.arena.dataB[a]
		bel := c.arena.dataA[b]
		for i := uint32(0); i < acnt; i++ {
			ae := c.arena.elems[ast0+i]
			if !c.arena.isSubtype(ae, bel, 32) {
				argSym := ""
				if mID := uint32(c.arena.masks[bel]); int(mID) < len(c.arena.kinds) && c.arena.kinds[mID] == tkTypeParam {
					argSym = c.keyNames[c.arena.dataA[mID]]
				}
				irTrace(c.file, "  diff[%d]: tuple[%d] %d(k=%d f=%d a=%d b=%d) not <: arrEl %d(k=%d f=%d m=%d(%s) a=%d b=%d)",
					d, i, ae, c.arena.kinds[ae], c.arena.flags[ae], c.arena.dataA[ae], c.arena.dataB[ae],
					bel, c.arena.kinds[bel], c.arena.flags[bel], c.arena.masks[bel], argSym, c.arena.dataA[bel], c.arena.dataB[bel])
				return
			}
		}
	}
	if c.arena.kinds[a] != tkRecord || c.arena.kinds[b] != tkRecord {
		extra := ""
		if c.arena.kinds[a] == tkRecord && c.arena.dataB[a] == 1 {
			extra = " prop0=" + c.keyNames[c.arena.propKeys[c.arena.dataA[a]]]
		}
		irTrace(c.file, "  diff[%d]: a=%d(k=%d f=%d a=%d b=%d%s) not <: b=%d(k=%d f=%d a=%d b=%d)",
			d, a, c.arena.kinds[a], c.arena.flags[a], c.arena.dataA[a], c.arena.dataB[a], extra,
			b, c.arena.kinds[b], c.arena.flags[b], c.arena.dataA[b], c.arena.dataB[b])
		return
	}
	bst, bcnt := c.arena.dataA[b], c.arena.dataB[b]
	for i := uint32(0); i < bcnt; i++ {
		bk := c.arena.propKeys[bst+i]
		bt := c.arena.propTypes[bst+i]
		bf := c.arena.propFlags[bst+i]
		at, af, ok := c.arena.lookupProp(a, bk, 16)
		if !ok {
			if bf&flagOptional == 0 {
				irTrace(c.file, "  diff[%d]: missing prop %q", d, c.keyNames[bk])
			}
			continue
		}
		if !c.arena.isSubtype(at, bt, 32) {
			irTrace(c.file, "  diff[%d]: prop %q: %d(k=%d f=%d) not <: %d(k=%d f=%d)",
				d, c.keyNames[bk], at, c.arena.kinds[at], af, bt, c.arena.kinds[bt], bf)
			c.traceRecDiff(at, bt, d+1)
		}
	}
}

// 共用体では全分岐、交差型では少なくとも一つの分岐でキーが保証される必要がある。
func (c *irModuleChecker) guaranteesKey(target, key, fuel uint32) bool {
	if fuel == 0 || int(target) >= len(c.arena.kinds) || int(key) >= len(c.arena.kinds) {
		return false
	}
	switch c.arena.kinds[target] {
	case tkUnion, tkIntersection:
		all := c.arena.kinds[target] == tkUnion
		start, count := c.arena.dataA[target], c.arena.dataB[target]
		for _, part := range c.arena.elems[start:start+count] {
			if c.guaranteesKey(part, key, fuel-1) != all {
				return !all
			}
		}
		return all && count > 0
	case tkRecord:
		if domain, ok := c.mappedDomains[target]; ok {
			return c.inKeyDomain(key, domain, fuel-1)
		}
		if c.arena.kinds[key] == tkLiteral && c.arena.masks[key] == irMaskString {
			start, count := c.arena.dataA[target], c.arena.dataB[target]
			for _, prop := range c.arena.propKeys[start:start+count] {
				if prop == c.arena.dataA[key] {
					return true
				}
			}
		}
	case tkTypeParam:
		return c.inKeyDomain(key, c.evalKeyOf(target), fuel-1)
	}
	return false
}

func (c *irModuleChecker) inKeyDomain(key, domain, fuel uint32) bool {
	if fuel == 0 || int(key) >= len(c.arena.kinds) || int(domain) >= len(c.arena.kinds) {
		return false
	}
	if c.arena.kinds[domain] == tkNominal && c.arena.dataA[domain] == c.nominals["keyof"] {
		if origin, ok := c.keyOrigins[uint32(c.arena.masks[domain])]; ok && c.guaranteesKey(origin, key, fuel-1) {
			return true
		}
	}
	if key == domain {
		return true
	}
	if c.arena.kinds[domain] == tkUnion {
		start, count := c.arena.dataA[domain], c.arena.dataB[domain]
		for _, part := range c.arena.elems[start:start+count] {
			if c.inKeyDomain(key, part, fuel-1) {
				return true
			}
		}
	}
	// 交差型のキーは、いずれかの構成型が領域に含まれればよい。
	if c.arena.kinds[key] == tkIntersection {
		start, count := c.arena.dataA[key], c.arena.dataB[key]
		for _, part := range c.arena.elems[start:start+count] {
			if c.inKeyDomain(part, domain, fuel-1) {
				return true
			}
		}
	}
	if c.arena.kinds[key] == tkTypeParam {
		return c.inKeyDomain(c.arena.dataB[key], domain, fuel-1)
	}
	return false
}

func (c *irModuleChecker) checkConstraintSubtype(argTID, conTID uint32, fuel uint32) bool {
	if fuel == 0 || int(argTID) >= len(c.arena.kinds) || int(conTID) >= len(c.arena.kinds) {
		return false
	}
	if conTID == c.tNever && c.arena.kinds[argTID] == tkTypeParam && c.arena.dataB[argTID] == c.tNever {
		return true
	}
	if c.arena.isSubtype(argTID, conTID, fuel) {
		return true
	}
	if c.jsxAlias != nil {
		if c.arena.kinds[conTID] == tkIntersection {
			for i := uint32(0); i < c.arena.dataB[conTID]; i++ {
				part := c.arena.elems[c.arena.dataA[conTID]+i]
				if !c.checkConstraintSubtype(argTID, part, fuel-1) {
					return false
				}
			}
			return true
		}
		if c.arena.kinds[conTID] == tkRecord && c.arena.dataB[conTID] == 1 {
			i := c.arena.dataA[conTID]
			if c.arena.propKeys[i] == c.internKey("currentTarget") && c.arena.propFlags[i]&flagReadonly != 0 {
				pt, flags, ok := c.arena.lookupProp(argTID, c.arena.propKeys[i], fuel-1)
				return ok && flags&flagOptional == 0 && c.checkConstraintSubtype(pt, c.arena.propTypes[i], fuel-1)
			}
		}
		if c.arena.kinds[argTID] == tkNominal && c.arena.kinds[conTID] == tkNominal {
			for _, base := range []string{"EventTarget", "Event"} {
				if c.arena.dataA[conTID] != c.nominals[base] {
					continue
				}
				for name, id := range c.nominals {
					if id == c.arena.dataA[argTID] && c.domExtends(name, base, 0) {
						return true
					}
				}
			}
		}
	}
	if c.arena.kinds[argTID] == tkTypeParam {
		if bound := c.arena.dataB[argTID]; int(bound) < len(c.arena.kinds) {
			switch c.arena.kinds[bound] {
			case tkTuple, tkUnion:
				return c.checkConstraintSubtype(bound, conTID, fuel-1)
			}
		}
	}
	if fuel > 0 && c.arena.kinds[argTID] == tkUnion {
		start, count := c.arena.dataA[argTID], c.arena.dataB[argTID]
		for i := uint32(0); i < count; i++ {
			if !c.checkConstraintSubtype(c.arena.elems[start+i], conTID, fuel-1) {
				return false
			}
		}
		return true
	}
	if fuel > 0 && c.anyClassInstance[conTID] {
		if decl := c.classDeclByType[argTID]; decl != nil {
			if decl == c.classDeclByType[conTID] {
				return true
			}
			if info := c.classInfos[decl.Name().Text()]; info != nil && info.clsNode == decl && info.hasBase && info.baseNom != invalidIRID {
				return c.checkConstraintSubtype(info.baseNom, conTID, fuel-1)
			}
		}
	}
	if c.arena.kinds[argTID] == tkTuple && c.arena.kinds[conTID] == tkTuple && c.arena.flags[conTID]&flagRest != 0 && c.arena.flags[argTID]&flagOptional == 0 && c.arena.flags[conTID]&flagOptional == 0 && c.arena.flags[argTID]&flagReadonly <= c.arena.flags[conTID]&flagReadonly {
		start, count := c.arena.dataA[argTID], c.arena.dataB[argTID]
		dst, n := c.arena.dataA[conTID], c.arena.dataB[conTID]
		if n > 0 && count >= n {
			elem := c.arena.elems[dst]
			for i := uint32(1); i < n; i++ {
				if c.arena.elems[dst+i] != elem {
					return false
				}
			}
			for i := uint32(0); i < count; i++ {
				if !c.arena.isSubtype(c.arena.elems[start+i], elem, fuel) {
					return false
				}
			}
			return true
		}
	}
	// Variadic tuple with rest type-param elements (e.g. `readonly [...infer Prefix extends SomeType[], infer Tail extends SomeType]`):
	// assignable to `readonly T[]` when every element is either `<: T` or a rest `tkTypeParam` whose constraint is `<: conTID`.
	effArg := argTID
	if int(effArg) < len(c.arena.kinds) && c.arena.kinds[effArg] == tkTypeParam && c.arena.dataB[effArg] != invalidIRID {
		effArg = c.arena.dataB[effArg]
	}
	if int(effArg) < len(c.arena.kinds) && c.arena.kinds[effArg] == tkTuple && c.arena.flags[effArg]&flagRest != 0 &&
		int(conTID) < len(c.arena.kinds) && c.arena.kinds[conTID] == tkArray {
		// Respect readonly direction: readonly tuple cannot assign to mutable array.
		if c.arena.flags[effArg]&flagReadonly == 0 || c.arena.flags[conTID]&flagReadonly != 0 {
			arrEl := c.arena.dataA[conTID]
			tst, tcnt := c.arena.dataA[effArg], c.arena.dataB[effArg]
			allOK := true
			for ti := uint32(0); ti < tcnt; ti++ {
				el := c.arena.elems[tst+ti]
				if c.arena.isSubtype(el, arrEl, fuel) {
					continue
				}
				if int(el) < len(c.arena.kinds) && c.arena.kinds[el] == tkTypeParam && c.arena.isSubtype(el, conTID, fuel) {
					continue
				}
				allOK = false
				break
			}
			if allOK {
				return true
			}
		}
	}
	// Contravariance of keyof: if T <: C then keyof C <: keyof T, so arg <: keyof C implies arg <: keyof T.
	if keyofSym := c.nominals["keyof"]; keyofSym != 0 && int(conTID) < len(c.arena.kinds) &&
		c.arena.kinds[conTID] == tkNominal && c.arena.dataA[conTID] == keyofSym {
		target := uint32(c.arena.masks[conTID])
		if int(target) < len(c.arena.kinds) && c.arena.kinds[target] == tkUnion && c.guaranteesKey(target, argTID, fuel-1) {
			return true
		}
		if int(target) < len(c.arena.kinds) && c.arena.kinds[target] == tkTypeParam {
			if con := c.arena.dataB[target]; con != invalidIRID && con != c.tUnknown {
				if c.arena.isSubtype(argTID, c.evalKeyOf(con), fuel) {
					return true
				}
			}
		}
	}
	return false
}

func (c *irModuleChecker) drainPendingConstraintSubs() bool {
	if len(c.resolving) > 0 || len(c.pendingConstraintSubs) == 0 {
		return true
	}
	subs := c.pendingConstraintSubs
	c.pendingConstraintSubs = nil
	for _, ds := range subs {
		if !c.checkConstraintSubtype(ds.derived, ds.base, 64) {
			irTrace(c.file, "drainPendingConstraintSubs failed: %d(k=%d f=%d) not <: %d(k=%d f=%d)", ds.derived, c.arena.kinds[ds.derived], c.arena.flags[ds.derived], ds.base, c.arena.kinds[ds.base], c.arena.flags[ds.base])
			if irTraceEnabled && c.arena.kinds[ds.derived] == tkTuple {
				c.traceRecDiff(ds.derived, ds.base, 0)
				if c.arena.dataB[ds.derived] > 0 {
					e0 := c.arena.elems[c.arena.dataA[ds.derived]]
					if c.arena.kinds[e0] == tkTypeParam {
						b0 := c.arena.dataB[e0]
						irTrace(c.file, "  tuple[0] tp=%q con=%d(k=%d f=%d a=%d)", c.keyNames[c.arena.dataA[e0]], b0, c.arena.kinds[b0], c.arena.flags[b0], c.arena.dataA[b0])
					}
				}
			}
			if irTraceEnabled && c.arena.kinds[ds.derived] == tkTypeParam {
				con := c.arena.dataB[ds.derived]
				if con != invalidIRID && int(con) < len(c.arena.kinds) {
					irTrace(c.file, "  tp constraint=%d(k=%d)", con, c.arena.kinds[con])
					c.traceRecDiff(con, ds.base, 0)
				} else {
					irTrace(c.file, "  tp constraint=unconstrained")
				}
			}
			if irTraceEnabled && c.arena.kinds[ds.derived] == tkUnion {
				ust, ucnt := c.arena.dataA[ds.derived], c.arena.dataB[ds.derived]
				for ui := uint32(0); ui < ucnt; ui++ {
					um := c.arena.elems[ust+ui]
					if !c.arena.isSubtype(um, ds.base, 64) {
						irTrace(c.file, "  union lhs[%d] %d(k=%d a=%d b=%d) not <: %d(k=%d a=%d b=%d)", ui, um, c.arena.kinds[um], c.arena.dataA[um], c.arena.dataB[um], ds.base, c.arena.kinds[ds.base], c.arena.dataA[ds.base], c.arena.dataB[ds.base])
						c.traceRecDiff(um, ds.base, 0)
						break
					}
				}
			}
			return false
		}
	}
	return true
}

func (c *irModuleChecker) drainPendingFnSubs() bool {
	if len(c.fnValResolving) > 0 || len(c.pendingFnSubs) == 0 {
		return true
	}
	subs := c.pendingFnSubs
	c.pendingFnSubs = nil
	for _, ds := range subs {
		if !c.arena.isSubtype(ds.derived, ds.base, 64) {
			irTrace(c.file, "drainPendingFnSubs failed: %d(k=%d) not <: %d(k=%d)", ds.derived, c.arena.kinds[ds.derived], ds.base, c.arena.kinds[ds.base])
			if irTraceEnabled && c.arena.kinds[ds.derived] == tkUnion {
				ust, ucnt := c.arena.dataA[ds.derived], c.arena.dataB[ds.derived]
				for ui := uint32(0); ui < ucnt; ui++ {
					um := c.arena.elems[ust+ui]
					if !c.arena.isSubtype(um, ds.base, 64) {
						irTrace(c.file, "  union lhs[%d] %d(k=%d a=%d b=%d) not <: %d(k=%d a=%d b=%d)", ui, um, c.arena.kinds[um], c.arena.dataA[um], c.arena.dataB[um], ds.base, c.arena.kinds[ds.base], c.arena.dataA[ds.base], c.arena.dataB[ds.base])
						c.traceRecDiff(um, ds.base, 0)
						break
					}
				}
			}
			return false
		}
	}
	return true
}

func (c *irModuleChecker) suppressesLine(node *ast.Node) bool {
	return c.suppressesDiagnostic(node, false)
}

func (c *irModuleChecker) suppressesDiagnostic(node *ast.Node, confirmed bool) bool {
	if node == nil || (len(c.ignoredLines) == 0 && len(c.expectErrorLines) == 0) {
		return false
	}
	pos := scanner.SkipTrivia(c.file.Text(), node.Pos())
	line, _ := scanner.GetECMALineAndUTF16CharacterOfPosition(c.file, pos)
	if c.ignoredLines[line] {
		return true
	}
	if _, isExp := c.expectErrorLines[line]; isExp {
		// TSXでは未実装の構文を理由に期待エラーを消費しない。
		if c.file.ScriptKind == core.ScriptKindTSX && !confirmed {
			return false
		}
		c.expectErrorLines[line] = true
		return true
	}
	return false
}

// irVerifiedModule is the unified verified-IR checker entry point backed by
// PulsecTypeSets + PulsecTypeFlow + PulsecTypeIR + PulsecTypeOps + PulsecStmtCheck
// (F*/Pulse/KaRaMeL/C-with-PAL/CBMC).
type sharedAmbientIndex struct {
	once  sync.Once
	decls map[string]*ast.Node
	files map[string]*ast.SourceFile
}

func (s *sharedAmbientIndex) lookup(p *compiler.Program, name string) (*ast.Node, *ast.SourceFile) {
	s.once.Do(func() {
		s.decls = make(map[string]*ast.Node, 2048)
		s.files = make(map[string]*ast.SourceFile, 2048)
		for _, sf := range p.GetSourceFiles() {
			globalFile := sf.IsDeclarationFile && !ast.IsExternalModule(sf)
			for _, stmt := range sf.Statements.Nodes {
				if stmt.Kind == ast.KindModuleDeclaration && ast.IsGlobalScopeAugmentation(stmt) && ast.IsExternalModule(sf) {
					body := stmt.AsModuleDeclaration().Body
					if body != nil && body.Kind == ast.KindModuleBlock {
						for _, member := range body.AsModuleBlock().Statements.Nodes {
							s.indexGlobal(sf, member)
						}
					}
				} else if globalFile && (stmt.Kind != ast.KindVariableStatement || !p.IsSourceFileDefaultLibrary(sf.Path())) {
					s.indexGlobal(sf, stmt)
				}
			}
		}
	})
	return s.decls[name], s.files[name]
}

func (s *sharedAmbientIndex) indexGlobal(sf *ast.SourceFile, stmt *ast.Node) {
	switch stmt.Kind {
	case ast.KindClassDeclaration:
		if stmt.Name() != nil && ast.IsIdentifier(stmt.Name()) {
			key := "class:" + stmt.Name().Text()
			s.decls[key], s.files[key] = stmt, sf
		}
	case ast.KindInterfaceDeclaration, ast.KindTypeAliasDeclaration:
		name := stmt.Name().Text()
		if s.decls[name] == nil {
			s.decls[name], s.files[name] = stmt, sf
		}
	case ast.KindVariableStatement:
		for _, d := range stmt.AsVariableStatement().DeclarationList.AsVariableDeclarationList().Declarations.Nodes {
			if ast.IsIdentifier(d.Name()) && d.Type() != nil {
				name := "var:" + d.Name().Text()
				s.decls[name], s.files[name] = d, sf
			}
		}
	}
}

func irVerifiedModule(p *compiler.Program, f *ast.SourceFile, augmented map[*ast.SourceFile]bool, names standardNames, sharedAmb *sharedAmbientIndex) (verified bool) {
	if irTraceEnabled {
		defer func() {
			if !verified {
				irTrace(f, "not verified")
			}
		}()
	}
	if f == nil || f.IsDeclarationFile || augmented[f] || names.globals == nil {
		return false
	}
	if len(f.Diagnostics()) != 0 || len(f.DiagnosticDirectives()) != 0 ||
		len(f.ReferencedFiles) != 0 || len(f.TypeReferenceDirectives) != 0 || len(f.LibReferenceDirectives) != 0 {
		return false
	}
	if p.Options().VerbatimModuleSyntax.IsTrue() && p.GetEmitModuleFormatOfFile(f) == core.ModuleKindCommonJS {
		return false
	}
	// Validate merged-declaration consistency (TS2395 mixed export/local, TS2300 duplicate type alias/class).
	for name, sym := range f.Locals {
		switch name {
		case "any", "unknown", "never", "object", "string", "number", "boolean", "symbol", "bigint", "void", "undefined", "null", "intrinsic":
			for _, d := range sym.Declarations {
				if d.Kind == ast.KindTypeAliasDeclaration || d.Kind == ast.KindInterfaceDeclaration || d.Kind == ast.KindClassDeclaration {
					irTrace(f, "reserved type name %s", name)
					return false
				}
			}
		}
		if len(sym.Declarations) <= 1 {
			continue
		}
		var nTypeExp, nTypeLoc, nValExp, nValLoc, nAlias, nClass, nIface int
		for _, d := range sym.Declarations {
			if ast.IsImportSpecifier(d) || ast.IsImportClause(d) || ast.IsNamespaceImport(d) {
				continue
			}
			declNode := d
			if ast.IsVariableDeclaration(d) && d.Parent != nil && d.Parent.Parent != nil && ast.IsVariableStatement(d.Parent.Parent) {
				declNode = d.Parent.Parent
			}
			isExp := hasModifier(declNode, ast.KindExportKeyword)
			switch d.Kind {
			case ast.KindTypeAliasDeclaration:
				nAlias++
				if isExp {
					nTypeExp++
				} else {
					nTypeLoc++
				}
			case ast.KindInterfaceDeclaration:
				nIface++
				if isExp {
					nTypeExp++
				} else {
					nTypeLoc++
				}
			case ast.KindClassDeclaration:
				nClass++
				if isExp {
					nTypeExp++
					nValExp++
				} else {
					nTypeLoc++
					nValLoc++
				}
			case ast.KindEnumDeclaration:
				if isExp {
					nTypeExp++
					nValExp++
				} else {
					nTypeLoc++
					nValLoc++
				}
			default:
				if isExp {
					nValExp++
				} else {
					nValLoc++
				}
			}
		}
		if (nTypeExp > 0 && nTypeLoc > 0) || (nValExp > 0 && nValLoc > 0) || nAlias > 1 || nClass > 1 || nIface > 1 || (nAlias > 0 && (nIface > 0 || nClass > 0)) {
			irTrace(f, "merged decl mismatch: tExp=%d tLoc=%d vExp=%d vLoc=%d alias=%d cls=%d iface=%d", nTypeExp, nTypeLoc, nValExp, nValLoc, nAlias, nClass, nIface)
			return false
		}
	}
	c := newIRModuleChecker(p, f, augmented, names)
	c.sharedAmb = sharedAmb
	// 大きな呼び出し可能インターフェースの実装では、オーバーロードの推論に外部の型が必要になる。
	for _, stmt := range f.Statements.Nodes {
		if stmt.Kind == ast.KindInterfaceDeclaration && len(stmt.Members()) >= 15 &&
			slices.ContainsFunc(stmt.Members(), func(m *ast.Node) bool { return m.Kind == ast.KindCallSignature }) {
			c.conservativeDeferral = true
			break
		}
	}
	verified = c.verifyBody()
	retry := !verified && !c.conservativeDeferral && c.deferredInstances != nil
	c.releaseArena()
	if !retry {
		return verified
	}
	// 再帰型の展開順に依存する場合は、独立した環境で従来の深さまで展開して再検証する。
	c = newIRModuleChecker(p, f, augmented, names)
	defer c.releaseArena()
	c.sharedAmb = sharedAmb
	c.conservativeDeferral = true
	return c.verifyBody()
}

func (c *irModuleChecker) verifyBody() bool {
	p, f := c.program, c.file
	fileText := f.Text()
	fileLines := strings.Split(fileText, "\n")
	for _, d := range f.CommentDirectives {
		line, _ := scanner.GetECMALineAndUTF16CharacterOfPosition(f, d.Loc.End())
		targetLine := line + 1
		// Skip intervening blank or comment-only lines (e.g. `// eslint-disable-next-line ...`)
		// so directives attach to the actual statement line, matching TypeScript's rule.
		for targetLine < len(fileLines) {
			trimmed := strings.TrimSpace(fileLines[targetLine])
			if trimmed == "" || strings.HasPrefix(trimmed, "//") {
				targetLine++
				continue
			}
			break
		}
		switch d.Kind {
		case ast.CommentDirectiveKindIgnore:
			c.ignoredLines[targetLine] = true
		case ast.CommentDirectiveKindExpectError:
			c.expectErrorLines[targetLine] = false
		default:
			return false
		}
	}
	if !c.loadImports() {
		irTrace(f, "loadImports failed")
		return false
	}

	if f.ScriptKind == core.ScriptKindTSX {
		name := p.Options().JsxFactory
		file, d := c.importFile[name], c.imported[name]
		if file != nil && file.IsDeclarationFile && file.Symbol != nil && d != nil && ast.IsFunctionDeclaration(d) && d.Name() != nil && !c.importTypeOnly[name] {
			if factory := file.Symbol.Exports[d.Name().Text()]; factory != nil {
				if ns := factory.Exports["JSX"]; ns != nil && len(ns.Declarations) == 1 && ns.Declarations[0].Kind == ast.KindImportEqualsDeclaration {
					c.jsxAlias = ns.Declarations[0]
				}
			}
		}
	}

	// Pass 0: register simple top-level consts so `type X = typeof X` works in Pass 1.
	modProg := stmtProgram{}
	modVars := map[string]*irVar{}
	nextModSlot := uint32(0)
	reqUse := uint32(0)
	if p.Options().NoUnusedLocals.IsTrue() {
		reqUse = uint32(vfRequireUsed)
	}
	modCtx := &irFuncCtx{
		c:        c,
		prog:     &modProg,
		vars:     modVars,
		nextSlot: &nextModSlot,
		reqUse:   0,
	}

	// Pass 1: register top-level type aliases, interfaces, classes, and function signatures.
	// Overloaded functions share a name and become an intersection of tkFunction nodes.
	fnGroups := map[string][]*ast.Node{}
	for _, stmt := range f.Statements.Nodes {
		if stmt.Kind == ast.KindFunctionDeclaration && stmt.Name() != nil && ast.IsIdentifier(stmt.Name()) {
			nm := stmt.Name().Text()
			fnGroups[nm] = append(fnGroups[nm], stmt)
		}
	}
	processedFnGroup := map[string]bool{}
	checkedVars := map[*ast.Node]bool{}
	checkedFns := map[*ast.Node]bool{}
	for _, stmt := range f.Statements.Nodes {
		switch stmt.Kind {
		case ast.KindVariableStatement:
			decls := stmt.AsVariableStatement().DeclarationList.AsVariableDeclarationList().Declarations.Nodes
			deferCall := len(decls) == 1 && decls[0].Type() != nil && decls[0].Initializer() != nil && decls[0].Initializer().Kind == ast.KindCallExpression
			if !deferCall && c.checkTopLevelVarStmt(stmt, modCtx, reqUse) {
				checkedVars[stmt] = true
			} else {
				// Pre-register explicitly annotated top-level `const fn = (a: T): R => ...` signatures
				// so mutually recursive or forward-referenced module-level arrow functions resolve in Pass 2.
				declList := stmt.AsVariableStatement().DeclarationList.AsVariableDeclarationList()
				for _, d := range declList.Declarations.Nodes {
					vd := d.AsVariableDeclaration()
					if !ast.IsIdentifier(vd.Name()) {
						continue
					}
					nm := vd.Name().Text()
					if _, exists := c.moduleVals[nm]; exists {
						continue
					}
					if vd.Type != nil {
						if tid, okT := c.lowerTypeNode(f, vd.Type, 0); okT {
							c.moduleVals[nm] = tid
						}
					} else if vd.Initializer != nil && (vd.Initializer.Kind == ast.KindArrowFunction || vd.Initializer.Kind == ast.KindFunctionExpression) {
						fn := vd.Initializer
						retNode := fn.Type()
						if retNode == nil && fn.Body() != nil && ast.IsBlock(fn.Body()) {
							stmts := fn.Body().Statements()
							if len(stmts) > 0 && stmts[len(stmts)-1].Kind == ast.KindReturnStatement && ast.IsIdentifier(stmts[len(stmts)-1].Expression()) {
								retName := stmts[len(stmts)-1].Expression().Text()
								for _, bs := range stmts {
									if bs.Kind == ast.KindVariableStatement {
										for _, bvd := range bs.AsVariableStatement().DeclarationList.AsVariableDeclarationList().Declarations.Nodes {
											if ast.IsIdentifier(bvd.Name()) && bvd.Name().Text() == retName && bvd.Type() != nil {
												retNode = bvd.Type()
												break
											}
										}
									}
								}
							}
						}
						if retNode != nil {
							allTyped := true
							for _, p := range fn.Parameters() {
								if p.Type() == nil && p.Initializer() == nil {
									allTyped = false
									break
								}
							}
							if allTyped {
								if sigT, okS := c.lowerSignatureType(f, fn, retNode, 0); okS {
									c.moduleVals[nm] = sigT
								}
							}
						}
					}
				}
			}
		case ast.KindTypeAliasDeclaration:
			if t := stmt.Type(); t != nil && t.Kind == ast.KindTypeReference && ast.IsIdentifier(t.AsTypeReferenceNode().TypeName) && t.AsTypeReferenceNode().TypeName.Text() == "ReturnType" && len(t.TypeArguments()) == 1 && t.TypeArguments()[0].Kind == ast.KindTypeQuery {
				if id := t.TypeArguments()[0].AsTypeQueryNode().ExprName; ast.IsIdentifier(id) && processedFnGroup[id.Text()] && len(fnGroups[id.Text()]) == 1 {
					fn := fnGroups[id.Text()][0]
					if fn.Type() == nil && fn.Body() != nil && len(fn.TypeParameters()) == 0 && !checkedFns[fn] && c.checkFunctionDecl(fn) {
						checkedFns[fn] = true
					}
				}
			}
			if (reqUse != 0 || c.program.Options().NoUnusedParameters.IsTrue()) && hasUnusedTypeParam(stmt) {
				irTrace(f, "unused type param in alias %s", stmt.Name().Text())
				return false
			}
			prev, ok := c.bindDeclTypeParams(f, stmt.TypeParameters())
			if !ok {
				irTrace(f, "generic top-level type alias %s params failed", stmt.Name().Text())
				return false
			}
			placeholder := c.internNominal("alias:"+stmt.Name().Text(), invalidIRID, invalidIRID)
			c.arena.addFlags(placeholder, flagAlias)
			if stmt.Type() != nil && stmt.Type().Kind == ast.KindConditionalType {
				placeholder = c.tNever
			}
			c.resolving[stmt] = placeholder
			if stmt.Type() != nil && (stmt.Type().Kind == ast.KindTypeReference || stmt.Type().Kind == ast.KindUnionType || stmt.Type().Kind == ast.KindIntersectionType || stmt.Type().Kind == ast.KindParenthesizedType) {
				c.directAlias[stmt] = c.guardedDepth
			}
			tid, ok := c.lowerTypeNode(f, stmt.Type(), 0)
			delete(c.resolving, stmt)
			delete(c.directAlias, stmt)
			c.typeParamEnv = prev
			if !ok {
				irTrace(f, "top-level type alias %s failed", stmt.Name().Text())
				return false
			}
			if placeholder != c.tNever {
				c.arena.patchDataB(placeholder, tid)
				if len(stmt.TypeParameters()) == 0 {
					c.arena.addFlags(placeholder, flagAlias)
					c.typeCache[stmt] = tid
				}
			}
			if !c.drainPendingConstraintSubs() {
				return false
			}
		case ast.KindEnumDeclaration:
			valT, ok := c.lowerEnumValueType(stmt)
			if !ok {
				irTrace(f, "enum %v failed", stmt.Name())
				return false
			}
			c.moduleVals[stmt.Name().Text()] = valT
		case ast.KindModuleDeclaration:
			if !c.checkJSXAugmentation(stmt) && !c.checkNamespaceDecl(f, stmt, modCtx, reqUse) {
				irTrace(f, "namespace %v failed", stmt.Name())
				return false
			}
		case ast.KindInterfaceDeclaration:
			if (reqUse != 0 || c.program.Options().NoUnusedParameters.IsTrue()) && hasUnusedTypeParam(stmt) {
				irTrace(f, "unused type param in interface %s", stmt.Name().Text())
				return false
			}
			prev, ok := c.bindDeclTypeParams(f, stmt.TypeParameters())
			if !ok {
				irTrace(f, "generic top-level interface %s params failed", stmt.Name().Text())
				return false
			}
			placeholder := c.internNominal(stmt.Name().Text(), invalidIRID, invalidIRID)
			c.arena.addFlags(placeholder, flagAlias)
			c.resolving[stmt] = placeholder
			// 最上位の宣言も入れ子の具体化と同じように再帰の深さに数える。
			c.resolvingDeclCnt[stmt]++
			tid, ok := c.lowerInterface(f, stmt, 0)
			c.resolvingDeclCnt[stmt]--
			delete(c.resolving, stmt)
			c.typeParamEnv = prev
			if !ok {
				irTrace(f, "top-level interface %s failed", stmt.Name().Text())
				return false
			}
			if placeholder != c.tNever {
				c.arena.patchDataB(placeholder, tid)
				if len(stmt.TypeParameters()) == 0 {
					c.typeCache[stmt] = tid
				}
			}
			if !c.drainPendingConstraintSubs() {
				return false
			}
		case ast.KindClassDeclaration:
			if !c.registerClassDecl(stmt) {
				irTrace(f, "registerClassDecl failed: %v", stmt.Name())
				return false
			}
		case ast.KindFunctionDeclaration:
			if stmt.Name() == nil {
				if !hasModifier(stmt, ast.KindDefaultKeyword) {
					return false
				}
				if _, ok := c.lowerSignatureType(f, stmt, stmt.Type(), 0); !ok {
					irTrace(f, "fn sig <default> failed")
					return false
				}
				continue
			}
			if !ast.IsIdentifier(stmt.Name()) {
				return false
			}
			name := stmt.Name().Text()
			if processedFnGroup[name] {
				continue
			}
			processedFnGroup[name] = true
			fnKey := "fn:" + f.FileName() + ":" + name
			if cached, okC := c.fnSymCache[fnKey]; okC {
				c.moduleVals[name] = cached
				continue
			}
			fnPh := c.internNominal(fnKey, invalidIRID, invalidIRID)
			c.arena.addFlags(fnPh, flagAlias)
			c.fnValResolving[fnKey] = fnPh
			var sigs []uint32
			var implFT uint32
			groupOK := true
			for _, d := range fnGroups[name] {
				var ft uint32
				var ok bool
				if cached, okC := c.valCache[d]; okC {
					ft, ok = cached, true
				} else {
					ft, ok = c.lowerSignatureType(f, d, d.Type(), 0)
					if ok {
						c.valCache[d] = ft
					}
				}
				if !ok {
					groupOK = false
					break
				}
				if d.Body() == nil {
					sigs = append(sigs, ft)
				} else {
					implFT = ft
				}
			}
			delete(c.fnValResolving, fnKey)
			if !groupOK {
				c.pendingFnSubs = nil
				irTrace(f, "fn sig %s failed", name)
				return false
			}
			finalT := implFT
			if len(sigs) > 0 {
				finalT = c.addIntersection(sigs...)
			}
			c.arena.patchDataB(fnPh, finalT)
			c.fnSymCache[fnKey] = finalT
			c.moduleVals[name] = finalT
			if !c.drainPendingFnSubs() {
				irTrace(f, "fn sig %s deferred sub failed", name)
				return false
			}
			if implFT != 0 && len(sigs) > 0 {
				for _, d := range fnGroups[name] {
					if d.Body() == nil {
						if ovlFT, okO := c.valCache[d]; okO && !c.arena.isSubtype(implFT, ovlFT, 32) {
							c.suppressesLine(d)
						}
					}
				}
			}
		}
	}

	// Pass 1b: now that all top-level types, classes, and function signatures are registered,
	// pre-register explicitly typed top-level consts/lets and try checking remaining top-level vars
	// so functions can reference consts declared later in the module.
	for _, stmt := range f.Statements.Nodes {
		if stmt.Kind != ast.KindVariableStatement || checkedVars[stmt] {
			continue
		}
		dl := stmt.AsVariableStatement().DeclarationList
		isLet := (dl.Flags & ast.NodeFlagsBlockScoped) == ast.NodeFlagsLet
		for _, d := range dl.AsVariableDeclarationList().Declarations.Nodes {
			if ast.IsIdentifier(d.Name()) {
				if isLet {
					c.moduleMutable[d.Name().Text()] = true
				}
				if _, exists := c.moduleVals[d.Name().Text()]; !exists {
					if d.Type() != nil {
						if dt, ok := c.lowerTypeNode(c.file, d.Type(), 0); ok {
							c.moduleVals[d.Name().Text()] = dt
						}
					} else if d.Initializer() != nil {
						switch d.Initializer().Kind {
						case ast.KindRegularExpressionLiteral:
							c.moduleVals[d.Name().Text()] = c.tRegExp
						case ast.KindNewExpression:
							ne := d.Initializer().AsNewExpression()
							if ast.IsIdentifier(ne.Expression) && ne.Expression.Text() == "RegExp" {
								c.moduleVals[d.Name().Text()] = c.tRegExp
							}
						case ast.KindStringLiteral, ast.KindNoSubstitutionTemplateLiteral:
							if isLet {
								c.moduleVals[d.Name().Text()] = c.tString
							} else {
								c.moduleVals[d.Name().Text()] = c.addStringLiteral(d.Initializer().Text())
							}
						case ast.KindNumericLiteral:
							if isLet {
								c.moduleVals[d.Name().Text()] = c.tNumber
							} else {
								c.moduleVals[d.Name().Text()] = c.addNumberLiteral(d.Initializer().Text())
							}
						case ast.KindTrueKeyword, ast.KindFalseKeyword:
							if isLet {
								c.moduleVals[d.Name().Text()] = c.tBoolean
							} else {
								c.moduleVals[d.Name().Text()] = c.addBoolLiteral(d.Initializer().Kind == ast.KindTrueKeyword)
							}
						case ast.KindArrowFunction, ast.KindFunctionExpression:
							if d.Initializer().Type() != nil {
								if ft, ok := c.lowerSignatureType(c.file, d.Initializer(), d.Initializer().Type(), 0); ok {
									c.moduleVals[d.Name().Text()] = ft
								}
							}
						}
					}
				}
			}
		}
	}

	for pass := 0; pass < 3; pass++ {
		progress := false
		for i := len(f.Statements.Nodes) - 1; i >= 0; i-- {
			stmt := f.Statements.Nodes[i]
			if stmt.Kind == ast.KindFunctionDeclaration && stmt.Body() != nil && stmt.Type() == nil && !checkedFns[stmt] {
				if c.checkFunctionDecl(stmt) {
					checkedFns[stmt] = true
					progress = true
				}
			}
		}
		for _, stmt := range f.Statements.Nodes {
			if stmt.Kind == ast.KindVariableStatement && !checkedVars[stmt] {
				prevOps := len(modCtx.prog.opKinds)
				prevSlot := *modCtx.nextSlot
				if c.checkTopLevelVarStmt(stmt, modCtx, reqUse) {
					checkedVars[stmt] = true
					progress = true
				} else {
					modCtx.prog.opKinds = modCtx.prog.opKinds[:prevOps]
					modCtx.prog.opA = modCtx.prog.opA[:prevOps]
					modCtx.prog.opB = modCtx.prog.opB[:prevOps]
					modCtx.prog.opC = modCtx.prog.opC[:prevOps]
					*modCtx.nextSlot = prevSlot
				}
			}
		}
		if !progress {
			break
		}
	}

	// Pass 2: check every top-level statement in the module.
	checkedDecls := 0
	for _, stmt := range f.Statements.Nodes {
		switch stmt.Kind {
		case ast.KindImportDeclaration, ast.KindTypeAliasDeclaration, ast.KindInterfaceDeclaration, ast.KindEnumDeclaration, ast.KindModuleDeclaration, ast.KindEmptyStatement:
			checkedDecls++
			continue
		case ast.KindExportDeclaration:
			if !c.checkExportDecl(stmt) {
				irTrace(f, "checkExportDecl failed")
				return false
			}
			checkedDecls++
			continue
		case ast.KindExportAssignment:
			ea := stmt.AsExportAssignment()
			if ea.IsExportEquals || ea.Expression == nil {
				return false
			}
			if _, ok := modCtx.lowerExpr(ea.Expression, 0); !ok {
				irTrace(f, "checkExportAssignment failed")
				return false
			}
			checkedDecls++
			continue
		case ast.KindFunctionDeclaration:
			if stmt.Body() == nil || checkedFns[stmt] {
				checkedDecls++
				continue
			}
			if !c.checkFunctionDecl(stmt) {
				fnLabel := "<default>"
				if stmt.Name() != nil {
					fnLabel = stmt.Name().Text()
				}
				irTrace(f, "checkFunctionDecl failed: %s", fnLabel)
				return false
			}
			checkedDecls++
		case ast.KindClassDeclaration:
			if !c.checkClassDecl(stmt) {
				irTrace(f, "checkClassDecl failed: %v", stmt.Name())
				return false
			}
			checkedDecls++
		case ast.KindVariableStatement:
			if !checkedVars[stmt] && !c.checkTopLevelVarStmt(stmt, modCtx, reqUse) {
				vName := ""
				if ds := stmt.AsVariableStatement().DeclarationList.AsVariableDeclarationList().Declarations.Nodes; len(ds) > 0 && ast.IsIdentifier(ds[0].Name()) {
					vName = ds[0].Name().Text()
				}
				irTrace(f, "checkTopLevelVarStmt failed: %s", vName)
				return false
			}
			checkedDecls++
		case ast.KindIfStatement, ast.KindExpressionStatement:
			if ok, _ := modCtx.lowerStmt(stmt, 0); !ok {
				handledExpando := false
				if stmt.Kind == ast.KindExpressionStatement {
					es := stmt.AsExpressionStatement()
					if es.Expression != nil && es.Expression.Kind == ast.KindBinaryExpression {
						be := es.Expression.AsBinaryExpression()
						if be.OperatorToken.Kind == ast.KindEqualsToken && ast.IsPropertyAccessExpression(be.Left) {
							pa := be.Left.AsPropertyAccessExpression()
							if ast.IsIdentifier(pa.Expression) && ast.IsIdentifier(pa.Name()) {
								if fnT, okF := c.moduleVals[pa.Expression.Text()]; okF && int(fnT) < len(c.arena.kinds) &&
									(c.arena.kinds[fnT] == tkFunction || c.arena.kinds[fnT] == tkIntersection) {
									if rhsT, okR := modCtx.lowerExpr(be.Right, 0); okR {
										expando := c.addRecord([]string{pa.Name().Text()}, []uint32{rhsT}, []uint8{0})
										c.moduleVals[pa.Expression.Text()] = c.addIntersection(fnT, expando)
										handledExpando = true
									}
								}
							}
						}
					}
				}
				if !handledExpando {
					irTrace(f, "top-level stmt kind %v failed at %d", stmt.Kind, stmt.Pos())
					return false
				}
			}
			checkedDecls++
		default:
			irTrace(f, "unsupported top-level stmt kind %v", stmt.Kind)
			return false
		}
	}
	if checkedDecls == 0 {
		return false
	}
	if len(modProg.opKinds) > 0 {
		if !c.runProgram(&modProg, nextModSlot, 32) {
			if irTraceEnabled {
				for i, k := range modProg.opKinds {
					if k == opDecl {
						initT := modProg.opC[i] >> 8
						if !c.arena.isSubtype(initT, modProg.opB[i], 32) {
							irTrace(f, "modProg op[%d] DECL slot=%d failed: %d (k=%d a=%d b=%d m=%d) not <: %d (k=%d a=%d b=%d m=%d)",
								i, modProg.opA[i],
								initT, c.arena.kinds[initT], c.arena.dataA[initT], c.arena.dataB[initT], c.arena.masks[initT],
								modProg.opB[i], c.arena.kinds[modProg.opB[i]], c.arena.dataA[modProg.opB[i]], c.arena.dataB[modProg.opB[i]], c.arena.masks[modProg.opB[i]])
							if c.arena.kinds[initT] == tkFunction && c.arena.kinds[modProg.opB[i]] == tkFunction {
								sr := c.arena.elems[c.arena.dataA[initT]+c.arena.dataB[initT]]
								dr := c.arena.elems[c.arena.dataA[modProg.opB[i]]+c.arena.dataB[modProg.opB[i]]]
								irTrace(f, "  fn ret: %d (k=%d b=%d) <: %d (k=%d b=%d) = %v",
									sr, c.arena.kinds[sr], c.arena.dataB[sr], dr, c.arena.kinds[dr], c.arena.dataB[dr], c.arena.isSubtype(sr, dr, 32))
								if c.arena.kinds[sr] == tkNominal && c.arena.kinds[dr] == tkRecord {
									srec := c.arena.dataB[sr]
									irTrace(f, "  srec=%d (k=%d count=%d) drec=%d (count=%d)", srec, c.arena.kinds[srec], c.arena.dataB[srec], dr, c.arena.dataB[dr])
									dstSt, dstCnt := c.arena.dataA[dr], c.arena.dataB[dr]
									for pi := uint32(0); pi < dstCnt; pi++ {
										dk := c.arena.propKeys[dstSt+pi]
										dt := c.arena.propTypes[dstSt+pi]
										st2, _, ok2 := c.arena.lookupProp(srec, dk, 32)
										if !ok2 || !c.arena.isSubtype(st2, dt, 32) {
											irTrace(f, "    prop %q: ok=%v st=%d dt=%d", c.keyNames[dk], ok2, st2, dt)
										}
									}
								}
							}
						}
					}
				}
			}
			irTrace(f, "module stmtProgram.run failed")
			return false
		}
	}
	// Verify all value imports and non-exported local types were used when noUnusedLocals is enabled.
	if p.Options().NoUnusedLocals.IsTrue() {
		for name := range c.imported {
			if !c.importUsed[name] {
				irTrace(f, "unused import %s", name)
				return false
			}
		}
		usedLocalTypes := map[string]bool{}
		var walkTypeRefs func(n *ast.Node)
		walkTypeRefs = func(n *ast.Node) {
			if n == nil {
				return
			}
			if n.Kind == ast.KindTypeReference {
				tn := n.AsTypeReferenceNode().TypeName
				for tn != nil && tn.Kind == ast.KindQualifiedName {
					tn = tn.AsQualifiedName().Left
				}
				if tn != nil && ast.IsIdentifier(tn) {
					usedLocalTypes[tn.Text()] = true
				}
			} else if n.Kind == ast.KindExpressionWithTypeArguments {
				ex := n.AsExpressionWithTypeArguments().Expression
				if ex != nil && ast.IsIdentifier(ex) {
					usedLocalTypes[ex.Text()] = true
				}
			} else if n.Kind == ast.KindExportSpecifier {
				if orig := originalName(n); orig != "" {
					usedLocalTypes[orig] = true
				}
			}
			n.ForEachChild(func(child *ast.Node) bool {
				walkTypeRefs(child)
				return false
			})
		}
		for _, stmt := range f.Statements.Nodes {
			if (stmt.Kind == ast.KindTypeAliasDeclaration || stmt.Kind == ast.KindInterfaceDeclaration) &&
				!hasModifier(stmt, ast.KindExportKeyword) {
				continue
			}
			walkTypeRefs(stmt)
		}
		// Transitively mark types referenced by used local types.
		changed := true
		for changed {
			changed = false
			for _, stmt := range f.Statements.Nodes {
				if (stmt.Kind == ast.KindTypeAliasDeclaration || stmt.Kind == ast.KindInterfaceDeclaration) &&
					!hasModifier(stmt, ast.KindExportKeyword) && stmt.Name() != nil && usedLocalTypes[stmt.Name().Text()] {
					before := len(usedLocalTypes)
					walkTypeRefs(stmt)
					if len(usedLocalTypes) > before {
						changed = true
					}
				}
			}
		}
		for _, stmt := range f.Statements.Nodes {
			if (stmt.Kind == ast.KindTypeAliasDeclaration || stmt.Kind == ast.KindInterfaceDeclaration) &&
				!hasModifier(stmt, ast.KindExportKeyword) && stmt.Name() != nil {
				nm := stmt.Name().Text()
				if !strings.HasPrefix(nm, "_") && !usedLocalTypes[nm] {
					irTrace(f, "unused local type %s", nm)
					return false
				}
			}
		}
	}
	// Verify every deferred constraint check and @ts-expect-error directive.
	if !c.drainPendingConstraintSubs() {
		return false
	}
	for line, triggered := range c.expectErrorLines {
		if !triggered {
			irTrace(f, "unused @ts-expect-error on line %d", line)
			return false
		}
	}
	return !c.indexLimitReached
}

func (c *irModuleChecker) checkExportDecl(stmt *ast.Node) bool {
	ed := stmt.AsExportDeclaration()
	if ed.Attributes != nil {
		return false
	}
	if ed.ModuleSpecifier != nil {
		target := resolvedLocalTarget(c.program, c.file, ed.ModuleSpecifier, c.augmented, true)
		if target == nil {
			return false
		}
		if ed.ExportClause == nil {
			// `export * from './x'` — reject ambiguous duplicate star re-exports (TS2308).
			if target.Symbol != nil {
				for expName := range target.Symbol.Exports {
					if expName == "default" {
						continue
					}
					if prev := c.starExports[expName]; prev != nil && prev != target && (c.file.Symbol == nil || c.file.Symbol.Exports[expName] == nil) {
						return false
					}
					c.starExports[expName] = target
				}
			}
			return true
		}
		if ast.IsNamespaceExport(ed.ExportClause) {
			// `export * as ns from './x'`
			return true
		}
		if !ast.IsNamedExports(ed.ExportClause) {
			return false
		}
		for _, spec := range ed.ExportClause.AsNamedExports().Elements.Nodes {
			if ed.IsTypeOnly && spec.AsExportSpecifier().IsTypeOnly {
				return false
			}
			orig := originalName(spec)
			if orig == "" {
				return false
			}
			if d, _ := c.resolveExportDecl(target, orig, 0); d == nil {
				irTrace(c.file, "re-export %s not found in %s", orig, target.FileName())
				return false
			}
		}
		return true
	}
	// Local `export { a, b as c }`
	if ed.ExportClause == nil || !ast.IsNamedExports(ed.ExportClause) {
		return false
	}
	for _, spec := range ed.ExportClause.AsNamedExports().Elements.Nodes {
		orig := originalName(spec)
		if orig == "" {
			return false
		}
		if _, ok := c.moduleVals[orig]; ok {
			continue
		}
		if _, ok := c.imported[orig]; ok {
			c.importUsed[orig] = true
			continue
		}
		if _, ok := c.namespaces[orig]; ok {
			c.importUsed[orig] = true
			continue
		}
		if c.file.Locals[orig] != nil && len(c.file.Locals[orig].Declarations) > 0 {
			continue
		}
		irTrace(c.file, "local export %s not found", orig)
		return false
	}
	return true
}

func (c *irModuleChecker) checkTopLevelVarStmt(stmt *ast.Node, modCtx *irFuncCtx, reqUse uint32) bool {
	isExported := hasModifier(stmt, ast.KindExportKeyword)
	list := stmt.AsVariableStatement().DeclarationList
	ds := list.AsVariableDeclarationList().Declarations.Nodes
	flags := list.Flags & ast.NodeFlagsBlockScoped
	if flags != ast.NodeFlagsConst && flags != ast.NodeFlagsLet {
		return false
	}
	isLet := flags == ast.NodeFlagsLet
	for _, d := range ds {
		if !ast.IsIdentifier(d.Name()) || d.AsVariableDeclaration().ExclamationToken != nil {
			return false
		}
		name := d.Name().Text()
		var declTID, initTID uint32
		if d.Type() != nil {
			var ok bool
			declTID, ok = c.lowerTypeNode(c.file, d.Type(), 0)
			if !ok {
				return false
			}
		}
		if d.Initializer() != nil {
			if isLet {
				c.moduleMutable[name] = true
			}
			// Pre-register recursive top-level arrow/function consts/lets with explicit signature (e.g. `const matchPattern = (...): boolean => ...`)
			if d.Type() == nil && (d.Initializer().Kind == ast.KindArrowFunction || d.Initializer().Kind == ast.KindFunctionExpression) && d.Initializer().Type() != nil {
				if sigT, okS := c.lowerSignatureType(c.file, d.Initializer(), d.Initializer().Type(), 0); okS {
					c.moduleVals[name] = sigT
				}
			}
			var ok bool
			if d.Type() != nil {
				if c.jsxAlias != nil && d.Initializer().Kind == ast.KindObjectLiteralExpression {
					for _, p := range d.Initializer().Properties() {
						if p.Kind == ast.KindSpreadAssignment {
							continue
						}
						if p.Name() == nil || (!ast.IsIdentifier(p.Name()) && !ast.IsStringLiteral(p.Name())) {
							return false
						}
						if _, known := c.jsxPropHint(declTID, p.Name().Text(), 0); !known {
							irTrace(c.file, "unknown object property %s", p.Name().Text())
							return false
						}
					}
				}
				initTID, ok = modCtx.lowerExprWithHint(d.Initializer(), declTID, 0)
			} else {
				initTID, ok = modCtx.lowerExpr(d.Initializer(), 0)
			}
			if !ok {
				return false
			}
			if d.Type() == nil {
				declTID = initTID
				if isLet && int(declTID) < len(c.arena.kinds) && c.arena.kinds[declTID] == tkLiteral {
					switch c.arena.masks[declTID] {
					case irMaskString:
						declTID = c.tString
					case irMaskNumber:
						declTID = c.tNumber
					case irMaskBoolean:
						declTID = c.tBoolean
					}
				}
			}
		} else {
			if d.Type() == nil || (!isLet && !hasModifier(stmt, ast.KindDeclareKeyword)) {
				return false
			}
			initTID = declTID
		}
		slot := *modCtx.nextSlot
		*modCtx.nextSlot++
		vf := uint32(0)
		if isLet {
			vf |= uint32(vfMutable)
		}
		if !isExported && reqUse != 0 {
			// Module-local vars may be referenced by functions below; don't mark unused prematurely here.
			_ = reqUse
		}
		flowTID := initTID
		if d.Type() != nil && int(declTID) < len(c.arena.kinds) && c.arena.kinds[declTID] != tkUnion {
			flowTID = declTID
		}
		// Polymorphic function assignability against overloaded generic call signatures
		// (e.g. `export const useState: UseStateType = <T>(initialState?: T | (() => T)): [T, UpdateStateFunction<T>] => ...`):
		// verify that for every overload member m in declTID, there exists a type-arg instantiation of the generic RHS such that instRHS <: m.
		if d.Type() != nil && d.Initializer() != nil && !c.arena.isSubtype(initTID, declTID, 32) &&
			(d.Initializer().Kind == ast.KindArrowFunction || d.Initializer().Kind == ast.KindFunctionExpression) &&
			len(d.Initializer().TypeParameters()) > 0 && d.Initializer().Type() != nil &&
			int(declTID) < len(c.arena.kinds) && c.arena.kinds[declTID] == tkIntersection {
			fn := d.Initializer()
			tps := fn.TypeParameters()
			ist, icnt := c.arena.dataA[declTID], c.arena.dataB[declTID]
			allOverloadsOK := icnt > 0
			for mi := uint32(0); mi < icnt && allOverloadsOK; mi++ {
				m := c.arena.elems[ist+mi]
				if int(m) >= len(c.arena.kinds) || c.arena.kinds[m] != tkFunction {
					allOverloadsOK = false
					break
				}
				if c.arena.isSubtype(initTID, m, 32) {
					continue
				}
				// Instantiate fn's type parameters by matching fn's return/param types against overload m.
				prevEnv := c.typeParamEnv
				markerEnv := make(map[string]uint32, len(prevEnv)+len(tps))
				for k, v := range prevEnv {
					markerEnv[k] = v
				}
				markerToName := make(map[uint32]string, len(tps))
				for _, tp := range tps {
					tpN := tp.Name().Text()
					mk := c.arena.addNode(tkTypeParam, 0, 0, c.internKey("__ovl:"+tpN), invalidIRID)
					markerEnv[tpN] = mk
					markerToName[mk] = tpN
				}
				lowerWithCurEnv := func() (uint32, bool) {
					var pTIDs []uint32
					var req uint64
					hasRest := false
					for _, p := range fn.Parameters() {
						if p.Type() == nil {
							return 0, false
						}
						pt, okP := c.lowerTypeNode(c.file, p.Type(), 0)
						if !okP {
							return 0, false
						}
						if p.AsParameterDeclaration().DotDotDotToken != nil {
							hasRest = true
							if int(pt) < len(c.arena.kinds) && c.arena.kinds[pt] == tkArray {
								pt = c.arena.dataA[pt]
							}
						} else if p.QuestionToken() != nil || p.Initializer() != nil {
							pt = c.addUnion(pt, c.tUndefined)
						} else {
							req++
						}
						pTIDs = append(pTIDs, pt)
					}
					rt, okR := c.lowerTypeNode(c.file, fn.Type(), 0)
					if !okR {
						return 0, false
					}
					return c.addFuncType(pTIDs, req, rt, hasRest), true
				}
				c.typeParamEnv = markerEnv
				patSig, okPat := lowerWithCurEnv()
				c.typeParamEnv = prevEnv
				if !okPat || int(patSig) >= len(c.arena.kinds) || c.arena.kinds[patSig] != tkFunction {
					allOverloadsOK = false
					break
				}
				inferred := make(map[string]uint32, len(tps))
				var matchOvl func(pat, target uint32, d int)
				matchOvl = func(pat, target uint32, d int) {
					if d > 8 || int(pat) >= len(c.arena.kinds) || int(target) >= len(c.arena.kinds) {
						return
					}
					if name, isMk := markerToName[pat]; isMk {
						if _, exists := inferred[name]; !exists {
							inferred[name] = target
						}
						return
					}
					pk, tk := c.arena.kinds[pat], c.arena.kinds[target]
					switch pk {
					case tkTuple:
						if tk == tkTuple {
							pst, pcnt := c.arena.dataA[pat], c.arena.dataB[pat]
							tst, tcnt := c.arena.dataA[target], c.arena.dataB[target]
							for i := uint32(0); i < pcnt && i < tcnt; i++ {
								matchOvl(c.arena.elems[pst+i], c.arena.elems[tst+i], d+1)
							}
						}
					case tkArray:
						if tk == tkArray {
							matchOvl(c.arena.dataA[pat], c.arena.dataA[target], d+1)
						}
					case tkFunction:
						if tk == tkFunction {
							pst, pcnt := c.arena.dataA[pat], c.arena.dataB[pat]
							tst, tcnt := c.arena.dataA[target], c.arena.dataB[target]
							for i := uint32(0); i < pcnt && i < tcnt; i++ {
								matchOvl(c.arena.elems[pst+i], c.arena.elems[tst+i], d+1)
							}
							matchOvl(c.arena.elems[pst+pcnt], c.arena.elems[tst+tcnt], d+1)
						}
					case tkNominal:
						if tk == tkNominal && c.arena.dataA[pat] == c.arena.dataA[target] && c.arena.masks[pat] != uint64(invalidIRID) && c.arena.masks[target] != uint64(invalidIRID) {
							matchOvl(uint32(c.arena.masks[pat]), uint32(c.arena.masks[target]), d+1)
						}
					}
				}
				matchOvl(patSig, m, 0)
				instEnv := make(map[string]uint32, len(prevEnv)+len(tps))
				for k, v := range prevEnv {
					instEnv[k] = v
				}
				for _, tp := range tps {
					tpN := tp.Name().Text()
					if inf, ok := inferred[tpN]; ok {
						instEnv[tpN] = inf
					} else {
						instEnv[tpN] = c.tUnknown
					}
				}
				c.typeParamEnv = instEnv
				constraintsOK := true
				for _, tp := range tps {
					if conN := tp.AsTypeParameterDeclaration().Constraint; conN != nil {
						conT, okC := c.lowerTypeNode(c.file, conN, 0)
						if !okC || !c.arena.isSubtype(instEnv[tp.Name().Text()], conT, 32) {
							constraintsOK = false
							break
						}
					}
				}
				var instSig uint32
				var okInst bool
				if constraintsOK {
					instSig, okInst = lowerWithCurEnv()
				}
				c.typeParamEnv = prevEnv
				if !constraintsOK || !okInst || !c.arena.isSubtype(instSig, m, 32) {
					allOverloadsOK = false
					break
				}
			}
			if allOverloadsOK {
				initTID = declTID
			}
		}
		modCtx.vars[name] = &irVar{slot: slot, declTID: declTID, flowTID: flowTID, mutable: isLet}
		modCtx.prog.emit(opDecl, slot, declTID, (initTID<<8)|vf)
		c.moduleVals[name] = declTID
		if isLet {
			c.moduleMutable[name] = true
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
		if imp.Attributes != nil {
			return false
		}
		target := c.localTarget(c.file, imp.ModuleSpecifier)
		targetWasAugmented := false
		if target == nil {
			if cand := c.importTarget(c.file, imp.ModuleSpecifier, nil); cand != nil && c.augmented[cand] {
				target = cand
				delete(c.localTargets, localTargetKey{c.file, imp.ModuleSpecifier})
				targetWasAugmented = true
			}
		}
		if target == nil {
			if ast.IsStringLiteral(imp.ModuleSpecifier) && imp.ImportClause != nil {
				clause := imp.ImportClause.AsImportClause()
				if clause.Name() == nil && clause.NamedBindings != nil && ast.IsNamedImports(clause.NamedBindings) {
					spec := imp.ModuleSpecifier.Text()
					if c.loadAmbientModuleImports(spec, clause) {
						continue
					}
				}
			}
			irTrace(c.file, "import target not resolved: %q", imp.ModuleSpecifier.Text())
			return false
		}
		if imp.ImportClause == nil {
			continue
		}
		clause := imp.ImportClause.AsImportClause()
		if clause.Name() != nil {
			if targetWasAugmented {
				return false
			}
			defDecl := uniqueExport(target, "default")
			if defDecl == nil {
				return false
			}
			localName := clause.Name().Text()
			c.imported[localName] = defDecl
			c.importFile[localName] = target
			if clause.IsTypeOnly() {
				c.importUsed[localName] = true
				c.importTypeOnly[localName] = true
			}
		}
		if clause.NamedBindings == nil {
			continue
		}
		if ast.IsNamespaceImport(clause.NamedBindings) {
			if targetWasAugmented {
				return false
			}
			nsName := clause.NamedBindings.Name().Text()
			c.namespaces[nsName] = target
			if clause.IsTypeOnly() {
				c.importUsed[nsName] = true
			}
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
			if targetWasAugmented && c.isSymbolAugmented(target, origName) {
				irTrace(c.file, "augmented import %s from %s", origName, target.FileName())
				return false
			}
			decl, declFile := c.resolveExportDecl(target, origName, 0)
			if decl == nil {
				irTrace(c.file, "import specifier %s not found in %s", origName, target.FileName())
				return false
			}
			c.imported[localName] = decl
			c.importFile[localName] = declFile
			if is.IsTypeOnly || clause.IsTypeOnly() || c.isExportTypeOnly(target, origName, 0) {
				c.importTypeOnly[localName] = true
			}
		}
	}
	return true
}

func jsxAugmentation(n *ast.Node) *ast.Node {
	if n.Kind != ast.KindModuleDeclaration || !ast.IsIdentifier(n.Name()) {
		return nil
	}
	inner := n.AsModuleDeclaration().Body
	if inner == nil || inner.Kind != ast.KindModuleDeclaration || !ast.IsIdentifier(inner.Name()) || inner.Name().Text() != "JSX" {
		return nil
	}
	b := inner.AsModuleDeclaration().Body
	if b == nil || b.Kind != ast.KindModuleBlock || len(b.Statements()) != 1 {
		return nil
	}
	d := b.Statements()[0]
	if !ast.IsInterfaceDeclaration(d) || d.Name().Text() != "IntrinsicElements" || len(d.TypeParameters()) != 0 || d.AsInterfaceDeclaration().HeritageClauses != nil {
		return nil
	}
	return d
}

func (c *irModuleChecker) isSymbolAugmented(target *ast.SourceFile, name string) bool {
	if target == nil {
		return true
	}
	for _, sf := range c.program.GetSourceFiles() {
		if sf == nil || (sf.IsDeclarationFile && !ast.IsExternalModule(sf)) {
			continue
		}
		for _, stmt := range sf.Statements.Nodes {
			if stmt.Kind != ast.KindModuleDeclaration || !ast.IsStringLiteral(stmt.Name()) {
				continue
			}
			modTarget := c.importTarget(sf, stmt.Name(), nil)
			if modTarget != target {
				continue
			}
			body := stmt.AsModuleDeclaration().Body
			if body == nil || body.Kind != ast.KindModuleBlock {
				return true
			}
			for _, ms := range body.Statements() {
				if ms.Name() != nil && (ast.IsIdentifier(ms.Name()) || ast.IsStringLiteral(ms.Name())) && ms.Name().Text() == name {
					d := jsxAugmentation(ms)
					if d == nil || name != c.program.Options().JsxFactory || c.file.ScriptKind != core.ScriptKindTSX {
						return true
					}
					if c.jsxExtra == nil {
						c.jsxExtra = map[string]*ast.Node{}
					}
					for _, m := range d.Members() {
						if m.Kind != ast.KindPropertySignature || m.QuestionToken() != nil || m.Type() == nil || (!ast.IsIdentifier(m.Name()) && !ast.IsStringLiteral(m.Name())) {
							return true
						}
						key := m.Name().Text()
						if old := c.jsxExtra[key]; old != nil && old != m {
							return true
						}
						c.jsxExtra[key] = m
					}
				}
			}
		}
	}
	return false
}

func (c *irModuleChecker) resolveAmbientModuleDecl(modName, symName string, depth int) (*ast.Node, *ast.SourceFile) {
	if depth > 3 {
		return nil, nil
	}
	for _, sf := range c.program.GetSourceFiles() {
		if sf == nil || !sf.IsDeclarationFile {
			continue
		}
		for _, stmt := range sf.Statements.Nodes {
			if stmt.Kind != ast.KindModuleDeclaration || !ast.IsStringLiteral(stmt.Name()) || stmt.Name().Text() != modName {
				continue
			}
			body := stmt.AsModuleDeclaration().Body
			if body == nil || body.Kind != ast.KindModuleBlock {
				continue
			}
			for _, ms := range body.Statements() {
				switch ms.Kind {
				case ast.KindClassDeclaration, ast.KindInterfaceDeclaration, ast.KindTypeAliasDeclaration, ast.KindFunctionDeclaration, ast.KindEnumDeclaration:
					if ms.Name() != nil && ms.Name().Text() == symName {
						return ms, sf
					}
				case ast.KindVariableStatement:
					for _, d := range ms.AsVariableStatement().DeclarationList.AsVariableDeclarationList().Declarations.Nodes {
						if ast.IsIdentifier(d.Name()) && d.Name().Text() == symName {
							return d, sf
						}
					}
				case ast.KindExportDeclaration:
					ed := ms.AsExportDeclaration()
					if ed.ModuleSpecifier != nil && ast.IsStringLiteral(ed.ModuleSpecifier) {
						if d, f := c.resolveAmbientModuleDecl(ed.ModuleSpecifier.Text(), symName, depth+1); d != nil {
							return d, f
						}
					}
				}
			}
		}
	}
	return nil, nil
}

func (c *irModuleChecker) loadAmbientModuleImports(spec string, clause *ast.ImportClause) bool {
	elems := clause.NamedBindings.AsNamedImports().Elements.Nodes
	for _, sp := range elems {
		is := sp.AsImportSpecifier()
		localName := sp.Name().Text()
		origName := originalName(sp)
		if origName == "" {
			return false
		}
		decl, declFile := c.resolveAmbientModuleDecl(spec, origName, 0)
		if decl == nil {
			return false
		}
		c.imported[localName] = decl
		c.importFile[localName] = declFile
		if is.IsTypeOnly || clause.IsTypeOnly() {
			c.importTypeOnly[localName] = true
		}
	}
	return true
}

func (c *irModuleChecker) resolveExportValueType(target *ast.SourceFile, name string) (uint32, bool) {
	if target == nil || target.Symbol == nil {
		return 0, false
	}
	sym := target.Symbol.Exports[name]
	if sym == nil || len(sym.Declarations) == 0 {
		if exp, ef := c.resolveExportDecl(target, name, 0); exp != nil {
			if ef != nil && ef != target && ef.Symbol != nil {
				if esym := ef.Symbol.Exports[name]; esym != nil && len(esym.Declarations) > 0 {
					for _, d := range esym.Declarations {
						if d.Kind != ast.KindTypeAliasDeclaration && d.Kind != ast.KindInterfaceDeclaration {
							return c.resolveDeclValueType(ef, d)
						}
					}
				}
			}
			return c.resolveDeclValueType(ef, exp)
		}
		return 0, false
	}
	if len(sym.Declarations) > 1 {
		// Overloaded function export
		var sigs []uint32
		for _, d := range sym.Declarations {
			if ast.IsFunctionDeclaration(d) && d.Body() == nil && d.Type() != nil {
				if ft, ok := c.lowerSignatureType(target, d, d.Type(), 0); ok {
					sigs = append(sigs, ft)
				}
			}
		}
		if len(sigs) > 0 {
			return c.addIntersection(sigs...), true
		}
	}
	for _, d := range sym.Declarations {
		if d.Kind != ast.KindTypeAliasDeclaration && d.Kind != ast.KindInterfaceDeclaration {
			return c.resolveDeclValueType(target, d)
		}
	}
	return c.resolveDeclValueType(target, sym.Declarations[0])
}

func (c *irModuleChecker) resolveDeclValueType(f *ast.SourceFile, decl *ast.Node) (uint32, bool) {
	if decl == nil || f == nil {
		return 0, false
	}
	if cached, ok := c.valCache[decl]; ok {
		return cached, true
	}
	switch decl.Kind {
	case ast.KindExportAssignment:
		ea := decl.AsExportAssignment()
		if ea.Expression != nil {
			if ea.Expression.Kind == ast.KindObjectLiteralExpression {
				var pKeys, pTIDs []uint32
				var pFlags []uint8
				allOK := true
				for _, prop := range ea.Expression.Properties() {
					switch prop.Kind {
					case ast.KindShorthandPropertyAssignment:
						nm := prop.Name().Text()
						pKeys = append(pKeys, c.internKey(nm))
						pTIDs = append(pTIDs, c.tAny)
						pFlags = append(pFlags, 0)
					case ast.KindPropertyAssignment:
						kid, okK := c.memberKeyID(f, prop.Name())
						if !okK {
							allOK = false
							break
						}
						pKeys = append(pKeys, kid)
						pTIDs = append(pTIDs, c.tAny)
						pFlags = append(pFlags, 0)
					default:
						allOK = false
					}
					if !allOK {
						break
					}
				}
				if allOK {
					t := c.addRecordKeys(pKeys, pTIDs, pFlags)
					c.valCache[decl] = t
					return t, true
				}
			}
			if ast.IsIdentifier(ea.Expression) {
				if sym := f.Locals[ea.Expression.Text()]; sym != nil && len(sym.Declarations) == 1 {
					if t, ok := c.resolveDeclValueType(f, sym.Declarations[0]); ok {
						c.valCache[decl] = t
						return t, true
					}
				}
			}
		}
		return 0, false
	case ast.KindFunctionDeclaration:
		if c.fnValResolving == nil {
			c.fnValResolving = map[string]uint32{}
		}
		if c.fnSymCache == nil {
			c.fnSymCache = map[string]uint32{}
		}
		fnName := ""
		if decl.Name() != nil && ast.IsIdentifier(decl.Name()) {
			fnName = decl.Name().Text()
		}
		fnKey := "fn:" + f.FileName() + ":" + fnName
		if fnName != "" {
			if cached, okC := c.fnSymCache[fnKey]; okC {
				return cached, true
			}
			if ph, active := c.fnValResolving[fnKey]; active {
				return ph, true
			}
		}
		ph := c.internNominal(fnKey, invalidIRID, invalidIRID)
		c.arena.addFlags(ph, flagAlias)
		if fnName != "" {
			c.fnValResolving[fnKey] = ph
		}
		// Check if overloaded in target file (exports or locals)
		if fnName != "" {
			var sym *ast.Symbol
			if f.Symbol != nil {
				sym = f.Symbol.Exports[fnName]
			}
			if sym == nil && f.Locals != nil {
				sym = f.Locals[fnName]
			}
			if sym != nil && len(sym.Declarations) > 1 {
				var overloadDecls []*ast.Node
				for _, d := range sym.Declarations {
					if ast.IsFunctionDeclaration(d) && d.Body() == nil && d.Type() != nil {
						overloadDecls = append(overloadDecls, d)
					}
				}
				if len(overloadDecls) > 0 {
					var sigs []uint32
					allOK := true
					for _, d := range overloadDecls {
						if ft, ok := c.lowerSignatureType(f, d, d.Type(), 0); ok {
							sigs = append(sigs, ft)
						} else {
							allOK = false
							break
						}
					}
					delete(c.fnValResolving, fnKey)
					if !allOK {
						c.pendingFnSubs = nil
						return 0, false
					}
					t := c.addIntersection(sigs...)
					for _, d := range overloadDecls {
						c.valCache[d] = t
					}
					c.arena.patchDataB(ph, t)
					c.fnSymCache[fnKey] = t
					if !c.drainPendingFnSubs() {
						return 0, false
					}
					return t, true
				}
			}
		}
		if decl.Type() == nil && decl.Body() == nil {
			if fnName != "" {
				delete(c.fnValResolving, fnKey)
			}
			return 0, false
		}
		ft, ok := c.lowerSignatureType(f, decl, decl.Type(), 0)
		if fnName != "" {
			delete(c.fnValResolving, fnKey)
		}
		if !ok {
			c.pendingFnSubs = nil
			return 0, false
		}
		c.arena.patchDataB(ph, ft)
		c.valCache[decl] = ft
		if fnName != "" {
			c.fnSymCache[fnKey] = ft
		}
		if !c.drainPendingFnSubs() {
			return 0, false
		}
		return ft, true
	case ast.KindExportSpecifier:
		orig := originalName(decl)
		if orig == "" {
			return 0, false
		}
		if decl.Parent != nil && decl.Parent.Parent != nil && decl.Parent.Parent.Kind == ast.KindExportDeclaration {
			ed := decl.Parent.Parent.AsExportDeclaration()
			if ed.ModuleSpecifier != nil {
				if target := resolvedLocalTarget(c.program, f, ed.ModuleSpecifier, c.augmented, true); target != nil {
					if t, ok := c.resolveExportValueType(target, orig); ok {
						c.valCache[decl] = t
						return t, true
					}
				}
				return 0, false
			}
		}
		if f.Locals != nil && f.Locals[orig] != nil {
			for _, d := range f.Locals[orig].Declarations {
				if d.Kind != ast.KindTypeAliasDeclaration && d.Kind != ast.KindInterfaceDeclaration {
					if t, ok := c.resolveDeclValueType(f, d); ok {
						c.valCache[decl] = t
						return t, true
					}
				}
			}
		}
		return 0, false
	case ast.KindImportClause:
		ic := decl.AsImportClause()
		if ic.Parent != nil && ast.IsImportDeclaration(ic.Parent) {
			if target := resolvedLocalTarget(c.program, f, ic.Parent.AsImportDeclaration().ModuleSpecifier, c.augmented, true); target != nil {
				if t, ok := c.resolveExportValueType(target, "default"); ok {
					c.valCache[decl] = t
					return t, true
				}
			}
		}
		return 0, false
	case ast.KindVariableDeclaration:
		if decl.Type() != nil {
			t, ok := c.lowerTypeNode(f, decl.Type(), 0)
			if ok {
				c.valCache[decl] = t
				return t, true
			}
		}
		if decl.Initializer() != nil {
			init := decl.Initializer()
			// 通常の配列では文字列リテラルをstringに広げる。
			if decl.Type() == nil && init.Kind == ast.KindArrayLiteralExpression && ast.IsIdentifier(decl.Name()) {
				elems := init.AsArrayLiteralExpression().Elements.Nodes
				allStrings := len(elems) > 0
				for _, el := range elems {
					if !ast.IsStringLiteral(el) {
						allStrings = false
						break
					}
				}
				if allStrings {
					t := c.arena.addNode(tkArray, 0, 0, c.tString, 0)
					c.valCache[decl] = t
					return t, true
				}
			}
			if ast.IsIdentifier(init) {
				if f.Locals != nil {
					if sym := f.Locals[init.Text()]; sym != nil {
						for _, d := range sym.Declarations {
							if d != decl {
								if t, ok := c.resolveDeclValueType(f, d); ok {
									c.valCache[decl] = t
									return t, true
								}
							}
						}
					}
				}
				if gt, okG := c.lookupBuiltinGlobal(init.Text()); okG {
					c.valCache[decl] = gt
					return gt, true
				}
			}
			if ast.IsPropertyAccessExpression(init) {
				pa := init.AsPropertyAccessExpression()
				if ast.IsIdentifier(pa.Expression) && ast.IsIdentifier(pa.Name()) {
					var recvT uint32
					var okR bool
					if f.Locals != nil {
						if sym := f.Locals[pa.Expression.Text()]; sym != nil {
							for _, d := range sym.Declarations {
								if d != decl {
									if t, ok := c.resolveDeclValueType(f, d); ok {
										recvT, okR = t, true
										break
									}
								}
							}
						}
					}
					if !okR {
						recvT, okR = c.lookupBuiltinGlobal(pa.Expression.Text())
					}
					if okR {
						if pt, okP := c.lookupProp(recvT, pa.Name().Text()); okP {
							c.valCache[decl] = pt
							return pt, true
						}
					}
				}
			}
			if init.Kind == ast.KindConditionalExpression && decl.Type() == nil {
				ce := init.AsConditionalExpression()
				if ce.WhenTrue.Kind == ast.KindArrayLiteralExpression && ce.WhenFalse.Kind == ast.KindArrayLiteralExpression {
					var elemTypes []uint32
					allOK := true
					for _, arr := range []*ast.Node{ce.WhenTrue, ce.WhenFalse} {
						for _, el := range arr.AsArrayLiteralExpression().Elements.Nodes {
							if ast.IsStringLiteral(el) || el.Kind == ast.KindNoSubstitutionTemplateLiteral {
								elemTypes = append(elemTypes, c.tString)
							} else if ast.IsNumericLiteral(el) {
								elemTypes = append(elemTypes, c.tNumber)
							} else if el.Kind == ast.KindTrueKeyword || el.Kind == ast.KindFalseKeyword {
								elemTypes = append(elemTypes, c.tBoolean)
							} else if el.Kind == ast.KindArrowFunction || el.Kind == ast.KindFunctionExpression {
								if ft, okF := c.lowerSignatureType(f, el, el.Type(), 0); okF {
									if el.Type() == nil && el.Body() != nil {
										if retT, okR := c.inferBlockReturnType(f, el.Body(), 0); okR && int(ft) < len(c.arena.kinds) && c.arena.kinds[ft] == tkFunction {
											st, cnt := c.arena.dataA[ft], c.arena.dataB[ft]
											ft = c.addFuncType(c.arena.elems[st:st+cnt], c.arena.masks[ft], retT, c.arena.flags[ft]&flagRest != 0)
										}
									}
									elemTypes = append(elemTypes, ft)
								} else {
									allOK = false
									break
								}
							} else {
								allOK = false
								break
							}
						}
					}
					if allOK {
						elT := c.tNever
						if len(elemTypes) > 0 {
							elT = c.addUnion(elemTypes...)
						}
						t := c.arena.addNode(tkArray, 0, 0, elT, 0)
						c.valCache[decl] = t
						return t, true
					}
				}
			}
			if ast.IsStringLiteral(init) {
				t := c.addStringLiteral(init.Text())
				c.valCache[decl] = t
				return t, true
			}
			if ast.IsNumericLiteral(init) {
				t := c.addNumberLiteral(init.Text())
				c.valCache[decl] = t
				return t, true
			}
			if init.Kind == ast.KindArrowFunction || init.Kind == ast.KindFunctionExpression {
				if init.Type() != nil {
					if ft, ok := c.lowerSignatureType(f, init, init.Type(), 0); ok {
						c.valCache[decl] = ft
						return ft, true
					}
				} else if init.Kind == ast.KindArrowFunction && init.Body() != nil {
					var inferredRet uint32 = invalidIRID
					body := ast.SkipParentheses(init.Body())
					switch body.Kind {
					case ast.KindCallExpression:
						ce := body.AsCallExpression()
						if ast.IsPropertyAccessExpression(ce.Expression) && ast.IsIdentifier(ce.Expression.Expression()) &&
							ce.Expression.Expression().Text() == "Object" && ast.IsIdentifier(ce.Expression.Name()) && ce.Expression.Name().Text() == "create" {
							inferredRet = c.tAny
						} else if ast.IsIdentifier(ce.Expression) && f.Locals != nil {
							if sym := f.Locals[ce.Expression.Text()]; sym != nil && len(sym.Declarations) == 1 {
								if ft, okF := c.resolveDeclValueType(f, sym.Declarations[0]); okF && int(ft) < len(c.arena.kinds) && c.arena.kinds[ft] == tkFunction {
									inferredRet = c.arena.elems[c.arena.dataA[ft]+c.arena.dataB[ft]]
								}
							}
						}
					case ast.KindNonNullExpression:
						inner := ast.SkipParentheses(body.Expression())
						if ast.IsIdentifier(inner) && f.Locals != nil {
							if sym := f.Locals[inner.Text()]; sym != nil && len(sym.Declarations) == 1 {
								if rt, okR := c.resolveDeclValueType(f, sym.Declarations[0]); okR {
									inferredRet = c.stripNullish(rt, irMaskNullish)
								}
							}
						}
					case ast.KindBinaryExpression:
						be := body.AsBinaryExpression()
						switch be.OperatorToken.Kind {
						case ast.KindLessThanToken, ast.KindGreaterThanToken, ast.KindLessThanEqualsToken, ast.KindGreaterThanEqualsToken,
							ast.KindEqualsEqualsToken, ast.KindExclamationEqualsToken, ast.KindEqualsEqualsEqualsToken, ast.KindExclamationEqualsEqualsToken,
							ast.KindInstanceOfKeyword, ast.KindInKeyword:
							inferredRet = c.tBoolean
						case ast.KindEqualsToken:
							rhs := ast.SkipParentheses(be.Right)
							if rhs.Kind == ast.KindCallExpression && ast.IsIdentifier(rhs.AsCallExpression().Expression) && f.Locals != nil {
								if sym := f.Locals[rhs.AsCallExpression().Expression.Text()]; sym != nil && len(sym.Declarations) == 1 {
									if ft, okF := c.resolveDeclValueType(f, sym.Declarations[0]); okF && int(ft) < len(c.arena.kinds) && c.arena.kinds[ft] == tkFunction {
										inferredRet = c.arena.elems[c.arena.dataA[ft]+c.arena.dataB[ft]]
									}
								}
							}
						}
					case ast.KindPrefixUnaryExpression:
						if body.AsPrefixUnaryExpression().Operator == ast.KindExclamationToken {
							inferredRet = c.tBoolean
						}
					case ast.KindStringLiteral, ast.KindNoSubstitutionTemplateLiteral, ast.KindTemplateExpression:
						inferredRet = c.tString
					case ast.KindNumericLiteral:
						inferredRet = c.tNumber
					case ast.KindTrueKeyword, ast.KindFalseKeyword:
						inferredRet = c.tBoolean
					case ast.KindIdentifier:
						if sym := f.Locals[body.Text()]; sym != nil && len(sym.Declarations) == 1 {
							if rt, okR := c.resolveDeclValueType(f, sym.Declarations[0]); okR {
								inferredRet = rt
							}
						}
					case ast.KindBlock:
						var retExprs []*ast.Node
						hasBareRet := false
						var scanRet func(n *ast.Node)
						scanRet = func(n *ast.Node) {
							if n == nil {
								return
							}
							if n.Kind == ast.KindFunctionDeclaration || n.Kind == ast.KindFunctionExpression || n.Kind == ast.KindArrowFunction || n.Kind == ast.KindMethodDeclaration {
								return
							}
							if n.Kind == ast.KindReturnStatement {
								if n.Expression() == nil {
									hasBareRet = true
								} else {
									retExprs = append(retExprs, n.Expression())
								}
								return
							}
							n.ForEachChild(func(ch *ast.Node) bool {
								scanRet(ch)
								return false
							})
						}
						for _, st := range body.Statements() {
							scanRet(st)
						}
						var blockAlwaysReturns func(stmts []*ast.Node) bool
						blockAlwaysReturns = func(stmts []*ast.Node) bool {
							for _, st := range stmts {
								switch st.Kind {
								case ast.KindReturnStatement, ast.KindThrowStatement:
									return true
								case ast.KindBlock:
									if blockAlwaysReturns(st.Statements()) {
										return true
									}
								case ast.KindIfStatement:
									ifs := st.AsIfStatement()
									if ifs.ElseStatement != nil {
										tRet := blockAlwaysReturns([]*ast.Node{ifs.ThenStatement})
										eRet := blockAlwaysReturns([]*ast.Node{ifs.ElseStatement})
										if tRet && eRet {
											return true
										}
									}
								case ast.KindSwitchStatement:
									sw := st.AsSwitchStatement()
									if sw.CaseBlock != nil && len(sw.CaseBlock.AsCaseBlock().Clauses.Nodes) > 0 {
										allClauseRet := true
										for _, cl := range sw.CaseBlock.AsCaseBlock().Clauses.Nodes {
											if !blockAlwaysReturns(cl.Statements()) {
												allClauseRet = false
												break
											}
										}
										if allClauseRet {
											return true
										}
									}
								}
							}
							return false
						}
						if len(retExprs) == 0 && !hasBareRet {
							if hasModifier(init, ast.KindAsyncKeyword) {
								inferredRet = c.internNominal("Promise", invalidIRID, c.tVoid)
							} else {
								inferredRet = c.tVoid
							}
						} else if !hasBareRet && blockAlwaysReturns(body.Statements()) {
							paramTypes := map[string]uint32{}
							for _, p := range init.Parameters() {
								if p.Name() != nil && ast.IsIdentifier(p.Name()) && p.Type() != nil {
									if pt, okP := c.lowerTypeNode(f, p.Type(), 0); okP {
										paramTypes[p.Name().Text()] = pt
									}
								}
							}
							var isStrExpr func(e *ast.Node) bool
							isStrExpr = func(e *ast.Node) bool {
								e = ast.SkipParentheses(e)
								if e == nil {
									return false
								}
								switch e.Kind {
								case ast.KindStringLiteral, ast.KindNoSubstitutionTemplateLiteral, ast.KindTemplateExpression:
									return true
								case ast.KindIdentifier:
									return paramTypes[e.Text()] == c.tString
								case ast.KindConditionalExpression:
									ce := e.AsConditionalExpression()
									return isStrExpr(ce.WhenTrue) && isStrExpr(ce.WhenFalse)
								case ast.KindBinaryExpression:
									be := e.AsBinaryExpression()
									return be.OperatorToken.Kind == ast.KindPlusToken && (isStrExpr(be.Left) || isStrExpr(be.Right))
								case ast.KindCallExpression:
									ce := e.AsCallExpression()
									if ast.IsPropertyAccessExpression(ce.Expression) && ast.IsIdentifier(ce.Expression.Name()) {
										switch ce.Expression.Name().Text() {
										case "replace", "replaceAll", "slice", "substring", "trim", "toLowerCase", "toUpperCase":
											return isStrExpr(ce.Expression.Expression())
										}
									}
								}
								return false
							}
							allStr := true
							for _, re := range retExprs {
								if !isStrExpr(re) {
									allStr = false
									break
								}
							}
							if allStr {
								if hasModifier(init, ast.KindAsyncKeyword) {
									inferredRet = c.internNominal("Promise", invalidIRID, c.tString)
								} else {
									inferredRet = c.tString
								}
							} else if len(retExprs) == 1 && ast.IsIdentifier(ast.SkipParentheses(retExprs[0])) {
								retName := ast.SkipParentheses(retExprs[0]).Text()
								for _, bs := range body.Statements() {
									if bs.Kind == ast.KindVariableStatement {
										for _, bvd := range bs.AsVariableStatement().DeclarationList.AsVariableDeclarationList().Declarations.Nodes {
											if ast.IsIdentifier(bvd.Name()) && bvd.Name().Text() == retName {
												if bvd.Type() != nil {
													if rt, okR := c.lowerTypeNode(f, bvd.Type(), 0); okR {
														inferredRet = rt
													}
												} else if bvd.Initializer() != nil && bvd.Initializer().Kind == ast.KindNewExpression && ast.IsIdentifier(bvd.Initializer().Expression()) {
													ctorName := bvd.Initializer().Expression().Text()
													if rt, okR := c.lowerBuiltinTypeRef(f, ctorName, nil, 0); okR {
														inferredRet = rt
													} else if rt, okR := c.resolveDeclaredType(f, ctorName, nil, 0); okR {
														inferredRet = rt
													}
												}
											}
										}
									}
								}
							}
						}
					}
					if inferredRet != invalidIRID {
						if ft, ok := c.lowerSignatureType(f, init, nil, 0); ok {
							st, cnt := c.arena.dataA[ft], c.arena.dataB[ft]
							c.arena.patchElem(st+cnt, inferredRet)
							c.valCache[decl] = ft
							return ft, true
						}
					}
				}
			}
			if init.Kind == ast.KindAsExpression {
				ae := init.AsAsExpression()
				if ae.Type.Kind == ast.KindTypeReference && ast.IsIdentifier(ae.Type.AsTypeReferenceNode().TypeName) && ae.Type.AsTypeReferenceNode().TypeName.Text() == "const" {
					if ct, ok := c.lowerConstValueExpr(f, ae.Expression, 0); ok {
						c.valCache[decl] = ct
						return ct, true
					}
				} else if at, ok := c.lowerTypeNode(f, ae.Type, 0); ok {
					c.valCache[decl] = at
					return at, true
				}
			}
			if init.Kind == ast.KindCallExpression {
				ce := init.AsCallExpression()
				if ast.IsIdentifier(ce.Expression) && ce.Expression.Text() == "Symbol" {
					c.valCache[decl] = c.tSymbol
					return c.tSymbol, true
				}
				if ast.IsPropertyAccessExpression(ce.Expression) {
					pa := ce.Expression.AsPropertyAccessExpression()
					if ast.IsIdentifier(pa.Expression) && pa.Expression.Text() == "Symbol" && ast.IsIdentifier(pa.Name()) && pa.Name().Text() == "for" {
						c.valCache[decl] = c.tSymbol
						return c.tSymbol, true
					}
					if ast.IsIdentifier(pa.Expression) && ast.IsIdentifier(pa.Name()) {
						if mDecl, _ := c.resolveLocalNamespaceValueMember(f, pa.Expression.Text(), pa.Name().Text()); mDecl != nil {
							prevFile := c.file
							c.file = f
							tmpCtx := &irFuncCtx{c: c, prog: &stmtProgram{}, vars: map[string]*irVar{}, nextSlot: new(uint32)}
							callT, okCall := tmpCtx.lowerCallExpr(ce, 0)
							c.file = prevFile
							if okCall {
								c.valCache[decl] = callT
								return callT, true
							}
						}
					}
				}
				if ast.IsIdentifier(ce.Expression) {
					calleeName := ce.Expression.Text()
					var calleeDecl *ast.Node
					var calleeFile *ast.SourceFile
					if f.Locals[calleeName] != nil && len(f.Locals[calleeName].Declarations) >= 1 {
						d := f.Locals[calleeName].Declarations[0]
						if ast.IsImportSpecifier(d) {
							impDecl := d.Parent.Parent.Parent
							if ast.IsImportDeclaration(impDecl) {
								if target := resolvedLocalTarget(c.program, f, impDecl.AsImportDeclaration().ModuleSpecifier, c.augmented, true); target != nil {
									calleeDecl = uniqueExport(target, originalName(d))
									calleeFile = target
								}
							}
						} else {
							calleeDecl = d
							calleeFile = f
						}
					}
					if calleeDecl != nil && ast.IsFunctionDeclaration(calleeDecl) && calleeDecl.Type() != nil {
						tps := calleeDecl.TypeParameters()
						if len(tps) > 0 && ce.TypeArguments != nil && len(ce.TypeArguments.Nodes) <= len(tps) {
							prevEnv := c.typeParamEnv
							newEnv := make(map[string]uint32, len(prevEnv)+len(tps))
							for k, v := range prevEnv {
								newEnv[k] = v
							}
							argsOK := true
							for i, tp := range tps {
								if i < len(ce.TypeArguments.Nodes) {
									if at, okA := c.lowerTypeNode(f, ce.TypeArguments.Nodes[i], 0); okA {
										newEnv[tp.Name().Text()] = at
										continue
									}
								}
								argsOK = false
								break
							}
							if argsOK {
								c.typeParamEnv = newEnv
								rt, okR := c.lowerTypeNode(calleeFile, calleeDecl.Type(), 0)
								c.typeParamEnv = prevEnv
								if okR {
									c.valCache[decl] = rt
									return rt, true
								}
							}
						} else if len(tps) == 0 {
							if rt, okR := c.lowerTypeNode(calleeFile, calleeDecl.Type(), 0); okR {
								c.valCache[decl] = rt
								return rt, true
							}
						}
					}
				}
			}
			if init.Kind == ast.KindRegularExpressionLiteral {
				c.valCache[decl] = c.tRegExp
				return c.tRegExp, true
			}
			if init.Kind == ast.KindNewExpression && ast.IsIdentifier(init.AsNewExpression().Expression) && init.AsNewExpression().Expression.Text() == "RegExp" && (f.Locals == nil || f.Locals["RegExp"] == nil) {
				c.valCache[decl] = c.tRegExp
				return c.tRegExp, true
			}
			if init.Kind == ast.KindObjectLiteralExpression {
				var pKeys []uint32
				var pTIDs []uint32
				var pFlags []uint8
				allOK := true
				for _, prop := range init.AsObjectLiteralExpression().Properties.Nodes {
					switch prop.Kind {
					case ast.KindPropertyAssignment:
						pa := prop.AsPropertyAssignment()
						kid, okK := c.memberKeyID(f, pa.Name())
						if !okK {
							allOK = false
							break
						}
						v := pa.Initializer
						var vt uint32
						var okV bool
						if (v.Kind == ast.KindArrowFunction || v.Kind == ast.KindFunctionExpression) && v.Type() != nil {
							vt, okV = c.lowerSignatureType(f, v, v.Type(), 0)
						} else if ast.IsStringLiteral(v) {
							vt, okV = c.tString, true
						} else if ast.IsNumericLiteral(v) {
							vt, okV = c.tNumber, true
						} else if v.Kind == ast.KindTrueKeyword || v.Kind == ast.KindFalseKeyword {
							vt, okV = c.tBoolean, true
						} else if pa.Initializer.Kind == ast.KindRegularExpressionLiteral ||
							(pa.Initializer.Kind == ast.KindNewExpression && ast.IsIdentifier(pa.Initializer.AsNewExpression().Expression) && pa.Initializer.AsNewExpression().Expression.Text() == "RegExp" && (f.Locals == nil || f.Locals["RegExp"] == nil)) {
							vt, okV = c.tRegExp, true
						}
						if !okV {
							allOK = false
							break
						}
						pKeys = append(pKeys, kid)
						pTIDs = append(pTIDs, vt)
						pFlags = append(pFlags, 0)
					case ast.KindShorthandPropertyAssignment:
						name := prop.Name().Text()
						if f.Locals[name] != nil && len(f.Locals[name].Declarations) >= 1 {
							if vt, okV := c.resolveDeclValueType(f, f.Locals[name].Declarations[0]); okV {
								pKeys = append(pKeys, c.internKey(name))
								pTIDs = append(pTIDs, vt)
								pFlags = append(pFlags, 0)
								continue
							}
						}
						allOK = false
					default:
						allOK = false
					}
					if !allOK {
						break
					}
				}
				if allOK && len(pKeys) > 0 {
					rec := c.addRecordKeys(pKeys, pTIDs, pFlags)
					c.valCache[decl] = rec
					return rec, true
				}
			}
			if init.Kind == ast.KindNewExpression && ast.IsIdentifier(init.AsNewExpression().Expression) {
				if bt, ok := c.lowerBuiltinTypeRef(f, init.AsNewExpression().Expression.Text(), nil, 0); ok {
					c.valCache[decl] = bt
					return bt, true
				}
			}
			if init.Kind == ast.KindCallExpression {
				ce := init.AsCallExpression()
				if ast.IsIdentifier(ce.Expression) && ce.Expression.Text() == "Symbol" {
					c.valCache[decl] = c.tSymbol
					return c.tSymbol, true
				}
				if ast.IsPropertyAccessExpression(ce.Expression) && ast.IsIdentifier(ce.Expression.Expression()) && ce.Expression.Expression().Text() == "Symbol" {
					c.valCache[decl] = c.tSymbol
					return c.tSymbol, true
				}
			}
		}
	case ast.KindClassDeclaration:
		prevEnv, okTP := c.bindDeclTypeParams(f, decl.TypeParameters())
		if okTP {
			defer func() { c.typeParamEnv = prevEnv }()
		}
		instNom, ok := c.resolveDeclaredTypeIn(f, f, decl.Name().Text(), nil, 0)
		if !ok {
			instNom = c.internNominal(decl.Name().Text(), c.tError, invalidIRID)
		} else if len(ast.GetExtendsHeritageClauseElements(decl)) > 0 {
			// If class extends Error (directly or via JOSEError), keep Error base if no members overrode it.
			if int(instNom) < len(c.arena.kinds) && c.arena.kinds[instNom] == tkNominal && c.arena.dataB[instNom] == c.tObject {
				c.arena.patchDataB(instNom, c.tError)
			}
		}
		// Check if class has an explicit constructor; otherwise default to Error-compatible constructor.
		var ctorTID uint32
		for _, m := range decl.Members() {
			if m.Kind == ast.KindConstructor {
				if ft, ok := c.lowerSignatureType(f, m, nil, 0); ok {
					// Patch return type of constructor to instNom
					st, cnt := c.arena.dataA[ft], c.arena.dataB[ft]
					c.arena.patchElem(st+cnt, instNom)
					ctorTID = ft
				}
				break
			}
		}
		if ctorTID == 0 {
			if exts := ast.GetExtendsHeritageClauseElements(decl); len(exts) > 0 {
				baseExpr := exts[0].Expression()
				if ast.IsIdentifier(baseExpr) {
					if sym := f.Locals[baseExpr.Text()]; sym != nil && len(sym.Declarations) > 0 {
						if baseVal, okB := c.resolveDeclValueType(f, sym.Declarations[0]); okB &&
							int(baseVal) < len(c.arena.kinds) && c.arena.kinds[baseVal] == tkFunction {
							bst, bcnt := c.arena.dataA[baseVal], c.arena.dataB[baseVal]
							bParams := make([]uint32, bcnt)
							for bi := uint32(0); bi < bcnt; bi++ {
								bParams[bi] = c.arena.elems[bst+bi]
							}
							ctorTID = c.addFuncType(bParams, c.arena.masks[baseVal], instNom, c.arena.flags[baseVal]&flagRest != 0)
						}
					}
				}
			}
		}
		if ctorTID == 0 {
			ctorTID = c.addFuncType([]uint32{c.addUnion(c.tString, c.tUndefined), c.addUnion(c.tObject, c.tUndefined)}, 0, instNom, false)
		}
		c.valCache[decl] = ctorTID
		var names []string
		var types []uint32
		for _, m := range decl.Members() {
			if m.Kind == ast.KindMethodDeclaration && hasModifier(m, ast.KindStaticKeyword) && !hasModifier(m, ast.KindPrivateKeyword) && ast.IsIdentifier(m.Name()) && m.Type() != nil {
				if ft, ok := c.lowerSignatureType(f, m, m.Type(), 0); ok {
					names = append(names, m.Name().Text())
					types = append(types, ft)
				}
			}
		}
		if len(names) > 0 {
			ctorTID = c.addIntersection(ctorTID, c.addRecord(names, types, make([]uint8, len(names))))
			c.valCache[decl] = ctorTID
		}
		return ctorTID, true
	case ast.KindModuleDeclaration:
		if hasModifier(decl, ast.KindDeclareKeyword) {
			return 0, false
		}
		body := decl.AsModuleDeclaration().Body
		if body == nil || body.Kind != ast.KindModuleBlock {
			return 0, false
		}
		prevNS := c.currentNS
		c.currentNS = decl
		defer func() { c.currentNS = prevNS }()
		var nsKeys, nsTIDs []uint32
		var nsFlags []uint8
		for _, stmt := range body.AsModuleBlock().Statements.Nodes {
			if !hasModifier(stmt, ast.KindExportKeyword) {
				continue
			}
			switch stmt.Kind {
			case ast.KindFunctionDeclaration:
				if stmt.Name() != nil && ast.IsIdentifier(stmt.Name()) {
					if mt, okM := c.resolveDeclValueType(f, stmt); okM {
						nsKeys = append(nsKeys, c.internKey(stmt.Name().Text()))
						nsTIDs = append(nsTIDs, mt)
						nsFlags = append(nsFlags, 0)
					}
				}
			case ast.KindVariableStatement:
				for _, vd := range stmt.AsVariableStatement().DeclarationList.AsVariableDeclarationList().Declarations.Nodes {
					if ast.IsIdentifier(vd.Name()) {
						if mt, okM := c.resolveDeclValueType(f, vd); okM {
							nsKeys = append(nsKeys, c.internKey(vd.Name().Text()))
							nsTIDs = append(nsTIDs, mt)
							nsFlags = append(nsFlags, 0)
						}
					}
				}
			}
		}
		if len(nsKeys) > 0 {
			rec := c.addRecordKeys(nsKeys, nsTIDs, nsFlags)
			c.valCache[decl] = rec
			return rec, true
		}
		return 0, false
	case ast.KindEnumDeclaration:
		t, ok := c.lowerEnumValueType(decl)
		if !ok {
			return 0, false
		}
		c.valCache[decl] = t
		return t, true
	case ast.KindImportSpecifier:
		impDecl := decl.Parent
		for impDecl != nil && !ast.IsImportDeclaration(impDecl) {
			impDecl = impDecl.Parent
		}
		if impDecl != nil {
			spec := impDecl.AsImportDeclaration().ModuleSpecifier
			if target := resolvedLocalTarget(c.program, f, spec, c.augmented, false); target != nil {
				orig := originalName(decl)
				if orig != "" {
					return c.resolveExportValueType(target, orig)
				}
			}
		}
	case ast.KindTypeAliasDeclaration:
		if decl.Name() != nil && f.Symbol != nil {
			if sym := f.Symbol.Exports[decl.Name().Text()]; sym != nil {
				for _, d := range sym.Declarations {
					if d.Kind != ast.KindTypeAliasDeclaration && d.Kind != ast.KindInterfaceDeclaration {
						return c.resolveDeclValueType(f, d)
					}
				}
			}
		}
	}
	return 0, false
}

func (c *irModuleChecker) lowerConstValueExpr(f *ast.SourceFile, e *ast.Node, depth int) (uint32, bool) {
	if e == nil || depth > 12 {
		return 0, false
	}
	for e.Kind == ast.KindParenthesizedExpression {
		e = e.Expression()
	}
	switch e.Kind {
	case ast.KindStringLiteral, ast.KindNoSubstitutionTemplateLiteral:
		return c.addStringLiteral(e.Text()), true
	case ast.KindNumericLiteral:
		return c.addNumberLiteral(e.Text()), true
	case ast.KindPrefixUnaryExpression:
		pu := e.AsPrefixUnaryExpression()
		if pu.Operator == ast.KindMinusToken && pu.Operand != nil && pu.Operand.Kind == ast.KindNumericLiteral {
			return c.addNumberLiteral("-" + pu.Operand.Text()), true
		}
		if pu.Operator == ast.KindPlusToken && pu.Operand != nil && pu.Operand.Kind == ast.KindNumericLiteral {
			return c.addNumberLiteral(pu.Operand.Text()), true
		}
		return 0, false
	case ast.KindTrueKeyword:
		return c.addBoolLiteral(true), true
	case ast.KindFalseKeyword:
		return c.addBoolLiteral(false), true
	case ast.KindNullKeyword:
		return c.tNull, true
	case ast.KindRegularExpressionLiteral:
		return c.tRegExp, true
	case ast.KindAsExpression:
		ae := e.AsAsExpression()
		if ae.Type.Kind == ast.KindTypeReference && ast.IsIdentifier(ae.Type.AsTypeReferenceNode().TypeName) && ae.Type.AsTypeReferenceNode().TypeName.Text() == "const" {
			return c.lowerConstValueExpr(f, ae.Expression, depth+1)
		}
		return c.lowerTypeNode(f, ae.Type, 0)
	case ast.KindArrayLiteralExpression:
		elems := e.AsArrayLiteralExpression().Elements.Nodes
		members := make([]uint32, 0, len(elems))
		for _, el := range elems {
			et, ok := c.lowerConstValueExpr(f, el, depth+1)
			if !ok {
				return 0, false
			}
			members = append(members, et)
		}
		st := uint32(len(c.arena.elems))
		c.arena.elems = append(c.arena.elems, members...)
		return c.arena.addNode(tkTuple, flagReadonly, 0, st, uint32(len(members))), true
	case ast.KindObjectLiteralExpression:
		props := e.Properties()
		pKeys := make([]uint32, 0, len(props))
		pTIDs := make([]uint32, 0, len(props))
		pFlags := make([]uint8, 0, len(props))
		seenConst := map[uint32]bool{}
		for _, prop := range props {
			if prop.Kind != ast.KindPropertyAssignment {
				return 0, false
			}
			kid, okK := c.memberKeyID(f, prop.Name())
			if !okK || seenConst[kid] {
				return 0, false
			}
			seenConst[kid] = true
			vt, okV := c.lowerConstValueExpr(f, prop.Initializer(), depth+1)
			if !okV {
				return 0, false
			}
			pKeys = append(pKeys, kid)
			pTIDs = append(pTIDs, vt)
			pFlags = append(pFlags, flagReadonly)
		}
		return c.addRecordKeys(pKeys, pTIDs, pFlags), true
	}
	return 0, false
}

func (c *irModuleChecker) lowerEnumValueType(decl *ast.Node) (uint32, bool) {
	if decl == nil || decl.Kind != ast.KindEnumDeclaration || decl.Name() == nil {
		return 0, false
	}
	ed := decl.AsEnumDeclaration()
	members := ed.Members.Nodes
	pKeys := make([]uint32, 0, len(members))
	pTIDs := make([]uint32, 0, len(members))
	pFlags := make([]uint8, 0, len(members))
	nextNum := 0
	for _, m := range members {
		em := m.AsEnumMember()
		if !ast.IsIdentifier(em.Name()) && !ast.IsStringLiteral(em.Name()) {
			return 0, false
		}
		kid := c.internKey(em.Name().Text())
		var mt uint32
		if em.Initializer == nil {
			mt = c.addNumberLiteral(strconv.Itoa(nextNum))
			nextNum++
		} else if ast.IsStringLiteral(em.Initializer) || em.Initializer.Kind == ast.KindNoSubstitutionTemplateLiteral {
			mt = c.addStringLiteral(em.Initializer.Text())
		} else if ast.IsNumericLiteral(em.Initializer) {
			mt = c.addNumberLiteral(em.Initializer.Text())
			if n, err := strconv.Atoi(em.Initializer.Text()); err == nil {
				nextNum = n + 1
			}
		} else {
			return 0, false
		}
		enumTag := c.internNominal("enum:"+decl.Name().Text()+"."+em.Name().Text(), mt, invalidIRID)
		c.arena.addFlags(enumTag, flagAlias)
		pKeys = append(pKeys, kid)
		pTIDs = append(pTIDs, enumTag)
		pFlags = append(pFlags, flagReadonly)
	}
	return c.addRecordKeys(pKeys, pTIDs, pFlags), true
}

func (c *irModuleChecker) checkNamespaceDecl(f *ast.SourceFile, decl *ast.Node, modCtx *irFuncCtx, reqUse uint32) bool {
	if decl == nil || decl.Kind != ast.KindModuleDeclaration || decl.Name() == nil || !ast.IsIdentifier(decl.Name()) ||
		(ast.IsGlobalScopeAugmentation(decl) && (!ast.IsExternalModule(f) || !hasModifier(decl, ast.KindDeclareKeyword))) {
		return false
	}
	body := decl.AsModuleDeclaration().Body
	if body == nil || body.Kind != ast.KindModuleBlock {
		return false
	}
	prevNS := c.currentNS
	c.currentNS = decl
	defer func() { c.currentNS = prevNS }()
	isAmbient := ast.IsGlobalScopeAugmentation(decl) || hasModifier(decl, ast.KindDeclareKeyword)
	savedVals := make(map[string]uint32, len(c.moduleVals))
	for k, v := range c.moduleVals {
		savedVals[k] = v
	}
	savedMut := make(map[string]bool, len(c.moduleMutable))
	for k, v := range c.moduleMutable {
		savedMut[k] = v
	}
	defer func() {
		c.moduleVals = savedVals
		c.moduleMutable = savedMut
	}()
	var nsValStmts []*ast.Node
	for _, stmt := range body.AsModuleBlock().Statements.Nodes {
		switch stmt.Kind {
		case ast.KindInterfaceDeclaration:
			if ast.IsGlobalScopeAugmentation(decl) && len(stmt.Members()) > 0 {
				// 組み込み lib.*.d.ts の同名グローバルインターフェースとメンバー名が衝突する場合は共有チェッカーへ委譲する。
				ifName := stmt.Name().Text()
				normMemberName := func(n *ast.Node) (string, bool) {
					if n == nil {
						return "", false
					}
					if ast.IsIdentifier(n) || ast.IsStringLiteral(n) || ast.IsNumericLiteral(n) {
						return n.Text(), true
					}
					return "", false
				}
				memberNames := make(map[string]bool, len(stmt.Members()))
				for _, m := range stmt.Members() {
					if mn, okN := normMemberName(m.Name()); okN {
						memberNames[mn] = true
					} else {
						return false
					}
				}
				if len(memberNames) > 0 {
					for _, sf := range c.program.SourceFiles() {
						if !sf.IsDeclarationFile || ast.IsExternalModule(sf) {
							continue
						}
						if sym := sf.Locals[ifName]; sym != nil {
							for _, d := range sym.Declarations {
								if ast.IsInterfaceDeclaration(d) {
									for _, dm := range d.Members() {
										if mn, okN := normMemberName(dm.Name()); okN && memberNames[mn] {
											return false
										}
									}
								}
							}
						}
					}
				}
			}
			if (reqUse != 0 || c.program.Options().NoUnusedParameters.IsTrue()) && hasUnusedTypeParam(stmt) {
				irTrace(f, "unused type param in interface %s", stmt.Name().Text())
				return false
			}
			prev, ok := c.bindDeclTypeParams(f, stmt.TypeParameters())
			if !ok {
				return false
			}
			placeholder := c.internNominal(decl.Name().Text()+"."+stmt.Name().Text(), invalidIRID, invalidIRID)
			c.resolving[stmt] = placeholder
			tid, ok := c.lowerInterface(f, stmt, 0)
			delete(c.resolving, stmt)
			c.typeParamEnv = prev
			if !ok {
				return false
			}
			c.arena.patchDataB(placeholder, tid)
		case ast.KindTypeAliasDeclaration:
			if reqUse != 0 && hasUnusedTypeParam(stmt) {
				return false
			}
			prev, ok := c.bindDeclTypeParams(f, stmt.TypeParameters())
			if !ok {
				return false
			}
			placeholder := c.internNominal("alias:"+decl.Name().Text()+"."+stmt.Name().Text(), invalidIRID, invalidIRID)
			c.arena.addFlags(placeholder, flagAlias)
			if stmt.Type().Kind == ast.KindConditionalType {
				placeholder = c.tNever
			}
			c.resolving[stmt] = placeholder
			tid, ok := c.lowerTypeNode(f, stmt.Type(), 0)
			delete(c.resolving, stmt)
			c.typeParamEnv = prev
			if !ok {
				return false
			}
			if placeholder != c.tNever {
				c.arena.patchDataB(placeholder, tid)
				if len(stmt.TypeParameters()) == 0 {
					c.typeCache[stmt] = tid
				}
			}
		case ast.KindExportDeclaration:
			ed := stmt.AsExportDeclaration()
			if ed.ModuleSpecifier == nil && ed.ExportClause != nil && ed.ExportClause.Kind == ast.KindNamedExports && len(ed.ExportClause.AsNamedExports().Elements.Nodes) == 0 {
				continue
			}
			return false
		case ast.KindFunctionDeclaration:
			if isAmbient || stmt.Name() == nil || !ast.IsIdentifier(stmt.Name()) {
				return false
			}
			ft, ok := c.lowerSignatureType(f, stmt, stmt.Type(), 0)
			if !ok {
				return false
			}
			c.moduleVals[stmt.Name().Text()] = ft
			nsValStmts = append(nsValStmts, stmt)
		case ast.KindVariableStatement:
			dl := stmt.AsVariableStatement().DeclarationList
			if isAmbient {
				if !ast.IsGlobalScopeAugmentation(decl) {
					return false
				}
				for _, d := range dl.AsVariableDeclarationList().Declarations.Nodes {
					if !ast.IsIdentifier(d.Name()) || d.Type() == nil || d.Initializer() != nil {
						return false
					}
					if _, ok := c.lowerTypeNode(f, d.Type(), 0); !ok {
						return false
					}
				}
				continue
			}
			for _, d := range dl.AsVariableDeclarationList().Declarations.Nodes {
				if !ast.IsIdentifier(d.Name()) {
					return false
				}
				if d.Type() != nil {
					dt, ok := c.lowerTypeNode(f, d.Type(), 0)
					if !ok {
						return false
					}
					c.moduleVals[d.Name().Text()] = dt
				} else if d.Initializer() != nil && (d.Initializer().Kind == ast.KindArrowFunction || d.Initializer().Kind == ast.KindFunctionExpression) {
					if ft, ok := c.lowerSignatureType(f, d.Initializer(), d.Initializer().Type(), 0); ok {
						c.moduleVals[d.Name().Text()] = ft
					}
				}
			}
			nsValStmts = append(nsValStmts, stmt)
		default:
			return false
		}
	}
	for _, stmt := range nsValStmts {
		switch stmt.Kind {
		case ast.KindFunctionDeclaration:
			if stmt.Body() != nil && !c.checkFunctionDecl(stmt) {
				return false
			}
		case ast.KindVariableStatement:
			if !c.checkTopLevelVarStmt(stmt, modCtx, reqUse) {
				return false
			}
		}
	}
	if !isAmbient {
		prevNS := c.currentNS
		c.currentNS = decl
		defer func() { c.currentNS = prevNS }()
		var nsKeys, nsTIDs []uint32
		var nsFlags []uint8
		for _, stmt := range nsValStmts {
			if !hasModifier(stmt, ast.KindExportKeyword) {
				continue
			}
			switch stmt.Kind {
			case ast.KindFunctionDeclaration:
				if stmt.Name() != nil && ast.IsIdentifier(stmt.Name()) {
					nm := stmt.Name().Text()
					if tid, ok := c.moduleVals[nm]; ok {
						nsKeys = append(nsKeys, c.internKey(nm))
						nsTIDs = append(nsTIDs, tid)
						nsFlags = append(nsFlags, 0)
					}
				}
			case ast.KindVariableStatement:
				for _, d := range stmt.AsVariableStatement().DeclarationList.AsVariableDeclarationList().Declarations.Nodes {
					if ast.IsIdentifier(d.Name()) {
						nm := d.Name().Text()
						if tid, ok := c.moduleVals[nm]; ok {
							nsKeys = append(nsKeys, c.internKey(nm))
							nsTIDs = append(nsTIDs, tid)
							nsFlags = append(nsFlags, 0)
						}
					}
				}
			}
		}
		if len(nsKeys) > 0 {
			savedVals[decl.Name().Text()] = c.addRecordKeys(nsKeys, nsTIDs, nsFlags)
		}
	}
	return true
}

// 標準のSymbolConstructorに破棄用の定数だけを補う宣言は、呼び出しシグネチャを変更しない。
func (c *irModuleChecker) hasStandardSymbolCalls() bool {
	if c.program == nil || c.names.globals == nil {
		return false
	}
	for _, table := range c.names.globals.extra {
		if table["Symbol"] != nil {
			return false
		}
		if sym := table["SymbolConstructor"]; sym != nil {
			for _, d := range sym.Declarations {
				if !ast.IsInterfaceDeclaration(d) || len(d.TypeParameters()) != 0 || len(ast.GetExtendsHeritageClauseElements(d)) != 0 {
					return false
				}
				for _, m := range d.Members() {
					if m.Kind != ast.KindPropertySignature || !ast.IsIdentifier(m.Name()) || (m.Name().Text() != "dispose" && m.Name().Text() != "asyncDispose") || !hasModifier(m, ast.KindReadonlyKeyword) || m.QuestionToken() != nil || m.Type() == nil || m.Type().Kind != ast.KindTypeOperator {
						return false
					}
					op := m.Type().AsTypeOperatorNode()
					if op.Operator != ast.KindUniqueKeyword || op.Type.Kind != ast.KindSymbolKeyword {
						return false
					}
				}
			}
		}
	}
	for _, sf := range c.program.GetSourceFiles() {
		if sf.FileName() == bundled.LibPath()+"/lib.es2015.symbol.d.ts" {
			return true
		}
	}
	return false
}

func (c *irModuleChecker) lookupBuiltinGlobal(name string) (uint32, bool) {
	if tid, ok := c.builtins[name]; ok {
		return tid, true
	}
	var tid uint32
	switch name {
	case "Array":
		arrAnyArr := c.arena.addNode(tkArray, 0, 0, c.tAny, 0)
		arrCb := c.addFuncType([]uint32{c.tAny, c.tNumber, c.tAny}, 0, c.tAny, false)
		arrCbCall := c.addFuncType([]uint32{c.tAny, arrCb}, 2, arrAnyArr, false)
		arrCbMethod := c.addIntersection(
			c.addRecord([]string{"call", "apply"}, []uint32{arrCbCall, c.addFuncType([]uint32{c.tAny, c.tAny}, 1, arrAnyArr, false)}, []uint8{0, 0}),
			c.addFuncType([]uint32{arrCb}, 1, arrAnyArr, false),
		)
		arrSliceCall := c.addFuncType([]uint32{c.tAny, c.tAny}, 1, arrAnyArr, true)
		arrProtoMethod := c.addIntersection(
			c.addRecord([]string{"call", "apply"}, []uint32{arrSliceCall, c.addFuncType([]uint32{c.tAny, c.tAny}, 1, arrAnyArr, false)}, []uint8{0, 0}),
			c.addFuncType([]uint32{c.tAny}, 0, arrAnyArr, true),
		)
		arrProto := c.addRecord(
			[]string{"map", "slice", "filter", "forEach", "push", "concat"},
			[]uint32{arrCbMethod, arrProtoMethod, arrCbMethod, arrCbMethod, arrProtoMethod, arrProtoMethod},
			make([]uint8, 6),
		)
		arrRec := c.addRecord(
			[]string{"isArray", "from", "of", "prototype"},
			[]uint32{
				c.addFuncType([]uint32{c.tUnknown}, 1, c.tBoolean, false),
				c.addFuncType([]uint32{c.tUnknown, c.addFuncType([]uint32{c.tAny, c.tNumber}, 1, c.tAny, false)}, 1, c.arena.addNode(tkArray, 0, 0, c.tAny, 0), false),
				c.addFuncType([]uint32{c.tAny}, 0, c.arena.addNode(tkArray, 0, 0, c.tAny, 0), true),
				arrProto,
			},
			[]uint8{0, 0, 0, flagReadonly},
		)
		tid = c.addIntersection(c.addFuncType([]uint32{c.tAny}, 0, c.arena.addNode(tkArray, 0, 0, c.tAny, 0), true), arrRec)
	case "Object":
		toStrFn := c.addIntersection(
			c.addFuncType(nil, 0, c.tString, false),
			c.addRecord([]string{"call"}, []uint32{c.addFuncType([]uint32{c.tUnknown}, 1, c.tString, false)}, []uint8{0}),
		)
		propKey := c.addUnion(c.tString, c.tNumber, c.tSymbol)
		hasOwnFn := c.addIntersection(
			c.addFuncType([]uint32{propKey}, 1, c.tBoolean, false),
			c.addRecord([]string{"call"}, []uint32{c.addFuncType([]uint32{c.tUnknown, propKey}, 2, c.tBoolean, false)}, []uint8{0}),
		)
		ctorFn := c.addIntersection(
			c.addFuncType([]uint32{c.tAny}, 0, c.tAny, true),
			c.addRecord([]string{"toString"}, []uint32{c.addFuncType(nil, 0, c.tString, false)}, []uint8{0}),
		)
		objProto := c.addRecord(
			[]string{"toString", "hasOwnProperty", "propertyIsEnumerable", "constructor"},
			[]uint32{toStrFn, hasOwnFn, c.addFuncType([]uint32{propKey}, 1, c.tBoolean, false), ctorFn},
			[]uint8{0, 0, 0, 0},
		)
		entryPairStart := uint32(len(c.arena.elems))
		c.arena.elems = append(c.arena.elems, c.tString, c.tAny)
		entryPair := c.arena.addNode(tkTuple, 0, 0, entryPairStart, 2)
		boolUndef := c.addUnion(c.tBoolean, c.tUndefined)
		propDesc := c.addRecord(
			[]string{"configurable", "enumerable", "value", "writable", "get", "set"},
			[]uint32{boolUndef, boolUndef, c.tAny, boolUndef, c.addFuncType(nil, 0, c.tAny, false), c.addFuncType([]uint32{c.tAny}, 1, c.tVoid, false)},
			[]uint8{flagOptional, flagOptional, flagOptional, flagOptional, flagOptional, flagOptional},
		)
		objRec := c.addRecord(
			[]string{"keys", "values", "entries", "fromEntries", "assign", "freeze", "isFrozen", "seal", "isSealed", "create", "hasOwn", "hasOwnProperty", "getPrototypeOf", "defineProperty", "defineProperties", "is", "prototype", "getOwnPropertySymbols", "getOwnPropertyDescriptor", "getOwnPropertyDescriptors", "getOwnPropertyNames", "setPrototypeOf", "isExtensible"},
			[]uint32{
				c.addFuncType([]uint32{c.tObject}, 1, c.arena.addNode(tkArray, 0, 0, c.tString, 0), false),
				c.addFuncType([]uint32{c.tObject}, 1, c.arena.addNode(tkArray, 0, 0, c.tAny, 0), false),
				c.addFuncType([]uint32{c.tObject}, 1, c.arena.addNode(tkArray, 0, 0, entryPair, 0), false),
				c.addFuncType([]uint32{c.tUnknown}, 1, c.tAny, false),
				c.addFuncType([]uint32{c.tObject, c.tUnknown}, 1, c.tAny, true),
				c.addFuncType([]uint32{c.tUnknown}, 1, c.tAny, false),
				c.addFuncType([]uint32{c.tUnknown}, 1, c.tBoolean, false),
				c.addFuncType([]uint32{c.tUnknown}, 1, c.tAny, false),
				c.addFuncType([]uint32{c.tUnknown}, 1, c.tBoolean, false),
				c.addFuncType([]uint32{c.addUnion(c.tObject, c.tNull), c.tAny}, 1, c.tAny, false),
				c.addFuncType([]uint32{c.tObject, propKey}, 2, c.tBoolean, false),
				hasOwnFn,
				c.addFuncType([]uint32{c.tUnknown}, 1, c.tAny, false),
				c.addFuncType([]uint32{c.tAny, propKey, propDesc}, 3, c.tAny, false),
				c.addFuncType([]uint32{c.tObject, c.tObject}, 2, c.tAny, false),
				c.addFuncType([]uint32{c.tUnknown, c.tUnknown}, 2, c.tBoolean, false),
				objProto,
				c.addFuncType([]uint32{c.tObject}, 1, c.arena.addNode(tkArray, 0, 0, c.tSymbol, 0), false),
				c.addFuncType([]uint32{c.tAny, propKey}, 2, c.addUnion(propDesc, c.tUndefined), false),
				c.addFuncType([]uint32{c.tAny}, 1, c.addRecordKeys([]uint32{keyIndexString}, []uint32{propDesc}, []uint8{0}), false),
				c.addFuncType([]uint32{c.tAny}, 1, c.arena.addNode(tkArray, 0, 0, c.tString, 0), false),
				c.addFuncType([]uint32{c.tAny, c.addUnion(c.tObject, c.tNull)}, 2, c.tAny, false),
				c.addFuncType([]uint32{c.tUnknown}, 1, c.tBoolean, false),
			},
			make([]uint8, 23),
		)
		objCtor := c.addFuncType([]uint32{c.tAny}, 0, c.tAny, false)
		tid = c.addIntersection(objCtor, objRec)
	case "Proxy":
		revocableRet := c.addRecord(
			[]string{"proxy", "revoke"},
			[]uint32{c.tAny, c.addFuncType(nil, 0, c.tVoid, false)},
			[]uint8{0, 0},
		)
		proxyRec := c.addRecord(
			[]string{"revocable", "__new"},
			[]uint32{
				c.addFuncType([]uint32{c.tObject, c.tObject}, 2, revocableRet, false),
				c.addFuncType([]uint32{c.tObject, c.tObject}, 2, c.tAny, false),
			},
			[]uint8{0, 0},
		)
		tid = proxyRec
	case "Iterator":
		tid = c.addRecord(
			[]string{"from", "prototype"},
			[]uint32{
				c.addFuncType([]uint32{c.tAny}, 1, c.makeIteratorObject(c.tAny), false),
				c.makeIteratorObject(c.tAny),
			},
			[]uint8{0, flagReadonly},
		)
	case "Reflect":
		pk := c.addUnion(c.tString, c.tNumber, c.tSymbol)
		tid = c.addRecord(
			[]string{"ownKeys", "get", "set", "has", "deleteProperty", "getOwnPropertyDescriptor", "getPrototypeOf", "setPrototypeOf", "defineProperty", "apply", "construct"},
			[]uint32{
				c.addFuncType([]uint32{c.tObject}, 1, c.arena.addNode(tkArray, 0, 0, c.addUnion(c.tString, c.tSymbol), 0), false),
				c.addFuncType([]uint32{c.tObject, pk, c.tAny}, 2, c.tAny, false),
				c.addFuncType([]uint32{c.tObject, pk, c.tUnknown, c.tAny}, 3, c.tBoolean, false),
				c.addFuncType([]uint32{c.tObject, pk}, 2, c.tBoolean, false),
				c.addFuncType([]uint32{c.tObject, pk}, 2, c.tBoolean, false),
				c.addFuncType([]uint32{c.tObject, pk}, 2, c.tAny, false),
				c.addFuncType([]uint32{c.tObject}, 1, c.addUnion(c.tObject, c.tNull), false),
				c.addFuncType([]uint32{c.tObject, c.addUnion(c.tObject, c.tNull)}, 2, c.tBoolean, false),
				c.addFuncType([]uint32{c.tObject, pk, c.tObject}, 3, c.tBoolean, false),
				c.addFuncType([]uint32{c.tAny, c.tAny, c.tAny}, 3, c.tAny, false),
				c.addFuncType([]uint32{c.tAny, c.tAny, c.tAny}, 2, c.tAny, false),
			},
			make([]uint8, 11),
		)
	case "Math":
		num1 := c.addFuncType([]uint32{c.tNumber}, 1, c.tNumber, false)
		num2 := c.addFuncType([]uint32{c.tNumber, c.tNumber}, 2, c.tNumber, false)
		numN := c.addFuncType([]uint32{c.tNumber}, 0, c.tNumber, true)
		mathFlags := make([]uint8, 29)
		for i := 24; i < 29; i++ {
			mathFlags[i] = flagReadonly
		}
		tid = c.addRecord(
			[]string{"floor", "ceil", "round", "trunc", "abs", "sign", "sqrt", "cbrt", "clz32", "fround", "exp", "log", "log2", "log10", "sin", "cos", "tan", "min", "max", "hypot", "pow", "imul", "atan2", "random", "PI", "E", "LN2", "LN10", "SQRT2"},
			[]uint32{num1, num1, num1, num1, num1, num1, num1, num1, num1, num1, num1, num1, num1, num1, num1, num1, num1, numN, numN, numN, num2, num2, num2, c.addFuncType(nil, 0, c.tNumber, false), c.tNumber, c.tNumber, c.tNumber, c.tNumber, c.tNumber},
			mathFlags,
		)
	case "Date":
		dateT, _ := c.lowerBuiltinTypeRef(c.file, "Date", nil, 0)
		dateCtor := c.addFuncType([]uint32{c.tUnknown}, 0, dateT, true)
		dateObj := c.addRecord(
			[]string{"now", "parse", "UTC"},
			[]uint32{c.addFuncType(nil, 0, c.tNumber, false), c.addFuncType([]uint32{c.tString}, 1, c.tNumber, false), c.addFuncType([]uint32{c.tNumber}, 1, c.tNumber, true)},
			[]uint8{0, 0, 0},
		)
		tid = c.addIntersection(dateCtor, dateObj)
	case "Error", "TypeError", "RangeError", "SyntaxError", "DOMException", "AggregateError":
		optCause := c.addUnion(c.addRecord([]string{"cause"}, []uint32{c.tUnknown}, []uint8{flagOptional}), c.tUndefined)
		errCtor := c.addFuncType([]uint32{c.addUnion(c.tString, c.tUndefined), optCause}, 0, c.tError, false)
		errObj := c.addRecord(
			[]string{"prototype", "name", "captureStackTrace"},
			[]uint32{c.tError, c.tString, c.addFuncType([]uint32{c.tObject, c.tAny}, 1, c.tVoid, false)},
			[]uint8{flagReadonly, flagReadonly, flagOptional},
		)
		tid = c.addIntersection(errCtor, errObj)
	case "Function":
		fnCtor := c.addFuncType([]uint32{c.tString}, 0, c.addFuncType([]uint32{c.tAny}, 0, c.tAny, true), true)
		fnProto := c.addRecord(
			[]string{"toString", "call", "apply", "bind", "name", "length"},
			[]uint32{
				c.addFuncType(nil, 0, c.tString, false),
				c.addFuncType([]uint32{c.tAny, c.tAny}, 1, c.tAny, true),
				c.addFuncType([]uint32{c.tAny, c.tAny}, 1, c.tAny, false),
				c.addFuncType([]uint32{c.tAny, c.tAny}, 1, c.addFuncType([]uint32{c.tAny}, 0, c.tAny, true), true),
				c.tString, c.tNumber,
			},
			[]uint8{0, 0, 0, 0, flagReadonly, flagReadonly},
		)
		fnObj := c.addRecord([]string{"prototype", "name", "length"}, []uint32{fnProto, c.tString, c.tNumber}, []uint8{flagReadonly, flagReadonly, flagReadonly})
		tid = c.addIntersection(fnCtor, fnObj)
	case "Infinity", "NaN":
		tid = c.tNumber
	case "globalThis", "self":
		tid = c.addRecordKeys([]uint32{keyIndexString}, []uint32{c.tAny}, []uint8{0})
	case "Number":
		numFn := c.addFuncType([]uint32{c.tUnknown}, 0, c.tNumber, false)
		numObj := c.addRecord(
			[]string{"isInteger", "isFinite", "isNaN", "isSafeInteger", "parseInt", "parseFloat", "MAX_SAFE_INTEGER", "MIN_SAFE_INTEGER", "POSITIVE_INFINITY", "NEGATIVE_INFINITY", "NaN", "MAX_VALUE", "MIN_VALUE", "EPSILON"},
			[]uint32{
				c.addFuncType([]uint32{c.tUnknown}, 1, c.tBoolean, false),
				c.addFuncType([]uint32{c.tUnknown}, 1, c.tBoolean, false),
				c.addFuncType([]uint32{c.tUnknown}, 1, c.tBoolean, false),
				c.addFuncType([]uint32{c.tUnknown}, 1, c.tBoolean, false),
				c.addFuncType([]uint32{c.tString, c.addUnion(c.tNumber, c.tUndefined)}, 1, c.tNumber, false),
				c.addFuncType([]uint32{c.tString}, 1, c.tNumber, false),
				c.tNumber, c.tNumber, c.tNumber, c.tNumber, c.tNumber, c.tNumber, c.tNumber, c.tNumber,
			},
			make([]uint8, 14),
		)
		tid = c.addIntersection(numFn, numObj)
	case "BigInt":
		tid = c.addFuncType([]uint32{c.addUnion(c.tString, c.tNumber, c.tBigInt, c.tBoolean)}, 1, c.tBigInt, false)
	case "String":
		strFn := c.addFuncType([]uint32{c.tUnknown}, 0, c.tString, false)
		strObj := c.addRecord(
			[]string{"fromCharCode", "fromCodePoint", "raw"},
			[]uint32{
				c.addFuncType([]uint32{c.tNumber}, 0, c.tString, true),
				c.addFuncType([]uint32{c.tNumber}, 0, c.tString, true),
				c.addFuncType([]uint32{c.tObject, c.tUnknown}, 1, c.tString, true),
			},
			[]uint8{0, 0, 0},
		)
		tid = c.addIntersection(strFn, strObj)
	case "Boolean":
		tid = c.addFuncType([]uint32{c.tUnknown}, 0, c.tBoolean, false)
	case "Symbol":
		if !c.names.symbol && !c.hasStandardSymbolCalls() {
			return 0, false
		}
		fnSym := c.addFuncType([]uint32{c.addUnion(c.tString, c.tNumber, c.tUndefined)}, 0, c.tSymbol, false)
		if !c.names.symbol {
			// 拡張された環境では標準ライブラリで存在を確認した呼び出しだけを公開する。
			registry := c.addRecord([]string{"for"}, []uint32{c.addFuncType([]uint32{c.tString}, 1, c.tSymbol, false)}, []uint8{0})
			tid = c.addIntersection(fnSym, registry)
			break
		}
		symRec := c.addRecord(
			[]string{"for", "iterator", "asyncIterator", "toStringTag", "hasInstance", "species", "dispose", "asyncDispose"},
			[]uint32{c.addFuncType([]uint32{c.tString}, 1, c.tSymbol, false), c.tSymbol, c.tSymbol, c.tSymbol, c.tSymbol, c.tSymbol, c.tSymbol, c.tSymbol},
			[]uint8{0, flagReadonly, flagReadonly, flagReadonly, flagReadonly, flagReadonly, flagReadonly, flagReadonly},
		)
		tid = c.addIntersection(fnSym, symRec)
	case "structuredClone":
		tid = c.addFuncType([]uint32{c.tUnknown, c.tObject}, 1, c.tUnknown, false)
	case "Intl":
		tid = c.addRecord(
			[]string{"Segmenter"},
			[]uint32{c.addFuncType([]uint32{c.tUnknown, c.tObject}, 0, c.makeIntlSegmenter(), false)},
			[]uint8{0},
		)
	case "JSON":
		replacerFn := c.addFuncType([]uint32{c.tString, c.tAny}, 0, c.tAny, false)
		reviverT := c.addUnion(replacerFn, c.tUndefined)
		spaceT := c.addUnion(c.tString, c.tNumber, c.tUndefined)
		stringifyOvl1 := c.addFuncType([]uint32{c.tUnknown, c.addUnion(replacerFn, c.tNull, c.tUndefined), spaceT}, 1, c.tString, false)
		stringifyOvl2 := c.addFuncType([]uint32{c.tUnknown, c.addUnion(c.arena.addNode(tkArray, 0, 0, c.addUnion(c.tString, c.tNumber), 0), c.tNull, c.tUndefined), spaceT}, 1, c.tString, false)
		tid = c.addRecord(
			[]string{"parse", "stringify"},
			[]uint32{
				c.addFuncType([]uint32{c.tString, reviverT}, 1, c.tAny, false),
				c.addIntersection(stringifyOvl1, stringifyOvl2),
			},
			[]uint8{0, 0},
		)
	case "Uint8Array":
		u8Ret := c.internNominal("Uint8Array", c.arena.dataB[c.tUint8Array], c.tArrayBuffer)
		u8Ctor := c.addFuncType([]uint32{c.tAny, c.tNumber, c.tNumber}, 0, c.tUint8Array, false)
		u8Static := c.addRecord(
			[]string{"of", "from", "BYTES_PER_ELEMENT", "prototype"},
			[]uint32{
				c.addFuncType([]uint32{c.tNumber}, 0, u8Ret, true),
				c.addFuncType([]uint32{c.tUnknown}, 1, u8Ret, false),
				c.tNumber,
				c.tUint8Array,
			},
			[]uint8{0, 0, flagReadonly, flagReadonly},
		)
		tid = c.addIntersection(u8Static, u8Ctor)
	case "Int8Array", "Int16Array", "Int32Array", "Uint16Array", "Uint32Array", "Uint8ClampedArray", "Float32Array", "Float64Array", "BigInt64Array", "BigUint64Array":
		taT, okTA := c.lowerBuiltinTypeRef(c.file, name, nil, 0)
		if !okTA {
			return 0, false
		}
		taRet := c.internNominal(name, c.arena.dataB[taT], c.tArrayBuffer)
		elT := c.tNumber
		if name == "BigInt64Array" || name == "BigUint64Array" {
			elT = c.tBigInt
		}
		taCtor := c.addFuncType([]uint32{c.tAny, c.tNumber, c.tNumber}, 0, taT, false)
		taStatic := c.addRecord(
			[]string{"of", "from", "BYTES_PER_ELEMENT", "prototype"},
			[]uint32{
				c.addFuncType([]uint32{elT}, 0, taRet, true),
				c.addFuncType([]uint32{c.tUnknown}, 1, taRet, false),
				c.tNumber,
				taT,
			},
			[]uint8{0, 0, flagReadonly, flagReadonly},
		)
		tid = c.addIntersection(taStatic, taCtor)
	case "Set", "Map", "WeakSet", "WeakMap":
		tid = c.internNominal(name+"Ctor", c.tObject, invalidIRID)
	case "CryptoKey":
		tid = c.internNominal("CryptoKeyCtor", c.tObject, invalidIRID)
	case "AbortSignal":
		sigT, _ := c.lowerBuiltinTypeRef(c.file, "AbortSignal", nil, 0)
		sigStatic := c.addRecord(
			[]string{"timeout", "abort", "any"},
			[]uint32{
				c.addFuncType([]uint32{c.tNumber}, 1, sigT, false),
				c.addFuncType([]uint32{c.tAny}, 0, sigT, false),
				c.addFuncType([]uint32{c.arena.addNode(tkArray, 0, 0, sigT, 0)}, 1, sigT, false),
			},
			[]uint8{0, 0, 0},
		)
		tid = c.internNominal("AbortSignalCtor", sigStatic, invalidIRID)
	case "Promise":
		pAny := c.internNominal("Promise", invalidIRID, c.tAny)
		pAnyArr := c.internNominal("Promise", invalidIRID, c.arena.addNode(tkArray, 0, 0, c.tAny, 0))
		pStatic := c.addRecord(
			[]string{"resolve", "reject", "all", "race", "allSettled", "any", "withResolvers"},
			[]uint32{
				c.addFuncType([]uint32{c.tUnknown}, 0, pAny, false),
				c.addFuncType([]uint32{c.tUnknown}, 0, c.internNominal("Promise", invalidIRID, c.tNever), false),
				c.addFuncType([]uint32{c.tUnknown}, 1, pAnyArr, false),
				c.addFuncType([]uint32{c.tUnknown}, 1, pAny, false),
				c.addFuncType([]uint32{c.tUnknown}, 1, pAnyArr, false),
				c.addFuncType([]uint32{c.tUnknown}, 1, pAny, false),
				c.addFuncType(nil, 0, c.addRecord(
					[]string{"promise", "resolve", "reject"},
					[]uint32{pAny, c.addFuncType([]uint32{c.tAny}, 0, c.tVoid, false), c.addFuncType([]uint32{c.tAny}, 0, c.tVoid, false)},
					[]uint8{0, 0, 0},
				), false),
			},
			make([]uint8, 7),
		)
		tid = c.internNominal("PromiseCtor", pStatic, invalidIRID)
	case "RegExp":
		tid = c.addFuncType([]uint32{c.addUnion(c.tString, c.tRegExp), c.addUnion(c.tString, c.tUndefined)}, 1, c.tRegExp, false)
	case "URL":
		urlT, _ := c.lowerBuiltinTypeRef(c.file, "URL", nil, 0)
		urlArg := c.addUnion(c.tString, urlT)
		urlStatic := c.addRecord(
			[]string{"canParse", "parse", "createObjectURL", "revokeObjectURL"},
			[]uint32{
				c.addFuncType([]uint32{urlArg, c.addUnion(urlArg, c.tUndefined)}, 1, c.tBoolean, false),
				c.addFuncType([]uint32{urlArg, c.addUnion(urlArg, c.tUndefined)}, 1, c.addUnion(urlT, c.tNull), false),
				c.addFuncType([]uint32{c.tAny}, 1, c.tString, false),
				c.addFuncType([]uint32{c.tString}, 1, c.tVoid, false),
			},
			[]uint8{0, 0, 0, 0},
		)
		tid = c.internNominal("URLCtor", urlStatic, invalidIRID)
	case "URLSearchParams", "Headers", "Request", "Response", "Blob", "File", "FormData",
		"AbortController", "ReadableStream", "WritableStream", "TransformStream",
		"DataView", "SharedArrayBuffer", "TextEncoder", "TextDecoder", "EventTarget", "WebSocket", "Event", "CustomEvent",
		"Node", "Element", "HTMLElement", "SVGElement", "MathMLElement", "DocumentFragment":
		tid = c.internNominal(name+"Ctor", c.tObject, invalidIRID)
	case "fetch":
		urlT, _ := c.lowerBuiltinTypeRef(c.file, "URL", nil, 0)
		reqT, _ := c.lowerBuiltinTypeRef(c.file, "Request", nil, 0)
		resT, _ := c.lowerBuiltinTypeRef(c.file, "Response", nil, 0)
		tid = c.addFuncType([]uint32{c.addUnion(c.tString, urlT, reqT), c.addUnion(c.tObject, c.tUndefined)}, 1, c.internNominal("Promise", invalidIRID, resT), false)
	case "ArrayBuffer":
		abStatic := c.addRecord(
			[]string{"isView"},
			[]uint32{c.addFuncType([]uint32{c.tUnknown}, 1, c.tBoolean, false)},
			[]uint8{0},
		)
		tid = c.internNominal("ArrayBufferCtor", abStatic, invalidIRID)
	case "isNaN", "isFinite":
		tid = c.addFuncType([]uint32{c.tNumber}, 1, c.tBoolean, false)
	case "requestAnimationFrame":
		tid = c.addFuncType([]uint32{c.addFuncType([]uint32{c.tNumber}, 0, c.tVoid, false)}, 1, c.tNumber, false)
	case "cancelAnimationFrame":
		tid = c.addFuncType([]uint32{c.tNumber}, 1, c.tVoid, false)
	case "parseInt":
		tid = c.addFuncType([]uint32{c.tString, c.tNumber}, 1, c.tNumber, false)
	case "parseFloat":
		tid = c.addFuncType([]uint32{c.tString}, 1, c.tNumber, false)
	case "encodeURIComponent", "decodeURIComponent", "encodeURI", "decodeURI", "atob", "btoa":
		tid = c.addFuncType([]uint32{c.tString}, 1, c.tString, false)
	case "caches":
		reqT, _ := c.lowerBuiltinTypeRef(c.file, "Request", nil, 0)
		resT, _ := c.lowerBuiltinTypeRef(c.file, "Response", nil, 0)
		urlT, _ := c.lowerBuiltinTypeRef(c.file, "URL", nil, 0)
		reqInfo := c.addUnion(c.tString, urlT, reqT)
		cacheRec := c.addRecord(
			[]string{"match", "put", "delete", "add", "addAll", "keys"},
			[]uint32{
				c.addFuncType([]uint32{reqInfo, c.tAny}, 1, c.internNominal("Promise", invalidIRID, c.addUnion(resT, c.tUndefined)), false),
				c.addFuncType([]uint32{reqInfo, resT}, 2, c.internNominal("Promise", invalidIRID, c.tVoid), false),
				c.addFuncType([]uint32{reqInfo, c.tAny}, 1, c.internNominal("Promise", invalidIRID, c.tBoolean), false),
				c.addFuncType([]uint32{reqInfo}, 1, c.internNominal("Promise", invalidIRID, c.tVoid), false),
				c.addFuncType([]uint32{c.arena.addNode(tkArray, flagReadonly, 0, reqInfo, 0)}, 1, c.internNominal("Promise", invalidIRID, c.tVoid), false),
				c.addFuncType([]uint32{reqInfo, c.tAny}, 0, c.internNominal("Promise", invalidIRID, c.arena.addNode(tkArray, flagReadonly, 0, reqT, 0)), false),
			},
			make([]uint8, 6),
		)
		tid = c.addRecord(
			[]string{"open", "default", "match", "delete", "has", "keys"},
			[]uint32{
				c.addFuncType([]uint32{c.tString}, 1, c.internNominal("Promise", invalidIRID, cacheRec), false),
				cacheRec,
				c.addFuncType([]uint32{reqInfo, c.tAny}, 1, c.internNominal("Promise", invalidIRID, c.addUnion(resT, c.tUndefined)), false),
				c.addFuncType([]uint32{c.tString}, 1, c.internNominal("Promise", invalidIRID, c.tBoolean), false),
				c.addFuncType([]uint32{c.tString}, 1, c.internNominal("Promise", invalidIRID, c.tBoolean), false),
				c.addFuncType(nil, 0, c.internNominal("Promise", invalidIRID, c.arena.addNode(tkArray, 0, 0, c.tString, 0)), false),
			},
			[]uint8{0, flagReadonly, 0, 0, 0, 0},
		)
	case "setTimeout", "setInterval":
		tid = c.addFuncType([]uint32{c.addUnion(c.addFuncType([]uint32{c.tAny}, 0, c.tAny, true), c.tString), c.tNumber, c.tAny}, 1, c.tNumber, true)
	case "clearTimeout", "clearInterval":
		tid = c.addFuncType([]uint32{c.addUnion(c.tNumber, c.tUndefined)}, 0, c.tVoid, false)
	case "queueMicrotask":
		tid = c.addFuncType([]uint32{c.addFuncType(nil, 0, c.tVoid, false)}, 1, c.tVoid, false)
	case "performance":
		tid = c.addRecord(
			[]string{"now", "timeOrigin"},
			[]uint32{c.addFuncType(nil, 0, c.tNumber, false), c.tNumber},
			[]uint8{0, flagReadonly},
		)
	case "document":
		tid, _ = c.lowerBuiltinTypeRef(c.file, "Document", nil, 0)
	case "window":
		tid, _ = c.lowerBuiltinTypeRef(c.file, "Window", nil, 0)
	case "navigator":
		tid = c.addRecord([]string{"userAgent"}, []uint32{c.tString}, []uint8{flagReadonly})
	case "console":
		logFn := c.addFuncType([]uint32{c.tAny}, 0, c.tVoid, true)
		tid = c.addRecord(
			[]string{"log", "warn", "error", "info", "debug", "trace", "assert", "dir", "table", "time", "timeEnd", "group", "groupEnd", "clear", "count"},
			[]uint32{logFn, logFn, logFn, logFn, logFn, logFn, logFn, logFn, logFn, logFn, logFn, logFn, logFn, logFn, logFn},
			make([]uint8, 15),
		)
	case "crypto":
		subtleT, _ := c.lowerBuiltinTypeRef(c.file, "SubtleCrypto", nil, 0)
		tid = c.addRecord(
			[]string{"subtle", "getRandomValues", "randomUUID"},
			[]uint32{
				subtleT,
				c.addFuncType([]uint32{c.tUint8Array}, 1, c.tUint8Array, false),
				c.addFuncType(nil, 0, c.tString, false),
			},
			[]uint8{flagReadonly, 0, 0},
		)
	default:
		return 0, false
	}
	c.builtins[name] = tid
	return tid, true
}

func (c *irModuleChecker) checkFunctionDecl(fn *ast.Node) bool {
	if (fn.Name() == nil && !hasModifier(fn, ast.KindDefaultKeyword)) || fn.Body() == nil || !ast.IsBlock(fn.Body()) {
		return false
	}
	prevEnv, ok := c.bindDeclTypeParams(c.file, fn.TypeParameters())
	if !ok {
		return false
	}
	defer func() { c.typeParamEnv = prevEnv }()
	isAsync := hasModifier(fn, ast.KindAsyncKeyword)
	isGen := fn.AsFunctionDeclaration().AsteriskToken != nil
	inferRet := fn.Type() == nil
	var expectedRet uint32
	expectedYield := invalidIRID
	if !inferRet {
		retTID, ok := c.lowerTypeNode(c.file, fn.Type(), 0)
		if !ok {
			irTrace(c.file, "ret type failed")
			return false
		}
		expectedRet = retTID
		if isGen {
			if el, okE := c.tryIterableElemType(retTID, 0); okE {
				expectedYield = el
			} else {
				expectedYield = c.tAny
			}
			expectedRet = c.tAny
			if fn.Type().Kind == ast.KindTypeReference && len(fn.Type().TypeArguments()) >= 2 {
				if rt2, ok2 := c.lowerTypeNode(c.file, fn.Type().TypeArguments()[1], 0); ok2 {
					expectedRet = rt2
				}
			}
		} else if isAsync {
			unwrapped, ok := c.unwrapPromise(retTID)
			if !ok {
				irTrace(c.file, "unwrapPromise failed")
				return false
			}
			expectedRet = unwrapped
		}
	}
	var prog stmtProgram
	vars := map[string]*irVar{}
	nextSlot := uint32(0)
	reqUse := uint32(0)
	if c.program.Options().NoUnusedLocals.IsTrue() {
		reqUse = uint32(vfRequireUsed)
	}
	var fnThisTID uint32 = invalidIRID
	for _, p := range fn.Parameters() {
		if p.Name() != nil && ast.IsIdentifier(p.Name()) && p.Name().Text() == "this" {
			if p.Type() != nil {
				tt, ok := c.lowerTypeNode(c.file, p.Type(), 0)
				if !ok {
					return false
				}
				fnThisTID = tt
			}
			continue
		}
		isBindingPat := p.Name() != nil && (p.Name().Kind == ast.KindObjectBindingPattern || p.Name().Kind == ast.KindArrayBindingPattern)
		if !ast.IsIdentifier(p.Name()) && !isBindingPat {
			return false
		}
		pd := p.AsParameterDeclaration()
		var pt uint32
		if p.Type() != nil {
			var ok bool
			pt, ok = c.lowerTypeNode(c.file, p.Type(), 0)
			if !ok {
				irTrace(c.file, "param %v type failed", p.Name())
				return false
			}
			if p.Initializer() != nil {
				tmpCtx := &irFuncCtx{c: c, prog: &prog, vars: vars, nextSlot: &nextSlot}
				initT, okI := tmpCtx.lowerExprWithHint(p.Initializer(), pt, 0)
				if !okI || !c.arena.isSubtype(initT, pt, 32) {
					irTrace(c.file, "param %v default failed: okI=%v initT=%d(k=%d) pt=%d(k=%d)", p.Name().Text(), okI, initT, c.arena.kinds[initT], pt, c.arena.kinds[pt])
					c.traceRecDiff(initT, pt, 0)
					return false
				}
				if stripped := c.stripUndefined(pt); stripped != c.tNever {
					pt = stripped
				}
			}
		} else if p.Name().Kind == ast.KindObjectBindingPattern && p.Initializer() != nil && p.Initializer().Kind == ast.KindObjectLiteralExpression && len(p.Initializer().Properties()) == 0 {
			var ok bool
			pt, ok = c.defaultBindingRecord(p.Name())
			if !ok {
				return false
			}
		} else if p.Initializer() != nil {
			tmpCtx := &irFuncCtx{c: c, prog: &prog, vars: vars, nextSlot: &nextSlot}
			var ok bool
			pt, ok = tmpCtx.lowerExpr(p.Initializer(), 0)
			if !ok {
				return false
			}
			if int(pt) < len(c.arena.kinds) && c.arena.kinds[pt] == tkLiteral {
				switch c.arena.masks[pt] {
				case irMaskString:
					pt = c.tString
				case irMaskNumber:
					pt = c.tNumber
				case irMaskBoolean:
					pt = c.tBoolean
				}
			}
		} else {
			return false
		}
		if p.QuestionToken() != nil && p.Initializer() == nil && pd.DotDotDotToken == nil {
			pt = c.addUnion(pt, c.tUndefined)
		}
		if isBindingPat {
			pReqUse := uint32(0)
			if c.program.Options().NoUnusedParameters.IsTrue() {
				pReqUse = uint32(vfRequireUsed)
			}
			tmpCtx := &irFuncCtx{c: c, prog: &prog, vars: vars, nextSlot: &nextSlot, reqUse: pReqUse}
			if !tmpCtx.bindPattern(p.Name(), pt, true, 0) {
				return false
			}
		} else {
			slot := nextSlot
			nextSlot++
			vars[p.Name().Text()] = &irVar{slot: slot, declTID: pt, flowTID: pt, mutable: true}
			pFlags := uint32(vfMutable)
			if c.program.Options().NoUnusedParameters.IsTrue() && !strings.HasPrefix(p.Name().Text(), "_") {
				pFlags |= uint32(vfRequireUsed)
			}
			prog.emit(opDecl, slot, pt, (pt<<8)|pFlags)
		}
	}
	if vars["arguments"] == nil {
		argSlot := nextSlot
		nextSlot++
		argT := c.addRecordKeys([]uint32{c.internKey("length"), keyIndexNumber}, []uint32{c.tNumber, c.tAny}, []uint8{0, 0})
		vars["arguments"] = &irVar{slot: argSlot, declTID: argT, flowTID: argT, mutable: false}
		prog.emit(opDecl, argSlot, argT, (argT<<8)|0)
	}
	prevFuncVars := c.currentFuncVars
	prevLocalAliases := c.localTypeAliases
	c.currentFuncVars = vars
	c.localTypeAliases = nil
	defer func() {
		c.currentFuncVars = prevFuncVars
		c.localTypeAliases = prevLocalAliases
	}()
	retIsDeferredGeneric := false
	if fn.Type() != nil && len(c.typeParamEnv) > 0 {
		retNode := fn.Type()
		if isAsync && retNode.Kind == ast.KindTypeReference && ast.IsIdentifier(retNode.AsTypeReferenceNode().TypeName) &&
			retNode.AsTypeReferenceNode().TypeName.Text() == "Promise" && len(retNode.TypeArguments()) == 1 {
			retNode = retNode.TypeArguments()[0]
		}
		if retNode.Kind == ast.KindTypeReference && ast.IsIdentifier(retNode.AsTypeReferenceNode().TypeName) && len(retNode.TypeArguments()) > 0 {
			hasActiveTP := false
			for _, ta := range retNode.TypeArguments() {
				if c.typeNodeRefsActiveTP(ta, 0) {
					hasActiveTP = true
					break
				}
			}
			if hasActiveTP {
				retName := retNode.AsTypeReferenceNode().TypeName.Text()
				var retDecl *ast.Node
				if d := c.imported[retName]; d != nil {
					retDecl = d
				} else if sym := c.file.Locals[retName]; sym != nil {
					for _, d := range sym.Declarations {
						if d.Kind == ast.KindTypeAliasDeclaration {
							retDecl = d
							break
						}
					}
				}
				if retDecl != nil && retDecl.Kind == ast.KindTypeAliasDeclaration && retDecl.Type() != nil {
					rk := retDecl.Type().Kind
					if rk == ast.KindConditionalType || rk == ast.KindMappedType || rk == ast.KindTypeReference {
						retIsDeferredGeneric = true
					}
				}
			}
		}
	}
	ctx := &irFuncCtx{
		c:                    c,
		prog:                 &prog,
		vars:                 vars,
		nextSlot:             &nextSlot,
		expectedRet:          expectedRet,
		isAsync:              isAsync,
		isGenerator:          isGen,
		expectedYield:        expectedYield,
		reqUse:               reqUse,
		inferRet:             inferRet,
		retIsDeferredGeneric: retIsDeferredGeneric,
		thisTID:              fnThisTID,
	}
	ok, stopped := ctx.lowerBlock(fn.Body().Statements(), 0)
	if !ok || (!inferRet && !stopped && expectedRet != c.tVoid && expectedRet != c.tAny && !c.arena.isSubtype(c.tUndefined, expectedRet, 32)) {
		return false
	}
	okRun := c.runProgram(&prog, nextSlot, 32)
	if !okRun {
		if irTraceEnabled {
			for i := range prog.opKinds {
				k := prog.opKinds[i]
				if k == opDecl {
					initT := prog.opC[i] >> 8
					if !c.arena.isSubtype(initT, prog.opB[i], 32) {
						irTrace(c.file, "stmtProgram op[%d] DECL failed: init=%d(k=%d) not <: decl=%d(k=%d)",
							i, initT, c.arena.kinds[initT], prog.opB[i], c.arena.kinds[prog.opB[i]])
					}
				}
				if k == opCheckSubtype {
					if !c.arena.isSubtype(prog.opA[i], prog.opB[i], 32) || (prog.opA[i] == 0 && prog.opC[i] == 0) {
						a, b := prog.opA[i], prog.opB[i]
						irTrace(c.file, "stmtProgram op[%d] CHECK_SUBTYPE failed: %d (k=%d) not <: %d (k=%d)",
							i, a, c.arena.kinds[a], b, c.arena.kinds[b])
						c.traceRecDiff(a, b, 0)
						if c.arena.kinds[a] == tkUnion {
							ast0, acnt := c.arena.dataA[a], c.arena.dataB[a]
							for ai := uint32(0); ai < acnt; ai++ {
								am := c.arena.elems[ast0+ai]
								if !c.arena.isSubtype(am, b, 32) {
									irTrace(c.file, "  union lhs[%d] %d (k=%d a=%d b=%d) not <: %d", ai, am, c.arena.kinds[am], c.arena.dataA[am], c.arena.dataB[am], b)
									break
								}
							}
						}
						if c.arena.kinds[a] == tkIntersection && c.arena.kinds[b] == tkIntersection {
							bst, bcnt := c.arena.dataA[b], c.arena.dataB[b]
							for bi := uint32(0); bi < bcnt; bi++ {
								bm := c.arena.elems[bst+bi]
								if !c.arena.isSubtype(a, bm, 32) {
									irTrace(c.file, "  inter rhs[%d] %d (k=%d) failed", bi, bm, c.arena.kinds[bm])
									if c.arena.kinds[bm] == tkRecord {
										rst, rcnt := c.arena.dataA[bm], c.arena.dataB[bm]
										for ri := uint32(0); ri < rcnt; ri++ {
											rk := c.arena.propKeys[rst+ri]
											rt := c.arena.propTypes[rst+ri]
											st, _, okS := c.arena.lookupProp(a, rk, 32)
											if !okS || !c.arena.isSubtype(st, rt, 32) {
												irTrace(c.file, "    prop %q: ok=%v st=%d (k=%d a=%d b=%d m=%d) rt=%d (k=%d a=%d b=%d m=%d)",
													c.keyNames[rk], okS,
													st, c.arena.kinds[st], c.arena.dataA[st], c.arena.dataB[st], c.arena.masks[st],
													rt, c.arena.kinds[rt], c.arena.dataA[rt], c.arena.dataB[rt], c.arena.masks[rt])
												if c.arena.kinds[st] == tkFunction && c.arena.kinds[rt] == tkFunction {
													sc, rc := c.arena.dataB[st], c.arena.dataB[rt]
													sret, rret := c.arena.elems[c.arena.dataA[st]+sc], c.arena.elems[c.arena.dataA[rt]+rc]
													irTrace(c.file, "      ret: %d (k=%d) <: %d (k=%d) => %v", sret, c.arena.kinds[sret], rret, c.arena.kinds[rret], c.arena.isSubtype(sret, rret, 32))
													for pi := uint32(0); pi < sc && pi < rc; pi++ {
														sp, rp := c.arena.elems[c.arena.dataA[st]+pi], c.arena.elems[c.arena.dataA[rt]+pi]
														irTrace(c.file, "      param[%d]: %d (k=%d) <: %d (k=%d) => %v", pi, rp, c.arena.kinds[rp], sp, c.arena.kinds[sp], c.arena.isSubtype(rp, sp, 32))
													}
												}
											}
										}
									}
								}
							}
						}
						if c.arena.kinds[a] == tkTuple && c.arena.kinds[b] == tkTuple {
							astA, acnt := c.arena.dataA[a], c.arena.dataB[a]
							bstB, bcnt := c.arena.dataA[b], c.arena.dataB[b]
							for ti := uint32(0); ti < acnt && ti < bcnt; ti++ {
								ea, eb := c.arena.elems[astA+ti], c.arena.elems[bstB+ti]
								if !c.arena.isSubtype(ea, eb, 32) {
									irTrace(c.file, "  tuple[%d] failed: %d (k=%d) not <: %d (k=%d)", ti, ea, c.arena.kinds[ea], eb, c.arena.kinds[eb])
								}
							}
						}
					}
				} else if k == opAssign {
					// find decl type of slot prog.opA[i]
					for j := i - 1; j >= 0; j-- {
						if prog.opKinds[j] == opDecl && prog.opA[j] == prog.opA[i] {
							if !c.arena.isSubtype(prog.opB[i], prog.opB[j], 32) {
								irTrace(c.file, "stmtProgram op[%d] ASSIGN slot=%d failed: %d (k=%d) not <: %d (k=%d)",
									i, prog.opA[i], prog.opB[i], c.arena.kinds[prog.opB[i]], prog.opB[j], c.arena.kinds[prog.opB[j]])
							}
							break
						}
					}
				} else if k == opDecl {
					initT := prog.opC[i] >> 8
					if !c.arena.isSubtype(initT, prog.opB[i], 32) {
						irTrace(c.file, "stmtProgram op[%d] DECL slot=%d failed: %d (k=%d) not <: %d (k=%d)",
							i, prog.opA[i], initT, c.arena.kinds[initT], prog.opB[i], c.arena.kinds[prog.opB[i]])
					}
				}
			}
		}
		irTrace(c.file, "stmtProgram.run returned false")
		return false
	}
	if inferRet && fn.Name() != nil {
		retT := c.tVoid
		if len(ctx.inferredRet) > 0 {
			hasBareRet := false
			var scanBare func(n *ast.Node)
			scanBare = func(n *ast.Node) {
				if n == nil || hasBareRet {
					return
				}
				if n.Kind == ast.KindReturnStatement {
					if n.AsReturnStatement().Expression == nil {
						hasBareRet = true
					}
					return
				}
				if n.Kind == ast.KindFunctionDeclaration || n.Kind == ast.KindFunctionExpression || n.Kind == ast.KindArrowFunction {
					return
				}
				n.ForEachChild(func(ch *ast.Node) bool {
					scanBare(ch)
					return hasBareRet
				})
			}
			scanBare(fn.Body())
			filtered := ctx.inferredRet
			if !hasBareRet && len(ctx.inferredRet) > 1 {
				var nonVoid []uint32
				for _, rt := range ctx.inferredRet {
					if rt != c.tVoid {
						nonVoid = append(nonVoid, rt)
					}
				}
				if len(nonVoid) > 0 {
					filtered = nonVoid
				}
			}
			retT = c.addUnion(filtered...)
		}
		if isAsync {
			retT = c.internNominal("Promise", invalidIRID, c.unwrapAwaited(retT))
		}
		if ft, ok := c.moduleVals[fn.Name().Text()]; ok && int(ft) < len(c.arena.kinds) && c.arena.kinds[ft] == tkFunction {
			st, cnt := c.arena.dataA[ft], c.arena.dataB[ft]
			c.arena.patchElem(st+cnt, retT)
		}
	}
	return true
}

// Only accept complete modules of exported JSX constants. Keep the regular
// diagnostic pipeline for directives, augmentations and mixed programs.
func jsxModuleDiagnostics(ctx context.Context, p *compiler.Program, stats *moduleStats) ([]*ast.Diagnostic, bool) {
	o := p.Options()
	if o.JsxFactory == "" || strings.Contains(o.JsxFactory, ".") || o.GetEmitDeclarations() || o.NoUnusedLocals.IsTrue() || o.VerbatimModuleSyntax.IsTrue() {
		return nil, false
	}
	var roots []*ast.SourceFile
	for _, file := range p.SourceFiles() {
		if p.SkipTypeChecking(file, false) {
			continue
		}
		if file.ScriptKind != core.ScriptKindTSX || !ast.IsExternalModule(file) || len(file.BindDiagnostics()) != 0 ||
			len(file.ModuleAugmentations) != 0 || len(file.DiagnosticDirectives()) != 0 ||
			len(file.CommentDirectives) != 0 || strings.ContainsAny(file.Text(), "@\\") || file.SpanMap() != nil {
			return nil, false
		}
		roots = append(roots, file)
	}
	if len(roots) == 0 {
		return nil, false
	}
	names := standardBindings(p.SourceFiles())
	for _, file := range roots {
		if !verifyJSXConstants(ctx, p, file, names) {
			return nil, false
		}
	}
	stats.Independent = len(roots)
	var ds []*ast.Diagnostic
	for _, file := range p.SourceFiles() {
		ds = append(ds, p.GetIncludeProcessorDiagnostics(file)...)
	}
	return ds, true
}

type jsxScope struct {
	c         *irModuleChecker
	value     func(string) *ast.Symbol
	checker   *checker.Checker
	intrinsic *ast.Node
	element   *checker.Type
	children  bool
	fragment  bool
}

func jsxInterface(sym *ast.Symbol) *ast.Node {
	if sym == nil || len(sym.Declarations) != 1 {
		return nil
	}
	d := sym.Declarations[0]
	if !ast.IsInterfaceDeclaration(d) || d.AsInterfaceDeclaration().HeritageClauses != nil || len(d.TypeParameters()) != 0 {
		return nil
	}
	return d
}

// Use the bound resolution for path aliases and directory imports. Only
// direct value exports from local declaration files are eligible.
func jsxImports(p *compiler.Program, file *ast.SourceFile, check *checker.Checker) (map[string]*ast.Symbol, bool) {
	values := map[string]*ast.Symbol{}
	for _, stmt := range file.Statements.Nodes {
		if !ast.IsImportDeclaration(stmt) {
			continue
		}
		imp := stmt.AsImportDeclaration()
		if imp.Attributes != nil || imp.ImportClause == nil || !ast.IsStringLiteral(imp.ModuleSpecifier) || stmt.Modifiers() != nil {
			return nil, false
		}
		clause := imp.ImportClause.AsImportClause()
		if clause.Name() != nil || clause.IsTypeOnly() || clause.NamedBindings == nil || !ast.IsNamedImports(clause.NamedBindings) {
			return nil, false
		}
		specifier := imp.ModuleSpecifier.Text()
		if strings.HasSuffix(specifier, ".ts") || strings.HasSuffix(specifier, ".tsx") || strings.HasSuffix(specifier, ".mts") || strings.HasSuffix(specifier, ".cts") {
			return nil, false
		}
		mod := p.GetResolvedModuleFromModuleSpecifier(file, imp.ModuleSpecifier)
		if mod == nil || mod.ResolvedFileName == "" || mod.IsExternalLibraryImport || mod.OriginalPath != "" || len(mod.ResolutionDiagnostics) != 0 {
			return nil, false
		}
		target := p.GetSourceFile(mod.ResolvedFileName)
		if target == nil || !target.IsDeclarationFile || !ast.IsExternalModule(target) || target.Symbol == nil || len(target.BindDiagnostics()) != 0 || check.ResolveExternalModuleName(imp.ModuleSpecifier) != target.Symbol {
			return nil, false
		}
		for _, spec := range clause.NamedBindings.AsNamedImports().Elements.Nodes {
			name := spec.Name().Text()
			sym := target.Symbol.Exports[originalName(spec)]
			if spec.AsImportSpecifier().IsTypeOnly || values[name] != nil || name == "eval" || name == "arguments" || scanner.StringToToken(name) != ast.KindUnknown || sym == nil || sym.Flags&(ast.SymbolFlagsFunction|ast.SymbolFlagsClass) == 0 || sym.Flags&ast.SymbolFlagsAlias != 0 {
				return nil, false
			}
			values[name] = sym
		}
	}
	return values, true
}

func closedJSXScope(ns *ast.Symbol) (*jsxScope, *ast.Node) {
	if ns == nil || len(ns.Declarations) != 1 || ns.Flags&ast.SymbolFlagsModule == 0 {
		return nil, nil
	}
	for key := range ns.Exports {
		switch key {
		case "Element", "IntrinsicElements", "ElementChildrenAttribute":
		default:
			return nil, nil
		}
	}
	el := jsxInterface(ns.Exports["Element"])
	if el == nil {
		return nil, nil
	}
	scope := &jsxScope{intrinsic: jsxInterface(ns.Exports["IntrinsicElements"])}
	if sym := ns.Exports["ElementChildrenAttribute"]; sym != nil {
		d := jsxInterface(sym)
		if d == nil || len(d.Members()) != 1 || d.Members()[0].Kind != ast.KindPropertySignature || !ast.IsIdentifier(d.Members()[0].Name()) || d.Members()[0].Name().Text() != "children" {
			return nil, nil
		}
		scope.children = true
	}
	return scope, el
}

// 宣言ファイルのファクトリに直接定義されたJSX名前空間をバインダの情報から検証する。
func (f *irFuncCtx) lowerIntrinsicJSX(e *ast.Node, depth int) (uint32, bool) {
	c := f.c
	o := c.program.Options()
	name := o.JsxFactory
	decl, file := c.imported[name], c.importFile[name]
	if o.Jsx != core.JsxEmitReact || name == "" || f.vars[name] != nil || c.importTypeOnly[name] || decl == nil || !ast.IsFunctionDeclaration(decl) || decl.Name() == nil || file == nil || file.Symbol == nil || !file.IsDeclarationFile || strings.Contains(c.file.Text(), "@jsx") {
		return 0, false
	}
	factory := file.Symbol.Exports[decl.Name().Text()]
	if factory == nil || factory.Flags&ast.SymbolFlagsFunction == 0 {
		return 0, false
	}
	ns := factory.Exports["JSX"]
	if c.jsxAlias != nil {
		return f.lowerAliasedJSX(e, file, c.jsxAlias, depth)
	}
	scope, el := closedJSXScope(ns)
	if el == nil || scope.intrinsic == nil || c.augmented[file] && c.jsxExtra == nil {
		return 0, false
	}
	scope.c = c
	if _, ok := scope.lowerJSX(e, depth); !ok {
		return 0, false
	}
	c.importUsed[name] = true
	return c.lowerInterface(file, el, depth+1)
}

func verifyJSXConstants(ctx context.Context, p *compiler.Program, file *ast.SourceFile, names standardNames) bool {
	check, release := p.GetTypeCheckerForFileExclusive(ctx, file)
	defer release()
	imports, ok := jsxImports(p, file, check)
	if !ok {
		return false
	}
	value := func(name string) *ast.Symbol {
		if imports[name] != nil {
			return imports[name]
		}
		if name == "" || file.Locals[name] != nil {
			return nil
		}
		return check.GetGlobalSymbol(name, ast.SymbolFlagsValue, nil)
	}
	factory := value(p.Options().JsxFactory)
	if factory == nil || factory.Flags&ast.SymbolFlagsFunction == 0 {
		return false
	}
	ns := factory.Exports["JSX"]
	if ns == nil {
		ns = check.GetGlobalSymbol("JSX", ast.SymbolFlagsNamespace, nil)
	}
	scope, el := closedJSXScope(ns)
	if el == nil {
		return false
	}
	scope.value = value
	scope.checker = check
	scope.element = check.GetDeclaredTypeOfSymbol(ns.Exports["Element"])
	scope.fragment = value(p.Options().JsxFragmentFactory) != nil
	c := newIRModuleChecker(p, file, nil, names)
	defer c.releaseArena()
	scope.c = c
	for _, stmt := range file.Statements.Nodes {
		if ast.IsImportDeclaration(stmt) {
			continue
		}
		if !ast.IsVariableStatement(stmt) || len(stmt.ModifierNodes()) != 1 || !hasModifier(stmt, ast.KindExportKeyword) {
			return false
		}
		list := stmt.AsVariableStatement().DeclarationList
		if list.Flags&ast.NodeFlagsBlockScoped != ast.NodeFlagsConst || list.AsVariableDeclarationList().Declarations.HasTrailingComma() {
			return false
		}
		for _, d := range list.AsVariableDeclarationList().Declarations.Nodes {
			if !ast.IsIdentifier(d.Name()) || d.Type() != nil || d.AsVariableDeclaration().ExclamationToken != nil || d.Initializer() == nil {
				return false
			}
			name := d.Name().Text()
			if imports[name] != nil || scanner.StringToToken(name) != ast.KindUnknown || name == "eval" || name == "arguments" {
				return false
			}
			if _, ok := scope.lowerJSX(d.Initializer(), 0); !ok {
				return false
			}
		}
	}
	return true
}

func (c *irModuleChecker) onlyJSXAugmentations(target *ast.SourceFile) bool {
	for _, sf := range c.program.GetSourceFiles() {
		for _, s := range sf.Statements.Nodes {
			if s.Kind != ast.KindModuleDeclaration || !ast.IsStringLiteral(s.Name()) || c.importTarget(sf, s.Name(), nil) != target {
				continue
			}
			b := s.AsModuleDeclaration().Body
			if b == nil || b.Kind != ast.KindModuleBlock || sf.IsDeclarationFile {
				return false
			}
			for _, n := range b.Statements() {
				if jsxAugmentation(n) == nil || n.Name().Text() != c.program.Options().JsxFactory {
					return false
				}
			}
		}
	}
	return true
}

func (c *irModuleChecker) jsxAliasMember(file *ast.SourceFile, alias *ast.Node, key string) (*ast.Node, *ast.SourceFile) {
	ref := alias.AsImportEqualsDeclaration().ModuleReference
	if !ast.IsIdentifier(ref) {
		return nil, nil
	}
	return c.resolveLocalNamespaceMember(file, ref.Text(), key)
}
