# ADR: Stream ordered RGB24 frames for initial MP4 export

- **Status:** Accepted
- **Issue:** None recorded. Tracked by PR #25.

## Context

The initial exporter compressed and staged every frame as a PNG before starting FFmpeg. This added substantial wall time and temporary disk usage at 1080p and 4K. The first change needed to preserve deterministic frame output, ordered motion-detection callbacks, and the existing export contracts.

## Decision

Render `Animation.frame` indices `0..N-1` sequentially on the caller thread and send each contiguous RGB24 frame to FFmpeg through a dedicated writer. Wait for the full write before advancing render progress, invoking `frame_ready` on the caller thread, and computing the next frame. After the last write, report encode progress from FFmpeg's own frame count. Keep the caller free to supervise cancellation and encoder exit, bound the wait after a broken pipe, and capture available stderr. Publish the temporary MP4 atomically after successful encoding and a final cancellation check.

## Consequences

The exporter removes PNG staging and holds at most one frame awaiting a pipe write. FFmpeg and motion detection retain their own memory costs. Cancellation and failure preserve any existing destination and release the API worker for the next job. Lossless RGB must retain exact decoded pixels, and existing loop verification, CLI scaling, H.264 dimension checks, and cached-media behavior still apply. Frame-level parallelism remains deferred pending an audit of shared effect and atmosphere state.
