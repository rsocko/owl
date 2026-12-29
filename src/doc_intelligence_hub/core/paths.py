"""Runtime filesystem locations."""

from __future__ import annotations

from pathlib import Path


def app_root() -> Path:
    """Directory holding ``data/`` and ``config/``.

    This is the working directory (``/app`` in the container, the repository
    root in a checkout). Never derive it from ``__file__``: an installed wheel
    lives in ``site-packages``.
    """
    return Path.cwd()


def default_statement_tracker_config() -> str:
    candidates = [
        app_root() / "config" / "config.docker.yaml",
        app_root() / "config" / "config.paperless.yaml",
    ]
    for candidate in candidates:
        if candidate.exists():
            return str(candidate)
    return str(candidates[0])
