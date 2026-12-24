package verifiedimport

import (
	"context"
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"

	"evd/internal/infrastructure/transmission"
)

const (
	first  = "Сериал/S01E01.mkv"
	second = "Сериал/S01E02.mkv"
	third  = "Сериал/S01E03.mkv"
)

type fakeTransmission struct {
	torrents  []transmission.ImportTorrent
	detached  int
	detachErr error
}

func (f *fakeTransmission) ImportTorrents() ([]transmission.ImportTorrent, error) {
	return f.torrents, nil
}

func (f *fakeTransmission) DetachImport(got transmission.ImportTorrent) error {
	if f.detachErr != nil {
		return f.detachErr
	}
	if len(f.torrents) == 0 || !reflect.DeepEqual(got, f.torrents[0]) {
		return errors.New("unexpected torrent")
	}
	f.detached++
	f.torrents = f.torrents[1:]
	return nil
}

type fixture struct {
	t              *testing.T
	root, settings string
	service        *Service
	client         fakeTransmission
	prepared       []string
	afterWrite     func(context.Context, string) error
}

func newFixture(t *testing.T) *fixture {
	t.Helper()
	f := &fixture{t: t, root: t.TempDir(), settings: t.TempDir()}
	f.restart()
	return f
}

func (f *fixture) restart() {
	f.t.Helper()
	if f.service != nil {
		f.service.cancel()
	}
	s, err := New(f.root, f.settings, &f.client, func(ctx context.Context, input, output string) error {
		path, err := filepath.Rel(f.root, input)
		if err != nil {
			return err
		}
		f.prepared = append(f.prepared, path)
		if err := os.WriteFile(output, []byte("verified:"+path), 0600); err != nil {
			return err
		}
		if f.afterWrite != nil {
			return f.afterWrite(ctx, path)
		}
		return nil
	})
	if err != nil {
		f.t.Fatal(err)
	}
	s.space = func(string) (int64, error) { return 50 << 30, nil }
	f.service, f.root = s, s.root
}

func (f *fixture) enable() {
	f.t.Helper()
	if err := f.service.SetEnabled(true); err != nil {
		f.t.Fatal(err)
	}
}

func (f *fixture) add(paths ...string) {
	f.t.Helper()
	torrent := transmission.ImportTorrent{Hash: strings.Repeat("a", 40), Added: f.service.cfg.Since + 1, Complete: true}
	for _, path := range paths {
		full := filepath.Join(f.root, path)
		if err := os.MkdirAll(filepath.Dir(full), 0700); err != nil {
			f.t.Fatal(err)
		}
		if err := os.WriteFile(full, []byte(path), 0600); err != nil {
			f.t.Fatal(err)
		}
		torrent.Files = append(torrent.Files, transmission.ImportFile{Path: path, Size: int64(len(path)), Wanted: true})
	}
	f.client.torrents = append(f.client.torrents, torrent)
}

func (f *fixture) scan() {
	f.t.Helper()
	f.service.scan(f.service.active, map[string]time.Time{})
	if err := filepath.WalkDir(f.root, func(path string, d fs.DirEntry, err error) error {
		if err == nil && strings.HasSuffix(d.Name(), ".part") {
			f.t.Errorf("left staging file %q", path)
		}
		return err
	}); err != nil {
		f.t.Fatal(err)
	}
}

func (f *fixture) check(path, want string) {
	f.t.Helper()
	got, err := os.ReadFile(filepath.Join(f.root, path))
	if want == "" {
		if !errors.Is(err, os.ErrNotExist) {
			f.t.Fatalf("unexpected file %s: %q, err=%v", path, got, err)
		}
	} else if err != nil || string(got) != want {
		f.t.Fatalf("%s = %q, %v, want %q", path, got, err, want)
	}
}

func (f *fixture) retained(path string) {
	f.t.Helper()
	f.check(path, path)
	f.check(outputName(path), "")
}

func (f *fixture) imported(path string) {
	f.t.Helper()
	f.check(path, "")
	f.check(outputName(path), "verified:"+path)
}

func (f *fixture) series(paths ...string) {
	f.t.Helper()
	got := f.service.Series()
	if len(got) != 1 || !reflect.DeepEqual(got[0].Paths, paths) {
		f.t.Fatalf("series = %+v, want %v", got, paths)
	}
}

func TestImportTwoEpisodesOnce(t *testing.T) {
	f := newFixture(t)
	f.enable()
	f.add(first, "Сериал/credits.txt", second)
	f.scan()
	f.imported(first)
	f.imported(second)
	f.check("Сериал/credits.txt", "Сериал/credits.txt")
	f.series(outputName(first), outputName(second))
	f.restart()
	f.scan()
	f.series(outputName(first), outputName(second))
	if !f.service.Status().Enabled || f.client.detached != 1 || f.service.cfg.Pending != nil || !reflect.DeepEqual(f.prepared, []string{first, second}) {
		t.Fatalf("unexpected repeats after restart: detached=%d prepared=%v", f.client.detached, f.prepared)
	}
}

