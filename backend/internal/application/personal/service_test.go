package personal

import (
	"bytes"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"sync"
	"testing"
)

func boolValue(value bool) *bool { return &value }

func progress(id, path string, at int64, position float64) Operation {
	return Operation{ID: id, At: at, Type: "progress", Entry: &HistoryEntry{Path: path, Title: path, CurrentTime: position, Duration: 100, LastWatchedAt: at}}
}

func testService(t *testing.T) *Service {
	t.Helper()
	service, err := NewService(filepath.Join(t.TempDir(), "personal"))
	if err != nil {
		t.Fatal(err)
	}
	return service
}

func apply(t *testing.T, service *Service, account string, operations ...Operation) Snapshot {
	t.Helper()
	snapshot, err := service.Apply(account, operations)
	if err != nil {
		t.Fatal(err)
	}
	return snapshot
}

func entryFor(t *testing.T, snapshot Snapshot, path string) HistoryEntry {
	t.Helper()
	for _, entry := range snapshot.History {
		if entry.Path == path {
			return entry
		}
	}
	t.Fatalf("missing history %q in %+v", path, snapshot)
	return HistoryEntry{}
}

func TestTwoDevicesMergeWithoutReplacingUnrelatedEntries(t *testing.T) {
	service := testService(t)
	apply(t, service, "account", progress("device-a", "a.mp4", 100, 10))
	apply(t, service, "account", progress("device-b", "b.mp4", 200, 20))
	stale := progress("stale-a", "a.mp4", 90, 3)
	snapshot := apply(t, service, "account", stale,
		Operation{ID: "bootstrap", At: 500, Type: "merge", History: []HistoryEntry{{Path: "c.mp4", Title: "C", CurrentTime: 30, Duration: 100, LastWatchedAt: 150}}})
	if len(snapshot.History) != 3 || entryFor(t, snapshot, "a.mp4").CurrentTime != 10 || entryFor(t, snapshot, "b.mp4").CurrentTime != 20 {
		t.Fatalf("device merge lost or rolled back history: %+v", snapshot)
	}
	newer := progress("device-b-a", "a.mp4", 600, 60)
	snapshot = apply(t, service, "account", newer)
	replayed := apply(t, service, "account", newer)
	if !reflect.DeepEqual(snapshot, replayed) || entryFor(t, replayed, "a.mp4").CurrentTime != 60 {
		t.Fatalf("retry changed committed snapshot: before=%+v after=%+v", snapshot, replayed)
	}
	reopened, err := NewService(service.dir)
	if err != nil {
		t.Fatal(err)
	}
	loaded, err := reopened.Snapshot("account")
	if err != nil || !reflect.DeepEqual(snapshot, loaded) {
		t.Fatalf("restart changed merged state: %+v, %v", loaded, err)
	}
}

func TestWatchedStateHasIndependentOrderingFromPositions(t *testing.T) {
	service := testService(t)
	apply(t, service, "account", progress("initial", "movie", 100, 10),
		Operation{ID: "mark", At: 200, Type: "watched", Path: "movie", Completed: boolValue(true)})
	ordinary := progress("playing", "movie", 300, 30)
	ordinary.Entry.Completed = boolValue(false)
	snapshot := apply(t, service, "account", ordinary)
	entry := entryFor(t, snapshot, "movie")
	if entry.Completed == nil || !*entry.Completed || entry.CurrentTime != 30 {
		t.Fatalf("progress erased explicit watched state: %+v", entry)
	}
	unmark := Operation{ID: "unmark", At: 500, Type: "watched", Path: "movie", Completed: boolValue(false)}
	olderFinish := progress("old-finish", "movie", 450, 100)
	olderFinish.Entry.Completed = boolValue(true)
	snapshot = apply(t, service, "account", unmark, olderFinish,
		Operation{ID: "stale-import", At: 900, Type: "merge", History: []HistoryEntry{{Path: "movie", Title: "Movie", CurrentTime: 5, Duration: 100, LastWatchedAt: 250, Completed: boolValue(true)}}})
	entry = entryFor(t, snapshot, "movie")
	if entry.Completed == nil || *entry.Completed || entry.CurrentTime != 100 {
		t.Fatalf("older finish/import undid explicit unmark: %+v", entry)
	}
	finish := progress("actual-new-finish", "movie", 600, 100)
	finish.Entry.Completed = boolValue(true)
	entry = entryFor(t, apply(t, service, "account", finish), "movie")
	if entry.Completed == nil || !*entry.Completed {
		t.Fatalf("actual newer completion did not finish: %+v", entry)
	}
	// Explicit operation state wins over a contradictory embedded entry.
	contradictory := progress("manual-entry", "movie", 700, 70).Entry
	contradictory.Completed = boolValue(true)
	entry = entryFor(t, apply(t, service, "account", Operation{ID: "explicit-unmark", At: 700, Type: "watched", Entry: contradictory, Completed: boolValue(false)}), "movie")
	if entry.Completed == nil || *entry.Completed {
		t.Fatalf("entry completion overrode watched operation: %+v", entry)
	}
}

