import { cleanup, effect, Image, signal, View } from "nsh";
import type { KaxStore } from "../store";
import { BUILTIN_PROVIDER_IDS, PluginIconGlyph } from "../../../packages/protocol/src/plugins";
import type { MachinePluginManifest } from "../types";
import { ProviderIcon } from "./ProviderIcon";
import { pluginArtwork } from "./pluginArtwork";

const tones={
  violet:["#8b5cf6","#4f46e5"],emerald:["#10b981","#0f766e"],sky:["#0ea5e9","#1d4ed8"],
  rose:["#fb7185","#e11d48"],amber:["#fbbf24","#ea580c"],slate:["#64748b","#334155"],
};
const kinds=new Map<string,keyof typeof pluginArtwork>([
  ["editor","editor"],["panelView","panelView"],["panelSection","panelSection"],["service","service"],
  ["extensionPoint","extensionPoint"],["extension","extension"],["theme","paint"],["agentProvider","agentProvider"],["widget","widget"],
]);

// Only names in the bundled tables select SVG content. A manifest never supplies markup.
function tile(key:keyof typeof pluginArtwork|null,tone?:string) {
  const [a,b]=tone && Object.hasOwn(tones,tone)?tones[tone as keyof typeof tones]:tones.slate;
  const svg=`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 40 40">
    <defs><linearGradient id="fill" x2="100%" y2="100%"><stop stop-color="${a}"/><stop offset="1" stop-color="${b}"/></linearGradient></defs>
    <rect width="40" height="40" rx="9" fill="url(#fill)"/>
    <g transform="translate(8 8)" stroke="white" fill="none" stroke-linecap="round" stroke-linejoin="round" stroke-width="1.65">${key?pluginArtwork[key]:""}</g>
  </svg>`;
  return "data:image/svg+xml;utf8,"+encodeURIComponent(svg);
}

export function PluginIcon(props:{manifest:Pick<MachinePluginManifest,"id"|"icon"|"contributions">&{version?:string};
  refresh:()=>number;cache:Map<string,string>;compact?:boolean;
  store:KaxStore;machine?:string;file?:"icon.png"|"icon.svg";catalogVersion?:string}) {
  const vendor=()=>BUILTIN_PROVIDER_IDS.find(id=>props.manifest.id==="kax."+id &&
    props.manifest.contributions?.some(c=>c.kind==="agentProvider" && c.provider?.providerId===id));
  const glyph=()=>PluginIconGlyph.safeParse(props.manifest.icon?.glyph).data;
  const kind=()=>props.manifest.contributions?.[0]?.kind??"";
  const name=()=>glyph()??kinds.get(kind())??"puzzle";
  const image=signal<string|null>(null);
  let last="",revision=0;
  cleanup(()=>{revision++;});
  effect(()=>{
    const {store,machine,file,manifest,catalogVersion}=props;
    const remote=store.remoteMachines().find(m=>m.machineId===machine);
    const origin=machine===(store.daemonInfo()?.machineId??"local")?"local":"relay";
    const ready=origin==="local"?store.connectionState()==="connected":remote?.online && store.relayState()==="connected";
    const base=store.catalog.url();
    const key=vendor() || glyph()?"":catalogVersion?JSON.stringify([props.refresh(),base,manifest.id,catalogVersion]):
      machine && file && ready?JSON.stringify([props.refresh(),origin,store.pluginContext(origin),machine,manifest.id,manifest.version,file]):"";
    if (key===last) return;
    last=key;
    const ticket=++revision;
    const cached=props.cache.get(key);
    image.set(cached??null);
    if(!key || cached) return;
    async function read(){
      const value=await (catalogVersion?store.catalog.readIcon(base,manifest.id):store.pluginIcon(origin,machine!,manifest.id,file!));
      if (ticket!==revision || !value?.startsWith("data:image/png;base64,")) return;
      if(props.cache.size>=64) props.cache.delete(props.cache.keys().next().value!);
      props.cache.set(key,value);
      image.set(value);
    }
    void read().catch(()=>{ /* Keep the contribution glyph if the machine or registry is unavailable. */ });
  });
  if (props.compact) return <Image class="w-3.5 h-3.5" src={image() || tile(name(),props.manifest.icon?.tone)}
    onError={()=>image.set(null)}/>;
  return <View class="w-14 h-14 rounded-xl bg-background items-center justify-center">
    {vendor()?<ProviderIcon vendor={vendor()} size={31}/>:image()?<View class="w-14 h-14 items-center justify-center">
      <Image class="absolute left-0 top-0 w-14 h-14" src={tile(null,props.manifest.icon?.tone)}/>
      <Image class="w-9 h-9" src={image()!} testID={"plugin-art-"+props.manifest.id} onError={()=>{
        props.cache.delete(last);
        image.set(null);
      }}/>
    </View>:<Image class="w-14 h-14"
      testID={"plugin-"+(glyph()?"glyph":"kind")+"-"+props.manifest.id+"-"+name()}
      src={tile(name(),props.manifest.icon?.tone)}/>}
  </View>;
}
