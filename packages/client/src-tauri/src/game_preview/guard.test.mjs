import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { test } from 'node:test';

const script = readFileSync(new URL('./guard.js', import.meta.url), 'utf8');
function page() {
  let milliseconds = 0;
  const written = [];
  const listeners = new Map();
  class FixtureEvent extends Event {}
  class FixtureDocument {
    open() { listeners.clear(); return this; }
    write() { this.open(); }
    writeln() { this.open(); }
    close() {}
  }
  const console = Object.create({ trace() { throw new Error('unbounded inherited console method'); } });
  for (const key of ['log', 'info', 'warn', 'error', 'debug', 'assert', 'time', 'timeEnd', 'clear']) console[key] = (...args) => written.push(args);
  const context = vm.createContext({ console, Document: FixtureDocument, document: new FixtureDocument(), Event: FixtureEvent, addEventListener: (name, callback) => listeners.set(name, callback), performance: { now: () => milliseconds } });
  vm.runInContext('window = globalThis; window.top = window', context);
  vm.runInContext(script, context);
  return { context, written, dispatch: name => { const event = new FixtureEvent(name, { cancelable: true }); listeners.get(name)?.(event); return event; }, tick: () => { milliseconds += 1000; }, snapshot: () => JSON.parse(vm.runInContext('window.__cadrePreviewGuard()', context)) };
}

test('pre-script valve bounds forwarded entries, argument text and repeated errors', () => {
  const fixture = page();
  for (let second = 0; second < 40; second++) {
    vm.runInContext(`for (let i = 0; i < 5000; i++) console.error('x'.repeat(10000), 'y'.repeat(10000))`, fixture.context);
    fixture.tick();
  }
  const snapshot = fixture.snapshot();
  assert.equal(snapshot.armed, true);
  assert.equal(snapshot.calls, 200000);
  assert.equal(snapshot.errors, 200000);
  assert.ok(snapshot.forwarded <= 256);
  assert.equal(fixture.written.length, snapshot.forwarded);
  assert.ok(fixture.written.every(args => args.length === 1 && args[0].length <= 1024));
  assert.equal(snapshot.dropped + snapshot.forwarded, snapshot.calls);
  assert.ok(JSON.stringify(snapshot).length <= 256);
});

test('hostile object getters, console replacement and inherited methods cannot bypass the valve', () => {
  const fixture = page();
  vm.runInContext(`
    const hostile = new Proxy({}, { get() { throw new Error('project getter was evaluated'); } });
    console.log(hostile);
    console.trace(hostile);
    console.time('label'); console.timeEnd('label');
    Object.prototype.toJSON = () => { throw new Error('project JSON was evaluated'); };
    JSON.stringify = () => { throw new Error('project JSON was evaluated'); };
    try { Object.defineProperty(console, 'log', { value: () => { throw new Error('replacement'); } }); } catch {}
    try { Object.defineProperty(window, 'console', { value: {} }); } catch {}
    Set.prototype.has = () => true;
    console.trace('no native stack');
    if (Object.getPrototypeOf(console) !== null) throw new Error('raw native prototype escaped');
    try { Object.setPrototypeOf(console, { trace() { throw new Error('replacement'); } }); } catch {}
    console.log('bounded');
  `, fixture.context);
  assert.equal(fixture.snapshot().armed, true);
  assert.deepEqual(fixture.written.map(args => args[0]), ['[object]', 'bounded']);
});

test('same-origin child documents share the top document counters and native budget', () => {
  const fixture = page();
  let forwarded = 0;
  for (let frame = 0; frame < 50; frame++) {
    const child = vm.createContext({ console: { error() { forwarded++; } }, Document: class {}, Event, addEventListener() {}, performance: { now: () => 0 }, top: fixture.context });
    vm.runInContext('window = globalThis', child);
    vm.runInContext(script, child);
    vm.runInContext('for (let i = 0; i < 100; i++) console.error("child flood")', child);
    fixture.tick();
  }
  const snapshot = fixture.snapshot();
  assert.equal(snapshot.errors, 5000);
  assert.equal(snapshot.calls, 5000);
  assert.equal(snapshot.forwarded, forwarded);
  assert.ok(forwarded <= 256);
});

test('uncaught exceptions and rejected promises are counted without forwarding thrown values', () => {
  const fixture = page();
  vm.runInContext(`Event.prototype.preventDefault = () => { throw new Error('project override ran'); }`, fixture.context);
  for (let i = 0; i < 10000; i++) {
    assert.equal(fixture.dispatch('error').defaultPrevented, true);
    assert.equal(fixture.dispatch('unhandledrejection').defaultPrevented, true);
  }
  assert.equal(fixture.snapshot().errors, 20000);
  assert.equal(fixture.snapshot().dropped, 20000);
  assert.equal(fixture.written.length, 0);
});

test('a frame without access to the top guard cannot create another native budget', () => {
  let forwarded = 0;
  const child = vm.createContext({ console: { error() { forwarded++; } }, Document: class {}, Event, addEventListener() {}, performance: { now: () => 0 }, top: new Proxy({}, { get() { throw new Error('cross-origin'); } }) });
  vm.runInContext('window = globalThis', child);
  vm.runInContext(script, child);
  vm.runInContext('for (let i = 0; i < 1000; i++) console.error("unobserved child")', child);
  assert.equal(forwarded, 0);
});

test('document replacement cannot remove native exception suppression', () => {
  const fixture = page();
  vm.runInContext(`
    Document.prototype.open.call(document);
    document.write('<p>replacement</p>');
    document.writeln('<p>replacement</p>');
    document.close();
  `, fixture.context);
  assert.equal(fixture.dispatch('error').defaultPrevented, true);
  assert.equal(fixture.dispatch('unhandledrejection').defaultPrevented, true);
  assert.equal(fixture.snapshot().armed, true);
  assert.equal(fixture.written.length, 0);
});
