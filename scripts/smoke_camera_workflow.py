"""Exercise the background workflow with packaged footage and a simulated disconnect."""
import os
import sys
import tempfile
import time
from datetime import UTC, datetime, timedelta
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))


def wait_for(check, timeout=20):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        result = check()
        if result:
            return result
        time.sleep(0.1)
    raise AssertionError('Timed out waiting for camera workflow')


def smoke(directory):
    os.environ.update(
        ZENITH_DATA=directory, DATABASE_URL=f'sqlite:///{Path(directory).as_posix()}/test.db',
        ZENITH_API_KEY='offline-camera-workflow-test-key', ZENITH_RECIPIENTS='camera-test@example.com',
        TELEGRAM_BOT_TOKEN='', ZENITH_TELEGRAM_CHATS='', VISION_PROVIDER='off', RESEND_API_KEY='',
        ZENITH_FROM_EMAIL='',
    )
    import cv2
    import numpy as np
    from fastapi.testclient import TestClient
    from backend import camera, worker, youtube
    from backend.config import DATA, TOKEN
    from backend.db import Run, Session, Source, engine
    from backend.main import app

    capture = cv2.VideoCapture(str(ROOT / 'public/examples/people-zone.webm'))
    capture.set(cv2.CAP_PROP_POS_MSEC, 1000)
    ok, frame = capture.read()
    capture.release()
    assert ok, 'Bundled pedestrian clip must decode'

    class FixtureCapture:
        def __init__(self, image):
            self.image = image

        def isOpened(self):
            return True

        def read(self):
            time.sleep(0.055)
            return True, self.image

        def release(self):
            pass

    fixtures = iter([frame, np.zeros_like(frame)])
    connected = {}
    real_capture = cv2.VideoCapture
    resolve_calls = 0

    def resolve(_):
        nonlocal resolve_calls
        resolve_calls += 1
        image = next(fixtures, None) if resolve_calls > 1 else None
        if image is None:
            raise youtube.LiveResolveError('hls_unreachable', 'Simulated disconnect')
        key = f'fixture-{resolve_calls}'
        connected[key] = image
        return key

    def capture_stream(url, *args):
        return FixtureCapture(connected[url]) if url in connected else real_capture(url, *args)

    overnight = {'start': '22:00', 'end': '06:00', 'timezone': 'Asia/Kolkata'}
    assert camera.within_schedule(overnight, datetime(2026, 1, 1, 20, tzinfo=UTC))
    assert not camera.within_schedule(overnight, datetime(2026, 1, 2, 0, 30, tzinfo=UTC))
    headers = {'Authorization': f'Bearer {TOKEN}'}
    (DATA / 'worker.heartbeat').touch()
    with TestClient(app) as client, \
            patch.object(camera.streams, 'resolve', side_effect=resolve), \
            patch.object(camera, 'clip_seconds', return_value=2.5), \
            patch.object(cv2, 'VideoCapture', side_effect=capture_stream):
        assert client.get('/api/camera-workflows').status_code == 401
        added = client.post('/api/cameras', headers=headers, json={
            'name': 'Fixture entrance', 'url': 'https://example.com/fixture.m3u8',
        })
        added.raise_for_status()
        camera_id = added.json()['id']
        path = f'/api/camera-workflows/{camera_id}'
        operator = client.post('/api/operators', headers=headers, json={'label': 'Other operator'}).json()
        other = {'Authorization': f"Bearer {operator['key']}"}
        assert client.get(path, headers=other).status_code == 404
        assert client.get('/api/camera-workflows', headers=other).json()['cameras'] == []
        draft = {'name': 'Entrance dwell', 'points': [[0, 0], [1, 0], [1, 1], [0, 1]],
                 'dwell_seconds': 0.2, 'recipients': ['camera-test@example.com']}
        assert client.post(f'{path}/start', headers=headers, json={**draft, 'points': []}).status_code == 422
        assert client.post(f'{path}/draft', headers=headers, json=draft).status_code == 200
        assert client.get(path, headers=headers).json()['draft']['name'] == draft['name']
        started = client.post(f'{path}/start', headers=headers, json=draft)
        assert started.status_code == 202, started.text
        assert client.post(f'{path}/start', headers=headers, json=draft).status_code == 409
        wait_for(lambda: camera.saved_status(camera_id)['state'] == 'reconnecting')

        # No page or client request drives ingestion. Confirm clips from the worker side.
        matched_run = wait_for(worker.claim)
        worker.analyze(*matched_run)
        empty_run = wait_for(worker.claim)
        with Session() as session:
            source_id = session.get(Run, empty_run[0]).payload['source_id']
        worker.analyze(*empty_run)
        with Session() as session:
            assert session.get(Run, empty_run[0]) is None and session.get(Source, source_id) is None
        assert not (DATA / 'sources' / f'{source_id}.webm').is_file()

        worker.deliver_notifications()
        history = client.get(path, headers=headers).json()
        incident = next(event for event in history['incidents'] if event['notifications'])
        assert incident['workflow_version'] == 1 and incident['run_id'] == matched_run[0]
        assert incident['notifications'][0]['status'] == 'preview'
        image = client.get(f"/api/events/{incident['id']}/evidence/{incident['frames'][0]}", headers=headers)
        assert image.status_code == 200 and image.content.startswith(b'\xff\xd8')
        assert client.post(f'{path}/stop', headers=other).status_code == 404
        assert client.post(f'{path}/stop', headers=headers).status_code == 200
        wait_for(lambda: not camera.saved_status(camera_id)['active'])

        now = datetime.now(UTC)
        draft['schedule'] = {'start': (now + timedelta(hours=1)).strftime('%H:%M'),
                             'end': (now + timedelta(hours=2)).strftime('%H:%M'), 'timezone': 'UTC'}
        started = client.post(f'{path}/start', headers=headers, json=draft)
        assert started.json()['published_version'] == 2, started.text
        wait_for(lambda: camera.saved_status(camera_id)['state'] == 'waiting for scheduled hours')
        assert client.get(path, headers=headers).json()['incidents'][0]['workflow_version'] == 1
        assert client.post(f'{path}/stop', headers=headers).status_code == 200
        wait_for(lambda: not camera.saved_status(camera_id)['active'])
    engine.dispose()
    print('PASS: workflow ownership, draft persistence, reconnect, CPU dwell, evidence, delivery preview, no-match cleanup and overnight schedule')


if __name__ == '__main__':
    with tempfile.TemporaryDirectory(prefix='zenith-camera-workflow-') as directory:
        smoke(directory)
