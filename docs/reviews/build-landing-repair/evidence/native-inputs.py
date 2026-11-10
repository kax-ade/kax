"""Read-only exact native input manifest. Usage: ROOT IMMUTABLE_CLI OUTPUT_JSON."""
from pathlib import Path
import hashlib,json,subprocess,sys
root=Path(sys.argv[1]).resolve();binary=Path(sys.argv[2]).resolve();output=Path(sys.argv[3])
assert binary.stat().st_size>1_000_000
raw=subprocess.check_output(["git","ls-files","-z","--cached","--others","--exclude-standard","--","crates","packages/client/src-tauri"],cwd=root).decode().split("\0")
external=["plugins/3d-previewer/scene-assets.gd",*["packages/protocol/schema/generated/provider-plugins/"+v+".json" for v in ["claude","codex","gemini"]],"packages/crypto/src/vectors/golden-vectors.ts","packages/protocol/fixtures/model-families.json"]
inputs={p:hashlib.sha256((root/p).read_bytes()).hexdigest() for p in sorted(set(raw+external)) if p and (root/p).is_file()}
newer=[p for p in inputs if (p.endswith(".rs") or p.endswith("/Cargo.toml") or p.endswith("/Cargo.lock") or p in external) and (root/p).stat().st_mtime>binary.stat().st_mtime]
assert not newer,newer
cli=binary.read_bytes()
for p in external[:4]:assert (root/p).read_bytes() in cli,p+" not byte-for-byte embedded in CLI"
m={"baseCommit":subprocess.check_output(["git","rev-parse","HEAD"],cwd=root,text=True).strip(),"pluginCommit":subprocess.check_output(["git","-C","plugins","rev-parse","HEAD"],cwd=root,text=True).strip(),"buildStamp":subprocess.check_output([str(binary),"--version"],cwd=root,text=True).strip(),"root":str(root),"binary":str(binary),"binaryBytes":len(cli),"binarySha256":hashlib.sha256(cli).hexdigest(),"nativeInputs":inputs,"scope":"Tracked crates and Tauri sources/configuration plus externally included provider JSON, Godot helper and shared test vectors/fixtures. Production external includes verified byte-for-byte inside immutable CLI.","boundary":"Rust inputs frozen at CLI build; later evidence and exact plugin-pin commits need no rebuild solely for Git metadata. Record actual binary build stamp separately."}
output.write_text(json.dumps(m,indent=2,sort_keys=True)+"\n")
print(json.dumps({"inputs":len(inputs),"manifest":str(output),"manifestSha256":hashlib.sha256(output.read_bytes()).hexdigest(),"binarySha256":m["binarySha256"]},indent=2))
