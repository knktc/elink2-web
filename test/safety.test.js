import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { operationFrame, readCartridge, applyPlan, allocateRom, prepareGamePlan,
  createTruncatePlan, profileFor, profiles, resetConnectionAfterPowerCycle } from "../src/cartridge.js";
import { validateWrite, diagnosticLog } from "../src/safety.js";
import { directory } from "./usb-device.js";
import { StatefulUsbCart } from "./stateful-usb.js";

const prefix = await readFile(new URL("./fixtures/boot-prefix.bin", import.meta.url));
const boot = new Uint8Array(0x20000).fill(0x53);
boot.set(prefix);
// This synthetic full boot is only a protocol fixture, never a production trust hash.
const profile = profileFor(3);
const menu = () => directory(undefined, 0x03ff0000);
function plan(snapshot = menu()) {
  const file = new File([prefix], "test.gba");
  return { profile, menu: snapshot, file, title: "TEST", allocation: allocateRom(snapshot, file.size, undefined, profile) };
}
async function ready() {
  const device = new StatefulUsbCart(menu(), boot);
  const snapshot = await readCartridge(device, false, () => {}, profile);
  device.commands.length = 0;
  return { device, snapshot };
}
const noWrite = device => assert.equal(device.commands.some(({op}) => op === 1 || op === 7), false);

test("invalid frame values and any ordinary boot write are rejected before encoding", () => {
  for (const [op, address, length] of [
    [1,0,0x20000], [1,NaN,0x20000], [1,-2,0x20000], [1,0x40001,0x20000],
    [1,0x40000,0], [1,0x40000,1], [1,0x20000,0x40000], [1,Infinity,0x20000],
    [1,0x40000,0x20002], [1,0x08000000,0x20000], [1,2**53,0x20000],
    [2,0,NaN], [2,0,0], [2,0,-2], [2,1,192], [2,"0",192],
    [3,0,0], [6,0,0], [7,0,2], [7,2,0], [7,NaN,0],
  ]) assert.throws(() => operationFrame(op,address,length), /range/);
  assert.doesNotThrow(() => operationFrame(2,0,0x20000));
  assert.doesNotThrow(() => operationFrame(7,0,0));
  assert.throws(() => validateWrite(profile,0x03fc0000,"rom",0x20000,0x20000), /range/);
  assert.throws(() => validateWrite(profile,0x03fc0000,"menu",0x40000,0x20000), /range/);
});

test("forged plans, unknown kinds and fabricated profile geometry emit no USB packets", async () => {
  for (const mutate of [
    p => p.allocation.address=0, p => p.allocation.address=NaN,
    p => p.allocation.address+=0x20000, p => p.allocation.length=0,
    p => p.allocation.length+=0x20000, p => p.allocation.slot=0,
    p => p.profile={...p.profile,window:0xffffffff}, p => p.profile={...p.profile,inferred:true},
    p => p.kind="boot", p => p.allocation.replaced={slot:0,address:0,length:0x20000},
  ]) {
    const device = new StatefulUsbCart(menu(),boot);
    const operation=plan(); mutate(operation);
    await assert.rejects(applyPlan(device,operation,()=>{}));
    assert.equal(device.openCount,0);
    assert.equal(device.outputs.length,0);
  }
});

test("a write requires a complete prior snapshot and a non-inferred matching profile", async () => {
  const device=new StatefulUsbCart(menu(),boot);
  await assert.rejects(applyPlan(device,plan(),()=>{}),/baselineRequired/);
  assert.equal(device.openCount,0);
  const snapshot=await readCartridge(device,false,()=>{});
  assert.equal(snapshot.profile.inferred,true);
  await assert.rejects(applyPlan(device,plan(),()=>{}),/baselineRequired/);
  noWrite(device);
});

test("logo corruption, checksum corruption and a non-AL branch prevent writes", async () => {
  for (const [offset, value] of [[4, 0], [0xbd, prefix[0xbd] ^ 1], [3, 0x0a]]) {
    const {device}=await ready(); device.set(offset,new Uint8Array([value]));
    await assert.rejects(applyPlan(device,plan(),()=>{}),/identity/);
    noWrite(device);
  }
});

