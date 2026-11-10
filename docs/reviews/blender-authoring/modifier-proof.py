"""Run with --engine /path/to/Blender and --helper /path/to/blender-edit.py.

Uses a disposable directory and only local Blender processes. The second case
lowers the helper's mesh budget to 100 to exercise refusal with a small fixture.
"""
import argparse
import hashlib
import json
import os
from pathlib import Path
import shutil
import struct
import subprocess
import tempfile

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument('--engine', type=Path, required=True)
parser.add_argument('--helper', type=Path, required=True)
args = parser.parse_args()
root = Path(tempfile.mkdtemp(prefix='cadre-blender-modifier-proof-'))
engine = args.engine.resolve()
helper = args.helper.resolve()


def run(folder, script, arguments=(), success=True):
    env = {**os.environ, 'HOME': str(folder),
           'BLENDER_USER_RESOURCES': str(folder / 'resources')}
    result = subprocess.run(
        [str(engine), '-b', '--factory-startup', '--disable-autoexec',
         '--python-exit-code', '1', '--python', str(script)] +
        (['--'] + list(arguments) if arguments else []),
        cwd=folder, env=env, capture_output=True, timeout=60)
    (folder / (script.stem + '.log')).write_bytes(result.stdout + result.stderr)
    assert (result.returncode == 0) == success, result.stdout + result.stderr
    return (result.stdout + result.stderr).decode(errors='replace')


fixture = root / 'fixture'
fixture.mkdir()
script = fixture / 'make.py'
script.write_text("""import bpy, os
bpy.ops.wm.read_factory_settings(use_empty=True)
bpy.ops.mesh.primitive_cube_add()
obj = bpy.context.object
mod = obj.modifiers.new('Owner subdivision', 'SUBSURF')
mod.subdivision_type = 'SIMPLE'
mod.levels = mod.render_levels = 2
bpy.context.preferences.filepaths.save_version = 0
bpy.ops.wm.save_as_mainfile(filepath=os.path.abspath('subdivision.blend'), compress=False)
obj.modifiers.clear()
mod = obj.modifiers.new('Owner array', 'ARRAY')
mod.count = 20
bpy.ops.wm.save_as_mainfile(filepath=os.path.abspath('array.blend'), compress=False)
obj.modifiers.clear()
mod = obj.modifiers.new('Excessive subdivision', 'SUBSURF')
mod.levels = mod.render_levels = 9
bpy.ops.wm.save_as_mainfile(filepath=os.path.abspath('excessive.blend'), compress=False)
obj.modifiers.clear()
bpy.ops.object.text_add()
bpy.context.object.data.body = 'Owner text'
bpy.ops.wm.save_as_mainfile(filepath=os.path.abspath('text.blend'), compress=False)
bpy.data.objects.remove(bpy.context.object, do_unlink=True)
obj = next(o for o in bpy.context.scene.objects if o.type == 'MESH')
obj.instance_type = 'VERTS'
bpy.ops.wm.save_as_mainfile(filepath=os.path.abspath('instance.blend'), compress=False)
obj.instance_type = 'NONE'
other = bpy.data.scenes.new('Unreviewed scene')
other.collection.objects.link(obj.copy())
bpy.ops.wm.save_as_mainfile(filepath=os.path.abspath('scenes.blend'), compress=False)
""")
run(fixture, script)

saved = root / 'saved'
saved.mkdir()
shutil.copy(fixture / 'subdivision.blend', saved / 'input.blend')
run(saved, helper, ['export'])
output = (saved / 'output.glb').read_bytes()
length = struct.unpack_from('<I', output, 12)[0]
document = json.loads(output[20:20 + length])
positions = sum(document['accessors'][primitive['attributes']['POSITION']]['count']
                for mesh in document['meshes'] for primitive in mesh['primitives'])
report = json.loads((saved / 'report.json').read_text())
assert positions > 24, 'saved subdivision was omitted from the exported geometry'
assert report['vertices'] == 98, 'report counts source geometry rather than modifiers'
assert report['triangles'] == 192
exported_triangles = sum(document['accessors'][primitive['indices']]['count'] // 3
                         for mesh in document['meshes'] for primitive in mesh['primitives'])
assert exported_triangles == report['triangles'], 'exported indices disagree with budget counts'

limited = root / 'limited'
limited.mkdir()
shutil.copy(fixture / 'array.blend', limited / 'input.blend')
limited_helper = limited / 'budget-helper.py'
limited_helper.write_text(helper.read_text().replace('1_000_000', '100'))
message = run(limited, limited_helper, ['export'], success=False)
assert 'exceeds the static mesh limit' in message
assert not (limited / 'output.glb').exists()

excessive = root / 'excessive'
excessive.mkdir()
shutil.copy(fixture / 'excessive.blend', excessive / 'input.blend')
message = run(excessive, helper, ['export'], success=False)
assert 'subdivision exceeds the static mesh limit' in message
assert not (excessive / 'output.glb').exists()

for case in ['text', 'instance']:
    folder = root / case
    folder.mkdir()
    shutil.copy(fixture / (case + '.blend'), folder / 'input.blend')
    message = run(folder, helper, ['export'], success=False)
    assert 'Convert text, curves and other geometry to meshes' in message
    assert not (folder / 'output.glb').exists()

scenes = root / 'scenes'
scenes.mkdir()
shutil.copy(fixture / 'scenes.blend', scenes / 'input.blend')
run(scenes, helper, ['export'])
out = (scenes / 'output.glb').read_bytes()
length = struct.unpack_from('<I', out, 12)[0]
scene_document = json.loads(out[20:20 + length])
assert len(scene_document['scenes']) == 1
scene_triangles = sum(scene_document['accessors'][primitive['indices']]['count'] // 3
                      for mesh in scene_document['meshes'] for primitive in mesh['primitives'])
assert scene_triangles == 12

print(json.dumps({'directory': str(root),
                  'helperSha256': hashlib.sha256(helper.read_bytes()).hexdigest(),
                  'subdivisionPreserved': True, 'exportedPositions': positions,
                  'evaluatedVertices': report['vertices'],
                  'evaluatedTriangles': report['triangles'],
                  'exportedTriangles': exported_triangles,
                  'arrayBudgetRefusedBeforeExport': True,
                  'arrayTestBudget': 100,
                  'excessiveSubdivisionRefusedBeforeEvaluation': True,
                  'textAndInstancesRefused': True,
                  'otherSceneExcluded': True}, indent=2))
