# Optional — only needed if you want synthetic checks (ENABLE_SYNTHETIC_CHECKS=true)
# to actually work. Render's native Node buildpack runs the build as a
# non-root user, so `npx playwright install --with-deps` fails there (it
# needs apt-get, which needs root). A Docker build runs as root by default,
# and Microsoft's own Playwright base image already has every system
# library Chromium needs, so this sidesteps the problem entirely instead of
# fighting it.
#
# To use this: in Render, change this service's Environment from "Node" to
# "Docker" (Settings → Environment), point it at this Dockerfile, keep
# everything else (env vars, database) the same.

FROM mcr.microsoft.com/playwright:v1.47.0-jammy

WORKDIR /app

COPY package*.json ./
RUN npm install

COPY . .
RUN npm run build

EXPOSE 10000
ENV PORT=10000

CMD ["sh", "-c", "npm run migrate && npm start"]
