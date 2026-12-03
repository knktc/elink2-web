import { validateFrame, validateWrite, journal, persistBackup, buildId } from "./safety.js";
import { encodeMenuTitle, renderMenuTitle } from "./menu-title.js";
// Ported from elink2/mac-tool/webusb-demo.html. USB framing and ROM/menu encoding
// follow the existing prototype. The UI only consumes snapshots and write plans.
// Original elink and elink2 carts share this protocol; the cart announces a card
// type when the USB session opens, and the type selects the boot image, the ROM
// end and the save-slot base.
export const menuLength = 0x20000;
export const menuAddress = 0x20000;
export const romStart = 0x40000;
const slotCount = 32;
const rowSize = 0x198;
const directoryOffset = 0x0e;
const blockSize = 4096;
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const target = { vendorId: 0x3998, productId: 0x5893 };
const maxRomLength = 32 * 1024 * 1024;
const bootHash =
  "c45e9efceac765ae33a62c7b5532d09243326ed7eca1ea4fc4f55f1f434c33d8";

// Card types recovered from the original elink utility (card type table at
// 0x5af9fc). Model 4 is the elink2 / Mits1024 layout and keeps the original
// elink2-web ROM end and SHOW image; models 1-3 use the elink utility's
// computed ROM end (window minus the 256 KiB boot/menu area).
export const profiles = {
  1: {
    model: 1,
    name: "Fire512M F3.38",
    label: "Fire 512M",
    window: 0x04000000,
    show: "/show1.bin",
    showHash:
      "28096dab024962d00711da750ab68824af6ca01d40023553de5e6b9ead63553f",
  },
  2: {
    model: 2,
    name: "Lite--1G-V3.39C",
    label: "Lite 1G",
    window: 0x08000000,
    show: "/show2.bin",
    showHash:
      "7546717249dac23243a38a39fe3cb0adf84280239dc36db01f0baae28605e444",
  },
  3: {
    model: 3,
    name: "Mits512M V3.39C",
    label: "Mits 512M",
    window: 0x04000000,
    show: "/show3-mits512m.bin",
    showHash:
      "5469c4bf5a1381630b37c17ff83abacdbea0f96b44f562ed4f9dd6658ef0b2b9",
  },
  4: {
    model: 4,
    name: "Mits1024 V3.39C",
    label: "Mits 1G",
    window: 0x08000000,
    romEnd: 0x07e00000,
    show: "/show3.bin",
    showHash:
      "9911c054083b600eff12b07ac6a8bf97931cbf032b5aa7bf59203263cab6e7c3",
  },
};

export function profileFor(model) {
  const profile = profiles[model];
  if (!profile) throw new Error("model");
  return profile;
}
function checkedProfile(profile) {
  const known = profiles[profile?.model];
  if (!known || profile.inferred || ["window", "romEnd", "show", "showHash"].some(key => profile[key] !== known[key])) throw new Error("model");
  return Object.freeze({ ...known });
}
for (const profile of Object.values(profiles)) Object.freeze(profile);
Object.freeze(profiles);
export function windowSize(profile) {
  return profile.window;
}
export function romEnd(profile) {
  return profile.romEnd ?? profile.window - 0x40000;
}
export function saveBase(profile) {
  return profile.window - 0x10000;
}
// Each game also reserves a 64 KiB save slot counted down from the save base,
// so the appendable tail shrinks as games are added.
function allocationLimit(profile, count) {
  return Math.min(romEnd(profile), saveBase(profile) - count * 0x10000);
}

export async function sha256(bytes) {
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}

async function withTimeout(promise, milliseconds) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("timeout")), milliseconds);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function sendBulk(device, bytes) {
  const result = await withTimeout(device.transferOut(2, bytes), 3000);
  const context = contexts.get(device);
  if (bytes.byteLength !== blockSize || context?.phase === "initializing" || result.status !== "ok" || result.bytesWritten !== bytes.byteLength)
    journal("usbOut", { session: context?.id, phase: context?.phase, requested: bytes.byteLength, written: result.bytesWritten, status: result.status });
  if (result.status !== "ok" || result.bytesWritten !== bytes.byteLength)
    throw new Error("transfer");
}

