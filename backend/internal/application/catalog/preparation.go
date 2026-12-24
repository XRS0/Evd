package catalog

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"math"
	"os"
	"path/filepath"
	"strconv"
	"time"
)

func (s *Service) Prepare(ctx context.Context, selection Selection) (PreparationJob, error) {
	src, err := s.inspect(ctx, selection.Path)
	if err != nil {
		return PreparationJob{}, err
	}
	selection, err = validateSelection(src, selection)
	if err != nil {
		return PreparationJob{}, err
	}
	id := renditionID(src.fingerprint, selection)
	s.mu.Lock()
	if current, exists := s.jobs[id]; exists {
		if current.job.Status != "failed" && (current.job.Status != "ready" || regularNonempty(s.renditionPath(id))) {
			job := current.job
			s.mu.Unlock()
			return job, nil
		}
		delete(s.jobs, id)
	}
	if len(s.jobs) >= maxPending {
		var oldestID string
		var oldest time.Time
		for key, record := range s.jobs {
			if record.job.Status != "ready" && record.job.Status != "failed" {
				continue
			}
			if oldestID == "" || record.created.Before(oldest) {
				oldestID, oldest = key, record.created
			}
		}
		if oldestID == "" {
			s.mu.Unlock()
			return PreparationJob{}, ErrBusy
		}
		delete(s.jobs, oldestID)
	}
	record := &jobRecord{source: src, selection: selection, created: time.Now(), job: PreparationJob{ID: id, Status: "queued", Phase: "queued", DurationSec: src.details.Duration}}
	if cached, readErr := s.readManifest(id); readErr == nil && cached.Fingerprint == src.fingerprint && regularNonempty(s.renditionPath(id)) {
		record.job = readyJob(record.job)
		touch(s.renditionPath(id))
	}
	s.jobs[id] = record
	job := record.job
	if job.Status != "ready" {
		go s.runPreparation(record)
	}
	s.mu.Unlock()
	return job, nil
}

func validateSelection(src source, selection Selection) (Selection, error) {
	selection.Path = src.rel
	if selection.AudioIndex != nil {
		selected := *selection.AudioIndex
		found := false
		for _, audio := range src.details.AudioTracks {
			if audio.Index == selected {
				found = true
			}
		}
		if !found {
			return Selection{}, fmt.Errorf("%w: audio stream %d does not exist", ErrInvalid, selected)
		}
		selection.AudioIndex = &selected
	} else if len(src.details.AudioTracks) > 0 {
		selected := src.details.AudioTracks[0].Index
		for _, audio := range src.details.AudioTracks {
			if audio.IsDefault {
				selected = audio.Index
				break
			}
		}
		selection.AudioIndex = &selected
	}
	if selection.SubtitleIndex != nil {
		selected := *selection.SubtitleIndex
		found := false
		for _, subtitle := range src.details.SubtitleTracks {
			if subtitle.Index == selected {
				if subtitle.Kind != "bitmap" {
					return Selection{}, fmt.Errorf("%w: text subtitles use the WebVTT endpoint", ErrInvalid)
				}
				found = true
			}
		}
		if !found {
			return Selection{}, fmt.Errorf("%w: bitmap subtitle stream %d does not exist", ErrInvalid, selected)
		}
		selection.SubtitleIndex = &selected
	}
	return selection, nil
}

func renditionID(fingerprint string, selection Selection) string {
	audio, subtitle := "none", "none"
	if selection.AudioIndex != nil {
		audio = strconv.Itoa(*selection.AudioIndex)
	}
	if selection.SubtitleIndex != nil {
		subtitle = strconv.Itoa(*selection.SubtitleIndex)
	}
	hash := sha256.Sum256([]byte("rendition-v1:" + fingerprint + ":" + audio + ":" + subtitle))
	return hex.EncodeToString(hash[:])
}

