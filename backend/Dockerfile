FROM golang:1.25-alpine AS builder
WORKDIR /app
COPY go.mod go.sum ./
RUN go mod download
COPY . .
RUN CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o server ./cmd/server

FROM alpine:3.23
RUN apk add --no-cache ffmpeg
WORKDIR /app
COPY --from=builder /app/server .
RUN mkdir -p videos hls mp4
EXPOSE 8080
CMD ["./server"]
