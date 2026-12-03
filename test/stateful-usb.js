import { UsbCart } from "./usb-device.js";

// An explicit hypothetical firmware model, not an emulator of proven hardware.
// NOR erase geometry/aliases are injected. Payload and cold receiver state survive
// USB close/open, so host cancellation cannot silently reset the parser.
export class StatefulUsbCart extends UsbCart {
  constructor(menu, boot, model = 3, mode = "running") {
    super(menu, boot, model);
    this.mode = mode;
    this.receivedShow = 0;
    this.openCount = 0;
  }
  async open() {
    if (this.opened) throw new Error("already open");
    this.openCount++;
    this.opened = true;
    if (this.mode === "boot") this.interrupts.push(this.model);
  }
  async transferOut(endpoint, input) {
    const bytes = input instanceof DataView
      ? new Uint8Array(input.buffer, input.byteOffset, input.byteLength) : input;
    if (this.mode === "boot" || this.mode === "show") {
      this.outputs.push(bytes.length);
      if (this.mode === "boot" && bytes.length === 0) this.mode = "show";
      else if (bytes.length === 4096 && this.receivedShow < 0x20000) this.receivedShow += bytes.length;
      else if (bytes.length === 0 && this.receivedShow === 0x20000) this.mode = "running";
      else throw new Error("invalid initializer packet");
      return { status: "ok", bytesWritten: bytes.length };
    }
    if (this.remaining > 0 && bytes.length !== 4096) throw new Error("invalid payload packet");
    const command = !this.remaining && bytes.length === 16;
    const view = command ? new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength) : null;
    const op = view?.getUint16(0, true);
    if (op === 1) {
      const address = view.getUint32(4, true) * 2;
      const length = view.getUint32(8, true) * 2 + 2 - address;
      // Hypothetical aligned erase; optional alias demonstrates boot guard coverage.
      this.set(address, new Uint8Array(length).fill(255));
      if (this.eraseAlias) this.set(this.eraseAlias, new Uint8Array([0xff]));
    }
    const result = await super.transferOut(endpoint, input);
    if (op === 7) this.mode = "rebooted";
    return result;
  }
}