export function parseDirectory(menu) {
  const view = new DataView(menu.buffer, menu.byteOffset, menu.byteLength);
  if (menu.byteLength !== menuLength) throw new Error("directorySize");
  const decoder = new TextDecoder("gb18030");
  const entries = [];
  for (let slot = 0; slot < slotCount; slot++) {
    const offset = directoryOffset + slot * rowSize;
    // The factory treats a row as a game only when its leading status word is
    // set; rows left behind by deleted games keep their old address/length
    // fields and can overlap, so they must not be parsed as games.
    const status = view.getUint16(offset, true);
    if (status === 0 || status === 0xffff) continue;
    const field = menu.subarray(offset + 0x1c, offset + 0x1c + 30);
    const end = field.indexOf(0);
    entries.push({
      slot,
      title: decoder.decode(end === -1 ? field : field.subarray(0, end)).trim(),
      address: view.getUint32(offset + 0x10, true),
      length: view.getUint32(offset + 0x14, true),
      saveAddress: view.getUint32(offset + 0x18, true),
    });
  }
  return entries;
}

// The menu row area also carries a pre-rendered bitmap title in elink2-family
// menus. Some original elink menus are text-only, so only overwrite the bitmap
// when the cart family is known to use it or an existing row already carries a
// plausible bitmap header.
function titleMode(menu, profile) {
  if (profile.model === 4) return "glyphs";
  for (let slot = 0; slot < slotCount; slot++) {
    const offset = directoryOffset + slot * rowSize + 0x3a;
    const width = menu[offset];
    const height = menu[offset + 1];
    const stride = menu[offset + 2];
    if (
      height >= 8 &&
      height <= 16 &&
      width >= 1 &&
      width <= 224 &&
      stride === Math.ceil(width / 8)
    )
      return "glyphs";
  }
  return "text";
}

export function getRomSpace(menu, profile) {
  const entries = parseDirectory(menu);
  if (menu.subarray(0, 4).every((byte) => byte === 0xff)) {
    throw new Error("uninitialized");
  }
  let end = romStart;
  for (const [slot, entry] of entries.entries()) {
    if (
      entry.slot !== slot ||
      entry.address < end ||
      entry.length === 0 ||
      entry.address % menuLength ||
      entry.length % menuLength ||
      entry.saveAddress !== saveBase(profile) - slot * 0x10000 ||
      entry.address + entry.length > romEnd(profile)
    ) {
      throw new Error("layout");
    }
    end = entry.address + entry.length;
  }
  const address = Math.ceil(end / menuLength) * menuLength;
  const limit = allocationLimit(profile, entries.length);
  return {
    slot: entries.length,
    address,
    available: Math.max(0, limit - address),
  };
}

// Direct connections cannot read the type byte without racing the write-status
// pipe, so the size class is inferred from the save slots already in the menu.
// Both models of the same class share the same ROM end and save base.
function inferredProfile(entries) {
  if (!entries.length) return null;
  const probe = profiles[1];
  const large = entries.some(
    (entry) =>
      entry.saveAddress > saveBase(probe) ||
      entry.address + entry.length > romEnd(probe),
  );
  const base = profiles[large ? 2 : 1];
  return {
    ...base,
    name: large ? "elink 1G (detected)" : "elink 512M (detected)",
    label: large ? "1G" : "512M",
    inferred: true,
  };
}

export function createTruncatePlan(menu, slot, profile) {
  const before = getRomSpace(menu, profile);
  const entries = parseDirectory(menu);
  if (
    !Number.isInteger(slot) ||
    !entries.some((entry) => entry.slot === slot)
  ) {
    throw new Error("missingGame");
  }
  const candidate = menu.slice();
  // Clearing the whole row keeps it empty for either status convention.
  candidate.fill(
    0,
    directoryOffset + slot * rowSize,
    directoryOffset + slotCount * rowSize,
  );
  const after = getRomSpace(candidate, profile);
  return {
    kind: "truncate",
    profile,
    menu,
    candidate,
    slot,
    removed: entries.slice(slot),
    freed: after.available - before.available,
    availableAfter: after.available,
  };
}

