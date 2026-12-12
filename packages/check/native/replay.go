package main

import (
	"bytes"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"os"
	"path/filepath"
	"runtime"
	"sync"
	"sync/atomic"
	"time"

	"github.com/microsoft/typescript-go/internal/vfs"
)

type probeKind byte

const (
	readProbe probeKind = iota
	fileProbe
	dirProbe
	listingProbe
	realpathProbe
)

type probe struct {
	kind probeKind
	path string
}
type fingerprint = [sha256.Size]byte

// Record the actual return values observed during compilation, including misses.
// Inconsistent observations veto the snapshot instead of picking a winner.
type snapshotFS struct {
	modulePath string
	moduleKey  fingerprint
	vfs.FS
	invalid atomic.Bool
	mu      sync.Mutex
	seen    map[probe]fingerprint
}

func (s *snapshotFS) record(kind probeKind, path string, value fingerprint) {
	key := probe{kind, path}
	s.mu.Lock()
	if prev, ok := s.seen[key]; ok && prev != value {
		s.invalid.Store(true)
	}
	s.seen[key] = value
	s.mu.Unlock()
}

func boolHash(ok bool) fingerprint {
	if ok {
		return fingerprint{1}
	}
	return fingerprint{}
}

func contentHash(content string, ok bool) fingerprint {
	if !ok {
		return fingerprint{}
	}
	return sha256.Sum256([]byte(content))
}

func listingHash(entries vfs.Entries) fingerprint {
	// Length-prefix raw names so invalid UTF-8 and separator characters stay distinct.
	var data []byte
	if entries.Symlinks != nil {
		data = append(data, 1)
	} else {
		data = append(data, 0)
	}
	for _, names := range [][]string{entries.Files, entries.Directories} {
		data = binary.AppendUvarint(data, uint64(len(names)))
		for _, name := range names {
			_, link := entries.Symlinks[name]
			field := uint64(len(name)) << 1
			if link {
				field++
			}
			data = binary.AppendUvarint(data, field)
			data = append(data, name...)
		}
	}
	return sha256.Sum256(data)
}

func (s *snapshotFS) ReadFile(path string) (string, bool) {
	text, ok := s.FS.ReadFile(path)
	s.record(readProbe, path, contentHash(text, ok))
	return text, ok
}
func (s *snapshotFS) FileExists(path string) bool {
	ok := s.FS.FileExists(path)
	s.record(fileProbe, path, boolHash(ok))
	return ok
}
func (s *snapshotFS) DirectoryExists(path string) bool {
	ok := s.FS.DirectoryExists(path)
	s.record(dirProbe, path, boolHash(ok))
	return ok
}
func (s *snapshotFS) GetAccessibleEntries(path string) vfs.Entries {
	listing := s.FS.GetAccessibleEntries(path)
	s.record(listingProbe, path, listingHash(listing))
	return listing
}
func (s *snapshotFS) Realpath(path string) string {
	real := s.FS.Realpath(path)
	s.record(realpathProbe, path, contentHash(real, true))
	return real
}

// Side effects and opaque observations cannot be replayed.
func (s *snapshotFS) Stat(path string) vfs.FileInfo { s.invalid.Store(true); return s.FS.Stat(path) }
func (s *snapshotFS) WalkDir(path string, fn vfs.WalkDirFunc) error {
	s.invalid.Store(true)
	return s.FS.WalkDir(path, fn)
}
func (s *snapshotFS) WriteFile(path string, data string) error {
	s.invalid.Store(true)
	return s.FS.WriteFile(path, data)
}
func (s *snapshotFS) AppendFile(path string, data string) error {
	s.invalid.Store(true)
	return s.FS.AppendFile(path, data)
}
func (s *snapshotFS) Remove(path string) error { s.invalid.Store(true); return s.FS.Remove(path) }
func (s *snapshotFS) Chtimes(path string, a, m time.Time) error {
	s.invalid.Store(true)
	return s.FS.Chtimes(path, a, m)
}

type observation struct {
	probe
	expected fingerprint
}

func (o observation) matches(fs vfs.FS) bool {
	switch o.kind {
	case readProbe:
		return contentHash(fs.ReadFile(o.path)) == o.expected
	case fileProbe:
		return boolHash(fs.FileExists(o.path)) == o.expected
	case dirProbe:
		return boolHash(fs.DirectoryExists(o.path)) == o.expected
	case listingProbe:
		return listingHash(fs.GetAccessibleEntries(o.path)) == o.expected
	case realpathProbe:
		return contentHash(fs.Realpath(o.path), true) == o.expected
	}
	return false
}

