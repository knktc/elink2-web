# Safety and backups

Build `2026-12-03-hardening-2` supports the original elink and elink2 profile layouts. Model-specific SHOW files, ROM boundaries and title formats remain distinct.

## Write protection

- Frames accept only supported operations, finite safe integers, even addresses and lengths, and nonempty read/write ranges. Ordinary writes cannot touch logical `0x00000..0x1FFFF`.
- Menu writes cover exactly `0x20000..0x3FFFF`. ROM writes start at `0x40000`, use complete 128 KiB blocks and stay within the selected profile. Plans are recomputed from a copied menu and compared with their supplied allocation before opening USB.
- A confirmed profile and a complete same-device snapshot are required. Capacity or 192-byte-prefix inference alone cannot grant write permission. A stored full boot hash recognizes one recovered Mits512M card; it is not required of every ELink.
- Reading a snapshot reads the full 128 KiB boot twice. Writing checks it against that baseline, then checks it again before menu commit and before the finish command. GBA logo, branch and checksum validation supplement these checks; a generic GBA header is not a unique ELink identity.
- ROM readback defaults on. Menu and boot verification cannot be disabled, including for deletion. A failed write or verification never automatically retries or rolls back.

## Automatic backups

After a successful read, the browser saves the full 128 KiB boot and 128 KiB menu in IndexedDB before allowing a write baseline. A storage failure prevents approval. The dashboard shows the saved status and offers **Save this backup to computer**. Diagnostics also provides boot/menu and protocol-log export after disconnecting.

Browser storage belongs to the current browser and origin, including its port. It is not an automatic file in the computer's Downloads folder. Export important backups; clearing site data deletes browser copies. These backups do not contain all game ROMs or saves. A snapshot collected after SHOW upload is marked `afterInitializer` in stored backup metadata and does not cover risks before that upload.

Protocol logs retain the most recent 512 records: build/session identity, command ranges, hashes, status packets, transfer progress and failures. Export after an error to preserve the available history.

## Recovering a blocked connection

A transfer timeout is not proof of cancellation. An uncertain session remains blocked even if USB close succeeds, and its browser marker survives refresh. Normal idle unplugging invalidates the baseline without treating the device as a failed transfer.

Unplug USB and switch off the console, then reconnect and switch it on. After completing that power cycle, use **I have power-cycled the console and USB — unlock connection** in the error panel. This explicit action sends no USB packets and clears no backups or logs. It discards all old write baselines, requires a fresh read and is refused while an operation is active. It is never an automatic initialization or retry.

The browser cannot independently verify that a physical power cycle occurred. Same-origin Web Locks coordinate pages that support them; other origins, ports and native applications remain outside that lock.

## Evidence and limitations

`npm test` covers 51 cases in this repository, including malformed frames/plans, full boot changes, mandatory deletion verification, hypothetical erase aliases, short transfers, late completion after timeout, incomplete SHOW receivers, storage failure, concurrent access and explicit session recovery. `npm run build` passes. The additional UI refresh test executes the actual connection handler with isolated dependencies.

The protocol device models are offline fixtures, not validated emulators of all physical erase geometries or firmware states. Cold model/status values overlap running write-ready values; initialization intent and fixed waits do not authenticate the cold receiver state. Physical erase extent, bank aliases and the original accident's complete causal chain remain unproven. SHOW is an initialization transfer payload, not a verified permanent boot image.

The user reported successful gen-1 testing on Mits512M hardware. That report does not certify every failure path or the gen-2 hardware. This hardening revision has no new gen-2 hardware acceptance result. Historical hardware reports in the README should be read separately from the offline regression tests.
