import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import {
  allocateRom,
  createTruncatePlan,
  operationFrame,
  getRomSpace,
  prepareGamePlan,
  applyPlan as applyPreparedPlan,
  readCartridge,
  parseDirectory,
  profileFor,
  profiles,
  romEnd,
  saveBase,
  windowSize,
} from "../src/cartridge.js";
import { storageMap } from "../src/storage.js";
import { UsbCart, directory } from "./usb-device.js";

const boot = new Uint8Array(
  await readFile(new URL("./fixtures/boot-prefix.bin", import.meta.url)),
);
const profile = profileFor(4);
function plan(menu, settings = profile) {
  const bytes = new Uint8Array(192);
  bytes[0xb2] = 0x96;
  const file = new File([bytes], "test.gba");
  return {
    profile: settings,
    menu,
    file,
    title: "NEW GAME",
    allocation: allocateRom(menu, file.size, undefined, settings),
  };
}

async function applyPlan(device, operation, progress, options) {
  await readCartridge(device, false, () => {}, operation.profile);
  device.commands.length = 0;
  return applyPreparedPlan(device, operation, progress, options);
}

test("op2 uses word addresses and inclusive final word", () => {
  const frame = operationFrame(2, 0x20000, 0x20000);
  assert.equal(frame.getUint32(4, true), 0x10000);
  assert.equal(frame.getUint32(8, true), 0x1ffff);
});

test("card types map to their ROM end and save base", () => {
  assert.equal(windowSize(profiles[1]), 0x04000000);
  assert.equal(romEnd(profiles[1]), 0x03fc0000);
  assert.equal(saveBase(profiles[1]), 0x03ff0000);
  assert.equal(windowSize(profiles[4]), 0x08000000);
  assert.equal(romEnd(profiles[4]), 0x07e00000);
  assert.equal(profiles[4].show, "/show3.bin");
  assert.throws(() => profileFor(5), /model/);
  assert.throws(() => profileFor(0), /model/);
  // A 1G save map is not a valid layout for a 512M card.
  assert.throws(() => getRomSpace(directory(), profileFor(1)), /layout/);
  const menu = directory([{ address: 0x3e00000, length: 0x20000 }], 0x03ff0000);
  assert.equal(getRomSpace(menu, profileFor(1)).address, 0x3e20000);
});

test("allocation validates bounds, slot continuity and save mapping", () => {
  const menu = directory();
  assert.equal(allocateRom(menu, 192, undefined, profile).address, 0x60000);
  assert.equal(allocateRom(menu, 192, undefined, profile).length, 0x20000);
  assert.throws(() => allocateRom(menu, 0, undefined, profile), /romSize/);
  assert.throws(() => allocateRom(menu, 0x40000, 0, profile), /replacementSpace/);
  const view = new DataView(menu.buffer);
  view.setUint32(0x0e + 0x18, 0, true);
  assert.throws(() => getRomSpace(menu, profile), /layout/);
  const full = directory(
    Array.from({ length: 32 }, (_, slot) => ({
      address: 0x40000 + slot * 0x20000,
      length: 0x20000,
    })),
  );
  assert.throws(() => allocateRom(full, 192, undefined, profile), /slotsFull/);
  const uninitialized = new Uint8Array(0x20000).fill(255);
  assert.deepEqual(parseDirectory(uninitialized), []);
  assert.throws(() => getRomSpace(uninitialized, profile), /uninitialized/);
});

test("new rows use the card type's save base", async () => {
  const menu = directory([{ address: 0x40000, length: 0x20000 }], 0x03ff0000);
  const operation = plan(menu, profileFor(1));
  const { candidate } = await prepareGamePlan(operation);
  const added = parseDirectory(candidate).at(-1);
  assert.equal(added.saveAddress, 0x03ff0000 - added.slot * 0x10000);
});

test("new rows reuse the cart's own row fields", async () => {
  const menu = directory();
  const view = new DataView(menu.buffer);
  view.setUint16(0x0e, 7, true);
  view.setUint16(0x0e + 2, 0xbeef, true);
  const { candidate } = await prepareGamePlan(plan(menu));
  const added = parseDirectory(candidate).at(-1);
  const row = new DataView(
    candidate.buffer,
    candidate.byteOffset + 0x0e + added.slot * 0x198,
    0x198,
  );
  assert.equal(row.getUint16(0, true), 7);
  assert.equal(row.getUint16(2, true), 0xbeef);
});

