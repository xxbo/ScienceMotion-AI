"""Fixed, trusted P2.5-A Blender exercise. No .blend input and no Project Graph."""
import json
import os
from pathlib import Path
import socket
import sys
import time

import bpy


def main():
    directory, mode = sys.argv[sys.argv.index("--") + 1:]
    root = Path(directory)
    version = tuple(bpy.app.version)
    if version < (4, 2, 0):
        raise RuntimeError("BLENDER_RUNTIME_VERSION: Blender 4.2 or newer is required")
    interfaces = sorted(name for _, name in socket.if_nameindex())
    if not bpy.app.background or bpy.app.online_access or interfaces != ["lo"] or any(
        name in os.environ for name in ("DISPLAY", "WAYLAND_DISPLAY")
    ):
        raise RuntimeError("BLENDER_RUNTIME_OFFLINE: need background, offline and loopback-only execution")

    scene = bpy.context.scene
    for item in list(scene.objects):
        bpy.data.objects.remove(item, do_unlink=True)
    scene.render.engine = "CYCLES"
    scene.cycles.device = "CPU"
    scene.cycles.samples = 4
    scene.cycles.use_denoising = False
    scene.render.threads_mode = "FIXED"
    scene.render.threads = 1
    scene.render.resolution_x = 96
    scene.render.resolution_y = 64
    scene.render.resolution_percentage = 100
    scene.render.image_settings.file_format = "PNG"
    scene.render.image_settings.color_mode = "RGB"
    scene.render.film_transparent = False
    scene.view_settings.view_transform = "Standard"
    scene.world = bpy.data.worlds.new("Probe world")
    scene.world.use_nodes = True
    scene.world.node_tree.nodes["Background"].inputs["Color"].default_value = (0.008, 0.014, 0.065, 1)

    bpy.ops.object.camera_add(location=(0, 0, 5), rotation=(0, 0, 0))
    scene.camera = bpy.context.object
    scene.camera.data.type = "ORTHO"
    scene.camera.data.ortho_scale = 4
    bpy.ops.mesh.primitive_uv_sphere_add(segments=24, ring_count=12, radius=0.9)
    orb = bpy.context.object
    material = bpy.data.materials.new("Probe emission")
    material.use_nodes = True
    graph = material.node_tree
    graph.nodes.clear()
    emission = graph.nodes.new("ShaderNodeEmission")
    emission.inputs["Color"].default_value = (0.75, 0.04, 0.015, 1)
    output = graph.nodes.new("ShaderNodeOutputMaterial")
    graph.links.new(emission.outputs["Emission"], output.inputs["Surface"])
    orb.data.materials.append(material)

    with (root / "fixture.json").open("x", encoding="utf8") as file:
        json.dump({
            "version": ".".join(str(part) for part in version),
            "headless": bool(bpy.app.background),
            "offline": not bpy.app.online_access,
            "networkInterfaces": interfaces,
            "networkNamespace": os.readlink("/proc/self/ns/net"),
            "engine": scene.render.engine, "device": scene.cycles.device,
            "width": scene.render.resolution_x, "height": scene.render.resolution_y,
            "threads": scene.render.threads,
            "processId": os.getpid(), "stressReached": mode == "stress-cpu",
        }, file, separators=(",", ":"))
    if mode == "stress-cpu":
        # Exceed the acceptance budget after Blender has actually reached this fixture.
        # A separate finite bound prevents an unbounded control even outside the guardian.
        until = time.process_time() + 12
        while time.process_time() < until:
            pass
        raise RuntimeError("CPU stress completed without hitting its resource limit")
    if mode != "render":
        raise RuntimeError("Unknown runtime probe mode")
    scene.render.filepath = str(root / "probe.png")
    bpy.ops.render.render(write_still=True)


if __name__ == "__main__":
    main()