func TestImportGuardsBeforePreparation(t *testing.T) {
	for _, tc := range []string{"disabled", "partial-season", "incomplete", "old-torrent", "preexisting-library", "conflict", "size-mismatch", "low-space"} {
		t.Run(tc, func(t *testing.T) {
			f := newFixture(t)
			if tc != "disabled" && tc != "preexisting-library" {
				f.enable()
			}
			f.add(first, second)
			torrent := &f.client.torrents[0]
			switch tc {
			case "disabled":
				if f.service.Status().Enabled {
					t.Fatal("import enabled by default")
				}
			case "partial-season":
				torrent.Files[1].Wanted = false
			case "incomplete":
				torrent.Complete = false
			case "old-torrent":
				torrent.Added = f.service.cfg.Since
			case "preexisting-library":
				f.enable()
				torrent.Added = f.service.cfg.Since + 1
				f.restart()
			case "conflict":
				if err := os.WriteFile(filepath.Join(f.root, outputName(second)), []byte("existing"), 0600); err != nil {
					t.Fatal(err)
				}
			case "size-mismatch":
				torrent.Files[1].Size++
			case "low-space":
				f.service.space = func(string) (int64, error) { return reserve + 1, nil }
			}
			f.scan()
			if len(f.prepared) != 0 || f.client.detached != 0 || len(f.service.Series()) != 0 {
				t.Fatalf("unsafe import: prepared=%v detached=%d", f.prepared, f.client.detached)
			}
			f.retained(first)
			if tc == "conflict" {
				f.check(second, second)
				f.check(outputName(second), "existing")
			} else {
				f.retained(second)
			}
		})
	}
}

func TestImportGuardsDuringPreparation(t *testing.T) {
	for _, tc := range []string{"changed-source", "verification-error", "lost-space", "disabled", "conflict", "torrent-changed"} {
		t.Run(tc, func(t *testing.T) {
			f := newFixture(t)
			f.enable()
			f.add(first)
			f.afterWrite = func(ctx context.Context, path string) error {
				switch tc {
				case "changed-source":
					replacement := filepath.Join(f.root, "other")
					if err := os.WriteFile(replacement, []byte(strings.Repeat("x", len(path))), 0600); err != nil {
						return err
					}
					return os.Rename(replacement, filepath.Join(f.root, path))
				case "verification-error":
					return errors.New("packet mismatch")
				case "disabled":
					if err := f.service.SetEnabled(false); err != nil {
						return err
					}
					return ctx.Err()
				case "conflict":
					return os.WriteFile(filepath.Join(f.root, outputName(path)), []byte("unrelated"), 0600)
				}
				return nil
			}
			if tc == "torrent-changed" {
				f.client.detachErr = errors.New("torrent changed")
			}
			if tc == "lost-space" {
				calls := 0
				f.service.space = func(string) (int64, error) {
					calls++
					if calls == 1 {
						return 50 << 30, nil
					}
					return reserve - 1, nil
				}
			}
			f.scan()
			if len(f.prepared) != 1 || f.client.detached != 0 || len(f.service.Series()) != 0 {
				t.Fatalf("prepared=%v detached=%d", f.prepared, f.client.detached)
			}
			switch tc {
			case "changed-source":
				f.check(first, strings.Repeat("x", len(first)))
				f.check(outputName(first), "")
			case "conflict":
				f.check(first, first)
				f.check(outputName(first), "unrelated")
			default:
				f.retained(first)
			}
			if tc == "disabled" {
				f.restart()
				f.scan()
				if f.service.Status().Enabled || len(f.prepared) != 1 {
					t.Fatal("disabled import resumed after restart")
				}
			}
		})
	}
}

func TestImportResumesAfterRestartWithoutSecondDetach(t *testing.T) {
	f := newFixture(t)
	f.enable()
	f.add(first, second)
	ctx, cancel := context.WithCancel(f.service.active)
	defer cancel()
	f.afterWrite = func(ctx context.Context, path string) error {
		if path == second {
			cancel()
			return ctx.Err()
		}
		return nil
	}
	f.service.scan(ctx, map[string]time.Time{})
	f.imported(first)
	f.retained(second)
	f.series(outputName(first), second)
	f.afterWrite = nil
	f.restart()
	f.scan()
	f.imported(second)
	f.series(outputName(first), outputName(second))
	if f.client.detached != 1 || !reflect.DeepEqual(f.prepared, []string{first, second, second}) || f.service.cfg.Pending != nil {
		t.Fatalf("unexpected resume: detached=%d prepared=%v", f.client.detached, f.prepared)
	}
}

func TestImportRetainsUnverifiableEpisodeAndContinues(t *testing.T) {
	f := newFixture(t)
	f.enable()
	f.add(first, second, third)
	f.afterWrite = func(_ context.Context, path string) error {
		if path == second {
			return errors.New("unsupported subtitles")
		}
		return nil
	}
	f.scan()
	f.imported(first)
	f.retained(second)
	f.imported(third)
	f.series(outputName(first), second, outputName(third))
	f.restart()
	f.scan()
	if f.client.detached != 1 || !reflect.DeepEqual(f.prepared, []string{first, second, third}) || f.service.cfg.Pending != nil {
		t.Fatalf("skipped episode retried: detached=%d prepared=%v", f.client.detached, f.prepared)
	}
}

func TestRetireRestoresConcurrentReplacement(t *testing.T) {
	dir, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	input := filepath.Join(dir, "movie.mkv")
	if err = os.WriteFile(input, []byte("original"), 0600); err != nil {
		t.Fatal(err)
	}
	before, err := inspect(dir, "movie.mkv")
	if err != nil {
		t.Fatal(err)
	}
	if err = os.Rename(input, input+".keep"); err != nil {
		t.Fatal(err)
	}
	if err = os.WriteFile(input, []byte("replaced"), 0600); err != nil {
		t.Fatal(err)
	}
	if err = retire(input, before, func(string) bool { return true }, ""); !errors.Is(err, errChanged) {
		t.Fatalf("delete accepted: %v", err)
	}
	data, err := os.ReadFile(input)
	if err != nil || string(data) != "replaced" {
		t.Fatalf("replacement lost, %v", err)
	}
}

func TestImportRejectsUnknownFileOwnership(t *testing.T) {
	f := newFixture(t)
	f.client.torrents = []transmission.ImportTorrent{{Hash: strings.Repeat("b", 40)}}
	if f.service.unused(first) {
		t.Fatal("missing metadata cannot prove exclusive ownership")
	}
}
