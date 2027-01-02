import { useEffect, useRef } from 'react';

// Wire format (pinned by the camera program's build_stream_part and by the
// enrolment helper's stream): the answer is multipart/x-mixed-replace with
// the boundary FRAME, one part per picture, each part carrying one JPEG.
const BOUNDARY = new TextEncoder().encode('--FRAME');
const JPEG_START = new Uint8Array([0xff, 0xd8]);
const JPEG_END = new Uint8Array([0xff, 0xd9]);
// A parser that never finds a boundary (for example an answering proxy
// error page) must not buffer forever.
const MAX_BUFFER_BYTES = 4 * 1024 * 1024;

function matchesAt(haystack, needle, at) {
  for (let j = 0; j < needle.length; j += 1) {
    if (haystack[at + j] !== needle[j]) return false;
  }
  return true;
}

function findBytes(haystack, needle, from = 0) {
  const last = haystack.length - needle.length;
  for (let i = from; i <= last; i += 1) {
    if (matchesAt(haystack, needle, i)) return i;
  }
  return -1;
}

function findLastBytes(haystack, needle, from) {
  for (let i = haystack.length - needle.length; i >= from; i -= 1) {
    if (matchesAt(haystack, needle, i)) return i;
  }
  return -1;
}

function concatBytes(a, b) {
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}

// LiveStream draws a motion-JPEG stream itself instead of handing the
// address to an <img>: the browser's image element delays such a stream by
// about half a second and leaves one stream socket open per mount (after six
// mounts the browser's per-host connection pool is exhausted and every page
// request aborts). This component fetches the stream, splits the multipart
// body on the boundary, keeps only the newest picture and draws it on a
// canvas; the fetch is aborted on unmount, which releases the socket at once.
//
// Props: src (the stream address), alt (the canvas's aria-label),
// className (the page's frame classes), onLive (called when a picture was
// drawn, every frame), onError (the stream failed: the page's retry
// behaviour takes over), onSize (called with the canvas's width and height
// whenever those attributes change, so on the first drawn frame always: the
// picture's real size, which the page uses to shape the frame around it).
export default function LiveStream({ src, alt, className, onLive, onError, onSize }) {
  const canvasRef = useRef(null);
  // The callbacks live in refs so the stream effect depends only on src and
  // never reads a stale callback (the ClassroomEnrollment latestRef pattern).
  const liveRef = useRef(onLive);
  const errorRef = useRef(onError);
  const sizeRef = useRef(onSize);
  liveRef.current = onLive;
  errorRef.current = onError;
  sizeRef.current = onSize;

  useEffect(() => {
    if (!src) return undefined;
    const canvas = canvasRef.current;
    const controller = new AbortController();
    let closed = false; // this effect run's lifecycle (unmount or a new src)
    let drawing = false; // a frame decode/draw chain is in flight
    let latestFrame = null; // the newest not-yet-drawn JPEG part
    let buffer = new Uint8Array(0);
    // The canvas size last reported through onSize (0 = nothing reported
    // yet, so the first drawn frame always reports).
    let reportedW = 0;
    let reportedH = 0;

    const fail = () => {
      if (closed) return;
      canvas?.removeAttribute('data-live');
      errorRef.current?.();
    };

    const drawLatest = async () => {
      try {
        while (latestFrame && !closed) {
          const bytes = latestFrame;
          latestFrame = null;
          let bitmap = null;
          try {
            bitmap = await createImageBitmap(new Blob([bytes], { type: 'image/jpeg' }));
          } catch {
            continue; // a corrupt part: skip it, the next boundary realigns the parser
          }
          if (closed) {
            bitmap.close();
            return;
          }
          if (bitmap.width > 0 && bitmap.height > 0) {
            if (canvas.width !== bitmap.width || canvas.height !== bitmap.height) {
              canvas.width = bitmap.width;
              canvas.height = bitmap.height;
            }
            canvas.getContext('2d')?.drawImage(bitmap, 0, 0);
            // The canvas's width/height attributes mirror the picture's real
            // size after the sync above: report them when they change (first
            // frame always, later only a real camera shape change) so the
            // page can shape the frame around the picture instead of the
            // 16/9 placeholder. Optional prop: ClassroomEnrollment mounts
            // this component without it.
            if (canvas.width !== reportedW || canvas.height !== reportedH) {
              reportedW = canvas.width;
              reportedH = canvas.height;
              sizeRef.current?.(reportedW, reportedH);
            }
            // Timer marker: data-live is present exactly while this canvas
            // holds a drawn picture (the Camera page's walk reads it).
            canvas.setAttribute('data-live', 'true');
            // Repeated calls are safe: the page's loaded dispatch and the
            // loaded flip are no-ops once live, and they self-heal a
            // disconnected phase while this same canvas keeps drawing.
            liveRef.current?.();
          }
          bitmap.close();
        }
      } catch {
        if (!closed) fail(); // a drawing failure: the page's retry handles it
      } finally {
        drawing = false;
      }
    };

    // Keep only the newest frame: a part arriving while the previous one is
    // still being drawn replaces it, so the frame rate follows the stream.
    const handlePart = (bytes) => {
      latestFrame = bytes;
      if (drawing || closed) return;
      drawing = true;
      drawLatest();
    };

    // Consume every complete part in the buffer. Returns false when the
    // parser gives up (the boundary never appears and the cap is hit).
    const ingest = (chunk) => {
      buffer = concatBytes(buffer, chunk);
      for (;;) {
        const start = findBytes(buffer, BOUNDARY);
        if (start === -1) {
          // No full boundary yet: it may straddle a chunk edge, keep waiting.
          return buffer.length <= MAX_BUFFER_BYTES;
        }
        const next = findBytes(buffer, BOUNDARY, start + BOUNDARY.length);
        if (next === -1) {
          // The part after this boundary is still streaming: drop the bytes
          // consumed before it and wait for the rest.
          buffer = buffer.slice(start);
          return buffer.length <= MAX_BUFFER_BYTES;
        }
        const part = buffer.subarray(start + BOUNDARY.length, next);
        const jpgStart = findBytes(part, JPEG_START);
        if (jpgStart !== -1) {
          // The JPEG runs from its first FF D8 to the part's last FF D9,
          // which skips the part headers and the trailing line either way.
          const jpgEnd = findLastBytes(part, JPEG_END, jpgStart + JPEG_START.length);
          if (jpgEnd !== -1) {
            handlePart(part.slice(jpgStart, jpgEnd + JPEG_END.length));
          }
        }
        buffer = buffer.slice(next);
      }
    };

    const run = async () => {
      try {
        const res = await fetch(src, { signal: controller.signal, cache: 'no-store' });
        if (closed) return;
        if (!res.ok) throw new Error(`The stream answered ${res.status}`);
        if (!res.body) throw new Error('The stream response has no body');
        const reader = res.body.getReader();
        for (;;) {
          const { value, done } = await reader.read();
          if (closed) return;
          if (done) break;
          if (value && !ingest(value)) {
            controller.abort(); // stop pulling from a failed stream
            fail();
            return;
          }
        }
        fail(); // the stream ended: the page's retry behaviour takes over
      } catch (err) {
        if (closed || err?.name === 'AbortError') return; // our own unmount abort
        fail();
      }
    };
    run();

    return () => {
      closed = true;
      controller.abort();
    };
  }, [src]);

  return <canvas ref={canvasRef} className={className} aria-label={alt} />;
}
