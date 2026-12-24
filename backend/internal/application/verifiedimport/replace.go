package verifiedimport

import (
	"context"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"time"

	"evd/internal/domain/media"
	"evd/internal/infrastructure/transmission"
)

const reserve int64 = 5 << 30

var errChanged = errors.New("source or torrent changed")
var errLowSpace = errors.New("not enough free space")

type source struct {
	Path           string
	Index          int
	Size, Modified int64
	Inode, Device  uint64
}

func inspect(root, rel string) (source, error) {
	if !fs.ValidPath(rel) || strings.Contains(rel, "\\") || !media.IsSupportedVideoExt(filepath.Ext(rel)) {
		return source{}, errChanged
	}
	path := filepath.Join(root, rel)
	real, err := filepath.EvalSymlinks(path)
	if err != nil || real != path {
		return source{}, errChanged
	}
	st, err := os.Lstat(path)
	if err != nil || !st.Mode().IsRegular() || st.Size() <= 0 {
		return source{}, errChanged
	}
	stat, ok := st.Sys().(*syscall.Stat_t)
	if !ok || stat.Nlink != 1 {
		return source{}, errChanged
	}
	return source{Path: rel, Size: st.Size(), Modified: st.ModTime().UnixNano(), Inode: uint64(stat.Ino), Device: uint64(stat.Dev)}, nil
}

func (s *Service) original(f source) bool {
	current, err := inspect(s.root, f.Path)
	current.Index = f.Index
	return err == nil && current == f
}

func outputName(path string) string { return strings.TrimSuffix(path, filepath.Ext(path)) + ".mp4" }
func missing(path string) bool      { _, err := os.Lstat(path); return errors.Is(err, os.ErrNotExist) }
func syncDir(path string) error {
	d, err := os.Open(path)
	if err != nil {
		return err
	}
	defer d.Close()
	return d.Sync()
}
func freeBytes(dir string) (int64, error) {
	var stat syscall.Statfs_t
	if err := syscall.Statfs(dir, &stat); err != nil {
		return 0, err
	}
	return int64(stat.Bavail) * int64(stat.Bsize), nil
}

func (s *Service) prepare(ctx context.Context, input, output string) error {
	dir := filepath.Dir(input)
	work, cancel := context.WithCancel(ctx)
	defer cancel()
	done := make(chan error, 1)
	go func() { done <- s.convert(work, input, output) }()
	timer := time.NewTicker(2 * time.Second)
	defer timer.Stop()
	for {
		select {
		case err := <-done:
			return err
		case <-timer.C:
			if free, err := s.space(dir); err != nil || free < reserve {
				cancel()
				<-done
				return errLowSpace
			}
		}
	}
}