func (s *Service) Preparation(ctx context.Context, id string) (PreparationJob, error) {
	if !validID(id) {
		return PreparationJob{}, ErrNotFound
	}
	s.mu.Lock()
	record, exists := s.jobs[id]
	var job PreparationJob
	var src source
	if exists {
		job, src = record.job, record.source
	}
	s.mu.Unlock()
	if !exists {
		manifest, err := s.readManifest(id)
		if err != nil {
			return PreparationJob{}, ErrNotFound
		}
		// Validate the stored fingerprint once below, just like an in-memory
		// job. Each range request may take this path after a restart.
		src = source{rel: manifest.Path, fingerprint: manifest.Fingerprint}
		job = manifest.Job
	}
	if job.Status == "ready" {
		if err := s.unchanged(src); err != nil {
			return PreparationJob{}, err
		}
		if !regularNonempty(s.renditionPath(id)) {
			return PreparationJob{}, ErrNotFound
		}
	}
	select {
	case <-ctx.Done():
		return PreparationJob{}, ctx.Err()
	default:
	}
	return job, nil
}

func (s *Service) Rendition(ctx context.Context, id string) (string, error) {
	job, err := s.Preparation(ctx, id)
	if err != nil {
		return "", err
	}
	if job.Status != "ready" {
		return "", ErrNotReady
	}
	path := s.renditionPath(id)
	touch(path)
	return path, nil
}

func validID(id string) bool {
	if len(id) != 64 {
		return false
	}
	_, err := hex.DecodeString(id)
	return err == nil
}

func (s *Service) renditionPath(id string) string {
	return filepath.Join(s.cacheDir, "rendition-"+id+".mp4")
}

func (s *Service) runPreparation(record *jobRecord) {
	ctx, cancel := context.WithTimeout(s.ctx, 24*time.Hour)
	defer cancel()
	if err := s.waitForIncumbentVideo(ctx, record.source, record.selection); err != nil {
		s.fail(record, err)
		return
	}
	// Reserve capacity for thumbnails/text extraction while a long encode runs.
	if err := acquire(ctx, s.renditionSlots); err != nil {
		s.fail(record, err)
		return
	}
	defer func() { <-s.renditionSlots }()
	if err := acquire(ctx, s.slots); err != nil {
		s.fail(record, err)
		return
	}
	defer func() { <-s.slots }()
	if err := s.unchanged(record.source); err != nil {
		s.fail(record, err)
		return
	}
	s.mu.Lock()
	record.job.Status, record.job.Phase = "processing", "transcoding"
	s.mu.Unlock()
	plan := s.makePlan(ctx, record.source, record.selection)
	expected, err := expectedRenditionBytes(plan, s.limits.artifactBytes)
	if err != nil {
		s.fail(record, err)
		return
	}
	temp, stageLimit, err := s.createStage(expected, s.limits.artifactBytes, true)
	if err != nil {
		s.fail(record, err)
		return
	}
	defer s.discardStage(temp)
	plan.MaxBytes = stageLimit
	err = s.guardDisk(ctx, temp, func(ctx context.Context) error {
		return s.engine.Rendition(ctx, plan, temp, func(progress Progress) {
			s.mu.Lock()
			defer s.mu.Unlock()
			job := &record.job
			job.ProcessedSec = math.Max(job.ProcessedSec, math.Max(0, progress.ProcessedSeconds))
			if job.DurationSec > 0 {
				job.Progress = math.Min(99, 100*job.ProcessedSec/job.DurationSec)
			}
			job.Speed, job.ETASeconds = progress.Speed, nil
			if progress.Speed != nil && job.ProcessedSec > 0 && job.DurationSec > job.ProcessedSec {
				eta := (job.DurationSec - job.ProcessedSec) / *progress.Speed
				job.ETASeconds = &eta
			}
			if progress.Finalizing || (job.DurationSec > 0 && job.ProcessedSec >= job.DurationSec-0.05) {
				job.Phase = "finalizing"
				job.ETASeconds = nil
			}
		})
	})
	if err != nil {
		s.fail(record, err)
		return
	}
	s.mu.Lock()
	record.job.Phase, record.job.ETASeconds = "finalizing", nil
	s.mu.Unlock()
	if err := s.unchanged(record.source); err != nil {
		s.fail(record, err)
		return
	}
	// Validate the completed MP4 before exposing it. In particular -fs is a hard
	// bound, not permission to publish a truncated but otherwise valid movie.
	info, err := os.Stat(temp)
	if err != nil {
		s.fail(record, err)
		return
	}
	if info.Size() >= stageLimit {
		s.fail(record, fmt.Errorf("%w: rendition reached its reserved %d byte staging limit", ErrCapacity, stageLimit))
		return
	}
	probeCtx, probeCancel := context.WithTimeout(ctx, 30*time.Second)
	output, err := s.engine.Probe(probeCtx, temp)
	probeCancel()
	if err == nil {
		err = validateRendition(record.source.probe, output, record.selection.AudioIndex != nil)
	}
	if err != nil {
		s.fail(record, err)
		return
	}
	path := s.renditionPath(record.job.ID)
	if err := s.publish(temp, path); err != nil {
		s.fail(record, err)
		return
	}
	s.mu.Lock()
	job := readyJob(record.job)
	s.mu.Unlock()
	manifest := renditionManifest{Path: record.source.rel, Fingerprint: record.source.fingerprint, Job: job}
	if err := s.writeManifest(record.job.ID, manifest); err != nil {
		_ = os.Remove(path)
		s.fail(record, err)
		return
	}
	s.mu.Lock()
	record.job = job
	s.mu.Unlock()
}

