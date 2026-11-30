"""Apply the normalized box/sphere/camera data to an empty, offline Blender scene."""
import json
import math
import os
from pathlib import Path
import socket
import sys

import bpy
from mathutils import Matrix, Vector


def srgb_linear(paint):
    values = [int(paint[j:j + 2], 16) / 255 for j in (1, 3, 5)]
    return tuple(n / 12.92 if n <= 0.04045 else ((n + 0.055) / 1.055) ** 2.4 for n in values)


def pose_matrix(position, angles, scale=(1, 1, 1)):
    # Preserve the Project Graph's right-handed Y-up coordinates directly: local
    # camera +Y is screen up and -Z is forward in both Three.js and Blender.
    rotations = [Matrix.Rotation(angle, 4, axis) for angle, axis in zip(angles, "XYZ")]
    return Matrix.Translation(Vector(position)) @ rotations[0] @ rotations[1] @ rotations[2] @ Matrix.Diagonal((*scale, 1))


def material_for(name, color):
    material = bpy.data.materials.new(name)
    material.use_nodes = True
    nodes = material.node_tree.nodes
    nodes.clear()
    diffuse = nodes.new("ShaderNodeBsdfDiffuse")
    diffuse.inputs["Color"].default_value = (*srgb_linear(color), 1)
    diffuse.inputs["Roughness"].default_value = 0
    output = nodes.new("ShaderNodeOutputMaterial")
    material.node_tree.links.new(diffuse.outputs["BSDF"], output.inputs["Surface"])
    return material


def setup_mesh(item):
    geometry, transform = item["geometry"], item["transform"]
    scale = transform["scale"]
    if geometry["primitive"] == "box":
        bpy.ops.mesh.primitive_cube_add(size=1)
        scale = [scale[0] * geometry["width"], scale[1] * geometry["height"], scale[2] * geometry["depth"]]
    elif geometry["primitive"] == "sphere":
        bpy.ops.mesh.primitive_uv_sphere_add(segments=48, ring_count=32, radius=geometry["radius"])
        for face in bpy.context.object.data.polygons:
            face.use_smooth = True
    else:
        raise ValueError("Unsupported primitive in normalized shot")
    obj = bpy.context.object
    obj.name = item["nodeId"]
    obj.matrix_world = pose_matrix(transform["position"], transform["rotationRadians"], scale)
    obj.data.materials.append(material_for(obj.name + " Lambert", item["material"]["color"]))


def setup_lighting(scene, model):
    ambient = [0.0, 0.0, 0.0]
    for light in model["lights"]:
        color = srgb_linear(light["color"])
        if light["type"] == "ambient":
            for index in range(3):
                ambient[index] += color[index] * light["intensity"]
        elif light["type"] == "directional":
            source = bpy.data.lights.new(light["nodeId"], type="SUN")
            source.energy = light["intensity"]
            source.angle = 0
            source.color = color
            obj = bpy.data.objects.new(light["nodeId"], source)
            scene.collection.objects.link(obj)
            obj.location = Vector(light["position"])
            obj.rotation_euler = (Vector(light["target"]) - obj.location).to_track_quat("-Z", "Y").to_euler()
        else:
            raise ValueError("Unsupported light in normalized shot")
    world = bpy.data.worlds.new("Shared shot world")
    world.use_nodes = True
    nodes, links = world.node_tree.nodes, world.node_tree.links
    nodes.clear()
    ambient_light = nodes.new("ShaderNodeBackground")
    # World colors above 1 are expressed in strength rather than clamped.
    strength = max(1.0, *ambient)
    ambient_light.inputs["Color"].default_value = (*(v / strength for v in ambient), 1)
    ambient_light.inputs["Strength"].default_value = strength
    backdrop = nodes.new("ShaderNodeBackground")
    backdrop.inputs["Color"].default_value = (*srgb_linear(model["backgroundColor"]), 1)
    camera_ray = nodes.new("ShaderNodeLightPath")
    mix = nodes.new("ShaderNodeMixShader")
    output = nodes.new("ShaderNodeOutputWorld")
    links.new(camera_ray.outputs["Is Camera Ray"], mix.inputs[0])
    links.new(ambient_light.outputs[0], mix.inputs[1])
    links.new(backdrop.outputs[0], mix.inputs[2])
    links.new(mix.outputs[0], output.inputs["Surface"])
    scene.world = world


