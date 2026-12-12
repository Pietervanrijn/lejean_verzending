// Installeert Chrome voor Puppeteer tijdens de Railway-build (postinstall).
//
// Geschiedenis: elke eerdere aanpak - npx CLI, lokale binary, install.mjs
// direct, en zelfs de @puppeteer/browsers JS-API direct - komt consequent
// tot en met "download klaar, bezig met uitpakken..." en dan NOOIT verder:
// geen "OK", geen foutmelding, geen FATAAL. De build slaagt alsnog (geen
// exit 1), maar het Chrome-executable bestaat nooit op de verwachte plek
// bij het opstarten van de container - ongeacht welke PUPPETEER_CACHE_DIR
// (met of zonder ".cache" in het pad) we proberen. Dit wijst erop dat de
// uitpak-stap zelf vastloopt of silentieus faalt, niet een caching-probleem.
//
// Dit script voegt daarom drie dingen toe die er tot nu toe nooit waren:
// 1. Een harde timeout rond install() - als het echt hangt, zien we dat.
// 2. Globale handlers voor unhandledRejection/uncaughtException - als er
//    ergens een fout buiten onze eigen try/catch om gegooid wordt, loggen
//    we die alsnog in plaats van dat het script stilletjes crasht.
// 3. Een recursieve directory-listing van cacheDir na elke poging, zodat
//    we precies zien welke bestanden er WEL staan (zoals eerder vandaag:
//    alleen MEIPreload/WidevineCdm/ABOUT, nooit de chrome-executable zelf).
const fs = require('fs');
const path = require('path');

process.on('unhandledRejection', (reason) => {
  console.error('[install-chrome] ONAFGEHANDELDE PROMISE REJECTION:', reason && reason.stack || reason);
});
process.on('uncaughtException', (err) => {
  console.error('[install-chrome] ONAFGEHANDELDE EXCEPTION:', err && err.stack || err);
});

function resolveBrowsers() {
  try {
    return require('@puppeteer/browsers');
  } catch (e) {
    return require(path.join(__dirname, '..', 'node_modules', 'puppeteer', 'node_modules', '@puppeteer', 'browsers'));
  }
}

function bepaalVerwachteBuildId() {
  const puppeteer = require('puppeteer');
  const verwachtPad = puppeteer.executablePath();
  console.log('[install-chrome] puppeteer verwacht Chrome op:', verwachtPad);
  const match = verwachtPad.match(/[\\/]chrome[\\/](?:linux|mac(?:-arm)?|win)(?:64)?-([0-9.]+)[\\/]/);
  if (!match) {
    throw new Error('Kon buildId niet uit puppeteer.executablePath() afleiden: ' + verwachtPad);
  }
  return match[1];
}

function lijstRecursief(dir, prefix) {
  prefix = prefix || '';
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (e) {
    console.log('[install-chrome]   (kan ' + dir + ' niet lezen: ' + e.message + ')');
    return;
  }
  for (const entry of entries) {
    const volledigPad = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      console.log('[install-chrome]   DIR  ' + prefix + entry.name + '/');
      lijstRecursief(volledigPad, prefix + entry.name + '/');
    } else {
      let grootte = '?';
      try { grootte = fs.statSync(volledigPad).size; } catch (e) {}
      console.log('[install-chrome]   FILE ' + prefix + entry.name + ' (' + grootte + ' bytes)');
    }
  }
}

function metTimeout(promise, ms, label) {
  let timer;
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('TIMEOUT na ' + ms + 'ms bij: ' + label)), ms);
  });
  return Promise.race([promise, timeoutPromise]).finally(() => clearTimeout(timer));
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

  const buildId = bepaalVerwachteBuildId();
  console.log('[install-chrome] te installeren build (exact zoals puppeteer verwacht):', buildId, '-> cacheDir:', cacheDir);

  const MAX_POGINGEN = 2;
  for (let poging = 1; poging <= MAX_POGINGEN; poging++) {
    console.log('[install-chrome] poging ' + poging + '/' + MAX_POGINGEN + '...');
    fs.rmSync(cacheDir, { recursive: true, force: true });
    try {
      const installPromise = browsers.install({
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
      const result = await metTimeout(installPromise, 60000, 'browsers.install()');
      console.log('[install-chrome] install() klaar, verwachte executable:', result.executablePath);
      console.log('[install-chrome] inhoud van cacheDir na install():');
      lijstRecursief(cacheDir);
      if (fs.existsSync(result.executablePath)) {
        console.log('[install-chrome] OK - Chrome-executable bestaat.');
        return;
      }
      console.error('[install-chrome] poging ' + poging + ': map aangemaakt maar executable ontbreekt na install() - extractie onvolledig.');
    } catch (e) {
      console.error('[install-chrome] poging ' + poging + ' gooide een fout:', e && e.stack || e);
      console.log('[install-chrome] inhoud van cacheDir na mislukte poging:');
      lijstRecursief(cacheDir);
    }
  }

  throw new Error('FATAAL: Chrome-executable ontbreekt na ' + MAX_POGINGEN + ' installatiepogingen - build mislukt.');
}

main().then(() => {
  console.log('[install-chrome] script klaar, exit 0.');
  process.exit(0);
}).catch((e) => {
  console.error('[install-chrome] ' + (e && e.stack || e));
  process.exit(1);
});