export function allocateRom(menu, size, replaceSlot, profile) {
  const { slot, address, available } = getRomSpace(menu, profile);
  if (!Number.isSafeInteger(size) || size < 192 || size > maxRomLength)
    throw new Error("romSize");
  const length = Math.ceil(size / menuLength) * menuLength;
  if (replaceSlot !== undefined) {
    const replaced = parseDirectory(menu)[replaceSlot];
    if (!Number.isInteger(replaceSlot) || !replaced) throw new Error("missingGame");
    if (replaced.address % menuLength !== 0) {
      throw new Error("alignment");
    }
    if (length > replaced.length) {
      throw new Error("replacementSpace");
    }
    return { slot: replaceSlot, address: replaced.address, length, replaced };
  }
  if (slot === slotCount) throw new Error("slotsFull");
  if (length > available || address + length > allocationLimit(profile, slot + 1)) {
    throw new Error("space");
  }
  return { slot, address, length };
}

export function operationFrame(op, address, length) {
  validateFrame(op, address, length);
  const frame = new DataView(new ArrayBuffer(16));
  frame.setUint16(0, op, true);
  if (length) {
    frame.setUint32(4, address / 2, true);
    frame.setUint32(8, (address + length - 2) / 2, true);
  }
  return frame;
}

function watchWriteStatus(device) {
  const queue = [];
  let stopped = false;
  let failure;
  void (async () => {
    try {
      while (!stopped) {
        const result = await device.transferIn(1, 8);
        if (stopped) return;
        if (result.status !== "ok" || !result.data?.byteLength) {
          throw new Error("status");
        }
        if (queue.length >= 256) throw new Error("status");
        const value = result.data.getUint8(0);
        journal("statusPacket", { session: contexts.get(device)?.id, phase: contexts.get(device)?.phase, value });
        queue.push(value);
      }
    } catch (error) {
      if (!stopped) failure = error;
    }
  })();
  return {
    stop() {
      stopped = true;
    },
    check() {
      if (failure) throw failure;
    },
    clear() {
      queue.length = 0;
    },
    async next(deadline) {
      while (performance.now() < deadline) {
        this.check();
        if (queue.length) return queue.shift();
        await pause(10);
      }
      throw new Error("timeout");
    },
  };
}

async function readRange(device, status, address, length, progress = () => {}) {
  const context = contexts.get(device);
  if (context.phase !== "ready") throw new Error("protocolState");
  validateFrame(2, address, length);
  journal("command", { session: context.id, op: 2, address, length });
  context.phase = "reading";
  status.check();
  await sendBulk(device, operationFrame(2, address, length));
  const data = new Uint8Array(length);
  for (let offset = 0; offset < length; offset += blockSize) {
    status.check();
    const size = Math.min(blockSize, length - offset);
    const result = await withTimeout(device.transferIn(2, size), 6000);
    if (result.status !== "ok" || result.data?.byteLength !== size) {
      throw new Error("read");
    }
    data.set(
      new Uint8Array(result.data.buffer, result.data.byteOffset, size),
      offset,
    );
    progress(offset + size, length);
  }
  journal("readComplete", { session: context.id, address, length, received: data.length });
  context.phase = "ready";
  return data;
}

async function writeRange(device, status, address, bytes, progress, profile, purpose) {
  const context = contexts.get(device);
  if (context.phase !== "ready") throw new Error("protocolState");
  validateWrite(profile, romEnd(profile), purpose, address, bytes.length);
  await pause(500);
  status.check();
  status.clear();
  journal("command", { session: context.id, op: 1, purpose, address, length: bytes.length });
  context.phase = "awaitingReady";
  await sendBulk(device, operationFrame(1, address, bytes.length));
  for (let offset = 0; offset < bytes.length; offset += menuLength) {
    const ready = await status.next(performance.now() + 8000);
    if (ready < 1 || ready > 10) throw new Error("writeStatus");
    journal("status", { session: context.id, value: ready, offset });
    context.phase = "payload";
    for (let chunk = offset; chunk < offset + menuLength; chunk += blockSize) {
      status.check();
      await sendBulk(device, bytes.subarray(chunk, chunk + blockSize));
    }
    journal("payload", { session: context.id, done: offset + menuLength, total: bytes.length });
    context.phase = "awaitingCompletion";
    progress(offset + menuLength, bytes.length);
  }
  const deadline = performance.now() + 5000;
  let value;
  do {
    value = await status.next(deadline);
    if (value !== 0x55 && (value < 1 || value > 10)) {
      throw new Error("writeStatus");
    }
  } while (value !== 0x55);
  journal("status", { session: context.id, value });
  context.phase = "ready";
}

