# Backend Architecture (DDD + Clean Architecture)

This backend is organized as layered, dependency-inverted modules.

## Layer map

- `internal/domain/*`
  - Pure domain models and states.
  - No infrastructure or transport dependencies.

- `internal/application/*`
  - Use-case orchestration.
  - Depends on domain types and **ports** (interfaces).
  - Does not import concrete infrastructure adapters.

- `internal/infrastructure/*`
  - Concrete adapters: filesystem, ffmpeg, transmission, YouTube service client.
  - Implements application ports.
  - Contains all external IO/runtime integrations.

- `internal/transport/{http,cataloghttp,personalhttp}`
  - HTTP handlers, routing, response formatting and Range delivery.
  - Depends on application interfaces and DTOs.

- `cmd/{server,product-server}`
  - Composition roots.
  - Wire infrastructure adapters into application services and transport.

## Dependency rules

Allowed direction is strictly inward:

`transport -> application -> domain`

`infrastructure -> application (ports) + domain`

`cmd/{server,product-server} -> all layers for composition only`

Forbidden:

- `application -> infrastructure`
- `domain -> application/infrastructure/transport`

## Media bounded context

Core use case service: `internal/application/media/Service`

Ports:

- `VideoRepository` (`internal/application/media/ports.go`)
- `Converter` (`internal/application/media/ports.go`)

Adapters:

- `filesystem.Store` implements repository operations
- `ffmpeg.Converter` implements conversion/stream operations

Capabilities:

- video listing
- HLS and MP4 conversion orchestration
- direct mp4 streaming
- background MP4 prewarm for downloaded videos

## Torrent bounded context

Core use case service: `internal/application/torrent/Service`

Port:

- `Gateway` (`internal/application/torrent/ports.go`)

Adapter:

- `transmission.Client`

Capabilities:

- list torrents
- upload `.torrent`
- enable sequential download for early playback

## YouTube import boundary

The main backend does not execute `yt-dlp`. `internal/application/youtube`
contains the job/status contract, while `internal/infrastructure/youtubeclient`
calls the private `youtube-downloader` HTTP API.

The separate downloader owns job concurrency and process execution. In Docker
it and the BgUtils PO-token provider are attached only to the internal
`youtube_internal` network. `yt-dlp` uses the `mweb` client; both media and
token-generation requests use the `youtube-vpn:40000` SOCKS5 endpoint. The
WARP container is the only component in this path with an external network.

## HTTP transport

Entry points are implemented in `internal/transport/http`:

- `handlers.go` — use-case invocation and response formatting
- `router.go` — route registration
- `stream.go` — range and growing-file stream helpers

## Composition root

`cmd/server/main.go` owns existing authentication, room/chat state, library, torrent and default media preparation. `cmd/product-server/main.go` is an additive runtime on port 8082; it does not replace or restart the core.

The compatibility entry point in `backend/main.go` (build tag `legacy`) and `cmd/server` both call `internal/server.Run`. This keeps authentication, media handling and room state consistent across both launch commands.

## Operational notes

- MP4 prewarm runs in background with bounded queue and conservative concurrency.
- Conversion marker files:
  - HLS: `.transcoded`
  - MP4: `.mp4transcoded`
- The core Docker image builds `cmd/server`; `Dockerfile.product` builds `cmd/product-server` with FFmpeg.
- YouTube imports require `YOUTUBE_SERVICE_URL`; downloader runtime and WARP registration are outside the backend image.

## Additive product boundary

The frontend proxy targets `product:8082`. Its root handler delegates existing
requests and SSE to the unchanged core through `infrastructure/corebridge`.
Every protected product request authenticates against the core's `/api/auth/me`;
client-supplied identity headers are stripped and cannot select an account.
`/healthz` verifies that the core auth boundary is reachable.

The bridge adds a durable `everyone`/`host` room control policy, with its own
`controlVersion` CAS independent of playback `stateVersion`. Only the owner
changes policy or wait-for-everyone. Host mode rejects other users' shared
playback/video commands before forwarding to core. Policy snapshots are
decorated onto real hub responses and SSE without replacing viewer IDs,
readiness reports, heartbeat or chat. Generic calls have bounded deadlines;
SSE, streaming and upload request bodies are exempt from whole-request timeouts.

`application/catalog` owns metadata, thumbnails, text subtitles and personal
rendition orchestration. Its DTOs and `Engine`/`PathStore` ports live inward;
`infrastructure/ffmpeg.CatalogAdapter` and the filesystem store implement them.
`transport/cataloghttp` exposes authenticated `/api/media/*`.

- Actual ffprobe streams identify absolute audio/subtitle indexes and languages.
- Text tracks become WebVTT; bitmap tracks are rendered into a personal rendition.
- Compatible video is copied. An already prepared core video is reused or its
  ongoing preparation awaited rather than duplicated. Audio is copied when
  compatible or converted alone; bitmap overlay necessarily encodes video.
- Source fingerprints and selected tracks key single-flight work. Timeline
  offsets are retained across original/prepared inputs.
- One heavy rendition, bounded light work and probes. Progress distinguishes
  queued, transcoding, finalizing, ready and failed; ETA uses measured progress.
- A separate `product_data/catalog-v1` cache has staging reservations, an 8 GiB
  artifact limit, 14 GiB total budget, 2 GiB free-space reserve plus safety
  headroom, active-stream pinning and 30-minute recent protection. Environment
  overrides are documented in README. Insufficient space fails new work rather
  than deleting active media or original/core files.
- Renditions use real HTTP Range/HEAD over a leased open file; original videos
  and core MP4 volumes are mounted read-only.

`application/personal` owns account-scoped history, watched state and watch-later
sets. `transport/personalhttp` exposes GET/POST `/api/personal` behind delegated
auth. POST operations are idempotent and timestamp ordered, atomically persisted
in private per-account files. Clear/remove/forget tombstones prevent stale
offline bootstrap from resurrecting deleted state. An account-ID precondition
detects cookie identity changes but is never used for authentication. Frontend
durable queues retain offline edits and merge pending changes over remote pulls.
Position and watched-state ordering are independent. Audio/subtitle preferences
remain device-local.

Room policy and personal files require a single product writer. The product
cache is isolated from original/core media and account data; eviction cannot
remove history or policy. Production CPU/RAM caps reserve capacity for the
existing services.

## Session-preserving rollout

The existing core's in-memory auth/rooms remain alive. First introduction starts
only the new product container, stages immutable assets while retaining old
bundles, switches the inner Nginx with a tested graceful reload, then atomically
publishes HTML. Old Nginx workers drain existing SSE/streams without a forced
shutdown deadline. The frontend container and core are not recreated. Validate
with two pre-existing viewers and unchanged old service IDs/PIDs/start times.

This is not a claim that restarting either stateful runtime is lossless.
Already-loaded new clients still need product endpoints after an HTML rollback;
keep the additive API running. Core upgrades need a separate live-state
migration or a maintenance window.
