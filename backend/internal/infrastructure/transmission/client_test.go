package transmission

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"reflect"
	"testing"
)

type rpcTestRequest struct {
	Method    string                     `json:"method"`
	Arguments map[string]json.RawMessage `json:"arguments"`
}

func TestRemovePreservesLocalData(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var request rpcTestRequest
		if err := json.NewDecoder(r.Body).Decode(&request); err != nil {
			t.Fatal(err)
		}
		if request.Method != "torrent-remove" {
			t.Fatalf("method = %q, want torrent-remove", request.Method)
		}
		assertIntSliceArgument(t, request, "ids", []int{17})
		var deleteLocalData bool
		if err := json.Unmarshal(request.Arguments["delete-local-data"], &deleteLocalData); err != nil {
			t.Fatal(err)
		}
		if deleteLocalData {
			t.Fatal("removing a queue entry must not delete local media")
		}
		writeRPCResponse(t, w, map[string]interface{}{})
	}))
	defer server.Close()

	if err := NewClient(server.URL, "", "", "/downloads", nil).Remove(17); err != nil {
		t.Fatal(err)
	}
}

func TestAddTorrentPausesAndDeselectsEveryFile(t *testing.T) {
	step := 0
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var request rpcTestRequest
		if err := json.NewDecoder(r.Body).Decode(&request); err != nil {
			t.Fatalf("decode request: %v", err)
		}

		switch step {
		case 0:
			if request.Method != "torrent-add" {
				t.Fatalf("method = %q, want torrent-add", request.Method)
			}
			var paused bool
			if err := json.Unmarshal(request.Arguments["paused"], &paused); err != nil || !paused {
				t.Fatalf("paused = %v, err = %v; want true", paused, err)
			}
			writeRPCResponse(t, w, map[string]interface{}{
				"torrent-added": map[string]interface{}{"id": 17, "hashString": "hash"},
			})
		case 1:
			if request.Method != "torrent-get" {
				t.Fatalf("method = %q, want torrent-get", request.Method)
			}
			writeRPCResponse(t, w, map[string]interface{}{
				"torrents": []interface{}{map[string]interface{}{
					"files": []interface{}{map[string]interface{}{}, map[string]interface{}{}, map[string]interface{}{}},
				}},
			})
		case 2:
			if request.Method != "torrent-set" {
				t.Fatalf("method = %q, want torrent-set", request.Method)
			}
			assertIntSliceArgument(t, request, "files-unwanted", []int{0, 1, 2})
			writeRPCResponse(t, w, map[string]interface{}{})
		default:
			t.Fatalf("unexpected RPC call %d: %s", step, request.Method)
		}
		step++
	}))
	defer server.Close()

	client := NewClient(server.URL, "", "", "/downloads", nil)
	if err := client.AddTorrent("metainfo", ""); err != nil {
		t.Fatalf("AddTorrent() error = %v", err)
	}
	if step != 3 {
		t.Fatalf("RPC call count = %d, want 3", step)
	}
}

func TestSelectFileMakesOnlyTargetWantedAndStartsTorrent(t *testing.T) {
	step := 0
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var request rpcTestRequest
		if err := json.NewDecoder(r.Body).Decode(&request); err != nil {
			t.Fatalf("decode request: %v", err)
		}

		switch step {
		case 0:
			if request.Method != "torrent-get" {
				t.Fatalf("method = %q, want torrent-get", request.Method)
			}
			writeRPCResponse(t, w, map[string]interface{}{
				"torrents": []interface{}{map[string]interface{}{
					"files": []interface{}{map[string]interface{}{}, map[string]interface{}{}, map[string]interface{}{}},
				}},
			})
		case 1:
			if request.Method != "torrent-set" {
				t.Fatalf("method = %q, want torrent-set", request.Method)
			}
			assertIntSliceArgument(t, request, "files-wanted", []int{1})
			assertIntSliceArgument(t, request, "files-unwanted", []int{0, 2})
			assertIntSliceArgument(t, request, "priority-high", []int{1})
			writeRPCResponse(t, w, map[string]interface{}{})
		case 2:
			if request.Method != "torrent-set" {
				t.Fatalf("method = %q, want sequential torrent-set", request.Method)
			}
			var sequential bool
			if err := json.Unmarshal(request.Arguments["sequentialDownload"], &sequential); err != nil || !sequential {
				t.Fatalf("sequentialDownload = %v, err = %v; want true", sequential, err)
			}
			writeRPCResponse(t, w, map[string]interface{}{})
		case 3:
			if request.Method != "torrent-start" {
				t.Fatalf("method = %q, want torrent-start", request.Method)
			}
			writeRPCResponse(t, w, map[string]interface{}{})
		default:
			t.Fatalf("unexpected RPC call %d: %s", step, request.Method)
		}
		step++
	}))
	defer server.Close()

	client := NewClient(server.URL, "", "", "/downloads", nil)
	if err := client.SelectFile(17, 1); err != nil {
		t.Fatalf("SelectFile() error = %v", err)
	}
	if step != 4 {
		t.Fatalf("RPC call count = %d, want 4", step)
	}
}

