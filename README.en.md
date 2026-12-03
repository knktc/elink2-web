# elink2-web

> 2026-12-03 hardening: ordinary operations cannot write the boot region. Menu and complete boot verification are mandatory. See [Safety and backups](docs/SAFETY.md). Build: `2026-12-03-hardening-2`.

*[English](README.en.md) | [简体中文](README.md)*

Keep your old elink / elink2 flash cart going — flash GBA games from your browser.

## Why I built this

I recently dug out my Game Boy Micro (GBM) and the elink2 flash cart I used back in the day, hoping to revisit some classic games. I soon found that the cart had long been discontinued, with little discussion or documentation online and no usable driver I could find for macOS.

With help from AI, I had Codex analyze the original elink2 Windows software. Using that analysis and the few software screenshots I could find online, I gradually put together this web tool.

I can now keep using my old cart on macOS. I hope this helps others who still have an elink2 tucked away, too.

![My old elink2 flash cart](assets/images/elink2-cart.webp)

Later I tried the original elink cart I also had. It speaks the same USB protocol as elink2 and only differs in card type, ROM end and boot image, so the tool gained a small profile layer and now works with gen-1 elink carts as well.

![My original elink (gen 1) flash cart](assets/images/elink1-cart.webp)

## Supported carts

The legacy initialization handshake uses the announced card type byte to select the address layout and SHOW initialization payload. This byte alone does not prove that the firmware is in its cold receiver state:

| Model | Name | Capacity | ROM end | Save base | Boot image |
| --- | --- | --- | --- | --- | --- |
| 1 | Fire512M F3.38 | 512 Mbit | `0x03FC0000` | `0x03FF0000` | `show1.bin` |
| 2 | Lite--1G-V3.39C | 1 Gbit | `0x07FC0000` | `0x07FF0000` | `show2.bin` |
| 3 | Mits512M V3.39C | 512 Mbit | `0x03FC0000` | `0x03FF0000` | `show3-mits512m.bin` |
| 4 | Mits1024 V3.39C / elink2 | 1 Gbit | `0x07E00000` | `0x07FF0000` | `show3.bin` |

Other differences:

- Every game also reserves a 64 KiB save slot counted down from the save base, so the appendable tail shrinks as games are added.
- A menu row counts as a game only when its leading status word is set; address/length fields left behind by deleted games can overlap and are not parsed as games.
- Direct reads may infer a size class from existing save slots, but inferred profiles are read-only. Writing requires a confirmed profile and a complete boot/menu baseline from the same device. A known full boot reference can identify the recovered card directly.
- Gen-1 menus may use text-only titles: a bitmap title is only added when an existing row already carries a valid 12px bitmap header. elink2 carts always get bitmap titles.

## Using the tool

A small, local-first web tool for elink and elink2. Connect the **Mini-USB port on the cart** to your computer, put the cart in a GBA, turn it on, then click **Connect cart**. Choose the connected device in Chrome’s USB picker and confirm. If the GBA already says `USB ONLINE`, use **Read directly**.

Currently supports viewing the cart storage map and game list, adding and replacing games, and deleting a selected game and all games after it.

### Browser compatibility and testing

The following setups have been tested with a physical cart and work correctly:

| Device | Operating system | Browser | Result |
| --- | --- | --- | --- |
| MacBook Pro 14-inch (M5) | macOS | Google Chrome | Works correctly |
| MacBook Pro 13-inch (2018, Intel Core i5) | macOS | Google Chrome | Works correctly |
| Desktop PC | Windows | Google Chrome | Read/write works on elink1 (Mits512M V3.39C) |

Other operating system and browser combinations await further testing.

