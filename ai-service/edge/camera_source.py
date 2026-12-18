"""
PRISM-AI — Camera source helpers
================================
Shared by enroll_student.py and face_recognition.py so both open cameras
the same way.

A source is either a webcam index (int) or a stream URL / file path (str).
URL sources use TCP (UDP gives smeared frames over Wi-Fi) and open/read
timeouts (so a dropped camera fails instead of hanging forever).
"""

import os

import cv2

STREAM_TIMEOUT_MS = 10000  # open/read timeout for URL sources


def parse_source(raw):
    """A digit string is a webcam index; anything else (RTSP URL, file) is used as is."""
    if isinstance(raw, int):
        return raw
    raw = str(raw).strip()
    return int(raw) if raw.isdigit() else raw


def describe_source(source):
    """Camera label safe to print: hides the user and password in a URL."""
    if isinstance(source, int):
        return f"camera {source}"
    text = str(source)
    scheme, sep, rest = text.partition("://")
    if not sep or "@" not in rest:
        return text
    # Hide up to the LAST '@': a password may itself contain '@' or '/'.
    return f"{scheme}://***@{rest.rsplit('@', 1)[1]}"


def open_capture(source, timeout_ms=STREAM_TIMEOUT_MS):
    """Open the requested source only.

    Index: DirectShow first for instant hardware response, then the default
    backend (MSMF) for the same index. Never another camera: a silent switch
    to the laptop webcam would enrol or recognise from the wrong device.

    URL: FFMPEG over TCP with open/read timeouts; no fallback.
    """
    if isinstance(source, int):
        cap = cv2.VideoCapture(source, cv2.CAP_DSHOW)
        if not cap.isOpened():
            cap.release()
            cap = cv2.VideoCapture(source)
        return cap
    # TCP avoids the smeared frames UDP gives over Wi-Fi. setdefault keeps
    # any options the user set on purpose.
    os.environ.setdefault("OPENCV_FFMPEG_CAPTURE_OPTIONS", "rtsp_transport;tcp")
    return cv2.VideoCapture(source, cv2.CAP_FFMPEG, [
        cv2.CAP_PROP_OPEN_TIMEOUT_MSEC, timeout_ms,
        cv2.CAP_PROP_READ_TIMEOUT_MSEC, timeout_ms,
    ])