test("storage map partitions the window and never advertises interior gaps as appendable", () => {
  const menu = directory([
    { address: 0x40000, length: 0x20000 },
    { address: 0xa0000, length: 0x20000 },
  ]);
  const { regions } = storageMap(menu, profile);
  assert.equal(
    regions.reduce((sum, region) => sum + region.length, 0),
    windowSize(profile),
  );
  assert.equal(regions.find((region) => region.kind === "gap").length, 0x40000);
  assert.equal(
    regions.find((region) => region.kind === "free").address,
    0xc0000,
  );
  for (let i = 1; i < regions.length; i++)
    assert.equal(
      regions[i].address,
      regions[i - 1].address + regions[i - 1].length,
    );
});

test("read session closes USB and identifies the supported header", async () => {
  const device = new UsbCart(directory(), boot);
  const snapshot = await readCartridge(device, false, () => {});
  assert.equal(snapshot.recognized, true);
  assert.equal(snapshot.profile.model, 4);
  assert.equal(parseDirectory(snapshot.menu).length, 1);
  assert.equal(device.opened, false);
});

test("direct read infers the size class from the menu", async () => {
  const header = new Uint8Array(192);
  header[0] = 0x2e;
  header[3] = 0xea;
  header[0xb2] = 0x96;
  const large = await readCartridge(
    new UsbCart(directory(), header),
    false,
    () => {},
  );
  // The two old signature bytes alone no longer count as a complete GBA header.
  assert.equal(large.recognized, false);
  assert.equal(large.profile.model, 2);
  assert.equal(large.profile.inferred, true);
  const small = await readCartridge(
    new UsbCart(
      directory([{ address: 0x40000, length: 0x20000 }], 0x03ff0000),
      header,
    ),
    false,
    () => {},
  );
  assert.equal(small.profile.model, 1);
  const unknown = await readCartridge(
    new UsbCart(directory(), new Uint8Array(192)),
    false,
    () => {},
  );
  assert.equal(unknown.recognized, false);
  assert.equal(unknown.profile.inferred, true);
  await assert.rejects(
    readCartridge(new UsbCart(directory([]), new Uint8Array(192)), false, () => {}),
    /model/,
  );
});

test("cold connect uses the announced card type to write its SHOW image", async () => {
  const original = globalThis.fetch;
  const requested = [];
  globalThis.fetch = async (url) => {
    requested.push(url);
    return new Response(await readFile(new URL("../public" + url, import.meta.url)));
  };
  try {
    const device = new UsbCart(directory(), boot, 1);
    const stages = [];
    const snapshot = await readCartridge(device, true, (stage) =>
      stages.push(stage),
    );
    assert.ok(requested.includes("/show1.bin"));
    assert.equal(snapshot.profile.model, 1);
    assert.equal(stages[0], "initializing");
    assert.equal(stages.includes("reading"), true);
    assert.equal(device.outputs.filter((size) => size === 0x1000).length, 32);
    assert.equal(device.outputs.filter((size) => size === 0).length, 2);
    assert.deepEqual(device.commands, [
      { op: 2, address: 0x20000, length: 0x20000 },
      { op: 2, address: 0, length: 0x20000 },
    { op: 2, address: 0, length: 0x20000 },
    ]);
    assert.equal(device.opened, false);
  } finally {
    globalThis.fetch = original;
  }
});

test("direct write checks menu and identity, verifies ROM before menu and ends at op7", async () => {
  const menu = directory();
  const device = new UsbCart(menu, boot);
  const operation = plan(menu);
  const expected = await prepareGamePlan(operation);
  await applyPlan(device, operation, () => {}, { verifyAfterWrite: true });
  assert.deepEqual(
    device.get(operation.allocation.address, operation.allocation.length),
    expected.payload,
  );
  assert.deepEqual(device.get(0x20000, 0x20000), expected.candidate);
  const writes = device.commands.filter((command) => command.op === 1);
  assert.deepEqual(
    writes.map((command) => command.address),
    [operation.allocation.address, 0x20000],
  );
  const romWrite = device.commands.indexOf(writes[0]);
  const menuWrite = device.commands.indexOf(writes[1]);
  // Menu and two complete boot reads precede the first write.
  assert.deepEqual(device.commands.slice(0, romWrite), [
    { op: 2, address: 0x20000, length: 0x20000 },
    { op: 2, address: 0, length: 0x20000 },
    { op: 2, address: 0, length: 0x20000 },
  ]);
  assert.ok(
    device.commands
      .slice(romWrite + 1, menuWrite)
      .some(
        (command) =>
          command.op === 2 && command.address === operation.allocation.address,
      ),
  );
  assert.equal(device.commands.at(-1).op, 7);
  assert.equal(device.opened, false);
});

