# Eigen Dockerfile i.p.v. Railway's Nixpacks/Railpack-builders.
#
# Aanleiding: sinds Railway deze service op de nieuwere "Railpack"-builder
# migreerde (11-12-2026, te zien aan Settings > Build > Builder) is
# Puppeteer's Chrome-download op geen enkele manier meer betrouwbaar te
# krijgen gebleken: ruim 20 pogingen over bijna 2 weken (eigen postinstall-
# script i.p.v. Puppeteer's eigen install-hook, de @puppeteer/browsers JS-API
# direct aanroepen, de exacte door Puppeteer verwachte buildId gebruiken i.p.v.
# "stable", en 3 verschillende PUPPETEER_CACHE_DIR-paden) - de download en
# "uitpak"-stap liepen tijdens de build telkens ogenschijnlijk goed door, maar
# het Chrome-executable bleek nadien (via de [chrome-check]-log bij
# opstarten in server.js) stelselmatig te ontbreken in de uiteindelijke
# runtime-image. Gevolg: pakbonnen printen ("Could not find Chrome") bleef
# kapot, laatst nog bevestigd op 24-12-2026. Nixpacks zelf (de oude builder,
# die dit via nixPkgs=["chromium"] maandenlang WEL goed deed) is inmiddels
# "Deprecated" in Railway's eigen builder-keuze - teruggaan daarnaartoe lost
# dus hooguit tijdelijk iets op.
#
# In plaats van verder te blijven zoeken naar de exacte oorzaak van dat
# Railpack-gedrag, gebruikt deze Dockerfile een veel eenvoudiger en overal
# beproefd patroon: Chromium komt hier gewoon uit Debian's eigen apt-
# pakketten (net als op elke andere Puppeteer-in-Docker-deployment, en net
# als het tot 25-09-2026 via Nixpacks' nixPkgs=["chromium"] ook al deed) -
# geen download, geen uitpakstap, geen aparte cache-map nodig.
#
# server.js's resolvePuppeteerExecutablePath() leest PUPPETEER_EXECUTABLE_PATH
# hieronder vóór alles - dus geen codewijziging nodig om dit te laten werken.
FROM node:22-slim

RUN apt-get update && apt-get install -y --no-install-recommends \
      chromium \
      ca-certificates \
      fonts-liberation \
    && rm -rf /var/lib/apt/lists/*

ENV PUPPETEER_SKIP_DOWNLOAD=true \
    PUPPETEER_EXECUTABLE_PATH=/usr/bin/chromium \
    NODE_ENV=production

WORKDIR /app

COPY package.json package-lock.json ./
# npm ci i.p.v. npm install bleek te falen (EUSAGE: lock file niet meer in
# sync met package.json, vermoedelijk na eerdere los uitgevoerde npm-acties
# buiten de normale install-flow om) - npm install is hier toleranter en
# regenereert zo nodig de lock file zelf.
RUN npm install --omit=dev

COPY . .

EXPOSE 8080
CMD ["node", "server.js"]
