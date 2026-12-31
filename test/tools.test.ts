import assert from "node:assert/strict";
import { access, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import type { AgentEvent, ToolExecutionContext } from "../src/core/contracts.ts";
import { RunEventEmitter } from "../src/core/events.ts";
import { executeToolCall } from "../src/core/pipeline.ts";
import {
  DEFAULT_COMMAND_TIMEOUT_MS,
  MAX_COMMAND_OUTPUT_CHARS,
  MAX_WRITE_BYTES,
  editFileTool,
  runCommandTool,
  writeFileTool,
} from "../src/tools.ts";

async function withTempWorkspace(run: (root: string) => Promise<void>): Promise<void> {
  const root = await mkdtemp(path.join(tmpdir(), "auriga-tools-"));
  try {
    await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

function context(root: string, signal?: AbortSignal): ToolExecutionContext {
  return { workspaceRoot: root, signal: signal ?? new AbortController().signal };
}

async function exists(target: string): Promise<boolean> {
  try {
    await access(target);
    return true;
  } catch {
    return false;
  }
}

function pipelineHarness(): { emitter: RunEventEmitter; events: AgentEvent[] } {
  const events: AgentEvent[] = [];
  const emitter = new RunEventEmitter({ runId: "run-1", emit: (event) => events.push(event), clock: () => 1 });
  emitter.emit("run_start", { model: "m" });
  return { emitter, events };
}

test("write_file creates and overwrites a file and reports written bytes", async () => {
  await withTempWorkspace(async (root) => {
    await mkdir(path.join(root, "notes"));
    const created = await writeFileTool.execute({ path: "notes/a.txt", content: "hello" }, context(root));
    assert.equal(created.isError, false);
    assert.equal(created.content, "wrote 5 byte(s) to notes/a.txt");
    assert.deepEqual(created.details, { path: "notes/a.txt", bytes: 5 });
    assert.equal(await readFile(path.join(root, "notes/a.txt"), "utf8"), "hello");

    const overwritten = await writeFileTool.execute({ path: "notes/a.txt", content: "héllo" }, context(root));
    assert.equal(overwritten.isError, false);
    assert.deepEqual(overwritten.details, { path: "notes/a.txt", bytes: 6 });
    assert.equal(await readFile(path.join(root, "notes/a.txt"), "utf8"), "héllo");
  });
});

test("write_file rejects escaping paths, missing parents, oversized content and non-files", async () => {
  await withTempWorkspace(async (root) => {
    await assert.rejects(
      writeFileTool.execute({ path: "../outside.txt", content: "x" }, context(root)),
      /path escapes the workspace/,
    );
    const absoluteOutside = path.join(path.dirname(root), "outside.txt");
    await assert.rejects(
      writeFileTool.execute({ path: absoluteOutside, content: "x" }, context(root)),
      /path escapes the workspace/,
    );
    await assert.rejects(
      writeFileTool.execute({ path: "missing-dir/a.txt", content: "x" }, context(root)),
      /parent directory does not exist/,
    );
    await assert.rejects(
      writeFileTool.execute({ path: "big.txt", content: "a".repeat(MAX_WRITE_BYTES + 1) }, context(root)),
      /content is too large/,
    );
    await mkdir(path.join(root, "folder"));
    await assert.rejects(
      writeFileTool.execute({ path: "folder", content: "x" }, context(root)),
      /not a regular file/,
    );
    assert.equal(await exists(path.join(root, "big.txt")), false);
  });
});

test("write_file refuses to write through a symbolic link when symlinks are available", async () => {
  await withTempWorkspace(async (root) => {
    const outsideDir = await mkdtemp(path.join(tmpdir(), "auriga-outside-"));
    try {
      const outside = path.join(outsideDir, "secret.txt");
      await writeFile(outside, "original", "utf8");
      const link = path.join(root, "link.txt");
      try {
        await symlink(outside, link);
      } catch {
        // Windows without symlink privileges: nothing to assert here.
        return;
      }
      await assert.rejects(
        writeFileTool.execute({ path: "link.txt", content: "hijacked" }, context(root)),
        /refusing to write through symbolic link/,
      );
      assert.equal(await readFile(outside, "utf8"), "original");
    } finally {
      await rm(outsideDir, { recursive: true, force: true });
    }
  });
});

test("edit_file replaces a unique match and requires replace_all for multiple matches", async () => {
  await withTempWorkspace(async (root) => {
    const file = path.join(root, "sample.txt");
    await writeFile(file, "alpha beta alpha gamma", "utf8");

    const unique = await editFileTool.execute(
      { path: "sample.txt", old_string: "beta", new_string: "BETA" },
      context(root),
    );
    assert.equal(unique.isError, false);
    assert.equal(unique.content, "replaced 1 occurrence(s) in sample.txt");
    assert.equal(await readFile(file, "utf8"), "alpha BETA alpha gamma");

    await assert.rejects(
      editFileTool.execute({ path: "sample.txt", old_string: "missing", new_string: "x" }, context(root)),
      /old_string was not found in sample\.txt/,
    );
    await assert.rejects(
      editFileTool.execute({ path: "sample.txt", old_string: "alpha", new_string: "x" }, context(root)),
      /old_string matched 2 times in sample\.txt/,
    );
    assert.equal(await readFile(file, "utf8"), "alpha BETA alpha gamma");

    const all = await editFileTool.execute(
      { path: "sample.txt", old_string: "alpha", new_string: "A", replace_all: true },
      context(root),
    );
    assert.equal(all.isError, false);
    assert.equal(all.content, "replaced 2 occurrence(s) in sample.txt");
    assert.deepEqual(all.details, { path: "sample.txt", replacements: 2, bytes: 14 });
    assert.equal(await readFile(file, "utf8"), "A BETA A gamma");
  });
});

test("edit_file rejects escaping paths, missing files and invalid arguments", async () => {
  await withTempWorkspace(async (root) => {
    await assert.rejects(
      editFileTool.execute({ path: "../outside.txt", old_string: "a", new_string: "b" }, context(root)),
      /path escapes the workspace/,
    );
    await assert.rejects(
      editFileTool.execute({ path: "nope.txt", old_string: "a", new_string: "b" }, context(root)),
      /ENOENT/,
    );
    await assert.rejects(
      editFileTool.execute({ path: "nope.txt", old_string: "", new_string: "b" }, context(root)),
      /must not be empty/,
    );
    await assert.rejects(
      editFileTool.execute(
        { path: "nope.txt", old_string: "a", new_string: "b", replace_all: "yes" as unknown as boolean },
        context(root),
      ),
      /must be a boolean/,
    );
  });
});

test("run_command exposes the documented defaults", () => {
  assert.equal(DEFAULT_COMMAND_TIMEOUT_MS, 60_000);
  assert.equal(MAX_COMMAND_OUTPUT_CHARS, 20_000);
  assert.equal(runCommandTool.risk, "exec");
  assert.equal(writeFileTool.risk, "write");
  assert.equal(editFileTool.risk, "write");
});

test("run_command returns stdout, stderr and exit code in the workspace cwd", async () => {
  await withTempWorkspace(async (root) => {
    const ok = await runCommandTool.execute(
      { program: process.execPath, args: ["-e", "console.log('out-line'); console.error('err-line')"] },
      context(root),
    );
    assert.equal(ok.isError, false);
    assert.match(ok.content, /exit code: 0/);
    const okDetails = ok.details as { exitCode: number | null; stdout: string; stderr: string; timedOut: boolean; truncated: boolean };
    assert.equal(okDetails.exitCode, 0);
    assert.equal(okDetails.timedOut, false);
    assert.equal(okDetails.truncated, false);
    assert.match(okDetails.stdout, /out-line/);
    assert.match(okDetails.stderr, /err-line/);

    const cwd = await runCommandTool.execute(
      { program: process.execPath, args: ["-e", "console.log(process.cwd())"] },
      context(root),
    );
    const cwdDetails = cwd.details as { stdout: string };
    assert.equal(path.resolve(cwdDetails.stdout.trim()), await realpath(root));

    const failing = await runCommandTool.execute(
      { program: process.execPath, args: ["-e", "process.exit(3)"] },
      context(root),
    );
    assert.equal(failing.isError, true);
    assert.match(failing.content, /exit code: 3/);
    assert.equal((failing.details as { exitCode: number | null }).exitCode, 3);
  });
});

test("run_command passes metacharacters literally without a shell and supports shell: true", async () => {
  await withTempWorkspace(async (root) => {
    const literal = await runCommandTool.execute(
      {
        program: process.execPath,
        args: ["-e", "console.log(JSON.stringify(process.argv.slice(1)))", "a && echo injected", "|", ">", "out.txt"],
      },
      context(root),
    );
    assert.equal(literal.isError, false);
    const stdout = (literal.details as { stdout: string }).stdout.trim();
    assert.deepEqual(JSON.parse(stdout), ["a && echo injected", "|", ">", "out.txt"]);
    assert.equal(await exists(path.join(root, "out.txt")), false);

    const shell = await runCommandTool.execute({ program: "echo hello", shell: true }, context(root));
    assert.equal(shell.isError, false);
    assert.match((shell.details as { stdout: string }).stdout, /hello/);
  });
});

test("run_command times out and truncates large output", async () => {
  await withTempWorkspace(async (root) => {
    const timedOut = await runCommandTool.execute(
      { program: process.execPath, args: ["-e", "setTimeout(() => {}, 10000)"], timeout_ms: 300 },
      context(root),
    );
    assert.equal(timedOut.isError, true);
    const timedOutDetails = timedOut.details as { timedOut: boolean; exitCode: number | null };
    assert.equal(timedOutDetails.timedOut, true);
    assert.match(timedOut.content, /\(timed out\)/);

    const truncated = await runCommandTool.execute(
      { program: process.execPath, args: ["-e", "process.stdout.write('x'.repeat(50000))"] },
      context(root),
    );
    assert.equal(truncated.isError, false);
    const truncatedDetails = truncated.details as { truncated: boolean; stdout: string };
    assert.equal(truncatedDetails.truncated, true);
    assert.equal(truncatedDetails.stdout.length, MAX_COMMAND_OUTPUT_CHARS);
    assert.match(truncated.content, /\[truncated at 20000 characters\]/);
  });
});

test("run_command kills the process tree on abort", async () => {
  await withTempWorkspace(async (root) => {
    const controller = new AbortController();
    const started = Date.now();
    const pending = runCommandTool.execute(
      { program: process.execPath, args: ["-e", "setTimeout(() => {}, 10000)"] },
      context(root, controller.signal),
    );
    setTimeout(() => controller.abort(), 200);
    const result = await pending;
    const elapsed = Date.now() - started;
    assert.equal(result.isError, true);
    assert.equal((result.details as { timedOut: boolean }).timedOut, false);
    assert.equal(elapsed < 8000, true);
  });
});

test("approval denial prevents write_file from touching disk and run_command from spawning", async () => {
  await withTempWorkspace(async (root) => {
    const writeH = pipelineHarness();
    writeH.emitter.emit("tool_call_start", { toolCallId: "call_w", name: "write_file", arguments: "{}" });
    const writeOutcome = await executeToolCall({
      call: { id: "call_w", name: "write_file", arguments: JSON.stringify({ path: "blocked.txt", content: "x" }) },
      tool: writeFileTool,
      workspaceRoot: root,
      signal: new AbortController().signal,
      emitter: writeH.emitter,
      idGenerator: () => "req-w",
      approve: async () => "deny",
    });
    assert.equal(writeOutcome.result.isError, true);
    assert.deepEqual(writeOutcome.result.details, { code: "approval_denied" });
    assert.equal(await exists(path.join(root, "blocked.txt")), false);

    const execH = pipelineHarness();
    execH.emitter.emit("tool_call_start", { toolCallId: "call_c", name: "run_command", arguments: "{}" });
    const execOutcome = await executeToolCall({
      call: {
        id: "call_c",
        name: "run_command",
        arguments: JSON.stringify({
          program: process.execPath,
          args: ["-e", "require('node:fs').writeFileSync('marker.txt','x')"],
        }),
      },
      tool: runCommandTool,
      workspaceRoot: root,
      signal: new AbortController().signal,
      emitter: execH.emitter,
      idGenerator: () => "req-c",
      approve: async () => "deny",
    });
    assert.equal(execOutcome.result.isError, true);
    assert.deepEqual(execOutcome.result.details, { code: "approval_denied" });
    assert.equal(await exists(path.join(root, "marker.txt")), false);
  });
});

test("approval allow_once executes write_file through the pipeline", async () => {
  await withTempWorkspace(async (root) => {
    const h = pipelineHarness();
    h.emitter.emit("tool_call_start", { toolCallId: "call_w", name: "write_file", arguments: "{}" });
    const outcome = await executeToolCall({
      call: { id: "call_w", name: "write_file", arguments: JSON.stringify({ path: "allowed.txt", content: "ok" }) },
      tool: writeFileTool,
      workspaceRoot: root,
      signal: new AbortController().signal,
      emitter: h.emitter,
      idGenerator: () => "req-w",
      approve: async () => "allow_once",
    });
    assert.equal(outcome.result.isError, false);
    assert.equal(await readFile(path.join(root, "allowed.txt"), "utf8"), "ok");
    assert.deepEqual(h.events.map((event) => event.type), [
      "run_start",
      "tool_call_start",
      "permission_request",
      "permission_decision",
    ]);
  });
});