// Canonical GBA logo from the native writer's normalized header.
const gbaLogo = Uint8Array.from(
  "24ffae51699aa2213d84820a84e409ad11248b98c0817f21a352be199309ce2010464a4af82731ec58c7e83382e3cebf85f4df94ce4b09c194568ac01372a7fc9f844d73a3ca9a615897a327fc039876231dc7610304ae56bf38840040a70efdff52fe036f9530f197fbc08560d68025a963be03014e38e2f9a234ffbb3e0344780090cb88113a9465c07c6387f03cafd625e48b380aac7221d4f807".match(
    /../g,
  ),
  (hex) => parseInt(hex, 16),
);

function writeTitle(row, title, mode) {
  const encoded = encodeMenuTitle(title);
  row.fill(0x20, 0x1c, 0x1c + 29);
  row.set(encoded, 0x1c);
  row[0x1c + 29] = 0;
  if (mode === "glyphs") {
    const glyph = renderMenuTitle(title);
    row.fill(0xff, 0x3a, rowSize);
    row.set(glyph, 0x3a);
  }
}

function buildRow(menu, profile, slot, address, length, title, replace) {
  const offset = directoryOffset + slot * rowSize;
  // Reuse the cart's own row shape for fields whose meaning the factory never
  // rewrites; a cart with no rows at all gets the elink2-family defaults.
  const first = replace ? null : parseDirectory(menu)[0];
  const template = replace
    ? menu.subarray(offset, offset + rowSize)
    : first
      ? menu.subarray(
          directoryOffset + first.slot * rowSize,
          directoryOffset + (first.slot + 1) * rowSize,
        )
      : null;
  const row = new Uint8Array(rowSize);
  if (template) row.set(template);
  else row.fill(0xff);
  const view = new DataView(row.buffer);
  if (view.getUint16(0, true) === 0xffff) view.setUint16(0, 1, true);
  if (!template) {
    view.setUint16(2, 0x000a, true);
    view.setUint16(8, 0x1000, true);
  }
  if (!replace) view.setUint16(4, 29 * (slot % 5) + 0x16, true);
  view.setUint16(6, address >>> 14, true);
  view.setUint32(0x10, address, true);
  view.setUint32(0x14, length, true);
  view.setUint32(0x18, saveBase(profile) - slot * 0x10000, true);
  writeTitle(row, title, titleMode(menu, profile));
  const candidate = menu.slice();
  candidate.set(row, offset);
  return candidate;
}

export async function prepareGamePlan(plan) {
  if (!plan || ![undefined, "rom", "truncate"].includes(plan.kind)) throw new Error("plan");
  const profile = checkedProfile(plan.profile);
  if (!(plan.menu instanceof Uint8Array) || plan.menu.length !== menuLength) throw new Error("directorySize");
  const menu = plan.menu.slice();
  getRomSpace(menu, profile);
  if (plan.kind === "truncate") {
    return { candidate: createTruncatePlan(menu, plan.slot, profile).candidate, menu, profile };
  }
  const supplied = { ...plan.allocation };
  const file = plan.file;
  const title = plan.title;
  const allocation = allocateRom(menu, file?.size, supplied.replaced ? supplied.slot : undefined, profile);
  if (["slot", "address", "length"].some(key => supplied[key] !== allocation[key]) || Boolean(supplied.replaced) !== Boolean(allocation.replaced)) throw new Error("plan");
  if (supplied.replaced && ["slot", "address", "length", "saveAddress"].some(key => supplied.replaced[key] !== allocation.replaced[key])) throw new Error("plan");
  const { slot, address, length, replaced } = allocation;
  validateWrite(profile, romEnd(profile), "rom", address, length);
  const source = new Uint8Array(await file.arrayBuffer());
  if (source.length !== file.size) throw new Error("romSize");
  const payload = new Uint8Array(length).fill(0xff);
  payload.set(source);
  payload.set(gbaLogo, 4);
  payload[0xb4] = 0x80;
  payload[0xbd] = -payload
    .subarray(0xa0, 0xbd)
    .reduce((sum, byte) => sum + byte, 0x19);
  payload.fill(0, 0xbe, 0xc0);
  const candidate = buildRow(
    menu,
    profile,
    slot,
    address,
    length,
    title,
    Boolean(replaced),
  );
  getRomSpace(candidate, profile);
  return { candidate, payload, allocation, menu, profile };
}

