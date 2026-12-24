package main

import (
	"encoding/json"
	"evd/internal/infrastructure/youtubeclient"
	httptransport "evd/internal/transport/http"
	"io"
	"mime"
	"net/http"
)

func youtubeImport(client *youtubeclient.Client, preview bool) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		if r.Method != http.MethodPost {
			w.Header().Set("Allow", "POST")
			http.Error(w, "Method not allowed", 405)
			return
		}
		if !httptransport.SameOriginRequest(r) {
			http.Error(w, "Forbidden", 403)
			return
		}
		if typ, _, err := mime.ParseMediaType(r.Header.Get("Content-Type")); err != nil || typ != "application/json" || len(r.Header.Values("Content-Type")) != 1 {
			http.Error(w, "Expected JSON", 415)
			return
		}
		dec := json.NewDecoder(http.MaxBytesReader(w, r.Body, 8192))
		dec.DisallowUnknownFields()
		var input youtubeclient.Import
		if dec.Decode(&input) != nil || dec.Decode(new(any)) != io.EOF {
			http.Error(w, "Invalid request", 400)
			return
		}
		status, body := client.Import(r.Context(), input, preview)
		if body == nil {
			body = map[string]string{"error": "Загрузчик YouTube временно недоступен. Повторите попытку позже."}
		}
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(status)
		_ = json.NewEncoder(w).Encode(body)
	})
}
