import { cleanup, Clipboard, effect, localeSettings, type InputRef } from "nsh";
import { Input as Field, type InputProps, type TextViewRef } from "nsh/base";
import { Menu } from "nsh/desktop";
import { resolveLocale } from "../../../packages/client/src/i18n/locale";
import { common as en } from "../../../packages/client/src/i18n/catalogs/en/common";
import { common as ja } from "../../../packages/client/src/i18n/catalogs/ja/common";
import { common as zh } from "../../../packages/client/src/i18n/catalogs/zh-CN/common";

export function contentLabels() {
  return {en,ja,"zh-CN":zh}[resolveLocale("system",localeSettings().languages)].contextMenu;
}

function failed(label:string) {
  void Menu.popup([{label:contentLabels().failed.replace("{{action}}",label),disabled:true}]).catch(()=>{});
}

async function copy(text:string) {
  try {
    if(await Clipboard.writeText(text)!=="failed") return;
  } catch { /* Report only the action, never the clipboard contents. */ }
  failed(contentLabels().copy);
}

export function textMenu(whole:()=>string) {
  let view:TextViewRef|undefined;
  return {
    ref:(node:TextViewRef)=>{view=node;},
    get contextMenu(){
      const t=contentLabels();
      return [{id:"openLink"},{id:"copyLink"},{id:"copyText",label:t.copy},{id:"selectText",label:t.selectAll}];
    },
    onContextMenuSelect:({id}:{id:string})=>{
      if(id==="selectText") view?.node.selectAll();
      if(id==="copyText" && view) {
        void view.selectedText().then(selected=>copy(selected || whole())).catch(()=>failed(contentLabels().copy));
      }
    },
  };
}

// The menu belongs to the field under the pointer, which need not have
// keyboard focus. Native insertion keeps its length limit and undo history.
export function Input(props:InputProps) {
  let field:InputRef|undefined;
  let start=0,end=0;
  let generation=0;
  let selectedValue:string|undefined;
  effect(()=>{
    const value=props.value??"";
    if(value!==selectedValue) {
      selectedValue=value;
      start=end=value.length;
      generation++;
    }
  });
  cleanup(()=>{field=undefined;generation++;});
  return <Field {...props}
    ref={node=>{
      field=node;
      if(typeof props.ref==="function") props.ref(node);
    }}
    onSelectionChange={e=>{
      selectedValue=props.value??"";
      start=Math.min(e.start,e.end);
      end=Math.max(e.start,e.end);
      props.onSelectionChange?.(e);
    }}
    onContextMenu={event=>{
      if(props.onContextMenu) return props.onContextMenu(event);
      if(!field || (event.pointerType && event.modifiers.shift)) return;
      const t=contentLabels();
      const input=field;
      const value=props.value??"";
      const from=Math.max(0,Math.min(value.length,start)),to=Math.max(0,Math.min(value.length,end));
      const id=++generation;
      const current=()=>id===generation && field===input && (props.value??"")===value;
      const copyable=()=>!props.masked && !props.disabled && from<to;
      const editable=()=>!props.disabled && !props.readonly;
      void Menu.popup([
        {label:t.copy,disabled:!copyable(),onSelect:()=>{
          if(current() && copyable()) {
            input.focus();
            input.setSelection(from,to);
            void copy(value.slice(from,to));
          }
        }},
        {label:t.paste,disabled:!editable(),onSelect:()=>{
          void Clipboard.readText().then(text=>{
            if(!text || !current() || !editable()) return;
            input.focus();
            input.setSelection(from,to);
            input.insertText(text);
          }).catch(()=>failed(t.paste));
        }},
        {label:t.selectAll,disabled:!!props.disabled,onSelect:()=>{
          if(!current() || props.disabled) return;
          input.focus();
          start=0;
          end=value.length;
          input.setSelection(start,end);
        }},
      ],event.pagePosition).catch(()=>console.warn(t.failed.replace("{{action}}",t.label)));
    }}/>;
}
