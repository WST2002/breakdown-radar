FROM node:20-alpine
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY lib ./lib
COPY services ./services
COPY dashboard ./dashboard
ENV NODE_ENV=production
# STAGE = sim | normalizer | detector | router | dashboard
CMD ["sh", "-c", "node services/${STAGE:-router}.js"]
