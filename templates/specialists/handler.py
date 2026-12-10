# Mollama's picture and 3D specialists on RunPod Serverless (Stage 8A). Each job runs worker.py, the same script the
# desktop app runs on a person's own card, in a folder of its own, and returns its files as base64 with its measurements.
import base64
import json
import os
import re
import subprocess
import sys
import tempfile

import runpod

HERE = os.path.dirname(os.path.abspath(__file__))


def handler(event):
    job = event.get('input') or {}
    kind = '3d' if job.get('kind') == '3d' else 'picture'
    prompt = str(job.get('prompt') or '').strip()[:1000]
    if not prompt:
        return {'error': 'No description was given.'}
    with tempfile.TemporaryDirectory() as work:
        with open(os.path.join(work, 'job.json'), 'w', encoding='utf8') as file:
            picture = str(job.get('picture') or '')
            engine = job.get('engine') if job.get('engine') in ('triposr', 'trellis') else 'triposr'
            json.dump({'kind': kind, 'prompt': prompt, 'height': float(job.get('height') or 100), 'engine': engine,
                       **({'picture': picture} if re.fullmatch(r'[\w.-]+/[\w.-]+', picture) else {})}, file)
        run = subprocess.run([sys.executable, os.path.join(HERE, 'worker.py')], cwd=work, capture_output=True, text=True,
                             env={**os.environ, 'TRIPOSR': os.path.join(HERE, 'triposr')})
        line = next((one for one in reversed(run.stdout.splitlines()) if one.startswith('MEDIA ')), None)
        if run.returncode != 0 or not line:
            return {'error': (run.stderr or run.stdout or 'it stopped')[-300:]}
        result = json.loads(line[6:])
        if result.get('error'):
            return {'error': result['error']}
        files = [{'name': 'picture.png', 'data': base64.b64encode(open(os.path.join(work, 'out.png'), 'rb').read()).decode()}]
        if result.get('model'):
            files.append({'name': 'model.glb', 'data': base64.b64encode(open(os.path.join(work, 'out.glb'), 'rb').read()).decode()})
        if result.get('print') and os.path.exists(os.path.join(work, 'out.stl')):
            files.append({'name': 'model.stl', 'data': base64.b64encode(open(os.path.join(work, 'out.stl'), 'rb').read()).decode()})
        return {'files': files, 'size': result.get('size'), 'watertight': result.get('watertight'), 'faces': result.get('faces'), 'seconds': result.get('seconds'), 'peakGb': result.get('peakGb'), 'pictureModel': result.get('pictureModel'), 'engine': result.get('engine'), 'printWatertight': result.get('printWatertight')}


if __name__ == '__main__':
    runpod.serverless.start({'handler': handler})