func TestClearAndRemovalTombstonesSurviveStaleImportAndRestart(t *testing.T) {
	service := testService(t)
	apply(t, service, "account", progress("old", "old", 100, 10),
		Operation{ID: "save", At: 100, Type: "later", Path: "saved", Enabled: boolValue(true)},
		Operation{ID: "clear", At: 300, Type: "clear_history"},
		Operation{ID: "remove", At: 300, Type: "later", Path: "removed", Enabled: boolValue(false)})
	service, err := NewService(service.dir)
	if err != nil {
		t.Fatal(err)
	}
	snapshot := apply(t, service, "account", progress("stale-progress", "old", 200, 20),
		Operation{ID: "late-import", At: 1000, Type: "merge", History: []HistoryEntry{{Path: "old", Title: "Old", LastWatchedAt: 250}}, WatchLater: []string{"saved", "removed", "new-import"}},
		progress("new-activity", "fresh", 400, 40))
	if snapshot.HistoryClearedAt != 300 || len(snapshot.History) != 1 || snapshot.History[0].Path != "fresh" ||
		!reflect.DeepEqual(snapshot.WatchLater, []string{"new-import", "saved"}) {
		t.Fatalf("stale device resurrected cleared/removed data: %+v", snapshot)
	}
	// A real later action may re-add; an older explicit action cannot undo it.
	snapshot = apply(t, service, "account",
		Operation{ID: "re-add", At: 1100, Type: "later", Path: "removed", Enabled: boolValue(true)},
		Operation{ID: "stale-remove", At: 400, Type: "later", Path: "removed", Enabled: boolValue(false)},
		Operation{ID: "clear-again", At: 500, Type: "clear_history"})
	if len(snapshot.History) != 0 || !reflect.DeepEqual(snapshot.WatchLater, []string{"new-import", "removed", "saved"}) {
		t.Fatalf("clear affected later list or stale removal won: %+v", snapshot)
	}
	// A queued explicit removal predating a first import is still authoritative;
	// import.at is only bootstrap time, not when the item was saved.
	snapshot = apply(t, service, "account", Operation{ID: "queued-removal", At: 50, Type: "later", Path: "new-import", Enabled: boolValue(false)})
	if !reflect.DeepEqual(snapshot.WatchLater, []string{"removed", "saved"}) {
		t.Fatalf("bootstrap timestamp beat explicit removal: %+v", snapshot)
	}
}

func TestPersistenceFailureDoesNotAcknowledgeDataOrOperationID(t *testing.T) {
	service := testService(t)
	before := apply(t, service, "account", progress("existing", "existing", 100, 10))
	path, _, err := service.account("account")
	if err != nil {
		t.Fatal(err)
	}
	original, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	persist := service.persist
	service.persist = func(string, document) error { return errors.New("disk full") }
	pending := progress("retryable", "pending", 200, 20)
	if _, err := service.Apply("account", []Operation{pending}); err == nil {
		t.Fatal("failed persistence was acknowledged")
	}
	after, err := service.Snapshot("account")
	if err != nil || !reflect.DeepEqual(before, after) {
		t.Fatalf("failed write advanced authoritative state: %+v, %v", after, err)
	}
	data, err := os.ReadFile(path)
	if err != nil || !bytes.Equal(original, data) {
		t.Fatalf("failed commit changed durable state: %v", err)
	}
	service.persist = persist
	retried := apply(t, service, "account", pending)
	if retried.Revision != before.Revision+1 || len(retried.History) != 2 {
		t.Fatalf("failed write consumed operation ID: %+v", retried)
	}
}

