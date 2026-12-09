"""Vercel entrypoint for the browser demo. The persistent workspace uses backend.main."""

from pathlib import Path

from fastapi import FastAPI
from fastapi.staticfiles import StaticFiles

from backend.demo_workflows import health, router

app = FastAPI(title='Zenith Live Workflows Demo', docs_url=None, redoc_url=None, openapi_url=None)
app.include_router(router)
app.get('/api/health')(health)
frontend = Path(__file__).resolve().parent / 'dist'
if frontend.is_dir():
    app.mount('/', StaticFiles(directory=frontend, html=True), name='frontend')