def main():
    directory, = sys.argv[sys.argv.index("--") + 1:]
    root = Path(directory)
    version = tuple(bpy.app.version)
    if version < (4, 2, 0):
        raise RuntimeError("BLENDER_RUNTIME_VERSION: Blender 4.2 or newer is required")
    interfaces = sorted(name for _, name in socket.if_nameindex())
    if not bpy.app.background or bpy.app.online_access or interfaces != ["lo"] or any(
        name in os.environ for name in ("DISPLAY", "WAYLAND_DISPLAY")
    ):
        raise RuntimeError("BLENDER_RUNTIME_OFFLINE: need background, offline and loopback-only execution")

    with (root / "shot.json").open(encoding="utf8") as file:
        payload = json.load(file)
    model, poses = payload["model"], payload["cameraFrames"]
    profile, selection = model["profile"], model["range"]
    scene = bpy.context.scene
    for item in list(scene.objects):
        bpy.data.objects.remove(item, do_unlink=True)
    scene.render.engine = "CYCLES"
    scene.cycles.device = "CPU"
    scene.cycles.samples = 8
    scene.cycles.use_adaptive_sampling = False
    scene.cycles.use_denoising = False
    scene.cycles.max_bounces = 2
    scene.cycles.diffuse_bounces = 1
    scene.render.threads_mode = "FIXED"
    scene.render.threads = 1
    scene.render.resolution_x = profile["width"]
    scene.render.resolution_y = profile["height"]
    scene.render.resolution_percentage = 100
    scene.render.pixel_aspect_x = scene.render.pixel_aspect_y = 1
    scene.render.fps = profile["fps"]
    scene.render.image_settings.file_format = "PNG"
    scene.render.image_settings.color_mode = "RGB"
    scene.render.film_transparent = False
    scene.view_settings.view_transform = "Standard"
    scene.render.dither_intensity = 0
    setup_lighting(scene, model)
    for item in model["meshes"]:
        setup_mesh(item)
    camera = model["camera"]
    camera_data = bpy.data.cameras.new(camera["nodeId"])
    camera_data.type = "PERSP"
    camera_data.sensor_fit = "VERTICAL"
    camera_data.lens = camera_data.sensor_height / (2 * math.tan(math.radians(camera["fovYDegrees"]) / 2))
    camera_data.clip_start, camera_data.clip_end = camera["near"], camera["far"]
    scene.camera = bpy.data.objects.new(camera["nodeId"], camera_data)
    scene.collection.objects.link(scene.camera)
    rendered = []
    for index, pose in enumerate(poses):
        frame = selection["startFrame"] + index
        scene.frame_set(frame)
        scene.camera.matrix_world = pose_matrix(pose["position"], pose["rotationRadians"])
        scene.render.filepath = str(root / f"frame-{index:03}.png")
        bpy.ops.render.render(write_still=True)
        rendered.append(frame)

    with (root / "fixture.json").open("x", encoding="utf8") as file:
        json.dump({
            "version": ".".join(str(part) for part in version),
            "headless": bool(bpy.app.background), "offline": not bpy.app.online_access,
            "networkInterfaces": interfaces, "networkNamespace": os.readlink("/proc/self/ns/net"),
            "engine": scene.render.engine, "device": scene.cycles.device, "threads": scene.render.threads,
            "width": profile["width"], "height": profile["height"], "fps": profile["fps"],
            "frames": rendered, "processId": os.getpid(), "stressReached": False,
        }, file, separators=(",", ":"))


if __name__ == "__main__":
    main()
