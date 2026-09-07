import { describe, it, expect } from "vitest";
import { sceneAssets, isHistoryScene } from "../../../../plugins/3d-previewer/scene-library.js";
import type { SceneNode } from "../../../../plugins/3d-previewer/scene-contract.js";
const node = (path:string, meshes=1):SceneNode => ({path,name:path.split("/").at(-1)!,type:"MeshInstance3D",meshes,visible:true,materials:[]});

describe("complete scene assets", () => {
  it("uses saved multi-part trees, keeps a whole chest and leaves anonymous siblings unorganized", () => {
    const nodes=[node(".",6),node("KeyChest",2),node("KeyChest/Lid"),node("KeyChest/Body"),node("@trunk"),node("@canopy"),node("@decoration")];
    const assets=sceneAssets(nodes,[{name:"庭院树 01",nodes:["@trunk","@canopy"],category:"vegetation",fingerprint:"v1"}],"v1");
    expect(assets.map(a=>a.name)).toEqual(["庭院树 01","KeyChest","MeshInstance3D · @decoration"]);
    expect(assets[0]).toMatchObject({parts:2,category:"vegetation",stale:false});
    expect(assets[1]).toMatchObject({paths:["KeyChest"],parts:2});
    expect(assets[1]!.search).toContain("keychest/lid");
    expect(assets[2]!.category).toBe("unorganized");
  });
  it("never masks another group's partial ownership or silently reuses stale membership", () => {
    const nodes=[node("KeyChest",2),node("KeyChest/Lid"),node("KeyChest/Body")];
    const assets=sceneAssets(nodes,[{name:"Chest lid",nodes:["KeyChest/Lid"],fingerprint:"v1"}],"v1");
    expect(assets.flatMap(a=>a.paths)).toEqual(["KeyChest/Lid","KeyChest/Body"]);
    expect(sceneAssets(nodes,[{name:"Old tree",nodes:["Missing"],fingerprint:"v0"}],"v1")[0]!.stale).toBe(true);
  });
  it("puts before-garden evidence in history while leaving the real garden available", () => {
    const ref={projectId:".",name:"garden.tscn",isMain:false};
    expect(isHistoryScene({...ref,path:"res://evidence/improvement/before-garden.tscn"})).toBe(true);
    expect(isHistoryScene({...ref,path:"res://scenes/garden.tscn"})).toBe(false);
  });
});
