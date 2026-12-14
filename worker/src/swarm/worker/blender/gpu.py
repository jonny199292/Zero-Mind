# --factory-startup (no settings and no add-ons of the owner's) also forgets which graphics card Cycles uses,
# so it would render on the processor. This switches on every card of the best kind found, for this run only.
import bpy


def use_cards():
    prefs = bpy.context.preferences.addons['cycles'].preferences
    for kind in ('OPTIX', 'CUDA', 'HIP', 'METAL', 'ONEAPI'):
        try:
            devices = prefs.get_devices_for_type(kind)
        except Exception:
            continue
        if not any(d.type != 'CPU' for d in devices):
            continue
        prefs.compute_device_type = kind
        for d in prefs.get_devices_for_type(kind):
            d.use = d.type != 'CPU'
        for scene in bpy.data.scenes:
            scene.cycles.device = 'GPU'
        print('aihub: Cycles on', kind, ', '.join(d.name for d in devices if d.type != 'CPU'))
        return
    print('aihub: no graphics card for Cycles, rendering on the processor')


use_cards()
