package transmission

import (
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"path"
	"slices"
	"strings"
	"unicode"
)

// ImportTorrent includes the entire payload in Transmission's file order.
// Complete describes the wanted selection, not the seeding ratio.
type ImportTorrent struct {
	Hash     string
	Added    int64
	Complete bool
	Files    []ImportFile
}

type ImportFile struct {
	Path   string
	Size   int64
	Wanted bool
}

type importTorrentRPC struct {
	Hash        string  `json:"hashString"`
	Added       int64   `json:"addedDate"`
	DownloadDir string  `json:"downloadDir"`
	Status      *int    `json:"status"`
	Error       *int    `json:"error"`
	ErrorString string  `json:"errorString"`
	Metadata    float64 `json:"metadataPercentComplete"`
	Done        float64 `json:"percentDone"`
	Remaining   *int64  `json:"leftUntilDone"`
	Rate        *int64  `json:"rateDownload"`
	Files       []struct {
		Name      string `json:"name"`
		Size      *int64 `json:"length"`
		Completed *int64 `json:"bytesCompleted"`
	} `json:"files"`
	Stats []struct {
		Wanted    json.RawMessage `json:"wanted"`
		Completed *int64          `json:"bytesCompleted"`
	} `json:"fileStats"`
}

func validImportHash(hash string) bool {
	if len(hash) != 40 {
		return false
	}
	_, err := hex.DecodeString(hash)
	return err == nil
}

// Validate the original name. Cleaning or stripping a prefix could make an
// unrelated path look like a local file owned by the importing torrent.
func validImportPath(name string) bool {
	if len(name) >= 2 && name[1] == ':' && (('a' <= name[0] && name[0] <= 'z') || ('A' <= name[0] && name[0] <= 'Z')) {
		return false
	}
	return fs.ValidPath(name) && name != "." && strings.TrimSpace(name) == name &&
		!strings.ContainsAny(name, "\\\uFFFD") && strings.IndexFunc(name, unicode.IsControl) == -1
}

func (item importTorrentRPC) snapshot() (ImportTorrent, error) {
	t := ImportTorrent{Hash: strings.ToLower(item.Hash), Added: item.Added, Files: make([]ImportFile, len(item.Files))}
	// Only stopped, queued-to-seed and seeding can be idle and complete.
	t.Complete = item.Added > 0 && item.Status != nil && (*item.Status == 0 || *item.Status == 5 || *item.Status == 6) &&
		item.Error != nil && *item.Error == 0 && item.ErrorString == "" && item.Metadata == 1 && item.Done == 1 &&
		item.Remaining != nil && *item.Remaining == 0 && item.Rate != nil && *item.Rate == 0 &&
		len(item.Stats) == len(item.Files)

	hasPayload := false
	seen := make(map[string]struct{}, len(item.Files))
	for i, file := range item.Files {
		if !validImportPath(file.Name) || file.Size == nil || *file.Size < 0 {
			return ImportTorrent{}, errors.New("invalid Transmission import file")
		}
		if _, duplicate := seen[file.Name]; duplicate {
			t.Complete = false
		}
		seen[file.Name] = struct{}{}
		t.Files[i] = ImportFile{Path: file.Name, Size: *file.Size}
		if i >= len(item.Stats) {
			t.Complete = false
			continue
		}
		stat := item.Stats[i]
		// Different RPC versions encode wanted as a boolean or as 0/1.
		switch string(stat.Wanted) {
		case "true", "1":
			t.Files[i].Wanted = true
			hasPayload = hasPayload || *file.Size > 0
		case "false", "0":
			continue
		default:
			t.Complete = false
			continue
		}
		if file.Completed == nil || *file.Completed != *file.Size || (stat.Completed != nil && *stat.Completed != *file.Size) {
			t.Complete = false
		}
	}
	t.Complete = t.Complete && hasPayload
	return t, nil
}

// ImportTorrents reads an unfiltered ownership snapshot. List drops non-video
// files and rounds progress, both of which are unsafe for deciding to detach.
func (c *Client) ImportTorrents() ([]ImportTorrent, error) {
	root := strings.TrimSuffix(c.DownloadDir, "/")
	if !path.IsAbs(root) || !validImportPath(root[1:]) {
		return nil, errors.New("invalid Transmission import root")
	}
	resp, err := c.request("torrent-get", map[string]any{
		"fields": []string{"hashString", "addedDate", "downloadDir", "status", "error", "errorString",
			"metadataPercentComplete", "percentDone", "leftUntilDone", "rateDownload", "files", "fileStats"},
	})
	if err != nil {
		return nil, err
	}
	var args struct {
		Torrents []importTorrentRPC `json:"torrents"`
	}
	if err := json.Unmarshal(resp.Arguments, &args); err != nil {
		return nil, fmt.Errorf("decode Transmission import snapshot: %w", err)
	}
	if args.Torrents == nil {
		return nil, errors.New("Transmission omitted the torrent list")
	}
	seen := make(map[string]struct{}, len(args.Torrents))
	items := make([]ImportTorrent, 0, len(args.Torrents))
	for _, row := range args.Torrents {
		if !validImportHash(row.Hash) || strings.TrimSuffix(row.DownloadDir, "/") != root || row.Files == nil {
			return nil, errors.New("invalid Transmission import identity, root or file list")
		}
		item, err := row.snapshot()
		if err != nil {
			return nil, err
		}
		if _, duplicate := seen[item.Hash]; duplicate {
			return nil, errors.New("duplicate Transmission import hash")
		}
		seen[item.Hash] = struct{}{}
		items = append(items, item)
	}
	return items, nil
}

// DetachImport never deletes payload data. Transmission has no atomic
// compare-and-remove, so verify ownership both before and after the RPC.
func (c *Client) DetachImport(t ImportTorrent) error {
	if !t.Complete || t.Added <= 0 || !validImportHash(t.Hash) || len(t.Files) == 0 {
		return errors.New("invalid or incomplete Transmission import")
	}
	t.Hash = strings.ToLower(t.Hash)
	paths := make(map[string]struct{}, len(t.Files))
	for _, file := range t.Files {
		paths[file.Path] = struct{}{}
	}
	verify := func(mustExist bool) error {
		items, err := c.ImportTorrents()
		if err != nil {
			return err
		}
		found := false
		for _, item := range items {
			if item.Hash == t.Hash {
				if !mustExist || !item.Complete || item.Added != t.Added || !slices.Equal(item.Files, t.Files) {
					return errors.New("Transmission import changed or is still attached")
				}
				found = true
				continue
			}
			if len(item.Files) == 0 {
				return errors.New("Transmission file ownership is unknown")
			}
			for _, file := range item.Files {
				if _, conflict := paths[file.Path]; conflict {
					return errors.New("another torrent references an import file")
				}
			}
		}
		if mustExist && !found {
			return errors.New("Transmission import disappeared before detach")
		}
		return nil
	}
	if err := verify(true); err != nil {
		return err
	}
	if _, err := c.request("torrent-remove", map[string]any{
		"ids": []string{t.Hash}, "delete-local-data": false,
	}); err != nil {
		return err
	}
	return verify(false)
}
