FROM node:24-slim
WORKDIR /app
RUN mkdir /data && chown node:node /data
COPY receiver.mjs access.mjs ./
USER node
CMD ["node", "receiver.mjs"]
