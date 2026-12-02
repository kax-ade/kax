// Fixed host-owned cooperative controls. No page-supplied source or method path.
((request) => {
  const fail = () => { throw new Error('INVALID_CONTROLS'); };
  const id = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(value);
  const label = value => typeof value === 'string' && value.trim().length > 0 && value.length <= 160 && !value.includes('\0');
  const uint = value => Number.isInteger(value) && value >= 0 && value <= 0xffffffff;
  const finite = (value, min, max) => typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max;
  const fields = (value, names, optional = []) => {
    if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => !names.includes(key)) || names.some(key => !optional.includes(key) && !Object.hasOwn(value, key))) fail();
  };
  const unique = items => { if (new Set(items.map(item => item.id)).size !== items.length) fail(); };
  const list = (value, max) => { if (!Array.isArray(value) || value.length > max) fail(); };
  const copy = value => {
    let nodes = 0;
    const seen = new Set();
    const visit = (item, depth) => {
      if (++nodes > 4096 || depth > 8) fail();
      if (item === null || typeof item === 'boolean' || typeof item === 'number' && Number.isFinite(item)) return item;
      if (typeof item === 'string' && item.length <= 4096) return item;
      if (!item || typeof item !== 'object' || seen.has(item)) fail();
      seen.add(item);
      const array = Array.isArray(item), descriptors = Object.getOwnPropertyDescriptors(item);
      if (!array && ![Object.prototype, null].includes(Object.getPrototypeOf(item))) fail();
      const names = Reflect.ownKeys(descriptors);
      if (names.length > 129 || names.some(key => typeof key !== 'string' || key.length > 256 || !Object.hasOwn(descriptors[key], 'value'))) fail();
      const output = array ? [] : Object.create(null);
      if (array) {
        if (item.length > 128 || names.length !== item.length + 1) fail();
        for (let index = 0; index < item.length; index++) {
          if (!descriptors[index]) fail();
          output.push(visit(descriptors[index].value, depth + 1));
        }
      } else for (const name of names) {
        if (!descriptors[name].enumerable) fail();
        output[name] = visit(descriptors[name].value, depth + 1);
      }
      seen.delete(item);
      return output;
    };
    return visit(value, 0);
  };
  const valueMatches = (schema, value) => {
    if (schema.kind === 'boolean') return typeof value === 'boolean';
    if (schema.kind === 'enum') return schema.options.includes(value);
    if (!finite(value, schema.min, schema.max)) return false;
    const count = (value - schema.min) / schema.step;
    return Math.abs(count - Math.round(count)) <= 1e-7;
  };
  const descriptorFits = (before, after) =>
    before.version === after.version &&
    before.schemaRevision === after.schemaRevision &&
    JSON.stringify(before.capabilities) === JSON.stringify(after.capabilities) &&
    JSON.stringify(before.saveScope) === JSON.stringify(after.saveScope) &&
    JSON.stringify(before.starts) === JSON.stringify(after.starts) &&
    JSON.stringify(before.sourceValues) === JSON.stringify(after.sourceValues);
  const validate = descriptor => {
    fields(descriptor, ['version','schemaRevision','lastSequence','capabilities','saveScope','simulation','starts','values','moments','sourceValues'], ['sourceValues']);
    if (descriptor.version !== 1 || !id(descriptor.schemaRevision) || !Number.isInteger(descriptor.lastSequence) || !finite(descriptor.lastSequence,0,0x7fffffff)) fail();
    if (descriptor.sourceValues !== undefined) {
      fields(descriptor.sourceValues, ['path','version']);
      if (!['data/values.json','public/data/values.json'].includes(descriptor.sourceValues.path) || typeof descriptor.sourceValues.version !== 'string' || !/^[a-f0-9]{64}$/.test(descriptor.sourceValues.version)) fail();
    }
    const caps = descriptor.capabilities;
    fields(caps, ['pause','rates','starts','values','reset','clearRuntimeSaves']);
    for (const name of ['pause','starts','values','reset','clearRuntimeSaves']) if (typeof caps[name] !== 'boolean') fail();
    list(caps.rates, 3);
    if (caps.rates.some(rate => ![1,2,4].includes(rate)) || new Set(caps.rates).size !== caps.rates.length) fail();
    if (descriptor.saveScope !== null) {
      fields(descriptor.saveScope, ['id','revision','label']);
      if (!id(descriptor.saveScope.id) || !id(descriptor.saveScope.revision) || !label(descriptor.saveScope.label)) fail();
    }
    if (caps.clearRuntimeSaves && (!caps.reset || descriptor.saveScope === null)) fail();
    const sim = descriptor.simulation;
    fields(sim, ['paused','rate','tick','timeMs','seed','startId','faulted','droppedMs']);
    if (typeof sim.paused !== 'boolean' || typeof sim.faulted !== 'boolean' || ![1,2,4].includes(sim.rate) || !Number.isSafeInteger(sim.tick) || !finite(sim.tick,0,Number.MAX_SAFE_INTEGER) || !finite(sim.timeMs,0,Number.MAX_SAFE_INTEGER) || !finite(sim.droppedMs,0,Number.MAX_SAFE_INTEGER) || !uint(sim.seed) || sim.startId !== null && !id(sim.startId)) fail();
    list(descriptor.starts, 32); unique(descriptor.starts);
    for (const item of descriptor.starts) { fields(item,['id','label']); if (!id(item.id) || !label(item.label)) fail(); }
    if (sim.startId !== null && !descriptor.starts.some(item => item.id === sim.startId)) fail();
    list(descriptor.values,64); unique(descriptor.values);
    for (const item of descriptor.values) {
      fields(item, ['id','label','kind','value',...(item.kind === 'number' ? ['min','max','step'] : item.kind === 'enum' ? ['options'] : [])]);
      if (!id(item.id) || !label(item.label) || !['boolean','number','enum'].includes(item.kind)) fail();
      if (item.kind === 'number' && (!finite(item.min,-1e9,1e9) || !finite(item.max,item.min,1e9) || !finite(item.step,1e-6,Number.MAX_VALUE) || (item.max-item.min)/item.step > 1e9)) fail();
      if (item.kind === 'enum') { list(item.options,32); if (!item.options.length || item.options.some(option => !label(option)) || new Set(item.options).size !== item.options.length) fail(); }
      if (!valueMatches(item,item.value)) fail();
    }
    list(descriptor.moments,64); unique(descriptor.moments);
    for (const item of descriptor.moments) {
      fields(item,['id','label','targetMs','origin','observedMs','source','seed','startId']);
      if (!id(item.id) || !label(item.label) || !finite(item.targetMs,0,86400000) || item.origin !== 'start' || item.observedMs !== null && !finite(item.observedMs,0,Number.MAX_SAFE_INTEGER) || item.source !== 'game-reported' || item.seed !== sim.seed || item.startId !== sim.startId) fail();
    }
    return descriptor;
  };
  const sync = value => {
    if (value && typeof value.then === 'function') { Promise.resolve(value).catch(() => {}); fail(); }
    return value;
  };
  const respond = value => {
    const text = JSON.stringify(value);
    if (new TextEncoder().encode(text).byteLength > 61440) fail();
    return text;
  };
  try {
    const game = window.cadreGame, controls = game?.controls;
    if (game?.version !== 1 || !controls || controls.version !== 1 || typeof controls.describe !== 'function' || typeof controls.apply !== 'function') return respond({status:'unavailable',reason:'This game does not provide cooperative Live controls.'});
    const describe = controls.describe, apply = controls.apply;
    const descriptor = validate(copy(sync(describe.call(controls))));
    // Reserve enough budget for the receipt before any game-side effect.
    if (new TextEncoder().encode(JSON.stringify(descriptor)).byteLength > 49152) fail();
    if (request.kind === 'sourceDescribe') {
      // JSON cannot carry -0 faithfully. Refuse persistence before serialization;
      // ordinary temporary controls remain available through describe/apply.
      if (descriptor.values.some(item => item.kind === 'number' && ['value','min','max','step'].some(key => Object.is(item[key],-0)))) return respond({status:'unavailable',reason:'Source persistence does not support negative zero. Temporary controls remain available.'});
      return respond({status:'available',descriptor});
    }
    if (request.kind === 'describe') return respond({status:'available',descriptor});
    const command = request.command;
    const common = ['kind','commandId','sequence','schemaRevision'];
    const extra = {pause:['paused'],rate:['rate'],start:['startId','seed'],reset:['seed','clearRuntimeSaves','saveScope'],setValues:['changes']};
    if (!Object.hasOwn(extra,command.kind)) fail();
    fields(command,[...common,...extra[command.kind]],command.kind === 'reset' ? ['saveScope'] : []);
    if (!id(command.commandId) || command.schemaRevision !== descriptor.schemaRevision || !Number.isInteger(command.sequence) || command.sequence <= descriptor.lastSequence || command.sequence > 0x7fffffff) fail();
    const caps = descriptor.capabilities;
    if (descriptor.simulation.faulted && !['reset','start'].includes(command.kind)) fail();
    if (command.kind === 'pause' && (!caps.pause || typeof command.paused !== 'boolean')) fail();
    if (command.kind === 'rate' && !caps.rates.includes(command.rate)) fail();
    if (command.kind === 'start' && (!caps.starts || !descriptor.starts.some(item => item.id === command.startId) || !uint(command.seed))) fail();
    if (command.kind === 'reset') {
      if (!caps.reset || !uint(command.seed) || typeof command.clearRuntimeSaves !== 'boolean') fail();
      if (command.clearRuntimeSaves) {
        fields(command.saveScope,['id','revision']);
        if (!caps.clearRuntimeSaves || !descriptor.saveScope || command.saveScope.id !== descriptor.saveScope.id || command.saveScope.revision !== descriptor.saveScope.revision) fail();
      } else if (command.saveScope !== undefined) fail();
    }
    if (command.kind === 'setValues') {
      if (!caps.values) fail(); list(command.changes,32); unique(command.changes); if (!command.changes.length) fail();
      for (const change of command.changes) {
        fields(change,['id','value']); const schema = descriptor.values.find(item => item.id === change.id);
        if (!schema || !valueMatches(schema,change.value)) fail();
      }
    }
    const receipt = copy(sync(apply.call(controls,copy(command))));
    fields(receipt,['version','commandId','sequence','schemaRevision','accepted','source']);
    if (receipt.version !== 1 || receipt.commandId !== command.commandId || receipt.sequence !== command.sequence || receipt.schemaRevision !== command.schemaRevision || receipt.accepted !== true || receipt.source !== 'game-reported') fail();
    const after = validate(copy(sync(describe.call(controls))));
    if (!descriptorFits(descriptor, after) || after.schemaRevision !== command.schemaRevision || after.lastSequence < command.sequence) fail();
    return respond({status:'applied',receipt,descriptor:after});
  } catch (_) { return JSON.stringify({status:'unavailable',reason:'The Live controls did not provide a valid synchronous response. No automatic retry was made; the game may have changed.'}); }
// eslint-disable-next-line no-undef -- native policy replaces this marker with validated JSON
})(__CADRE_CONTROL_REQUEST__)