func TestConcurrentDevicesAndAccountsStayIsolatedAndPrivate(t *testing.T) {
	service := testService(t)
	var workers sync.WaitGroup
	failures := make(chan error, 3)
	for device := 0; device < 3; device++ {
		workers.Add(1)
		go func(device int) {
			defer workers.Done()
			account := "shared"
			if device == 2 {
				account = "../../other-account"
			}
			for i := 0; i < 10; i++ {
				id := fmt.Sprintf("device-%d-%d", device, i)
				if _, err := service.Apply(account, []Operation{progress(id, id, int64(i+1), float64(i))}); err != nil {
					failures <- err
					return
				}
			}
		}(device)
	}
	workers.Wait()
	close(failures)
	for err := range failures {
		t.Fatal(err)
	}
	shared, err := service.Snapshot("shared")
	if err != nil || len(shared.History) != 20 {
		t.Fatalf("device updates lost: %+v, %v", shared, err)
	}
	other, err := service.Snapshot("../../other-account")
	if err != nil || len(other.History) != 10 {
		t.Fatalf("account isolation failed: %+v, %v", other, err)
	}
	anonymous, err := service.Snapshot("new-account")
	if err != nil || len(anonymous.History) != 0 || len(anonymous.WatchLater) != 0 || anonymous.Revision != 0 {
		t.Fatalf("new account inherited data: %+v, %v", anonymous, err)
	}
	if _, err := service.Apply("", []Operation{progress("spoof", "secret", 100, 1)}); !errors.Is(err, ErrUnauthenticated) {
		t.Fatalf("anonymous write accepted: %v", err)
	}
	files, err := os.ReadDir(service.dir)
	if err != nil || len(files) != 2 {
		t.Fatalf("account identity escaped hashed private files: %v, %v", files, err)
	}
	info, err := os.Stat(service.dir)
	if err != nil || info.Mode().Perm() != 0700 {
		t.Fatalf("unsafe account directory permissions: %v, %v", info, err)
	}
	for _, file := range files {
		info, err := file.Info()
		if err != nil || info.Mode().Perm() != 0600 {
			t.Fatalf("unsafe account file permissions: %v, %v", info, err)
		}
	}
}

func TestHistoryBoundAndInvalidBatchAreAtomic(t *testing.T) {
	service := testService(t)
	operations := make([]Operation, MaxHistory)
	for i := range operations {
		operations[i] = progress(fmt.Sprintf("id-%d", i), fmt.Sprintf("movie-%d", i), int64(i+1), float64(i))
	}
	apply(t, service, "account", operations...)
	snapshot := apply(t, service, "account", progress("newest", "newest", 1000, 50))
	if len(snapshot.History) != MaxHistory || snapshot.History[0].Path != "newest" {
		t.Fatalf("history cap discarded newest entry: %+v", snapshot)
	}
	for _, entry := range snapshot.History {
		if entry.Path == "movie-0" {
			t.Fatal("oldest history entry was not evicted")
		}
	}
	invalid := []Operation{progress("valid-in-bad-batch", "not-committed", 1001, 1), {ID: "bad", At: 1001, Type: "not-supported"}}
	if _, err := service.Apply("account", invalid); !errors.Is(err, ErrInvalid) {
		t.Fatalf("invalid batch accepted: %v", err)
	}
	after, err := service.Snapshot("account")
	if err != nil || !reflect.DeepEqual(snapshot, after) {
		t.Fatalf("invalid batch partially committed: %+v, %v", after, err)
	}
}

func TestEqualMillisecondPositionsConvergeAndExplicitWatchedWins(t *testing.T) {
	first := testService(t)
	second := testService(t)
	a := progress("a", "movie", 100, 10)
	b := progress("b", "movie", 100, 20)
	finish := progress("finish", "movie", 200, 100)
	finish.Entry.Completed = boolValue(true)
	unmark := Operation{ID: "unmark", At: 200, Type: "watched", Path: "movie", Completed: boolValue(false)}
	left := apply(t, first, "account", a, b, finish, unmark)
	right := apply(t, second, "account", b, a, unmark, finish)
	if !reflect.DeepEqual(left, right) || *entryFor(t, left, "movie").Completed {
		t.Fatalf("arrival order changed equal-time state: left=%+v right=%+v", left, right)
	}
}