test("read-back defaults on for ROM and is mandatory for menu and boot", async () => {
  const device = new UsbCart(directory(), boot);
  const stages = [];
  await applyPlan(device, plan(directory()), (stage) => stages.push(stage));
  const firstWrite = device.commands.findIndex((command) => command.op === 1);
  assert.equal(
    device.commands.slice(firstWrite).some((command) => command.op === 2),
    true,
  );
  assert.equal(stages.includes("verifyingRom"), true);
  assert.equal(stages.includes("verifyingMenu"), true);
  assert.deepEqual(
    device.commands
      .filter((command) => command.op === 1)
      .map((command) => command.address),
    [0x60000, 0x20000],
  );
  assert.equal(device.commands.at(-1).op, 7);
});

test("abnormal write-ready status stops before the first payload", async () => {
  const device = new UsbCart(directory(), boot);
  const emit = device.emit.bind(device);
  device.emit = (value) => emit(value === 1 ? 0xee : value);
  await assert.rejects(
    applyPlan(device, plan(directory()), () => {}),
    (error) => error.message === "writeStatus" && error.writingStarted,
  );
  assert.equal(
    device.commands.some(
      (command) => command.op === 1 && command.address === 0x20000,
    ),
    false,
  );
  assert.equal(
    device.commands.some((command) => command.op === 7),
    false,
  );
  assert.equal(device.opened, false);
});

test("changed menu or identity prevents every write; corrupted ROM prevents menu commit", async () => {
  const menu = directory();
  const device = new UsbCart(menu, boot);
  const operation = plan(menu);
  device.set(0x20000, new Uint8Array([1]));
  await assert.rejects(
    applyPlan(device, operation, () => {}),
    (error) => error.message === "changed" && !error.writingStarted,
  );
  assert.equal(
    device.commands.some((command) => command.op === 1),
    false,
  );
  device.set(0x20000, menu);
  device.set(0, new Uint8Array(192));
  await assert.rejects(
    applyPlan(device, operation, () => {}),
    (error) => error.message === "identity" && !error.writingStarted,
  );
  assert.equal(
    device.commands.some((command) => command.op === 1),
    false,
  );
  device.set(0, boot);
  device.corruptWrites = true;
  await assert.rejects(
    applyPlan(device, operation, () => {}, { verifyAfterWrite: true }),
    (error) => error.message === "changed" && error.writingStarted,
  );
  assert.equal(
    device.commands.some(
      (command) => command.op === 1 && command.address === 0x20000,
    ),
    false,
  );
  assert.equal(
    device.commands.some((command) => command.op === 7),
    false,
  );
  assert.equal(device.opened, false);
});

test("a failed USB close blocks reuse of the same device", async () => {
  const device = new UsbCart(directory(), boot);
  device.close = async () => {
    throw new Error("close failed");
  };
  await assert.rejects(
    readCartridge(device, false, () => {}),
    /reconnectRequired/,
  );
  const count = device.commands.length;
  await assert.rejects(
    readCartridge(device, false, () => {}),
    /reconnectRequired/,
  );
  assert.equal(device.commands.length, count);
  device.waiter?.reject(new Error("closed"));
});

test("delete-to-end removes the selected suffix and reclaims its entire tail", () => {
  const menu = directory([
    { address: 0x40000, length: 0x20000, title: "FIRST" },
    { address: 0x60000, length: 0x20000, title: "MIDDLE" },
    { address: 0xa0000, length: 0x20000, title: "LAST" },
  ]);
  menu[0x16000] = 0xa5;
  for (const [slot, freed] of [
    [0, 0x80000],
    [1, 0x60000],
    [2, 0x40000],
  ]) {
    const operation = createTruncatePlan(menu, slot, profile);
    assert.equal(operation.removed.length, 3 - slot);
    assert.equal(operation.freed, freed);
    assert.equal(parseDirectory(operation.candidate).length, slot);
    const expected = menu.slice();
    expected.fill(0, 0x0e + slot * 0x198, 0x0e + 32 * 0x198);
    assert.deepEqual(operation.candidate, expected);
  }
  assert.equal(parseDirectory(menu).length, 3);
  const operation = createTruncatePlan(menu, 1, profile);
  assert.equal(
    allocateRom(operation.candidate, 0x60000, undefined, profile).address,
    0x60000,
  );
  assert.equal(
    operation.availableAfter,
    getRomSpace(menu, profile).available + 0x60000,
  );
  for (const slot of [-1, 3, 32, 1.5, "1", NaN]) {
    assert.throws(() => createTruncatePlan(menu, slot, profile), /missingGame/);
  }
  assert.throws(
    () => createTruncatePlan(directory([]), 0, profile),
    /missingGame/,
  );
});

