/**
 * App HDG Sandbox independiente: con APP_ENV=sandbox la build de HDG es otra
 * app (bundle/paquete, nombre, esquema, icono y franja propios) que se instala
 * junto a My HDG Mail (Production). Production y The Worx no cambian.
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

import { describeBuildEnvironment } from "../src/lib/update-info.js";

const require = createRequire(import.meta.url);
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const { BRANDS, brandIdentity } = require("../brands");
const eas = JSON.parse(fs.readFileSync(path.join(root, "eas.json"), "utf8"));

const PROD_API = "https://core.hdgexecutivesuites.com/api/v1";
const SANDBOX_API = "https://sandbox-core.hdgexecutivesuites.com/api/v1";
const WORX_API = "https://core.theworxoffices.com/api/v1";

function appConfig(env) {
  const keys = ["APP_BRAND", "APP_ENV", "EXPO_PUBLIC_API_URL"];
  const previous = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  for (const k of keys) process.env[k] = env[k];
  delete require.cache[require.resolve("../app.config.js")];
  try {
    return require("../app.config.js").expo;
  } finally {
    for (const k of keys) {
      if (previous[k] === undefined) delete process.env[k];
      else process.env[k] = previous[k];
    }
  }
}

const hdgProd = () => appConfig({ APP_BRAND: "hdg", APP_ENV: "production", EXPO_PUBLIC_API_URL: PROD_API });
const hdgSandbox = () => appConfig({ APP_BRAND: "hdg", APP_ENV: "sandbox", EXPO_PUBLIC_API_URL: SANDBOX_API });
const worx = () => appConfig({ APP_BRAND: "the_worx", APP_ENV: "production", EXPO_PUBLIC_API_URL: WORX_API });

test("HDG Production: identificadores, nombre, esquema e iconos de siempre", () => {
  const expo = hdgProd();
  assert.equal(expo.name, "My HDG Mail");
  assert.equal(expo.scheme, "hdgclient");
  assert.equal(expo.ios.bundleIdentifier, "com.hdgexecutivesuites.clientportal");
  assert.equal(expo.android.package, "com.hdgexecutivesuites.clientportal");
  assert.equal(expo.icon, "./assets/brands/hdg/icon.png");
  assert.equal(expo.android.adaptiveIcon.foregroundImage, "./assets/brands/hdg/adaptive-icon.png");
  assert.equal(expo.android.googleServicesFile, "./assets/brands/hdg/google-services.json");
  assert.equal(expo.extra.brand.appName, "My HDG Mail");
  assert.equal(expo.extra.brand.sandboxBanner, false, "Production sin franja");
  assert.equal(expo.runtimeVersion, "native-3");
  assert.equal(expo.extra.eas.projectId, "2e12104c-c190-48aa-b044-da110d34e8f1");
  assert.equal(brandIdentity(BRANDS.hdg, "production").variant, null);
});

test("HDG Sandbox: otra app instalable junto a Production", () => {
  const expo = hdgSandbox();
  const prod = hdgProd();
  assert.equal(expo.name, "HDG Sandbox");
  assert.equal(expo.ios.bundleIdentifier, "com.hdgexecutivesuites.clientportal.sandbox");
  assert.equal(expo.android.package, "com.hdgexecutivesuites.clientportal.sandbox");
  assert.equal(expo.scheme, "hdgclientsandbox");
  for (const key of ["name", "scheme"]) assert.notEqual(expo[key], prod[key], key);
  assert.notEqual(expo.ios.bundleIdentifier, prod.ios.bundleIdentifier, "llavero, almacenamiento y sesion propios");
  assert.notEqual(expo.android.package, prod.android.package);
  // Icono con SANDBOX, que existe.
  assert.equal(expo.icon, "./assets/brands/hdg/sandbox/icon.png");
  assert.equal(expo.ios.icon, "./assets/brands/hdg/sandbox/icon.png");
  assert.equal(expo.android.adaptiveIcon.foregroundImage, "./assets/brands/hdg/sandbox/adaptive-icon.png");
  for (const file of ["icon.png", "adaptive-icon.png", "monochrome-icon.png"]) {
    assert.ok(fs.existsSync(path.join(root, "assets/brands/hdg/sandbox", file)), file);
  }
  // Franja de Sandbox dentro de la app, y su API.
  assert.equal(expo.extra.brand.sandboxBanner, true);
  assert.equal(expo.extra.brand.appName, "HDG Sandbox");
  assert.equal(expo.extra.api.environment, "sandbox");
  assert.equal(expo.extra.api.url, SANDBOX_API);
  // Mismo proyecto EAS y runtime; OTA por los canales de Sandbox.
  assert.equal(expo.extra.eas.projectId, prod.extra.eas.projectId);
  assert.equal(expo.runtimeVersion, "native-3");
  assert.deepEqual(Object.keys(expo.extra.api.channels).filter((c) => expo.extra.api.channels[c] === "sandbox").sort(), ["development", "preview", "testflight-sandbox"]);
  // Sin FCM de Production: el google-services.json de Production no lleva el paquete .sandbox.
  if (!fs.existsSync(path.join(root, "assets/brands/hdg/google-services.sandbox.json"))) {
    assert.equal(expo.android.googleServicesFile, undefined);
    assert.equal(expo.extra.push.androidFcmConfigured, false);
  }
  // Ni la API de Production ni The Worx en la configuracion que entra al bundle.
  const extra = JSON.stringify(expo.extra);
  assert.ok(!extra.includes(PROD_API) && !extra.includes("theworxoffices"));
});

test("The Worx: sin variante y sin cambios", () => {
  const expo = worx();
  assert.equal(expo.name, "My Worx Mail");
  assert.equal(expo.ios.bundleIdentifier, "com.theworxoffices.clientportal");
  assert.equal(expo.android.package, "com.theworxoffices.clientportal");
  assert.equal(expo.scheme, "worxclient");
  assert.equal(expo.icon, "./assets/brands/the_worx/icon.png");
  assert.equal(BRANDS.the_worx.variants, undefined);
});

test("EAS: el perfil de TestFlight Sandbox es la app Sandbox y nunca sube al registro de Production", () => {
  const profile = eas.build["hdg-testflight-sandbox"];
  assert.equal(profile.channel, "testflight-sandbox");
  assert.equal(profile.distribution, "store");
  assert.equal(profile.env.APP_ENV, "sandbox");
  assert.equal(profile.env.EXPO_PUBLIC_API_URL, SANDBOX_API);
  assert.notEqual(eas.submit["hdg-testflight-sandbox"].ios.ascAppId, eas.submit["hdg-production"].ios.ascAppId);
  assert.equal(eas.submit["hdg-production"].ios.ascAppId, "6835613644", "Production no cambia");
});

test("Settings: fila Environment solo fuera de Production", () => {
  assert.equal(describeBuildEnvironment({ environment: "sandbox", apiUrl: SANDBOX_API }), "Sandbox · sandbox-core.hdgexecutivesuites.com");
  assert.equal(describeBuildEnvironment({ environment: "production", apiUrl: PROD_API }), null);
  assert.equal(describeBuildEnvironment({}), null);
  const settings = fs.readFileSync(path.join(root, "src/app/(client)/settings/index.jsx"), "utf8");
  assert.ok(settings.includes('[{ label: "Environment", value: describeBuildEnvironment({ environment: apiEnvironment, apiUrl: apiBaseUrl }) }]'));
});
