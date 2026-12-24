package config

import "testing"

func TestMP4PrewarmCanBeDisabled(t *testing.T) {
	for _, tt := range []struct {
		value string
		want  bool
	}{{"", true}, {"false", false}, {"TRUE", true}, {" False ", false}} {
		t.Setenv("MP4_PREWARM", tt.value)
		if got := Load().MP4Prewarm; got != tt.want {
			t.Fatalf("MP4_PREWARM=%q: got %t, want %t", tt.value, got, tt.want)
		}
	}
}

func TestDownloadDirectoryDefaults(t *testing.T) {
	t.Setenv("VIDEOS_DIR", "/private/library")
	t.Setenv("TRANSMISSION_URL", "")
	t.Setenv("TRANSMISSION_DOWNLOAD_DIR", "")
	if got := Load().TransmissionDownloadDir; got != "/private/library" {
		t.Fatalf("standalone mode should not create a system directory: %q", got)
	}
	t.Setenv("TRANSMISSION_URL", "http://transmission:9091/transmission/rpc")
	if got := Load().TransmissionDownloadDir; got != "/downloads" {
		t.Fatalf("unexpected Transmission default: %q", got)
	}
	t.Setenv("TRANSMISSION_DOWNLOAD_DIR", "/custom")
	if got := Load().TransmissionDownloadDir; got != "/custom" {
		t.Fatalf("explicit path ignored: %q", got)
	}
}