func TestListMapsWantedStatePerFile(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		writeRPCResponse(t, w, map[string]interface{}{
			"torrents": []interface{}{map[string]interface{}{
				"id":   4,
				"name": "season",
				"files": []interface{}{
					map[string]interface{}{"name": "season/episode-1.mkv", "length": 100, "bytesCompleted": 100},
					map[string]interface{}{"name": "season/episode-2.mkv", "length": 100, "bytesCompleted": 0},
				},
				"fileStats": []interface{}{
					map[string]interface{}{"wanted": true},
					map[string]interface{}{"wanted": false},
				},
			}},
		})
	}))
	defer server.Close()

	client := NewClient(server.URL, "", "", "/downloads", nil)
	items, err := client.List()
	if err != nil {
		t.Fatalf("List() error = %v", err)
	}
	if len(items) != 1 || len(items[0].Files) != 2 {
		t.Fatalf("unexpected torrent shape: %#v", items)
	}
	if !items[0].Files[0].Wanted || items[0].Files[1].Wanted {
		t.Fatalf("wanted states = [%v %v], want [true false]", items[0].Files[0].Wanted, items[0].Files[1].Wanted)
	}
}

func TestPrewarmBlockedVideoPathsIncludesUnselectedAndIncompleteFiles(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		writeRPCResponse(t, w, map[string]interface{}{
			"torrents": []interface{}{map[string]interface{}{
				"id":   4,
				"name": "season",
				"files": []interface{}{
					map[string]interface{}{"name": "season/complete-unselected.mkv", "length": 100, "bytesCompleted": 100},
					map[string]interface{}{"name": "season/incomplete-selected.mkv", "length": 100, "bytesCompleted": 50},
				},
				"fileStats": []interface{}{
					map[string]interface{}{"wanted": false},
					map[string]interface{}{"wanted": true},
				},
			}},
		})
	}))
	defer server.Close()

	client := NewClient(server.URL, "", "", "/downloads", nil)
	paths, err := client.PrewarmBlockedVideoPaths()
	if err != nil {
		t.Fatalf("PrewarmBlockedVideoPaths() error = %v", err)
	}
	for _, path := range []string{"season/complete-unselected.mkv", "season/incomplete-selected.mkv"} {
		if _, blocked := paths[path]; !blocked {
			t.Fatalf("path %q was not blocked from prewarm", path)
		}
	}
}

func assertIntSliceArgument(t *testing.T, request rpcTestRequest, name string, want []int) {
	t.Helper()
	var got []int
	if err := json.Unmarshal(request.Arguments[name], &got); err != nil {
		t.Fatalf("decode %s: %v", name, err)
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("%s = %v, want %v", name, got, want)
	}
}

func writeRPCResponse(t *testing.T, w http.ResponseWriter, arguments map[string]interface{}) {
	t.Helper()
	w.Header().Set("Content-Type", "application/json")
	if err := json.NewEncoder(w).Encode(map[string]interface{}{
		"result":    "success",
		"arguments": arguments,
	}); err != nil {
		t.Fatalf("encode response: %v", err)
	}
}
