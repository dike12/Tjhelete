from __future__ import annotations

import logging
import sys


def configure_logging(level_name: str = "INFO") -> None:
    """Configure structured, unbuffered logging for Tjhelete (friendly to podman logs / uvicorn)."""
    level = getattr(logging, level_name.upper(), logging.INFO)
    root = logging.getLogger()

    formatter = logging.Formatter(
        fmt="%(asctime)s %(levelname)-5s [%(name)s] %(message)s",
        datefmt="%Y-%m-%d %H:%M:%S",
    )

    if not root.handlers:
        handler = logging.StreamHandler(sys.stderr)
        handler.setFormatter(formatter)
        root.addHandler(handler)
    else:
        for handler in root.handlers:
            handler.setFormatter(formatter)

    root.setLevel(level)
    logging.getLogger("tjhelete").setLevel(level)
    # Keep noisy HTTP transport debug chatter quiet unless DEBUG is explicitly requested
    logging.getLogger("httpx").setLevel(logging.WARNING if level > logging.DEBUG else logging.DEBUG)
    logging.getLogger("httpcore").setLevel(logging.WARNING)
