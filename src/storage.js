import {
  getRomSpace,
  parseDirectory,
  romStart,
  romEnd,
  windowSize,
} from "./cartridge.js";

// Only the tail following the allocation high-water mark is appendable.
// Gaps are deliberately kept distinct from free space.
export function storageMap(menu, profile) {
  const entries = parseDirectory(menu);
  const space = getRomSpace(menu, profile);
  const limit = romEnd(profile);
  const regions = [{ kind: "reserved", address: 0, length: romStart }];
  let cursor = romStart;
  for (const entry of entries) {
    if (entry.address > cursor)
      regions.push({
        kind: "gap",
        address: cursor,
        length: entry.address - cursor,
      });
    regions.push({ kind: "game", ...entry });
    cursor = entry.address + entry.length;
  }
  const alignedEnd = Math.min(space.address, Math.max(cursor, limit));
  if (alignedEnd > cursor)
    regions.push({
      kind: "gap",
      address: cursor,
      length: alignedEnd - cursor,
    });
  if (space.available)
    regions.push({
      kind: "free",
      address: alignedEnd,
      length: space.available,
    });
  // Each game reserves a 64 KiB save slot counted down from the save base, so
  // the saves tail starts where the free region ends, not at the ROM end.
  const tail = Math.max(cursor, alignedEnd + space.available);
  regions.push({
    kind: "saves",
    address: tail,
    length: windowSize(profile) - tail,
  });
  return {
    entries,
    regions,
    space,
    used: entries.reduce((sum, entry) => sum + entry.length, 0),
  };
}
