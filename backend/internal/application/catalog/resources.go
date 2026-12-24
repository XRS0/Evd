package catalog

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
)

const diskSafetyHeadroom int64 = 256 << 20

type cacheLimits struct {
	cacheBytes    int64
	artifactBytes int64
	minFreeBytes  int64
	recentFor     time.Duration
}

func readCacheLimits() (cacheLimits, error) {
	limits := cacheLimits{cacheBytes: defaultCacheBytes, artifactBytes: defaultArtifactBytes, minFreeBytes: 2 << 30, recentFor: 30 * time.Minute}
	for _, setting := range []struct {
		name        string
		destination *int64
	}{
		{"PRODUCT_MEDIA_CACHE_BYTES", &limits.cacheBytes},
		{"PRODUCT_MEDIA_MAX_ARTIFACT_BYTES", &limits.artifactBytes},
		{"PRODUCT_MEDIA_MIN_FREE_BYTES", &limits.minFreeBytes},
	} {
		if raw, exists := os.LookupEnv(setting.name); exists {
			value, err := strconv.ParseInt(raw, 10, 64)
			if err != nil || value <= 0 || value > 1<<50 {
				return cacheLimits{}, fmt.Errorf("%s must be a positive byte count no larger than 1 PiB", setting.name)
			}
			*setting.destination = value
		}
	}
	if limits.artifactBytes > limits.cacheBytes {
		return cacheLimits{}, fmt.Errorf("PRODUCT_MEDIA_MAX_ARTIFACT_BYTES must not exceed PRODUCT_MEDIA_CACHE_BYTES")
	}
	if raw, exists := os.LookupEnv("PRODUCT_MEDIA_RECENT_SECONDS"); exists {
		seconds, err := strconv.ParseInt(raw, 10, 64)
		if err != nil || seconds <= 0 || seconds > int64((1<<63-1)/time.Second) {
			return cacheLimits{}, fmt.Errorf("PRODUCT_MEDIA_RECENT_SECONDS must be a positive duration in seconds")
		}
		limits.recentFor = time.Duration(seconds) * time.Second
	}
	return limits, nil
}

func filesystemAvailableBytes(path string) (int64, error) {
	var info syscall.Statfs_t
	if err := syscall.Statfs(path, &info); err != nil {
		return 0, err
	}
	return int64(info.Bavail) * int64(info.Bsize), nil
}

type cacheArtifact struct {
	path     string
	size     int64
	modified time.Time
}

// Unknown staging files may belong to an earlier still-running product worker.
// Count their bytes but never delete them or any artifact outside our cache.
func (s *Service) cacheUsageLocked() ([]cacheArtifact, int64, int, error) {
	entries, err := os.ReadDir(s.cacheDir)
	if err != nil {
		return nil, 0, 0, err
	}
	artifacts := make([]cacheArtifact, 0, len(entries))
	var total int64
	count := len(s.stages)
	for _, reserved := range s.stages {
		total += reserved
	}
	for _, entry := range entries {
		if entry.IsDir() {
			continue
		}
		name := entry.Name()
		path := filepath.Join(s.cacheDir, name)
		if _, ownedStage := s.stages[path]; ownedStage {
			continue
		}
		info, err := entry.Info()
		if err != nil {
			return nil, 0, 0, err
		}
		if strings.HasPrefix(name, ".catalog-") && strings.HasSuffix(name, ".part") {
			total += info.Size()
			count++
			continue
		}
		if !strings.HasPrefix(name, "thumb-") && !strings.HasPrefix(name, "subtitle-") && !strings.HasPrefix(name, "rendition-") {
			continue
		}
		if strings.HasSuffix(name, ".json") {
			total += info.Size()
			continue
		}
		if !info.Mode().IsRegular() {
			continue
		}
		total += info.Size()
		count++
		artifacts = append(artifacts, cacheArtifact{path: path, size: info.Size(), modified: info.ModTime()})
	}
	return artifacts, total, count, nil
}

func (s *Service) protectedArtifactLocked(item cacheArtifact, protected string) bool {
	if item.path == protected || s.activeFiles[item.path] > 0 {
		return true
	}
	return strings.HasPrefix(filepath.Base(item.path), "rendition-") && time.Since(item.modified) < s.limits.recentFor
}