func TestForgetBlocksStaleDevicesAndAllowsNewActivityPerAccount(t *testing.T) {
	service := testService(t)
	for _, account := range []string{"account-a", "account-b"} {
		apply(t, service, account, progress("initial", "deleted.mp4", 100, 10),
			Operation{ID: "saved", At: 100, Type: "later", Path: "deleted.mp4", Enabled: boolValue(true)})
	}
	apply(t, service, "account-a", Operation{ID: "deleted", At: 300, Type: "forget", Path: "deleted.mp4"})
	service, err := NewService(service.dir)
	if err != nil {
		t.Fatal(err)
	}
	stale := progress("delayed-progress", "deleted.mp4", 250, 25)
	tied := progress("same-millisecond", "deleted.mp4", 300, 30)
	snapshot := apply(t, service, "account-a", stale, tied,
		Operation{ID: "delayed-mark", At: 250, Type: "watched", Path: "deleted.mp4", Completed: boolValue(true)},
		Operation{ID: "delayed-save", At: 250, Type: "later", Path: "deleted.mp4", Enabled: boolValue(true)},
		Operation{ID: "tied-save", At: 300, Type: "later", Path: "deleted.mp4", Enabled: boolValue(true)},
		Operation{ID: "stale-import", At: 1000, Type: "merge", History: []HistoryEntry{{Path: "deleted.mp4", Title: "Deleted", LastWatchedAt: 200, Completed: boolValue(true)}}, WatchLater: []string{"deleted.mp4"}})
	if len(snapshot.History) != 0 || len(snapshot.WatchLater) != 0 || snapshot.HistoryClearedAt != 0 {
		t.Fatalf("stale device restored forgotten media or cleared unrelated history: %+v", snapshot)
	}
	other, err := service.Snapshot("account-b")
	if err != nil || len(other.History) != 1 || len(other.WatchLater) != 1 {
		t.Fatalf("forget leaked across accounts: %+v, %v", other, err)
	}
	// Re-uploading a filename and genuinely watching/saving after deletion is
	// allowed; retain the tombstone so an old device still cannot roll it back.
	snapshot = apply(t, service, "account-a", progress("new-watch", "deleted.mp4", 350, 35),
		Operation{ID: "new-save", At: 360, Type: "later", Path: "deleted.mp4", Enabled: boolValue(true)})
	if len(snapshot.History) != 1 || len(snapshot.WatchLater) != 1 || snapshot.History[0].CurrentTime != 35 || snapshot.History[0].Completed != nil {
		t.Fatalf("genuine new activity could not recreate clean state: %+v", snapshot)
	}
	wrappedOldPosition := progress("old-entry-new-envelope", "deleted.mp4", 2000, 20)
	wrappedOldPosition.Entry.LastWatchedAt = 200
	snapshot = apply(t, service, "account-a", wrappedOldPosition,
		Operation{ID: "older-delete", At: 200, Type: "forget", Path: "deleted.mp4"},
		Operation{ID: "old-import-again", At: 2000, Type: "merge", History: []HistoryEntry{{Path: "deleted.mp4", Title: "Old", CurrentTime: 99, LastWatchedAt: 299}}, WatchLater: []string{"deleted.mp4"}})
	if len(snapshot.History) != 1 || len(snapshot.WatchLater) != 1 || snapshot.History[0].CurrentTime != 35 {
		t.Fatalf("forgotten-path tombstone was lost after recreation: %+v", snapshot)
	}
}

func TestDelayedForgetPreservesNewerActivityWithoutOldCompletion(t *testing.T) {
	service := testService(t)
	apply(t, service, "account", progress("old-watch", "movie", 100, 10),
		Operation{ID: "old-mark", At: 200, Type: "watched", Path: "movie", Completed: boolValue(true)},
		progress("reuploaded-watch", "movie", 400, 40),
		Operation{ID: "reuploaded-save", At: 400, Type: "later", Path: "movie", Enabled: boolValue(true)})
	snapshot := apply(t, service, "account", Operation{ID: "delayed-delete", At: 300, Type: "forget", Path: "movie"})
	entry := entryFor(t, snapshot, "movie")
	if entry.CurrentTime != 40 || entry.Completed != nil || len(snapshot.WatchLater) != 1 {
		t.Fatalf("delayed forget discarded newer activity or kept pre-delete completion: %+v", snapshot)
	}
}
