import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";

test("refresh carries the existing profile across clearCart in the actual UI handler", async () => {
  const source = await readFile(new URL("../src/main.js", import.meta.url), "utf8");
  const start = source.indexOf("async function connect(");
  const end = source.indexOf("\nfunction openOperation", start);
  assert.ok(start >= 0 && end > start);
  const device = {};
  const profile = { model: 3, inferred: false };
  const state = { device, profile, busy: false };
  let args;
  const connect = vm.runInNewContext("(" + source.slice(start, end) + ")", {
    state, supported: true, render() {}, progress() {}, log() {}, sha256: async()=>"hash",
    clearCart() { state.profile=null; state.device=null; state.snapshot=null; },
    selectDevice() { throw new Error("refresh must reuse the selected device"); },
    async readCartridge(...input) {
      args=input;
      return { menu:new Uint8Array(0x20000),boot:new Uint8Array(0x20000), profile,recognized:true };
    },
  });
  await connect(false,true);
  assert.equal(args[0],device);
  assert.equal(args[1],false);
  assert.equal(args[3],profile);
  assert.equal(state.profile,profile);
  assert.equal(state.error,null);
  assert.equal(state.busy,false);
});
