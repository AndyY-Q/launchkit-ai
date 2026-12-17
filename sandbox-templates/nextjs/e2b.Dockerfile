# You can use most Debian-based base images
FROM node:22-bookworm-slim

# Install curl
RUN apt-get update && apt-get install -y curl && apt-get clean && rm -rf /var/lib/apt/lists/*

COPY compile_page.sh /compile_page.sh
RUN chmod +x /compile_page.sh

# Install dependencies and customize sandbox
WORKDIR /home/user

RUN npx --yes create-next-app@15.4.1 nextjs-app --yes --skip-install \
    && mv nextjs-app/* . \
    && rm -rf nextjs-app \
    && npm install

RUN npx --yes shadcn@4.24.1 init --yes --base radix --preset nova --force
RUN npx --yes shadcn@4.24.1 add --all --yes \
    && test -s components/ui/button.tsx \
    && test -s components/ui/dialog.tsx