test("delete-to-end only writes the menu with either verification setting", async () => {
  for (const verifyAfterWrite of [false, true]) {
    const menu = directory([
      { address: 0x40000, length: 0x20000 },
      { address: 0x60000, length: 0x20000 },
      { address: 0x80000, length: 0x20000 },
    ]);
    const device = new UsbCart(menu, boot);
    const rom = new Uint8Array(0x60000).fill(0x33);
    const save = new Uint8Array(0x10000).fill(0x77);
    device.set(0x40000, rom);
    device.set(0x07ff0000, save);
    const operation = createTruncatePlan(menu, 1, profile);
    const stages = [];
    await applyPlan(device, operation, (stage) => stages.push(stage), {
      verifyAfterWrite,
    });
    assert.deepEqual(
      device.commands.filter((command) => command.op === 1),
      [{ op: 1, address: 0x20000, length: 0x20000 }],
    );
    assert.deepEqual(device.get(0x20000, 0x20000), operation.candidate);
    assert.deepEqual(device.get(0x40000, rom.length), rom);
    assert.deepEqual(device.get(0x07ff0000, save.length), save);
    assert.equal(stages.includes("writingRom"), false);
    assert.equal(stages.includes("verifyingRom"), false);
    assert.equal(stages.includes("verifyingMenu"), true);
    const firstWrite = device.commands.findIndex((command) => command.op === 1);
    assert.equal(
      device.commands.slice(firstWrite).some((command) => command.op === 2),
      true,
    );
    assert.equal(device.commands.at(-1).op, 7);
    assert.equal(device.opened, false);
  }
});

test("delete-to-end rejects stale menus and stops on a failed menu verification", async () => {
  const menu = directory();
  const device = new UsbCart(menu, boot);
  const operation = createTruncatePlan(menu, 0, profile);
  device.set(0x20000, new Uint8Array([1]));
  await assert.rejects(
    applyPlan(device, operation, () => {}),
    (error) => error.message === "changed" && !error.writingStarted,
  );
  assert.equal(
    device.commands.some((command) => command.op === 1),
    false,
  );
  device.set(0x20000, menu);
  device.corruptWrites = true;
  await assert.rejects(
    applyPlan(device, operation, () => {}, { verifyAfterWrite: true }),
    (error) => error.message === "changed" && error.writingStarted,
  );
  assert.equal(
    device.commands.some((command) => command.op === 7),
    false,
  );
  assert.equal(device.opened, false);
});

test("stale rows left by deleted games are ignored even when their addresses overlap", () => {
  const menu = directory([
    { address: 0x40000, length: 0x840000, title: "A" },
    { address: 0x880000, length: 0x40000, title: "B" },
    { address: 0x8c0000, length: 0x2c0000, title: "C" },
    { address: 0xb80000, length: 0xd40000, title: "D" },
    { address: 0x18c0000, length: 0x8c0000, title: "E" },
    { address: 0x2180000, length: 0x7a0000, title: "F" },
    { address: 0x2920000, length: 0x500000, title: "G" },
    { address: 0x37e0000, length: 0x80000, title: "stale H" },
    { address: 0x3860000, length: 0x500000, title: "stale I" },
    { address: 0x38a0000, length: 0x440000, title: "stale J" },
  ]);
  const view = new DataView(menu.buffer);
  for (const slot of [7, 8, 9]) view.setUint16(0x0e + slot * 0x198, 0, true);
  const entries = parseDirectory(menu);
  assert.equal(entries.length, 7);
  assert.deepEqual(
    entries.map((entry) => entry.title),
    ["A", "B", "C", "D", "E", "F", "G"],
  );
  const space = getRomSpace(menu, profile);
  assert.equal(space.slot, 7);
  assert.equal(space.address, 0x2e20000);
  assert.equal(allocateRom(menu, 192, undefined, profile).slot, 7);
  const { regions } = storageMap(menu, profile);
  assert.equal(regions.filter((region) => region.kind === "game").length, 7);
  assert.equal(
    regions.reduce((sum, region) => sum + region.length, 0),
    windowSize(profile),
  );
  for (let i = 1; i < regions.length; i++)
    assert.equal(
      regions[i].address,
      regions[i - 1].address + regions[i - 1].length,
    );
  assert.equal(
    regions.find((region) => region.kind === "saves").address,
    romEnd(profile),
  );
});

