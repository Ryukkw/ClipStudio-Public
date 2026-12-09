"""Run one video job with its own model request and process state."""

import json
from pathlib import Path
import sys

from server import process, transcript


if __name__ == "__main__":
    payload = json.loads(sys.stdin.buffer.read())
    folder = Path(payload["folder"])
    saved = transcript(folder) if payload["reuse_transcript"] else None
    process(folder, payload["state"], payload["source"], payload["key"], saved)
