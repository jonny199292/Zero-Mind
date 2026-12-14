# A video from rendered frames, with Blender's own encoder:  -- <out.mp4> <frames per second> <picture> ...
import sys

import bpy

out, fps, *pictures = sys.argv[sys.argv.index('--') + 1:]
scene = bpy.context.scene
first = bpy.data.images.load(pictures[0])
width, height = first.size
# H.264 takes even sizes only
scene.render.resolution_x, scene.render.resolution_y = width - width % 2, height - height % 2
scene.render.resolution_percentage = 100
scene.render.fps = int(fps)
scene.frame_start, scene.frame_end = 1, len(pictures)

editor = scene.sequence_editor_create()
strips = editor.strips if hasattr(editor, 'strips') else editor.sequences
for i, picture in enumerate(pictures, start=1):
    strips.new_image(name=f'f{i}', filepath=picture, channel=1, frame_start=i)

# the pictures are finished ones: no view transform a second time
scene.view_settings.view_transform = 'Standard'
image = scene.render.image_settings
if hasattr(image, 'media_type'):
    image.media_type = 'VIDEO'
image.file_format = 'FFMPEG'
ffmpeg = scene.render.ffmpeg
ffmpeg.format = 'MPEG4'
ffmpeg.codec = 'H264'
ffmpeg.constant_rate_factor = 'HIGH'
scene.render.use_file_extension = False
scene.render.filepath = out
bpy.ops.render.render(animation=True)
