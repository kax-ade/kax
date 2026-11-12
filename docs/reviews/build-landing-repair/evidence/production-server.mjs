import {createServer} from 'node:http';
import {readFile} from 'node:fs/promises';
import {resolve,extname} from 'node:path';
import {shippedCsp} from '/Users/<you>/gear/wt/zero-build-landing-repair/packages/client/scripts/plugin-frame-csp.mjs';
const root='/Users/<you>/gear/wt/zero-build-landing-repair/packages/client/dist',policy=shippedCsp();
const mime={'.js':'application/javascript','.mjs':'application/javascript','.css':'text/css','.html':'text/html','.json':'application/json','.svg':'image/svg+xml','.png':'image/png','.jpg':'image/jpeg','.woff2':'font/woff2','.woff':'font/woff','.ttf':'font/ttf','.wasm':'application/wasm'};
createServer(async(req,res)=>{
 try{
 const pathname=decodeURIComponent(new URL(req.url,'http://localhost').pathname),path=resolve(root,'.'+(pathname==='/'?'/index.html':pathname));
 if(!path.startsWith(root+'/'))throw Error('outside root');
 const ext=extname(path),raw=await readFile(path);let body=raw;
 const headers={'content-type':mime[ext]??'application/octet-stream'};
 if(ext==='.html'){body=raw.toString().replace(/<meta\b[^>]*http-equiv=["']Content-Security-Policy["'][^>]*>/gi,'');headers['content-security-policy']=policy;}
 res.writeHead(200,headers).end(body);
 }catch{res.writeHead(404).end('not found');}
}).listen(3189,'127.0.0.1',()=>console.log('Landing repair built artifact with shipped CSP: http://127.0.0.1:3189/scenarios.html'));
