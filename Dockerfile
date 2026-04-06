# Use a minimal Node runtime
FROM node:18-alpine

# Create non-root user
RUN addgroup -S appgroup && adduser -S appuser -G appgroup

# Create app directory
WORKDIR /app

# Install dependencies
COPY package*.json ./
RUN npm ci --omit=dev

# Copy source
COPY . .

# Switch to non-root user
RUN chown -R appuser:appgroup /app
USER appuser

# Environment and port expected by Fly
ENV NODE_ENV=production
ENV PORT=8080
EXPOSE 8080

# Run the WebSocket server (HTTP server on same port will serve /health)
CMD ["node", "server/ws-server.js"]