// Return the bytes available after any evictions. The caller still holds
// cacheMu, so a reservation can use this result without rescanning the cache.
func (s *Service) makeCapacityLocked(incoming int64, incomingCount int, protected string, checkDisk bool) (int64, error) {
	artifacts, total, count, err := s.cacheUsageLocked()
	if err != nil {
		return 0, err
	}
	available := func() (int64, error) {
		budget := s.limits.cacheBytes - total
		if !checkDisk {
			return budget, nil
		}
		free, err := s.availableBytes(s.cacheDir)
		if err != nil {
			return 0, err
		}
		disk := free - s.limits.minFreeBytes - diskSafetyHeadroom - s.remainingReservationsLocked()
		return min(budget, disk), nil
	}
	space, err := available()
	if err != nil {
		return 0, err
	}
	fits := func() bool { return incoming <= space && count+incomingCount <= maxRecords }
	if fits() {
		return space, nil
	}
	sort.Slice(artifacts, func(i, j int) bool { return artifacts[i].modified.Before(artifacts[j].modified) })
	for _, item := range artifacts {
		if s.protectedArtifactLocked(item, protected) {
			continue
		}
		if err := os.Remove(item.path); err != nil && !os.IsNotExist(err) {
			return 0, err
		}
		total -= item.size
		count--
		if strings.HasPrefix(filepath.Base(item.path), "rendition-") {
			manifest := strings.TrimSuffix(item.path, ".mp4") + ".json"
			if info, err := os.Stat(manifest); err == nil {
				if err := os.Remove(manifest); err != nil && !os.IsNotExist(err) {
					return 0, err
				}
				total -= info.Size()
			}
		}
		space, err = available()
		if err != nil {
			return 0, err
		}
		if fits() {
			return space, nil
		}
	}
	return 0, fmt.Errorf("%w: active/recent media or insufficient free disk prevents safe preparation", ErrCapacity)
}

// Reserve a hard maximum, not merely the current staging size. Both FFmpeg's
// -fs limit and the monitor use this reservation, leaving room for concurrent
// light derivatives and never relying on deleting a file that is being served.
func (s *Service) createStage(expected, itemLimit int64, leaveLightCapacity bool) (string, int64, error) {
	s.cacheMu.Lock()
	defer s.cacheMu.Unlock()
	light := int64(0)
	if leaveLightCapacity {
		light = 64 << 20
	}
	space, err := s.makeCapacityLocked(expected+light, 1, "", true)
	if err != nil {
		return "", 0, err
	}
	limit := min(itemLimit, space-light)
	if limit < expected || limit <= 0 {
		return "", 0, fmt.Errorf("%w: cannot reserve the expected rendition size safely", ErrCapacity)
	}
	path, err := tempPath(s.cacheDir)
	if err != nil {
		return "", 0, err
	}
	s.stages[path] = limit
	return path, limit, nil
}

func (s *Service) remainingReservationsLocked() int64 {
	var remaining int64
	for path, limit := range s.stages {
		var size int64
		if info, err := os.Stat(path); err == nil {
			size = info.Size()
		}
		if limit > size {
			remaining += limit - size
		}
	}
	return remaining
}

func (s *Service) discardStage(path string) {
	s.cacheMu.Lock()
	defer s.cacheMu.Unlock()
	delete(s.stages, path)
	_ = os.Remove(path)
}

func (s *Service) guardDisk(ctx context.Context, stage string, run func(context.Context) error) error {
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	stopped := make(chan struct{})
	done := make(chan error, 1)
	go func() {
		ticker := time.NewTicker(100 * time.Millisecond)
		defer ticker.Stop()
		for {
			select {
			case <-stopped:
				done <- nil
				return
			case <-ctx.Done():
				done <- nil
				return
			case <-ticker.C:
				free, err := s.availableBytes(s.cacheDir)
				if err == nil && free < s.limits.minFreeBytes+diskSafetyHeadroom {
					err = fmt.Errorf("%w: free disk reached the protected reserve", ErrCapacity)
				}
				if err == nil {
					s.cacheMu.Lock()
					limit := s.stages[stage]
					s.cacheMu.Unlock()
					if info, statErr := os.Stat(stage); statErr != nil {
						err = statErr
					} else if limit > 0 && info.Size() >= limit {
						err = fmt.Errorf("%w: media reached its safe staging size limit", ErrCapacity)
					}
				}
				if err != nil {
					cancel()
					done <- err
					return
				}
			}
		}
	}()
	err := run(ctx)
	close(stopped)
	if guardErr := <-done; guardErr != nil {
		return guardErr
	}
	return err
}

// OpenRendition pins a finalized inode for the whole HTTP response. Call release
// exactly once after serving; the idempotent closure also closes the file.
func (s *Service) OpenRendition(ctx context.Context, id string) (*os.File, func(), error) {
	s.cacheMu.Lock()
	defer s.cacheMu.Unlock()
	path, err := s.Rendition(ctx, id)
	if err != nil {
		return nil, nil, err
	}
	file, err := os.Open(path)
	if err != nil {
		return nil, nil, err
	}
	s.activeFiles[path]++
	var once sync.Once
	return file, func() {
		once.Do(func() {
			_ = file.Close()
			s.cacheMu.Lock()
			defer s.cacheMu.Unlock()
			s.activeFiles[path]--
			if s.activeFiles[path] == 0 {
				delete(s.activeFiles, path)
			}
			touch(path)
		})
	}, nil
}
