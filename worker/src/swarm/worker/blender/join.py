# Puts the parts of one frame together:  <scene.blend> ... -- <out.png> <part.exr> ...
# The scene is opened for its colour settings only. With some samples parts still missing, the result is
# the same picture with more noise: that is what the live view shows.
import os
import re
import sys

import bpy
import numpy as np

out, *parts = sys.argv[sys.argv.index('--') + 1:]
total = None
weights = 0
size = None
for file in parts:
    m = re.search(r'part_(samples|tiles)_(\d+)of(\d+)_w(\d+)_\d+\.exr$', os.path.basename(file))
    if not m:
        sys.exit('not a part: ' + file)
    mode, k, n, weight = m.group(1), int(m.group(2)), int(m.group(3)), int(m.group(4))
    image = bpy.data.images.load(file)
    width, height = image.size
    if size and size != (width, height):
        sys.exit('the parts differ in size')
    size = (width, height)
    pixels = np.empty(width * height * 4, dtype=np.float32)
    image.pixels.foreach_get(pixels)
    pixels = pixels.reshape(height, width, 4)
    if total is None:
        total = np.zeros_like(pixels, dtype=np.float64)
    if mode == 'samples':
        total += pixels.astype(np.float64) * weight
        weights += weight
    else:
        # rows are counted from the bottom, as Blender's border is
        y0, y1 = height * (k - 1) // n, height * k // n
        total[y0:y1] = pixels[y0:y1]
    bpy.data.images.remove(image)

if total is None:
    sys.exit('no parts')
if weights:
    total /= weights
width, height = size
joined = bpy.data.images.new('joined', width, height, alpha=True, float_buffer=True)
joined.pixels.foreach_set(total.astype(np.float32).ravel())
settings = bpy.context.scene.render.image_settings
if hasattr(settings, 'media_type'):
    settings.media_type = 'IMAGE'
settings.file_format = 'PNG'
settings.color_mode = 'RGBA' if bpy.context.scene.render.film_transparent else 'RGB'
settings.color_depth = '8'
# save_render applies the scene's view transform, as an ordinary render would
joined.save_render(out, scene=bpy.context.scene)
