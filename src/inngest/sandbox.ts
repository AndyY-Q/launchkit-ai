import { Sandbox } from "@e2b/code-interpreter";

import { SANDBOX_TIMEOUT } from "./types";

/**
 * Sandbox provider layer for the code agent.
 *
 * E2B remains the default. Set `SANDBOX_PROVIDER=floo` (and `FLOO_KEY`) to
 * run the same terminal / file / preview tools in a Floo sandbox instead:
 * https://getfloo.com/docs/guides/mcp
 *
 * Floo has no TypeScript SDK yet, so the Floo provider speaks the same wire
 * protocol as Floo's published Python SDK (`floo-sandbox` on PyPI): one POST
 * per call to `https://api.getfloo.com/v1/sandbox/<call>`, authorized with a
 * Bearer API key and a `Floo-Sandbox-Wire: 1` header, with a body of one JSON
 * line followed by any payload bytes. Answers use the same shape.
 */

export interface AgentSandbox {
  commands: {
    run: (
      command: string,
      options?: {
        onStdout?: (data: string) => void;
        onStderr?: (data: string) => void;
      },
    ) => Promise<{ stdout: string; stderr: string }>;
  };
  files: {
    write: (path: string, content: string) => Promise<void>;
    read: (path: string) => Promise<string>;
  };
  getPreviewUrl: (port: number) => Promise<string>;
}

const FLOO_PREFIX = "floo:";
// The agent prompt assumes the generated app lives in /home/user, matching
// sandbox-templates/nextjs. Keep that layout on both providers.
const WORKDIR = "/home/user";

// Same image as sandbox-templates/nextjs/e2b.Dockerfile, minus the E2B
// template's compile_page.sh start command (the dev server is the Floo
// sandbox's own command below). Floo builds it on first use and caches it.
const FLOO_DOCKERFILE = `FROM node:21-slim
RUN apt-get update && apt-get install -y curl && apt-get clean && rm -rf /var/lib/apt/lists/*
WORKDIR /home/user/nextjs-app
RUN npx --yes create-next-app@15.4.1 . --yes
RUN npx --yes shadcn@2.6.3 init --yes -b neutral --force
RUN npx --yes shadcn@2.6.3 add --all --yes
RUN mkdir -p /home/user && mv /home/user/nextjs-app/* /home/user/ && rm -rf /home/user/nextjs-app
WORKDIR /home/user
`;

function flooKey(): string {
  const key = process.env.FLOO_KEY || process.env.FLOO_API_KEY;
  if (!key) {
    throw new Error(
      "SANDBOX_PROVIDER=floo requires FLOO_KEY to be set to a Floo API key.",
    );
  }
  return key;
}

interface FlooAnswer {
  fields: Record<string, unknown>;
  payload: Buffer;
}