export function selectDevice() {
  // Must run directly inside the click handler to preserve user activation.
  return navigator.usb.requestDevice({ filters: [target] });
}

let blockedDevices = new WeakSet();
const contexts = new WeakMap();
let baselines = new WeakMap();
const activeDevices = new Set();
globalThis.navigator?.usb?.addEventListener("disconnect", ({ device }) => {
  baselines.delete(device);
  // An idle unplug is normal. An active transfer remains uncertain.
  if (contexts.has(device)) blockedDevices.add(device);
});
let sequence = 0;
const quarantineKey = "elink-uncertain-session-v1";
function quarantine() {
  if (typeof window !== "undefined") sessionStorage.setItem(quarantineKey, "1");
}
export function resetConnectionAfterPowerCycle() {
  if (activeDevices.size) throw new Error("deviceBusy");
  // Explicit user acknowledgement only; never a retry/fallback inside USB code.
  journal("connectionReset", { reason: "userAcknowledgedPowerCycle" });
  if (typeof window !== "undefined") sessionStorage.removeItem(quarantineKey);
  blockedDevices = new WeakSet();
  baselines = new WeakMap();
}
async function session(device, task) {
  if (blockedDevices.has(device) || contexts.has(device) ||
      (typeof window !== "undefined" && sessionStorage.getItem(quarantineKey))) throw new Error("reconnectRequired");
  const run = async () => {
    if (contexts.has(device)) throw new Error("deviceBusy");
    const context = { id: Date.now() + "-" + (++sequence), phase: "opening" };
    contexts.set(device, context);
    activeDevices.add(device);
    let status;
    try {
      journal("session", { session: context.id });
      await device.open();
      await claimCartridge(device);
      context.phase = "ready";
      return await task(() => (status = watchWriteStatus(device)));
    } catch (error) {
      // Close does not prove cancellation of a partially accepted USB command.
      if (!["changed", "identity", "model", "layout", "directorySize", "backupStorage", "descriptor", "configuration"].includes(error.message) || context.phase !== "ready") {
        blockedDevices.add(device);
        baselines.delete(device);
        try { quarantine(); } catch { /* In-memory block remains. */ }
      }
      try { journal("failure", { session: context.id, phase: context.phase, error: error.message }); } catch { /* Preserve original error. */ }
      throw error;
    } finally {
      status?.stop();
      try {
        if (device.opened) await withTimeout(device.close(), 4000);
      } catch {
        blockedDevices.add(device);
        baselines.delete(device);
        try { quarantine(); } catch { /* In-memory block remains. */ }
        throw new Error("reconnectRequired");
      } finally { contexts.delete(device); activeDevices.delete(device); }
    }
  };
  if (globalThis.navigator?.locks) return navigator.locks.request("elink-usb-session", { ifAvailable: true }, lock => {
    if (!lock) throw new Error("deviceBusy");
    return run();
  });
  return run();
}

