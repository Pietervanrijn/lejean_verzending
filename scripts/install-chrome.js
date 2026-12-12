// Installeert Chrome voor Puppeteer tijdens de Railway-build (postinstall).
//
// Geschiedenis van dit bestand: dit is de zoveelste poging om Puppeteer's
// Chrome-download op Railway's Railpack-builder betrouwbaar te krijgen.
// "npx puppeteer browsers install chrome", het lokale ./node_modules/.bin/
// puppeteer-binary, en zelfs een directe aanroep van puppeteer's eigen
// node_modules/puppeteer/install.mjs liepen alle drie *zonder enige fout*
// en *zonder Chrome te installeren* - exitcode 0, (vrijwel) geen output.
// Om dat giswerk te stoppen roept dit script de installatie-functie van
// @puppeteer/browsers rechtstreeks aan via de JS-API (niet via een CLI of
// lifecycle-script), zodat een eventuele fout als echte JS-exception met
// stacktrace zichtbaar wordt in de build-log, in plaats van stilletjes te
// verdwijnen in een scriptlaag die we niet kunnen inspecteren.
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

  const buildId = await browsers.resolveBuildId(browsers.Browser.CHROME, platform, 'stable');
  console.log('[install-chrome] te installeren build:', buildId, '-> cacheDir:', cacheDir);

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
