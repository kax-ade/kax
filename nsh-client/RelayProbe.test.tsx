import { expect, open, test } from "nsh/test";

const launch=()=>open("./RelayProbe.fixture.tsx",{platform:"windows",width:860,height:700});
test("automatic probes name the host and focus retry when a connection fails",async()=>{
  const app=await launch();
  await app.press("id:official");
  expect(app.texts()).toContain("Contacting office.invalid:8443...");
  await app.waitFor("id:join-check");
  expect(app.texts()).toContain("Try again");
  await app.keyboard.press("enter");
  await app.waitFor("id:join-phone");
});

test("a saved self-hosted server probes first and leaves the original address editable after failure",async()=>{
  const app=await launch();
  await app.press("id:stored");
  expect(app.layout("id:join-address")).toBeNull();
  await app.waitFor("id:join-check");
  await app.press("id:join-switch");
  expect(app.layout("id:join-address")).not.toBeNull();
  expect(app.enabled("id:join-check")).toBe(true);
  await app.press("id:join-check");
  await app.waitFor("id:join-phone");
  expect(app.texts().some(t=>t.includes("stored.invalid:8443"))).toBe(true);
  expect(app.layout("id:join-switch")).toBeNull();
  await app.press("id:join-reset");
  expect(app.enabled("id:join-check")).toBe(true);
});

test("the saved HTTP origin is distinct from the official HTTPS relay and Enter never grants consent",async()=>{
  const app=await launch();
  await app.press("id:insecure");
  await app.waitFor("id:join-accept-http");
  expect(app.texts()).toContain("Sign in with the official relay");
  await app.keyboard.press("enter");
  await app.wait(350);
  expect(app.layout("id:join-accept-http")).not.toBeNull();
  expect(app.layout("id:join-phone")).toBeNull();
  await app.press("id:join-switch");
  await app.waitFor("id:join-phone");
});
