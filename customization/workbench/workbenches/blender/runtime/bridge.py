"""Process workbench requests on Blender's UI thread via a private spool."""

import hashlib
import json
import math
import os
from pathlib import Path

import bpy
from bpy.app.handlers import persistent

spool = Path(os.environ["CODEX_BLENDER_SPOOL"])
revision = 0
operator_groups = ("object", "mesh", "transform", "curve", "surface", "uv", "pose", "anim")
file_parameters = {"filepath", "directory", "files", "filename", "script", "url"}
property_types = {"BOOLEAN", "INT", "FLOAT", "STRING", "ENUM"}
custom = {
    "object.set_transform": {
        "label": "Set object transform",
        "description": "Set absolute transforms on the selected objects in Object Mode.",
        "properties": {
            "location": {"type": "array", "items": {"type": "number"}, "minItems": 3, "maxItems": 3},
            "rotation_degrees": {"type": "array", "items": {"type": "number"}, "minItems": 3, "maxItems": 3},
            "scale": {"type": "array", "items": {"type": "number"}, "minItems": 3, "maxItems": 3},
        },
    },
    "object.set_material": {
        "label": "Set object material",
        "description": "Set a Principled BSDF material on each selected mesh in Object Mode.",
        "properties": {
            "name": {"type": "string"},
            "base_color": {"type": "array", "items": {"type": "number", "minimum": 0, "maximum": 1},
                           "minItems": 4, "maxItems": 4, "description": "Linear RGBA values."},
            "metallic": {"type": "number", "minimum": 0, "maximum": 1},
            "roughness": {"type": "number", "minimum": 0, "maximum": 1},
        },
    },
}


@persistent
def on_update(_scene, graph):
    global revision
    if any(isinstance(update.id, (bpy.types.Object, bpy.types.Mesh, bpy.types.Material,
                                  bpy.types.Collection, bpy.types.Scene))
           for update in graph.updates):
        revision += 1


@persistent
def on_load(_context):
    global revision
    revision += 1


def describe_object(obj):
    material = obj.active_material
    return {
        "id": obj.session_uid,
        "name": obj.name,
        "type": obj.type,
        "location": list(obj.location),
        "scale": list(obj.scale),
        "rotation": list(obj.rotation_euler),
        "material": material.name if material else None,
        "modifiers": [item.type for item in obj.modifiers][:32],
    }


def scene_revision():
    context = bpy.context
    active = context.view_layer.objects.active
    seed = [revision, bpy.data.filepath, context.scene.session_uid, context.mode,
            context.scene.frame_current, active.session_uid if active else None,
            sorted(obj.session_uid for obj in context.selected_objects)]
    return hashlib.sha256(json.dumps(seed).encode()).hexdigest()[:24]


def inspect_scene(arguments, *, brief=False):
    context = bpy.context
    scene = context.scene
    selected = context.selected_objects
    source = selected if arguments.get("scope") == "selection" else scene.objects
    offset = max(0, int(arguments.get("offset", 0)))
    limit = max(1, min(40, int(arguments.get("limit", 20))))
    result = {
        "version": bpy.app.version_string,
        "scene": scene.name,
        "file": Path(bpy.data.filepath).name,
        "dirty": bpy.data.is_dirty,
        "mode": context.mode,
        "frame": scene.frame_current,
        "revision": scene_revision(),
        "objectCount": len(scene.objects),
        "selectedCount": len(selected),
        "selected": [obj.name for obj in selected[:10]],
    }
    if not brief:
        ids = arguments.get("objectIds")
        if ids is not None:
            source = [obj for obj in source if obj.session_uid in ids]
        result["objects"] = [describe_object(obj) for obj in source[offset:offset + limit]]
        result["matched"] = len(source)
        result["nextOffset"] = offset + limit if offset + limit < len(source) else None
    return result


def known_operator(command):
    group, sep, name = command.partition(".")
    if not sep or group not in operator_groups or name.startswith("_") or not name.isidentifier():
        raise ValueError("该命令不属于可执行的 Blender 工具组。")
    operator = getattr(getattr(bpy.ops, group), name)
    details = operator.get_rna_type()
    return operator, details


def parameters(details):
    return {
        prop.identifier: prop for prop in details.properties
        if prop.identifier != "rna_type" and not prop.is_readonly
        and prop.type in property_types and not prop.subtype in {"FILE_PATH", "DIR_PATH", "FILE_NAME"}
        and prop.identifier not in file_parameters
    }


