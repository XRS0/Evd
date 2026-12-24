package corebridge

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strings"
	"time"
)

func (b *Bridge) serveEvents(w http.ResponseWriter, r *http.Request, roomID string) {
	if _, ok := w.(http.Flusher); !ok {
		http.Error(w, "Streaming unsupported", http.StatusInternalServerError)
		return
	}
	ctx, cancel := context.WithCancel(r.Context())
	defer cancel()
	updates, unsubscribe := b.policies.subscribe(roomID)
	defer unsubscribe()
	request := b.upstreamRequest(ctx, r, http.MethodGet, "/api/watch-hubs/"+roomID+"/events")
	request.Header.Set("Accept", "text/event-stream")
	response, err := b.client.Do(request)
	if err != nil {
		writeUpstreamError(w, ctx, err)
		return
	}
	if response.StatusCode != http.StatusOK {
		defer response.Body.Close()
		// An error body is not a stream and must not hold an unauthorized request open.
		timer := time.AfterFunc(authTimeout, func() { cancel(); _ = response.Body.Close() })
		defer timer.Stop()
		w.Header().Set("Content-Type", response.Header.Get("Content-Type"))
		w.WriteHeader(response.StatusCode)
		_, _ = io.Copy(w, io.LimitReader(response.Body, maxControlBytes))
		return
	}
	if !strings.HasPrefix(response.Header.Get("Content-Type"), "text/event-stream") {
		_ = response.Body.Close()
		http.Error(w, "Invalid core event stream", http.StatusBadGateway)
		return
	}

	// There is exactly one reader and one writer per subscription. Frames cross an
	// unbuffered channel; canceling and closing the upstream body releases either wait.
	frames := make(chan []byte)
	readDone := make(chan struct{})
	go func() {
		defer close(readDone)
		defer close(frames)
		readSSEFrames(ctx, response.Body, frames)
	}()
	defer func() {
		cancel()
		_ = response.Body.Close()
		<-readDone
	}()

	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("Cache-Control", "no-cache, no-transform")
	w.Header().Set("X-Accel-Buffering", "no")
	controller := http.NewResponseController(w)
	defer controller.SetWriteDeadline(time.Time{})
	writeFrame := func(frame []byte) error {
		if err := controller.SetWriteDeadline(time.Now().Add(5 * time.Second)); err != nil && !errors.Is(err, http.ErrNotSupported) {
			return err
		}
		if _, err := w.Write(frame); err != nil {
			return err
		}
		return controller.Flush()
	}
	writeCoreFrame := func(frame []byte) error {
		decorated, err := b.decorateSSEFrame(frame)
		if err != nil {
			return err
		}
		return writeFrame(decorated)
	}

	// Core's initial room_state carries its real viewerId. Always relay it before
	// injecting a product event, even when a policy changes during connection setup.
	select {
	case <-ctx.Done():
		return
	case first, open := <-frames:
		if !open || writeCoreFrame(first) != nil {
			return
		}
	}
	for {
		select {
		case <-ctx.Done():
			return
		case frame, open := <-frames:
			if !open || writeCoreFrame(frame) != nil {
				return
			}
		case <-updates:
			hub, err := b.currentHub(r.WithContext(ctx), roomID)
			if err != nil {
				return
			}
			applyPolicy(hub, b.policies.get(roomID))
			payload, err := json.Marshal(map[string]interface{}{"type": "policy", "hub": hub})
			if err != nil {
				return
			}
			frame := append([]byte("data: "), payload...)
			frame = append(frame, '\n', '\n')
			if writeFrame(frame) != nil {
				return
			}
		}
	}
}

func readSSEFrames(ctx context.Context, body io.Reader, frames chan<- []byte) {
	scanner := bufio.NewScanner(body)
	scanner.Buffer(make([]byte, 4096), maxSnapshotBytes)
	var frame bytes.Buffer
	for scanner.Scan() {
		line := scanner.Bytes()
		if frame.Len()+len(line)+1 > maxSnapshotBytes {
			return
		}
		_, _ = frame.Write(line)
		_ = frame.WriteByte('\n')
		if len(line) != 0 {
			continue
		}
		payload := frame.Bytes()
		frame = bytes.Buffer{}
		select {
		case <-ctx.Done():
			return
		case frames <- payload:
		}
	}
}

func (b *Bridge) decorateSSEFrame(frame []byte) ([]byte, error) {
	lines := bytes.Split(frame, []byte{'\n'})
	var data bytes.Buffer
	for _, line := range lines {
		if !bytes.HasPrefix(line, []byte("data:")) {
			continue
		}
		value := bytes.TrimPrefix(line[5:], []byte(" "))
		if data.Len() != 0 {
			_ = data.WriteByte('\n')
		}
		_, _ = data.Write(value)
	}
	if data.Len() == 0 || !json.Valid(data.Bytes()) {
		return frame, nil
	}
	body, changed, err := b.decorateJSON(data.Bytes())
	if err != nil {
		return nil, err
	}
	if !changed {
		return frame, nil
	}
	var result bytes.Buffer
	written := false
	for i, line := range lines {
		if bytes.HasPrefix(line, []byte("data:")) {
			if written {
				continue
			}
			_, _ = result.WriteString("data: ")
			_, _ = result.Write(body)
			written = true
		} else {
			_, _ = result.Write(line)
		}
		if i < len(lines)-1 {
			_ = result.WriteByte('\n')
		}
	}
	return result.Bytes(), nil
}
