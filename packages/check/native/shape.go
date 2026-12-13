package main

// Primitive bit positions match verification/lean/Shape.lean. A nil type
// declines a derivation, including an empty intersection or unreachable arm.
type shapeType struct {
	mask     uint8
	variable bool
	bound    uint8
	fields   map[string]*shapeType
	elem     *shapeType
	tuple    []*shapeType
	keys     map[string]bool
}

var shapeMasks = [8]*shapeType{nil, {mask: 1}, {mask: 2}, {mask: 3}, {mask: 4}, {mask: 5}, {mask: 6}, {mask: 7}}

func primitiveType(name string) *shapeType {
	switch name {
	case "number":
		return shapeMasks[1]
	case "string":
		return shapeMasks[2]
	case "boolean":
		return shapeMasks[4]
	}
	return nil
}

type shapeScope struct {
	values, aliases, locals, params map[string]*shapeType
	funcs                           map[string]shapeSignature
	generic                         map[string]shapeTemplate
	exports                         map[string]bool
	budget                          int
}

func newShapeScope() *shapeScope {
	return &shapeScope{values: map[string]*shapeType{}, funcs: map[string]shapeSignature{}, aliases: map[string]*shapeType{}, generic: map[string]shapeTemplate{}, exports: map[string]bool{}, budget: 32768}
}

func internKeyID(keys map[string]uint32, name string) uint32 {
	if id, ok := keys[name]; ok {
		return id
	}
	id := uint32(len(keys) + 1)
	keys[name] = id
	return id
}

func lowerShapeType(a *typeArena, keys map[string]uint32, vars map[*shapeType]uint32, t *shapeType, limit *int) (uint32, bool) {
	*limit--
	if *limit < 0 || t == nil {
		return 0, false
	}
	if t.variable {
		if id, ok := vars[t]; ok {
			return id, true
		}
		var boundID uint32 = invalidIRID
		if t.bound != 0 {
			boundID = a.addNode(tkPrim, 0, uint64(t.bound), 0, 0)
		}
		id := a.addNode(tkTypeParam, 0, 0, uint32(len(vars)+1), boundID)
		vars[t] = id
		return id, true
	}
	if t.keys != nil {
		if len(t.keys) == 0 {
			return a.addNode(tkNever, 0, 0, 0, 0), true
		}
		*limit -= len(t.keys)
		if *limit < 0 {
			return 0, false
		}
		members := make([]uint32, 0, len(t.keys))
		for name := range t.keys {
			kid := internKeyID(keys, name)
			members = append(members, a.addNode(tkLiteral, 0, 2, kid, 0))
		}
		start := uint32(len(a.elems))
		a.elems = append(a.elems, members...)
		return a.addNode(tkUnion, 0, 0, start, uint32(len(members))), true
	}
	if t.tuple != nil {
		members := make([]uint32, len(t.tuple))
		for i, el := range t.tuple {
			id, ok := lowerShapeType(a, keys, vars, el, limit)
			if !ok {
				return 0, false
			}
			members[i] = id
		}
		start := uint32(len(a.elems))
		a.elems = append(a.elems, members...)
		return a.addNode(tkTuple, 0, 0, start, uint32(len(members))), true
	}
	if t.mask != 0 {
		return a.addNode(tkPrim, 0, uint64(t.mask), 0, 0), true
	}
	if t.elem != nil {
		el, ok := lowerShapeType(a, keys, vars, t.elem, limit)
		if !ok {
			return 0, false
		}
		return a.addNode(tkArray, 0, 0, el, 0), true
	}
	if t.fields != nil {
		pKeys := make([]uint32, 0, len(t.fields))
		pTypes := make([]uint32, 0, len(t.fields))
		pFlags := make([]uint8, 0, len(t.fields))
		for name, ft := range t.fields {
			fid, ok := lowerShapeType(a, keys, vars, ft, limit)
			if !ok {
				return 0, false
			}
			pKeys = append(pKeys, internKeyID(keys, name))
			pTypes = append(pTypes, fid)
			pFlags = append(pFlags, 0)
		}
		start := uint32(len(a.propKeys))
		a.propKeys = append(a.propKeys, pKeys...)
		a.propTypes = append(a.propTypes, pTypes...)
		a.propFlags = append(a.propFlags, pFlags...)
		return a.addNode(tkRecord, 0, 0, start, uint32(len(pKeys))), true
	}
	return 0, false
}