async function flooCall(
  call: string,
  args: Record<string, unknown>,
  payload: Buffer = Buffer.alloc(0),
): Promise<FlooAnswer> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${flooKey()}`,
    "Content-Type": "application/octet-stream",
    "Floo-Sandbox-Wire": "1",
  };
  // Only needed when the key belongs to a person rather than one org.
  if (process.env.FLOO_ORG_ID) {
    headers["X-Floo-Org-Id"] = process.env.FLOO_ORG_ID;
  }
  const apiUrl = (process.env.FLOO_API_URL || "https://api.getfloo.com").replace(/\/$/, "");
  const response = await fetch(`${apiUrl}/v1/sandbox/${call}`, {
    method: "POST",
    headers,
    body: Buffer.concat([Buffer.from(`${JSON.stringify(args)}\n`), payload]),
  });
  const body = Buffer.from(await response.arrayBuffer());
  if (!response.ok) {
    throw new Error(`Floo sandbox ${call} failed (${response.status}): ${body.toString("utf8", 0, 300)}`);
  }
  const newline = body.indexOf(0x0a);
  const fields = JSON.parse(body.toString("utf8", 0, newline)) as Record<string, unknown>;
  if (fields.error) {
    const error = fields.error as { message?: string };
    throw new Error(`Floo sandbox ${call} failed: ${error.message ?? JSON.stringify(fields.error)}`);
  }
  return { fields, payload: body.subarray(newline + 1) };
}

function absolute(path: string): string {
  return path.startsWith("/") ? path : `${WORKDIR}/${path}`;
}

function flooSandbox(sandboxId: string): AgentSandbox {
  return {
    commands: {
      run: async (command, options) => {
        let { fields, payload } = await flooCall("run", {
          sandbox_id: sandboxId,
          args: ["bash", "-lc", command],
          workdir: WORKDIR,
          env: {},
          timeout: null,
        });
        const buffers = { stdout: "", stderr: "" };
        let taken = 0;
        for (;;) {
          // Chunks are [fd, size] pairs indexing into the payload bytes.
          const chunks = (fields.chunks ?? []) as [number, number][];
          let offset = 0;
          for (const [fd, size] of chunks) {
            const text = payload.toString("utf8", offset, offset + size);
            offset += size;
            if (fd === 1) {
              buffers.stdout += text;
              options?.onStdout?.(text);
            } else {
              buffers.stderr += text;
              options?.onStderr?.(text);
            }
          }
          taken += chunks.length;
          if (fields.ended) break;
          ({ fields, payload } = await flooCall("output", {
            sandbox_id: sandboxId,
            process_id: fields.process_id,
            after: taken,
            seconds: 20,
          }));
        }
        const returncode = fields.returncode;
        if (typeof returncode === "number" && returncode !== 0) {
          // Mirror E2B, which throws on a non-zero exit; the terminal tool
          // catches this and reports the captured stdout/stderr.
          throw new Error(`Command exited with code ${returncode}`);
        }
        return buffers;
      },
    },
    files: {
      write: async (path, content) => {
        await flooCall(
          "write",
          { sandbox_id: sandboxId, path: absolute(path), mode: null },
          Buffer.from(content),
        );
      },
      read: async (path) => {
        const { payload } = await flooCall("read", {
          sandbox_id: sandboxId,
          path: absolute(path),
        });
        return payload.toString("utf8");
      },
    },
    getPreviewUrl: async (port) => {
      const { fields } = await flooCall("tunnels", { sandbox_id: sandboxId });
      const tunnels = fields.tunnels as Record<string, { host: string; port: number }>;
      const tunnel = tunnels[String(port)];
      if (!tunnel) {
        throw new Error(`Floo sandbox has no tunnel for port ${port}.`);
      }
      return `https://${tunnel.host}${tunnel.port === 443 ? "" : `:${tunnel.port}`}`;
    },
  };
}

async function createFlooSandbox(): Promise<string> {
  const app = await flooCall("app", { name: "launchkit-ai", create_if_missing: true });
  // The first build takes minutes; each call waits up to 20s for it.
  while (!(await flooCall("image", { dockerfile: FLOO_DOCKERFILE, seconds: 20 })).fields.built) {
    // keep waiting for the image build
  }
  const created = await flooCall("create", {
    app_id: app.fields.app_id,
    timeout: SANDBOX_TIMEOUT / 1000,
    dockerfile: FLOO_DOCKERFILE,
    ports: [3000],
    command: ["bash", "-lc", `cd ${WORKDIR} && npx next dev --turbopack --port 3000`],
  });
  return `${FLOO_PREFIX}${created.fields.sandbox_id as string}`;
}

/** Create a sandbox on the configured provider and return its id. */
export async function createSandbox(): Promise<string> {
  if (process.env.SANDBOX_PROVIDER === "floo") {
    return createFlooSandbox();
  }
  const sandbox = await Sandbox.create("anacotte-website-ai");
  await sandbox.setTimeout(SANDBOX_TIMEOUT);
  return sandbox.sandboxId;
}

/**
 * Reconnect to a sandbox by the id `createSandbox` returned. Floo ids carry
 * a `floo:` prefix so in-flight runs keep using their own provider even if
 * `SANDBOX_PROVIDER` changes between steps.
 */
export async function getSandbox(sandboxId: string): Promise<AgentSandbox> {
  if (sandboxId.startsWith(FLOO_PREFIX)) {
    // Floo sets the lifetime at create time; there is no setTimeout call.
    return flooSandbox(sandboxId.slice(FLOO_PREFIX.length));
  }
  const sandbox = await Sandbox.connect(sandboxId);
  await sandbox.setTimeout(SANDBOX_TIMEOUT);
  return {
    commands: {
      run: async (command, options) => {
        const result = await sandbox.commands.run(command, options);
        return { stdout: result.stdout, stderr: result.stderr };
      },
    },
    files: {
      write: async (path, content) => {
        await sandbox.files.write(path, content);
      },
      read: (path) => sandbox.files.read(path),
    },
    getPreviewUrl: async (port) => `http://${sandbox.getHost(port)}`,
  };
}
