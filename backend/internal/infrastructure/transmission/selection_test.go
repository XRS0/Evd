package transmission

import (
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"testing"

	"evd/internal/domain/torrent"
)

func selectionRPC(t *testing.T, names []string, failMethod string) (*Client, *[]rpcTestRequest) {
	t.Helper()
	var calls []rpcTestRequest
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var request rpcTestRequest
		if err := json.NewDecoder(r.Body).Decode(&request); err != nil {
			t.Error(err)
			return
		}
		calls = append(calls, request)
		if request.Method == failMethod {
			_, _ = w.Write([]byte(`{"result":"failed"}`))
			return
		}
		args := map[string]interface{}{}
		if request.Method == "torrent-get" && names != nil {
			files := make([]payloadFile, len(names))
			for i, name := range names {
				files[i].Name = name
			}
			args["torrents"] = []interface{}{map[string]interface{}{"files": files}}
		}
		writeRPCResponse(t, w, args)
	}))
	t.Cleanup(server.Close)
	return NewClient(server.URL, "", "", "/downloads", nil), &calls
}

func TestSelectFilesReplacesSelectionAndStartsOnce(t *testing.T) {
	for _, tc := range []struct {
		name     string
		files    []string
		wanted   []int
		unwanted []int
	}{
		{"subset", []string{"cover.png", "S1/01.MKV", "S1/02.mp4", "S1/03.avi", "subs.srt"}, []int{3, 1}, []int{0, 2, 4}},
		{"all", []string{"a.mp4", "b.mov"}, []int{0, 1}, nil},
		{"only file", []string{"episode.mp4"}, []int{0}, nil},
	} {
		t.Run(tc.name, func(t *testing.T) {
			client, recorded := selectionRPC(t, tc.files, "")
			if err := client.SelectFiles(17, tc.wanted); err != nil {
				t.Fatal(err)
			}
			calls := *recorded
			if len(calls) != 3 || calls[0].Method != "torrent-get" || calls[1].Method != "torrent-set" || calls[2].Method != "torrent-start" {
				t.Fatalf("unexpected RPC sequence: %+v", calls)
			}
			for _, request := range calls {
				assertIntSliceArgument(t, request, "ids", []int{17})
			}
			set := calls[1]
			assertIntSliceArgument(t, set, "files-wanted", tc.wanted)
			assertIntSliceArgument(t, set, "priority-high", tc.wanted)
			if string(set.Arguments["sequentialDownload"]) != "true" {
				t.Fatal("selection did not enable sequential downloading")
			}
			for _, key := range []string{"files-unwanted", "priority-normal"} {
				if len(tc.unwanted) > 0 {
					assertIntSliceArgument(t, set, key, tc.unwanted)
				} else if _, present := set.Arguments[key]; present {
					t.Errorf("selecting every file must omit %s", key)
				}
			}
		})
	}
}

func TestSelectFilesRejectsInvalidSetsBeforeWriting(t *testing.T) {
	files := []string{"01.mp4", "info.txt", "02.mkv"}
	for _, tc := range []struct {
		name    string
		files   []string
		indexes []int
		want    error
	}{
		{"missing torrent", nil, []int{0}, torrent.ErrTorrentNotFound},
		{"missing file", files, []int{2, 3}, torrent.ErrInvalidSelection},
		{"non-video", files, []int{2, 1}, torrent.ErrInvalidSelection},
		{"duplicate", files, []int{2, 2}, torrent.ErrInvalidSelection},
		{"negative", files, []int{0, -1}, torrent.ErrInvalidSelection},
		{"empty", files, nil, torrent.ErrInvalidSelection},
	} {
		t.Run(tc.name, func(t *testing.T) {
			client, recorded := selectionRPC(t, tc.files, "")
			if err := client.SelectFiles(17, tc.indexes); !errors.Is(err, tc.want) {
				t.Errorf("error = %v, want %v", err, tc.want)
			}
			for _, request := range *recorded {
				if request.Method != "torrent-get" {
					t.Fatalf("invalid selection triggered %s", request.Method)
				}
			}
		})
	}
}

func TestSelectFilesStopsOnFirstTransmissionFailure(t *testing.T) {
	for i, method := range []string{"torrent-get", "torrent-set", "torrent-start"} {
		client, recorded := selectionRPC(t, []string{"a.mp4", "b.mkv"}, method)
		if err := client.SelectFiles(17, []int{0, 1}); err == nil || len(*recorded) != i+1 {
			t.Fatalf("failed %s: err=%v, calls=%d", method, err, len(*recorded))
		}
	}
}