// Never detach a partial season, never use a torrent id that might have been
// reassigned, and never unlink any file via Transmission.
func (s *Service) detach(ctx context.Context, b *batch, t transmission.ImportTorrent) error {
	if err := s.client.DetachImport(t); err != nil {
		return fmt.Errorf("%w: %v", errChanged, err)
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if ctx.Err() != nil {
		return ctx.Err()
	}
	var group Series
	for _, f := range t.Files {
		if media.IsSupportedVideoExt(filepath.Ext(f.Path)) {
			group.Paths = append(group.Paths, f.Path)
		}
	}
	cfg := s.cfg
	b.Group = len(cfg.Series)
	cfg.Series = append(cfg.Series, group)
	pending := *b
	cfg.Pending = &pending
	return s.save(cfg)
}

func (s *Service) unused(paths ...string) bool {
	list, err := s.client.ImportTorrents()
	if err != nil {
		return false
	}
	for _, t := range list {
		if len(t.Files) == 0 {
			return false
		}
		for _, f := range t.Files {
			for _, p := range paths {
				if f.Path == p {
					return false
				}
			}
		}
	}
	return true
}

func (s *Service) replace(ctx context.Context, f source, b *batch, t *transmission.ImportTorrent) error {
	if !strings.EqualFold(filepath.Ext(f.Path), ".mkv") || !s.original(f) {
		return errChanged
	}
	input := filepath.Join(s.root, f.Path)
	dir := filepath.Dir(input)
	rel := outputName(f.Path)
	target := filepath.Join(s.root, rel)
	if !missing(target) {
		return errChanged
	}
	// The original, every copied stream and an optional AAC compatibility
	// track must fit concurrently, even on the first file of a large season.
	if free, err := s.space(dir); err != nil || free-reserve-(256<<20)-f.Size/10 < f.Size {
		return errLowSpace
	}
	tmp, err := os.CreateTemp(dir, ".evd-*.part")
	if err != nil {
		return err
	}
	defer tmp.Close()
	stage := tmp.Name()
	defer os.Remove(stage)
	if err = s.prepare(ctx, input, stage); err != nil {
		return err
	}
	if err = ctx.Err(); err != nil {
		return err
	}
	if free, err := s.space(dir); err != nil || free < reserve {
		return errLowSpace
	}
	if err = tmp.Chmod(0644); err != nil {
		return err
	}
	if err = tmp.Sync(); err != nil {
		return err
	}
	valid, err := tmp.Stat()
	if err != nil || !valid.Mode().IsRegular() || valid.Size() == 0 {
		return errChanged
	}
	sameOutput := func(path string) bool {
		st, e := os.Lstat(path)
		return e == nil && os.SameFile(st, valid) && st.Size() == valid.Size() && st.ModTime().Equal(valid.ModTime())
	}
	if !s.original(f) || !sameOutput(stage) || !missing(target) {
		return errChanged
	}
	if t != nil {
		if err = s.detach(ctx, b, *t); err != nil {
			return err
		}
	}
	if !s.unused(f.Path, rel) {
		return errChanged
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if ctx.Err() != nil {
		return ctx.Err()
	}
	if !s.original(f) || !sameOutput(stage) {
		return errChanged
	}
	// link is atomic, on the same filesystem and cannot replace another movie.
	if err = os.Link(stage, target); err != nil {
		return err
	}
	if err = syncDir(dir); err != nil {
		return err
	}
	if !sameOutput(target) || !s.original(f) {
		return errChanged
	}
	if err = s.checkpoint(*b, rel); err != nil {
		return err
	}
	if ctx.Err() != nil || !sameOutput(target) || !s.original(f) {
		return errChanged
	}
	// Take ownership by rename before unlinking. If another writer replaced
	// the pathname after the last check, never delete that writer's file.
	if err = retire(input, f, sameOutput, target); err != nil {
		return err
	}
	b.Files = b.Files[1:]
	return nil
}

// Never recursively remove this private directory. After an interrupted
// commit it may still hold an original that can be recovered by the owner.
func retire(input string, f source, valid func(string) bool, target string) error {
	dir := filepath.Dir(input)
	private, err := os.MkdirTemp(dir, ".evd-retire-")
	if err != nil {
		return err
	}
	defer os.Remove(private)
	held := filepath.Join(private, "original")
	if err = os.Rename(input, held); err != nil {
		return err
	}
	restore := func(cause error) error {
		if e := os.Link(held, input); e != nil {
			return fmt.Errorf("%w: preserved at %s: %v", cause, held, e)
		}
		_ = os.Remove(held)
		return cause
	}
	st, err := os.Lstat(held)
	if err != nil || !st.Mode().IsRegular() || st.Size() != f.Size || st.ModTime().UnixNano() != f.Modified {
		return restore(errChanged)
	}
	sys, ok := st.Sys().(*syscall.Stat_t)
	if !ok || uint64(sys.Ino) != f.Inode || uint64(sys.Dev) != f.Device || sys.Nlink != 1 || !valid(target) {
		return restore(errChanged)
	}
	if err = os.Remove(held); err != nil {
		return restore(err)
	}
	return nil
}
