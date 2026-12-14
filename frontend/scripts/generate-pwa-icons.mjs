// Genera los íconos PNG de la PWA a partir del ícono vectorial de Kova.
//
// Fuente:  frontend/public/icons/pwa-512.svg
// Salida:  frontend/public/icons/pwa-192.png, pwa-512.png       (purpose "any", esquinas redondeadas)
//          frontend/public/icons/pwa-maskable-512.png           (purpose "maskable", fondo completo)
//          frontend/public/apple-touch-icon.png                 (180×180, fondo completo; iOS aplica su máscara)
//
// Volver a correr después de cambiar el SVG, desde frontend/:
//   node scripts/generate-pwa-icons.mjs
// Usa el Chromium de Playwright que ya está en devDependencies; no necesita red ni secretos.
import { chromium } from "@playwright/test";
import { Buffer } from "node:buffer";
import { readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const publicDir = resolve(__dirname, "..", "public");
const source = resolve(publicDir, "icons", "pwa-512.svg");

// El logotipo ocupa ~60 % del lienzo, dentro de la zona segura de 80 % que
// exige "maskable"; basta con quitar las esquinas redondeadas del fondo.
const fullBleed = (svg) => svg.replace(/<rect([^>]*?)\srx="[^"]*"/, "<rect$1");

const OUTPUTS = [
  { file: "icons/pwa-192.png", size: 192, transform: (svg) => svg },
  { file: "icons/pwa-512.png", size: 512, transform: (svg) => svg },
  { file: "icons/pwa-maskable-512.png", size: 512, transform: fullBleed },
  { file: "apple-touch-icon.png", size: 180, transform: fullBleed },
];

async function main() {
  const svg = await readFile(source, "utf8");
  if (!/<rect[^>]*\srx="/.test(svg)) {
    throw new Error("generate-pwa-icons: pwa-512.svg cambió; revisa cómo se quitan las esquinas.");
  }
  const browser = await chromium.launch();
  try {
    for (const output of OUTPUTS) {
      const page = await browser.newPage({
        viewport: { width: output.size, height: output.size },
        deviceScaleFactor: 1,
      });
      const dataUrl = `data:image/svg+xml;base64,${Buffer.from(output.transform(svg)).toString("base64")}`;
      await page.setContent(
        `<!doctype html><style>html,body{margin:0;background:transparent}img{display:block;width:${output.size}px;height:${output.size}px}</style><img src="${dataUrl}">`,
      );
      await page.locator("img").evaluate((img) => img.decode());
      const png = await page.screenshot({ omitBackground: true, type: "png" });
      await writeFile(resolve(publicDir, output.file), png);
      await page.close();
      console.log(`generate-pwa-icons: ${output.file} (${output.size}×${output.size})`);
    }
  } finally {
    await browser.close();
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