def parameter_schema(prop):
    schema = {"type": {"BOOLEAN": "boolean", "INT": "integer", "FLOAT": "number",
                       "STRING": "string", "ENUM": "string"}[prop.type]}
    if prop.type == "ENUM":
        values = [item.identifier for item in prop.enum_items if item.identifier]
        if values:
            schema["enum"] = values[:100]
        if prop.is_enum_flag:
            schema = {"type": "array", "items": schema}
    elif getattr(prop, "is_array", False):
        schema = {"type": "array", "items": schema}
        if prop.array_length:
            schema.update(minItems=prop.array_length, maxItems=prop.array_length)
    if prop.description:
        schema["description"] = prop.description[:260]
    return schema


def compatible(group, name, details):
    if group == "object" and name in {"bake", "bake_image", "quick_smoke", "quick_liquid"}:
        return False
    return not any(prop.identifier in file_parameters or
                   prop.subtype in {"FILE_PATH", "DIR_PATH", "FILE_NAME"}
                   for prop in details.properties)


def command_info(command):
    if command in custom:
        return {"command": command, **custom[command],
                "enabled": bpy.context.mode == "OBJECT" and bool(bpy.context.selected_objects)}
    operator, details = known_operator(command)
    group, _, name = command.partition(".")
    if not compatible(group, name, details):
        raise ValueError("从 Blender 桌面运行此命令。")
    return {"command": command, "label": details.name, "description": details.description,
            "enabled": operator.poll(),
            "properties": {name: parameter_schema(prop) for name, prop in parameters(details).items()}}


def catalog(arguments):
    query = str(arguments.get("query", "")).strip().lower()
    offset = max(0, int(arguments.get("offset", 0)))
    limit = max(1, min(12, int(arguments.get("limit", 6))))
    names = list(custom)
    for group in operator_groups:
        names.extend(f"{group}.{name}" for name in dir(getattr(bpy.ops, group)) if query in f"{group}.{name}")
    names = [name for name in names if query in name]
    names.sort(key=lambda name: (name != query, not name.split(".")[-1].startswith(query), name))
    commands = []
    count = 0
    size = 0
    full_page = False
    for name in names:
        try:
            if name not in custom:
                _, details = known_operator(name)
                group, _, suffix = name.partition(".")
                if not compatible(group, suffix, details):
                    continue
            if count >= offset and len(commands) < limit and not full_page:
                command = command_info(name)
                size += len(json.dumps(command, ensure_ascii=False).encode())
                full_page = bool(commands) and size > 32000
                if not full_page:
                    commands.append(command)
            count += 1
        except (AttributeError, RuntimeError, ValueError):
            continue
    return {"count": count, "commands": commands,
            "nextOffset": offset + len(commands) if offset + len(commands) < count else None}


def require_arguments(command, args):
    if not isinstance(args, dict):
        raise ValueError("命令参数必须是 JSON 对象。")
    info = command_info(command)
    if not info["enabled"]:
        raise ValueError("当前 Blender 模式或选区无法执行这条命令。")
    unknown = args.keys() - info["properties"].keys()
    if unknown:
        raise ValueError(f"未识别的参数: {', '.join(sorted(unknown))}")
    return info


def custom_edit(command, args, *, apply):
    selected = bpy.context.selected_objects
    if not args:
        raise ValueError("请指定要修改的属性。")
    if command == "object.set_transform":
        for key, value in args.items():
            if not isinstance(value, list) or len(value) != 3 or any(
                type(number) not in (int, float) or not math.isfinite(number) for number in value
            ):
                raise ValueError(f"{key} 需要三个有限数值。")
        if apply:
            for obj in selected:
                if "location" in args:
                    obj.location = args["location"]
                if "rotation_degrees" in args:
                    if obj.rotation_mode in {"QUATERNION", "AXIS_ANGLE"}:
                        obj.rotation_mode = "XYZ"
                    obj.rotation_euler = [math.radians(angle) for angle in args["rotation_degrees"]]
                if "scale" in args:
                    obj.scale = args["scale"]
    else:
        if any(obj.type != "MESH" for obj in selected):
            raise ValueError("请选中网格对象。")
        for key in ("base_color", "metallic", "roughness"):
            if key not in args:
                continue
            values = args[key] if key == "base_color" else [args[key]]
            if not isinstance(values, list) or len(values) != (4 if key == "base_color" else 1) or any(
                type(value) not in (float, int) or not 0 <= value <= 1 for value in values
            ):
                raise ValueError(f"{key} 的数值应在 0 到 1 之间。")
        if "name" in args and (not isinstance(args["name"], str) or not args["name"].strip()):
            raise ValueError("材质需要有效的名称。")
        if apply:
            for obj in selected:
                source = obj.active_material
                material = source.copy() if source else bpy.data.materials.new("Workbench Material")
                material.name = args.get("name", source.name if source else material.name)
                material.use_nodes = True
                shader = next((node for node in material.node_tree.nodes if node.type == "BSDF_PRINCIPLED"), None)
                if shader is None:
                    shader = material.node_tree.nodes.new("ShaderNodeBsdfPrincipled")
                    output = next((node for node in material.node_tree.nodes if node.type == "OUTPUT_MATERIAL"), None)
                    if output:
                        material.node_tree.links.new(shader.outputs["BSDF"], output.inputs["Surface"])
                for key, socket in (("base_color", "Base Color"), ("metallic", "Metallic"), ("roughness", "Roughness")):
                    if key in args:
                        shader.inputs[socket].default_value = args[key]
                if "base_color" in args:
                    material.diffuse_color = args["base_color"]
                if len(obj.data.materials):
                    slot = obj.material_slots[obj.active_material_index]
                    slot.link = "OBJECT"
                    slot.material = material
                else:
                    obj.data.materials.append(material)
    if apply and bpy.ops.ed.undo_push.poll():
        bpy.ops.ed.undo_push(message="Blender Workbench")


