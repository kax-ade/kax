# Built-artifact browser reproduction

The final check uses the actual production `packages/client/dist`, including its
built plugin frames. It serves the exact `shippedCsp()` header (as the existing
CSP test does), removing the baked HTML CSP meta to avoid applying a second
policy. It does not relax the shipped policy. The test runs all three actual
FBX conversion/import/playback cases in Chromium and WebKit, one worker.

These are the task-local scripts used below; replace the absolute checkout path
when reproducing in another checkout. Build the production client first, provide
a CLI built from the current native source, and build current plugin packages.
The `.mts` extension is required for an external Playwright config: the initial
`.ts` version was interpreted as CommonJS and failed during test listing. That
setup failure checked no browser behavior.

Save as `/tmp/cadre-fbx-production-server.mjs`:

```js
import {createServer} from 'node:http';
import {readFile} from 'node:fs/promises';
import {resolve,extname} from 'node:path';
import {shippedCsp} from '/Users/<you>/gear/wt/zero-fbx-action-intake/packages/client/scripts/plugin-frame-csp.mjs';
const root='/Users/<you>/gear/wt/zero-fbx-action-intake/packages/client/dist',policy=shippedCsp();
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
}).listen(3139,'127.0.0.1',()=>console.log('FBX built artifact with shipped CSP: http://127.0.0.1:3139/scenarios.html'));
```

Save as `/tmp/cadre-fbx-built.config.mts`:

```ts
import base from '/Users/<you>/gear/wt/zero-fbx-action-intake/packages/client/playwright.config.ts';
export default {...base,testDir:'/Users/<you>/gear/wt/zero-fbx-action-intake/packages/client/e2e',testMatch:'plugin-fbx-intake.spec.ts',testIgnore:[],globalSetup:'/Users/<you>/gear/wt/zero-fbx-action-intake/packages/client/src/test-support/global-setup.ts',outputDir:'/tmp/cadre-fbx-built-results',projects:[{name:'built-chromium',use:{browserName:'chromium'}},{name:'built-webkit',use:{browserName:'webkit'}}],use:{...base.use,baseURL:'http://127.0.0.1:3139'},webServer:{command:'node /tmp/cadre-fbx-production-server.mjs',url:'http://127.0.0.1:3139/scenarios.html',reuseExistingServer:false,timeout:30000}};
```

From `packages/client` with Node22 on PATH:

```sh
CADRE_TEST_BINARY=/path/to/current/cadre CADRE_PLUGIN_PACKAGES=reuse \
  pnpm exec playwright test --config /tmp/cadre-fbx-built.config.mts --workers=1
```

This is built-web browser evidence with an explicitly doubled native authority
seam, not a packaged Tauri application or complete native authorization proof.
See [validation](./validation.md) for results and limits.
