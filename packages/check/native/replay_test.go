package main

import (
	"os"
	"path/filepath"
	"sync"
	"testing"

	"github.com/microsoft/typescript-go/internal/vfs"
	"github.com/microsoft/typescript-go/internal/vfs/osvfs"
)

type replayTestFS struct {
	vfs.FS
	changed bool
}

func (f replayTestFS) ReadFile(string) (string, bool) {
	if f.changed {
		return "new", true
	}
	return "old", true
}
func (f replayTestFS) FileExists(string) bool      { return f.changed }
func (f replayTestFS) DirectoryExists(string) bool { return f.changed }
func (f replayTestFS) GetAccessibleEntries(string) vfs.Entries {
	links := map[string]struct{}{}
	if f.changed {
		links["app.ts"] = struct{}{}
	}
	return vfs.Entries{Files: []string{"app.ts"}, Symlinks: links}
}
func (f replayTestFS) Realpath(string) string {
	if f.changed {
		return "/new"
	}
	return "/old"
}

func TestReplayMatrix(t *testing.T) {
	// PICT pairwise rows, including seeded unchanged and negative probes.
	for _, tc := range []struct {
		probe   string
		changed bool
		status  int
	}{
		{"read", false, 0},
		{"read", true, 1},
		{"exists", true, 0},
		{"entries", false, 1},
		{"entries", true, 0},
		{"read", true, 2},
		{"entries", false, 2},
		{"realpath", true, 0},
		{"directory", true, 1},
		{"exists", false, 1},
		{"realpath", false, 2},
		{"directory", false, 0},
		{"directory", true, 2},
		{"realpath", false, 1},
		{"exists", true, 2},
	} {
		t.Run(tc.probe, func(t *testing.T) {
			dir := t.TempDir()
			runs := 0
			run := func(fs vfs.FS) ([]byte, int) {
				runs++
				switch tc.probe {
				case "read":
					fs.ReadFile("a")
				case "exists":
					fs.FileExists("a")
				case "directory":
					fs.DirectoryExists("a")
				case "entries":
					fs.GetAccessibleEntries("a")
				case "realpath":
					fs.Realpath("a")
				}
				return []byte{byte(runs)}, tc.status
			}
			fs := replayTestFS{FS: osvfs.FS()}
			cached(fs, dir, "key", run)
			fs.changed = tc.changed
			data, code := cached(fs, dir, "key", run)
			want := 1
			if tc.changed || tc.status > 1 {
				want = 2
			}
			if runs != want || len(data) != 1 || int(data[0]) != want || code != tc.status {
				t.Fatalf("runs %d want %d, data %v, status %d", runs, want, data, code)
			}
		})
	}
}

func TestCacheContentAndIntegrity(t *testing.T) {
	dir := t.TempDir()
	src := filepath.Join(t.TempDir(), "x.ts")
	calls := 0
	run := func(fs vfs.FS) ([]byte, int) {
		calls++
		if s, ok := fs.ReadFile(src); ok {
			return []byte(s), 0
		}
		return []byte("missing"), 1
	}
	query := func(key, want string, count int) {
		t.Helper()
		data, _ := cached(osvfs.FS(), dir, key, run)
		if string(data) != want || calls != count {
			t.Fatalf("result %q calls %d, want %q and %d", data, calls, want, count)
		}
	}
	write := func(path, text string) {
		if err := os.WriteFile(path, []byte(text), 0600); err != nil {
			t.Fatal(err)
		}
	}
	query("a", "missing", 1)
	query("a", "missing", 1)
	write(src, "")
	query("a", "", 2)
	write(src, "abc")
	query("a", "abc", 3)
	write(src, "def")
	query("a", "def", 4)
	query("a", "def", 4)
	files, err := os.ReadDir(dir)
	if err != nil || len(files) != 1 {
		t.Fatalf("snapshot %v %v", files, err)
	}
	path := filepath.Join(dir, files[0].Name())
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	data[len(data)-1] ^= 1
	write(path, string(data))
	query("a", "def", 5)
	write(path, "")
	query("a", "def", 6)
	query("b", "def", 7)
	for _, root := range []string{"", src} {
		cached(osvfs.FS(), root, "b", run)
		cached(osvfs.FS(), root, "b", run)
	}
	if calls != 11 {
		t.Fatalf("disabled and invalid cache directories should always miss, calls=%d", calls)
	}
}

func TestCacheConcurrent(t *testing.T) {
	dir := t.TempDir()
	run := func(fs vfs.FS) ([]byte, int) {
		var group sync.WaitGroup
		for i := range 128 {
			group.Go(func() { fs.FileExists(string(rune('A' + i))); fs.ReadFile("input.ts") })
		}
		group.Wait()
		return []byte("done"), 1
	}
	var group sync.WaitGroup
	for range 4 {
		group.Go(func() { cached(replayTestFS{FS: osvfs.FS()}, dir, "p", run) })
	}
	group.Wait()
	hit, code := cached(replayTestFS{FS: osvfs.FS()}, dir, "p", func(vfs.FS) ([]byte, int) { t.Fatal("unexpected miss"); return nil, 2 })
	if string(hit) != "done" || code != 1 {
		t.Fatalf("invalid hit %q/%d", hit, code)
	}
	_, code = cached(replayTestFS{FS: osvfs.FS(), changed: true}, dir, "p", func(vfs.FS) ([]byte, int) { return nil, 2 })
	if code != 2 {
		t.Fatal("parallel validation missed a changed dependency")
	}
}

type changingFS struct {
	vfs.FS
	reads int
}

func (f *changingFS) ReadFile(string) (string, bool) {
	f.reads++
	return string(rune(f.reads)), true
}

func TestReplayVeto(t *testing.T) {
	for name, action := range map[string]func(vfs.FS){
		"stat":         func(fs vfs.FS) { fs.Stat("/") },
		"inconsistent": func(fs vfs.FS) { fs.ReadFile("a"); fs.ReadFile("a") },
		"remove":       func(fs vfs.FS) { fs.Remove(filepath.Join(t.TempDir(), "absent")) },
	} {
		t.Run(name, func(t *testing.T) {
			dir := t.TempDir()
			runs := 0
			for range 2 {
				cached(&changingFS{FS: osvfs.FS()}, dir, "key", func(fs vfs.FS) ([]byte, int) {
					runs++
					action(fs)
					return nil, 0
				})
			}
			if runs != 2 {
				t.Fatal("unexpected hit after an uncacheable operation")
			}
		})
	}
}
