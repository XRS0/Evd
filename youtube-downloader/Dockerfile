FROM golang:1.21-alpine AS builder

WORKDIR /src
COPY go.mod ./
COPY . .
RUN CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /out/youtube-downloader ./cmd/server

FROM alpine:latest

RUN apk add --no-cache ca-certificates ffmpeg yt-dlp yt-dlp-ejs \
    && mkdir -p /root/.config/yt-dlp/plugins \
    && wget -q -O /root/.config/yt-dlp/plugins/bgutil-ytdlp-pot-provider.zip \
      https://github.com/Brainicism/bgutil-ytdlp-pot-provider/releases/download/2.0.0/bgutil-ytdlp-pot-provider.zip \
    && echo "bce874dfa25896c2798e0f4f8147b7b22e785479eb1e459ab232bf2506c95016  /root/.config/yt-dlp/plugins/bgutil-ytdlp-pot-provider.zip" | sha256sum -c -

WORKDIR /app
COPY --from=builder /out/youtube-downloader ./youtube-downloader

ENV SERVER_ADDR=:8081 \
    VIDEOS_DIR=/videos \
    YTDLP_PATH=yt-dlp

VOLUME ["/videos"]
EXPOSE 8081

HEALTHCHECK --interval=15s --timeout=5s --start-period=10s --retries=5 \
  CMD wget -q --spider http://127.0.0.1:8081/healthz

CMD ["./youtube-downloader"]
