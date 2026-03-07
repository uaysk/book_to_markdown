import { spawn } from 'node:child_process';

const [attemptsArg, delayMsArg, ...command] = process.argv.slice(2);
const attempts = Number(attemptsArg ?? '1');
const delayMs = Number(delayMsArg ?? '0');

if (!Number.isInteger(attempts) || attempts < 1 || !Number.isInteger(delayMs) || delayMs < 0 || command.length === 0) {
  console.error('Usage: node scripts/run-with-retry.mjs <attempts> <delayMs> <command...>');
  process.exit(1);
}

await run();

async function run() {
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    const exitCode = await runCommand(command);
    if (exitCode === 0) {
      return;
    }

    if (attempt === attempts) {
      process.exit(exitCode ?? 1);
    }

    console.error(`retrying command (${attempt}/${attempts - 1}): ${command.join(' ')}`);
    await delay(delayMs);
  }
}

function runCommand(args) {
  return new Promise((resolve) => {
    const child = spawn(args[0], args.slice(1), {
      stdio: 'inherit',
      shell: false
    });

    child.on('exit', (code, signal) => {
      if (signal) {
        resolve(1);
        return;
      }
      resolve(code ?? 1);
    });
  });
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
