// Package verifiedimport replaces only completed, newly added torrent videos.
// It never calls the library deletion API, which would also erase derivatives.
package verifiedimport

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"log"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"evd/internal/domain/media"
	"evd/internal/infrastructure/transmission"
)

type Torrents interface {
	ImportTorrents() ([]transmission.ImportTorrent, error)
	DetachImport(transmission.ImportTorrent) error
}
type Convert func(ctx context.Context, input, output string) error

type Status struct {
	Enabled bool   `json:"enabled"`
	State   string `json:"state"`
	File    string `json:"file,omitempty"`
	Message string `json:"message,omitempty"`
}
type Series struct {
	Paths []string `json:"paths"`
}
type batch struct {
	Files []source
	Group int
}
type config struct {
	Since     int64
	Protected map[string]bool
	Series    []Series
	Pending   *batch
}

type Service struct {
	root, settings string
	client         Torrents
	convert        Convert
	space          func(string) (int64, error)
	mu             sync.Mutex
	cfg            config
	status         Status
	active         context.Context
	cancel         context.CancelFunc
	wake           chan struct{}
}

func New(root, stateDir string, client Torrents, convert Convert) (*Service, error) {
	root, err := filepath.Abs(root)
	if err != nil {
		return nil, err
	}
	root, err = filepath.EvalSymlinks(root)
	if err != nil {
		return nil, err
	}
	if err = os.MkdirAll(stateDir, 0700); err != nil {
		return nil, err
	}
	s := &Service{root: root, settings: filepath.Join(stateDir, "import.json"), client: client, convert: convert, space: freeBytes, wake: make(chan struct{}, 1)}
	data, err := os.ReadFile(s.settings)
	if err == nil {
		if err = json.Unmarshal(data, &s.cfg); err != nil {
			return nil, err
		}
		if s.cfg.Since < 0 || (s.cfg.Since > 0 && s.cfg.Protected == nil) {
			return nil, errors.New("invalid import configuration")
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return nil, err
	}
	s.reset()
	return s, nil
}

func (s *Service) reset() {
	if s.cancel != nil {
		s.cancel()
	}
	s.active, s.cancel = context.WithCancel(context.Background())
	s.status = Status{State: "disabled"}
	if s.cfg.Since > 0 {
		s.status = Status{Enabled: true, State: "waiting"}
	}
}

func (s *Service) save(next config) error {
	data, err := json.Marshal(next)
	if err != nil {
		return err
	}
	dir := filepath.Dir(s.settings)
	f, err := os.CreateTemp(dir, ".import-*")
	if err != nil {
		return err
	}
	defer os.Remove(f.Name())
	if _, err = f.Write(data); err == nil {
		err = f.Sync()
	}
	if closeErr := f.Close(); err == nil {
		err = closeErr
	}
	if err != nil {
		return err
	}
	if err = os.Rename(f.Name(), s.settings); err != nil {
		return err
	}
	s.cfg = next
	return syncDir(dir)
}

func (s *Service) Status() Status { s.mu.Lock(); defer s.mu.Unlock(); return s.status }
func (s *Service) Series() []Series {
	s.mu.Lock()
	defer s.mu.Unlock()
	return append([]Series{}, s.cfg.Series...)
}

func (s *Service) SetEnabled(enable bool) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if enable == s.status.Enabled {
		return nil
	}
	next := config{Series: s.cfg.Series}
	if enable {
		next.Protected = make(map[string]bool)
		// Re-adding a torrent must never authorize removal of existing library files.
		err := filepath.WalkDir(s.root, func(path string, d fs.DirEntry, err error) error {
			if err != nil {
				return err
			}
			if !d.IsDir() && strings.EqualFold(filepath.Ext(path), ".mkv") {
				rel, err := filepath.Rel(s.root, path)
				if err != nil {
					return err
				}
				next.Protected[filepath.ToSlash(rel)] = true
			}
			return nil
		})
		if err != nil {
			return err
		}
		next.Since = time.Now().Unix()
	}
	err := s.save(next)
	if err == nil || s.cfg.Since == next.Since {
		s.reset()
	}
	select {
	case s.wake <- struct{}{}:
	default:
	}
	return err
}

func (s *Service) report(ctx context.Context, state, file, msg string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if ctx.Err() == nil {
		s.status = Status{Enabled: true, State: state, File: file, Message: msg}
	}
}

// Run is the sole worker. A settings change cancels even a long verification.
func (s *Service) Run(ctx context.Context) {
	ticker := time.NewTicker(20 * time.Second)
	defer ticker.Stop()
	var generation context.Context
	var retry map[string]time.Time
	for {
		s.mu.Lock()
		active, enabled := s.active, s.status.Enabled
		s.mu.Unlock()
		if enabled {
			if generation != active {
				generation = active
				retry = map[string]time.Time{}
			}
			job, cancel := context.WithCancel(active)
			stop := context.AfterFunc(ctx, cancel)
			s.scan(job, retry)
			stop()
			cancel()
		}
		select {
		case <-ctx.Done():
			return
		case <-s.wake:
		case <-ticker.C:
		}
	}
}

