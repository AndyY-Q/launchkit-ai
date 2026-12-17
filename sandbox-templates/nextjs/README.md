# Build the code agent's Next.js sandbox

The agent edits files in `/home/user` and shows the preview served on port 3000. The Dockerfile scaffolds the Next.js app and installs the shadcn components. The startup script launches the development server so subsequent edits appear in the preview.

## Build in your E2B project

Run these commands from the repository root. Choose a new alias in a project you control. The team and template IDs in `e2b.toml` refer to the original deployment. The CLI command below takes its settings from the arguments and uses the current directory as its build context.

```sh
cd sandbox-templates/nextjs
e2b_cli() { npx --yes --package @e2b/cli@2.26.2 -- e2b "$@"; }
unset E2B_API_KEY E2B_ACCESS_TOKEN E2B_PROJECT_ID E2B_TEAM_ID
e2b_cli auth login
e2b_cli auth configure
e2b_cli auth info
template=launchkit-nextjs-v1
e2b_cli template create "$template" \
  --dockerfile e2b.Dockerfile \
  --cmd /compile_page.sh \
  --ready-cmd 'test "$(curl -s -o /dev/null -w "%{http_code}" http://127.0.0.1:3000/)" = 200'
```

These commands use your CLI login and the project selected by `auth configure`. For a non-interactive build, export an API key for the intended project instead. The CLI warns when an exported `E2B_API_KEY` overrides the saved project. Keep the CLI running until it reports a successful build. The readiness check requests the root page, so it also waits for Next.js to compile the first response.

## Test a fresh sandbox

From the LaunchKit repository root, install the application dependencies and set `E2B_API_KEY` in your shell to a key for the same E2B project. Run this with the alias you built:

```sh
TEMPLATE=launchkit-nextjs-v1 node --input-type=module <<'JS'
import { Sandbox } from "@e2b/code-interpreter";

const sandbox = await Sandbox.create(process.env.TEMPLATE);
try {
  const result = await sandbox.commands.run(
    'test "$PWD" = /home/user && test -f package.json && curl -fsS http://127.0.0.1:3000/ -o /dev/null'
  );
  console.log("Preview responded on", sandbox.getHost(3000), "exit code", result.exitCode);
} finally {
  await sandbox.kill();
}
JS
```

## Use, publish, and update

1. In `src/inngest/functions.ts`, set the template argument of `Sandbox.create` in the `get-sandbox-id` step to the tested alias. Configure the worker's `E2B_API_KEY` for that project and redeploy it. Start a new code-agent run and open the fragment preview.
2. A worker in the same E2B project can use the private build. To make the template available outside that project, run `e2b_cli template list`, find your build's template ID, then run `e2b_cli template publish <template-id>` and confirm public visibility. Use the published name printed by the CLI for cross-project consumers. Include only files intended for distribution in the template.
3. For an update, change the Dockerfile or startup script, build under a new alias (for example `launchkit-nextjs-v2`), and repeat the fresh-sandbox test before switching the worker. Keep the previous alias for rollback. Switching the alias affects newly created sandboxes. Rebuilding the same alias also updates what new sandboxes receive.
