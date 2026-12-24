package transmission

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"reflect"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
)

const importHash = "0123456789abcdef0123456789abcdef01234567"

func importRow() map[string]any {
	return map[string]any{
		"hashString": strings.ToUpper(importHash), "addedDate": 1717558821, "downloadDir": "/downloads/",
		"metadataPercentComplete": 1, "percentDone": 1, "leftUntilDone": 0, "rateDownload": 0,
		"error": 0, "status": 6, "isFinished": false,
		"files": []map[string]any{
			{"name": "Сезон/01.mkv", "length": 9007199254740993, "bytesCompleted": 9007199254740993},
			{"name": "Сезон/02.mp4", "length": 1000000, "bytesCompleted": 1000000},
			{"name": "Сезон/info.txt", "length": 128, "bytesCompleted": 0},
		},
		"fileStats": []map[string]any{{"wanted": true, "bytesCompleted": 9007199254740993}, {"wanted": 1, "bytesCompleted": 1000000}, {"wanted": 0}},
	}
}

func expectedImport() ImportTorrent {
	return ImportTorrent{Hash: importHash, Added: 1717558821, Complete: true, Files: []ImportFile{
		{Path: "Сезон/01.mkv", Size: 9007199254740993, Wanted: true},
		{Path: "Сезон/02.mp4", Size: 1000000, Wanted: true},
		{Path: "Сезон/info.txt", Size: 128},
	}}
}

type importReply struct {
	method string
	args   map[string]any
}

func importList(rows ...map[string]any) importReply {
	if rows == nil {
		rows = []map[string]any{}
	}
	return importReply{"torrent-get", map[string]any{"torrents": rows}}
}

var detached = importReply{"torrent-remove", map[string]any{}}

func importRPC(t *testing.T, replies ...importReply) *Client {
	t.Helper()
	var calls atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var request rpcTestRequest
		if err := json.NewDecoder(r.Body).Decode(&request); err != nil {
			t.Error(err)
			return
		}
		i := int(calls.Add(1)) - 1
		if i >= len(replies) || request.Method != replies[i].method {
			t.Errorf("unexpected RPC %d: %s", i, request.Method)
			http.Error(w, "unexpected call", http.StatusBadRequest)
			return
		}
		switch request.Method {
		case "torrent-get":
			var fields []string
			if len(request.Arguments) != 1 || json.Unmarshal(request.Arguments["fields"], &fields) != nil {
				t.Errorf("expected a full torrent list, got %v", request.Arguments)
			}
			for _, key := range []string{"files", "fileStats", "status", "addedDate", "hashString", "downloadDir", "metadataPercentComplete", "percentDone", "leftUntilDone", "rateDownload", "error"} {
				if !slices.Contains(fields, key) {
					t.Errorf("missing field %s", key)
				}
			}
		case "torrent-remove":
			var ids []string
			if len(request.Arguments) != 2 || string(request.Arguments["delete-local-data"]) != "false" ||
				json.Unmarshal(request.Arguments["ids"], &ids) != nil || !slices.Equal(ids, []string{importHash}) {
				t.Errorf("unsafe detach %v", request.Arguments)
			}
		}
		if replies[i].args == nil {
			http.Error(w, "unavailable", http.StatusServiceUnavailable)
			return
		}
		if err := json.NewEncoder(w).Encode(map[string]any{"result": "success", "arguments": replies[i].args}); err != nil {
			t.Error(err)
		}
	}))
	t.Cleanup(func() {
		server.Close()
		if got := int(calls.Load()); got != len(replies) {
			t.Errorf("got %d calls, want %d", got, len(replies))
		}
	})
	return NewClient(server.URL, "", "", "/downloads", nil)
}

func TestImportTorrentsIncludesUnwantedAndNonVideoFiles(t *testing.T) {
	for _, status := range []int{0, 5, 6} {
		row := importRow()
		row["status"] = status
		items, err := importRPC(t, importList(row)).ImportTorrents()
		if err != nil || !reflect.DeepEqual(items, []ImportTorrent{expectedImport()}) {
			t.Fatalf("status %d: %#v, %v", status, items, err)
		}
	}
}

func TestImportRejectsAmbiguousCompletion(t *testing.T) {
	cases := map[string]func(map[string]any){
		"rounded progress":   func(r map[string]any) { r["percentDone"] = 0.999999 },
		"missing metadata":   func(r map[string]any) { delete(r, "metadataPercentComplete") },
		"magnet":             func(r map[string]any) { r["metadataPercentComplete"] = 0.9 },
		"error":              func(r map[string]any) { r["error"] = 2 },
		"unknown error":      func(r map[string]any) { delete(r, "error") },
		"unknown status":     func(r map[string]any) { delete(r, "status") },
		"remaining bytes":    func(r map[string]any) { r["leftUntilDone"] = 1 },
		"receiving data":     func(r map[string]any) { r["rateDownload"] = 1 },
		"one missing byte":   func(r map[string]any) { r["files"].([]map[string]any)[0]["bytesCompleted"] = 9007199254740992 },
		"unknown byte count": func(r map[string]any) { delete(r["files"].([]map[string]any)[1], "bytesCompleted") },
		"mismatched stats":   func(r map[string]any) { r["fileStats"].([]map[string]any)[1]["bytesCompleted"] = 100 },
		"missing stats":      func(r map[string]any) { delete(r, "fileStats") },
		"missing wanted":     func(r map[string]any) { delete(r["fileStats"].([]map[string]any)[2], "wanted") },
		"short stats":        func(r map[string]any) { r["fileStats"] = r["fileStats"].([]map[string]any)[:2] },
		"no selection": func(r map[string]any) {
			for _, stat := range r["fileStats"].([]map[string]any) {
				stat["wanted"] = false
			}
		},
		"selected unfinished text": func(r map[string]any) { r["fileStats"].([]map[string]any)[2]["wanted"] = true },
		"unknown added":            func(r map[string]any) { delete(r, "addedDate") },
		"duplicate path":           func(r map[string]any) { r["files"].([]map[string]any)[1]["name"] = "Сезон/01.mkv" },
	}
	for _, status := range []int{1, 2, 3, 4, 7} {
		status := status
		cases[mapStatus(status)] = func(r map[string]any) { r["status"] = status }
	}
	for name, change := range cases {
		t.Run(name, func(t *testing.T) {
			row := importRow()
			change(row)
			items, err := importRPC(t, importList(row)).ImportTorrents()
			if err != nil || len(items) != 1 || items[0].Complete || len(items[0].Files) != 3 {
				t.Fatalf("expected all owned paths and incomplete selection: %#v, %v", items, err)
			}
		})
	}
}

