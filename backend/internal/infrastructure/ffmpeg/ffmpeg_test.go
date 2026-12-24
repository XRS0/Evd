package ffmpeg

import "testing"

func TestMP4ProgressPercentUsesFFmpegMicroseconds(t *testing.T) {
	tests := []struct {
		name            string
		outTimeUs       int64
		durationSeconds float64
		want            int
	}{
		{name: "one second of one hundred", outTimeUs: 1_000_000, durationSeconds: 100, want: 1},
		{name: "ten minutes of a long video", outTimeUs: 600_000_000, durationSeconds: 4037.044535, want: 14},
		{name: "complete conversion remains below ready", outTimeUs: 4_037_044_535, durationSeconds: 4037.044535, want: 99},
		{name: "invalid duration", outTimeUs: 1_000_000, durationSeconds: 0, want: 0},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			if got := mp4ProgressPercent(test.outTimeUs, test.durationSeconds); got != test.want {
				t.Fatalf("mp4ProgressPercent(%d, %f) = %d, want %d", test.outTimeUs, test.durationSeconds, got, test.want)
			}
		})
	}
}