async function claimCartridge(device) {
  const activeConfig = device.configuration?.configurationValue;
  if (activeConfig !== undefined && activeConfig !== 1) {
    throw new Error("configuration");
  }
  const config =
    device.configuration ??
    device.configurations.find(
      (candidate) => candidate.configurationValue === 1,
    );
  const iface = config?.interfaces.find(
    (candidate) => candidate.interfaceNumber === 0,
  );
  const alternate =
    activeConfig === 1
      ? iface?.alternate
      : iface?.alternates.find((candidate) => candidate.alternateSetting === 0);
  const endpoints = [
    { endpointNumber: 1, direction: "in", type: "interrupt", packetSize: 8 },
    { endpointNumber: 2, direction: "out", type: "bulk", packetSize: 64 },
    { endpointNumber: 2, direction: "in", type: "bulk", packetSize: 64 },
  ];
  if (
    alternate?.alternateSetting !== 0 ||
    alternate.interfaceClass !== 0xff ||
    !endpoints.every((expected) =>
      alternate.endpoints.some((endpoint) =>
        Object.entries(expected).every(
          ([key, value]) => endpoint[key] === value,
        ),
      ),
    )
  ) {
    throw new Error("descriptor");
  }
  if (activeConfig === undefined) {
    await device.selectConfiguration(1);
    if (device.configuration?.configurationValue !== 1) {
      throw new Error("configuration");
    }
  }
  await device.claimInterface(0);
}

// The cart announces its type (1..4 in practice, up to 10) on the status pipe
// once the USB session opens; the factory waits for it before writing SHOW.
async function readModel(device, milliseconds) {
  const deadline = performance.now() + milliseconds;
  while (true) {
    const remaining = deadline - performance.now();
    if (remaining <= 0) throw new Error("timeout");
    const packet = await withTimeout(device.transferIn(1, 8), remaining);
    if (packet.status !== "ok" || !packet.data?.byteLength)
      throw new Error("status");
    const value = packet.data.getUint8(0);
    journal("modelPacket", { session: contexts.get(device)?.id, value });
    if (value >= 1 && value <= 10) return value;
    if (value !== 0x55) throw new Error("status");
  }
}

// The known elink2 boot header or any GBA boot header (ARM branch plus 0x96 at
// 0xb2) is accepted, so original elink carts stay writable.
function isGbaHeader(boot) {
  return boot.length >= 192 && boot[3] === 0xea && boot[0xb2] === 0x96 &&
    gbaLogo.every((byte, index) => boot[index + 4] === byte) &&
    (boot.subarray(0xa0, 0xbe).reduce((sum, byte) => sum + byte, 0x19) & 255) === 0;
}

export async function readCartridge(device, cold, progress, knownProfile) {
  // Validate all potential resources before the first USB packet, including ZLP.
  const initializers = new Map();
  if (cold) for (const profile of Object.values(profiles)) {
    if (initializers.has(profile.show)) continue;
    const response = await fetch(profile.show);
    if (!response.ok) throw new Error("initializer");
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.length !== menuLength || await sha256(bytes) !== profile.showHash) throw new Error("initializer");
    initializers.set(profile.show, bytes);
  }
  return session(device, async (startStatus) => {
    let profile = knownProfile && !knownProfile.inferred ? checkedProfile(knownProfile) : null;
    if (cold) {
      contexts.get(device).phase = "initializing";
      journal("initializerIntent", { session: contexts.get(device).id });
      progress("initializing");
      const handshake = readModel(device, 10000);
      void handshake.catch(() => {});
      await pause(100);
      await sendBulk(device, new Uint8Array(0));
      let model;
      try {
        model = await handshake;
      } catch (error) {
        throw new Error(error.message === "timeout" ? "model" : error.message);
      }
      profile = profileFor(model);
      const show = initializers.get(profile.show);
      if (
        show.length !== menuLength ||
        (await sha256(show)) !== profile.showHash
      )
        throw new Error("initializer");
      journal("initializerValidated", { session: contexts.get(device).id, model, hash: profile.showHash, length: show.length });
      for (let offset = 0; offset < show.length; offset += blockSize) {
        await sendBulk(device, show.subarray(offset, offset + blockSize));
      }
      await sendBulk(device, new Uint8Array(0));
      await pause(1000);
      contexts.get(device).phase = "ready";
    }
    const status = startStatus();
    progress("reading");
    const menu = await readRange(device, status, menuAddress, menuLength);
    const boot = await readRange(device, status, 0, menuLength);
    await verify(device, status, 0, boot);
    status.check();
    const entries = parseDirectory(menu);
    // Reference for this recovered card only; never require this hash on all ELinks.
    const hash = await sha256(boot);
    if (hash === "78954e06e26b273e37276988925e779451afc23fa5f36d3889a4c580245dd117") {
      if (profile && profile.model !== 3) throw new Error("identity");
      profile = profiles[3];
    }
    const known = (await sha256(boot.subarray(0, 192))) === bootHash;
    if (!profile)
      profile = known ? { ...profiles[4], inferred: true } : inferredProfile(entries);
    if (!profile) throw new Error("model");
    const backup = { id: hash + "-" + await sha256(menu), buildId, date: new Date().toISOString(), boot: boot.slice(), menu: menu.slice(), model: profile.model, bootHash: hash, afterInitializer: cold };
    await withTimeout(persistBackup(backup), 4000);
    journal("backup", { id: backup.id, bootHash: hash, model: profile.model, afterInitializer: cold });
    baselines.set(device, { boot: boot.slice(), menu: menu.slice(), profile: { ...profile } });
    return { menu, profile, boot: boot.slice(), bootHash: hash, recognized: isGbaHeader(boot), backupId: backup.id };
  });
}

