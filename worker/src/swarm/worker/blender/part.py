# One part of one frame, so that several PCs make the same picture:  -- <out folder> <frame> <k/n> <mode>
#   samples  the whole picture with 1/n of the samples (join.py averages them: no seams)
#   tiles    one horizontal strip with all the samples (join.py puts them together)
# Written as linear 16 bit (half) EXR; the name says which part it is and how much it weighs.
import sys

import bpy

out, frame, part, mode = sys.argv[sys.argv.index('--') + 1:]
k, n = (int(x) for x in part.split('/'))
frame = int(frame)
scene = bpy.context.scene
render = scene.render
if render.engine != 'CYCLES':
    sys.exit('a frame is split only with Cycles; this scene uses ' + render.engine)
scene.frame_set(frame)
# these would be applied to each part alone
render.use_compositing = False
render.use_sequencer = False

weight = 1
if mode == 'samples':
    total = scene.cycles.samples
    offset = total * (k - 1) // n
    weight = total * k // n - offset
    if weight < 1:
        sys.exit(f'{total} samples cannot be split into {n} parts')
    # parts that stop early by themselves would not add up to the same picture
    scene.cycles.use_adaptive_sampling = False
    scene.cycles.use_sample_subset = True
    scene.cycles.sample_offset = offset
    scene.cycles.sample_subset_length = weight
elif mode == 'tiles':
    height = render.resolution_y * render.resolution_percentage // 100
    # two rows more on each side: join.py cuts exactly, whatever Blender rounds
    render.use_border = True
    render.use_crop_to_border = False
    render.border_min_x, render.border_max_x = 0.0, 1.0
    render.border_min_y = max(0, height * (k - 1) // n - 2) / height
    render.border_max_y = min(height, height * k // n + 2) / height
else:
    sys.exit('mode is samples or tiles')

image = render.image_settings
if hasattr(image, 'media_type'):
    image.media_type = 'IMAGE'
image.file_format = 'OPEN_EXR'
image.color_mode = 'RGBA'
image.color_depth = '16'
image.exr_codec = 'ZIP'
render.use_file_extension = True
render.filepath = f'{out}/part_{mode}_{k:03d}of{n:03d}_w{weight}_{frame:04d}'
bpy.ops.render.render(write_still=True)