test("E0, 00 and E2 branch bytes cannot pass the identity check", async () => {
  for(const byte of [0xe0,0,0xe2]) {
    const {device}=await ready(); device.set(3,new Uint8Array([byte]));
    await assert.rejects(applyPlan(device,plan(),()=>{}),/identity/);
    noWrite(device);
  }
});

test("complete 128 KiB is read twice and returned without aliasing internal baseline", async () => {
  const {device,snapshot}=await ready();
  assert.deepEqual(snapshot.boot,boot);
  snapshot.boot.fill(0);
  device.set(0x15778,new Uint8Array([0x23]));
  await assert.rejects(applyPlan(device,plan(),()=>{}),/changed/);
  noWrite(device);
});

test("unstable second boot read blocks snapshot publication", async () => {
  const device=new StatefulUsbCart(menu(),boot);
  const original=device.transferOut.bind(device); let reads=0;
  device.transferOut=async (ep,bytes)=>{
    if(bytes instanceof DataView && bytes.getUint16(0,true)===2 && bytes.getUint32(4,true)===0 && ++reads===2)
      device.set(0x10000,new Uint8Array([0]));
    return original(ep,bytes);
  };
  await assert.rejects(readCartridge(device,false,()=>{},profile),/changed/);
  noWrite(device);
});

test("mutable caller objects cannot change an allocation after asynchronous file reading starts", async () => {
  const operation=plan(); const original=operation.file;
  operation.file={size: original.size, async arrayBuffer() {
    operation.allocation.address=0; operation.profile={...profile,window:2**32};
    operation.menu.fill(255); return original.arrayBuffer();
  }};
  const prepared=await prepareGamePlan(operation);
  assert.equal(prepared.allocation.address,0x60000);
  assert.equal(prepared.profile.window,0x04000000);
  assert.notEqual(prepared.menu[0],255);
});

test("corrupted ROM with default options cannot commit the menu or reboot", async () => {
  const {device}=await ready(); device.corruptWrites=true;
  await assert.rejects(applyPlan(device,plan(),()=>{}),/changed/);
  assert.equal(device.commands.filter(c=>c.op===1).length,1);
  assert.equal(device.commands.some(c=>c.op===7),false);
  await assert.rejects(readCartridge(device,false,()=>{},profile),/reconnectRequired/);
});

test("delete verification cannot be disabled by the ROM verification option", async () => {
  const {device}=await ready(); device.corruptWrites=true;
  await assert.rejects(applyPlan(device,createTruncatePlan(menu(),0,profile),()=>{},{verifyAfterWrite:false}),/changed/);
  assert.equal(device.commands.some(c=>c.op===7),false);
  assert.ok(device.commands.some(c=>c.op===2 && c.address===0x20000));
});

test("hypothetical erase alias outside the 192-byte header stops menu commit", async () => {
  for(const address of [0x8000,0x15778]) {
    const {device}=await ready(); device.eraseAlias=address;
    await assert.rejects(applyPlan(device,plan(),()=>{}),/changed/);
    assert.equal(device.commands.filter(c=>c.op===1).length,1);
    assert.equal(device.commands.some(c=>c.op===7),false);
  }
});

test("a short payload write blocks reuse even when close succeeds", async () => {
  const {device}=await ready(); const original=device.transferOut.bind(device);
  device.transferOut=async (ep,bytes)=>{
    if(device.remaining>0) return {status:"ok",bytesWritten:0};
    return original(ep,bytes);
  };
  await assert.rejects(applyPlan(device,plan(),()=>{}),/transfer/);
  assert.equal(device.opened,false);
  assert.ok(device.remaining>0); // Firmware parser was not reset by close.
  const count=device.outputs.length;
  await assert.rejects(readCartridge(device,false,()=>{},profile),/reconnectRequired/);
  assert.equal(device.outputs.length,count);
});