// Bound work on repeated structural comparisons of shared subtrees.
// Delegates structural subtyping to the verified F*/Pulse/PAL PulsecTypeIR core.
func (s *shapeScope) fits(x, y *shapeType) bool {
	s.budget--
	if s.budget < 0 || x == nil || y == nil {
		return false
	}
	if x == y {
		return true
	}
	if (x.tuple != nil) != (y.tuple != nil) {
		return false
	}
	if x.fields != nil && (y.fields == nil || len(x.fields) != len(y.fields)) {
		return false
	}
	if x.keys != nil {
		s.budget -= len(x.keys)
		if s.budget < 0 {
			return false
		}
	}
	var arena typeArena
	keys := map[string]uint32{}
	vars := map[*shapeType]uint32{}
	limit := 1024
	sx, ok := lowerShapeType(&arena, keys, vars, x, &limit)
	if !ok {
		return false
	}
	sy, ok := lowerShapeType(&arena, keys, vars, y, &limit)
	if !ok {
		return false
	}
	return arena.isSubtype(sx, sy, 64)
}

func (s *shapeScope) resolve(n *shapeNode) *shapeType {
	s.budget--
	if s.budget < 0 {
		return nil
	}
	k := n.kids
	switch n.tag {
	case "name":
		if t := primitiveType(n.text); t != nil {
			return t
		}
		if v := s.params[n.text]; v != nil {
			return v
		}
		return s.aliases[n.text]
	case "apply":
		t, ok := s.generic[n.text]
		if !ok || s.params[n.text] != nil || len(k) != len(t.vars) {
			return nil
		}
		b := substitutions{}
		for i, v := range t.vars {
			b[v] = s.resolve(k[i])
		}
		return s.instantiate(t, b)
	case "tuple":
		elems := make([]*shapeType, len(k))
		for i, x := range k {
			elems[i] = s.resolve(x)
			if elems[i] == nil {
				return nil
			}
		}
		return &shapeType{tuple: elems}
	case "key":
		return &shapeType{keys: map[string]bool{n.text: true}}
	case "keyof":
		// A standalone typeof query can observe a literal lost to widening.
		if k[0].tag == "query" && s.locals == nil {
			return s.keySet(s.values[k[0].text])
		}
		return s.keySet(s.resolve(k[0]))
	case "mapped":
		return s.mapped(n)
	case "lookup":
		base := s.resolve(k[0])
		if base == nil {
			return nil
		}
		if k[1].tag == "position" {
			return base.at(k[1].text)
		}
		return s.lookup(base, s.resolve(k[1]))
	case "arrayType":
		if e := s.resolve(k[0]); e != nil {
			return &shapeType{elem: e}
		}
	case "objectType", "object":
		if len(k) == 0 {
			return nil
		}
		fields := make(map[string]*shapeType, len(k))
		for _, f := range k {
			t := s.resolve(f.kids[0])
			if t == nil {
				return nil
			}
			fields[f.text] = t
		}
		return &shapeType{fields: fields}
	case "union", "intersection":
		a, b := s.resolve(k[0]), s.resolve(k[1])
		if a == nil || b == nil {
			return nil
		}
		if n.tag == "union" && a.keys != nil && b.keys != nil {
			s.budget -= len(a.keys) + len(b.keys)
			if s.budget < 0 {
				return nil
			}
			keys := make(map[string]bool, len(a.keys)+len(b.keys))
			for key := range a.keys {
				keys[key] = true
			}
			for key := range b.keys {
				keys[key] = true
			}
			return &shapeType{keys: keys}
		}
		if a.mask != 0 && b.mask != 0 {
			if n.tag == "union" {
				return shapeMasks[verifiedJoin(uint64(a.mask), uint64(b.mask))]
			}
			return shapeMasks[verifiedIntersect(uint64(a.mask), uint64(b.mask))]
		}
		if n.tag == "intersection" && a.fields != nil && b.fields != nil {
			s.budget -= len(a.fields) + len(b.fields)
			if s.budget < 0 {
				return nil
			}
			fields := make(map[string]*shapeType, len(a.fields)+len(b.fields))
			for key, t := range a.fields {
				fields[key] = t
			}
			for key, t := range b.fields {
				if fields[key] != nil {
					return nil
				}
				fields[key] = t
			}
			return &shapeType{fields: fields}
		}
	case "literal":
		return primitiveType(n.text)
	case "ref":
		if v := s.locals[n.text]; v != nil {
			return v
		}
		return s.values[n.text]
	case "array":
		if len(k) == 0 {
			return nil
		}
		first := s.resolve(k[0])
		if first == nil || len(k) > 1 && first.mask == 0 {
			return nil
		}
		for _, v := range k[1:] {
			if s.resolve(v) != first {
				return nil
			}
		}
		return &shapeType{elem: first}
	case "get":
		if base := s.resolve(k[0]); base != nil {
			return base.fields[n.text]
		}
	case "access":
		return s.lookup(s.resolve(k[0]), s.resolve(shapeTree("ref", n.text)))
	case "index":
		if base := s.resolve(k[0]); base != nil {
			return base.at(n.raw)
		}
	case "guard":
		old := s.locals[n.text]
		if old == nil || old.mask == 0 {
			return nil
		}

		test := primitiveType(k[0].text).mask
		yes := shapeMasks[verifiedIntersect(uint64(old.mask), uint64(test))]
		no := shapeMasks[verifiedExclude(uint64(old.mask), uint64(test))]
		if yes == nil || no == nil {
			return nil
		}
		s.locals[n.text] = yes
		a := s.resolve(k[1])
		s.locals[n.text] = no
		b := s.resolve(k[2])
		s.locals[n.text] = old
		if a != nil && b != nil && a.mask != 0 && b.mask != 0 {
			return shapeMasks[verifiedJoin(uint64(a.mask), uint64(b.mask))]
		}
	case "call":
		fn, ok := s.funcs[n.text]
		if !ok || s.locals[n.text] != nil {
			return nil
		}
		if len(fn.overloads) > 0 {
			return s.overloadedCall(fn.overloads, k)
		}
		if k[0].tag == "typeArgs" {
			return s.explicitCall(fn, k[0].kids, k[1:])
		}
		if len(k) != len(fn.inputs) {
			return nil
		}
		if fn.op == "pick" {
			key := s.resolve(k[1])
			if k[1].tag == "literal" && k[1].text == "string" {
				key = &shapeType{keys: map[string]bool{k[1].raw: true}}
			}
			return s.project("pick", s.resolve(k[0]), key)
		}
		if len(fn.vars) == 0 {
			for i, input := range fn.inputs {
				if !s.accepts(k[i], input) {
					return nil
				}
			}
			return fn.result
		}
		b := substitutions{}
		for i, input := range fn.inputs {
			if !s.match(input, s.resolve(k[i]), b) {
				return nil
			}
		}
		return s.instantiate(fn.shapeTemplate, b)
	}
	return nil
}