func readyJob(job PreparationJob) PreparationJob {
	job.Status, job.Phase, job.Progress = "ready", "ready", 100
	job.ProcessedSec = math.Max(job.ProcessedSec, job.DurationSec)
	job.URL = "/api/media/renditions/" + job.ID
	job.ETASeconds, job.Speed = nil, nil
	job.Error = ""
	return job
}

func (s *Service) fail(record *jobRecord, err error) {
	s.logger.Printf("catalogue rendition %s failed: %v", record.job.ID, err)
	s.mu.Lock()
	record.job.Status, record.job.Phase, record.job.Error = "failed", "failed", err.Error()
	record.job.ETASeconds, record.job.Speed = nil, nil
	s.mu.Unlock()
}

func (s *Service) makePlan(ctx context.Context, src source, selection Selection) RenditionPlan {
	video, _ := src.probe.Video()
	plan := RenditionPlan{Source: src.full, VideoIndex: video.Index, AudioIndex: selection.AudioIndex, SubtitleIndex: selection.SubtitleIndex,
		CopyVideo: VideoCompatible(video), MaxBytes: s.limits.artifactBytes}
	for _, audio := range src.details.AudioTracks {
		if selection.AudioIndex != nil && audio.Index == *selection.AudioIndex {
			plan.AudioCodec = audio.Codec
		}
	}
	if plan.CopyVideo || selection.SubtitleIndex != nil {
		return plan
	}
	// Only a finalized, current core artifact can be reused, and only as a
	// read-only video input. Audio always comes from the selected source stream.
	dir, prepared, _ := s.store.MP4Paths(src.rel)
	if prepared == src.full || !regularNonempty(filepath.Join(dir, ".mp4transcoded")) {
		return plan
	}
	info, err := os.Stat(prepared)
	sourceInfo, sourceErr := os.Stat(src.full)
	if err != nil || sourceErr != nil || !info.Mode().IsRegular() || info.ModTime().Before(sourceInfo.ModTime()) {
		return plan
	}
	probeCtx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	probe, err := s.engine.Probe(probeCtx, prepared)
	if err != nil {
		return plan
	}
	preparedVideo, exists := probe.Video()
	after, err := os.Stat(prepared)
	if err != nil || info.Size() != after.Size() || !info.ModTime().Equal(after.ModTime()) {
		return plan
	}
	if !exists || !VideoCompatible(preparedVideo) || !alignedVideo(src.probe, probe) {
		return plan
	}
	plan.VideoSource, plan.CopyVideo = prepared, true
	return plan
}

func streamNumber(value string) float64 {
	n, _ := strconv.ParseFloat(value, 64)
	if math.IsNaN(n) || math.IsInf(n, 0) {
		return 0
	}
	return n
}