test("a timed-out command that completes late cannot resume a closed session", async () => {
  const {device}=await ready(); const original=device.transferOut.bind(device);
  let late;
  device.transferOut=async (ep,bytes)=>{
    if(bytes instanceof DataView && bytes.getUint16(0,true)===1) {
      late=new Promise((resolve,reject)=>setTimeout(()=>original(ep,bytes).then(resolve,reject),3150));
      return late;
    }
    return original(ep,bytes);
  };
  await assert.rejects(applyPlan(device,plan(),()=>{}),/timeout/);
  assert.equal(device.opened,false);
  await late;
  assert.ok(device.remaining>0);
  const count=device.outputs.length;
  await assert.rejects(readCartridge(device,false,()=>{},profile),/reconnectRequired/);
  assert.equal(device.outputs.length,count); assert.equal(device.commands.some(c=>c.op===7),false);
});

test("short reads never publish a baseline or allow business writes", async () => {
  const device=new StatefulUsbCart(menu(),boot);
  const original=device.transferIn.bind(device);
  device.transferIn=async(ep,length)=>ep===2?{status:"ok",data:new DataView(new ArrayBuffer(length-2))}:original(ep,length);
  await assert.rejects(readCartridge(device,false,()=>{},profile),/read/);
  await assert.rejects(readCartridge(device,false,()=>{},profile),/reconnectRequired/);
  noWrite(device);
});

test("browser backup storage failure blocks snapshot approval", async () => {
  const saved = Object.fromEntries(['window','localStorage','sessionStorage','indexedDB'].map(k=>[k,Object.getOwnPropertyDescriptor(globalThis,k)]));
  const values = new Map(); const storage={getItem:k=>values.get(k)??null,setItem:(k,v)=>values.set(k,v)};
  Object.assign(globalThis,{window:{},localStorage:storage,sessionStorage:storage,indexedDB:undefined});
  const device=new StatefulUsbCart(menu(),boot);
  try {
    await assert.rejects(readCartridge(device,false,()=>{},profile),/backupStorage/);
    await assert.rejects(applyPlan(device,plan(),()=>{}),/baselineRequired/);
    noWrite(device);
  } finally {
    for(const [key,descriptor] of Object.entries(saved)) {
      if(descriptor) Object.defineProperty(globalThis,key,descriptor); else delete globalThis[key];
    }
  }
});

test("a second operation cannot open a device during an existing session", async () => {
  const device=new StatefulUsbCart(menu(),boot);
  let release; const gate=new Promise(resolve=>{release=resolve});
  const original=device.claimInterface.bind(device);
  device.claimInterface=async ()=>{await gate; return original()};
  const first=readCartridge(device,false,()=>{},profile);
  await new Promise(resolve=>setTimeout(resolve,0));
  assert.throws(() => resetConnectionAfterPowerCycle(), /deviceBusy/);
  await assert.rejects(readCartridge(device,false,()=>{},profile),/reconnectRequired|deviceBusy/);
  release(); await first;
  assert.equal(device.openCount,1);
});

test("explicit power-cycle acknowledgement clears an old block but invalidates every old baseline", async () => {
  const {device}=await ready();
  device.failRead=true;
  await assert.rejects(readCartridge(device,false,()=>{},profile),/read/);
  await assert.rejects(readCartridge(device,false,()=>{},profile),/reconnectRequired/);
  const count=device.outputs.length;
  resetConnectionAfterPowerCycle();
  assert.equal(device.outputs.length,count); // Unlock itself never touches USB.
  await assert.rejects(applyPlan(device,plan(),()=>{}),/baselineRequired/);
  device.failRead=false;
  const snapshot=await readCartridge(device,false,()=>{},profile);
  assert.deepEqual(snapshot.boot,boot);
  noWrite(device);
});

test("legacy sessionStorage quarantine survives refresh until explicitly acknowledged", async () => {
  const saved=Object.fromEntries(['window','sessionStorage','localStorage'].map(k=>[k,Object.getOwnPropertyDescriptor(globalThis,k)]));
  const values=new Map([['elink-uncertain-session-v1','1']]);
  const storage={getItem:k=>values.get(k)??null,setItem:(k,v)=>values.set(k,v),removeItem:k=>values.delete(k)};
  Object.assign(globalThis,{window:{},sessionStorage:storage,localStorage:storage});
  const device=new StatefulUsbCart(menu(),boot);
  try {
    await assert.rejects(readCartridge(device,false,()=>{},profile),/reconnectRequired/);
    assert.equal(device.openCount,0);
    resetConnectionAfterPowerCycle();
    assert.equal(values.has('elink-uncertain-session-v1'),false);
    assert.equal(device.openCount,0);
  } finally {
    for(const [key,descriptor] of Object.entries(saved)) {
      if(descriptor) Object.defineProperty(globalThis,key,descriptor); else delete globalThis[key];
    }
  }
  await readCartridge(device,false,()=>{},profile);
  noWrite(device);
});