func TestImportFailsClosedOnUnknownPathsAndMissingLists(t *testing.T) {
	for _, name := range []string{"", "/absolute.mp4", "../bad", "sub/../ok", "sub//ok", "sub/./ok", "C:/bad", "dir\\bad", "bad\x00.txt", " https://host/file.txt"} {
		row := importRow()
		row["files"].([]map[string]any)[2]["name"] = name
		if _, err := importRPC(t, importList(row)).ImportTorrents(); err == nil {
			t.Errorf("accepted name %q", name)
		}
	}
	for _, root := range []string{"", "/", "/download", "/downloads/other", "/tmp/../downloads"} {
		row := importRow()
		row["downloadDir"] = root
		if _, err := importRPC(t, importList(row)).ImportTorrents(); err == nil {
			t.Errorf("accepted root %q", root)
		}
	}
	row := importRow()
	delete(row, "files")
	for _, reply := range []importReply{importList(row), importList(importRow(), importRow()), {"torrent-get", map[string]any{}}, {"torrent-get", map[string]any{"torrents": nil}}} {
		if _, err := importRPC(t, reply).ImportTorrents(); err == nil {
			t.Error("accepted incomplete ownership data")
		}
	}
}

func TestDetachImportVerifiesFullOwnershipBeforeAndAfter(t *testing.T) {
	other := importRow()
	other["hashString"] = strings.Repeat("b", 40)
	for _, file := range other["files"].([]map[string]any) {
		file["name"] = "other/" + file["name"].(string)
	}
	if err := importRPC(t, importList(importRow(), other), detached, importList(other)).DetachImport(expectedImport()); err != nil {
		t.Fatal(err)
	}
	if err := importRPC(t, importList(importRow()), detached, importList()).DetachImport(expectedImport()); err != nil {
		t.Fatal(err)
	}
	conflict := importRow()
	conflict["hashString"] = strings.Repeat("c", 40)
	conflict["status"] = 4
	conflict["files"].([]map[string]any)[0]["name"] = "unrelated/a.mp4"
	conflict["files"].([]map[string]any)[1]["name"] = "unrelated/b.mp4"
	for name, replies := range map[string][]importReply{
		"prior conflict on unwanted text": {importList(importRow(), conflict)},
		"new conflict on unwanted text":   {importList(importRow()), detached, importList(conflict)},
		"not removed":                     {importList(importRow()), detached, importList(importRow())},
		"failed remove":                   {importList(importRow()), {"torrent-remove", nil}},
		"no verification":                 {importList(importRow()), detached, {"torrent-get", nil}},
		"empty arguments":                 {importList(importRow()), detached, {"torrent-get", map[string]any{}}},
		"disappeared":                     {importList()},
	} {
		t.Run(name, func(t *testing.T) {
			if err := importRPC(t, replies...).DetachImport(expectedImport()); err == nil {
				t.Error("accepted unverified detach")
			}
		})
	}
}

func TestDetachImportRejectsChangedSelectionOrIdentity(t *testing.T) {
	for name, change := range map[string]func(*ImportTorrent){
		"hash":   func(t *ImportTorrent) { t.Hash = strings.Repeat("a", 40) },
		"added":  func(t *ImportTorrent) { t.Added++ },
		"name":   func(t *ImportTorrent) { t.Files[0].Path = "another.mkv" },
		"size":   func(t *ImportTorrent) { t.Files[1].Size++ },
		"wanted": func(t *ImportTorrent) { t.Files[1].Wanted = false },
		"order":  func(t *ImportTorrent) { t.Files[1], t.Files[0] = t.Files[0], t.Files[1] },
		"length": func(t *ImportTorrent) { t.Files = t.Files[:2] },
	} {
		t.Run(name, func(t *testing.T) {
			item := expectedImport()
			change(&item)
			if err := importRPC(t, importList(importRow())).DetachImport(item); err == nil {
				t.Error("accepted changed payload")
			}
		})
	}
	row := importRow()
	row["status"] = 2
	if err := importRPC(t, importList(row)).DetachImport(expectedImport()); err == nil {
		t.Error("detached a torrent during verification")
	}
	for _, hash := range []string{"", "recently-active", "17", strings.Repeat("0", 39), strings.Repeat("x", 40), importHash + " "} {
		item := expectedImport()
		item.Hash = hash
		if err := importRPC(t).DetachImport(item); err == nil {
			t.Errorf("accepted hash %q", hash)
		}
	}
}