func replayValid(fs vfs.FS, trace []observation) bool {
	workers := min(16, runtime.GOMAXPROCS(0)*2, (len(trace)+7)/8)
	if workers < 2 {
		for _, o := range trace {
			if !o.matches(fs) {
				return false
			}
		}
		return true
	}
	var wg sync.WaitGroup
	var failed atomic.Bool
	for start := range workers {
		wg.Go(func() {
			for i := start; i < len(trace) && !failed.Load(); i += workers {
				if !trace[i].matches(fs) {
					failed.Store(true)
					return
				}
			}
		})
	}
	wg.Wait()
	return !failed.Load()
}

// Snapshot format: keyed file identity, status, output length and output,
// then repeated kind, path length, path, fingerprint, followed by SHA-256.
func readSnapshot(fs vfs.FS, path string, key fingerprint) ([]byte, int, bool) {
	data, err := os.ReadFile(path)
	if err != nil || len(data) < 2*sha256.Size+2 {
		return nil, 0, false
	}
	payload := data[:len(data)-sha256.Size]
	if !bytes.Equal(payload[:sha256.Size], key[:]) || sha256.Sum256(payload) != fingerprint(data[len(payload):]) {
		return nil, 0, false
	}
	code := int(payload[sha256.Size])
	data = payload[sha256.Size+1:]
	n, k := binary.Uvarint(data)
	if code > 1 || k <= 0 || n > uint64(len(data)-k) {
		return nil, 0, false
	}
	output := data[k : k+int(n) : k+int(n)]
	data = data[k+int(n):]
	trace := make([]observation, 0, len(data)/80)
	for len(data) > 0 {
		kind := probeKind(data[0])
		data = data[1:]
		n, k = binary.Uvarint(data)
		if k <= 0 || len(data)-k < sha256.Size || n > uint64(len(data)-k-sha256.Size) {
			return nil, 0, false
		}
		name := string(data[k : k+int(n)])
		data = data[k+int(n):]
		trace = append(trace, observation{probe{kind, name}, fingerprint(data[:sha256.Size])})
		data = data[sha256.Size:]
	}
	return output, code, replayValid(fs, trace)
}

func storeSnapshot(path string, key fingerprint, result []byte, code int, trace map[probe]fingerprint) {
	data := make([]byte, 0, 80+len(result)+len(trace)*96)
	data = append(data, key[:]...)
	data = append(data, byte(code))
	data = binary.AppendUvarint(data, uint64(len(result)))
	data = append(data, result...)
	for p, value := range trace {
		data = append(data, byte(p.kind))
		data = binary.AppendUvarint(data, uint64(len(p.path)))
		data = append(data, p.path...)
		data = append(data, value[:]...)
	}
	checksum := sha256.Sum256(data)
	data = append(data, checksum[:]...)
	file, err := os.CreateTemp(filepath.Dir(path), ".pulsec-tmp-")
	if err != nil {
		return
	}
	defer os.Remove(file.Name())
	_, err = file.Write(data)
	if closeErr := file.Close(); err == nil && closeErr == nil {
		_ = os.Rename(file.Name(), path)
	}
}

func cached(fs vfs.FS, dir, key string, run func(vfs.FS) ([]byte, int)) ([]byte, int) {
	if dir == "" || os.MkdirAll(dir, 0700) != nil {
		return run(fs)
	}
	prefix := "pulsec-native-1/i/"
	if fs.UseCaseSensitiveFileNames() {
		prefix = "pulsec-native-1/s/"
	}
	id := sha256.Sum256([]byte(prefix + key))
	path := filepath.Join(dir, hex.EncodeToString(id[:])+".snapshot")
	if data, code, ok := readSnapshot(fs, path, id); ok {
		return data, code
	}
	tracked := &snapshotFS{modulePath: path + ".modules", moduleKey: sha256.Sum256(id[:]), FS: fs, seen: make(map[probe]fingerprint)}
	result, code := run(tracked)
	if (code == 0 || code == 1) && !tracked.invalid.Load() {
		storeSnapshot(path, id, result, code, tracked.seen)
	}
	return result, code
}
