/**
 * Iconos de la app HDG Sandbox: el icono aprobado de HDG con una franja
 * naranja "SANDBOX", para que no se confunda con My HDG Mail (Production)
 * en el mismo telefono.
 *
 *   node scripts/generate-sandbox-icons.js
 *
 * Lee assets/brands/hdg/{icon,adaptive-icon,monochrome-icon}.png (no los toca)
 * y escribe assets/brands/hdg/sandbox/. Solo los usa una build de HDG con
 * APP_ENV=sandbox (brands/index.js, variants.sandbox; app.config.js).
 * Usa jimp, como scripts/generate-brand-icons.js.
 */
const fs = require("fs");
const path = require("path");
const { Jimp, HorizontalAlign, VerticalAlign, loadFont } = require("jimp");
const { SANS_128_WHITE, SANS_64_WHITE } = require("jimp/fonts");

const SOURCE = path.join(__dirname, "..", "assets", "brands", "hdg");
const OUT = path.join(SOURCE, "sandbox");
const BAND = 0xe8590cff; // naranja de aviso: se distingue del azul de HDG

function fillRect(image, x0, y0, w, h, color) {
  for (let y = y0; y < y0 + h; y += 1) {
    for (let x = x0; x < x0 + w; x += 1) image.setPixelColor(color, x, y);
  }
}

async function band(image, { x, y, width, height, font }) {
  fillRect(image, x, y, width, height, BAND);
  image.print({
    font,
    x,
    y,
    text: { text: "SANDBOX", alignmentX: HorizontalAlign.CENTER, alignmentY: VerticalAlign.MIDDLE },
    maxWidth: width,
    maxHeight: height,
  });
  return image;
}

async function main() {
  fs.mkdirSync(OUT, { recursive: true });
  const big = await loadFont(SANS_128_WHITE);
  const small = await loadFont(SANS_64_WHITE);

  // iOS / icono completo (1024, a sangre): franja abajo, por encima de la
  // curva de la mascara de iOS.
  const icon = await Jimp.read(path.join(SOURCE, "icon.png"));
  await band(icon, { x: 0, y: Math.round(icon.height * 0.74), width: icon.width, height: Math.round(icon.height * 0.2), font: big });
  await icon.write(path.join(OUT, "icon.png"));

  // Android adaptativo: la franja dentro de la zona segura (66% central).
  const adaptive = await Jimp.read(path.join(SOURCE, "adaptive-icon.png"));
  const safe = Math.round(adaptive.width * 0.17);
  await band(adaptive, {
    x: safe,
    y: Math.round(adaptive.height * 0.66),
    width: adaptive.width - 2 * safe,
    height: Math.round(adaptive.height * 0.1),
    font: small,
  });
  await adaptive.write(path.join(OUT, "adaptive-icon.png"));

  // Monocromo (Android 13+): el sistema lo recolorea; se copia tal cual.
  fs.copyFileSync(path.join(SOURCE, "monochrome-icon.png"), path.join(OUT, "monochrome-icon.png"));
  console.log("Iconos de HDG Sandbox en " + path.relative(process.cwd(), OUT));
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