func videoDuration(probe Probe) float64 {
	video, _ := probe.Video()
	if duration := streamNumber(video.Duration); duration > 0 {
		return duration
	}
	return probe.DurationSeconds()
}

func alignedVideo(source, output Probe) bool {
	original, ok := source.Video()
	video, found := output.Video()
	if !ok || !found {
		return false
	}
	originalStart := streamNumber(original.StartTime) - source.StartSeconds()
	outputStart := streamNumber(video.StartTime) - output.StartSeconds()
	return math.Abs(originalStart-outputStart) <= 0.075 && math.Abs(videoDuration(source)-videoDuration(output)) <= 0.25
}

func validateRendition(source, output Probe, audioRequired bool) error {
	video, ok := output.Video()
	if !ok || !VideoCompatible(video) {
		return fmt.Errorf("prepared output does not contain compatible H.264 video")
	}
	original, _ := source.Video()
	expectedStart := streamNumber(original.StartTime) - source.StartSeconds()
	if math.Abs(streamNumber(video.StartTime)-expectedStart) > 0.1 {
		return fmt.Errorf("prepared output changed the source video timeline")
	}
	if videoDuration(source) > 0 && videoDuration(output) < videoDuration(source)-0.5 {
		return fmt.Errorf("prepared output is truncated (source %.3fs, output %.3fs)", videoDuration(source), videoDuration(output))
	}
	if audioRequired {
		found := false
		for _, stream := range output.Streams {
			if stream.CodecType == "audio" && stream.CodecName == "aac" {
				found = true
			}
		}
		if !found {
			return fmt.Errorf("prepared output does not contain the selected audio")
		}
	}
	return nil
}

type renditionManifest struct {
	Path        string         `json:"path"`
	Fingerprint string         `json:"fingerprint"`
	Job         PreparationJob `json:"job"`
}

func (s *Service) readManifest(id string) (renditionManifest, error) {
	var manifest renditionManifest
	file, err := os.Open(filepath.Join(s.cacheDir, "rendition-"+id+".json"))
	if err != nil {
		return manifest, err
	}
	defer file.Close()
	if err := json.NewDecoder(ioLimit(file)).Decode(&manifest); err != nil {
		return manifest, err
	}
	if manifest.Job.ID != id || manifest.Job.Status != "ready" {
		return manifest, ErrNotFound
	}
	return manifest, nil
}

// An observable incumbent encode is allowed to finish instead of launching a
// second encoding of the same incompatible video. Its staging file and markers
// remain strictly read-only; this wait consumes no FFmpeg worker slot.
func (s *Service) waitForIncumbentVideo(ctx context.Context, src source, selection Selection) error {
	video, _ := src.probe.Video()
	if VideoCompatible(video) || selection.SubtitleIndex != nil {
		return nil
	}
	_, prepared, _ := s.store.MP4Paths(src.rel)
	if prepared == "" || prepared == src.full {
		return nil
	}
	for {
		if _, err := os.Stat(prepared + ".tmp.mp4"); os.IsNotExist(err) {
			return nil
		} else if err != nil {
			return err
		}
		timer := time.NewTimer(2 * time.Second)
		select {
		case <-ctx.Done():
			timer.Stop()
			return ctx.Err()
		case <-timer.C:
		}
		if err := s.unchanged(src); err != nil {
			return err
		}
	}
}

func expectedRenditionBytes(plan RenditionPlan, maximum int64) (int64, error) {
	input := plan.Source
	if plan.VideoSource != "" {
		input = plan.VideoSource
	}
	info, err := os.Stat(input)
	if err != nil {
		return 0, err
	}
	expected := info.Size()
	if !plan.CopyVideo || plan.SubtitleIndex != nil {
		if expected > maximum/2 {
			expected = maximum
		} else {
			expected *= 2
		}
	}
	if expected > maximum-diskSafetyHeadroom {
		expected = maximum
	} else {
		expected += diskSafetyHeadroom
	}
	if expected > maximum {
		expected = maximum
	}
	return expected, nil
}
