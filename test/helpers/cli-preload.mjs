// Preload helper for CLI end-to-end tests (WBS 1.7.3).
//
// A child process with piped stdio is never a real TTY and cannot receive a
// console Ctrl+C from the test runner, so this preload grants the CLI test
// process two controlled capabilities:
//   - AURIGA_TEST_FAKE_TTY=1: makes process.stdin.isTTY report true so the CLI
//     takes its interactive approval branch and reads answers from the pipe.
//   - AURIGA_TEST_CANCEL_ON_STDIN=1: emits a real SIGINT event when the line
//     "cancel" arrives on stdin, exercising the CLI's own SIGINT handler.
if (process.env.AURIGA_TEST_FAKE_TTY === "1") {
  try {
    Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true });
  } catch {
    process.stdin.isTTY = true;
  }
}

if (process.env.AURIGA_TEST_CANCEL_ON_STDIN === "1") {
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk) => {
    if (String(chunk).includes("cancel")) {
      process.stdin.pause();
      process.emit("SIGINT", "SIGINT");
    }
  });
  process.stdin.resume();
}