This tool requires WebUSB. Desktop Chrome and Microsoft Edge support the API, but Edge has not yet been tested with this project on real hardware. Safari and Firefox currently do not support WebUSB and cannot connect to the cart through this tool. See [MDN's WebUSB compatibility information](https://developer.mozilla.org/en-US/docs/Web/API/USB#browser_compatibility). Open the page over HTTPS or localhost.

### Screenshots

**Connect the cart**

![Cart connection and USB device selection guide](assets/images/first-page-en.webp)

**Storage map and game list**

![Cart storage distribution and game list](assets/images/game-list-en.webp)

**Write a game and customize its menu title**

![Add a game, edit its menu title and preview the write](assets/images/write-game-en.webp)

### Planned features

- Save import and export
- Cheat support

### Development

Use Node.js 22.12+ (Node 24 LTS recommended).

```sh
npm ci
npm run dev
```

Open the localhost URL in desktop Chrome. WebUSB needs a secure context (HTTPS or localhost). Other apps using the cart must be closed. No USB operation starts automatically on page load. Initialization sends the fixed, checksum-verified SHOW payload matching the card type the cart announces.

```sh
npm test
npm run build
npm run preview
```

### Current write boundaries

- USB VID/PID `3998:5893`, configuration 1/interface 0/alternate 0, and the complete GBA header (EA branch, logo, fixed byte and checksum) are checked. A generic GBA header alone is not an ELink identity. Profiles inferred from capacity or a 192-byte prefix are read-only; writes require a confirmed profile and a complete same-device baseline.
- The map reflects the model’s **64 MiB address window for 512 Mbit carts, 128 MiB for 1 Gbit carts**, not detected physical capacity. The first 256 KiB is boot/menu, and save slots sit at the end. Internal gaps are distinct from the appendable tail. Unknown/malformed layouts disable writing.
- Delete to end removes the selected game and all following entries from the menu (whole rows are cleared), reclaiming the continuous tail for new games. It updates only the menu; old ROM and save bytes remain until overwritten. The confirmation lists affected games and reclaimed space.
- Append uses a consecutive free menu slot and the continuous tail, and reuses the cart’s own row fields. Replacement must fit within the selected game’s extent. The ROM header is normalized and a menu title is generated per card type. General ROM save patches and save-format conversion are not implemented.
- Clicking Write game checks that the menu snapshot is current and that the cart identity matches, then writes the ROM and menu.
- ROM readback defaults on. Menu and complete 128 KiB boot verification are mandatory, including delete-to-end, even when ROM readback is explicitly disabled. The menu must match the saved same-device baseline. Failed verification prevents the finish command; no reads follow a successful finish command.
- Successful reads save a 128 KiB boot and 128 KiB menu backup in browser IndexedDB. The dashboard offers an export to a computer file; diagnostics can export the most recently saved backup and protocol log. Clearing site data removes browser backups.
- An uncertain session stays blocked across refresh. After unplugging USB and power-cycling the console, explicitly unlock it using the error panel. Unlocking sends no USB commands, discards old write baselines and is refused during an active operation.
- A partially failed write stops and requires inspection. There is no automatic retry or rollback. Keep the operation log.
- Real hardware behavior was established in the predecessor macOS/WebUSB prototype on one elink2 cart; gen-1 read/write has been verified on a Mits512M V3.39C. Other models should still be backed up first. Automated tests use a simulated USB device, not a physical cart.

### Provenance

Protocol framing, ROM header normalization, menu layout and SHOW initialization are based on reverse engineering of the vendor utilities. The gen-1 card types, address layouts and `show1.bin`, `show2.bin`, `show3-mits512m.bin` come from the original `ELINK.EXE`; `public/show3.bin` is the existing zero-padded SHOW3 initialization candidate extracted from the elink2 vendor utility. None of these are newly authored firmware images.

### Cart menu titles

New and replacement games can use a custom menu title. Titles use the cart's
legacy Chinese encoding and are limited to 29 bytes plus a NUL terminator.
The fixed 12px bitmap font is bundled locally from
[Fusion Pixel](https://github.com/TakWolf/fusion-pixel-font), release 2026.10.25;
its OFL and component licenses are in `public/menu-font-licenses`.
`python3 scripts/subset-menu-font.py /path/to/release.zip` reproduces the GBK subset.
The bitmap uses MSB-first set bits for text and zero bits for background.
The preview decodes the same bitmap bytes that will be written to the cart.

Menu glyphs are emboldened by one horizontal pixel with a blank column between
characters. The browser preview uses black ink on white; this display palette
does not alter the bitmap polarity or the cartridge menu's colors.

## License

Original project code, documentation and artwork are licensed under the
[MIT License](LICENSE). Third-party materials are excluded from that grant:

- Fusion Pixel bitmap data (`src/menu-font.json`): SIL OFL 1.1;
  original and component notices are in [`public/menu-font-licenses`](public/menu-font-licenses).
- Lucide USB icon: [ISC license](public/lucide-license.txt).
- GitHub Octicons icon: [MIT license](public/octicons-license.txt), with its original copyright notice.
- `public/show1.bin`, `public/show2.bin`, `public/show3.bin`, `public/show3-mits512m.bin`
  and their build copies: vendor-derived initialization resources, excluded
  from this project's MIT license. No redistribution license has been
  identified; inclusion here does not grant redistribution rights.