func checkShapes(text string) bool {
	return newShapeScope().check(text, false)
}

func (s *shapeScope) check(text string, allowTypes bool) bool {
	nodes, ok := parseShapes(text)
	if !ok {
		return false
	}
	closed := false
	allPublic := true
	var pending []*shapeNode
	for _, n := range nodes {
		if len(pending) > 0 && (n.text != pending[0].text || n.tag != "overload" && n.tag != "func") {
			return false
		}
		if n.tag == "overload" {
			pending = append(pending, n)
			continue
		}
		if _, dup := s.exports[n.text]; dup {
			return false
		}
		allPublic = allPublic && n.exported
		s.exports[n.text] = n.exported
		k := n.kids
		switch n.tag {
		case "alias":
			if len(k) == 1 {
				t := s.resolve(k[0])
				if t == nil {
					return false
				}
				s.aliases[n.text] = t
			} else {
				t, valid := s.template(n.text, k[0], k[1])
				if !valid {
					return false
				}
				s.generic[n.text] = t
			}
		case "func", "arrow":
			if !s.function(n) || len(pending) > 0 && !s.attachOverloads(n, pending) {
				return false
			}
			pending = nil
			closed = true
		case "const":
			var actual *shapeType
			if k[0] != nil {
				actual = s.resolve(k[0])
				if !s.accepts(k[1], actual) {
					return false
				}
			} else {
				actual = s.resolve(k[1])
			}
			if actual == nil {
				return false
			}
			s.values[n.text] = actual
			closed = true
		default:
			return false
		}
	}
	return len(pending) == 0 && (closed || allowTypes && allPublic)
}
