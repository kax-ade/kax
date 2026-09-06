// Fixed integration steps in the isolated fixture app. Compiled only with the
// opt-in native probe feature; this never replaces a service or the frame bridge.
(() => {
  if (window.__cadreGodotProbe) return;
  window.__cadreGodotProbe = true;
  const send = (stage, details = {}) => window.webkit.messageHandlers.cadreGodotProbe.postMessage({ stage, at: Date.now(), details });
  const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
  const until = async predicate => {
    for (let n = 0; n < 120; n++) { const value = predicate(); if (value) return value; await delay(500); }
    throw new Error("Timed out: " + document.body?.innerText.slice(0, 1800) + " LOGS " + document.querySelector(".play-log-output")?.textContent.slice(-6000));
  };
  const pointer = element => {
    element.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, pointerType: "mouse" }));
  };
  if (window.top === window) {
    (async () => {
      await until(() => document.querySelector('[aria-label="Plugins"]'));
      let item;
      for (let n=0;n<20;n++) {
        const plugins=document.querySelector('[aria-label="Plugins"]');
        if (plugins && !document.querySelector('[role="menu"]')) pointer(plugins);
        await delay(500);
        item=document.querySelector('[data-cadre-plugin-action="godot-play:godot-play.editor"]');
        if (item) break;
      }
      if (!item) throw new Error("Godot menu item unavailable: "+document.body.innerText.slice(-1200));
      item.click(); send("plugin-open");
    })().catch(error => send("error", { message: String(error) }));
    window.addEventListener("message", async event => {
      if (event.data?.cadreGodotProbe !== "3d-running") return;
      const frame = [...document.querySelectorAll("iframe")].find(frame => frame.contentWindow === event.source);
      if (!frame) return;
      send("3d-running", { frame: frame.getBoundingClientRect().toJSON(), innerWidth, innerHeight, dpr:devicePixelRatio, viewport:{top:visualViewport.offsetTop,height:visualViewport.height,scale:visualViewport.scale}, ...event.data.details });
      await delay(800);
      const plugins = document.querySelector('[aria-label="Plugins"]');
      if (!plugins) throw new Error("Missing plugin menu");
      pointer(plugins); await delay(500); send("menu-open");
      await delay(1500);
      const previewer = await until(() => document.querySelector('[data-cadre-plugin-action="3d-previewer:3d-previewer.editor"]'));
      previewer.click(); await delay(700); send("tab-hidden");
      await delay(12500);
      const game = await until(() => [...document.querySelectorAll('[role="tab"]')].find(tab => tab.textContent.includes("Godot Play")));
      game.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0, buttons: 1 }));
      game.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, button: 0 }));
      await until(() => game.getAttribute("aria-selected") === "true");
      await delay(700); send("tab-restored");
      send("move-resize"); await delay(1000);
      frame.contentWindow.postMessage({ cadreGodotProbe: "next2d" }, "*");
    });
  } else if (document.title === "Godot Play") {
    (async () => {
      await until(() => document.querySelector('[data-testid="godot-viewport"]'));
      const select = document.querySelector('[aria-label="Godot 项目"]');
      await until(() => [...select.options].some(option => /3D|3d/.test(option.textContent)));
      select.value = [...select.options].find(option => /3D|3d/.test(option.textContent)).value;
      select.dispatchEvent(new Event("change", { bubbles: true }));
      const start = await until(() => { const button = document.querySelector('[data-action="start"]'); return !button.disabled && button; });
      start.click();
      send("run-started", { stage: document.querySelector('.play-stage').getBoundingClientRect().toJSON() });
      await until(() => document.querySelector('.play-log-output')?.textContent.includes("EVIDENCE_AUTOMATED_INPUT PASS"));
      const details = { stage: document.querySelector('.play-stage').getBoundingClientRect().toJSON(), logs: document.querySelector('.play-log-output').textContent.slice(-4000) };
      send("3d-frame", details); window.top.postMessage({ cadreGodotProbe: "3d-running", details }, "*");
    })().catch(error => send("error", { message: String(error) }));
    window.addEventListener("message", async event => {
      if (event.source !== window.parent || event.data?.cadreGodotProbe !== "next2d") return;
      try {
        document.querySelector('[data-action="stop"]').click();
        const select = document.querySelector('[aria-label="Godot 项目"]');
        await until(() => !select.disabled);
        select.value = [...select.options].find(option => /2D|2d/.test(option.textContent)).value;
        select.dispatchEvent(new Event("change", { bubbles: true }));
        const start = await until(() => { const button = document.querySelector('[data-action="start"]'); return !button.disabled && button; });
        start.click();
        send("run-started", { stage: document.querySelector('.play-stage').getBoundingClientRect().toJSON() });
        await until(() => { const log=document.querySelector('.play-log-output')?.textContent; return log?.includes("square_x=") && log.includes("EVIDENCE_AUTOMATED_INPUT PASS"); });
        send("2d-running", { stage: document.querySelector('.play-stage').getBoundingClientRect().toJSON(), logs: document.querySelector('.play-log-output').textContent.slice(-4000) });
      } catch (error) { send("error", { message: String(error) }); }
    });
  }
})();