func (s *Service) scan(ctx context.Context, retry map[string]time.Time) {
	s.mu.Lock()
	cfg := s.cfg
	s.mu.Unlock()
	if cfg.Since == 0 || ctx.Err() != nil {
		return
	}
	if cfg.Pending != nil {
		if !time.Now().Before(retry["pending"]) {
			retry["pending"] = time.Now().Add(5 * time.Minute)
			s.process(ctx, *cfg.Pending, nil)
		}
		return
	}
	list, err := s.client.ImportTorrents()
	if err != nil {
		s.report(ctx, "error", "", "Не удалось проверить загрузки Transmission. Повторим позже.")
		log.Printf("import scan: %v", err)
		return
	}
	for _, t := range list {
		if ctx.Err() != nil {
			return
		}
		if !t.Complete || t.Added <= cfg.Since || time.Now().Before(retry[t.Hash]) {
			continue
		}
		files, err := s.candidates(t, cfg.Protected)
		if err != nil {
			s.report(ctx, "skipped", "", err.Error())
			retry[t.Hash] = time.Now().Add(2 * time.Minute)
			continue
		}
		if len(files) == 0 {
			continue
		}
		retry[t.Hash] = time.Now().Add(15 * time.Minute)
		s.process(ctx, batch{Files: files, Group: -1}, &t)
		return
	}
}

func (s *Service) candidates(t transmission.ImportTorrent, protected map[string]bool) ([]source, error) {
	var files []source
	targets := map[string]bool{}
	index := 0
	for _, f := range t.Files {
		ext := filepath.Ext(f.Path)
		if !media.IsSupportedVideoExt(ext) {
			continue
		}
		if !f.Wanted {
			return nil, errors.New("Выбрана только часть видео. Раздача сохранена для докачки.")
		}
		if protected[f.Path] {
			return nil, errors.New("Файл уже был в библиотеке до включения обработки.")
		}
		file, err := inspect(s.root, f.Path)
		if err != nil || file.Size != f.Size {
			return nil, errors.New("Не удалось подтвердить размер и путь исходника.")
		}
		file.Index = index
		index++
		if strings.EqualFold(ext, ".mkv") {
			files = append(files, file)
			target := outputName(f.Path)
			if targets[target] || !missing(filepath.Join(s.root, target)) {
				return nil, errors.New("Файл MP4 с таким именем уже существует. Замена отменена.")
			}
			targets[target] = true
		}
	}
	return files, nil
}

func (s *Service) process(ctx context.Context, b batch, t *transmission.ImportTorrent) {
	for len(b.Files) > 0 && ctx.Err() == nil {
		f := b.Files[0]

		s.report(ctx, "converting", f.Path, "Готовим MP4 и проверяем дорожки.")
		err := s.replace(ctx, f, &b, t)
		if err != nil {
			if ctx.Err() != nil {
				return
			}
			log.Printf("import retained %q: %v", f.Path, err)
			msg := "Не удалось подтвердить сохранность всех дорожек. Исходник остался в библиотеке."
			if errors.Is(err, errLowSpace) {
				msg = "Недостаточно места для копии и резерва в 5 ГиБ. Исходник сохранён."
			}
			if errors.Is(err, errChanged) {
				msg = "Файл или раздача изменились. Исходник сохранён."
			}
			s.report(ctx, "skipped", f.Path, msg)
			// A bad episode must not hold subsequent episodes (or other
			// downloads) hostage. Keep its original path in the manifest.
			if errors.Is(err, errLowSpace) {
				return
			}
			if b.Group >= 0 {
				s.mu.Lock()
				if ctx.Err() != nil || s.checkpoint(b, f.Path) != nil {
					s.mu.Unlock()
					return
				}
				s.mu.Unlock()
				t = nil
			} else if errors.Is(err, errChanged) {
				return
			}
			b.Files = b.Files[1:]
			continue
		}
		t = nil
		s.report(ctx, "saved", outputName(f.Path), "MP4 проверен и добавлен в библиотеку. Исходник удалён.")
	}
}

// Record the mapping before deleting a source. The UI can keep episode
// navigation even after the torrent no longer exists in Transmission.
func (s *Service) checkpoint(b batch, path string) error {
	cfg := s.cfg
	group := b.Group
	if group < 0 || group >= len(cfg.Series) || len(b.Files) == 0 {
		return fmt.Errorf("invalid pending import")
	}
	index := b.Files[0].Index
	paths := append([]string(nil), cfg.Series[group].Paths...)
	if index < 0 || index >= len(paths) || paths[index] != b.Files[0].Path {
		return errChanged
	}
	paths[index] = path
	cfg.Series = append([]Series(nil), cfg.Series...)
	cfg.Series[group] = Series{Paths: paths}
	b.Files = b.Files[1:]
	cfg.Pending = &b
	if len(b.Files) == 0 {
		cfg.Pending = nil
	}
	return s.save(cfg)
}
