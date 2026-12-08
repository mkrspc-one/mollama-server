import gc, json, os, sys, time
import numpy as np
import torch
from PIL import Image
job = json.load(open('job.json', encoding='utf8'))
sys.path.insert(0, os.environ['TRIPOSR'])
started = time.time()
from diffusers import AutoPipelineForText2Image
pipe = AutoPipelineForText2Image.from_pretrained('stabilityai/sd-turbo', torch_dtype=torch.float16, variant='fp16').to('cuda')
prompt = job['prompt']
if job['kind'] == '3d':
    prompt += ', one single object alone with nothing else in the picture, the whole object in view and centred, three-quarter view, studio product photo, plain white background, soft even light'
image = pipe(prompt=prompt, negative_prompt='other objects, props, clutter, text, cropped, reflection', num_inference_steps=4, guidance_scale=0.0, height=512, width=512).images[0]
image.save('out.png')
del pipe
gc.collect()
torch.cuda.empty_cache()
result = {'picture': 'out.png', 'seconds': 0}
if job['kind'] == '3d':
    import rembg
    from tsr.system import TSR
    from tsr.utils import remove_background, resize_foreground
    model = TSR.from_pretrained('stabilityai/TripoSR', config_name='config.yaml', weight_name='model.ckpt')
    model.renderer.set_chunk_size(8192)
    model.to('cuda')
    cut = resize_foreground(remove_background(image, rembg.new_session()), 0.85)
    arr = np.array(cut).astype(np.float32) / 255.0
    arr = arr[:, :, :3] * arr[:, :, 3:4] + (1 - arr[:, :, 3:4]) * 0.5
    with torch.no_grad():
        mesh = model.extract_mesh(model([Image.fromarray((arr * 255.0).astype(np.uint8))], device='cuda'), True, resolution=256)[0]
    height = float(job.get('height') or 100)
    size = mesh.bounds[1] - mesh.bounds[0]
    mesh.apply_scale(height / size[1])
    mid = (mesh.bounds[0] + mesh.bounds[1]) / 2
    mesh.apply_translation([-mid[0], -mesh.bounds[0][1], -mid[2]])
    mesh.export('out.glb')
    size = mesh.bounds[1] - mesh.bounds[0]
    result.update({'model': 'out.glb', 'size': [round(float(x), 1) for x in size], 'watertight': bool(mesh.is_watertight), 'faces': int(len(mesh.faces))})
result['seconds'] = round(time.time() - started, 1)
result['peakGb'] = round(torch.cuda.max_memory_allocated() / 1024 ** 3, 2)
print('MEDIA ' + json.dumps(result), flush=True)
