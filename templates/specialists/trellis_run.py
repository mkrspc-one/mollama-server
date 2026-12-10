# TRELLIS (microsoft/TRELLIS-image-large, MIT) on one picture: a textured GLB, run by worker.py in TRELLIS's own environment.
import os, sys
os.environ.setdefault('SPCONV_ALGO', 'native')
sys.path.insert(0, os.environ.get('TRELLIS_HOME', '/app/TRELLIS'))
from PIL import Image
from trellis.pipelines import TrellisImageTo3DPipeline
from trellis.utils import postprocessing_utils

picture, out = sys.argv[1], sys.argv[2]
pipe = TrellisImageTo3DPipeline.from_pretrained('microsoft/TRELLIS-image-large')
pipe.cuda()
made = pipe.run(Image.open(picture), seed=1)
glb = postprocessing_utils.to_glb(made['gaussian'][0], made['mesh'][0], simplify=0.95, texture_size=1024)
glb.export(out)
