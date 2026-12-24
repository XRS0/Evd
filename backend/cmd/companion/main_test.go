package main

import (
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"evd/internal/application/verifiedimport"
	"evd/internal/infrastructure/corebridge"
)

func TestVerifiedImportSettings(t *testing.T) {
	core := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/api/auth/me" {
			t.Errorf("unexpected auth route %v", r.URL.Path)
		}
		switch r.Header.Get("Authorization") {
		case "Bearer owner":
			fmt.Fprint(w, `{"user":{"id":"a"}}`)
		case "Bearer other":
			fmt.Fprint(w, `{"user":{"id":"b"}}`)
		default:
			w.WriteHeader(401)
		}
	}))
	defer core.Close()
	bridge, err := corebridge.New(core.URL, t.TempDir()+"/test.json")
	if err != nil {
		t.Fatal(err)
	}
	state := t.TempDir()
	jobs, err := verifiedimport.New(t.TempDir(), state, nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	handler := bridge.RequireAuth(browserRequests(importSettings(jobs, "a")))
	const enable = `{"enabled":true}`
	for _, tc := range []struct {
		user, origin, request string
		code                  int
		enabled               bool
	}{
		{"guest", "", enable, 401, false},
		{"other", "", enable, 403, false},
		{"owner", "https://wrong.test", enable, 403, false},
		{"owner", "", `{"enabled":true,"enabled":false}`, 400, false},
		{"owner", "", `{"enabled":null}`, 400, false},
		{"owner", "", `{"enabled":true}{}`, 400, false},
		{"owner", "https://example.test", enable, 200, true},
		{"other", "", `{"enabled":false}`, 403, true},
		{"owner", "", `{"enabled":false}`, 200, false},
	} {
		r := httptest.NewRequest("POST", "https://example.test"+endpoint, strings.NewReader(tc.request))
		if tc.origin != "" {
			r.Header.Set("Origin", tc.origin)
		}
		r.Header.Set("Authorization", "Bearer "+tc.user)
		r.Header.Set("Content-Type", "application/json")
		w := httptest.NewRecorder()
		handler.ServeHTTP(w, r)
		if w.Code != tc.code || jobs.Status().Enabled != tc.enabled {
			t.Fatalf("%+v => %d status %+v", tc, w.Code, jobs.Status())
		}
	}
}