async function verify(device, status, address, bytes, progress) {
  const actual = await readRange(
    device,
    status,
    address,
    bytes.length,
    progress,
  );
  if ((await sha256(actual)) !== (await sha256(bytes)))
    throw new Error("changed");
}

export async function applyPlan(
  device,
  plan,
  progress,
  { verifyAfterWrite = true } = {},
) {
  let writing = false;
  try {
    const { candidate, payload, allocation, menu, profile } = await prepareGamePlan(plan);
    const baseline = baselines.get(device);
    if (!baseline || baseline.profile.inferred || baseline.profile.model !== profile.model) throw new Error("baselineRequired");
    if (await sha256(menu) !== await sha256(baseline.menu)) throw new Error("changed");
    await session(device, async (startStatus) => {
      const status = startStatus();
      progress("checking");
      await verify(device, status, menuAddress, menu);
      const boot = await readRange(device, status, 0, menuLength);
      if (!isGbaHeader(boot)) throw new Error("identity");
      if (await sha256(boot) !== await sha256(baseline.boot)) throw new Error("changed");
      await verify(device, status, 0, boot);
      journal("writeIntent", { session: contexts.get(device).id, model: profile.model, bootHash: await sha256(boot), menuHash: await sha256(menu), candidateHash: await sha256(candidate), payloadHash: payload ? await sha256(payload) : null, verifyAfterWrite });
      if (payload) {
        const { address, length } = allocation;
        // Invalidate the session even if the command fails before its first payload.
        writing = true;
        await writeRange(device, status, address, payload, (done, total) =>
          progress("writingRom", done, total),
          profile, "rom",
        );
        if (verifyAfterWrite) {
          progress("verifyingRom", 0, length);
          await verify(device, status, address, payload, (done, total) =>
            progress("verifyingRom", done, total),
          );
        }
      }
      await verify(device, status, 0, boot);
      progress("writingMenu");
      writing = true;
      await writeRange(device, status, menuAddress, candidate, (done, total) =>
        progress("writingMenu", done, total),
        profile, "menu",
      );
      {
        progress("verifyingMenu");
        await verify(device, status, menuAddress, candidate);
        await verify(device, status, 0, boot);
      }
      await pause(500);
      status.check();
      journal("command", { session: contexts.get(device).id, op: 7, address: 0, length: 0 });
      contexts.get(device).phase = "rebooting";
      baselines.delete(device);
      await sendBulk(device, operationFrame(7, 0, 0));
      // No further reads after op7. Reboot and start a fresh connection.
    });
  } catch (error) {
    if (writing) {
      blockedDevices.add(device);
      baselines.delete(device);
      try { quarantine(); } catch { /* In-memory block remains. */ }
    }
    error.writingStarted = writing;
    throw error;
  }
}