test("original elink profiles count per-game save slots down from the save base", () => {
  const menu = directory(
    [
      { address: 0x40000, length: 0x20000 },
      { address: 0x60000, length: 0x20000 },
      { address: 0x80000, length: 0x20000 },
      { address: 0xa0000, length: 0x20000 },
    ],
    0x03ff0000,
  );
  const settings = profileFor(3);
  const { regions, space } = storageMap(menu, settings);
  // Four games reserve 256 KiB below the save base, below the 512M ROM end.
  assert.equal(space.available, 0x03fb0000 - 0xc0000);
  assert.equal(
    regions.find((region) => region.kind === "saves").address,
    0x03fb0000,
  );
  assert.equal(
    regions.reduce((sum, region) => sum + region.length, 0),
    windowSize(settings),
  );
});

test("custom Chinese menu names preserve ROM identity and the following menu row", async () => {
  const operation = plan(directory());
  operation.title = "旋转库鲁库鲁";
  const { candidate, payload } = await prepareGamePlan(operation);
  const added = parseDirectory(candidate).at(-1);
  assert.equal(added.title, operation.title);
  const rowEnd = 0x0e + (added.slot + 1) * 0x198;
  assert.deepEqual(candidate.slice(rowEnd), operation.menu.slice(rowEnd));
  assert.deepEqual(payload.slice(0xa0, 0xac), new Uint8Array(12));
  operation.title = "中".repeat(15);
  await assert.rejects(prepareGamePlan(operation), /titleLength/);
});

test("menu bitmap uses set bits for ink and zero for background like native titles", async () => {
  const { candidate } = await prepareGamePlan(plan(directory()));
  const slot = parseDirectory(candidate).at(-1).slot;
  const offset = 0x0e + slot * 0x198 + 0x3a;
  const [width, height, stride] = candidate.slice(offset, offset + 3);
  const bitmap = candidate.slice(offset + 3, offset + 3 + stride * height);
  assert.equal(height, 12);
  assert.ok(width <= 224);
  // Native title fixtures have empty first/last scanlines, not solid white rectangles.
  assert.ok(bitmap.slice(0, stride).every((byte) => byte === 0));
  const setBits = [...bitmap].reduce(
    (sum, byte) => sum + byte.toString(2).replaceAll("0", "").length,
    0,
  );
  assert.ok(
    setBits < bitmap.length * 4,
    "background must not be filled with set bits",
  );
});

test("text-only original elink menus keep NUL-terminated titles and no glyph bitmap", async () => {
  const menu = directory(
    [{ address: 0x40000, length: 0x20000 }],
    0x03ff0000,
  );
  const { candidate } = await prepareGamePlan(plan(menu, profileFor(3)));
  const slot = parseDirectory(candidate).at(-1).slot;
  const offset = 0x0e + slot * 0x198;
  const title = candidate.subarray(offset + 0x1c, offset + 0x1c + 30);
  assert.equal(
    new TextDecoder().decode(title).replaceAll("\0", "").replaceAll(" ", ""),
    "NEWGAME",
  );
  assert.equal(title[29], 0);
  assert.ok(
    candidate.subarray(offset + 0x3a, offset + 0x198).every((b) => b === 0),
  );
});

test("original elink menus that carry bitmap titles get a rendered glyph", async () => {
  const menu = directory(
    [{ address: 0x40000, length: 0x20000 }],
    0x03ff0000,
  );
  menu[0x0e + 0x3a] = 24;
  menu[0x0e + 0x3b] = 12;
  menu[0x0e + 0x3c] = 3;
  const { candidate } = await prepareGamePlan(plan(menu, profileFor(3)));
  const slot = parseDirectory(candidate).at(-1).slot;
  const offset = 0x0e + slot * 0x198 + 0x3a;
  const [width, height, stride] = candidate.slice(offset, offset + 3);
  assert.equal(height, 12);
  assert.equal(stride, Math.ceil(width / 8));
  const bitmap = candidate.slice(offset + 3, offset + 3 + stride * height);
  assert.ok(bitmap.slice(0, stride).every((byte) => byte === 0));
  const setBits = [...bitmap].reduce(
    (sum, byte) => sum + byte.toString(2).replaceAll("0", "").length,
    0,
  );
  assert.ok(
    setBits < bitmap.length * 4,
    "background must not be filled with set bits",
  );
});
