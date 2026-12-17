FROM node:24-alpine

WORKDIR /app
COPY package.json ./
COPY server ./server
COPY public ./public

EXPOSE 3000
CMD ["node", "server/index.js"]
