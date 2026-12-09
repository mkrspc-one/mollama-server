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
def textured(mesh, size=1024):
    # TripoSR colours the corners of a very fine mesh; a texture travels better. The mesh is made lighter (a fifth of
    # its faces, which unwraps in seconds), unwrapped by xatlas, and each face's part of the image takes its colours
    # from the nearest corners of the full mesh, so no detail is lost; the gaps are filled from their neighbours so no
    # seam shows, and the material is plain, not metal.
    import fast_simplification, trimesh, xatlas
    from scipy.spatial import cKDTree
    points, corners = fast_simplification.simplify(mesh.vertices.astype(np.float32), mesh.faces, target_reduction=0.8)
    vmap, faces, uvs = xatlas.parametrize(points, corners)
    spots = points[vmap]
    n = 6
    a, b = np.meshgrid(np.arange(n + 1), np.arange(n + 1))
    keep = a + b <= n
    bary = np.stack([1 - (a[keep] + b[keep]) / n, a[keep] / n, b[keep] / n], 1)
    puv = np.einsum('pk,fkc->fpc', bary, uvs[faces]).reshape(-1, 2)
    where = np.einsum('pk,fkc->fpc', bary, spots[faces]).reshape(-1, 3)
    pcol = np.asarray(mesh.visual.vertex_colors)[:, :3].astype(np.float32)[cKDTree(mesh.vertices).query(where)[1]]
    px = np.clip(np.rint(puv[:, 0] * (size - 1)).astype(int), 0, size - 1)
    py = np.clip(np.rint((1 - puv[:, 1]) * (size - 1)).astype(int), 0, size - 1)
    total = np.zeros((size, size, 3), np.float32)
    count = np.zeros((size, size), np.float32)
    np.add.at(total, (py, px), pcol)
    np.add.at(count, (py, px), 1)
    filled = count > 0
    image = np.zeros_like(total)
    image[filled] = total[filled] / count[filled][:, None]
    for _ in range(8):
        near = np.zeros_like(image)
        seen = np.zeros(count.shape, np.float32)
        for shift in ((1, 0), (-1, 0), (0, 1), (0, -1)):
            near += np.roll(image * filled[..., None], shift, (0, 1))
            seen += np.roll(filled, shift, (0, 1))
        grow = ~filled & (seen > 0)
        image[grow] = near[grow] / seen[grow][:, None]
        filled |= grow
    material = trimesh.visual.material.PBRMaterial(baseColorTexture=Image.fromarray(np.clip(image, 0, 255).astype(np.uint8)), metallicFactor=0.0, roughnessFactor=0.85)
    return trimesh.Trimesh(spots, faces, visual=trimesh.visual.TextureVisuals(uv=uvs, material=material), process=False)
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
    # TripoSR makes its mesh with Z up and the picture's front along X; turn it as its own viewer does, so it stands
    # upright with Y up and its front facing the viewer, as glTF expects.
    import trimesh
    mesh.apply_transform(trimesh.transformations.rotation_matrix(-np.pi / 2, [1, 0, 0]))
    mesh.apply_transform(trimesh.transformations.rotation_matrix(np.pi / 2, [0, 1, 0]))
    size = mesh.bounds[1] - mesh.bounds[0]
    mesh.apply_scale(height / size[1])
    mid = (mesh.bounds[0] + mesh.bounds[1]) / 2
    mesh.apply_translation([-mid[0], -mesh.bounds[0][1], -mid[2]])
    textured(mesh).export('out.glb')
    size = mesh.bounds[1] - mesh.bounds[0]
    result.update({'model': 'out.glb', 'size': [round(float(x), 1) for x in size], 'watertight': bool(mesh.is_watertight), 'faces': int(len(mesh.faces))})
result['seconds'] = round(time.time() - started, 1)
result['peakGb'] = round(torch.cuda.max_memory_allocated() / 1024 ** 3, 2)
print('MEDIA ' + json.dumps(result), flush=True)
