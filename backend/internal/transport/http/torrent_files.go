package http

import (
	"encoding/json"
	"errors"
	"io"
	"net/http"

	"evd/internal/domain/torrent"
)

type torrentFileSelector interface {
	Enabled() bool
	SelectFiles(id int, fileIndexes []int) error
}

// TorrentFilesHandler serves the same selection command behind core or product authentication.
func TorrentFilesHandler(service torrentFileSelector) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			w.Header().Set("Allow", http.MethodPost)
			w.WriteHeader(http.StatusMethodNotAllowed)
			return
		}
		if !service.Enabled() {
			http.Error(w, "Transmission не настроен.", http.StatusServiceUnavailable)
			return
		}
		var payload struct {
			TorrentID   int    `json:"torrentId"`
			FileIndexes []*int `json:"fileIndexes"`
		}
		decoder := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<20))
		decoder.DisallowUnknownFields()
		if decoder.Decode(&payload) != nil || decoder.Decode(new(any)) != io.EOF {
			http.Error(w, "Некорректный запрос выбора файлов.", http.StatusBadRequest)
			return
		}
		// JSON null decoded into an int would silently select the first file.
		indexes := make([]int, len(payload.FileIndexes))
		for i, index := range payload.FileIndexes {
			if index == nil {
				http.Error(w, "Некорректный номер файла.", http.StatusBadRequest)
				return
			}
			indexes[i] = *index
		}
		err := service.SelectFiles(payload.TorrentID, indexes)
		switch {
		case errors.Is(err, torrent.ErrInvalidSelection), errors.Is(err, torrent.ErrTorrentNotFound):
			http.Error(w, "Выберите видео из текущего списка файлов торрента.", http.StatusBadRequest)
		case err != nil:
			http.Error(w, "Transmission не подтвердил запуск загрузки. Обновите очередь.", http.StatusBadGateway)
		default:
			writeJSON(w, map[string]string{"status": "downloading"})
		}
	})
}
