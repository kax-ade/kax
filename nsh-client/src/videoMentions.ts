import type { TextViewBlock, TextViewDocument, TextViewInline } from "nsh/base";
import { chatImagePath, videoMimeType } from "../../packages/client/src/components/markdown/images";
import { orderMentions } from "../../packages/client/src/components/markdown/videoMentions";
import { filePathSpans, parseFileLinkUrl, parseFileRef } from "../../packages/client/src/components/transcript/filePaths";
import { normalizePath } from "../../packages/protocol/src/paths";

// Match Tauri's pathScope.join: normalize against the machine's absolute base,
// refusing UNC, home expansion without fs.roots and traversal above the root.
export function mediaPath(path:string, cwd:string) {
  if (!path || /^~[\\/]/.test(path) || /^[\\/]{2}/.test(path) || /^[a-z]:(?![\\/])/i.test(path)) return undefined;
  const raw = /^(?:[a-z]:)?[\\/]/i.test(path) ? path : cwd ? cwd.replace(/[\\/]$/,"")+"/"+path : "";
  const root = /^([a-z]:)?[\\/](?![\\/])/i.exec(raw);
  if (!root) return undefined;
  const body = normalizePath(raw.slice(root[0].length),"posix");
  if (body === ".." || body.startsWith("../")) return undefined;
  return (root[1] ?? "")+"/"+body;
}

export const VIDEO_BLOCK = "kax-mentioned-videos";

/** Only parsed prose, inline code and local links count, never code fences. */
export function planVideos(doc:TextViewDocument, cwd:string, roots:string[]) {
  const mentions:{path:string;block:number}[] = [];
  const embeds:string[] = [];
  const blocks:TextViewBlock[] = [];
  function mention(path:string|undefined,block:number) {
    if (path && videoMimeType(path) && chatImagePath(path)) mentions.push({path,block});
  }
  function inline(nodes:TextViewInline[], block:number, linked=false) {
    for (const node of nodes) {
      if (node.type==="image") embeds.push(node.src);
      else if (node.type==="link") {
        if (!linked) mention(parseFileLinkUrl(node.url),block);
        inline(node.content,block,true);
      } else if ("content" in node && node.content) inline(node.content,block,linked);
      else if (!linked && node.type==="code") mention(parseFileRef(node.code)?.path,block);
      else if (!linked && node.type==="text") {
        for (const span of filePathSpans(node.text)) mention(span.ref.path,block);
      }
    }
  }
  function visit(node:TextViewBlock,block:number) {
    if (node.type==="paragraph" || node.type==="heading") inline(node.content,block);
    else if (node.type==="list") for (const item of node.items) item.children.forEach(child=>visit(child,block));
    else if (node.type==="blockquote" || node.type==="details") node.children.forEach(child=>visit(child,block));
    else if (node.type==="table") for (const row of [node.head,...node.rows??[]]) {
      for (const cell of row) inline(cell.content,block);
    }
  }
  doc.blocks.forEach((node,block)=>{
    blocks.push(node);
    const count = mentions.length;
    visit(node,block);
    if (mentions.length>count) blocks.push({type:"custom", name:VIDEO_BLOCK, attributes:{block:String(block)}});
  });
  const ordered = orderMentions({mentions,embeds},
    path => [...new Set([cwd,...roots].flatMap(base=>mediaPath(path,base) ?? []))],
    src => {
      const path = chatImagePath(src);
      return path ? mediaPath(path,cwd) : undefined;
    });
  return {...ordered, document:{...doc,blocks}};
}
