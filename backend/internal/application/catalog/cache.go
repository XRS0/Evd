package catalog

import (
	"encoding/json"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
)

func tempPath(dir string) (string, error) {
	file, err := os.CreateTemp(dir, ".catalog-*.part")
	if err != nil {
		return "", err
	}
	path := file.Name()
	if err := file.Close(); err != nil {
		_ = os.Remove(path)
		return "", err
	}
	return path, nil
}

func (s *Service) publish(temp, destination string) error {
	info, err := os.Stat(temp)
	if err != nil {
		return err
	}
	s.cacheMu.Lock()
	defer s.cacheMu.Unlock()
	limit := s.limits.artifactBytes
	if strings.HasPrefix(filepath.Base(destination), "thumb-") {
		limit = 4 << 20
	}
	if strings.HasPrefix(filepath.Base(destination), "subtitle-") {
		limit = 64 << 20
	}
	if reserved, exists := s.stages[temp]; exists && reserved < limit {
		limit = reserved
	}
	if !info.Mode().IsRegular() || info.Size() == 0 {
		return fmt.Errorf("generated media is empty")
	}
	if info.Size() >= limit {
		return fmt.Errorf("%w: generated media reached its safe cache item limit", ErrCapacity)
	}
	free, err := s.availableBytes(s.cacheDir)
	if err != nil {
		return err
	}
	if free < s.limits.minFreeBytes+diskSafetyHeadroom {
		return fmt.Errorf("%w: free disk reached the protected reserve", ErrCapacity)
	}
	if err := os.Rename(temp, destination); err != nil {
		return err
	}
	delete(s.stages, temp)
	if err := s.pruneCacheLocked(destination); err != nil {
		_ = os.Remove(destination)
		return err
	}
	return nil
}

func (s *Service) writeManifest(id string, manifest renditionManifest) error {
	temp, err := tempPath(s.cacheDir)
	if err != nil {
		return err
	}
	defer os.Remove(temp)
	file, err := os.OpenFile(temp, os.O_WRONLY|os.O_TRUNC, 0o600)
	if err != nil {
		return err
	}
	err = json.NewEncoder(file).Encode(manifest)
	if closeErr := file.Close(); err == nil {
		err = closeErr
	}
	if err != nil {
		return err
	}
	s.cacheMu.Lock()
	defer s.cacheMu.Unlock()
	return os.Rename(temp, filepath.Join(s.cacheDir, "rendition-"+id+".json"))
}

func ioLimit(reader io.Reader) io.Reader { return io.LimitReader(reader, 1<<20) }

func (s *Service) pruneCache(protected string) error {
	s.cacheMu.Lock()
	defer s.cacheMu.Unlock()
	return s.pruneCacheLocked(protected)
}

// Staging reservations and completed artifacts share the configured budget.
// Active and recently served renditions are not eviction candidates; insufficient
// safe capacity fails new work rather than disrupting an existing viewer.
func (s *Service) pruneCacheLocked(protected string) error {
	_, err := s.makeCapacityLocked(0, 0, protected, false)
	return err
}
