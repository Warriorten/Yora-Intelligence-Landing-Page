/* global ZXingWASM */
"use strict";

importScripts("vendor/zxing-wasm-reader-3.1.9.js");

const ready = ZXingWASM.prepareZXingModule({
  overrides: {
    locateFile(path, prefix) {
      if (path.endsWith(".wasm")) {
        return new URL("vendor/zxing-reader-3.1.9.wasm", self.location.href).href;
      }
      return prefix + path;
    },
  },
  fireImmediately: true,
});

ready
  .then(() => self.postMessage({ type: "ready" }))
  .catch((error) => {
    self.postMessage({
      type: "fatal",
      message: error instanceof Error ? error.message : String(error),
    });
  });

self.addEventListener("message", async (event) => {
  const message = event.data || {};
  if (message.type !== "decode") return;

  try {
    await ready;
    const pixels = new Uint8ClampedArray(message.buffer);
    const image = new ImageData(pixels, message.width, message.height);
    const results = await ZXingWASM.readBarcodes(image, {
      formats: ["EAN13", "EAN8", "UPCA", "UPCE", "Code128"],
      tryHarder: true,
      tryRotate: false,
      tryInvert: true,
      tryDownscale: true,
      maxNumberOfSymbols: 1,
      minLineCount: 2,
      validateOptionalChecksum: false,
      returnErrors: false,
    });
    const result = results.find((item) => item.isValid && item.text);
    self.postMessage({
      type: "result",
      id: message.id,
      result: result
        ? {
            text: result.text,
            format: result.format,
            lineCount: result.lineCount,
          }
        : null,
    });
  } catch (error) {
    self.postMessage({
      type: "decode-error",
      id: message.id,
      message: error instanceof Error ? error.message : String(error),
    });
  }
});
