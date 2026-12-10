import gc, json, os, subprocess, sys, time
import numpy as np
import torch
from PIL import Image
job = json.load(open('job.json', encoding='utf8'))
sys.path.insert(0, os.environ['TRIPOSR'])
started = time.time()
from diffusers import AutoPipelineForText2Image, DiffusionPipeline
# Any diffusers picture model runs here: the ones Mollama tested use their makers' recommended size, steps and guidance;
# any other uses the defaults its pipeline sets itself.
SETTINGS = {
    'stabilityai/sd-turbo': {'size': 512, 'steps': 4, 'guidance': 0.0},
    'stabilityai/sdxl-turbo': {'size': 512, 'steps': 4, 'guidance': 0.0},
    'stabilityai/stable-diffusion-xl-base-1.0': {'size': 1024, 'steps': 30, 'guidance': 6.0},
    'playgroundai/playground-v2.5-1024px-aesthetic': {'size': 1024, 'steps': 30, 'guidance': 3.0},
    'PixArt-alpha/PixArt-Sigma-XL-2-1024-MS': {'size': 1024, 'steps': 20, 'guidance': 4.5},
    'Alpha-VLLM/Lumina-Image-2.0': {'size': 1024, 'steps': 30, 'guidance': 4.0},
}
name = job.get('picture') or 'stabilityai/sd-turbo'
dtype = torch.bfloat16 if torch.cuda.is_bf16_supported() and name not in ('stabilityai/sd-turbo', 'stabilityai/sdxl-turbo') else torch.float16
def load(name):
    for maker in (AutoPipelineForText2Image, DiffusionPipeline):
        for variant in ('fp16', None):
            try:
                return maker.from_pretrained(name, torch_dtype=dtype, **({'variant': variant} if variant else {}))
            except Exception as error:
                last = error
    raise last
pipe = load(name)
try:
    pipe.to('cuda')
except torch.cuda.OutOfMemoryError:
    # A model larger than the card is run part by part, slower.
    gc.collect(); torch.cuda.empty_cache()
    pipe.enable_model_cpu_offload()
prompt = job['prompt']
if job['kind'] == '3d':
    prompt += ', one single object alone with nothing else in the picture, the whole object in view and centred, three-quarter view, studio product photo, plain white background, flat even light from every side, no shadows, no shine, its true colours'
# The light is the viewer's (Model3D lights the scene): the picture is lit flat so as little of its light as possible is
# baked into the model's colours, and there is no floor or shadow for the 3D step to take for part of the object.
set_for = SETTINGS.get(name, {})
args = {'prompt': prompt}
if set_for:
    args.update(num_inference_steps=set_for['steps'], guidance_scale=set_for['guidance'], height=set_for['size'], width=set_for['size'])
try:
    image = pipe(negative_prompt='other objects, props, clutter, text, cropped, reflection' + (', shadow, floor, ground, glare, highlights, dramatic lighting' if job['kind'] == '3d' else ''), **args).images[0]
except TypeError:
    image = pipe(**args).images[0]
image.save('out.png')
del pipe
gc.collect()
torch.cuda.empty_cache()
# A closed copy for printing. A textured mesh repeats the points along its texture seams, so it reads as open though
# its surface is closed: the points are joined (the triangles stay exactly as made), and a hole that is really there is
# filled. Nothing is remeshed, so every detail is kept.
def closed(mesh):
    import trimesh
    out = trimesh.Trimesh(np.asarray(mesh.vertices), np.asarray(mesh.faces), process=True)
    if not out.is_watertight:
        trimesh.repair.fill_holes(out)
    # Still open (a mesh with folds or gaps, as TripoSR's can be): MeshFix mends it, keeping its triangles.
    if not out.is_watertight:
        try:
            import pymeshfix
            fix = pymeshfix.MeshFix(np.asarray(out.vertices), np.asarray(out.faces))
            fix.repair()
            mended = trimesh.Trimesh(getattr(fix, 'points', None) if getattr(fix, 'points', None) is not None else fix.v, getattr(fix, 'faces', None) if getattr(fix, 'faces', None) is not None else fix.f, process=True)
            if mended.is_watertight: out = mended
        except Exception:
            pass
    out.fix_normals()
    return out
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
result = {'picture': 'out.png', 'seconds': 0, 'pictureModel': name}
if job['kind'] == '3d':
    import trimesh
    height = float(job.get('height') or 100)
    engine = job.get('engine') or 'triposr'
    if engine == 'trellis':
        # TRELLIS lives in an environment of its own (its libraries clash with the pictures'); only Mollama's serverless
        # image has it. Its GLB is Y up and textured already; it is sized and stood on the ground like TripoSR's.
        if not os.environ.get('TRELLIS_PYTHON'):
            print('MEDIA ' + json.dumps({'error': 'TRELLIS is not set up here.'}), flush=True)
            sys.exit(0)
        run = subprocess.run([os.environ['TRELLIS_PYTHON'], os.environ['TRELLIS_RUN'], 'out.png', 'trellis.glb'], capture_output=True, text=True)
        if run.returncode != 0 or not os.path.exists('trellis.glb'):
            print('MEDIA ' + json.dumps({'error': 'TRELLIS failed: ' + (run.stderr or run.stdout)[-300:]}), flush=True)
            sys.exit(0)
        scene = trimesh.load('trellis.glb', force='scene')
        low, high = scene.bounds
        scene.apply_scale(height / (high[1] - low[1]))
        low, high = scene.bounds
        scene.apply_translation([-(low[0] + high[0]) / 2, -low[1], -(low[2] + high[2]) / 2])
        scene.export('out.glb')
        mesh = scene.dump(concatenate=True)
    else:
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
        # TripoSR makes its mesh with Z up and the picture's front along X; turn it so it stands
        # upright with Y up and its front facing the viewer, as glTF expects.
        mesh.apply_transform(trimesh.transformations.rotation_matrix(-np.pi / 2, [1, 0, 0]))
        mesh.apply_transform(trimesh.transformations.rotation_matrix(-np.pi / 2, [0, 1, 0]))
        size = mesh.bounds[1] - mesh.bounds[0]
        mesh.apply_scale(height / size[1])
        mid = (mesh.bounds[0] + mesh.bounds[1]) / 2
        mesh.apply_translation([-mid[0], -mesh.bounds[0][1], -mid[2]])
        textured(mesh).export('out.glb')
    solid = closed(mesh)
    solid.export('out.stl')
    size = mesh.bounds[1] - mesh.bounds[0]
    result.update({'print': 'out.stl', 'printWatertight': bool(solid.is_watertight), 'model': 'out.glb', 'engine': engine, 'size': [round(float(x), 1) for x in size], 'watertight': bool(mesh.is_watertight), 'faces': int(len(mesh.faces))})
result['seconds'] = round(time.time() - started, 1)
result['peakGb'] = round(torch.cuda.max_memory_allocated() / 1024 ** 3, 2)
print('MEDIA ' + json.dumps(result), flush=True)
