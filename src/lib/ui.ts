export function fail(msg: string): never {
  console.error(`fader: ${msg}`);
  process.exit(1);
}

export function info(msg: string): void {
  console.log(msg);
}

export async function confirm(prompt: string): Promise<boolean> {
  if (!process.stdin.isTTY) {
    fail(`${prompt} — re-run with --yes to proceed non-interactively`);
  }
  const readline = await import("node:readline/promises");
  const rl = readline.createInterface({ input: process.stdin, output: process.stderr });
  const answer = await rl.question(`${prompt} [y/N] `);
  rl.close();
  return answer.trim().toLowerCase() === "y" || answer.trim().toLowerCase() === "yes";
}
