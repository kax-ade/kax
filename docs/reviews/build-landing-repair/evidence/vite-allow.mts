import base from '/Users/<you>/gear/wt/zero-build-landing-repair/packages/client/vite.config.ts';
export default (env) => {const cfg=typeof base==='function'?base(env):base;return {...cfg,server:{...cfg.server,fs:{...cfg.server?.fs,allow:['/Users/<you>/gear/wt/zero-build-landing-repair', '/Users/<you>/gear/wt/zero-nested-repository-landing/node_modules']}}};};
