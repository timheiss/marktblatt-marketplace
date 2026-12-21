FROM node:24-alpine

RUN apk add --no-cache openssl

RUN npm install --global pnpm@12.4.2

WORKDIR /app

ENV NODE_ENV=production

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./

COPY extensions/anbieter-pruefung/package.json ./extensions/anbieter-pruefung/package.json
COPY extensions/anbieter-verifizierung/package.json ./extensions/anbieter-verifizierung/package.json
COPY extensions/anbieterinformationen/package.json ./extensions/anbieterinformationen/package.json
COPY extensions/meine-produkte/package.json ./extensions/meine-produkte/package.json

RUN pnpm install --frozen-lockfile --prod=false --strict-peer-dependencies

COPY . .

RUN pnpm prisma generate

RUN pnpm run build

EXPOSE 3000

CMD ["pnpm", "run", "docker-start"]
