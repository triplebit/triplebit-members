FROM node:24-alpine
WORKDIR /app
COPY server.mjs ./
COPY static ./static
# The table of who is which Stripe customer: keep it on a volume.
RUN mkdir /data && chown node:node /data
ENV DB_PATH=/data/sponsor.db
USER node
EXPOSE 3000
CMD ["node", "server.mjs"]
