// Installeert Chrome voor Puppeteer tijdens de Railway-build (postinstall).
//
// Geschiedenis van dit bestand: dit is de zoveelste poging om Puppeteer's
// Chrome-download op Railway's Railpack-builder betrouwbaar te krijgen.
// "npx puppeteer browsers install chrome", het lokale ./node_modules/.bin/
// puppeteer-binary, en een directe aanroep van puppeteer's eigen
// node_modules/puppeteer/install.mjs liepen alle drie *zonder enige fout*
// en *zonder Chrome te installeren* - exitcode 0, (vrijwel) geen output.
// Een eerste versie van dit script, die @puppeteer/browsers rechtstreeks via
// de JS-API aanriep, loste dat deel echt op (downloadde en pakte Chrome
// succesvol uit) - maar koos zelf de "stable"-build (159.x), terwijl
// puppeteer@23's eigen executablePath() een vaste, oudere, bij deze
// puppeteer-versie horende build verwacht (131.0.6778.204). Resultaat:
// Chrome stond er echt, maar op de verkeerde plek - "Could not find Chrome"
// bleef optreden. Fix: de exacte buildId die puppeteer zelf verwacht wordt
// nu afgeleid uit puppeteer.executablePath() zelf, in plaats van zelf
// "stable" te kiezen, zodat install en runtime-verwachting altijd matchen.
const fs = require('fs');
const path = require('path');

function resolveBrowsers() {
  // @puppeteer/browsers is een dependency van puppeteer zelf; probeer eerst
  // de normale (gehoiste) resolutie, val anders terug op het geneste pad.
  try {
    return require('@puppeteer/browsers');
  } catch (e) {
    return require(path.join(__dirname, '..', 'node_modules', 'puppeteer', 'node_modules', '@puppeteer', 'browsers'));
  }
}

function bepaalVerwachteBuildId(cacheDir) {
  // Vraag puppeteer zelf naar het pad waar het Chrome verwacht te vinden,
  // bv. /app/.cache/puppeteer/chrome/linux-131.0.6778.204/chrome-linux64/chrome
  // en haal daar de exacte buildId uit - dat is de build die we moeten
  // installeren, nooit "stable" (dat kan een heel andere, nieuwere versie zijn).
  const puppeteer = require('puppeteer');
  const verwachtPad = puppeteer.executablePath();
  console.log('[install-chrome] puppeteer verwacht Chrome op:', verwachtPad);
  const match = verwachtPad.match(/[\\/]chrome[\\/](?:linux|mac(?:-arm)?|win)(?:64)?-([0-9.]+)[\\/]/);
  if (!match) {
    throw new Error('Kon buildId niet uit puppeteer.executablePath() afleiden: ' + verwachtPad);
  }
  return match[1];
}

async function main() {
  const browsers = resolveBrowsers();
  const cacheDir = process.env.PUPPETEER_CACHE_DIR;
  if (!cacheDir) {
    throw new Error('PUPPETEER_CACHE_DIR is niet gezet - kan niet veilig installeren.');
  }

  const platform = browsers.detectBrowserPlatform();
  console.log('[install-chrome] platform:', platform);
  if (!platform) {
    throw new Error('Kon browser-platform niet detecteren (detectBrowserPlatform() gaf niets terug).');
  }

  const buildId = bepaalVerwachteBuildId(cacheDir);
  console.log('[install-chrome] te installeren build (exact zoals puppeteer verwacht):', buildId, '-> cacheDir:', cacheDir);

  const MAX_POGINGEN = 3;
  for (let poging = 1; poging <= MAX_POGINGEN; poging++) {
    console.log('[install-chrome] poging ' + poging + '/' + MAX_POGINGEN + '...');
    fs.rmSync(cacheDir, { recursive: true, force: true });
    try {
      const result = await browsers.install({
        browser: browsers.Browser.CHROME,
        buildId,
        cacheDir,
        platform,
        downloadProgressCallback: (downloaded, total) => {
          if (total && downloaded === total) {
            console.log('[install-chrome] download klaar (' + total + ' bytes), bezig met uitpakken...');
          }
        }
      });
      console.log('[install-chrome] install() klaar, verwachte executable:', result.executablePath);
      if (fs.existsSync(result.executablePath)) {
        console.log('[install-chrome] OK - Chrome-executable bestaat.');
        return;
      }
      console.error('[install-chrome] poging ' + poging + ': map aangemaakt maar executable ontbreekt na install() - extractie onvolledig.');
    } catch (e) {
      console.error('[install-chrome] poging ' + poging + ' gooide een fout:', e && e.stack || e);
    }
  }

  throw new Error('FATAAL: Chrome-executable ontbreekt na ' + MAX_POGINGEN + ' installatiepogingen - build mislukt.');
}

main().catch((e) => {
  console.error('[install-chrome] ' + (e && e.stack || e));
  process.exit(1);
});