test("invalid initializer resources fail before opening USB or sending ZLP", async () => {
  const device=new StatefulUsbCart(menu(),boot,3,"boot");
  const original=globalThis.fetch; globalThis.fetch=async()=>new Response(new Uint8Array(0x20000));
  try {await assert.rejects(readCartridge(device,true,()=>{}),/initializer/);}
  finally {globalThis.fetch=original;}
  assert.equal(device.openCount,0); assert.equal(device.outputs.length,0);
});

test("explicit cold receiver consumes SHOW separately and preserves boot bytes", async () => {
  const device=new StatefulUsbCart(menu(),boot,3,"boot");
  const original=globalThis.fetch;
  globalThis.fetch=async url=>new Response(await readFile(new URL('../public'+url,import.meta.url)));
  try {
    const snapshot=await readCartridge(device,true,()=>{});
    assert.deepEqual(snapshot.boot,boot); assert.equal(snapshot.profile.model,3);
  } finally {globalThis.fetch=original;}
  assert.equal(device.receivedShow,0x20000); assert.equal(device.mode,"running"); noWrite(device);
});

test("an incomplete SHOW receiver is preserved and never receives an automatic retry", async () => {
  const device=new StatefulUsbCart(menu(),boot,3,"boot");
  const originalFetch=globalThis.fetch;
  globalThis.fetch=async url=>new Response(await readFile(new URL('../public'+url,import.meta.url)));
  const original=device.transferOut.bind(device);
  device.transferOut=async(ep,bytes)=>{
    const result=await original(ep,bytes);
    return device.receivedShow===3*4096?{...result,bytesWritten:2048}:result;
  };
  try {
    await assert.rejects(readCartridge(device,true,()=>{}),/transfer/);
    assert.equal(device.mode,"show"); assert.equal(device.receivedShow,3*4096);
    const count=device.outputs.length;
    await assert.rejects(readCartridge(device,true,()=>{}),/reconnectRequired/);
    assert.equal(device.outputs.length,count); noWrite(device);
  } finally {globalThis.fetch=originalFetch;}
});

test("an unavailable same-origin Web Lock blocks USB before device.open", async () => {
  const descriptor=Object.getOwnPropertyDescriptor(globalThis,'navigator');
  const device=new StatefulUsbCart(menu(),boot);
  Object.defineProperty(globalThis,'navigator',{configurable:true,value:{locks:{request:async(name,options,callback)=>{
    assert.equal(name,'elink-usb-session'); assert.equal(options.ifAvailable,true); return callback(null);
  }}}});
  try {
    await assert.rejects(readCartridge(device,false,()=>{},profile),/deviceBusy/);
    assert.equal(device.openCount,0);
  } finally {
    if(descriptor) Object.defineProperty(globalThis,'navigator',descriptor); else delete globalThis.navigator;
  }
});

test("successful append, replacement and truncate stay in their allowed ranges", async () => {
  for(const kind of ['append','replace','truncate']) {
    const {device}=await ready(); const operation=kind==='truncate'?createTruncatePlan(menu(),0,profile):plan();
    if(kind==='replace') operation.allocation=allocateRom(operation.menu,operation.file.size,0,profile);
    await applyPlan(device,operation,()=>{});
    assert.equal(device.commands.at(-1).op,7);
    assert.deepEqual(device.get(0,0x20000),boot);
    for(const c of device.commands.filter(c=>c.op===1)) assert.ok(c.address>=0x20000);
  }
  const events=diagnosticLog();
  assert.ok(events.some(e=>e.event==='writeIntent' && e.bootHash?.length===64));
  assert.ok(events.some(e=>e.event==='command' && e.purpose==='menu'));
});