def execute(operation, arguments):
    global revision
    if operation == "inspect":
        return inspect_scene(arguments)
    if operation == "status":
        return inspect_scene({}, brief=True)
    if operation == "catalog":
        return catalog(arguments)
    if operation in {"preview", "apply"}:
        command = str(arguments.get("command", ""))
        args = arguments.get("arguments", {})
        expected = arguments.get("expectedRevision")
        if expected != scene_revision():
            raise ValueError("场景或选区已变化，请重新读取并确认。")
        info = require_arguments(command, args)
        apply = operation == "apply"
        if command in custom:
            custom_edit(command, args, apply=apply)
        elif apply:
            operator, details = known_operator(command)
            props = parameters(details)
            values = {name: set(value) if props[name].type == "ENUM" and props[name].is_enum_flag else value
                      for name, value in args.items()}
            result = operator("EXEC_DEFAULT", **values)
            if "FINISHED" not in result:
                raise ValueError(f"Blender 返回 {', '.join(sorted(result))}。")
        if not apply:
            return {"command": command, "label": info["label"], "arguments": args,
                    **inspect_scene({"scope": "selection", "limit": 12})}
        revision += 1
        bpy.context.view_layer.update()
        return {"command": command, "outcome": "finished",
                **inspect_scene({"scope": "selection", "limit": 12})}
    if operation == "save":
        if "expectedRevision" in arguments and arguments["expectedRevision"] != scene_revision():
            raise ValueError("场景或选区已变化，请重新读取并确认。")
        result = bpy.ops.wm.save_as_mainfile(filepath=arguments["path"])
    elif operation == "open":
        if arguments.get("expectedRevision") != scene_revision():
            raise ValueError("当前场景在上传期间已变化，请重新选择文件。")
        result = bpy.ops.wm.open_mainfile(filepath=arguments["path"], load_ui=False, use_scripts=False)
    else:
        raise ValueError("未知的 Blender 操作。")
    if "FINISHED" not in result:
        raise ValueError("Blender 未能完成文件操作。")
    return {"outcome": "finished", "version": bpy.app.version_string}


def poll_requests():
    for request in sorted(spool.glob("request-*.json"))[:1]:
        response = spool / request.name.replace("request-", "response-", 1)
        try:
            data = json.loads(request.read_bytes())
            request.unlink()
            window = next(iter(bpy.context.window_manager.windows), None)
            if not window:
                raise RuntimeError("Blender 桌面尚未准备好。")
            area = next((a for a in window.screen.areas if a.type == "VIEW_3D"), None)
            override = {"window": window}
            if area:
                override.update(area=area, region=next(r for r in area.regions if r.type == "WINDOW"))
            with bpy.context.temp_override(**override):
                payload = {"ok": True, "value": execute(data["operation"], data["arguments"])}
        except Exception as error:
            payload = {"ok": False, "error": str(error)}
        temp = response.with_suffix(".tmp")
        temp.write_text(json.dumps(payload, ensure_ascii=False), encoding="utf-8")
        temp.replace(response)
    return 0.08


bpy.context.preferences.view.show_splash = False
bpy.app.handlers.depsgraph_update_post.append(on_update)
bpy.app.handlers.load_post.append(on_load)
bpy.app.timers.register(poll_requests, first_interval=0.3, persistent=True)
