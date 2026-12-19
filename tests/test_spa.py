from __future__ import annotations

from pathlib import Path

from fastapi.testclient import TestClient

from app.config import Settings
from app.main import create_app


def test_spa_static_fallback_and_api_404_isolation(
    settings: Settings,
    tmp_path: Path,
) -> None:
    dist_dir = tmp_path / "dist"
    assets_dir = dist_dir / "assets"
    assets_dir.mkdir(parents=True)
    (dist_dir / "index.html").write_text("<!doctype html><html><body>SPA-ROOT</body></html>", encoding="utf-8")
    (assets_dir / "app.js").write_text("console.log('ok');", encoding="utf-8")

    app = create_app(settings=settings, frontend_dist_dir=dist_dir)
    with TestClient(app) as client:
        r_root = client.get("/")
        assert r_root.status_code == 200
        assert "SPA-ROOT" in r_root.text

        r_route = client.get("/reconcile")
        assert r_route.status_code == 200
        assert "SPA-ROOT" in r_route.text

        r_asset = client.get("/assets/app.js")
        assert r_asset.status_code == 200
        assert "console.log('ok');" in r_asset.text

        # Non-existent /api/* path must return JSON 404, never index.html
        r_api_404 = client.get("/api/does-not-exist")
        assert r_api_404.status_code == 404
        assert r_api_404.json()["detail"] == "Not Found"


def test_pwa_manifest_service_worker_headers_and_share_target_fallback(
    settings: Settings,
    tmp_path: Path,
) -> None:
    dist_dir = tmp_path / "dist"
    dist_dir.mkdir(parents=True)
    (dist_dir / "index.html").write_text("<!doctype html><html><body>SPA</body></html>", encoding="utf-8")
    (dist_dir / "manifest.webmanifest").write_text('{"name":"Tjhelete"}', encoding="utf-8")
    (dist_dir / "sw.js").write_text("self.addEventListener('fetch', () => {});", encoding="utf-8")

    app = create_app(settings=settings, frontend_dist_dir=dist_dir)
    with TestClient(app) as client:
        r_manifest = client.get("/manifest.webmanifest")
        assert r_manifest.status_code == 200
        assert "application/manifest+json" in r_manifest.headers["content-type"]
        assert "no-cache" in r_manifest.headers["cache-control"]

        r_sw = client.get("/sw.js")
        assert r_sw.status_code == 200
        assert "javascript" in r_sw.headers["content-type"]
        assert "no-cache" in r_sw.headers["cache-control"]
        assert r_sw.headers["service-worker-allowed"] == "/"

        r_root = client.get("/")
        assert r_root.status_code == 200
        assert "no-cache" in r_root.headers["cache-control"]

        r_share = client.post("/share-target", follow_redirects=False)
        assert r_share.status_code == 303
        assert r_share.headers["location"] == "/capture"
